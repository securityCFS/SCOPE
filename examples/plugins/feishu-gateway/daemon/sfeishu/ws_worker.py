"""Feishu WebSocket Long Connection worker using official lark-oapi SDK.

Runs in a dedicated daemon thread with its own asyncio event loop, so the loopback
HTTP server keeps serving even if Feishu credentials are not yet configured or WS reconnects.
All event handlers return immediately (<100ms ACK) by offloading slow Feishu API replies
to a bounded thread pool, satisfying Feishu's strict 3-second WebSocket ACK requirement.
"""

from __future__ import annotations

import asyncio
import json
import logging
import threading
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from .commands import FeishuBridgeCore
from .store import utcnow

log = logging.getLogger("sfeishu.ws")

VC_EVENT_TYPES = (
    "vc.bot.meeting_started_v1",
    "vc.bot.meeting_ended_v1",
    "vc.bot.meeting_invited_v1",
    "vc.bot.meeting_activity_v1",
    "vc.meeting.join_meeting_v1",
    "vc.meeting.leave_meeting_v1",
    "vc.meeting.meeting_ended_v1",
    "vc.meeting.meeting_started_v1",
    "vc.meeting.recording_ended_v1",
    "vc.meeting.recording_ready_v1",
    "vc.meeting.recording_started_v1",
    "vc.meeting.send_meeting_im_v1",
)

WS_DOMAINS = {
    "feishu": "https://open.feishu.cn",
    "lark": "https://open.larksuite.com",
}


def build_event_dispatcher(core: FeishuBridgeCore, executor: ThreadPoolExecutor) -> Any:
    import lark_oapi as lark
    from lark_oapi.event.callback.model.p2_card_action_trigger import (
        P2CardActionTrigger,
        P2CardActionTriggerResponse,
    )

    builder = lark.EventDispatcherHandler.builder("", "")

    def _submit_async(fn, *args) -> None:
        def _runner() -> None:
            try:
                fn(*args)
            except Exception:
                log.exception("Background Feishu event handler failed")

        executor.submit(_runner)

    def _make_vc_handler(event_type: str):
        def _handler(data: Any) -> None:
            header = getattr(data, "header", None)
            event_id = str(getattr(header, "event_id", "") or "")
            raw_event = getattr(data, "event", None)
            payload = raw_event if isinstance(raw_event, dict) else {}
            core.ws_status["connected"] = True
            core.ws_status["last_event_at"] = utcnow()
            _submit_async(core.ingest_vc_event, event_type, event_id, payload)

        return _handler

    for et in VC_EVENT_TYPES:
        builder.register_p2_customized_event(et, _make_vc_handler(et))

    def _on_im_message(data: Any) -> None:
        header = getattr(data, "header", None)
        event_id = str(getattr(header, "event_id", "") or "")
        raw_event = getattr(data, "event", None)
        if isinstance(raw_event, dict):
            payload = raw_event
        else:
            try:
                payload = json.loads(lark.JSON.marshal(raw_event)) if raw_event is not None else {}
            except Exception:
                payload = {}
        core.ws_status["connected"] = True
        core.ws_status["last_event_at"] = utcnow()
        _submit_async(core.ingest_im_message_event, event_id, payload)

    builder.register_p2_customized_event("im.message.receive_v1", _on_im_message)

    def _on_card_action(data: P2CardActionTrigger) -> P2CardActionTriggerResponse:
        core.ws_status["connected"] = True
        core.ws_status["last_event_at"] = utcnow()
        event = getattr(data, "event", None)
        operator = getattr(event, "operator", None)
        open_id = str(getattr(operator, "open_id", "") or "")
        action_obj = getattr(event, "action", None)
        value = getattr(action_obj, "value", None)
        if not isinstance(value, dict):
            value = {}
        result = core.handle_card_action(value, open_id=open_id)
        resp_dict: dict[str, Any] = {}
        if result.get("toast"):
            resp_dict["toast"] = result["toast"]
        if result.get("card"):
            resp_dict["card"] = {"type": "raw", "data": result["card"]}
        return P2CardActionTriggerResponse(resp_dict)

    builder.register_p2_card_action_trigger(_on_card_action)
    return builder.build()


class FeishuWSWorker(threading.Thread):
    def __init__(self, core: FeishuBridgeCore, stop_event: threading.Event) -> None:
        super().__init__(name="sfeishu-ws", daemon=True)
        self.core = core
        self.stop_event = stop_event
        self.executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="sfeishu-evt")

    def run(self) -> None:
        import lark_oapi as lark
        import lark_oapi.ws.client as lark_ws_client

        if not self.core.feishu.configured:
            msg = "FEISHU_APP_SECRET 未配置，WebSocket 长连接待机中（写入 ~/.config/scope-feishu/secrets.env 后重启服务即可连接）"
            self.core.ws_status["connected"] = False
            self.core.ws_status["last_error"] = msg
            log.warning(msg)
            return

        domain = WS_DOMAINS.get(self.core.cfg.feishu.domain, WS_DOMAINS["feishu"])
        dispatcher = build_event_dispatcher(self.core, self.executor)

        while not self.stop_event.is_set():
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            # lark_oapi.ws.client stores a module-level `loop`; bind it to this worker thread's loop.
            lark_ws_client.loop = loop
            try:
                client = lark.ws.Client(
                    self.core.cfg.feishu.app_id,
                    self.core.cfg.feishu.app_secret,
                    event_handler=dispatcher,
                    log_level=lark.LogLevel.INFO,
                    domain=domain,
                    auto_reconnect=True,
                )
                self.core.ws_status["last_error"] = ""
                self.core.ws_status["connected"] = True
                log.info("Starting Feishu WebSocket long connection (app_id=%s, domain=%s)", self.core.cfg.feishu.app_id, domain)
                client.start()
            except Exception as exc:
                self.core.ws_status["connected"] = False
                self.core.ws_status["last_error"] = str(exc)
                log.warning("Feishu WebSocket stopped (%s); retrying in 10s...", exc)
            finally:
                try:
                    loop.close()
                except Exception:
                    pass
            if self.stop_event.wait(10):
                break
        self.executor.shutdown(wait=False)
