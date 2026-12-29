"""One owned Claude stream-json process, with durable UI control and event snapshots."""
import datetime
import json
import os
from pathlib import Path
import queue as _pyqueue
import re
import selectors
import signal
import subprocess
import sys
import threading
import time

try:
    import fcntl
except ImportError:
    fcntl = None
    import msvcrt


def _open_lock(lock_path):
    lock_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not lock_path.exists():
        try:
            lock_path.touch()
        except OSError:
            pass
    return lock_path.open("r+" if lock_path.exists() else "a+")


def _lock_ex(handle):
    if fcntl is not None:
        fcntl.flock(handle, fcntl.LOCK_EX)
        return
    handle.seek(0)
    msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)


def _unlock(handle):
    if fcntl is not None:
        fcntl.flock(handle, fcntl.LOCK_UN)
        return
    try:
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
    except OSError:
        pass


def _kill_tree(proc, sig):
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    else:
        os.killpg(proc.pid, sig)


root = Path.home() / ".local/state/scope/runs" / sys.argv[1]
config = json.loads((root / "claude-config.json").read_text(encoding="utf-8"))
controls = root / "controls"
controls.mkdir(mode=0o700, exist_ok=True)
mutex = _open_lock(root / "control.lock")
state = {"status": "running", "sessionId": config.get("resumeSessionId"), "events": [],
         "permissions": [], "controlResults": [], "queue": [], "steering": None, "text": "", "interactive": True,
         "activity": {
             "startedAt": int(time.time() * 1000),
             "initializedAt": None,
             "firstApiEventAt": None,
             "lastEventAt": None,
             "lastProgressAt": None,
             "phase": "initializing",
             "frameCount": 0,
             "thinkingTokens": 0,
             "thinkingChars": 0,
             "textChars": 0,
             "toolCalls": 0,
             "activeToolCount": 0,
             "apiRetryCount": 0,
             "lastApiRetryError": "",
             "fatalApiError": None,
             "safetyBlocks": [],
         }}
open_tool_ids = set()
FATAL_API_CODES = {
    "claude_account_restricted",
    "claude_risk_control",
    "claude_policy_refusal",
    "claude_auth_error",
    "claude_billing_error",
}
SAFETY_BLOCK_RE = re.compile(
    r"denied\s+by\s+(?:a\s+)?built-in\s+claude\s+code\s+safety\s+check"
    r"|blocked\s+by\s+(?:auto[\s_-]*mode\s+)?(?:safety\s+|risk\s+)?classifier"
    r"|judged\s+this\s+action\s+dangerous"
    r"|violat(?:e|es|ing)\s+our\s+usage\s+policy"
    r"|output\s+blocked\s+by\s+content\s+filtering"
    r"|content\s+filtering\s+policy"
    r"|unable\s+to\s+respond\s+to\s+this\s+request"
    r"|pretooluse(?::\w+)?\s+hook\s+error[^\n]*blocked",
    re.I,
)
pending = {}
queue = []
steering_item = None
cancelling_for_steer = False
steer_cancel_at = 0.0
seen = set()
subagents = {}
pending_subagents = {}
finished = False
turn_failed = False
stopping = None
closing = None
initialized = False
partial = ""
result_value = None
last_snapshot = None
last_save_at = 0.0
last_saved_status = state["status"]
last_saved_pending = 0
SNAPSHOT_MIN_INTERVAL_SEC = max(0.0, float(os.environ.get("SCOPE_INTERACTIVE_SAVE_INTERVAL_SEC", "0.5")))
signal_stage = 0
inflight = set()
agent_task_ids = set()
background_tasks = {}
completed_task_ids = set()
last_task_completed_at = 0.0
session_state = None
last_assistant_error = None
last_stream_error = None
last_rate_limit_rejection = None
last_system_error = ""
non_json_stdout = []
emitted_compact_boundary = False
LOCAL_CMD_TAG_RE = re.compile(r"<local-command-(stdout|stderr)>([\s\S]*?)</local-command-\1>")
BG_BASH_RESULT_RE = re.compile(r"Command running in background with ID:\s*([a-zA-Z0-9_-]+)")
TASK_NOTIF_ID_RE = re.compile(r"<task-notification>[\s\S]*?<task-id>\s*([^<\s]+)\s*</task-id>")
AGENT_TASK_TYPES = ("local_agent", "local_workflow", "in_process_teammate", "remote_agent")

def _format_compact_tokens(val):
    if not isinstance(val, (int, float)) or val < 0:
        return ""
    if val >= 1000:
        return f"{val / 1000:.1f}k"
    return str(int(val))

def _turn_has_visible_output():
    for ev in reversed(state["events"]):
        if ev.get("kind") == "user":
            break
        if ev.get("kind") in ("assistant", "permission", "system_notice"):
            return True
    return False

def _stringify(val):
    if isinstance(val, str):
        return val.strip()
    if val is None:
        return ""
    if isinstance(val, dict):
        if isinstance(val.get("message"), str) and val["message"].strip():
            return val["message"].strip()
        try:
            return json.dumps(val, ensure_ascii=False)
        except (TypeError, ValueError):
            return str(val)
    return str(val).strip()

def _join_errors(errs):
    if not isinstance(errs, list):
        return _stringify(errs)
    parts = [_stringify(item) for item in errs]
    return "\n".join(p for p in parts if p)

def _extract_http_status(text):
    for pat in (
        r"\bAPI\s+Error:\s*(\d{3})\b",
        r"\bstatus(?:\s+code)?[\s:=]+(\d{3})\b",
        r"\bHTTP(?:/[\d.]+)?\s+(\d{3})\b",
        r"(?:^|[\s{(\"'[])(400|401|402|403|429|500|502|503|504|529)(?:\s+\{|\s+Forbidden\b|\s+Unauthorized\b|\s+Too Many Requests\b|\s+Overloaded\b)",
    ):
        m = re.search(pat, text, re.IGNORECASE)
        if m:
            code = int(m.group(1))
            if 400 <= code <= 599:
                return code
    return None

def _format_reset_ts(val):
    try:
        num = float(val)
        if num > 1e12:
            num = num / 1000.0
        if num <= 0:
            return ""
        return datetime.datetime.fromtimestamp(num, tz=datetime.timezone.utc).strftime("%m-%d %H:%M UTC")
    except (TypeError, ValueError, OSError):
        return ""

