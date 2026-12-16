"""Local runner: executes pending tasks with a configured headless agent CLI."""

from __future__ import annotations

import json
import logging
import os
import subprocess
import tempfile
import threading
from pathlib import Path

from .config import Backend, Config
from .core import Mailer

log = logging.getLogger("xmail.agent")


class BackendError(RuntimeError):
    pass


def _expand(args: list[str], **values: str) -> list[str]:
    # Plain replacement (not str.format) so literal braces, e.g. JSON flags, survive.
    out = []
    for arg in args:
        for key, value in values.items():
            arg = arg.replace("{" + key + "}", value)
        out.append(arg)
    return out


def run_backend(backend: Backend, prompt: str, *, workdir: Path, timeout: int,
                session_id: str = "") -> tuple[str, str]:
    """Run the backend CLI; returns (reply_text, session_id)."""
    workdir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="xmail-") as tmp:
        output_file = str(Path(tmp) / "last-message.txt")
        cmd = _expand(backend.command, output_file=output_file)
        if session_id and backend.resume:
            cmd += _expand(backend.resume, session_id=session_id, output_file=output_file)
        env = dict(os.environ)
        env["PATH"] = f"{Path.home() / '.local/bin'}:{env.get('PATH', '/usr/bin:/bin')}"
        try:
            proc = subprocess.run(cmd, input=prompt, cwd=workdir, env=env, capture_output=True,
                                  text=True, timeout=timeout)
        except subprocess.TimeoutExpired as exc:
            raise BackendError(f"{backend.name} timed out after {timeout}s") from exc
        except FileNotFoundError as exc:
            raise BackendError(f"{backend.name}: command not found: {cmd[0]}") from exc

        if backend.output == "claude-json":
            data = _last_json_object(proc.stdout)
            if data is None:
                raise BackendError(f"{backend.name} exit {proc.returncode}: {proc.stderr.strip()[-800:]}")
            text = str(data.get("result") or "")
            if data.get("is_error") or proc.returncode != 0:
                raise BackendError(f"{backend.name} reported an error: {text[:800] or proc.stderr[-800:]}")
            return text, str(data.get("session_id") or "")
        if proc.returncode != 0:
            raise BackendError(f"{backend.name} exit {proc.returncode}: {proc.stderr.strip()[-800:]}")
        if backend.output == "file":
            try:
                return Path(output_file).read_text().strip(), ""
            except FileNotFoundError as exc:
                raise BackendError(f"{backend.name} did not write {{output_file}}") from exc
        return proc.stdout.strip(), ""


def _last_json_object(stdout: str):
    for line in reversed(stdout.strip().splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                return json.loads(line)
            except json.JSONDecodeError:
                continue
    try:
        return json.loads(stdout)
    except json.JSONDecodeError:
        return None


class LocalRunner(threading.Thread):
    """Runs one task at a time while agent.runner == "local"."""

    def __init__(self, cfg: Config, mailer: Mailer, stop: threading.Event, wake: threading.Event):
        super().__init__(name="xmail-runner", daemon=True)
        self.cfg = cfg
        self.mailer = mailer
        self.stop_event = stop
        self.wake = wake

    def run(self) -> None:
        store = self.mailer.store
        # Tasks left "running" by a previous crash go back to the queue.
        for task in store.list_tasks("running"):
            if task["claimant"] == "local":
                store.transition(task["id"], ("running",), "pending", error="requeued after restart")
        while not self.stop_event.is_set():
            pending = store.list_tasks("pending", limit=1)
            if not pending:
                self.wake.wait(timeout=30)
                self.wake.clear()
                continue
            self.process(pending[0])

    def process(self, task: dict) -> None:
        store = self.mailer.store
        backend = self.cfg.backends[self.cfg.backend]
        if not store.transition(task["id"], ("pending",), "running", claimant="local", provider=backend.name):
            return
        message = store.get_message(task["message_id"])
        thread_id = message["thread_id"] if message else ""
        session_id = store.thread_session(thread_id, backend.name) if backend.resume else ""
        log.info("task %s: running %s (resume=%s)", task["id"], backend.name, bool(session_id))
        try:
            prompt = self.mailer.build_prompt(task, for_scope=False)
            try:
                text, new_session = run_backend(backend, prompt, workdir=self.cfg.workdir,
                                                timeout=self.cfg.timeout_seconds, session_id=session_id)
            except BackendError:
                if not session_id:
                    raise
                log.warning("task %s: resume failed, retrying in a fresh session", task["id"])
                text, new_session = run_backend(backend, prompt, workdir=self.cfg.workdir,
                                                timeout=self.cfg.timeout_seconds)
            store.set_thread_session(thread_id, backend.name, new_session)
            if new_session:
                store.update_task(task["id"], session_ref=new_session)
            result = self.mailer.complete_task(task["id"], ok=True, reply_text=text,
                                               from_statuses=("running",))
        except Exception as exc:
            log.exception("task %s failed", task["id"])
            result = self.mailer.complete_task(task["id"], ok=False, reply_text="", note=str(exc)[:1500],
                                               from_statuses=("running",))
        log.info("task %s: %s", task["id"], result)
