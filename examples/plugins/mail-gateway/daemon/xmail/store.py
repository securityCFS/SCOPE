"""Maildir storage plus a SQLite index of messages, agent tasks and threads."""

from __future__ import annotations

import json
import os
import secrets
import socket
import sqlite3
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  direction TEXT NOT NULL,
  received_at TEXT NOT NULL,
  envelope_from TEXT NOT NULL DEFAULT '',
  envelope_to TEXT NOT NULL DEFAULT '',
  msg_from TEXT NOT NULL DEFAULT '',
  msg_to TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  date TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  in_reply_to TEXT NOT NULL DEFAULT '',
  references_json TEXT NOT NULL DEFAULT '[]',
  thread_id TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  path TEXT NOT NULL,
  auth_json TEXT NOT NULL DEFAULT '{}',
  trusted INTEGER NOT NULL DEFAULT 0,
  snippet TEXT NOT NULL DEFAULT '',
  UNIQUE (sha256, envelope_to)
);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id);
CREATE INDEX IF NOT EXISTS messages_received ON messages(received_at);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id),
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  claimant TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  session_ref TEXT NOT NULL DEFAULT '',
  reply_id TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  result_preview TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status, created_at);
CREATE TABLE IF NOT EXISTS threads (
  thread_id TEXT NOT NULL,
  backend TEXT NOT NULL,
  session_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, backend)
);
"""

TASK_STATUSES = ("held", "pending", "claimed", "running", "done", "failed")
TASK_FIELDS = ("claimant", "provider", "session_ref", "reply_id", "error", "result_preview")


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def new_id() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(3)


class Store:
    def __init__(self, data_dir: Path):
        self.data_dir = Path(data_dir)
        self.maildir = self.data_dir / "Maildir"
        self.db_path = self.data_dir / "index.sqlite3"

    def init(self) -> None:
        old = os.umask(0o077)
        try:
            for folder in (self.maildir, self.maildir / ".Sent"):
                for sub in ("tmp", "new", "cur"):
                    (folder / sub).mkdir(parents=True, exist_ok=True)
            with self.db() as con:
                con.executescript(SCHEMA)
        finally:
            os.umask(old)

    @contextmanager
    def db(self):
        con = sqlite3.connect(self.db_path, timeout=15, isolation_level=None)
        con.row_factory = sqlite3.Row
        try:
            con.execute("PRAGMA journal_mode=WAL")
            con.execute("PRAGMA foreign_keys=ON")
            yield con
        finally:
            con.close()

    # --- Maildir -----------------------------------------------------------

    def save_raw(self, raw: bytes, *, sent: bool = False) -> Path:
        folder = self.maildir / ".Sent" if sent else self.maildir
        name = f"{int(time.time())}.{secrets.token_hex(8)}.{socket.gethostname()}"
        tmp = folder / "tmp" / name
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as fh:
            fh.write(raw)
            fh.flush()
            os.fsync(fh.fileno())
        final = folder / ("cur" if sent else "new") / (name + (":2,S" if sent else ""))
        os.rename(tmp, final)
        return final

    # --- messages ----------------------------------------------------------

    def find_duplicate(self, sha256: str, envelope_to: str) -> str | None:
        with self.db() as con:
            row = con.execute(
                "SELECT id FROM messages WHERE sha256=? AND envelope_to=?", (sha256, envelope_to)
            ).fetchone()
        return row["id"] if row else None

    def insert_message(self, row: dict) -> str:
        row = dict(row)
        row.setdefault("received_at", now_iso())
        row["references_json"] = json.dumps(row.pop("references", []))
        row["auth_json"] = json.dumps(row.pop("auth", {}), ensure_ascii=False)
        for _ in range(5):
            row["id"] = new_id()
            cols = ",".join(row)
            marks = ",".join("?" for _ in row)
            try:
                with self.db() as con:
                    con.execute(f"INSERT INTO messages ({cols}) VALUES ({marks})", tuple(row.values()))
                return row["id"]
            except sqlite3.IntegrityError as exc:
                if "messages.id" not in str(exc):
                    raise
        raise RuntimeError("could not allocate message id")

    def get_message(self, message_id: str) -> dict | None:
        with self.db() as con:
            row = con.execute("SELECT * FROM messages WHERE id=?", (message_id,)).fetchone()
        return _message_dict(row) if row else None

    def list_messages(self, limit: int = 20, query: str = "", direction: str = "",
                      mailbox: str = "") -> list[dict]:
        sql = "SELECT * FROM messages WHERE 1=1"
        args: list = []
        if mailbox:
            addr = mailbox.strip().lower()
            local, _, domain = addr.partition("@")
            sub_pat = f"{local}+%@{domain}" if local and domain else ""
            if direction == "in":
                sql += " AND direction='in' AND (lower(envelope_to)=? OR (?<>'' AND lower(envelope_to) LIKE ?))"
                args += [addr, sub_pat, sub_pat]
            elif direction == "out":
                sql += " AND direction='out' AND lower(envelope_from)=?"
                args.append(addr)
            else:
                sql += (" AND ((direction='in' AND (lower(envelope_to)=? OR (?<>'' AND lower(envelope_to) LIKE ?)))"
                        " OR (direction='out' AND lower(envelope_from)=?))")
                args += [addr, sub_pat, sub_pat, addr]
        elif direction:
            sql += " AND direction=?"
            args.append(direction)
        if query:
            sql += " AND (subject LIKE ? OR msg_from LIKE ? OR envelope_to LIKE ? OR snippet LIKE ?)"
            args += [f"%{query}%"] * 4
        sql += " ORDER BY received_at DESC, id DESC LIMIT ?"
        args.append(max(1, min(500, int(limit))))
        with self.db() as con:
            return [_message_dict(r) for r in con.execute(sql, args)]

    def thread_messages(self, thread_id: str, *, exclude: str = "", limit: int = 6) -> list[dict]:
        if not thread_id:
            return []
        with self.db() as con:
            rows = con.execute(
                "SELECT * FROM messages WHERE thread_id=? AND id<>? AND (direction='out' OR trusted=1)"
                " ORDER BY received_at DESC, id DESC LIMIT ?",
                (thread_id, exclude, limit),
            ).fetchall()
        return [_message_dict(r) for r in reversed(rows)]

    # --- tasks -------------------------------------------------------------

    def create_task(self, message_id: str, status: str) -> str:
        assert status in TASK_STATUSES
        task_id = "t" + new_id()
        ts = now_iso()
        with self.db() as con:
            con.execute(
                "INSERT INTO tasks (id, message_id, status, created_at, updated_at) VALUES (?,?,?,?,?)",
                (task_id, message_id, status, ts, ts),
            )
        return task_id

    def get_task(self, task_id: str) -> dict | None:
        with self.db() as con:
            row = con.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
        return dict(row) if row else None

    def list_tasks(self, status: str = "", limit: int = 50) -> list[dict]:
        sql = ("SELECT t.*, m.subject AS subject, m.msg_from AS msg_from FROM tasks t"
               " JOIN messages m ON m.id = t.message_id")
        args: list = []
        if status:
            statuses = [s for s in status.split(",") if s in TASK_STATUSES]
            sql += f" WHERE t.status IN ({','.join('?' for _ in statuses)})"
            args += statuses
        sql += " ORDER BY t.created_at ASC LIMIT ?"
        args.append(max(1, min(500, int(limit))))
        with self.db() as con:
            return [dict(r) for r in con.execute(sql, args)]

    def transition(self, task_id: str, from_statuses: tuple[str, ...], to_status: str, **fields) -> bool:
        """Atomically move a task between states; returns False if it was not in from_statuses."""
        assert to_status in TASK_STATUSES
        sets = ["status=?", "updated_at=?"]
        args: list = [to_status, now_iso()]
        for key, value in fields.items():
            if key not in TASK_FIELDS:
                raise KeyError(key)
            sets.append(f"{key}=?")
            args.append(str(value)[:4000])
        args += [task_id, *from_statuses]
        with self.db() as con:
            cur = con.execute(
                f"UPDATE tasks SET {', '.join(sets)} WHERE id=? AND status IN ({','.join('?' for _ in from_statuses)})",
                args,
            )
            return cur.rowcount == 1

    def update_task(self, task_id: str, **fields) -> None:
        sets, args = ["updated_at=?"], [now_iso()]
        for key, value in fields.items():
            if key not in TASK_FIELDS:
                raise KeyError(key)
            sets.append(f"{key}=?")
            args.append(str(value)[:4000])
        with self.db() as con:
            con.execute(f"UPDATE tasks SET {', '.join(sets)} WHERE id=?", [*args, task_id])

    # --- threads -----------------------------------------------------------

    def thread_session(self, thread_id: str, backend: str) -> str:
        with self.db() as con:
            row = con.execute(
                "SELECT session_id FROM threads WHERE thread_id=? AND backend=?", (thread_id, backend)
            ).fetchone()
        return row["session_id"] if row else ""

    def set_thread_session(self, thread_id: str, backend: str, session_id: str) -> None:
        if not thread_id or not session_id:
            return
        with self.db() as con:
            con.execute(
                "INSERT INTO threads (thread_id, backend, session_id, updated_at) VALUES (?,?,?,?)"
                " ON CONFLICT(thread_id, backend) DO UPDATE SET session_id=excluded.session_id,"
                " updated_at=excluded.updated_at",
                (thread_id, backend, session_id, now_iso()),
            )

    def counts(self) -> dict:
        with self.db() as con:
            msgs = con.execute("SELECT direction, COUNT(*) n FROM messages GROUP BY direction").fetchall()
            tasks = con.execute("SELECT status, COUNT(*) n FROM tasks GROUP BY status").fetchall()
        return {
            "messages": {r["direction"]: r["n"] for r in msgs},
            "tasks": {r["status"]: r["n"] for r in tasks},
        }


def _message_dict(row: sqlite3.Row) -> dict:
    d = dict(row)
    d["references"] = json.loads(d.pop("references_json") or "[]")
    d["auth"] = json.loads(d.pop("auth_json") or "{}")
    d["trusted"] = bool(d["trusted"])
    return d