def classify_claude_error(text="", api_error="", stop_reason="", stop_details=None, subtype="", denials=None, rate_limit_info=None, stderr="", stdout_extra=""):
    parts = [_stringify(p) for p in (text, stderr, stdout_extra) if _stringify(p)]
    combined = "\n".join(parts)
    api_err = _stringify(api_error).lower()
    stop = _stringify(stop_reason).lower()
    sub = _stringify(subtype).lower()
    http_status = _extract_http_status(combined)
    stop_cat = ""
    stop_exp = ""
    if isinstance(stop_details, dict):
        raw_cat = stop_details.get("category") or stop_details.get("reason") or stop_details.get("policy") or ""
        if isinstance(raw_cat, str) and raw_cat.strip() and raw_cat.strip().lower() != "refusal":
            stop_cat = raw_cat.strip()
        if isinstance(stop_details.get("explanation"), str):
            stop_exp = stop_details["explanation"].strip()
    rl = rate_limit_info if isinstance(rate_limit_info, dict) else {}
    reset_label = _format_reset_ts(rl.get("resetsAt") or rl.get("resets_at"))
    denial_blob = "\n".join(_stringify(d) for d in (denials or []))

    if re.search(r"your\s+account\s+(?:has\s+been\s+)?(?:disabled|suspended|banned|restricted|locked|terminated)|organization\s+(?:has\s+been\s+)?(?:disabled|suspended|banned)|account_on_hold|oauth_org_not_allowed|can'?t\s+receive\s+replies\s+from\s+claude|violated\s+our\s+(?:terms|acceptable\s+use)|verify\s+your\s+identity|identity\s+verification\s+required|account\s+is\s+(?:disabled|suspended|under\s+review)", combined, re.I):
        code, summary = "claude_account_restricted", "Claude 账号或组织已被风控限制，请停止自动重试并前往 claude.ai 查看账号状态。"
    elif stop == "refusal" or (isinstance(stop_details, dict) and stop_details.get("type") == "refusal") or re.search(r"violat(?:e|es|ing)\s+our\s+usage\s+policy|output\s+blocked\s+by\s+content\s+filtering|content\s+filtering\s+policy|unable\s+to\s+respond\s+to\s+this\s+request|usage_policy|stop_reason[\"':=\s]+refusal|blocked\s+by\s+(?:anthropic'?s?\s+)?(?:safety|safeguard|content\s+filter)|safety\s+filter\s+(?:blocked|triggered)", combined, re.I):
        suffix = f"（分类：{stop_cat}）" if stop_cat else ""
        code, summary = "claude_policy_refusal", f"触发 Claude 使用政策或安全分类器拒答{suffix}，请调整提示词或新建会话重试。"
    elif (denial_blob and re.search(r"classifier|auto[\s_-]*mode|judged\s+this\s+action\s+dangerous|safety\s+classifier|risk\s+classifier|built-in\s+claude\s+code\s+safety\s+check|safety\s+check", denial_blob, re.I)) or re.search(r"blocked\s+by\s+(?:auto[\s_-]*mode\s+)?(?:safety\s+|risk\s+)?classifier|auto[\s_-]*mode\s+classifier|judged\s+this\s+action\s+dangerous|denied\s+by\s+(?:a\s+)?built-in\s+claude\s+code\s+safety\s+check|pretooluse(?::\w+)?\s+hook\s+error[^\n]*blocked", combined, re.I):
        code, summary = "claude_classifier_blocked", "Claude 安全分类器或内置安全检查拦截了操作，请检查提示词/命令范围或切换权限模式后继续。"
    elif api_err == "billing_error" or http_status == 402 or re.search(r"credit\s+balance\s+is\s+too\s+low|insufficient[_\s]+(?:quota|credits|balance)|billing[_\s]+error|active\s+(?:claude\s+)?(?:pro|max)\s+subscription\s+required|does\s+not\s+have\s+an\s+active\s+subscription|spend\s+limit\s+(?:reached|exceeded)|purchase\s+credits", combined, re.I):
        code, summary = "claude_billing_error", "Claude 订阅权限不足或余额耗尽，请检查订阅计划与账单状态。"
    elif api_err == "authentication_failed" or http_status == 401 or re.search(r"authentication_failed|authentication_error|invalid\s+bearer\s+token|oauth\s+token\s+(?:has\s+)?expired|invalid\s+x-api-key|not\s+logged\s+in|please\s+run\s+(?:`?/login`?|`?claude\s+auth\s+login`?)|token\s+expired|unauthorized|failed\s+to\s+refresh\s+(?:oauth\s+)?token", combined, re.I):
        code, summary = "claude_auth_error", "Claude 登录凭据已失效或认证被拒 (401)，请在主机终端重新执行 claude auth login，或检查是否残留无效 ANTHROPIC_API_KEY。"
    elif api_err == "rate_limit" or http_status == 429 or (rl.get("status") == "rejected" and not rl.get("isUsingOverage")) or re.search(r"rate_limit_error|rate[_\s]+limit(?:ed)?|too\s+many\s+requests|you'?ve\s+hit\s+your\s+limit|usage\s+limit\s+reached|extra\s+usage\s+(?:is\s+)?(?:required|not\s+enabled|disabled|limit)|overage\s+disabled|session\s+limit\s+reached|weekly\s+limit\s+reached", combined, re.I):
        reset_hint = f"（预计重置：{reset_label}）" if reset_label else ""
        code, summary = "claude_rate_limit", f"触发 Claude 额度上限或频率限制{reset_hint}，请在「账号管理」查看 /usage 重置时间后重试。"
    elif http_status == 403 or re.search(r"request\s+not\s+allowed|\"type\"\s*:\s*\"forbidden\"|permission_error|cf-mitigated|attention\s+required!\s*\|\s*cloudflare|just\s+a\s+moment\.\.\.|verify\s+you\s+are\s+human|unsupported\s+(?:country|region|location)|not\s+available\s+in\s+your\s+(?:country|region)|third[- ]party\s+(?:client|app|harness).*?(?:blocked|not\s+allowed)|security\s+verification|access\s+denied\s+by\s+(?:waf|policy|risk)|failed\s+to\s+fetch\s+user\s+roles.*403", combined, re.I):
        st_hint = f" (HTTP {http_status})" if http_status else ""
        code, summary = "claude_risk_control", f"触发 Claude 风控或访问拦截{st_hint}，请勿高频重试，先检查主机代理出口、地区与 claude.ai 账号状态。"
    elif api_err == "server_error" or http_status in (529, 503) or re.search(r"overloaded_error|repeated\s+529|api\s+error:\s*529|experiencing\s+high\s+load|service\s+unavailable|temporarily\s+overloaded", combined, re.I):
        code, summary = "claude_overloaded", "Anthropic 服务端过载或临时不可用 (529/503)，并非本地风控封禁，请稍后重试。"
    elif api_err == "max_output_tokens" or stop == "model_context_window_exceeded" or re.search(r"prompt\s+is\s+too\s+long|model_context_window_exceeded|maximum\s+context\s+length|context\s+window\s+exceeded|too\s+many\s+tokens", combined, re.I):
        code, summary = "claude_context_limit", "上下文或输出长度超出模型限制，请发送 /compact 压缩历史或新建会话。"
    elif denials:
        code, summary = "permission_required", "Claude 的部分操作需要权限，尚未执行；可选择工作区权限或默认审批后继续。"
    elif sub == "error_max_turns":
        code, summary = "claude_execution_error", "Claude 达到单轮最大步数上限（error_max_turns），请确认当前进展后再继续。"
    elif sub == "error_max_budget_usd":
        code, summary = "claude_execution_error", "Claude 达到单轮预算上限（error_max_budget_usd）。"
    elif re.search(r"ERR_TLS_|UNABLE_TO_VERIFY|CERT_|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|proxy", combined, re.I):
        code, summary = "claude_execution_error", "Claude 连接 Anthropic 接口失败（网络、TLS 证书或代理异常），请检查主机代理配置。"
    else:
        code = "claude_execution_error"
        summary = (combined.splitlines()[0][:240] if combined else "") or (f"Claude 执行异常中断（{sub}）" if sub else "Claude 执行失败")

    detail_parts = []
    if stop_exp:
        detail_parts.append(f"Refusal explanation: {stop_exp}")
    if combined:
        detail_parts.append(combined)
    elif sub:
        detail_parts.append(f"subtype={sub}")
    elif api_err:
        detail_parts.append(f"api_error={api_err}")
    detail = "\n".join(detail_parts)[:4000]
    return code, summary, detail

def save():
    global last_snapshot, last_save_at, last_saved_status, last_saved_pending
    state["permissions"] = list(pending.values())
    state["queue"] = [
        {"id": item["id"], "prompt": item["display"][:4000], "createdAt": item["createdAt"]}
        for item in queue[-30:]
    ]
    state["steering"] = (
        {"id": steering_item["id"], "prompt": steering_item["display"][:4000], "createdAt": steering_item["createdAt"]}
        if steering_item is not None
        else None
    )
    if len(state["events"]) > 300:
        older = state["events"][:-300]
        preserved_users = [ev for ev in older if isinstance(ev, dict) and ev.get("kind") == "user"]
        state["events"] = preserved_users[-20:] + state["events"][-300:]
        state["truncated"] = True
    state["controlResults"] = state["controlResults"][-30:]
    sub_list = list(subagents.values())[-24:]
    state["subagents"] = sub_list
    state["partial"] = partial[-60000:]
    encoded = json.dumps(state)
    # Only incur extra size-bound serialization passes when total payload nears
    # the combined events/subagents cap, avoiding 3x json.dumps on every save.
    if len(encoded) > 850_000:
        trimmed_any = False
        while len(state["events"]) > 1 and len(json.dumps(state["events"])) > 800_000:
            drop_idx = next((i for i, ev in enumerate(state["events"]) if not (isinstance(ev, dict) and ev.get("kind") == "user")), 0)
            state["events"].pop(drop_idx)
            state["truncated"] = True
            trimmed_any = True
        while len(json.dumps(sub_list)) > 240_000:
            trimmed = False
            for item in sub_list:
                steps = item.get("steps")
                if isinstance(steps, list) and len(steps) > 4:
                    item["steps"] = ([steps[0]] + steps[2:]) if steps[0].get("kind") == "prompt" else steps[1:]
                    trimmed = True
                    trimmed_any = True
            if not trimmed:
                break
        if trimmed_any:
            encoded = json.dumps(state)
    last_save_at = time.monotonic()
    last_saved_status = state["status"]
    last_saved_pending = len(pending)
    if encoded == last_snapshot: return
    temporary = root / "interactive.tmp"
    temporary.write_text(encoded, encoding="utf-8")
    temporary.replace(root / "interactive.json")
    last_snapshot = encoded

def event(kind, **data):
    state["events"].append({"kind": kind, "at": int(time.time() * 1000), **data})

def upsert_notice(subtype, text, **extra):
    now_ms = int(time.time() * 1000)
    # Deduplicate by subtype within the current turn (since the last user message) so notices never spam between tool calls.
    for ev in reversed(state["events"]):
        if ev.get("kind") == "user":
            break
        if ev.get("kind") == "system_notice" and ev.get("subtype") == subtype:
            ev.update({"at": now_ms, "text": text, **extra})
            return
    event("system_notice", subtype=subtype, text=text, **extra)

