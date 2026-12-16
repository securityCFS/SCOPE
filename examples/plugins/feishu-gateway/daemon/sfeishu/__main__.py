"""CLI entry point for scope-feishud."""

from __future__ import annotations

import argparse
import json
import logging
import signal
import sys
import threading
import time
from typing import Any

import httpx

from .commands import FeishuBridgeCore
from .config import Config, ensure_config_dir, load_config
from .feishu_api import FeishuClient
from .server import create_server
from .store import Store
from .ws_worker import FeishuWSWorker

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)
log = logging.getLogger("sfeishu")


def _api_call(cfg: Config, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
    url = f"http://{cfg.api_host}:{cfg.api_port}{path}"
    headers = {}
    if cfg.api_token:
        headers["Authorization"] = f"Bearer {cfg.api_token}"
    resp = httpx.request(method, url, headers=headers, json=body, timeout=20.0)
    data = resp.json() if resp.content else {}
    if resp.status_code >= 400:
        raise SystemExit(f"HTTP {resp.status_code}: {data.get('error') or resp.text}")
    return data


def cmd_serve(cfg: Config) -> int:
    store = Store(
        cfg.db_path,
        default_max_sessions=cfg.sessions.max_active_sessions,
        max_queued_tasks=cfg.sessions.max_queued_tasks,
    )
    feishu = FeishuClient(cfg.feishu)
    core = FeishuBridgeCore(cfg, store, feishu)
    http_server = create_server(core)
    stop_event = threading.Event()

    ws_worker = FeishuWSWorker(core, stop_event)
    if cfg.feishu.ws_enabled:
        ws_worker.start()

    # Background idle-session reaper (every 60s)
    def _reaper() -> None:
        while not stop_event.wait(60):
            try:
                released = store.release_idle_sessions(cfg.sessions.idle_release_minutes)
                if released:
                    log.info("Auto-released %d idle managed session(s): %s", len(released), released)
            except Exception as exc:
                log.warning("Idle reaper error: %s", exc)

    reaper_thread = threading.Thread(target=_reaper, name="sfeishu-reaper", daemon=True)
    reaper_thread.start()

    # Background meeting-activity poller (every 5s while any meeting is active)
    def _meeting_poller() -> None:
        while not stop_event.wait(5):
            try:
                added = core.poll_active_meetings()
                if added:
                    log.info("Captured %d new meeting transcript/chat event(s)", added)
            except Exception as exc:
                log.warning("Meeting activity poller error: %s", exc)

    poller_thread = threading.Thread(target=_meeting_poller, name="sfeishu-vc-poll", daemon=True)
    poller_thread.start()

    def _shutdown(signum: int, _frame: Any) -> None:
        log.info("Received signal %s, shutting down...", signum)
        stop_event.set()
        threading.Thread(target=http_server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _shutdown)
    signal.signal(signal.SIGTERM, _shutdown)

    log.info(
        "scope-feishud listening on http://%s:%d (app_id=%s, max_active_sessions=%d, secret_configured=%s)",
        cfg.api_host,
        cfg.api_port,
        cfg.feishu.app_id,
        store.get_max_active_sessions(),
        feishu.configured,
    )
    try:
        http_server.serve_forever(poll_interval=0.5)
    finally:
        stop_event.set()
        http_server.server_close()
        feishu.close()
        store.close()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="sfeishu", description="SCOPE Feishu daemon & CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("init-config", help="Initialize ~/.config/scope-feishu/{config.toml,secrets.env,api-token}")
    sub.add_parser("serve", help="Run loopback HTTP API + Feishu WebSocket long-connection worker")
    sub.add_parser("status", help="Show daemon health, WS status, and session quota")
    sub.add_parser("sessions", help="List managed SCOPE sessions and quota")
    sub.add_parser("tasks", help="List recent tasks")

    p_limit = sub.add_parser("limit", help="Get or set max allowed concurrent SCOPE sessions")
    p_limit.add_argument("value", nargs="?", type=int, help="New max_active_sessions (1-50)")

    p_close = sub.add_parser("close", help="Release a session quota slot by task_id or session_key")
    p_close.add_argument("id", help="task_id or session_key")

    p_join = sub.add_parser("join", help="Ask Feishu VC bot to join a 9-digit meeting")
    p_join.add_argument("meeting_no", help="9-digit Feishu meeting number")
    p_join.add_argument("--password", default="", help="Optional meeting password")
    p_join.add_argument("--repo", default="", help="Optional repo preset alias")

    p_min = sub.add_parser("minutes", help="Export meeting minutes to Feishu Cloud Doc")
    p_min.add_argument("meeting_id", nargs="?", default="", help="Optional meeting_id (defaults to latest)")

    args = parser.parse_args(argv)

    if args.command == "init-config":
        paths = ensure_config_dir()
        print(json.dumps({k: str(v) for k, v in paths.items()}, indent=2, ensure_ascii=False))
        return 0

    cfg = load_config()
    if args.command == "serve":
        return cmd_serve(cfg)
    if args.command == "status":
        print(json.dumps(_api_call(cfg, "GET", "/v1/health"), indent=2, ensure_ascii=False))
        return 0
    if args.command == "sessions":
        print(json.dumps(_api_call(cfg, "GET", "/v1/sessions"), indent=2, ensure_ascii=False))
        return 0
    if args.command == "tasks":
        print(json.dumps(_api_call(cfg, "GET", "/v1/tasks?limit=30"), indent=2, ensure_ascii=False))
        return 0
    if args.command == "limit":
        if args.value is None:
            print(json.dumps(_api_call(cfg, "GET", "/v1/quota"), indent=2, ensure_ascii=False))
        else:
            print(json.dumps(_api_call(cfg, "POST", "/v1/quota", {"max_active_sessions": args.value}), indent=2, ensure_ascii=False))
        return 0
    if args.command == "close":
        print(json.dumps(_api_call(cfg, "POST", "/v1/sessions/close", {"id": args.id}), indent=2, ensure_ascii=False))
        return 0
    if args.command == "join":
        print(json.dumps(_api_call(cfg, "POST", "/v1/meetings/join", {"meeting_no": args.meeting_no, "password": args.password, "repo": args.repo}), indent=2, ensure_ascii=False))
        return 0
    if args.command == "minutes":
        mid = args.meeting_id or "latest"
        print(json.dumps(_api_call(cfg, "POST", f"/v1/meetings/{mid}/minutes", {}), indent=2, ensure_ascii=False))
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
