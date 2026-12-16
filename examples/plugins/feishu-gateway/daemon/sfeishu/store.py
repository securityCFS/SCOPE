"""SQLite persistence & atomic session-limit scheduler for scope-feishud."""

from __future__ import annotations

import json
import secrets
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

ACTIVE_SESSION_STATES = ("spawning", "active")
HOLDING_TASK_STATES = ("claimed", "running")


def utcnow() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(4)}"


SCHEMA_SQL = """
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;

CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS seen_events (
    event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meetings (
    meeting_id TEXT PRIMARY KEY,
    meeting_no TEXT NOT NULL DEFAULT '',
    topic TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    host_open_id TEXT NOT NULL DEFAULT '',
    chat_id TEXT NOT NULL DEFAULT '',
    bound_repo TEXT NOT NULL DEFAULT '',
    session_key TEXT NOT NULL DEFAULT '',
    recording_url TEXT NOT NULL DEFAULT '',
    doc_url TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meeting_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    meeting_id TEXT NOT NULL,
    event_id TEXT NOT NULL UNIQUE,
    event_type TEXT NOT NULL,
    sender_open_id TEXT NOT NULL DEFAULT '',
    sender_name TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    raw_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meeting_events_mid ON meeting_events(meeting_id, id);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'dev_task',
    status TEXT NOT NULL DEFAULT 'pending',
    source TEXT NOT NULL DEFAULT 'im',
    chat_id TEXT NOT NULL DEFAULT '',
    message_id TEXT NOT NULL DEFAULT '',
    reply_message_id TEXT NOT NULL DEFAULT '',
    meeting_id TEXT NOT NULL DEFAULT '',
    requester_open_id TEXT NOT NULL DEFAULT '',
    repo_alias TEXT NOT NULL DEFAULT '',
    host TEXT NOT NULL DEFAULT '@local',
    provider TEXT NOT NULL DEFAULT 'codex',
    cwd TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    effort TEXT NOT NULL DEFAULT 'medium',
    title TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL,
    target_session_key TEXT NOT NULL DEFAULT '',
    session_key TEXT NOT NULL DEFAULT '',
    feishu_task_guid TEXT NOT NULL DEFAULT '',
    feishu_task_url TEXT NOT NULL DEFAULT '',
    claimant TEXT NOT NULL DEFAULT '',
    reply_text TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, created_at);

CREATE TABLE IF NOT EXISTS managed_sessions (
    session_key TEXT PRIMARY KEY,
    task_id TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'dev_task',
    host TEXT NOT NULL DEFAULT '@local',
    provider TEXT NOT NULL DEFAULT 'codex',
    cwd TEXT NOT NULL DEFAULT '',
    repo_alias TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    chat_id TEXT NOT NULL DEFAULT '',
    meeting_id TEXT NOT NULL DEFAULT '',
    requester_open_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'spawning',
    created_at TEXT NOT NULL,
    last_active_at TEXT NOT NULL,
    closed_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_managed_sessions_status ON managed_sessions(status, last_active_at);
"""