def clear_transient_notices(subtypes):
    for i in range(len(state["events"]) - 1, -1, -1):
        ev = state["events"][i]
        if ev.get("kind") == "user":
            break
        if ev.get("kind") == "system_notice" and ev.get("subtype") in subtypes:
            state["events"].pop(i)

def sync_background_task_notice():
    if not background_tasks:
        clear_transient_notices({"bg_task"})
        return
    descs = [str(item.get("description") or item.get("id") or "后台任务")[:80] for item in list(background_tasks.values())[-3:]]
    summary = " / ".join(descs)
    upsert_notice("bg_task", f"后台任务运行中（{len(background_tasks)} 个，会话保持等待完成后继续）：{summary}")

def send(value):
    child.stdin.write((json.dumps(value) + "\n").encode())
    child.stdin.flush()

def _touch_activity(now_ms=None, phase=None, progress=False, api_event=False, force_ts=False):
    act = state["activity"]
    ts = int(time.time() * 1000) if now_ms is None else now_ms
    prev_phase = act.get("phase")
    act["frameCount"] = int(act.get("frameCount") or 0) + 1
    if api_event and not act.get("firstApiEventAt"):
        act["firstApiEventAt"] = ts
    if phase and phase != prev_phase:
        act["phase"] = phase
        force_ts = True
    prev_ev = act.get("lastEventAt") or 0
    if force_ts or ts - prev_ev >= 1000:
        act["lastEventAt"] = ts
    if progress:
        prev_prog = act.get("lastProgressAt") or 0
        if force_ts or ts - prev_prog >= 1000:
            act["lastProgressAt"] = ts

def _record_safety_block(code, message, tool="", detail="", now_ms=None, fatal=False):
    act = state["activity"]
    ts = int(time.time() * 1000) if now_ms is None else now_ms
    msg = _stringify(message)[:240]
    det = _stringify(detail)[:400]
    blocks = act.setdefault("safetyBlocks", [])
    if not (blocks and blocks[-1].get("code") == code and blocks[-1].get("message") == msg and ts - (blocks[-1].get("at") or 0) < 2000):
        blocks.append({"at": ts, "code": code, "tool": str(tool or "")[:80], "message": msg, "detail": det})
        if len(blocks) > 5:
            del blocks[:-5]
    if fatal:
        act["fatalApiError"] = {"code": code, "summary": msg, "detail": det, "at": ts}
        act["phase"] = "safety_blocked"
        act["lastEventAt"] = ts
        if not state.get("errorCode"):
            state["errorCode"] = code
            state["error"] = msg
            state["errorDetail"] = det

def user(prompt):
    global last_assistant_error, last_stream_error, last_rate_limit_rejection, last_system_error, turn_failed, emitted_compact_boundary
    last_assistant_error = None
    last_stream_error = None
    last_rate_limit_rejection = None
    last_system_error = ""
    turn_failed = False
    emitted_compact_boundary = False
    open_tool_ids.clear()
    state["activity"]["activeToolCount"] = 0
    state["activity"]["fatalApiError"] = None
    _touch_activity(phase="waiting_api", force_ts=True)
    send({"type": "user", "message": {"role": "user", "content": prompt},
          "parent_tool_use_id": None, "session_id": state.get("sessionId") or ""})

def dispatch_queued_item(item, delivery="queued"):
    global finished
    event("user", text=item["display"], controlId=item["id"], delivery=delivery, queued=(delivery == "queued"), steered=(delivery == "steer"))
    user(item["prompt"])
    finished = False
    state["status"] = "running"

def begin_steer(item):
    global steering_item, cancelling_for_steer, steer_cancel_at
    if steering_item is not None:
        queue.insert(0, steering_item)
    steering_item = item
    if initialized and finished and not pending:
        target = steering_item
        steering_item = None
        cancelling_for_steer = False
        steer_cancel_at = 0.0
        dispatch_queued_item(target, delivery="steer")
        return
    if initialized:
        for req in list(pending.values()):
            respond(req["id"], {"behavior": "deny", "message": "用户发起了新引导消息，中断当前操作", "interrupt": True})
        pending.clear()
        if not cancelling_for_steer:
            cancelling_for_steer = True
            steer_cancel_at = time.monotonic()
            send({"type": "control_request", "request_id": f"scope-steer-{item['id'][:8]}", "request": {"subtype": "interrupt"}})
        state["status"] = "running"

def respond(request_id, response):
    send({"type": "control_response", "response": {"subtype": "success", "request_id": request_id, "response": response}})

def find_subagent(task_id=None, tool_id=None, promote=False):
    if tool_id and tool_id in subagents:
        return subagents[tool_id]
    if task_id and task_id in subagents:
        return subagents[task_id]
    if task_id:
        for entry in subagents.values():
            if entry.get("taskId") == task_id:
                return entry
    if tool_id:
        for entry in subagents.values():
            if entry.get("toolUseId") == tool_id:
                return entry
    if promote and tool_id and tool_id in pending_subagents:
        entry = pending_subagents.pop(tool_id)
        subagents[tool_id] = entry
        return entry
    return None

def subagent_tool_summary(name, raw_input):
    if isinstance(raw_input, dict):
        for key in ("description", "file_path", "path", "command", "cmd", "pattern", "query", "url", "glob", "prompt"):
            val = raw_input.get(key)
            if isinstance(val, str) and val.strip():
                line = val.strip().splitlines()[0].strip()
                if key in ("file_path", "path") and ("/" in line or "\\" in line):
                    return (line.replace("\\", "/").split("/")[-1] or line)[:80]
                return line[:80]
    return ""

def append_subagent_step(entry, step):
    steps = entry.setdefault("steps", [])
    steps.append(step)
    if len(steps) > 40:
        if steps[0].get("kind") == "prompt":
            entry["steps"] = [steps[0]] + steps[-39:]
        else:
            entry["steps"] = steps[-40:]
    entry["hasWorkflow"] = True

