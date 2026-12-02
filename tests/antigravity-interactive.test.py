"""Linux tests of real spool controls against an isolated fake ACP subprocess."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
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
turn=0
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
  if text=='/compact':
   answer(prompt_id,{'stopReason':'end_turn'});continue
  if text=='stop-test':continue
  if text=='steer-hold-test':continue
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
   answer(prompt_id,{'stopReason':'end_turn'});continue
  if text=='permission-test':
   emit(dict(id=90,method='session/request_permission',params={'sessionId':'test-session','toolCall':{'title':'Write test','rawInput':{'path':'/tmp/test'}},'options':[{'optionId':'once','name':'Allow once','kind':'allow_once'},{'optionId':'no','name':'Reject','kind':'reject_once'}]}))
  else:
   emit(dict(id=90,method='elicitation/create',params={'sessionId':'test-session','mode':'form','message':'Choose colors','requestedSchema':{'type':'object','properties':{'colors':{'type':'array','items':{'anyOf':[{'const':'1','title':'Red'},{'const':'3','title':'Green'}]},'minItems':2}},'required':['colors']}}))
 elif method=='session/cancel':answer(prompt_id,{'stopReason':'cancelled'})
 elif v.get('id')==90 and 'result' in v:
  result=v['result']
  if result.get('action')=='accept':assert result['content']=={'colors':['1','3']}
  if result.get('outcome',{}).get('outcome')=='selected':assert result['outcome']['optionId'] in ['once','no']
  emit(dict(method='session/update',params={'sessionId':'test-session','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':json.dumps(result)}}}))
  answer(prompt_id,{'stopReason':'end_turn'})
'''

class AcpTest(unittest.TestCase):
    setUp = base.InteractiveTest.setUp
    start = base.InteractiveTest.start
    cleanup_worker = base.InteractiveTest.cleanup_worker
    wait = base.InteractiveTest.wait
    control = base.InteractiveTest.control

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

if __name__ == "__main__": unittest.main()
