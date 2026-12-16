"""Unit tests for scope-feishud (store, session quota enforcement, commands, HTTP API)."""

from __future__ import annotations

import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import MagicMock

import httpx

from sfeishu.commands import FeishuBridgeCore, parse_command_args
from sfeishu.config import Config, FeishuConfig, RepoPreset, SessionConfig, TrustConfig, ensure_config_dir, load_config
from sfeishu.feishu_api import FeishuClient
from sfeishu.server import create_server
from sfeishu.store import Store


def _make_config(tmp: Path, *, max_sessions: int = 2, allowed_open_ids: tuple[str, ...] = ("ou_owner",)) -> Config:
    return Config(
        config_dir=tmp / "cfg",
        data_dir=tmp / "data",
        api_host="127.0.0.1",
        api_port=0,
        api_token="test-secret-token",
        feishu=FeishuConfig(app_id="cli_test", app_secret="", ws_enabled=False, create_feishu_task=False),
        trust=TrustConfig(allowed_open_ids=allowed_open_ids, allow_all_tenant_users=False),
        sessions=SessionConfig(
            max_active_sessions=max_sessions,
            default_host="@local",
            default_provider="codex",
            default_cwd="~/projects/SCOPE",
            repos={
                "scope": RepoPreset(alias="scope", host="@local", cwd="~/projects/SCOPE", provider="codex"),
                "ml": RepoPreset(alias="ml", host="gpu-1", cwd="~/train", provider="claude"),
            },
        ),
    )