def frame(value):
    global initialized, partial, result_value, finished, turn_failed, session_state, emitted_compact_boundary
    global last_assistant_error, last_stream_error, last_rate_limit_rejection, last_system_error, last_task_completed_at
    kind = value.get("type")
    now_ms = int(time.time() * 1000)
    if value.get("session_id"):
        state["sessionId"] = value["session_id"]
    if kind == "system":
        subtype = value.get("subtype")
        if subtype == "init":
            _touch_activity(now_ms, force_ts=True)
            existing_by_name = {
                c["name"]: c for c in state.get("commands", [])
                if isinstance(c, dict) and isinstance(c.get("name"), str)
            }
            slash_cmds = value.get("slash_commands")
            if isinstance(slash_cmds, list) and slash_cmds:
                merged = []
                seen_names = set()
                for item in slash_cmds:
                    cname = item if isinstance(item, str) else (item.get("name") if isinstance(item, dict) else None)
                    if not isinstance(cname, str) or not cname or cname in seen_names:
                        continue
                    seen_names.add(cname)
                    merged.append(existing_by_name.get(cname) or (item if isinstance(item, dict) else {"name": cname}))
                state["commands"] = merged
        elif subtype == "thinking_tokens":
            raw_toks = value.get("tokens") or value.get("thinking_tokens") or value.get("count") or value.get("output_tokens")
            if isinstance(raw_toks, (int, float)) and raw_toks > 0:
                state["activity"]["thinkingTokens"] = max(int(state["activity"].get("thinkingTokens") or 0), int(raw_toks))
            else:
                state["activity"]["thinkingTokens"] = int(state["activity"].get("thinkingTokens") or 0) + 1
            _touch_activity(now_ms, phase="thinking", progress=True, api_event=True)
        task_id = value.get("task_id")
        if subtype == "session_state_changed":
            session_state = value.get("state")
            if session_state == "running":
                finished = False
                last_task_completed_at = 0.0
        elif subtype == "status":
            if value.get("status") == "compacting":
                upsert_notice("compacting", "正在压缩会话上下文…")
            elif value.get("status") is None:
                clear_transient_notices({"compacting"})
        elif subtype == "compact_boundary":
            clear_transient_notices({"compacting"})
            meta = value.get("compact_metadata") if isinstance(value.get("compact_metadata"), dict) else {}
            pre_s = _format_compact_tokens(meta.get("pre_tokens"))
            post_s = _format_compact_tokens(meta.get("post_tokens"))
            note = f"上下文已压缩（{pre_s} → {post_s} tokens）" if (pre_s and post_s) else "上下文已压缩"
            event("permission", text=note)
            emitted_compact_boundary = True
        elif subtype in ("api_retry", "api_error", "error"):
            err_txt = _stringify(value.get("error") or value.get("cause") or value.get("message") or subtype)
            last_system_error = err_txt
            attempt = value.get("retryAttempt") or value.get("attempt")
            max_r = value.get("maxRetries") or value.get("max_retries")
            retry_ms = value.get("retryInMs") or value.get("retry_delay_ms")
            status_code = value.get("error_status") or _extract_http_status(err_txt)
            parts = []
            if status_code: parts.append(f"HTTP {status_code}")
            if attempt:
                parts.append(f"第 {attempt}/{max_r} 次重试" if max_r else f"第 {attempt} 次重试")
            if isinstance(retry_ms, (int, float)) and retry_ms > 0:
                parts.append(f"{retry_ms / 1000:.1f}s 后重试")
            prefix = " · ".join(parts)
            notice_text = f"Claude 接口异常自动重试（{prefix}）：{err_txt[:220]}" if prefix else f"Claude 接口异常：{err_txt[:260]}"
            upsert_notice("api_retry", notice_text, detail=err_txt[:1000])
            act = state["activity"]
            act["apiRetryCount"] = max(int(act.get("apiRetryCount") or 0) + 1, int(attempt) if isinstance(attempt, (int, float)) else 0)
            act["lastApiRetryError"] = err_txt[:300]
            r_code, r_summary, r_detail = classify_claude_error(
                text=f"HTTP {status_code} {err_txt}" if status_code and str(status_code) not in err_txt else err_txt,
            )
            if r_code in FATAL_API_CODES:
                _record_safety_block(r_code, r_summary, detail=r_detail, now_ms=now_ms, fatal=True)
            else:
                _touch_activity(now_ms, phase="retrying", api_event=True, force_ts=True)
        elif subtype == "task_started":
            task_type = str(value.get("task_type") or "")
            is_ambient = value.get("ambient") is True
            is_fg_only = value.get("is_backgrounded") is False
            if task_id and not is_ambient and not is_fg_only:
                completed_task_ids.discard(task_id)
                inflight.add(task_id)
            if task_type in AGENT_TASK_TYPES:
                if task_id:
                    agent_task_ids.add(task_id)
                tool_id = value.get("tool_use_id")
                entry = find_subagent(task_id=task_id, tool_id=tool_id, promote=True)
                if entry is None:
                    entry = {
                        "id": str(tool_id or task_id),
                        "toolUseId": str(tool_id) if tool_id else "",
                        "taskId": str(task_id or ""),
                        "role": str(value.get("description") or "后台子代理")[:120],
                        "typeName": str(task_type or "agent")[:60],
                        "background": True,
                        "status": "working",
                        "lastAction": "运行中",
                        "updatedAt": now_ms,
                        "hasWorkflow": True,
                        "steps": [],
                        "partial": "",
                    }
                    subagents[entry["id"]] = entry
                else:
                    if task_id:
                        entry["taskId"] = str(task_id)
                    if tool_id and not entry.get("toolUseId"):
                        entry["toolUseId"] = str(tool_id)
                    entry["status"] = "working"
                    entry["updatedAt"] = now_ms
            elif task_id and not is_ambient and not is_fg_only:
                background_tasks[task_id] = {
                    "id": str(task_id),
                    "type": task_type or "local_bash",
                    "description": str(value.get("description") or "后台脚本")[:120],
                }
                sync_background_task_notice()
        elif subtype in ("task_progress", "task_updated"):
            patch = value.get("patch") if isinstance(value.get("patch"), dict) else {}
            patch_status = patch.get("status")
            if subtype == "task_updated" and patch.get("is_backgrounded") is True and task_id and value.get("ambient") is not True:
                completed_task_ids.discard(task_id)
                inflight.add(task_id)
                if task_id not in agent_task_ids:
                    background_tasks[task_id] = {
                        "id": str(task_id),
                        "type": str(value.get("task_type") or "local_bash"),
                        "description": str(patch.get("description") or value.get("description") or background_tasks.get(task_id, {}).get("description") or "后台脚本")[:120],
                    }
                    sync_background_task_notice()
            if subtype == "task_updated" and patch_status in ("completed", "failed", "stopped", "killed"):
                if task_id:
                    was_inflight = task_id in inflight
                    inflight.discard(task_id)
                    completed_task_ids.add(task_id)
                    background_tasks.pop(task_id, None)
                    sync_background_task_notice()
                    if was_inflight and finished and not inflight:
                        last_task_completed_at = time.monotonic()
            entry = find_subagent(task_id=task_id, tool_id=value.get("tool_use_id"), promote=True)
            if entry is not None:
                action = value.get("last_tool_name") or value.get("description") or patch_status
                if action: entry["lastAction"] = str(action)[:120]
                if patch_status in ("completed", "failed", "stopped", "killed"):
                    entry["status"] = "stopped" if patch_status == "killed" else patch_status
                entry["updatedAt"] = now_ms
        elif subtype == "task_notification":
            if task_id:
                was_inflight = task_id in inflight
                inflight.discard(task_id)
                completed_task_ids.add(task_id)
                background_tasks.pop(task_id, None)
                sync_background_task_notice()
                if was_inflight and finished and not inflight:
                    last_task_completed_at = time.monotonic()
            entry = find_subagent(task_id=task_id, tool_id=value.get("tool_use_id"), promote=True)
            if entry is None and task_id and task_id in agent_task_ids:
                entry = {
                    "id": str(task_id),
                    "taskId": str(task_id),
                    "role": str(value.get("description") or "后台子代理")[:120],
                    "typeName": "local_agent",
                    "background": True,
                    "status": "completed",
                    "lastAction": "已完成",
                    "updatedAt": now_ms,
                }
                subagents[entry["id"]] = entry
            if entry is not None:
                done_status = value.get("status")
                entry["status"] = "stopped" if done_status == "killed" else (done_status if done_status in ("completed", "failed", "stopped") else "completed")
                entry["lastAction"] = str(value.get("summary") or "已完成")[:120]
                entry["updatedAt"] = now_ms
        elif subtype == "background_tasks_changed" and isinstance(value.get("tasks"), list):
            prev_non_empty = bool(inflight)
            live_ids = set()
            for t in value["tasks"]:
                if not isinstance(t, dict):
                    continue
                tid = t.get("task_id")
                if not isinstance(tid, str) or not tid or t.get("ambient") is True:
                    continue
                live_ids.add(tid)
                completed_task_ids.discard(tid)
                ttype = str(t.get("task_type") or "")
                if ttype not in AGENT_TASK_TYPES and tid not in agent_task_ids:
                    background_tasks[tid] = {
                        "id": tid,
                        "type": ttype or "local_bash",
                        "description": str(t.get("description") or background_tasks.get(tid, {}).get("description") or "后台脚本")[:120],
                    }
            for stale_id in list(inflight - live_ids):
                inflight.discard(stale_id)
                completed_task_ids.add(stale_id)
                background_tasks.pop(stale_id, None)
            for stale_bg in list(set(background_tasks.keys()) - live_ids):
                background_tasks.pop(stale_bg, None)
            inflight.update(live_ids)
            sync_background_task_notice()
            if prev_non_empty and finished and not inflight:
                last_task_completed_at = time.monotonic()
    elif kind == "rate_limit_event":
        info = value.get("rate_limit_info") if isinstance(value.get("rate_limit_info"), dict) else value
        state["rateLimit"] = info
        rl_status = str(info.get("status") or "").lower()
        ov_status = str(info.get("overageStatus") or "").lower()
        rl_type = str(info.get("rateLimitType") or "")
        using_overage = bool(info.get("isUsingOverage")) or ov_status in ("allowed", "allowed_warning")
        reset_label = _format_reset_ts(info.get("resetsAt") or info.get("resets_at"))
        # Only the primary window `status == "rejected"` (without active overage) means the request is rate-limited.
        # `overageStatus == "rejected"` (e.g. org_level_disabled) is normal on every request while `status == "allowed"`.
        if rl_status == "rejected" and not using_overage:
            last_rate_limit_rejection = info
            reason = rl_type or "rate_limit"
            ov_reason = str(info.get("overageDisabledReason") or "").strip()
            ov_note = f"，Extra Usage 未启用：{ov_reason}" if ov_reason else ""
            hint = f"（预计重置：{reset_label}）" if reset_label else ""
            upsert_notice("rate_limit", f"Claude 配额或频率已触顶（{reason}{ov_note}）{hint}", code="claude_rate_limit")
        elif rl_status == "rejected" and using_overage:
            upsert_notice("rate_limit_overage", "当前订阅窗口已用尽，正在使用 Extra Usage 计费继续执行。")
        elif rl_status == "allowed_warning":
            util = info.get("utilization")
            if not isinstance(util, (int, float)) and isinstance(info.get("unifiedWindows"), dict):
                vals = [w.get("utilization") for w in info["unifiedWindows"].values() if isinstance(w, dict) and isinstance(w.get("utilization"), (int, float))]
                util = max(vals) if vals else None
            pct = f"（已用 {round(float(util) * 100)}%）" if isinstance(util, (int, float)) else ""
            upsert_notice("rate_limit_warning", f"Claude 配额预警{pct}，请注意控制并发与上下文体积。")
        elif rl_status == "allowed":
            last_rate_limit_rejection = None
            clear_transient_notices({"rate_limit"})
    if kind in ("assistant", "stream_event") and value.get("parent_tool_use_id") is None:
        finished = False
        last_task_completed_at = 0.0
    if kind == "control_response" and value.get("response", {}).get("request_id") == "scope-init":
        if value["response"].get("subtype") == "error":
            raise RuntimeError(value["response"].get("error", "Claude initialization failed"))
        initialized = True
        state["activity"]["initializedAt"] = now_ms
        state["commands"] = value["response"].get("response", {}).get("commands", [])
        user(config["prompt"])
    elif kind == "control_request":
        request = value.get("request", {})
        rid = value["request_id"]
        if request.get("subtype") == "can_use_tool" and not stopping:
            if len(json.dumps(request)) > 500_000:
                respond(rid, {"behavior": "deny", "message": "Approval input exceeds display limit; split the operation"})
                event("permission", text="审批内容过大，已拒绝；请拆分操作")
                return
            pending[rid] = {"id": rid, "tool": request.get("tool_name", "Tool"),
                            "input": request.get("input", {}), "description": request.get("description", ""),
                            "reason": request.get("decision_reason", ""), "path": request.get("blocked_path", "")}
            state["status"] = "waiting_permission"
            _touch_activity(now_ms, phase="waiting_permission", progress=True, force_ts=True)
        else:
            respond(rid, {"behavior": "deny", "message": "SCOPE cannot handle this request or is stopping"})
    elif kind == "control_cancel_request":
        pending.pop(value.get("request_id"), None)
        if not pending and not stopping:
            state["status"] = "running"
            _touch_activity(now_ms, phase="waiting_api", force_ts=True)
    elif kind == "stream_event":
        parent_id = value.get("parent_tool_use_id")
        data = value.get("event", {})
        if parent_id:
            entry = find_subagent(tool_id=parent_id, promote=True)
            if entry is not None and data.get("type") == "content_block_delta" and data.get("delta", {}).get("type") == "text_delta":
                entry["partial"] = (entry.get("partial", "") + data["delta"].get("text", ""))[-8000:]
                entry["updatedAt"] = now_ms
                entry["hasWorkflow"] = True
            return
        etype = data.get("type")
        if etype == "message_start":
            last_system_error = ""
            _touch_activity(now_ms, api_event=True, force_ts=True)
        elif etype == "content_block_start":
            cb = data.get("content_block") if isinstance(data.get("content_block"), dict) else {}
            cb_type = cb.get("type")
            if cb_type == "thinking":
                _touch_activity(now_ms, phase="thinking", progress=True, api_event=True, force_ts=True)
            elif cb_type == "tool_use":
                _touch_activity(now_ms, phase="tool_use", progress=True, api_event=True, force_ts=True)
            elif cb_type == "text":
                _touch_activity(now_ms, phase="streaming", progress=True, api_event=True, force_ts=True)
        elif etype == "content_block_delta":
            delta = data.get("delta") if isinstance(data.get("delta"), dict) else {}
            dtype = delta.get("type")
            if dtype == "text_delta":
                chunk_txt = delta.get("text", "")
                partial += chunk_txt
                state["activity"]["textChars"] = int(state["activity"].get("textChars") or 0) + len(chunk_txt)
                _touch_activity(now_ms, phase="streaming", progress=True, api_event=True)
            elif dtype == "thinking_delta":
                t_chunk = delta.get("thinking") or delta.get("text") or ""
                state["activity"]["thinkingChars"] = int(state["activity"].get("thinkingChars") or 0) + len(t_chunk)
                _touch_activity(now_ms, phase="thinking", progress=True, api_event=True)
            elif dtype == "signature_delta":
                _touch_activity(now_ms, phase="thinking", progress=True, api_event=True)
            elif dtype == "input_json_delta":
                _touch_activity(now_ms, phase="tool_use", progress=True, api_event=True)
        elif etype == "error":
            err_txt = _stringify(data.get("error") or data)
            last_stream_error = {"text": err_txt}
            upsert_notice("stream_error", f"Claude 流式接口返回错误：{err_txt[:240]}", detail=err_txt[:1000])
            s_code, s_summary, s_detail = classify_claude_error(text=err_txt)
            if s_code in FATAL_API_CODES:
                _record_safety_block(s_code, s_summary, detail=s_detail, now_ms=now_ms, fatal=True)
            else:
                _touch_activity(now_ms, phase="retrying", api_event=True, force_ts=True)
        elif etype == "message_delta":
            delta = data.get("delta") if isinstance(data.get("delta"), dict) else {}
            sd = delta.get("stop_details")
            if delta.get("stop_reason") == "refusal" or (isinstance(sd, dict) and sd.get("type") == "refusal"):
                last_stream_error = {"stop_reason": delta.get("stop_reason"), "stop_details": sd}
                r_code, r_summary, r_detail = classify_claude_error(stop_reason=delta.get("stop_reason") or "refusal", stop_details=sd)
                _record_safety_block(r_code, r_summary, detail=r_detail, now_ms=now_ms, fatal=True)
    elif kind == "assistant":
        parent_id = value.get("parent_tool_use_id")
        msg = value.get("message") if isinstance(value.get("message"), dict) else {}
        if parent_id:
            entry = find_subagent(tool_id=parent_id, promote=True)
            if entry is not None:
                entry["updatedAt"] = now_ms
                entry["partial"] = ""
                if isinstance(msg.get("model"), str) and not entry.get("model"):
                    entry["model"] = msg["model"][:80]
                sub_is_err = bool(value.get("error") or value.get("isApiErrorMessage") or msg.get("stop_reason") == "refusal")
                for block in msg.get("content", []):
                    if not isinstance(block, dict):
                        continue
                    btype = block.get("type")
                    if btype == "thinking":
                        tval = str(block.get("thinking") or block.get("text") or "").strip()
                        if tval:
                            append_subagent_step(entry, {
                                "id": f"live-think-{now_ms}-{len(entry.get('steps', []))}",
                                "kind": "thinking",
                                "title": "思考过程",
                                "text": tval[:2500],
                                "timestamp": now_ms,
                            })
                    elif btype == "tool_use":
                        tname = str(block.get("name") or "工具调用")[:80]
                        tinput = block.get("input")
                        summary = subagent_tool_summary(tname, tinput)
                        entry["lastAction"] = f"{tname} · {summary}"[:96] if summary else tname
                        try:
                            in_str = json.dumps(tinput, ensure_ascii=False, indent=2) if tinput is not None else ""
                        except (TypeError, ValueError):
                            in_str = str(tinput)
                        append_subagent_step(entry, {
                            "id": str(block.get("id") or f"live-tool-{now_ms}-{len(entry.get('steps', []))}"),
                            "kind": "tool",
                            "toolName": tname,
                            "title": tname,
                            "summary": summary,
                            "inputPreview": in_str[:2500],
                            "output": "",
                            "isError": False,
                            "status": "running",
                            "timestamp": now_ms,
                        })
                    elif btype == "text":
                        tval = str(block.get("text") or "").strip()
                        if tval:
                            if not sub_is_err and not entry.get("lastAction"):
                                entry["lastAction"] = "生成回复中"
                            append_subagent_step(entry, {
                                "id": f"live-asst-{now_ms}-{len(entry.get('steps', []))}",
                                "kind": "assistant",
                                "title": "接口错误 / 拒答" if sub_is_err else "回复",
                                "text": tval[:6000],
                                "isError": sub_is_err,
                                "timestamp": now_ms,
                            })
            return
        partial = ""
        api_err = value.get("error")
        is_api_err = bool(value.get("isApiErrorMessage"))
        stop_reason = msg.get("stop_reason")
        stop_details = msg.get("stop_details")
        is_synthetic = str(msg.get("model") or "") == "<synthetic>"
        content_blocks = msg.get("content", []) if isinstance(msg.get("content"), list) else []
        text_chunks = [str(b.get("text") or "") for b in content_blocks if isinstance(b, dict) and b.get("type") == "text"]
        joined_text = "\n".join(c for c in text_chunks if c.strip()).strip()
        is_error_frame = bool(api_err or is_api_err or stop_reason == "refusal" or (isinstance(stop_details, dict) and stop_details.get("type") == "refusal"))
        if is_error_frame:
            last_assistant_error = {
                "api_error": api_err,
                "is_api_error": is_api_err,
                "stop_reason": stop_reason,
                "stop_details": stop_details,
                "text": joined_text,
            }
            a_code, a_summary, a_detail = classify_claude_error(
                text=joined_text,
                api_error=api_err or "",
                stop_reason=stop_reason or "",
                stop_details=stop_details,
                rate_limit_info=last_rate_limit_rejection,
            )
            if a_code in FATAL_API_CODES or a_code == "claude_classifier_blocked":
                _record_safety_block(a_code, a_summary, detail=a_detail, now_ms=now_ms, fatal=True)
            if api_err or is_api_err:
                # Synthetic API error frames are surfaced via structured turn error instead of normal assistant prose.
                for block in content_blocks:
                    if isinstance(block, dict) and block.get("type") == "tool_use":
                        tool_input = block.get("input", {})
                        if len(json.dumps(tool_input)) > 60000:
                            tool_input = {"preview": json.dumps(tool_input, ensure_ascii=False)[:60000], "truncated": True}
                        event("tool", id=block.get("id"), name=block.get("name"), input=tool_input)
                return
        else:
            is_local_command = bool(
                value.get("local_command_run")
                or value.get("local_command_source")
                or value.get("local_command_outcome")
            )
            if is_synthetic and not is_local_command and not any(isinstance(b, dict) and b.get("type") == "tool_use" for b in content_blocks):
                # Non-error <synthetic> placeholders (e.g. "No response requested.") should not be treated as errors or prose.
                return
            if is_local_command:
                outcome = value.get("local_command_outcome")
                local_failed = (
                    (isinstance(outcome, dict) and outcome.get("kind") == "failed")
                    or "<local-command-stderr>" in str(value.get("local_command_source") or "")
                )
                if local_failed and joined_text:
                    upsert_notice("local_command", joined_text[:2000])
                    return
            # A healthy assistant frame means any prior transient retry/error recovered.
            last_assistant_error = None
            last_stream_error = None
            last_system_error = ""
            state["activity"]["fatalApiError"] = None
            clear_transient_notices({"api_retry", "stream_error"})
        for block in content_blocks:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "thinking":
                t_val = str(block.get("thinking") or "").strip()
                if t_val:
                    state["activity"]["thinkingChars"] = max(int(state["activity"].get("thinkingChars") or 0), len(t_val))
                _touch_activity(now_ms, phase="thinking", progress=True, api_event=True)
            elif block.get("type") == "text":
                event("assistant", text=block.get("text", "")[-60000:])
                _touch_activity(now_ms, phase="streaming", progress=True, api_event=True, force_ts=True)
            elif block.get("type") == "tool_use":
                tool_name = block.get("name")
                tool_input = block.get("input", {})
                tid_use = str(block.get("id") or "")
                state["activity"]["toolCalls"] = int(state["activity"].get("toolCalls") or 0) + 1
                if tid_use:
                    open_tool_ids.add(tid_use)
                state["activity"]["activeToolCount"] = len(open_tool_ids)
                _touch_activity(now_ms, phase="tool_use", progress=True, api_event=True, force_ts=True)
                if tool_name in ("Agent", "Task") and isinstance(tool_input, dict):
                    tid = str(block.get("id") or f"sub-{len(subagents) + len(pending_subagents) + 1}")
                    prompt_val = str(tool_input.get("prompt") or "").strip()
                    pending_subagents[tid] = {
                        "id": tid,
                        "toolUseId": tid,
                        "role": str(tool_input.get("description") or prompt_val or "子代理任务")[:120],
                        "typeName": str(tool_input.get("subagent_type") or "agent")[:60],
                        "background": bool(tool_input.get("run_in_background")),
                        "status": "working",
                        "lastAction": "启动中",
                        "updatedAt": now_ms,
                        "hasWorkflow": True,
                        "steps": ([{"id": f"prompt-{tid}", "kind": "prompt", "title": "子代理任务", "text": prompt_val[:4000], "timestamp": now_ms}] if prompt_val else []),
                        "partial": "",
                    }
                if len(json.dumps(tool_input)) > 60000: tool_input = {"preview": json.dumps(tool_input, ensure_ascii=False)[:60000], "truncated": True}
                event("tool", id=block.get("id"), name=tool_name, input=tool_input)
    elif kind == "user" and isinstance(value.get("message", {}).get("content"), list):
        if value.get("parent_tool_use_id"):
            entry = find_subagent(tool_id=value.get("parent_tool_use_id"), promote=True)
            if entry is not None:
                entry["updatedAt"] = now_ms
                for block in value["message"]["content"]:
                    if isinstance(block, dict) and block.get("type") == "tool_result":
                        tid = str(block.get("tool_use_id") or "")
                        raw_out = block.get("content", "")
                        if isinstance(raw_out, list):
                            out_text = "\n".join(
                                (p.get("text", "") if isinstance(p, dict) else str(p))
                                for p in raw_out
                                if not (isinstance(p, dict) and p.get("type") == "image")
                            )
                        elif isinstance(raw_out, str):
                            out_text = raw_out
                        else:
                            out_text = json.dumps(raw_out, ensure_ascii=False)
                        is_err = bool(block.get("is_error"))
                        for step in reversed(entry.get("steps", [])):
                            if step.get("kind") == "tool" and step.get("id") == tid:
                                step["output"] = out_text[:3000]
                                step["isError"] = is_err
                                step["status"] = "failed" if is_err else "completed"
                                break
            return
        for block in value["message"]["content"]:
            if block.get("type") == "tool_result":
                content = block.get("content", "")
                tid = block.get("tool_use_id")
                is_err = bool(block.get("is_error"))
                text_val = content if isinstance(content, str) else json.dumps(content)
                if tid and tid in pending_subagents:
                    if is_err:
                        pending_subagents.pop(tid, None)
                    else:
                        subagents[tid] = pending_subagents.pop(tid)
                if tid and tid in subagents:
                    entry = subagents[tid]
                    if "Async agent launched" in text_val or (entry.get("background") and entry.get("taskId") and entry["taskId"] in inflight):
                        entry["background"] = True
                        entry["lastAction"] = "后台运行中"
                        entry["updatedAt"] = now_ms
                    else:
                        entry["status"] = "failed" if is_err else "completed"
                        entry["lastAction"] = "失败" if is_err else "已完成"
                        entry["updatedAt"] = now_ms
                if not is_err and isinstance(text_val, str):
                    bg_m = BG_BASH_RESULT_RE.search(text_val)
                    if bg_m:
                        bg_id = bg_m.group(1)
                        if bg_id not in completed_task_ids:
                            inflight.add(bg_id)
                            if bg_id not in agent_task_ids and bg_id not in background_tasks:
                                background_tasks[bg_id] = {"id": bg_id, "type": "local_bash", "description": "后台脚本"}
                                sync_background_task_notice()
                if tid:
                    open_tool_ids.discard(str(tid))
                state["activity"]["activeToolCount"] = len(open_tool_ids)
                _touch_activity(now_ms, phase="tool_use" if open_tool_ids else "waiting_api", progress=True, force_ts=True)
                if isinstance(text_val, str) and SAFETY_BLOCK_RE.search(text_val):
                    sb_code, sb_summary, sb_detail = classify_claude_error(text=text_val)
                    _record_safety_block(sb_code, sb_summary, tool=str(tid or "tool"), detail=sb_detail, now_ms=now_ms, fatal=False)
                    upsert_notice("safety_block", sb_summary, code=sb_code, detail=text_val[:1000])
                event("tool_result", id=tid, text=text_val[-12000:], isError=is_err)
    elif kind == "user" and not value.get("parent_tool_use_id") and isinstance(value.get("message", {}).get("content"), str):
        raw_user_text = value["message"]["content"]
        for bg_id in TASK_NOTIF_ID_RE.findall(raw_user_text):
            was_inflight = bg_id in inflight
            inflight.discard(bg_id)
            completed_task_ids.add(bg_id)
            background_tasks.pop(bg_id, None)
            sync_background_task_notice()
            if was_inflight and finished and not inflight:
                last_task_completed_at = time.monotonic()
        for stream_kind, body in LOCAL_CMD_TAG_RE.findall(raw_user_text):
            cleaned = body.strip()
            if not cleaned:
                continue
            if emitted_compact_boundary and stream_kind == "stdout" and cleaned.lower().startswith("compacted"):
                continue
            if stream_kind == "stderr":
                upsert_notice("local_command", cleaned[:2000])
            elif not (state["events"] and state["events"][-1].get("text") == cleaned[:4000]):
                event("permission", text=cleaned[:4000])
    elif kind == "result":
        partial = ""
        if cancelling_for_steer and steering_item is not None:
            finished = True
            turn_failed = False
            state["error"] = None
            state["errorCode"] = None
            state["errorDetail"] = None
            return
        result_value = value
        res_text = _stringify(value.get("result"))
        errs_text = _join_errors(value.get("errors"))
        subtype = _stringify(value.get("subtype"))
        denials = value.get("permission_denials") if isinstance(value.get("permission_denials"), list) else []
        aerr = last_assistant_error or {}
        serr = last_stream_error or {}
        result_stop_reason = _stringify(value.get("stop_reason"))
        result_stop_details = value.get("stop_details")
        stop_reason = result_stop_reason or _stringify(aerr.get("stop_reason") or serr.get("stop_reason"))
        stop_details = result_stop_details or aerr.get("stop_details") or serr.get("stop_details")
        api_error = _stringify(aerr.get("api_error"))
        # The `result` frame is authoritative: transient mid-turn retries/rate_limit_events never fail a succeeded turn.
        # Note: use merged stop_reason/stop_details (from stream_event/assistant fallback too) so HTTP 200 refusals are never missed.
        denial_code = ""
        if denials:
            denial_code, _, _ = classify_claude_error(denials=denials)
        unrecovered_classifier_block = bool(
            denial_code == "claude_classifier_blocked"
            and (not res_text or len(res_text) < 40 or SAFETY_BLOCK_RE.search(res_text))
        )
        is_result_failure = bool(
            value.get("is_error")
            or subtype.startswith("error_")
            or stop_reason.lower() == "refusal"
            or (isinstance(stop_details, dict) and stop_details.get("type") == "refusal")
            or unrecovered_classifier_block
        )
        open_tool_ids.clear()
        state["activity"]["activeToolCount"] = 0
        if is_result_failure:
            # Only feed `res_text` to error regex classification when `is_error` is true and no structured errors exist,
            # so normal answer prose on `error_max_turns` never false-matches auth/risk/rate-limit patterns.
            structured_text_parts = [
                errs_text,
                aerr.get("text") or "",
                serr.get("text") or "",
                (res_text if value.get("is_error") else ""),
                (last_system_error if not (errs_text or aerr.get("text")) else ""),
            ]
            raw_text = "\n".join(p for p in structured_text_parts if p)
            code, summary, detail = classify_claude_error(
                text=raw_text,
                api_error=api_error,
                stop_reason=stop_reason,
                stop_details=stop_details,
                subtype=subtype,
                denials=denials,
                rate_limit_info=last_rate_limit_rejection,
            )
            state["errorCode"] = code
            state["error"] = summary
            state["errorDetail"] = detail
            if code in FATAL_API_CODES or code == "claude_classifier_blocked":
                _record_safety_block(code, summary, detail=detail, now_ms=now_ms, fatal=True)
            else:
                _touch_activity(now_ms, phase="failed", progress=True, force_ts=True)
            if code in ("permission_required", "claude_classifier_blocked", "claude_policy_refusal", "claude_execution_error") and res_text and not re.match(r"^(?:API\s+Error:|\[ede_diagnostic\])", res_text, re.I):
                state["text"] = res_text[-120000:]
            else:
                state["text"] = ""
            turn_failed = True
        else:
            clear_transient_notices({"compacting"})
            state["text"] = res_text[-120000:]
            state["error"] = None
            state["errorCode"] = None
            state["errorDetail"] = None
            state["activity"]["fatalApiError"] = None
            _touch_activity(now_ms, phase="completed", progress=True, force_ts=True)
            turn_failed = False
            local_cmd = _stringify(value.get("local_command"))
            if local_cmd and not res_text and not _turn_has_visible_output():
                event("permission", text=f"原生命令已完成：/{local_cmd}")
            if denials:
                code, summary, detail = classify_claude_error(denials=denials)
                if code == "claude_classifier_blocked":
                    _record_safety_block(code, summary, detail=detail, now_ms=now_ms, fatal=False)
                upsert_notice("permission_denial", summary, code=code, detail=detail[:1000])
        finished = True
        last_task_completed_at = 0.0

