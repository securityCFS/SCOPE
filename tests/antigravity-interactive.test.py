"""Linux tests of real spool controls against an isolated fake ACP subprocess."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest

base_path = Path(__file__).with_name("claude-interactive.test.py")
spec = importlib.util.spec_from_file_location("scope_test_base", base_path)
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)
providers = base_path.parents[1] / "bridge/providers"
forms = (providers / "acp-forms.py").read_text()
base.SOURCE = "import types,sys\nm=types.ModuleType('scope_acp_forms')\nexec(" + repr(forms) + ",m.__dict__)\nsys.modules[m.__name__]=m\n" + (providers / "antigravity-interactive.py").read_text()
base.FAKE = r'''#!/usr/bin/env python3
import json, os, sys, threading, time
out_lock = threading.Lock()
def emit(value):
 with out_lock:
  print(json.dumps(dict(jsonrpc='2.0',**value)),flush=True)
def answer(i,result):emit(dict(id=i,result=result))
def fail(i,code,msg):emit(dict(id=i,error={'code':code,'message':msg}))
turn=0
active_pid=None
for line in sys.stdin:
 v=json.loads(line);method=v.get('method');p=v.get('params',{})
 if method=='initialize':
  assert p['clientCapabilities']['elicitation']=={'form':{}}
  answer(v['id'],{'protocolVersion':1})
 elif method in ('session/new','session/load'):answer(v['id'],{'sessionId':'test-session'})
 elif method in ('session/set_model','session/set_mode','session/set_config_option'):
  answer(v['id'],{})
  if method=='session/set_mode' and os.environ.get('FAKE_ACP_DELAY_COMMANDS'):
   delay=float(os.environ['FAKE_ACP_DELAY_COMMANDS'])
   def send_cmds():
    time.sleep(delay)
    emit(dict(method='session/update',params={'sessionId':'test-session','update':{'sessionUpdate':'available_commands_update','availableCommands':[{'name':'compact','description':'Compact history'},{'name':'plan','description':'Plan carefully'}]}}))
   threading.Thread(target=send_cmds,daemon=True).start()
 elif method=='session/prompt':
  turn+=1;prompt_id=v['id'];text=p['prompt'][0]['text']
  if active_pid is not None and os.environ.get('FAKE_ACP_REJECT_CONCURRENT'):
   fail(prompt_id,-32600,'Prompt already active')
   continue
  if active_pid is not None and os.environ.get('FAKE_ACP_NATIVE_STEER'):
   prev=active_pid;active_pid=prompt_id
   answer(prev,{'stopReason':'end_turn'})
   time.sleep(0.08)
   emit(dict(method='session/update',params={'sessionId':'test-session','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'STEERED_ALIVE:'+text}}}))
   answer(prompt_id,{'stopReason':'end_turn'});active_pid=None;continue
  if text=='/compact':
   answer(prompt_id,{'stopReason':'end_turn'});continue
  if text=='stop-test':active_pid=prompt_id;continue
  if text=='steer-hold-test':active_pid=prompt_id;continue
  if text=='disk-subagent-hold-test':
   brain=os.path.join(os.path.expanduser('~'),'.gemini','antigravity-cli','brain')
   p_dir=os.path.join(brain,'test-session','.system_generated','logs')
   c_dir=os.path.join(brain,'child-live-1','.system_generated','logs')
   os.makedirs(p_dir,exist_ok=True);os.makedirs(c_dir,exist_ok=True)
   now_iso=time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime())
   with open(os.path.join(p_dir,'transcript.jsonl'),'w') as f:
    f.write(json.dumps({'step_index':1,'type':'PLANNER_RESPONSE','status':'DONE','created_at':now_iso,'tool_calls':[{'name':'invoke_subagent','args':{'Role':'Background Worker','TypeName':'research','Prompt':'Do long job'}}]})+'\n')
    f.write(json.dumps({'step_index':2,'type':'GENERIC','status':'DONE','created_at':now_iso,'content':'Created the following subagent:\n{"conversationId":"child-live-1"}'})+'\n')
   with open(os.path.join(c_dir,'transcript.jsonl'),'w') as f:
    f.write(json.dumps({'step_index':1,'type':'GENERIC','status':'RUNNING','created_at':now_iso,'content':'Working...'})+'\n')
   emit(dict(method='session/update',params={'sessionId':'test-session','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'Spawned. '}}}))
   answer(prompt_id,{'stopReason':'end_turn'})
   if not os.environ.get('FAKE_ACP_KEEP_SUBAGENT_FOREVER'):
    def finish_child():
     time.sleep(0.55)
     done_iso=time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime())
     with open(os.path.join(c_dir,'transcript.jsonl'),'a') as f:
      f.write(json.dumps({'step_index':2,'type':'PLANNER_RESPONSE','status':'DONE','created_at':done_iso,'content':'done','tool_calls':[]})+'\n')
     emit(dict(method='session/update',params={'sessionId':'test-session','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'Subagent finished!'}}}))
    threading.Thread(target=finish_child,daemon=True).start()
   continue
  if text=='thought-plan-subagent-test':
   emit(dict(method='session/update',params={'sessionId':'test-session','update':{'sessionUpdate':'agent_thought_chunk','content':{'type':'text','text':'Thinking part 1. '}}}))
   emit(dict(method='session/update',params={'sessionId':'test-session','update':{'sessionUpdate':'agent_thought_chunk','content':{'type':'text','text':'Part 2.'}}}))
   emit(dict(method='session/update',params={'sessionId':'test-session','update':{'sessionUpdate':'plan','entries':[{'content':'Read code','status':'completed'},{'content':'Run checks','status':'in_progress'}]}}))
   emit(dict(method='session/update',params={'sessionId':'test-session','update':{'sessionUpdate':'tool_call','toolCallId':'call-sub-1','title':'Run invoke_subagent','rawInput':{'Role':'Code Reviewer','TypeName':'research','Prompt':'Check bridge'},'status':'in_progress'}}))
   emit(dict(method='session/update',params={'sessionId':'test-session','update':{'sessionUpdate':'tool_call_update','toolCallId':'call-sub-1','status':'completed','content':[{'type':'content','content':{'type':'text','text':'Created the following subagent:\n{"conversationId":"child-agy-99"}'}}]}}))
   emit(dict(method='session/update',params={'sessionId':'test-session','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'All done'}}}))
   answer(prompt_id,{'stopReason':'end_turn'});continue
  if turn>1:
   emit(dict(method='session/update',params={'sessionId':'test-session','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'REPLY:'+text+'|'}}}))
   answer(prompt_id,{'stopReason':'end_turn'});active_pid=None;continue
  if text=='permission-test':
   active_pid=prompt_id
   emit(dict(id=90,method='session/request_permission',params={'sessionId':'test-session','toolCall':{'title':'Write test','rawInput':{'path':'/tmp/test'}},'options':[{'optionId':'once','name':'Allow once','kind':'allow_once'},{'optionId':'no','name':'Reject','kind':'reject_once'}]}))
  else:
   active_pid=prompt_id
   emit(dict(id=90,method='elicitation/create',params={'sessionId':'test-session','mode':'form','message':'Choose colors','requestedSchema':{'type':'object','properties':{'colors':{'type':'array','items':{'anyOf':[{'const':'1','title':'Red'},{'const':'3','title':'Green'}]},'minItems':2}},'required':['colors']}}))
 elif method=='session/cancel':
  cancel_log=os.environ.get('FAKE_ACP_CANCEL_LOG')
  if cancel_log:
   with open(cancel_log,'a') as cf: cf.write('cancel\n')
  if active_pid is not None:
   answer(active_pid,{'stopReason':'cancelled'});active_pid=None
 elif v.get('id')==90 and 'result' in v:
  result=v['result']
  if result.get('action')=='accept':assert result['content']=={'colors':['1','3']}
  if result.get('outcome',{}).get('outcome')=='selected':assert result['outcome']['optionId'] in ['once','no']
  emit(dict(method='session/update',params={'sessionId':'test-session','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':json.dumps(result)}}}))
  answer(prompt_id,{'stopReason':'end_turn'});active_pid=None
'''

class AcpTest(unittest.TestCase):
    setUp = base.InteractiveTest.setUp
    start = base.InteractiveTest.start
    cleanup_worker = base.InteractiveTest.cleanup_worker
    wait = base.InteractiveTest.wait
    control = base.InteractiveTest.control

    def run_switched_session(self, original, target, failure="", unified=False):
        sid = "11111111-1111-1111-1111-111111111111"
        def data(profile):
            home = self.home / ".agy-profiles" / profile if profile else self.home
            return home / ".gemini/antigravity-cli"
        owner, account = data(original), data(target)
        for folder in (owner, account):
            (folder / "conversations").mkdir(parents=True)
            (folder / "antigravity-oauth-token").write_text(folder.name)
        database = owner / "conversations" / (sid + ".db")
        (owner / "conversation_summaries.db").touch()
        if unified:
            for k in ("SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY", "DISPLAY", "WAYLAND_DISPLAY"):
                self.env.pop(k, None)
            (account / "antigravity-oauth-token-unified").write_text("opaque")
            self.env["TEST_UNIFIED"] = "1"
        if failure != "missing":
            database.write_text("original history")
        (account / "conversations" / database.name).write_text("other history")
        self.fake.write_text(r'''#!/usr/bin/env python3
from pathlib import Path
import json,sys,os
if sys.argv[1:3] == ["login", "--status"]:
    print("different@example.test")
    sys.exit(0)
owner = Path(os.environ["TEST_OWNER"])
account = Path(os.environ["TEST_ACCOUNT"])
assert Path.home() == account.parents[1]
assert os.environ.get("AGY_PROFILE", "") == os.environ["TEST_PROFILE"]
assert "ANTIGRAVITY_APP_DATA_DIR" not in os.environ
view = Path.home() / ".gemini" / next(a.split("=",1)[1] for a in sys.argv if a.startswith("--app-data-dir="))
token = "antigravity-oauth-token"
if os.environ.get("TEST_UNIFIED"):
    assert os.environ.get("SSH_CLIENT")
    assert not (view / token).exists()
    token += "-unified"
assert not (view / token).is_symlink()
assert not (view / token).samefile(account / token)
assert (view / token).stat().st_mode & 0o777 == 0o600
original = (account / token).read_bytes()
assert (view / token).read_bytes() == original
(view / token).write_text("stale worker refresh")
assert (account / token).read_bytes() == original
assert (view / "brain").samefile(owner / "brain")
assert (view / "presence").samefile(owner / "presence")
assert (view / "conversation_summaries.db").samefile(owner / "conversation_summaries.db")
for line in sys.stdin:
    req = json.loads(line)
    method, params = req["method"], req["params"]
    reply = {}
    if method == "initialize":
        reply = {"protocolVersion": 1}
    elif method == "session/load":
        sid = params["sessionId"]
        db = view / "conversations" / (sid + ".db")
        assert db.read_text() == "original history"
        if os.environ["TEST_FAILURE"] == "mismatch":
            reply = {"sessionId": "different-id"}
    elif method == "session/prompt":
        assert params["sessionId"] == sid
        with db.open("a") as f:
            f.write(" + " + params["prompt"][0]["text"])
        reply = {"stopReason": "end_turn"}
    else:
        assert method == "session/set_mode"
    print(json.dumps({"jsonrpc":"2.0","id":req["id"],"result":reply}), flush=True)
''')
        payload = dict(id=self.root.name, cwd=str(self.home), executable=str(self.fake), prompt="continue",
                       agyProfile=target, agyHistoryProfile=original, resumeSessionId=sid, permissionMode="default")
        if failure == "identity":
            payload["agyExpectedEmail"] = "selected@example.test"
        (self.root / "claude-config.json").write_text(json.dumps(payload))
        self.env.update(TEST_OWNER=str(owner), TEST_ACCOUNT=str(account), TEST_FAILURE=failure,
                        TEST_PROFILE=target, AGY_PROFILE="stale", ANTIGRAVITY_APP_DATA_DIR="stale")
        subprocess.run([sys.executable, "-c", base.SOURCE, self.root.name], env=self.env, timeout=10, check=True)
        result = json.loads((self.root / "interactive.json").read_text())
        self.assertEqual(result["sessionId"], sid)
        self.assertEqual((account / "conversations" / database.name).read_text(), "other history")
        self.assertEqual(list(account.parent.glob("scope-acp-*")), [])
        if failure:
            self.assertEqual(result["status"], "failed")
            self.assertTrue(result["agyResumeFailed"])
            if failure == "identity":
                self.assertIn("登录身份", result["error"])
                self.assertEqual(database.read_text(), "original history")
            elif failure == "mismatch":
                self.assertIn("不同的会话", result["error"])
                self.assertEqual(database.read_text(), "original history")
            else:
                self.assertFalse(database.exists())
        else:
            self.assertEqual(result["status"], "completed", result.get("error"))
            self.assertEqual(database.read_text(), "original history + continue")

    def test_switch_from_default(self):
        self.run_switched_session("", "acc2")

    def test_login_changed_before_prompt(self):
        self.run_switched_session("", "acc2", failure="identity")

    def test_unified_identity_has_no_legacy_fallback(self):
        self.run_switched_session("", "acc2", unified=True)

    def test_switch_to_default(self):
        self.run_switched_session("acc2", "")

    def test_wrong_session_aborts_before_prompt(self):
        self.run_switched_session("acc2", "acc3", "mismatch")

    def test_missing_database_never_starts_fresh(self):
        self.run_switched_session("", "acc2", "missing")

    def test_auto_discovers_history_profile_when_omitted_or_none(self):
        for original, target, include_none in (("", "acc2", False), ("acc2", "", True)):
            sid = "22222222-2222-2222-2222-222222222222" if not include_none else "33333333-3333-3333-3333-333333333333"
            def data(profile):
                home = self.home / ".agy-profiles" / profile if profile else self.home
                return home / ".gemini/antigravity-cli"
            owner, account = data(original), data(target)
            for folder in (owner, account):
                (folder / "conversations").mkdir(parents=True, exist_ok=True)
                (folder / "antigravity-oauth-token").write_text(folder.name)
            database = owner / "conversations" / (sid + ".db")
            database.write_text("original history")
            (owner / "conversation_summaries.db").touch()
            self.fake.write_text(r'''#!/usr/bin/env python3
from pathlib import Path
import json,sys,os
owner = Path(os.environ["TEST_OWNER"])
account = Path(os.environ["TEST_ACCOUNT"])
assert Path.home() == account.parents[1]
assert os.environ.get("AGY_PROFILE", "") == os.environ["TEST_PROFILE"]
assert "ANTIGRAVITY_APP_DATA_DIR" not in os.environ
view = Path.home() / ".gemini" / next(a.split("=",1)[1] for a in sys.argv if a.startswith("--app-data-dir="))
assert (view / "brain").samefile(owner / "brain")
for line in sys.stdin:
    req = json.loads(line)
    method, params = req["method"], req["params"]
    reply = {}
    if method == "initialize":
        reply = {"protocolVersion": 1}
    elif method == "session/load":
        db = view / "conversations" / (params["sessionId"] + ".db")
        assert db.read_text() == "original history"
    elif method == "session/prompt":
        with db.open("a") as f:
            f.write(" + " + params["prompt"][0]["text"])
        reply = {"stopReason": "end_turn"}
    print(json.dumps({"jsonrpc":"2.0","id":req["id"],"result":reply}), flush=True)
''')
            payload = dict(id=self.root.name, cwd=str(self.home), executable=str(self.fake), prompt="continue",
                           agyProfile=target, resumeSessionId=sid, permissionMode="default")
            if include_none:
                payload["agyHistoryProfile"] = None
            (self.root / "claude-config.json").write_text(json.dumps(payload))
            self.env.update(TEST_OWNER=str(owner), TEST_ACCOUNT=str(account), TEST_PROFILE=target,
                            AGY_PROFILE="stale", ANTIGRAVITY_APP_DATA_DIR="stale")
            subprocess.run([sys.executable, "-c", base.SOURCE, self.root.name], env=self.env, timeout=10, check=True)
            result = json.loads((self.root / "interactive.json").read_text())
            self.assertEqual(result["status"], "completed", result.get("error"))
            self.assertEqual(database.read_text(), "original history + continue")

    def test_auto_discovery_does_not_guess_when_multiple_profiles_match(self):
        sid = "44444444-4444-4444-4444-444444444444"
        def data(profile):
            home = self.home / ".agy-profiles" / profile if profile else self.home
            return home / ".gemini/antigravity-cli"
        for p in ("", "acc2", "acc3"):
            folder = data(p)
            (folder / "conversations").mkdir(parents=True, exist_ok=True)
            (folder / "antigravity-oauth-token").write_text(folder.name)
            if p != "acc2":
                (folder / "conversations" / (sid + ".db")).write_text("ambiguous " + p)
        self.fake.write_text(r'''#!/usr/bin/env python3
from pathlib import Path
import json,sys
view = Path.home() / ".gemini" / next(a.split("=",1)[1] for a in sys.argv if a.startswith("--app-data-dir="))
for line in sys.stdin:
    req = json.loads(line)
    if req["method"] == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":req["id"],"result":{"protocolVersion":1}}), flush=True)
    elif req["method"] == "session/load":
        db = view / "conversations" / (req["params"]["sessionId"] + ".db")
        if not db.is_file():
            print(json.dumps({"jsonrpc":"2.0","id":req["id"],"error":{"code":-32000,"message":"Session not found: " + req["params"]["sessionId"]}}), flush=True)
        else:
            print(json.dumps({"jsonrpc":"2.0","id":req["id"],"result":{}}), flush=True)
''')
        payload = dict(id=self.root.name, cwd=str(self.home), executable=str(self.fake), prompt="continue",
                       agyProfile="acc2", resumeSessionId=sid, permissionMode="default")
        (self.root / "claude-config.json").write_text(json.dumps(payload))
        subprocess.run([sys.executable, "-c", base.SOURCE, self.root.name], env=self.env, timeout=10, check=True)
        result = json.loads((self.root / "interactive.json").read_text())
        self.assertEqual(result["status"], "failed")
        self.assertTrue(result["agyResumeFailed"])
        self.assertIn("Session not found", result["error"])

    def test_multi_select_invalid_answer_retains_pending_then_success(self):
        self.start()
        self.wait(lambda v: v["status"] == "waiting_permission")
        rid = self.control("permission", requestId="90", decision="allow", content={"colors":["bogus"]})
        invalid = self.wait(lambda v: any(c["id"] == rid for c in v["controlResults"]))
        self.assertEqual(invalid["controlResults"][-1]["status"], "rejected")
        self.assertEqual(len(invalid["permissions"]), 1)
        self.control("permission", requestId="90", decision="allow", content={"colors":["1","3"]})
        self.assertEqual(json.loads(self.wait(lambda v: v["status"] == "completed")["text"])["content"], {"colors":["1","3"]})

    def test_decline_and_cancel_are_distinct(self):
        self.start()
        self.wait(lambda v: v["status"] == "waiting_permission")
        self.control("permission", requestId="90", decision="cancel")
        self.assertEqual(json.loads(self.wait(lambda v: v["status"] == "completed")["text"])["action"], "cancel")

    def test_permission_option_and_queued_followup(self):
        self.start("permission-test")
        self.wait(lambda v: v["status"] == "waiting_permission")
        qid = self.control("message", prompt="follow up")
        queued = self.wait(lambda v: any(q["id"] == qid for q in v.get("queue", [])))
        self.assertEqual(queued["queue"][0]["prompt"], "follow up")
        self.control("permission", requestId="90", decision="allow", optionId="once")
        done = self.wait(lambda v: v["status"] == "completed")
        self.assertIn('"optionId": "once"', done["text"])
        self.assertIn("REPLY:follow up|", done["text"])
        self.assertTrue(any(e.get("text") == "follow up" for e in done["events"]))
        self.assertEqual(done.get("queue"), [])

    def test_queue_promote_steer_and_cancel_queued(self):
        self.start("steer-hold-test")
        self.wait(lambda v: v["status"] == "running" and v.get("sessionId") == "test-session")
        q1 = self.control("message", prompt="queued-first", mode="queue")
        q2 = self.control("message", prompt="queued-second-cancel", mode="queue")
        q3 = self.control("message", prompt="queued-third-steer", mode="queue")
        snap = self.wait(lambda v: len(v.get("queue", [])) == 3)
        self.assertEqual([q["id"] for q in snap["queue"]], [q1, q2, q3])
        self.control("cancel_queued", queueId=q2)
        self.wait(lambda v: len(v.get("queue", [])) == 2)
        self.control("steer", queueId=q3)
        done = self.wait(lambda v: v["status"] == "completed")
        self.assertEqual(done["text"], "REPLY:queued-third-steer|REPLY:queued-first|")
        user_events = [e for e in done["events"] if e["kind"] == "user"]
        self.assertEqual([e["text"] for e in user_events], ["queued-third-steer", "queued-first"])
        self.assertTrue(user_events[0].get("steered"))
        self.assertEqual(done.get("queue"), [])

    def test_direct_mid_turn_steer_mode(self):
        self.start("steer-hold-test")
        self.wait(lambda v: v["status"] == "running" and v.get("sessionId") == "test-session")
        self.control("message", prompt="direct-steer-now", mode="steer")
        done = self.wait(lambda v: v["status"] == "completed")
        self.assertEqual(done["text"], "REPLY:direct-steer-now|")
        self.assertTrue(any(e["kind"] == "user" and e.get("steered") and e["text"] == "direct-steer-now" for e in done["events"]))

    def test_stop_cancels_pending_form_without_touching_external_process(self):
        external = subprocess.Popen(["sleep", "30"])
        self.addCleanup(lambda: (external.terminate(), external.wait()))
        self.start()
        self.wait(lambda v: v["status"] == "waiting_permission")
        self.control("stop")
        done = self.wait(lambda v: v["status"] == "stopped")
        self.assertFalse(done["permissions"])
        self.assertIsNone(external.poll())

    def test_streams_thinking_plan_and_subagent_child_id(self):
        self.start("thought-plan-subagent-test")
        done = self.wait(lambda v: v["status"] == "completed")
        self.assertEqual(done["text"], "All done")
        thoughts = [e for e in done["events"] if e["kind"] == "thinking"]
        self.assertEqual(len(thoughts), 1)
        self.assertEqual(thoughts[0]["text"], "Thinking part 1. Part 2.")
        plans = [e for e in done["events"] if e["kind"] == "plan"]
        self.assertEqual(len(plans), 1)
        self.assertIn("✓ Read code", plans[0]["text"])
        self.assertIn("● Run checks", plans[0]["text"])
        tool_ev = next(e for e in done["events"] if e["kind"] == "tool" and e.get("id") == "call-sub-1")
        self.assertEqual(tool_ev.get("childId"), "child-agy-99")
        sub = next(s for s in done["subagents"] if s.get("childId") == "child-agy-99")
        self.assertEqual(sub["role"], "Code Reviewer")
        self.assertEqual(sub["agentId"], "child-agy-99")
        self.assertTrue(sub.get("hasWorkflow"))

    def test_slash_command_waits_for_delayed_available_commands_update(self):
        self.env["FAKE_ACP_DELAY_COMMANDS"] = "0.08"
        self.start("/compact")
        done = self.wait(lambda v: v["status"] == "completed")
        self.assertEqual([c["name"] for c in done.get("commands", [])], ["compact", "plan"])
        self.assertTrue(any(e["kind"] == "permission" and "/compact" in e.get("text", "") for e in done["events"]))

    def test_unknown_slash_command_rejected_after_delayed_catalog_arrives(self):
        self.env["FAKE_ACP_DELAY_COMMANDS"] = "0.06"
        self.start("/not-in-catalog")
        done = self.wait(lambda v: v["status"] == "failed")
        self.assertIn("不在当前 AGY ACP 命令目录中", done.get("error", ""))
        self.assertEqual([c["name"] for c in done.get("commands", [])], ["compact", "plan"])

    def test_slash_command_timeout_fallback_without_catalog_update(self):
        self.env["SCOPE_ACP_COMMANDS_WAIT_SEC"] = "0.15"
        self.start("/compact")
        done = self.wait(lambda v: v["status"] == "completed")
        self.assertTrue(any(e["kind"] == "permission" and "/compact" in e.get("text", "") for e in done["events"]))

    def test_native_steer_preserves_subagents_without_session_cancel(self):
        cancel_log = self.home / "cancel.log"
        self.env["FAKE_ACP_NATIVE_STEER"] = "1"
        self.env["FAKE_ACP_CANCEL_LOG"] = str(cancel_log)
        self.start("steer-hold-test")
        self.wait(lambda v: v["status"] == "running" and v.get("sessionId") == "test-session")
        self.control("message", prompt="keep-subagent", mode="steer")
        done = self.wait(lambda v: v["status"] == "completed")
        self.assertEqual(done["text"], "STEERED_ALIVE:keep-subagent")
        self.assertFalse(cancel_log.exists(), "native steer must not send session/cancel (ForceStopTree)")

    def test_legacy_acp_concurrent_prompt_error_falls_back_to_cancel_steer(self):
        cancel_log = self.home / "legacy-cancel.log"
        self.env["FAKE_ACP_REJECT_CONCURRENT"] = "1"
        self.env["FAKE_ACP_CANCEL_LOG"] = str(cancel_log)
        self.start("steer-hold-test")
        self.wait(lambda v: v["status"] == "running" and v.get("sessionId") == "test-session")
        self.control("message", prompt="legacy-steer", mode="steer")
        done = self.wait(lambda v: v["status"] == "completed")
        self.assertEqual(done["text"], "REPLY:legacy-steer|")
        self.assertTrue(cancel_log.exists())
        user_events = [e for e in done["events"] if e["kind"] == "user" and e.get("text") == "legacy-steer"]
        self.assertEqual(len(user_events), 1)

    def test_disk_backed_working_subagent_keeps_acp_alive_until_complete(self):
        self.env["SCOPE_ACP_SUBAGENT_POLL_SEC"] = "0.1"
        self.env["SCOPE_ACP_SUBAGENT_GRACE_SEC"] = "0.25"
        self.start("disk-subagent-hold-test")
        holding = self.wait(lambda v: v["status"] == "running" and any(e.get("kind") == "system_notice" and e.get("subtype") == "bg_subagent" for e in v.get("events", [])))
        self.assertTrue(any(s.get("childId") == "child-live-1" and s.get("status") == "working" for s in holding.get("subagents", [])))
        done = self.wait(lambda v: v["status"] == "completed")
        self.assertIn("Subagent finished!", done["text"])
        sub = next(s for s in done["subagents"] if s.get("childId") == "child-live-1")
        self.assertEqual(sub["status"], "completed")
        self.assertFalse(any(k.startswith("_") for k in sub.keys()))
        self.assertFalse(any(e.get("kind") == "system_notice" and e.get("subtype") == "bg_subagent" for e in done.get("events", [])))

    def test_stop_exits_immediately_even_with_working_disk_subagent(self):
        self.env["SCOPE_ACP_SUBAGENT_POLL_SEC"] = "0.1"
        self.env["FAKE_ACP_KEEP_SUBAGENT_FOREVER"] = "1"
        self.start("disk-subagent-hold-test")
        self.wait(lambda v: v["status"] == "running" and any(e.get("kind") == "system_notice" and e.get("subtype") == "bg_subagent" for e in v.get("events", [])))
        self.control("stop")
        done = self.wait(lambda v: v["status"] == "stopped")
        self.assertEqual(done["status"], "stopped")
        self.assertFalse(any(e.get("kind") == "system_notice" and e.get("subtype") == "bg_subagent" for e in done.get("events", [])))

if __name__ == "__main__": unittest.main()
