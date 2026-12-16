"""Loopback-only Bearer-token HTTP API for SCOPE external plugin and local CLI."""

from __future__ import annotations

import hmac
import json
import logging
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlparse

from .audio_ingest import decode_audio_b64
from .commands import FeishuBridgeCore

log = logging.getLogger("sfeishu.server")


def create_server(core: FeishuBridgeCore) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            log.debug("%s - " + fmt, self.address_string(), *args)

        def _send_json(self, status: int, payload: Any) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _check_auth(self) -> bool:
            expected = core.cfg.api_token
            if not expected:
                return True
            header = self.headers.get("Authorization") or ""
            if not header.startswith("Bearer "):
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Missing Bearer token"})
                return False
            supplied = header[7:].strip()
            if not hmac.compare_digest(supplied, expected):
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Invalid Bearer token"})
                return False
            return True

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or "0")
            if length <= 0:
                return {}
            if length > 25_000_000:
                raise ValueError("Request body too large")
            raw = self.rfile.read(length)
            data = json.loads(raw.decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("JSON body must be an object")
            return data

        def do_GET(self) -> None:
            if not self._check_auth():
                return
            parsed = urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            qs = parse_qs(parsed.query)
            try:
                if path == "/v1/health":
                    quota = core.store.active_session_usage()
                    pending = core.store.list_tasks(status="pending,queued_limit,awaiting_approval", limit=100)
                    running = core.store.list_tasks(status="claimed,running", limit=100)
                    meetings = core.store.list_meetings(limit=10)
                    self._send_json(200, {
                        "ok": True,
                        "service": "scope-feishud",
                        "app_id": core.cfg.feishu.app_id,
                        "feishu_secret_configured": core.feishu.configured,
                        "ws": core.ws_status,
                        "quota": {
                            "active": quota["active"],
                            "max": quota["max"],
                            "remaining": quota["remaining"],
                        },
                        "counts": {
                            "pending_tasks": len(pending),
                            "running_tasks": len(running),
                            "active_meetings": sum(1 for m in meetings if m["status"] == "active"),
                        },
                        "repos": sorted(core.cfg.sessions.repos.keys()),
                    })
                    return

                if path == "/v1/quota":
                    self._send_json(200, core.store.active_session_usage())
                    return

                if path == "/v1/meetings":
                    limit = min(100, max(1, int((qs.get("limit") or ["20"])[0])))
                    self._send_json(200, {"meetings": core.store.list_meetings(limit=limit)})
                    return

                if path.startswith("/v1/meetings/") and path.endswith("/events"):
                    mid = path.split("/")[3]
                    limit = min(200, max(1, int((qs.get("limit") or ["50"])[0])))
                    self._send_json(200, {"events": core.store.list_meeting_events(mid, limit=limit)})
                    return

                if path == "/v1/tasks":
                    status = (qs.get("status") or [""])[0]
                    limit = min(200, max(1, int((qs.get("limit") or ["50"])[0])))
                    self._send_json(200, {
                        "quota": core.store.active_session_usage(),
                        "tasks": core.store.list_tasks(status=status, limit=limit),
                    })
                    return

                if path == "/v1/sessions":
                    active_only = (qs.get("active") or ["0"])[0] in ("1", "true", "yes")
                    limit = min(200, max(1, int((qs.get("limit") or ["50"])[0])))
                    self._send_json(200, {
                        "quota": core.store.active_session_usage(),
                        "sessions": core.store.list_sessions(active_only=active_only, limit=limit),
                    })
                    return

                self._send_json(404, {"error": f"Not found: {path}"})
            except Exception as exc:
                self._send_json(400, {"error": str(exc)})

        def do_POST(self) -> None:
            if not self._check_auth():
                return
            parsed = urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            try:
                body = self._read_json()

                if path == "/v1/quota":
                    if "max_active_sessions" not in body:
                        raise ValueError("缺少 max_active_sessions")
                    applied = core.store.set_max_active_sessions(int(body["max_active_sessions"]))
                    self._send_json(200, {"max_active_sessions": applied, "quota": core.store.active_session_usage()})
                    return

                if path == "/v1/meetings/start":
                    res = core.start_local_meeting(
                        topic=str(body.get("topic") or "线上会议").strip(),
                        repo=str(body.get("repo") or "").strip(),
                        chat_id=str(body.get("chat_id") or "").strip(),
                        meeting_no=str(body.get("meeting_no") or "").strip(),
                    )
                    self._send_json(201, res)
                    return

                if path == "/v1/meetings/join":
                    meeting_no = str(body.get("meeting_no") or "").strip()
                    password = str(body.get("password") or "").strip()
                    repo = str(body.get("repo") or "").strip()
                    user_open_id = str(body.get("user_open_id") or "").strip()
                    res = core.join_meeting(meeting_no, password=password, repo=repo, user_open_id=user_open_id)
                    self._send_json(200, res)
                    return

                if path == "/v1/meetings/leave":
                    mid = str(body.get("meeting_id") or "").strip()
                    self._send_json(200, core.leave_meeting(mid))
                    return

                if path.startswith("/v1/meetings/") and path.endswith("/audio-chunk"):
                    mid = path.split("/")[3]
                    wav_bytes = decode_audio_b64(str(body.get("audio_b64") or ""))
                    res = core.ingest_audio_chunk(
                        mid,
                        wav_bytes=wav_bytes,
                        seq=int(body.get("seq") or 1),
                        speaker_track=str(body.get("speaker_track") or "mixed"),
                        auto_create_tasks=bool(body.get("auto_create_tasks", False)),
                    )
                    self._send_json(200, res)
                    return

                if path.startswith("/v1/meetings/") and path.endswith("/transcript"):
                    mid = path.split("/")[3]
                    text = str(body.get("text") or "").strip()
                    if not text:
                        raise ValueError("text 不能为空")
                    res = core.ingest_manual_transcript(
                        mid,
                        text=text,
                        speaker=str(body.get("speaker") or "参会人").strip(),
                        event_type=str(body.get("event_type") or "audio.transcript").strip(),
                    )
                    self._send_json(200, res)
                    return

                if path.startswith("/v1/meetings/") and path.endswith("/decide"):
                    mid = path.split("/")[3]
                    res = core.decide_from_meeting(
                        "" if mid == "latest" else mid,
                        prompt=str(body.get("prompt") or ""),
                        repo=str(body.get("repo") or ""),
                        kind=str(body.get("kind") or "advisory"),
                    )
                    self._send_json(201, res)
                    return

                if path.startswith("/v1/meetings/") and path.endswith("/end"):
                    mid = path.split("/")[3]
                    self._send_json(200, core.end_local_meeting(mid))
                    return

                if path.startswith("/v1/meetings/") and path.endswith("/minutes"):
                    mid = path.split("/")[3]
                    self._send_json(200, core.export_meeting_minutes("" if mid == "latest" else mid))
                    return

                if path == "/v1/tasks":
                    prompt = str(body.get("prompt") or "").strip()
                    if not prompt:
                        raise ValueError("prompt 不能为空")
                    kind = str(body.get("kind") or "dev_task")
                    if kind not in ("advisory", "dev_task", "followup"):
                        raise ValueError("无效的 kind")
                    opts = {
                        k: str(body[k])
                        for k in ("repo", "host", "provider", "cwd", "model", "effort")
                        if body.get(k)
                    }
                    task = core.submit_task(
                        kind=kind,
                        user_text=prompt,
                        source=str(body.get("source") or "scope"),
                        opts=opts,
                        chat_id=str(body.get("chat_id") or ""),
                        meeting_id=str(body.get("meeting_id") or ""),
                        requester_open_id=str(body.get("requester_open_id") or ""),
                        target_session_key=str(body.get("target_session_key") or ""),
                        require_approval_override=bool(body.get("require_approval", False)),
                    )
                    self._send_json(201, {"task": task, "quota": core.store.active_session_usage()})
                    return

                parts = path.split("/")
                if len(parts) == 5 and parts[1] == "v1" and parts[2] == "tasks":
                    task_id, action = parts[3], parts[4]
                    if action == "claim":
                        try:
                            res = core.store.claim_task(
                                task_id,
                                claimant=str(body.get("claimant") or "scope"),
                                plugin_max_sessions=(
                                    int(body["max_active_sessions"])
                                    if body.get("max_active_sessions") is not None
                                    else None
                                ),
                                external_active_count=int(body.get("external_active_count") or 0),
                            )
                        except KeyError as exc:
                            self._send_json(404, {"error": str(exc)})
                            return
                        except ValueError as exc:
                            self._send_json(409, {"error": str(exc)})
                            return
                        if res["blocked_by_limit"]:
                            core.send_or_update_task_card(res["task"])
                            self._send_json(429, res)
                            return
                        self._send_json(200, res)
                        return

                    if action == "session":
                        sk = str(body.get("session_key") or "").strip()
                        if not sk:
                            raise ValueError("缺少 session_key")
                        task = core.store.bind_session(
                            task_id,
                            session_key=sk,
                            provider=str(body.get("provider") or ""),
                            host=str(body.get("host") or ""),
                            cwd=str(body.get("cwd") or ""),
                        )
                        core.send_or_update_task_card(task)
                        self._send_json(200, {"task": task, "quota": core.store.active_session_usage()})
                        return

                    if action == "complete":
                        task = core.store.complete_task(
                            task_id,
                            ok=bool(body.get("ok", True)),
                            reply_text=str(body.get("reply_text") or ""),
                            note=str(body.get("note") or ""),
                            release_session=bool(body.get("release_session", True)),
                        )
                        core.notify_task_completed(task)
                        self._send_json(200, {"task": task, "quota": core.store.active_session_usage()})
                        return

                    if action == "approve":
                        task = core.store.approve_task(task_id)
                        if not task:
                            self._send_json(404, {"error": f"任务不存在: {task_id}"})
                            return
                        core.send_or_update_task_card(task)
                        self._send_json(200, {"task": task})
                        return

                    if action == "cancel":
                        task = core.store.cancel_task(task_id, reason=str(body.get("reason") or "已取消"))
                        if not task:
                            self._send_json(404, {"error": f"任务不存在: {task_id}"})
                            return
                        core.send_or_update_task_card(task)
                        self._send_json(200, {"task": task, "quota": core.store.active_session_usage()})
                        return

                if path == "/v1/sessions/close":
                    ident = str(body.get("id") or body.get("session_key") or body.get("task_id") or "").strip()
                    if not ident:
                        raise ValueError("缺少 id / session_key / task_id")
                    closed = core.store.close_session(ident)
                    if not closed:
                        self._send_json(404, {"error": f"未找到会话: {ident}"})
                        return
                    self._send_json(200, {"session": closed, "quota": core.store.active_session_usage()})
                    return

                if path == "/v1/sessions/release-idle":
                    mins = int(body.get("idle_minutes") or core.cfg.sessions.idle_release_minutes)
                    released = core.store.release_idle_sessions(mins)
                    self._send_json(200, {"released": released, "quota": core.store.active_session_usage()})
                    return

                self._send_json(404, {"error": f"Not found: {path}"})
            except Exception as exc:
                self._send_json(400, {"error": str(exc)})

    server = ThreadingHTTPServer((core.cfg.api_host, core.cfg.api_port), Handler)
    server.daemon_threads = True
    return server