class TestScopeFeishu(unittest.TestCase):
    def test_parse_command_args(self) -> None:
        opts, body = parse_command_args("@scope provider=claude host=gpu-1 检查训练脚本 bug")
        self.assertEqual(opts, {"repo": "scope", "provider": "claude", "host": "gpu-1"})
        self.assertEqual(body, "检查训练脚本 bug")

        opts2, body2 = parse_command_args("直接提问不带参数")
        self.assertEqual(opts2, {})
        self.assertEqual(body2, "直接提问不带参数")

    def test_session_quota_blocking_followup_bypass_and_auto_requeue(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            store = Store(Path(d) / "state.db", default_max_sessions=2)
            try:
                t1 = store.create_task(prompt="task 1", kind="dev_task")
                t2 = store.create_task(prompt="task 2", kind="dev_task")
                t3 = store.create_task(prompt="task 3", kind="dev_task")

                c1 = store.claim_task(t1["id"], claimant="scope")
                self.assertTrue(c1["claimed"])
                store.bind_session(t1["id"], session_key="codex:@local:s1")

                c2 = store.claim_task(t2["id"], claimant="scope")
                self.assertTrue(c2["claimed"])
                store.bind_session(t2["id"], session_key="codex:@local:s2")

                # 3rd new session MUST be blocked by max_active_sessions=2
                c3 = store.claim_task(t3["id"], claimant="scope")
                self.assertFalse(c3["claimed"])
                self.assertTrue(c3["blocked_by_limit"])
                self.assertEqual(store.get_task(t3["id"])["status"], "queued_limit")

                # Follow-up reusing existing session s1 MUST bypass the new-session limit!
                tf = store.create_task(prompt="follow up on s1", kind="followup", target_session_key="codex:@local:s1")
                cf = store.claim_task(tf["id"], claimant="scope")
                self.assertTrue(cf["claimed"])

                # Closing s1 frees slot AND auto-promotes t3 from queued_limit -> pending!
                store.close_session(t1["id"])
                self.assertEqual(store.get_task(t3["id"])["status"], "pending")
                c3_retry = store.claim_task(t3["id"], claimant="scope")
                self.assertTrue(c3_retry["claimed"])

                # Raising limit also promotes queued_limit tasks
                t4 = store.create_task(prompt="task 4", kind="dev_task")
                c4 = store.claim_task(t4["id"], claimant="scope")
                self.assertTrue(c4["blocked_by_limit"])
                store.set_max_active_sessions(5)
                self.assertEqual(store.get_task(t4["id"])["status"], "pending")
            finally:
                store.close()

    def test_plugin_stricter_limit_overrides_daemon_limit(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            store = Store(Path(d) / "state.db", default_max_sessions=5)
            try:
                t1 = store.create_task(prompt="task 1")
                t2 = store.create_task(prompt="task 2")
                self.assertTrue(store.claim_task(t1["id"], plugin_max_sessions=1)["claimed"])
                store.bind_session(t1["id"], session_key="codex:@local:s1")
                res = store.claim_task(t2["id"], plugin_max_sessions=1)
                self.assertFalse(res["claimed"])
                self.assertTrue(res["blocked_by_limit"])
                self.assertEqual(res["max"], 1)
            finally:
                store.close()

    def test_trust_fail_closed_and_commands(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = _make_config(Path(d), max_sessions=2, allowed_open_ids=("ou_owner",))
            store = Store(cfg.db_path, default_max_sessions=cfg.sessions.max_active_sessions)
            feishu = FeishuClient(cfg.feishu)
            core = FeishuBridgeCore(cfg, store, feishu)
            try:
                # Untrusted user is rejected cleanly
                r_bad = core.handle_text_command("/task hack", source="im", open_id="ou_stranger")
                self.assertFalse(r_bad["trusted"])
                self.assertEqual(len(store.list_tasks()), 0)

                # Trusted owner creates a task targeting @ml preset
                r_ok = core.handle_text_command("/task @ml 修复评测脚本", source="im", open_id="ou_owner", chat_id="oc_1")
                self.assertEqual(r_ok["command"], "/task")
                t = r_ok["task"]
                self.assertEqual(t["host"], "gpu-1")
                self.assertEqual(t["provider"], "claude")
                self.assertEqual(t["cwd"], "~/train")

                # VC meeting event deduplication & in-meeting /ask command
                ev = {
                    "meeting": {"id": "m_100", "meeting_no": "123456789", "topic": "周会"},
                    "message": {"content": json.dumps({"text": "/ask @scope 这个接口怎么改"}), "sender": {"id": {"open_id": "ou_owner"}}},
                }
                r_vc = core.ingest_vc_event("vc.meeting.send_meeting_im_v1", "evt_001", ev)
                self.assertEqual(r_vc["command"], "/ask")
                r_dup = core.ingest_vc_event("vc.meeting.send_meeting_im_v1", "evt_001", ev)
                self.assertTrue(r_dup["duplicate"])

                # VC meeting activity (live voice transcript + in-meeting chat)
                act = {
                    "meeting": {"meeting_id": "m_200", "meeting_no": "987654321", "meeting_title": "架构评审"},
                    "transcript_received_items": [
                        {"speaker": {"id": "ou_owner", "user_name": "Alice"}, "text": "我们先看下飞书插件限流逻辑", "sentence_id": "s_1"},
                    ],
                    "chat_received_items": [
                        {"operator": {"id": "ou_owner", "user_name": "Alice"}, "message_id": "cm_1", "content": json.dumps({"text": "/ask @scope 限流逻辑怎么测"})},
                    ],
                }
                added = core.ingest_meeting_activity_item("m_200", act, fallback_event_id="ev_act_1")
                self.assertEqual(added, 2)
                m_events = store.list_meeting_events("m_200")
                self.assertEqual(m_events[0]["event_type"], "vc.transcript")
                self.assertIn("限流逻辑", m_events[0]["content"])

                # Spaced meeting number /join 880 983 599 parses cleanly
                feishu.vc_bot_join = MagicMock(return_value={"meeting_id": "m_spaced"})
                r_join = core.handle_text_command("/join 880 983 599", source="im", open_id="ou_owner", chat_id="oc_1")
                self.assertEqual(r_join["command"], "/join")
                feishu.vc_bot_join.assert_called_with("880983599", password="")

                # Zero-Doubao native audio chunk ingestion -> transcript + decision + awaiting task
                core.audio.analyze_wav = MagicMock(return_value={
                    "conversation_id": "conv_audio_1",
                    "duration_seconds": 8.2,
                    "transcript": "我们决定限流上限设为 3，请建个任务",
                    "decisions": ["限流上限设为 3"],
                    "action_items": [{"title": "实现限流", "prompt": "实现并发上限为 3", "repo": "scope"}],
                    "wake_question": "",
                })
                started = core.start_local_meeting(topic="测试周会", repo="scope")
                mid_local = started["meeting"]["meeting_id"]
                aud_res = core.ingest_audio_chunk(mid_local, wav_bytes=b"RIFF" + b"\x00" * 60, seq=1, speaker_track="remote", auto_create_tasks=True)
                self.assertEqual(aud_res["decisions"], ["限流上限设为 3"])
                self.assertEqual(len(aud_res["created_tasks"]), 1)
                self.assertEqual(aud_res["created_tasks"][0]["status"], "awaiting_approval")

                # Dynamic /backend switch with agy alias
                r_be = core.handle_text_command("/backend agy gemini-4-hydrogen-medium", source="im", open_id="ou_owner", chat_id="oc_1")
                self.assertEqual(r_be["command"], "/backend")
                resolved = core.resolve_target({})
                self.assertEqual(resolved["provider"], "antigravity")
                self.assertEqual(resolved["model"], "gemini-4-hydrogen-medium")

                # Card action approves or cancels cleanly
                card_res = core.handle_card_action({"action": "cancel_task", "task_id": t["id"]}, open_id="ou_owner")
                self.assertIn("已取消", card_res["toast"]["content"])
                self.assertEqual(store.get_task(t["id"])["status"], "cancelled")
            finally:
                feishu.close()
                store.close()

    def test_loopback_http_api_auth_and_lifecycle(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = _make_config(Path(d), max_sessions=1)
            store = Store(cfg.db_path, default_max_sessions=1)
            feishu = FeishuClient(cfg.feishu)
            core = FeishuBridgeCore(cfg, store, feishu)
            srv = create_server(core)
            port = srv.server_address[1]
            thread = threading.Thread(target=srv.serve_forever, daemon=True)
            thread.start()
            base = f"http://127.0.0.1:{port}"
            headers = {"Authorization": f"Bearer {cfg.api_token}"}
            try:
                # Missing auth -> 401
                self.assertEqual(httpx.get(f"{base}/v1/health").status_code, 401)
                # Valid auth -> 200
                h = httpx.get(f"{base}/v1/health", headers=headers)
                self.assertEqual(h.status_code, 200)
                self.assertEqual(h.json()["quota"]["max"], 1)

                # Create 2 tasks, 1st claims, 2nd hits 429 session quota limit!
                t1 = httpx.post(f"{base}/v1/tasks", headers=headers, json={"prompt": "first"}).json()["task"]
                t2 = httpx.post(f"{base}/v1/tasks", headers=headers, json={"prompt": "second"}).json()["task"]
                self.assertEqual(httpx.post(f"{base}/v1/tasks/{t1['id']}/claim", headers=headers, json={}).status_code, 200)
                self.assertEqual(
                    httpx.post(f"{base}/v1/tasks/{t1['id']}/session", headers=headers, json={"session_key": "codex:@local:abc"}).status_code,
                    200,
                )
                r2 = httpx.post(f"{base}/v1/tasks/{t2['id']}/claim", headers=headers, json={})
                self.assertEqual(r2.status_code, 429)
                self.assertTrue(r2.json()["blocked_by_limit"])

                # Complete t1 -> slot freed -> t2 claims cleanly!
                self.assertEqual(
                    httpx.post(f"{base}/v1/tasks/{t1['id']}/complete", headers=headers, json={"ok": True, "reply_text": "done"}).status_code,
                    200,
                )
                self.assertEqual(httpx.post(f"{base}/v1/tasks/{t2['id']}/claim", headers=headers, json={}).status_code, 200)
            finally:
                srv.shutdown()
                srv.server_close()
                feishu.close()
                store.close()

    def test_init_and_load_config(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            paths = ensure_config_dir(Path(d))
            self.assertTrue(paths["config_path"].is_file())
            self.assertTrue(paths["token_path"].is_file())
            cfg = load_config(Path(d))
            self.assertEqual(cfg.sessions.max_active_sessions, 3)
            self.assertTrue(len(cfg.api_token) >= 20)


if __name__ == "__main__":
    unittest.main()