args = [config["executable"], "-p", "--input-format", "stream-json", "--output-format", "stream-json",
        "--verbose", "--include-partial-messages", "--permission-prompt-tool", "stdio",
        "--permission-mode", "acceptEdits" if config["permissionMode"] == "workspace" else config["permissionMode"]]
if config.get("executableArgv"):
    args = [*config["executableArgv"], *args[1:]]
if config.get("model"): args += ["--model", config["model"]]
if config.get("effort"): args += ["--effort", config["effort"]]
if config.get("resumeSessionId"): args += ["--resume", config["resumeSessionId"]]
child = None
chunks_q = None
try:
    with (root / "claude-stderr").open("wb") as errors:
        claude_env = {
            **os.environ,
            "CLAUDE_CODE_SDK_READS_SESSION_STATE": "1",
            "SCOPE_REAL_HOME": str(Path.home()),
            "SCOPE_PARENT_RUN_ID": root.name,
            "SCOPE_PARENT_PROVIDER": "claude",
            "SCOPE_PARENT_CWD": str(config.get("cwd") or ""),
            "SCOPE_SUBAGENT_DEPTH": str(int(config.get("subagentDepth") or 0)),
        }
        if config.get("resumeSessionId"):
            claude_env["SCOPE_PARENT_SESSION_ID"] = str(config.get("resumeSessionId"))
        popen_kw = {
            "cwd": config["cwd"],
            "stdin": subprocess.PIPE,
            "stdout": subprocess.PIPE,
            "stderr": errors,
            "env": claude_env,
        }
        if os.name == "nt":
            popen_kw["creationflags"] = 0x08000200
        else:
            popen_kw["start_new_session"] = True
        child = subprocess.Popen(args, **popen_kw)
        save()
        selector = None
        if os.name == "nt":
            chunks_q = _pyqueue.Queue()
            def _pump_stdout():
                try:
                    while True:
                        data = os.read(child.stdout.fileno(), 65536)
                        if not data:
                            break
                        chunks_q.put(data)
                except Exception:
                    pass
                finally:
                    chunks_q.put(None)
            threading.Thread(target=_pump_stdout, daemon=True).start()
        else:
            selector = selectors.DefaultSelector()
            selector.register(child.stdout, selectors.EVENT_READ)
        send({"type": "control_request", "request_id": "scope-init", "request": {"subtype": "initialize", "hooks": {}}})
        buffer = b""
        started = time.monotonic()
        snapshot_dirty = False
        while child.poll() is None:
            # Keep the control loop responsive without encoding the entire event
            # history on every idle selector timeout or every single token delta.
            raw_chunks = []
            if os.name == "nt":
                try:
                    first = chunks_q.get(timeout=0.15)
                    if first:
                        raw_chunks.append(first)
                    while True:
                        more = chunks_q.get_nowait()
                        if more:
                            raw_chunks.append(more)
                except _pyqueue.Empty:
                    pass
            else:
                for key, _ in selector.select(0.15):
                    chunk = os.read(key.fd, 65536)
                    if chunk:
                        raw_chunks.append(chunk)
            for chunk in raw_chunks:
                buffer += chunk
                if len(buffer) > 8_000_000: raise RuntimeError("Claude event exceeds size limit")
                while b"\n" in buffer:
                    line, buffer = buffer.split(b"\n", 1)
                    try:
                        value = json.loads(line)
                    except ValueError:
                        plain = line.decode("utf-8", errors="replace").strip()
                        if plain:
                            non_json_stdout.append(plain[:500])
                            if len(non_json_stdout) > 20:
                                non_json_stdout.pop(0)
                        continue
                    if isinstance(value, dict):
                        frame(value)
                        snapshot_dirty = True
            _lock_ex(mutex)
            try:
                incoming = [(file, json.loads(file.read_text(encoding="utf-8"))) for file in controls.glob("*.json") if file.name not in seen]
                for file, command in sorted(incoming, key=lambda item: (item[1].get("_sequence", 0), item[0].stat().st_mtime_ns, item[0].name)):
                    seen.add(file.name)
                    try:
                        action = command["action"]
                        if closing or stopping: raise ValueError("本轮正在结束，请等待后重新发送")
                        if action == "message":
                            now_ms = int(time.time() * 1000)
                            item = {
                                "id": command["id"],
                                "prompt": command["prompt"],
                                "display": command.get("displayPrompt") or command["prompt"],
                                "createdAt": now_ms,
                            }
                            if command.get("mode") == "steer":
                                begin_steer(item)
                            else:
                                queue.append(item)
                        elif action == "steer":
                            qid = command.get("queueId")
                            if qid:
                                idx = next((i for i, q in enumerate(queue) if q["id"] == qid), None)
                                if idx is None:
                                    raise ValueError("该排队消息已发送或已取消")
                                item = queue.pop(idx)
                            else:
                                raw_prompt = command.get("prompt")
                                if not raw_prompt:
                                    raise ValueError("缺少引导消息内容")
                                item = {
                                    "id": command["id"],
                                    "prompt": raw_prompt,
                                    "display": command.get("displayPrompt") or raw_prompt,
                                    "createdAt": int(time.time() * 1000),
                                }
                            begin_steer(item)
                        elif action == "cancel_queued":
                            qid = command.get("queueId")
                            idx = next((i for i, q in enumerate(queue) if q["id"] == qid), None)
                            if idx is None:
                                raise ValueError("该排队消息已发送或已取消")
                            queue.pop(idx)
                        elif action == "permission":
                            request = pending.get(command["requestId"])
                            if not request: raise ValueError("权限请求已失效或已处理")
                            response = {"behavior": "deny", "message": "用户拒绝了这次操作"}
                            if command["decision"] == "allow":
                                original = request["input"]
                                if request["tool"] == "AskUserQuestion":
                                    answers = command.get("answers", {})
                                    questions = original.get("questions", [])
                                    if not questions or any(not isinstance(answers.get(q["question"]), str) or not answers[q["question"]].strip() for q in questions):
                                        raise ValueError("请回答所有问题后提交")
                                    original = {**original, "answers": {q["question"]: answers[q["question"]] for q in questions}}
                                response = {"behavior": "allow", "updatedInput": original}
                            respond(request["id"], response)
                            pending.pop(command["requestId"], None)
                            event("permission", text=f'{request["tool"]}: ' + ("允许这次" if command["decision"] == "allow" else "已拒绝"))
                            state["status"] = "waiting_permission" if pending else "running"
                        elif action == "stop":
                            stopping = time.monotonic()
                            cancelled_count = len(queue) + (1 if steering_item is not None else 0)
                            if cancelled_count: event("permission", text=f"已取消 {cancelled_count} 条尚未执行的追加消息")
                            queue.clear()
                            steering_item = None
                            cancelling_for_steer = False
                            for request in list(pending.values()): respond(request["id"], {"behavior": "deny", "message": "用户已停止", "interrupt": True})
                            pending.clear()
                            send({"type": "control_request", "request_id": "scope-stop", "request": {"subtype": "interrupt"}})
                            state["status"] = "stopping"
                        state["controlResults"].append({"id": command["id"], "status": "accepted"})
                    except (KeyError, ValueError) as error:
                        state["controlResults"].append({"id": command.get("id"), "status": "rejected", "error": str(error)})
                if initialized and steering_item is not None and not cancelling_for_steer and not finished and not stopping and not closing:
                    snapshot_dirty = True
                    for req in list(pending.values()):
                        respond(req["id"], {"behavior": "deny", "message": "用户发起了新引导消息，中断当前操作", "interrupt": True})
                    pending.clear()
                    cancelling_for_steer = True
                    steer_cancel_at = time.monotonic()
                    send({"type": "control_request", "request_id": f"scope-steer-{steering_item['id'][:8]}", "request": {"subtype": "interrupt"}})
                    state["status"] = "running"
                if finished and not stopping and not closing and not pending:
                    if steering_item is not None:
                        target = steering_item
                        steering_item = None
                        cancelling_for_steer = False
                        steer_cancel_at = 0.0
                        dispatch_queued_item(target, delivery="steer")
                        snapshot_dirty = True
                    elif queue and not turn_failed and session_state in (None, "idle") and not (inflight & agent_task_ids):
                        dispatch_queued_item(queue.pop(0), delivery="queued")
                        snapshot_dirty = True
                    elif not inflight and session_state in (None, "idle") and (not last_task_completed_at or time.monotonic() - last_task_completed_at >= 2.5):
                        if queue and turn_failed:
                            event("permission", text=f"因本轮触发错误或风控拦截，已取消 {len(queue)} 条尚未执行的追加消息，避免重复请求")
                            queue.clear()
                        closing = time.monotonic()
                        state["status"] = "finishing"
                        child.stdin.close()
                        snapshot_dirty = True
                elif cancelling_for_steer and steering_item is not None and time.monotonic() - steer_cancel_at > 6.0:
                    target = steering_item
                    steering_item = None
                    cancelling_for_steer = False
                    steer_cancel_at = 0.0
                    dispatch_queued_item(target, delivery="steer")
                    snapshot_dirty = True
                if snapshot_dirty or incoming:
                    urgent_save = (
                        bool(incoming)
                        or last_save_at == 0.0
                        or state["status"] != last_saved_status
                        or len(pending) != last_saved_pending
                        or finished
                        or bool(stopping)
                        or bool(closing)
                        or bool(state["activity"].get("fatalApiError"))
                    )
                    if urgent_save or (time.monotonic() - last_save_at >= SNAPSHOT_MIN_INTERVAL_SEC):
                        save()
                        snapshot_dirty = False
            finally: _unlock(mutex)
            now = time.monotonic()
            if not initialized and now - started > 30: raise RuntimeError("Claude initialization timed out")
            if stopping:
                elapsed = now - stopping
                stage = 3 if elapsed > 12 else 2 if elapsed > 8 else 1 if elapsed > 2 else 0
                if stage > signal_stage and child.poll() is None:
                    _kill_tree(child, [None, signal.SIGINT, signal.SIGTERM, getattr(signal, "SIGKILL", signal.SIGTERM)][stage])
                    signal_stage = stage
            elif closing and now - closing > 15:
                # Normal completion: signal ONLY the Claude CLI process, NEVER os.killpg(),
                # so detached background scripts (e.g. `nohup ... &`) sharing its PGID survive.
                try:
                    if now - closing > 22:
                        child.kill()
                    else:
                        child.terminate()
                except ProcessLookupError:
                    pass
        # Drain any trailing buffered bytes after process exit so final JSON frames are not lost.
        try:
            if os.name == "nt" and chunks_q is not None:
                deadline_drain = time.monotonic() + 1.0
                while time.monotonic() < deadline_drain:
                    try:
                        trailing = chunks_q.get(timeout=0.05)
                    except _pyqueue.Empty:
                        break
                    if trailing is None:
                        break
                    buffer += trailing
            else:
                trailing = child.stdout.read()
                if trailing:
                    buffer += trailing
            for line in buffer.splitlines():
                if not line.strip():
                    continue
                try:
                    value = json.loads(line)
                    if isinstance(value, dict):
                        frame(value)
                except ValueError:
                    plain = line.decode("utf-8", errors="replace").strip()
                    if plain:
                        non_json_stdout.append(plain[:500])
                        if len(non_json_stdout) > 20:
                            non_json_stdout.pop(0)
        except Exception:
            pass
        child.wait()
        state["status"] = "stopped" if stopping else "failed" if (not result_value or turn_failed or result_value.get("is_error")) else "completed"
        if state["status"] == "stopped":
            for entry in subagents.values():
                if entry.get("status") == "working": entry["status"] = "stopped"
        elif state["status"] in ("completed", "failed") and not inflight:
            for entry in subagents.values():
                if entry.get("status") == "working":
                    entry["status"] = "completed" if state["status"] == "completed" else "failed"
        if state["status"] == "failed" and not state.get("errorCode"):
            stderr_tail = (root / "claude-stderr").read_text(encoding="utf-8", errors="replace")[-2000:].strip()
            stdout_tail = "\n".join(non_json_stdout)[-2000:].strip()
            aerr = last_assistant_error or {}
            serr = last_stream_error or {}
            fallback_text = state.get("error") or aerr.get("text") or serr.get("text") or last_system_error or ""
            if not (fallback_text or stderr_tail or stdout_tail or last_rate_limit_rejection):
                state["errorCode"] = "claude_execution_error"
                state["error"] = "Claude exited without a result"
            else:
                code, summary, detail = classify_claude_error(
                    text=fallback_text,
                    api_error=aerr.get("api_error") or "",
                    stop_reason=aerr.get("stop_reason") or serr.get("stop_reason") or "",
                    stop_details=aerr.get("stop_details") or serr.get("stop_details"),
                    rate_limit_info=last_rate_limit_rejection,
                    stderr=stderr_tail,
                    stdout_extra=stdout_tail,
                )
                state["errorCode"] = code
                state["error"] = summary
                state["errorDetail"] = detail
except Exception as error:
    state["status"] = "failed"
    stderr_tail = ""
    try:
        stderr_tail = (root / "claude-stderr").read_text(encoding="utf-8", errors="replace")[-2000:].strip()
    except OSError:
        pass
    stdout_tail = "\n".join(non_json_stdout)[-2000:].strip()
    code, summary, detail = classify_claude_error(
        text=str(error),
        stderr=stderr_tail,
        stdout_extra=stdout_tail,
    )
    state["errorCode"] = code
    state["error"] = summary
    state["errorDetail"] = detail
finally:
    if child and child.poll() is None:
        if stopping:
            try: _kill_tree(child, signal.SIGTERM)
            except ProcessLookupError: pass
            try: child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                try: _kill_tree(child, getattr(signal, "SIGKILL", signal.SIGTERM))
                except ProcessLookupError: pass
                child.wait()
        else:
            try: child.terminate()
            except ProcessLookupError: pass
            try: child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                try: child.kill()
                except ProcessLookupError: pass
                child.wait()
    pending.clear()
    queue.clear()
    steering_item = None
    save()
