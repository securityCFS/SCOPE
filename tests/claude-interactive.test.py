"""Linux protocol regression; fake CLI never contacts a model or real user session."""
import base64
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
import uuid

SOURCE = (base64.b64decode(os.environ["SCOPE_TEST_WORKER_B64"]).decode()
          if "SCOPE_TEST_WORKER_B64" in os.environ else
          (Path(__file__).resolve().parents[1] / "bridge/providers/claude-interactive.py").read_text())
FAKE = r'''#!/usr/bin/env python3
import json, sys, os, signal, time
from pathlib import Path

def emit(value): print(json.dumps(value), flush=True)
def text(value): emit({"type":"assistant", "message":{"content":[{"type":"text", "text":value}]}})
turn = 0
background = False
for line in sys.stdin:
    value = json.loads(line)
    if value.get("request", {}).get("subtype") == "initialize":
        emit({"type":"control_response", "response":{"request_id":"scope-init", "subtype":"success", "response":{"commands":[
            {"name":"compact", "description":"Free up context by summarizing", "argumentHint":"[instructions]"},
            {"name":"context", "description":"Visualize current context usage", "argumentHint":""},
        ]}}})
    elif value.get("request", {}).get("subtype") == "interrupt":
        rid = value.get("request_id", "")
        emit({"type":"control_response", "response":{"request_id": rid, "subtype":"success", "response":{}}})
        if rid.startswith("scope-steer-"):
            emit({"type":"result", "session_id":"native-id", "subtype":"error_during_execution", "is_error":True, "result":""})
    elif value.get("type") == "user":
        turn += 1
        prompt = value["message"]["content"]
        if prompt == "steer-hold-test":
            text("working on initial")
        elif prompt == "stop-test":
            signal.signal(signal.SIGINT, signal.SIG_IGN)
            Path("ready").write_text(str(os.getpid()))
            text("waiting")
        elif prompt == "risk-403-queue-test":
            Path("turns.log").write_text(str(turn))
            emit({"type": "control_request", "request_id": "perm-r1", "request": {"subtype": "can_use_tool", "tool_name": "Bash", "input": {"command": "echo hi"}}})
        elif prompt == "refusal-200-test":
            emit({"type": "stream_event", "event": {"type": "message_delta", "delta": {"stop_reason": "refusal", "stop_details": {"type": "refusal", "category": "cyber", "explanation": "Blocked by policy"}}}})
            emit({"type": "assistant", "message": {"stop_reason": "refusal", "stop_details": {"type": "refusal", "category": "cyber", "explanation": "Blocked by policy"}, "content": [{"type": "text", "text": "Cannot assist"}]}})
            emit({"type": "result", "session_id": "native-refusal", "is_error": False, "stop_reason": "refusal", "result": "Cannot assist"})
        elif prompt == "refusal-stream-only-test":
            emit({"type": "stream_event", "event": {"type": "message_delta", "delta": {"stop_reason": "refusal", "stop_details": {"type": "refusal", "category": "safety", "explanation": "Refused mid-stream"}}}})
            emit({"type": "result", "session_id": "native-refusal-2", "is_error": False, "result": ""})
        elif prompt == "thinking-telemetry-test":
            emit({"type": "stream_event", "event": {"type": "message_start"}})
            emit({"type": "stream_event", "event": {"type": "content_block_start", "content_block": {"type": "thinking"}}})
            emit({"type": "system", "subtype": "thinking_tokens", "tokens": 312})
            emit({"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "thinking_delta", "thinking": "verifying math"}}})
            time.sleep(0.15)
            text("done after thinking")
            emit({"type": "result", "session_id": "native-think", "is_error": False, "result": "done after thinking"})
        elif prompt == "rate-limit-retry-test":
            emit({"type": "system", "subtype": "api_retry", "retryAttempt": 1, "maxRetries": 3, "retryInMs": 1000, "error": "429 Too Many Requests"})
            emit({"type": "rate_limit_event", "rate_limit_info": {"status": "rejected", "rateLimitType": "five_hour", "resetsAt": 1796000000}})
            emit({"type": "assistant", "isApiErrorMessage": True, "error": "rate_limit", "message": {"model": "<synthetic>", "content": [{"type": "text", "text": "You've hit your limit"}]}})
            emit({"type": "result", "session_id": "native-rl", "is_error": True, "result": "You've hit your limit"})
        elif prompt == "plain-403-exit-test":
            print("<html><title>Attention Required! | Cloudflare</title></html>", flush=True)
            sys.exit(1)
        elif prompt == "/compact":
            emit({"type": "system", "subtype": "init", "session_id": "native-cmd", "slash_commands": ["compact", "context", "extra-skill"]})
            emit({"type": "system", "subtype": "status", "status": "compacting", "session_id": "native-cmd"})
            emit({"type": "system", "subtype": "status", "status": None, "compact_result": "success", "session_id": "native-cmd"})
            emit({"type": "system", "subtype": "compact_boundary", "session_id": "native-cmd", "compact_metadata": {"trigger": "manual", "pre_tokens": 27036, "post_tokens": 7153}})
            emit({"type": "user", "session_id": "native-cmd", "isReplay": True, "message": {"role": "user", "content": "<local-command-stdout>Compacted </local-command-stdout>"}})
            emit({"type": "result", "session_id": "native-cmd", "subtype": "success", "is_error": False, "result": "", "local_command": "compact"})
        elif prompt == "/compact empty":
            emit({"type": "system", "subtype": "init", "session_id": "native-cmd", "slash_commands": ["compact", "context"]})
            emit({"type": "assistant", "session_id": "native-cmd", "local_command_source": "<local-command-stderr>Error: No messages to compact</local-command-stderr>", "local_command_run": {"command": "compact", "args": ""}, "local_command_outcome": {"kind": "failed"}, "message": {"model": "<synthetic>", "content": [{"type": "text", "text": "Error: No messages to compact"}]}})
            emit({"type": "result", "session_id": "native-cmd", "subtype": "success", "is_error": False, "result": "", "local_command": "compact"})
        elif prompt == "/context":
            emit({"type": "system", "subtype": "init", "session_id": "native-cmd", "slash_commands": ["compact", "context"]})
            emit({"type": "assistant", "session_id": "native-cmd", "local_command_source": "<local-command-stdout>## Context Usage</local-command-stdout>", "local_command_run": {"command": "context", "args": ""}, "message": {"model": "<synthetic>", "content": [{"type": "text", "text": "## Context Usage\n\nTokens: 15.5k / 400k"}]}})
            emit({"type": "result", "session_id": "native-cmd", "subtype": "success", "is_error": False, "result": "## Context Usage\n\nTokens: 15.5k / 400k", "local_command": "context"})
        elif prompt == "local-bash-bg-test":
            import threading
            emit({"type": "system", "subtype": "task_started", "task_id": "bash-bg-1", "task_type": "local_bash", "is_backgrounded": True, "description": "Wait for training script"})
            emit({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "tu-bg-1", "name": "Bash", "input": {"command": "sleep 1", "run_in_background": True}}]}})
            emit({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "tu-bg-1", "content": "Command running in background with ID: bash-bg-1. You will be notified when it completes.", "is_error": False}]}})
            text("started background script")
            emit({"type": "result", "session_id": "native-bg-bash", "is_error": False, "result": "started background script"})
            emit({"type": "system", "subtype": "session_state_changed", "state": "idle"})
            def finish_bg():
                time.sleep(0.5)
                emit({"type": "system", "subtype": "task_notification", "task_id": "bash-bg-1", "status": "completed", "summary": "Training finished"})
                # Simulate realistic 0.3s gap between task_notification and Claude waking up for follow-up turn.
                time.sleep(0.3)
                emit({"type": "system", "subtype": "session_state_changed", "state": "running"})
                text("background script finished, starting fine-tune")
                emit({"type": "result", "session_id": "native-bg-bash", "is_error": False, "result": "background script finished, starting fine-tune"})
                emit({"type": "system", "subtype": "session_state_changed", "state": "idle"})
            threading.Thread(target=finish_bg, daemon=True).start()
        elif prompt == "promoted-bash-and-ambient-test":
            import threading
            emit({"type": "system", "subtype": "task_started", "task_id": "amb-1", "task_type": "monitor_ws", "ambient": True, "description": "ambient monitor"})
            emit({"type": "system", "subtype": "task_started", "task_id": "fg-1", "task_type": "local_bash", "is_backgrounded": False, "description": "foreground then backgrounded"})
            emit({"type": "system", "subtype": "task_updated", "task_id": "fg-1", "task_type": "local_bash", "patch": {"is_backgrounded": True}})
            text("promoted to background")
            emit({"type": "result", "session_id": "native-promoted", "is_error": False, "result": "promoted to background"})
            emit({"type": "system", "subtype": "session_state_changed", "state": "idle"})
            def finish_promoted():
                time.sleep(0.4)
                emit({"type": "system", "subtype": "background_tasks_changed", "tasks": [{"task_id": "amb-1", "task_type": "monitor_ws", "ambient": True}]})
                time.sleep(0.2)
                text("promoted done")
                emit({"type": "result", "session_id": "native-promoted", "is_error": False, "result": "promoted done"})
            threading.Thread(target=finish_promoted, daemon=True).start()
        elif prompt == "stream-burst-throttle-test":
            for i in range(40):
                emit({"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": f"tok{i} "}}})
                time.sleep(0.008)
            text("burst complete")
            emit({"type": "result", "session_id": "native-burst", "is_error": False, "result": "burst complete"})
        elif prompt == "detached-child-survives-test":
            import subprocess as _sp
            # Spawn a detached background script in the SAME process group (like `nohup sleep 30 &`).
            bg = _sp.Popen(["sleep", "30"], stdin=_sp.DEVNULL, stdout=_sp.DEVNULL, stderr=_sp.DEVNULL)
            Path("detached.pid").write_text(str(bg.pid))
            text("launched detached")
            emit({"type": "result", "session_id": "native-detached", "is_error": False, "result": "launched detached"})
            # Ignore EOF so worker hits closing timeout / normal termination path.
            time.sleep(30)
        elif turn == 1:
            if prompt == "question-test":
                emit({"type":"control_request", "request_id":"question-1", "request":{"subtype":"can_use_tool", "tool_name":"AskUserQuestion", "input":{"questions":[{"question":"Colors?", "multiSelect":True, "options":[{"label":"Red"},{"label":"Green"}]}]}}})
                continue
            if prompt == "subagent-workflow-test":
                emit({"type":"assistant", "message":{"content":[{"type":"tool_use", "id":"toolu_sub1", "name":"Agent", "input":{"description":"Audit timeout config", "subagent_type":"Explore", "prompt":"Check timeouts in bridge/"}}]}})
                emit({"type":"assistant", "parent_tool_use_id":"toolu_sub1", "message":{"content":[{"type":"thinking", "thinking":"Checking bridge files"}, {"type":"tool_use", "id":"sub_tu_1", "name":"Grep", "input":{"pattern":"TIMEOUT"}}]}})
                emit({"type":"user", "parent_tool_use_id":"toolu_sub1", "message":{"content":[{"type":"tool_result", "tool_use_id":"sub_tu_1", "content":"bridge/server.mjs:10: TIMEOUT=30"}]}})
                emit({"type":"stream_event", "parent_tool_use_id":"toolu_sub1", "event":{"type":"content_block_delta", "delta":{"type":"text_delta", "text":"Partial report"}}})
                emit({"type":"assistant", "parent_tool_use_id":"toolu_sub1", "message":{"content":[{"type":"text", "text":"Final audit report"}]}})
                emit({"type":"user", "message":{"content":[{"type":"tool_result", "tool_use_id":"toolu_sub1", "content":"Done"}]}})
                text("subagent done")
                emit({"type":"result", "session_id":"native-id", "is_error":False, "result":"subagent done"})
                continue
            if prompt == "background-test":
                background = True
                emit({"type":"system", "subtype":"session_state_changed", "state":"running"})
                emit({"type":"system", "subtype":"task_started", "task_id":"agent-1", "task_type":"local_agent"})
                emit({"type":"result", "is_error":False, "result":"delegated"})
                time.sleep(0.4)
            text("progress before approval")
            emit({"type":"control_request", "request_id":"permission-1", "request":{"subtype":"can_use_tool", "tool_name":"Write", "input":{"file_path":"allowed.txt", "content":"test"}}})
        else:
            text(prompt)
            emit({"type":"result", "session_id":"native-id", "is_error":False, "result":prompt})
    elif value.get("type") == "control_response":
        response = value["response"]["response"]
        if response["behavior"] == "allow":
            if value["response"]["request_id"] == "perm-r1":
                emit({"type": "assistant", "isApiErrorMessage": True, "error": "unknown", "message": {"model": "<synthetic>", "content": [{"type": "text", "text": 'API Error: 403 {"error":{"type":"forbidden","message":"Request not allowed"}}'}]}})
                emit({"type": "result", "session_id": "native-403", "is_error": True, "subtype": "error_during_execution", "errors": [{"message": 'API Error: 403 {"error":{"type":"forbidden","message":"Request not allowed"}}'}], "result": None})
                continue
            if value["response"]["request_id"] == "question-1":
                assert response["updatedInput"]["answers"] == {"Colors?":"Red, Green"}
                assert response["updatedInput"]["questions"][0]["multiSelect"] is True
                text("answered")
                emit({"type":"result", "session_id":"native-id", "is_error":False, "result":"answered"})
                continue
            assert response["updatedInput"] == {"file_path":"allowed.txt", "content":"test"}
            Path("allowed.txt").write_text("test")
        if background:
            emit({"type":"system", "subtype":"task_notification", "task_id":"agent-1"})
            emit({"type":"system", "subtype":"session_state_changed", "state":"idle"})
        text(response["behavior"])
        emit({"type":"result", "session_id":"native-id", "is_error":False, "result":response["behavior"]})
'''

class InteractiveTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix="scope-stream-fixture-")
        self.addCleanup(self.folder.cleanup)
        self.home = Path(self.folder.name)
        self.root = self.home / ".local/state/scope/runs" / str(uuid.uuid4())
        self.root.mkdir(parents=True)
        self.fake = self.home / "fake-claude"
        self.fake.write_text(FAKE)
        self.fake.chmod(0o700)
        self.sequence = 0
        self.env = {**os.environ, "HOME": str(self.home)}

    def start(self, prompt="first"):
        payload = dict(id=self.root.name, cwd=str(self.home), executable=str(self.fake), prompt=prompt, permissionMode="default")
        (self.root / "claude-config.json").write_text(json.dumps(payload))
        self.worker = subprocess.Popen([sys.executable, "-c", SOURCE, self.root.name], env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(self.cleanup_worker)

    def cleanup_worker(self):
        if self.worker.poll() is None: self.worker.terminate()
        self.worker.wait(timeout=5)

    def wait(self, predicate, timeout=5):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            snapshot = self.root / "interactive.json"
            if snapshot.exists():
                value = json.loads(snapshot.read_text())
                if predicate(value): return value
            time.sleep(0.05)
        self.fail(f"Snapshot did not match: {snapshot.read_text() if snapshot.exists() else 'missing'}")

    def control(self, action, **data):
        self.sequence += 1
        value = dict(id=str(uuid.uuid4()), action=action, _sequence=self.sequence, **data)
        with (self.root / "control.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            (self.root / "controls" / (value["id"] + ".json")).write_text(json.dumps(value))
        return value["id"]

    def test_live_approval_and_ordered_followups_preserve_input(self):
        self.start()
        live = self.wait(lambda v: v["status"] == "waiting_permission")
        self.assertEqual(live["events"][0]["text"], "progress before approval")
        self.control("message", prompt="followup-one")
        self.control("message", prompt="followup-two")
        self.control("permission", requestId="permission-1", decision="allow")
        done = self.wait(lambda v: v["status"] == "completed")
        self.assertEqual((self.home / "allowed.txt").read_text(), "test")
        texts = [e["text"] for e in done["events"] if e["kind"] == "assistant"]
        self.assertEqual(texts[-2:], ["followup-one", "followup-two"])
        self.assertEqual(done["sessionId"], "native-id")
        self.worker.wait(timeout=3)

    def test_denied_tool_never_runs(self):
        self.start()
        self.wait(lambda v: v["status"] == "waiting_permission")
        self.control("permission", requestId="permission-1", decision="deny")
        self.wait(lambda v: v["status"] == "completed")
        self.assertFalse((self.home / "allowed.txt").exists())

    def test_incomplete_answer_does_not_consume_request(self):
        self.start("question-test")
        self.wait(lambda v: v["status"] == "waiting_permission")
        rid = self.control("permission", requestId="question-1", decision="allow", answers={})
        invalid = self.wait(lambda v: any(c["id"] == rid for c in v["controlResults"]))
        self.assertEqual(invalid["controlResults"][-1]["status"], "rejected")
        self.assertEqual(invalid["permissions"][0]["id"], "question-1")
        self.control("permission", requestId="question-1", decision="allow", answers={"Colors?":"Red, Green"})
        self.assertEqual(self.wait(lambda v: v["status"] == "completed")["text"], "answered")

    def test_background_result_does_not_close_approval_channel(self):
        self.start("background-test")
        live = self.wait(lambda v: v["status"] == "waiting_permission")
        self.assertEqual(live["subagents"][0]["status"], "working")
        self.control("permission", requestId="permission-1", decision="allow")
        done = self.wait(lambda v: v["status"] == "completed")
        self.assertEqual(done["subagents"][0]["status"], "completed")
        self.assertEqual(done["text"], "allow")
        self.assertTrue((self.home / "allowed.txt").exists())

    def test_live_subagent_workflow_captures_parent_tool_use_steps(self):
        self.start("subagent-workflow-test")
        done = self.wait(lambda v: v["status"] == "completed")
        self.assertEqual(len(done["subagents"]), 1)
        sub = done["subagents"][0]
        self.assertEqual(sub["id"], "toolu_sub1")
        self.assertEqual(sub["toolUseId"], "toolu_sub1")
        self.assertEqual(sub["status"], "completed")
        self.assertTrue(sub.get("hasWorkflow"))
        kinds = [s["kind"] for s in sub.get("steps", [])]
        self.assertEqual(kinds, ["prompt", "thinking", "tool", "assistant"])
        self.assertEqual(sub["steps"][2]["toolName"], "Grep")
        self.assertIn("TIMEOUT=30", sub["steps"][2]["output"])
        self.assertEqual(sub["steps"][3]["text"], "Final audit report")

    def test_stop_escalates_only_owned_process_group(self):
        external = subprocess.Popen(["sleep", "30"])
        self.addCleanup(lambda: (external.terminate(), external.wait()))
        self.start("stop-test")
        self.wait(lambda v: bool(v["events"]))
        owned_pid = int((self.home / "ready").read_text())
        self.control("stop")
        self.wait(lambda v: v["status"] == "stopping")
        self.wait(lambda v: v["status"] == "stopped", timeout=14)
        with self.assertRaises(ProcessLookupError): os.kill(owned_pid, 0)
        self.assertIsNone(external.poll())

    def test_risk_control_403_classifies_and_cancels_queued_followups(self):
        self.start("risk-403-queue-test")
        self.wait(lambda v: v["status"] == "waiting_permission")
        self.control("message", prompt="should-never-be-sent")
        self.control("permission", requestId="perm-r1", decision="allow")
        done = self.wait(lambda v: v["status"] == "failed")
        self.assertEqual(done["errorCode"], "claude_risk_control")
        self.assertIn("403", done["error"])
        self.assertIn("Request not allowed", done.get("errorDetail", ""))
        self.assertEqual(done["text"], "")
        self.assertFalse(any(e["kind"] == "assistant" and "Request not allowed" in e.get("text", "") for e in done["events"]))
        self.assertTrue(any(e["kind"] == "permission" and "已取消 1 条" in e.get("text", "") for e in done["events"]))
        self.assertEqual((self.home / "turns.log").read_text(), "1")
        self.worker.wait(timeout=3)

    def test_http_200_policy_refusal_marks_failed_even_when_is_error_false(self):
        self.start("refusal-200-test")
        done = self.wait(lambda v: v["status"] == "failed")
        self.assertEqual(done["errorCode"], "claude_policy_refusal")
        self.assertIn("cyber", done["error"])
        self.assertIn("Blocked by policy", done.get("errorDetail", ""))
        self.worker.wait(timeout=3)

    def test_rate_limit_event_and_api_retry_surface_structured_error(self):
        self.start("rate-limit-retry-test")
        done = self.wait(lambda v: v["status"] == "failed")
        self.assertEqual(done["errorCode"], "claude_rate_limit")
        self.assertEqual(done["rateLimit"]["status"], "rejected")
        self.assertTrue(any(e["kind"] == "system_notice" for e in done["events"]))
        self.worker.wait(timeout=3)

    def test_plain_stdout_waf_403_exit_is_not_dropped(self):
        self.start("plain-403-exit-test")
        done = self.wait(lambda v: v["status"] == "failed")
        self.assertEqual(done["errorCode"], "claude_risk_control")
        self.assertIn("Cloudflare", done.get("errorDetail", ""))
        self.worker.wait(timeout=3)

    def test_steer_queue_promotion_and_cancel_swallow_interrupt_error(self):
        self.start("steer-hold-test")
        self.wait(lambda v: any(e.get("text") == "working on initial" for e in v.get("events", [])))
        q1 = self.control("message", prompt="q-first", mode="queue")
        q2 = self.control("message", prompt="q-cancel", mode="queue")
        q3 = self.control("message", prompt="q-promote-steer", mode="queue")
        snap = self.wait(lambda v: len(v.get("queue", [])) == 3)
        self.assertEqual([q["id"] for q in snap["queue"]], [q1, q2, q3])
        self.control("cancel_queued", queueId=q2)
        self.wait(lambda v: len(v.get("queue", [])) == 2)
        self.control("steer", queueId=q3)
        done = self.wait(lambda v: v["status"] == "completed")
        self.assertEqual(done.get("error"), None)
        texts = [e["text"] for e in done["events"] if e["kind"] == "assistant"]
        self.assertEqual(texts[-2:], ["q-promote-steer", "q-first"])
        user_events = [e for e in done["events"] if e["kind"] == "user"]
        self.assertEqual([e["text"] for e in user_events], ["q-promote-steer", "q-first"])
        self.assertTrue(user_events[0].get("steered"))
        self.assertEqual(done.get("queue"), [])
        self.worker.wait(timeout=3)

    def test_direct_mid_turn_steer_mode(self):
        self.start("steer-hold-test")
        self.wait(lambda v: any(e.get("text") == "working on initial" for e in v.get("events", [])))
        self.control("message", prompt="steer-direct", mode="steer")
        done = self.wait(lambda v: v["status"] == "completed")
        self.assertEqual(done["text"], "steer-direct")
        self.assertEqual(done.get("error"), None)
        self.worker.wait(timeout=3)

    def test_native_compact_preserves_command_metadata_and_surfaces_boundary(self):
        self.start("/compact")
        done = self.wait(lambda v: v["status"] == "completed")
        by_name = {c["name"]: c for c in done.get("commands", [])}
        self.assertEqual(by_name["compact"]["description"], "Free up context by summarizing")
        self.assertEqual(by_name["compact"]["argumentHint"], "[instructions]")
        self.assertIn("extra-skill", by_name)
        notes = [e["text"] for e in done["events"] if e["kind"] == "permission"]
        self.assertEqual(notes, ["上下文已压缩（27.0k → 7.2k tokens）"])
        self.assertFalse(any(e.get("subtype") == "compacting" for e in done["events"]))
        self.worker.wait(timeout=3)

    def test_native_local_command_error_and_markdown_output_are_not_dropped(self):
        self.start("/compact empty")
        done = self.wait(lambda v: v["status"] == "completed")
        notices = [e["text"] for e in done["events"] if e["kind"] == "system_notice"]
        self.assertTrue(any("No messages to compact" in t for t in notices))
        self.worker.wait(timeout=3)

    def test_native_context_synthetic_markdown_renders_as_assistant(self):
        self.start("/context")
        done = self.wait(lambda v: v["status"] == "completed")
        asst = [e["text"] for e in done["events"] if e["kind"] == "assistant"]
        self.assertTrue(any("Context Usage" in t for t in asst))
        self.worker.wait(timeout=3)

    def test_local_bash_background_task_stays_alive_until_followup_turn(self):
        self.start("local-bash-bg-test")
        # While background bash is active, worker must stay running with a live bg_task notice.
        running = self.wait(lambda v: any(e.get("subtype") == "bg_task" for e in v.get("events", [])))
        self.assertEqual(running["status"], "running")
        # Even after background bash finishes and a 0.3s gap elapses, worker stays open for Claude's follow-up turn.
        done = self.wait(lambda v: v["status"] == "completed", timeout=6)
        self.assertEqual(done["text"], "background script finished, starting fine-tune")
        self.assertFalse(any(e.get("subtype") == "bg_task" for e in done.get("events", [])))
        self.worker.wait(timeout=3)

    def test_promoted_bash_stays_alive_and_ambient_monitor_does_not_hang(self):
        self.start("promoted-bash-and-ambient-test")
        done = self.wait(lambda v: v["status"] == "completed", timeout=6)
        self.assertEqual(done["text"], "promoted done")
        self.worker.wait(timeout=3)

    def test_normal_completion_does_not_kill_detached_background_script(self):
        self.start("detached-child-survives-test")
        # Wait until fake Claude has written detached.pid and emitted result.
        self.wait(lambda v: (self.home / "detached.pid").exists(), timeout=5)
        bg_pid = int((self.home / "detached.pid").read_text())
        def cleanup_bg():
            try: os.kill(bg_pid, 15)
            except ProcessLookupError: pass
        self.addCleanup(cleanup_bg)
        # Worker closes stdin and terminates ONLY child after 15s (not killpg).
        done = self.wait(lambda v: v["status"] == "completed", timeout=22)
        self.assertEqual(done["text"], "launched detached")
        self.worker.wait(timeout=5)
        # Detached background script sharing child's PGID MUST still be alive!
        os.kill(bg_pid, 0)

    def test_stream_only_refusal_fails_turn_and_sets_safety_blocked_activity(self):
        self.start("refusal-stream-only-test")
        done = self.wait(lambda v: v["status"] == "failed")
        self.assertEqual(done["errorCode"], "claude_policy_refusal")
        self.assertEqual(done["activity"]["phase"], "safety_blocked")
        self.assertTrue(len(done["activity"]["safetyBlocks"]) >= 1)
        self.worker.wait(timeout=3)

    def test_thinking_tokens_and_deltas_populate_live_activity_telemetry(self):
        self.start("thinking-telemetry-test")
        done = self.wait(lambda v: v["status"] == "completed")
        act = done["activity"]
        self.assertIsNotNone(act["initializedAt"])
        self.assertIsNotNone(act["firstApiEventAt"])
        self.assertEqual(act["thinkingTokens"], 312)
        self.assertGreaterEqual(act["thinkingChars"], len("verifying math"))
        self.assertEqual(act["phase"], "completed")
        self.worker.wait(timeout=3)

    def test_streaming_burst_throttles_interactive_snapshot_writes(self):
        self.start("stream-burst-throttle-test")
        seen_inodes = set()
        snap_path = self.root / "interactive.json"
        deadline = time.monotonic() + 6
        done = None
        while time.monotonic() < deadline:
            try:
                st = snap_path.stat()
                seen_inodes.add((st.st_ino, st.st_mtime_ns))
                data = json.loads(snap_path.read_text())
                if data.get("status") == "completed":
                    done = data
                    break
            except (FileNotFoundError, ValueError):
                pass
            time.sleep(0.005)
        self.assertIsNotNone(done)
        self.assertEqual(done["text"], "burst complete")
        self.assertLessEqual(len(seen_inodes), 8, f"expected throttled writes, saw {len(seen_inodes)} revisions")
        self.worker.wait(timeout=3)

if __name__ == "__main__": unittest.main()