class Store:
    def __init__(self, db_path: Path, *, default_max_sessions: int = 3, max_queued_tasks: int = 30) -> None:
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._default_max_sessions = max(1, min(50, int(default_max_sessions)))
        self._max_queued_tasks = max(1, min(500, int(max_queued_tasks)))
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(str(db_path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.executescript(SCHEMA_SQL)
            self._conn.commit()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def _row_to_dict(self, row: sqlite3.Row | None) -> dict[str, Any] | None:
        return dict(row) if row is not None else None

    # ---- KV & dynamic max_active_sessions ----

    def get_max_active_sessions(self) -> int:
        with self._lock:
            row = self._conn.execute("SELECT value FROM kv WHERE key = 'max_active_sessions'").fetchone()
            if row:
                try:
                    return max(1, min(50, int(row["value"])))
                except ValueError:
                    pass
            return self._default_max_sessions

    def set_max_active_sessions(self, limit: int) -> int:
        clamped = max(1, min(50, int(limit)))
        now = utcnow()
        with self._lock:
            self._conn.execute(
                """INSERT INTO kv(key, value, updated_at) VALUES('max_active_sessions', ?, ?)
                   ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at""",
                (str(clamped), now),
            )
            self._requeue_limit_blocked_locked(now)
            self._conn.commit()
        return clamped

    def _requeue_limit_blocked_locked(self, now: str) -> int:
        cur = self._conn.execute(
            """UPDATE tasks SET status='pending', note='', updated_at=?
               WHERE status='queued_limit'""",
            (now,),
        )
        return cur.rowcount

    # ---- Event deduplication ----

    def mark_event_seen(self, event_id: str, event_type: str) -> bool:
        """Returns True if this event_id is NEW, False if duplicate."""
        if not event_id:
            return True
        with self._lock:
            try:
                self._conn.execute(
                    "INSERT INTO seen_events(event_id, event_type, received_at) VALUES(?, ?, ?)",
                    (event_id, event_type, utcnow()),
                )
                self._conn.commit()
                return True
            except sqlite3.IntegrityError:
                return False

    # ---- Meetings & meeting events ----

    def upsert_meeting(
        self,
        meeting_id: str,
        *,
        meeting_no: str = "",
        topic: str = "",
        status: str = "active",
        host_open_id: str = "",
        chat_id: str = "",
        bound_repo: str = "",
        session_key: str = "",
        recording_url: str = "",
        doc_url: str = "",
    ) -> dict[str, Any]:
        now = utcnow()
        ended_at = now if status == "ended" else ""
        with self._lock:
            existing = self._conn.execute(
                "SELECT * FROM meetings WHERE meeting_id = ?", (meeting_id,)
            ).fetchone()
            if existing is None:
                self._conn.execute(
                    """INSERT INTO meetings(
                        meeting_id, meeting_no, topic, status, host_open_id, chat_id,
                        bound_repo, session_key, recording_url, doc_url, started_at, ended_at, updated_at
                    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        meeting_id, meeting_no, topic, status, host_open_id, chat_id,
                        bound_repo, session_key, recording_url, doc_url, now, ended_at, now,
                    ),
                )
            else:
                self._conn.execute(
                    """UPDATE meetings SET
                        meeting_no = COALESCE(NULLIF(?, ''), meeting_no),
                        topic = COALESCE(NULLIF(?, ''), topic),
                        status = COALESCE(NULLIF(?, ''), status),
                        host_open_id = COALESCE(NULLIF(?, ''), host_open_id),
                        chat_id = COALESCE(NULLIF(?, ''), chat_id),
                        bound_repo = COALESCE(NULLIF(?, ''), bound_repo),
                        session_key = COALESCE(NULLIF(?, ''), session_key),
                        recording_url = COALESCE(NULLIF(?, ''), recording_url),
                        doc_url = COALESCE(NULLIF(?, ''), doc_url),
                        ended_at = CASE WHEN ? = 'ended' AND ended_at = '' THEN ? ELSE ended_at END,
                        updated_at = ?
                       WHERE meeting_id = ?""",
                    (
                        meeting_no, topic, status, host_open_id, chat_id,
                        bound_repo, session_key, recording_url, doc_url,
                        status, now, now, meeting_id,
                    ),
                )
            self._conn.commit()
            row = self._conn.execute(
                "SELECT * FROM meetings WHERE meeting_id = ?", (meeting_id,)
            ).fetchone()
            return dict(row)

    def get_meeting(self, meeting_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM meetings WHERE meeting_id = ? OR meeting_no = ? ORDER BY updated_at DESC LIMIT 1",
                (meeting_id, meeting_id),
            ).fetchone()
            return self._row_to_dict(row)

    def list_meetings(self, limit: int = 20) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM meetings ORDER BY updated_at DESC LIMIT ?", (limit,)
            ).fetchall()
            return [dict(r) for r in rows]

    def add_meeting_event(
        self,
        meeting_id: str,
        *,
        event_id: str,
        event_type: str,
        sender_open_id: str = "",
        sender_name: str = "",
        content: str = "",
        raw: dict[str, Any] | None = None,
    ) -> bool:
        eid = event_id or _new_id("evt")
        with self._lock:
            try:
                self._conn.execute(
                    """INSERT INTO meeting_events(
                        meeting_id, event_id, event_type, sender_open_id, sender_name,
                        content, raw_json, created_at
                    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        meeting_id, eid, event_type, sender_open_id, sender_name,
                        content, json.dumps(raw or {}, ensure_ascii=False), utcnow(),
                    ),
                )
                self._conn.commit()
                return True
            except sqlite3.IntegrityError:
                return False

    def list_meeting_events(self, meeting_id: str, limit: int = 100) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                """SELECT id, meeting_id, event_id, event_type, sender_open_id, sender_name, content, created_at
                   FROM meeting_events WHERE meeting_id = ? ORDER BY id DESC LIMIT ?""",
                (meeting_id, limit),
            ).fetchall()
            return [dict(r) for r in reversed(rows)]

    # ---- Tasks ----

    def create_task(
        self,
        *,
        prompt: str,
        title: str = "",
        kind: str = "dev_task",
        source: str = "im",
        status: str = "pending",
        chat_id: str = "",
        message_id: str = "",
        reply_message_id: str = "",
        meeting_id: str = "",
        requester_open_id: str = "",
        repo_alias: str = "",
        host: str = "@local",
        provider: str = "codex",
        cwd: str = "",
        model: str = "",
        effort: str = "medium",
        target_session_key: str = "",
        feishu_task_guid: str = "",
        feishu_task_url: str = "",
        note: str = "",
    ) -> dict[str, Any]:
        with self._lock:
            queued_count = self._conn.execute(
                "SELECT COUNT(*) FROM tasks WHERE status IN ('pending', 'queued_limit', 'awaiting_approval')"
            ).fetchone()[0]
            if queued_count >= self._max_queued_tasks:
                raise RuntimeError(f"待处理任务队列已满（{queued_count}/{self._max_queued_tasks}），请先完成或取消旧任务")
            task_id = _new_id("t")
            now = utcnow()
            clean_title = (title or prompt.splitlines()[0] if prompt else task_id)[:120].strip()
            self._conn.execute(
                """INSERT INTO tasks(
                    id, kind, status, source, chat_id, message_id, reply_message_id, meeting_id,
                    requester_open_id, repo_alias, host, provider, cwd, model, effort, title, prompt,
                    target_session_key, feishu_task_guid, feishu_task_url, note, created_at, updated_at
                ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    task_id, kind, status, source, chat_id, message_id, reply_message_id, meeting_id,
                    requester_open_id, repo_alias, host, provider, cwd, model, effort, clean_title, prompt,
                    target_session_key, feishu_task_guid, feishu_task_url, note, now, now,
                ),
            )
            self._conn.commit()
            return dict(self._conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone())

    def get_task(self, task_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            return self._row_to_dict(row)

    def update_task_fields(self, task_id: str, **fields: Any) -> dict[str, Any] | None:
        allowed = {
            "status", "reply_message_id", "session_key", "feishu_task_guid",
            "feishu_task_url", "claimant", "reply_text", "error", "note",
            "provider", "host", "cwd", "target_session_key",
        }
        updates = {k: v for k, v in fields.items() if k in allowed}
        if not updates:
            return self.get_task(task_id)
        updates["updated_at"] = utcnow()
        cols = ", ".join(f"{k} = ?" for k in updates)
        vals = list(updates.values()) + [task_id]
        with self._lock:
            self._conn.execute(f"UPDATE tasks SET {cols} WHERE id = ?", vals)
            self._conn.commit()
            return self.get_task(task_id)

    def list_tasks(self, *, status: str = "", limit: int = 50) -> list[dict[str, Any]]:
        with self._lock:
            if status:
                statuses = [s.strip() for s in status.split(",") if s.strip()]
                placeholders = ",".join("?" for _ in statuses)
                rows = self._conn.execute(
                    f"SELECT * FROM tasks WHERE status IN ({placeholders}) ORDER BY created_at DESC LIMIT ?",
                    (*statuses, limit),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?", (limit,)
                ).fetchall()
            return [dict(r) for r in rows]

    def approve_task(self, task_id: str) -> dict[str, Any] | None:
        now = utcnow()
        with self._lock:
            task = self.get_task(task_id)
            if not task:
                return None
            if task["status"] not in ("awaiting_approval", "queued_limit", "failed"):
                raise ValueError(f"任务 {task_id} 当前状态 {task['status']} 不支持批准/重试")
            self._conn.execute(
                "UPDATE tasks SET status='pending', error='', note='', claimant='', updated_at=? WHERE id=?",
                (now, task_id),
            )
            self._conn.commit()
            return self.get_task(task_id)

    def cancel_task(self, task_id: str, reason: str = "用户取消") -> dict[str, Any] | None:
        now = utcnow()
        with self._lock:
            task = self.get_task(task_id)
            if not task:
                return None
            if task["status"] in ("completed", "cancelled"):
                return task
            self._conn.execute(
                "UPDATE tasks SET status='cancelled', note=?, updated_at=? WHERE id=?",
                (reason, now, task_id),
            )
            if task["session_key"]:
                self._conn.execute(
                    "UPDATE managed_sessions SET status='closed', closed_at=?, last_active_at=? WHERE session_key=?",
                    (now, now, task["session_key"]),
                )
            self._requeue_limit_blocked_locked(now)
            self._conn.commit()
            return self.get_task(task_id)

    # ---- Session quota & atomic claim ----

    def active_session_usage(self) -> dict[str, Any]:
        with self._lock:
            max_limit = self.get_max_active_sessions()
            sessions = [
                dict(r)
                for r in self._conn.execute(
                    "SELECT * FROM managed_sessions WHERE status IN ('spawning', 'active') ORDER BY last_active_at DESC"
                ).fetchall()
            ]
            inflight_claims = self._conn.execute(
                """SELECT COUNT(*) FROM tasks
                   WHERE status IN ('claimed', 'running')
                     AND target_session_key = ''
                     AND session_key = ''"""
            ).fetchone()[0]
            active_count = len(sessions) + int(inflight_claims)
            return {
                "active": active_count,
                "max": max_limit,
                "remaining": max(0, max_limit - active_count),
                "sessions": sessions,
            }

    def release_idle_sessions(self, idle_minutes: int) -> list[str]:
        """Release managed sessions marked 'idle' (or active with no holding task) older than idle_minutes."""
        cutoff = (datetime.now(timezone.utc) - timedelta(minutes=max(1, idle_minutes))).strftime("%Y-%m-%dT%H:%M:%SZ")
        now = utcnow()
        released: list[str] = []
        with self._lock:
            rows = self._conn.execute(
                """SELECT session_key FROM managed_sessions
                   WHERE status IN ('spawning', 'active', 'idle')
                     AND last_active_at < ?
                     AND session_key NOT IN (
                         SELECT session_key FROM tasks WHERE status IN ('claimed', 'running') AND session_key != ''
                     )""",
                (cutoff,),
            ).fetchall()
            for r in rows:
                sk = r["session_key"]
                self._conn.execute(
                    "UPDATE managed_sessions SET status='closed', closed_at=? WHERE session_key=?",
                    (now, sk),
                )
                released.append(sk)
            if released:
                self._requeue_limit_blocked_locked(now)
                self._conn.commit()
        return released

    def claim_task(
        self,
        task_id: str,
        *,
        claimant: str = "scope",
        plugin_max_sessions: int | None = None,
        external_active_count: int = 0,
    ) -> dict[str, Any]:
        """Atomically claim a pending/queued_limit task while enforcing max_active_sessions."""
        now = utcnow()
        with self._lock:
            task = self.get_task(task_id)
            if not task:
                raise KeyError(f"任务不存在: {task_id}")
            if task["status"] not in ("pending", "queued_limit"):
                raise ValueError(f"任务 {task_id} 已被处理（状态: {task['status']}）")

            is_followup = bool(task["target_session_key"])
            daemon_limit = self.get_max_active_sessions()
            effective_limit = (
                min(daemon_limit, max(1, int(plugin_max_sessions)))
                if plugin_max_sessions is not None
                else daemon_limit
            )
            usage = self.active_session_usage()
            counted_active = max(usage["active"], int(external_active_count))

            if not is_followup and counted_active >= effective_limit:
                msg = f"已达最大允许 Session 数量上限（{counted_active}/{effective_limit}），任务已排队等待空位"
                self._conn.execute(
                    "UPDATE tasks SET status='queued_limit', note=?, updated_at=? WHERE id=?",
                    (msg, now, task_id),
                )
                self._conn.commit()
                return {
                    "claimed": False,
                    "blocked_by_limit": True,
                    "reason": msg,
                    "active": counted_active,
                    "max": effective_limit,
                    "task": self.get_task(task_id),
                }

            self._conn.execute(
                "UPDATE tasks SET status='claimed', claimant=?, note='', updated_at=? WHERE id=?",
                (claimant, now, task_id),
            )
            if is_followup:
                self._conn.execute(
                    "UPDATE managed_sessions SET status='active', task_id=?, last_active_at=? WHERE session_key=?",
                    (task_id, now, task["target_session_key"]),
                )
            self._conn.commit()
            return {
                "claimed": True,
                "blocked_by_limit": False,
                "active": counted_active + (0 if is_followup else 1),
                "max": effective_limit,
                "task": self.get_task(task_id),
            }

    def bind_session(
        self,
        task_id: str,
        *,
        session_key: str,
        provider: str = "",
        host: str = "",
        cwd: str = "",
    ) -> dict[str, Any]:
        now = utcnow()
        with self._lock:
            task = self.get_task(task_id)
            if not task:
                raise KeyError(f"任务不存在: {task_id}")
            if task["status"] == "cancelled":
                # Preserve user's cancellation if they cancelled while SCOPE was mid-spawn.
                self._conn.execute(
                    "UPDATE tasks SET session_key=?, updated_at=? WHERE id=?",
                    (session_key, now, task_id),
                )
                self._conn.commit()
                return self.get_task(task_id)
            eff_provider = provider or task["provider"]
            eff_host = host or task["host"]
            eff_cwd = cwd or task["cwd"]
            self._conn.execute(
                """UPDATE tasks SET status='running', session_key=?, provider=?, host=?, cwd=?, updated_at=?
                   WHERE id=?""",
                (session_key, eff_provider, eff_host, eff_cwd, now, task_id),
            )
            self._conn.execute(
                """INSERT INTO managed_sessions(
                    session_key, task_id, kind, host, provider, cwd, repo_alias, title,
                    chat_id, meeting_id, requester_open_id, status, created_at, last_active_at
                ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
                ON CONFLICT(session_key) DO UPDATE SET
                    task_id=excluded.task_id,
                    status='active',
                    last_active_at=excluded.last_active_at""",
                (
                    session_key, task_id, task["kind"], eff_host, eff_provider, eff_cwd,
                    task["repo_alias"], task["title"], task["chat_id"], task["meeting_id"],
                    task["requester_open_id"], now, now,
                ),
            )
            if task["meeting_id"] and task["kind"] == "advisory":
                self._conn.execute(
                    "UPDATE meetings SET session_key=?, updated_at=? WHERE meeting_id=?",
                    (session_key, now, task["meeting_id"]),
                )
            self._conn.commit()
            return self.get_task(task_id)

    def complete_task(
        self,
        task_id: str,
        *,
        ok: bool,
        reply_text: str = "",
        note: str = "",
        release_session: bool = True,
    ) -> dict[str, Any]:
        now = utcnow()
        with self._lock:
            task = self.get_task(task_id)
            if not task:
                raise KeyError(f"任务不存在: {task_id}")
            new_status = "completed" if ok else "failed"
            error_text = "" if ok else (note or "执行失败")
            self._conn.execute(
                """UPDATE tasks SET status=?, reply_text=?, error=?, note=?, updated_at=?
                   WHERE id=?""",
                (new_status, reply_text, error_text, note, now, task_id),
            )
            sk = task["session_key"] or task["target_session_key"]
            if sk:
                if release_session or not ok:
                    self._conn.execute(
                        "UPDATE managed_sessions SET status='closed', closed_at=?, last_active_at=? WHERE session_key=?",
                        (now, now, sk),
                    )
                else:
                    self._conn.execute(
                        "UPDATE managed_sessions SET status='idle', last_active_at=? WHERE session_key=?",
                        (now, sk),
                    )
            self._requeue_limit_blocked_locked(now)
            self._conn.commit()
            return self.get_task(task_id)

    def list_sessions(self, *, active_only: bool = False, limit: int = 50) -> list[dict[str, Any]]:
        with self._lock:
            if active_only:
                rows = self._conn.execute(
                    "SELECT * FROM managed_sessions WHERE status IN ('spawning', 'active') ORDER BY last_active_at DESC LIMIT ?",
                    (limit,),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT * FROM managed_sessions ORDER BY last_active_at DESC LIMIT ?",
                    (limit,),
                ).fetchall()
            return [dict(r) for r in rows]

    def close_session(self, identifier: str) -> dict[str, Any] | None:
        """Close a managed session by session_key OR any bound task_id (original or follow-up), freeing its quota slot."""
        now = utcnow()
        with self._lock:
            row = self._conn.execute(
                """SELECT * FROM managed_sessions
                   WHERE session_key = ? OR task_id = ?
                   ORDER BY last_active_at DESC LIMIT 1""",
                (identifier, identifier),
            ).fetchone()
            if not row:
                task_row = self._conn.execute(
                    "SELECT session_key, target_session_key FROM tasks WHERE id = ?",
                    (identifier,),
                ).fetchone()
                if task_row:
                    sk_ref = task_row["session_key"] or task_row["target_session_key"]
                    if sk_ref:
                        row = self._conn.execute(
                            "SELECT * FROM managed_sessions WHERE session_key = ?",
                            (sk_ref,),
                        ).fetchone()
            if not row:
                return None
            sk = row["session_key"]
            self._conn.execute(
                "UPDATE managed_sessions SET status='closed', closed_at=?, last_active_at=? WHERE session_key=?",
                (now, now, sk),
            )
            self._requeue_limit_blocked_locked(now)
            self._conn.commit()
            return dict(
                self._conn.execute(
                    "SELECT * FROM managed_sessions WHERE session_key = ?", (sk,)
                ).fetchone()
            )
