"""Owned ACP v1 process (Antigravity `agy acp` and Google `gemini --acp`). Durable controls; never takes over an external terminal."""
from datetime import datetime
import json
import os
import queue as _pyqueue
import re
from pathlib import Path
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
from scope_acp_forms import fields, validate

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
         "permissions": [], "controlResults": [], "subagents": [], "queue": [], "steering": None,
         "text": "", "interactive": True, "commands": []}
base_argv = list(config.get("executableArgv") or ([config["executable"]] if config.get("executable") else ["agy"]))
_exe_leaf = Path(str(base_argv[-1] if base_argv else config.get("executable") or "")).name.lower()
is_gemini_cli = (
    str(config.get("cliFlavor") or "").lower() == "gemini"
    or _exe_leaf in ("gemini", "gemini.exe", "gemini.js", "gemini.mjs", "gemini.cmd")
)
cli_label = "Gemini CLI" if is_gemini_cli else "AGY"
pending, requests, seen, queue, subagents, pending_spawns = {}, {}, set(), [], {}, {}
child, stopping, finished, ready = None, None, False, False
steering_item, cancelling_for_steer, steer_cancel_at = None, False, 0.0
native_steer_supported, steer_retry_at = True, 0.0
active_prompt_id, prompt_meta, last_subagent_active_at = None, {}, 0.0
counter, last_snapshot, active_prompt, last_subagent_scan = 0, None, "", 0.0
last_save_at, last_saved_status, last_saved_pending = 0.0, state["status"], 0
SNAPSHOT_MIN_INTERVAL_SEC = max(0.0, float(os.environ.get("SCOPE_INTERACTIVE_SAVE_INTERVAL_SEC", "0.5")))
saw_acp_thought, seen_brain_thoughts, turn_started_at = False, set(), time.time()
preexisting_cids, baseline_captured = set(), False
commands_received, deferred_prompt, deferred_prompt_deadline = False, None, 0.0
COMMANDS_WAIT_TIMEOUT_SEC = float(os.environ.get("SCOPE_ACP_COMMANDS_WAIT_SEC", "5.0"))
SUBAGENT_GRACE_SEC = float(os.environ.get("SCOPE_ACP_SUBAGENT_GRACE_SEC", "3.0"))
SUBAGENT_POLL_SEC = float(os.environ.get("SCOPE_ACP_SUBAGENT_POLL_SEC", "1.0"))
SLASH_CMD_RE = re.compile(r"^/([\w:-]+)(?:\s|$)")
CREATED_SUBAGENT_RE = re.compile(r'Created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})"')
SENDER_RE = re.compile(r'sender=([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})')
PATH_ARG_KEYS = {"Path", "AbsolutePath", "TargetFile", "file_path", "path", "DirectoryPath", "SearchPath"}

def _parse_iso_ts(raw):
    if not isinstance(raw, str) or not raw.strip():
        return 0.0
    try:
        return datetime.fromisoformat(raw.strip().replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0

def _summarize_tool_args(name, args):
    if not isinstance(args, dict):
        return ""
    for key in ("Role", "Path", "AbsolutePath", "TargetFile", "file_path", "path", "CommandLine", "command", "Query", "query", "Url", "url", "Recipient", "name", "focus", "description"):
        val = args.get(key)
        cleaned = _clean_arg(val) if isinstance(val, str) else ""
        if cleaned:
            line = cleaned.splitlines()[0].strip()
            if key in PATH_ARG_KEYS and ("/" in line or "\\" in line):
                parts = [p for p in line.replace("\\", "/").rstrip("/").split("/") if p]
                return ("/".join(parts[-2:]) if len(parts) >= 2 else (parts[-1] if parts else line))[:80]
            return line[:80]
    return ""

def _clean_arg(value):
    if not isinstance(value, str):
        return str(value) if value is not None else ""
    text = value.strip()
    if len(text) >= 2 and text.startswith('"') and text.endswith('"'):
        try:
            decoded = json.loads(text)
            if isinstance(decoded, str):
                return decoded.strip()
        except ValueError:
            pass
        return text[1:-1].strip()
    return text

def _extract_conversation_id(content):
    if isinstance(content, str):
        m = re.search(r'"conversationId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})"', content)
        return m.group(1) if m else ""
    if isinstance(content, dict):
        cid = content.get("conversationId")
        if isinstance(cid, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}", cid):
            return cid
        for v in content.values():
            found = _extract_conversation_id(v)
            if found:
                return found
    elif isinstance(content, list):
        for elem in content:
            found = _extract_conversation_id(elem)
            if found:
                return found
    return ""

def _profile_home(profile):
    if not profile:
        return Path.home()
    if not re.fullmatch(r"[a-zA-Z0-9._-]{1,64}", profile) or profile in (".", ".."):
        raise ValueError("无效的 Antigravity 账号配置名")
    return Path.home() / ".agy-profiles" / profile

def _has_valid_session_db(home, sid):
    if not sid or not re.fullmatch(r"[a-fA-F0-9-]{36}", sid):
        return False
    db = home / ".gemini/antigravity-cli/conversations" / (sid + ".db")
    try:
        return not db.is_symlink() and db.resolve() == db and db.is_file() and db.stat().st_size > 0
    except OSError:
        return False

def _discover_session_home(sid):
    """Locate the unique AGY profile owning sid.db when agyHistoryProfile is omitted."""
    if not sid or not re.fullmatch(r"[a-fA-F0-9-]{36}", sid):
        return None
    matches = []
    default_home = Path.home()
    if _has_valid_session_db(default_home, sid):
        matches.append(default_home)
    profiles_root = default_home / ".agy-profiles"
    if profiles_root.is_dir() and not profiles_root.is_symlink():
        for entry in sorted(profiles_root.iterdir(), key=lambda p: p.name):
            name = entry.name
            if not re.fullmatch(r"[a-zA-Z0-9._-]{1,64}", name) or name in (".", ".."):
                continue
            if entry.is_symlink() or not entry.is_dir():
                continue
            if _has_valid_session_db(entry, sid):
                matches.append(entry)
    return matches[0] if len(matches) == 1 else None

def _agy_home():
    # Native logs, including the ones written by subagents, stay with the database.
    if "agyHistoryProfile" in config and config.get("agyHistoryProfile") is not None:
        return _profile_home(config.get("agyHistoryProfile") or "")
    primary = _profile_home(config.get("agyProfile") or "")
    sid = config.get("resumeSessionId") or ""
    if sid and not _has_valid_session_db(primary, sid):
        discovered = _discover_session_home(sid)
        if discovered is not None:
            return discovered
    return primary

def _resume_data_dir():
    """Isolate login writes per ACP process while sharing the original history."""
    if is_gemini_cli or os.name == "nt":
        return None
    account = _profile_home(config.get("agyProfile", "")) / ".gemini/antigravity-cli"
    owner = _agy_home() / ".gemini/antigravity-cli"
    sid = config.get("resumeSessionId") or ""
    if owner != account and not re.fullmatch(r"[a-fA-F0-9-]{36}", sid):
        raise ValueError("缺少有效的原会话 ID")
    db = owner / "conversations" / (sid + ".db")
    token_names = ("antigravity-oauth-token-unified", "antigravity-oauth-token-unified-session") if (account / "antigravity-oauth-token-unified").is_file() else ("antigravity-oauth-token",)
    token = account / token_names[0]
    if owner != account and (db.resolve() != db or not db.is_file() or not db.stat().st_size):
        raise RuntimeError("原会话数据库不可用，已停止续聊")
    if owner == account and not token.exists() and not config.get("agyExpectedEmail"):
        # Other authentication backends may not have a file-based login.
        return None
    if token.resolve() != token or not token.is_file():
        raise RuntimeError("目标 AGY 账号不可用，请重新登录")
    # Link whole storage directories so SQLite's WAL, native presence locks,
    # new child sessions and artifacts all live at their original locations.
    temp = tempfile.TemporaryDirectory(prefix="scope-acp-", dir=account.parent)
    view = Path(temp.name)
    try:
        for name in ("conversations", "brain", "annotations", "presence", "media_cas"):
            folder = owner / name
            if folder.is_symlink():
                raise RuntimeError("原会话数据目录异常，已停止续聊")
            folder.mkdir(mode=0o700, exist_ok=True)
            (view / name).symlink_to(folder, target_is_directory=True)
        # AGY's native catalog tracks child IDs, workspace and updated timestamps.
        # SQLite resolves the link before opening the original WAL and SHM.
        summaries = owner / "conversation_summaries.db"
        if summaries.is_file() and not summaries.is_symlink():
            (view / summaries.name).symlink_to(summaries)
        # A long-running permission prompt can outlive a new login. A token
        # refresh in this private 0700 view must never write back to the profile.
        for name in token_names:
            path = account / name
            if name != token_names[0] and not path.exists():
                continue
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
                meta = os.fstat(source.fileno())
                if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.geteuid():
                    raise RuntimeError("AGY 凭据文件或归属异常")
                with os.fdopen(os.open(view / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as dest:
                    shutil.copyfileobj(source, dest)
        for name in ("settings.json", "installation_id", "mcp", "plugin_data"):
            path = account / name
            if path.exists():
                (view / name).symlink_to(path, target_is_directory=path.is_dir())
        return temp
    except Exception:
        temp.cleanup()
        raise

def _agy_env():
    profile = str(config.get("agyProfile") or "").strip()
    env = dict(os.environ)
    env["SCOPE_REAL_HOME"] = str(Path.home())
    env["SCOPE_PARENT_RUN_ID"] = root.name
    env["SCOPE_PARENT_PROVIDER"] = "antigravity"
    env["SCOPE_PARENT_CWD"] = str(config.get("cwd") or "")
    if config.get("resumeSessionId"):
        env["SCOPE_PARENT_SESSION_ID"] = str(config.get("resumeSessionId"))
    env["SCOPE_SUBAGENT_DEPTH"] = str(int(config.get("subagentDepth") or 0))
    agy_home = _profile_home(profile)
    # AGY 1.6 uses the SSH unified login only in remote mode. A headless
    # systemd service otherwise falls back to the old desktop account.
    if (agy_home / ".gemini/antigravity-cli/antigravity-oauth-token-unified").is_file() and not any(
            env.get(k) for k in ("SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY", "DISPLAY", "WAYLAND_DISPLAY")):
        env["SSH_CLIENT"] = "127.0.0.1 0 0"
    for k in ("ANTIGRAVITY_APP_DATA_DIR", "ANTIGRAVITY_AGENTAPI_EXE", "ANTIGRAVITY_SOURCE_METADATA", "ANTIGRAVITY_PROJECT_ID"):
        env.pop(k, None)
    if "agyHistoryProfile" in config or _agy_home() != agy_home:
        env.pop("AGY_PROFILE", None)
    if not profile:
        return env
    env.pop("DBUS_SESSION_BUS_ADDRESS", None)
    env["HOME"] = str(agy_home)
    if os.name == "nt":
        env["USERPROFILE"] = str(agy_home)
    env["XDG_CONFIG_HOME"] = str(agy_home / ".config")
    env["XDG_CACHE_HOME"] = str(agy_home / ".cache")
    env["AGY_PROFILE"] = profile
    return env

def _verify_login(view, env):
    if is_gemini_cli:
        return
    expected = str(config.get("agyExpectedEmail") or "").strip().lower()
    if not expected:
        return
    if not view:
        result = subprocess.run([*base_argv, "login", "--status"], env=env,
                                capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=8)
        email = re.search(r"[a-zA-Z0-9_.+-]+@[a-zA-Z0-9.-]+[.][a-zA-Z]+", result.stdout or "")
        if result.returncode or not email or email[0].lower() != expected:
            raise RuntimeError("登录身份已变化或无法验证，请刷新账号后重试。消息未发送。")
        return
    # login --status has no --app-data-dir. Inspect the *same* credential
    # snapshot as the new worker, without changing its real HOME or workspace.
    with tempfile.TemporaryDirectory(prefix="scope-identity-") as identity:
        home = Path(identity)
        (home / ".gemini").mkdir(mode=0o700)
        (home / ".gemini/antigravity-cli").symlink_to(view.name, target_is_directory=True)
        check_env = dict(env, HOME=str(home), XDG_CONFIG_HOME=str(home / ".config"), XDG_CACHE_HOME=str(home / ".cache"))
        result = subprocess.run([config["executable"], "login", "--status"], env=check_env,
                                capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=8)
    email = re.search(r"[a-zA-Z0-9_.+-]+@[a-zA-Z0-9.-]+[.][a-zA-Z]+", result.stdout or "")
    if result.returncode or not email or email[0].lower() != expected:
        raise RuntimeError("登录身份已变化或无法验证，请刷新账号后重试。消息未发送。")

def snapshot_preexisting_subagents():
    global baseline_captured
    if is_gemini_cli or baseline_captured:
        return
    sid = state.get("sessionId")
    if not isinstance(sid, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}", sid):
        return
    brain_root = (_agy_home() / ".gemini/antigravity-cli/brain").resolve()
    logs = brain_root / sid / ".system_generated/logs"
    parent_file = next((p for p in (logs / "transcript_full.jsonl", logs / "transcript.jsonl") if p.is_file()), None)
    baseline_captured = True
    if parent_file is None or brain_root not in parent_file.resolve().parents:
        return
    try:
        size = parent_file.stat().st_size
        start = max(0, size - 262_144)
        with parent_file.open("rb") as h:
            h.seek(start)
            data = h.read(262_144)
        if start > 0 and b"\n" in data:
            data = data.split(b"\n", 1)[1]
        for line in data.splitlines():
            try: row = json.loads(line)
            except (ValueError, UnicodeError): continue
            if isinstance(row, dict) and row.get("type") == "GENERIC" and isinstance(row.get("content"), str):
                for m in CREATED_SUBAGENT_RE.finditer(row["content"]):
                    preexisting_cids.add(m.group(1))
    except OSError:
        pass

def sync_brain_subagents():
    if is_gemini_cli:
        return
    sid = state.get("sessionId")
    if not isinstance(sid, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}", sid):
        return
    brain_root = (_agy_home() / ".gemini/antigravity-cli/brain").resolve()
    logs = brain_root / sid / ".system_generated/logs"
    parent_file = next((p for p in (logs / "transcript_full.jsonl", logs / "transcript.jsonl") if p.is_file()), None)
    if parent_file is None or brain_root not in parent_file.resolve().parents:
        return
    try:
        size = parent_file.stat().st_size
        start = max(0, size - 262_144)
        with parent_file.open("rb") as h:
            h.seek(start)
            data = h.read(262_144)
        if start > 0 and b"\n" in data:
            data = data.split(b"\n", 1)[1]
        pending_meta, ordered_cids, completed_cids, killed_cids = [], [], set(), set()
        for line in data.splitlines():
            try: row = json.loads(line)
            except (ValueError, UnicodeError): continue
            if not isinstance(row, dict): continue
            kind = row.get("type")
            if kind == "PLANNER_RESPONSE":
                if not saw_acp_thought and isinstance(row.get("thinking"), str) and row["thinking"].strip():
                    s_idx = row.get("step_index")
                    row_ts = _parse_iso_ts(row.get("created_at"))
                    if s_idx is not None and s_idx not in seen_brain_thoughts and (row_ts == 0.0 or row_ts >= turn_started_at - 2.0):
                        seen_brain_thoughts.add(s_idx)
                        emit("thinking", text=row["thinking"].strip()[:30000])
                for call in row.get("tool_calls") or []:
                    if not isinstance(call, dict): continue
                    cname = call.get("name") or call.get("tool_name")
                    args = call.get("args") or call.get("arguments") or {}
                    if not isinstance(args, dict): continue
                    if cname == "invoke_subagent":
                        pending_meta.append({
                            "role": _clean_arg(args.get("Role"))[:120] or "子代理",
                            "typeName": _clean_arg(args.get("TypeName"))[:60] or "subagent",
                            "promptPreview": _clean_arg(args.get("Prompt"))[:480],
                        })
                    elif cname == "swarm" and _clean_arg(args.get("action")) == "add":
                        pending_meta.append({
                            "role": (_clean_arg(args.get("name")) or "worker")[:120],
                            "typeName": "swarm",
                            "promptPreview": _clean_arg(args.get("brief"))[:480],
                        })
                    elif cname == "manage_subagents":
                        act = _clean_arg(args.get("Action"))
                        if act == "kill_all": killed_cids.update(ordered_cids)
                        elif act == "kill":
                            ids = args.get("ConversationIds") or []
                            if isinstance(ids, str):
                                try: ids = json.loads(ids)
                                except ValueError: ids = []
                            for x in ids if isinstance(ids, list) else []: killed_cids.add(str(x))
            elif kind == "GENERIC" and isinstance(row.get("content"), str):
                row_ts = _parse_iso_ts(row.get("created_at"))
                for m in CREATED_SUBAGENT_RE.finditer(row["content"]):
                    cid = m.group(1)
                    meta = pending_meta.pop(0) if pending_meta else {"role": f"子代理 {cid[:8]}", "typeName": "subagent", "promptPreview": ""}
                    existing = next((e for k, e in subagents.items() if e.get("childId") == cid or k == cid), None)
                    is_preexisting = cid in preexisting_cids or (row_ts > 0.0 and row_ts < turn_started_at - 2.0)
                    if is_preexisting and existing is None:
                        continue
                    if cid not in ordered_cids: ordered_cids.append(cid)
                    if existing is None:
                        unbound = next((e for e in subagents.values() if not e.get("childId") and e.get("role") == meta["role"]), None)
                        if unbound is not None:
                            unbound["childId"] = cid
                            unbound["agentId"] = cid
                            unbound["hasWorkflow"] = True
                            if meta.get("promptPreview") and not unbound.get("promptPreview"):
                                unbound["promptPreview"] = meta["promptPreview"]
                            existing = unbound
                    if existing is None:
                        subagents[cid] = {
                            "id": cid,
                            "agentId": cid,
                            "childId": cid,
                            "role": meta["role"],
                            "typeName": meta["typeName"],
                            "background": True,
                            "status": "working",
                            "lastAction": "运行中",
                            "hasWorkflow": True,
                            "updatedAt": int(time.time() * 1000),
                            **({"promptPreview": meta["promptPreview"]} if meta.get("promptPreview") else {}),
                        }
            elif kind == "SYSTEM_MESSAGE" and isinstance(row.get("content"), str):
                m = SENDER_RE.search(row["content"])
                if m: completed_cids.add(m.group(1))
        now_ts = time.time()
        for cid in ordered_cids[-24:]:
            entry = next((e for k, e in subagents.items() if e.get("childId") == cid or k == cid), None)
            if not entry: continue
            entry["hasWorkflow"] = True
            entry["agentId"] = cid
            c_logs = brain_root / cid / ".system_generated/logs"
            c_file = next((p for p in (c_logs / "transcript_full.jsonl", c_logs / "transcript.jsonl") if p.is_file()), None)
            if c_file is not None and brain_root in c_file.resolve().parents:
                entry["_diskBacked"] = True
                st = c_file.stat()
                entry["updatedAt"] = int(st.st_mtime * 1000)
                with c_file.open("rb") as ch:
                    ch.seek(max(0, st.st_size - 32_768))
                    cdata = ch.read(32_768)
                if st.st_size > 32_768 and b"\n" in cdata:
                    cdata = cdata.split(b"\n", 1)[1]
                last_action, last_row, model = "", {}, ""
                for cline in cdata.splitlines():
                    try: crow = json.loads(cline)
                    except (ValueError, UnicodeError): continue
                    if isinstance(crow, dict):
                        last_row = crow
                        if not model and isinstance(crow.get("model"), str) and crow["model"].strip():
                            model = crow["model"].strip()[:80]
                        for ccall in crow.get("tool_calls") or []:
                            if isinstance(ccall, dict) and (ccall.get("name") or ccall.get("tool_name")):
                                tname = str(ccall.get("name") or ccall.get("tool_name"))[:80]
                                tsum = _summarize_tool_args(tname, ccall.get("args") or ccall.get("arguments") or {})
                                last_action = f"{tname} · {tsum}"[:96] if tsum else tname
                if model:
                    entry["model"] = model
                if cid in killed_cids: entry["status"] = "stopped"
                elif last_row.get("type") == "ERROR_MESSAGE" or last_row.get("status") == "ERROR": entry["status"] = "failed"
                elif last_row.get("type") == "PLANNER_RESPONSE" and last_row.get("status") == "DONE" and not (last_row.get("tool_calls") or []): entry["status"] = "completed"
                elif cid in completed_cids: entry["status"] = "completed"
                elif now_ts - st.st_mtime < 600: entry["status"] = "working"
                else: entry["status"] = "completed"
                if last_action: entry["lastAction"] = last_action
                elif entry["status"] == "completed": entry["lastAction"] = "已完成"
            elif cid in killed_cids: entry["status"] = "stopped"
            elif cid in completed_cids:
                entry["status"] = "completed"; entry["lastAction"] = "已完成"
    except Exception:
        pass

def save():
    global last_snapshot, last_save_at, last_saved_status, last_saved_pending
    state["permissions"] = [{k: v for k, v in p.items() if k != "rpcId"} for p in pending.values()]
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
    state["subagents"] = [
        {k: v for k, v in s.items() if not k.startswith("_")}
        for s in list(subagents.values())[-24:]
    ]
    encoded = json.dumps(state)
    if len(encoded) > 820000:
        trimmed_any = False
        while len(state["events"]) > 1 and len(json.dumps(state["events"])) > 800000:
            drop_idx = next((i for i, ev in enumerate(state["events"]) if not (isinstance(ev, dict) and ev.get("kind") == "user")), 0)
            state["events"].pop(drop_idx); state["truncated"] = True
            trimmed_any = True
        if trimmed_any:
            encoded = json.dumps(state)
    last_save_at = time.monotonic()
    last_saved_status = state["status"]
    last_saved_pending = len(pending)
    if encoded != last_snapshot:
        (root / "interactive.tmp").write_text(encoded, encoding="utf-8")
        (root / "interactive.tmp").replace(root / "interactive.json")
        last_snapshot = encoded

def emit(kind, **values):
    state["events"].append({"kind": kind, "at": int(time.time() * 1000), **values})

def upsert_notice(subtype, text, **extra):
    now_ms = int(time.time() * 1000)
    for ev in reversed(state["events"]):
        if ev.get("kind") == "user":
            break
        if ev.get("kind") == "system_notice" and ev.get("subtype") == subtype:
            ev.update({"at": now_ms, "text": text, **extra})
            return
    emit("system_notice", subtype=subtype, text=text, **extra)

def clear_transient_notices(subtypes):
    for i in range(len(state["events"]) - 1, -1, -1):
        ev = state["events"][i]
        if ev.get("kind") == "user":
            break
        if ev.get("kind") == "system_notice" and ev.get("subtype") in subtypes:
            state["events"].pop(i)

def _active_disk_subagents():
    return [e for e in subagents.values() if e.get("_diskBacked") and e.get("status") == "working"]

def sync_active_subagent_notice(active_entries):
    if not active_entries:
        clear_transient_notices({"bg_subagent"})
        return
    names = [str(e.get("role") or e.get("childId") or "子代理")[:60] for e in active_entries[-3:]]
    upsert_notice("bg_subagent", f"子代理运行中（{len(active_entries)} 个，会话保持等待完成后继续）：{' / '.join(names)}")

def send(value):
    child.stdin.write((json.dumps({"jsonrpc": "2.0", **value}) + "\n").encode()); child.stdin.flush()

def call(method, params, phase):
    global counter
    counter += 1; requests[counter] = phase
    send({"id": counter, "method": method, "params": params})
    return counter

def prompt(text, is_steer=False, steer_item=None, retries=0):
    global finished, active_prompt, turn_started_at, active_prompt_id, last_subagent_active_at
    finished = False
    last_subagent_active_at = 0.0
    clear_transient_notices({"bg_subagent"})
    turn_started_at = time.time()
    name = SLASH_CMD_RE.match(text.strip())
    if name and commands_received and not any(c.get("name") == name[1] for c in state["commands"]):
        raise ValueError("/" + name[1] + " 不在当前 AGY ACP 命令目录中；请在原终端执行")
    active_prompt = text
    rid = call("session/prompt", {"sessionId": state["sessionId"], "prompt": [{"type": "text", "text": text}]}, "prompt")
    active_prompt_id = rid
    prompt_meta[rid] = {"is_steer": is_steer, "item": steer_item, "retries": retries}
    return rid

def flush_deferred_prompt():
    global ready, deferred_prompt, deferred_prompt_deadline
    if deferred_prompt is None or stopping:
        return False
    pending_text = deferred_prompt
    deferred_prompt = None
    deferred_prompt_deadline = 0.0
    ready = True
    prompt(pending_text)
    return True

def dispatch_queued_item(item, delivery="queued", retries=0):
    if not item.get("_emitted"):
        emit("user", text=item["display"], controlId=item["id"], delivery=delivery, queued=(delivery == "queued"), steered=(delivery == "steer"))
        item["_emitted"] = True
    prompt(item["prompt"], is_steer=(delivery == "steer"), steer_item=(item if delivery == "steer" else None), retries=retries)

def cancel_pending_interactions():
    if not pending:
        return False
    for req in list(pending.values()):
        send({"id": req["rpcId"], "result": {"action": "cancel"} if req["kind"] == "acp-form" else {"outcome": {"outcome": "cancelled"}}})
    pending.clear()
    return True

def dispatch_native_steer(item, retries=0):
    global steering_item, cancelling_for_steer, steer_cancel_at, steer_retry_at
    steering_item = None
    cancelling_for_steer = False
    steer_cancel_at = 0.0
    steer_retry_at = 0.0
    dispatch_queued_item(item, delivery="steer", retries=retries)
    state["status"] = "running"

def begin_steer(item):
    global steering_item, cancelling_for_steer, steer_cancel_at, steer_retry_at
    if steering_item is not None:
        queue.insert(0, steering_item)
    steering_item = item
    if ready and finished and not pending:
        target = steering_item
        dispatch_native_steer(target, retries=int(target.get("_retries", 0)))
        return
    if ready:
        had_pending = cancel_pending_interactions()
        if native_steer_supported:
            # AGY ACP natively steers an active turn via a concurrent session/prompt
            # WITHOUT calling session/cancel (which triggers ForceStopTree and kills
            # all running subagents and background tasks).
            if had_pending:
                steer_retry_at = time.monotonic() + 0.05
                state["status"] = "running"
            else:
                dispatch_native_steer(steering_item, retries=int(steering_item.get("_retries", 0)))
        else:
            if not cancelling_for_steer:
                cancelling_for_steer = True
                steer_cancel_at = time.monotonic()
                send({"method": "session/cancel", "params": {"sessionId": state["sessionId"]}})
            state["status"] = "running"

def next_setting():
    global ready, deferred_prompt, deferred_prompt_deadline
    if settings:
        method, values = settings.pop(0)
        call(method, {"sessionId": state["sessionId"], **values}, "setting")
    elif SLASH_CMD_RE.match(config["prompt"].strip()) and not commands_received:
        # AGY ACP emits available_commands_update asynchronously shortly after
        # session/load or session/new + session/set_mode complete; wait briefly so
        # native slash commands (e.g. /compact) validate against the real catalog.
        deferred_prompt = config["prompt"]
        deferred_prompt_deadline = time.monotonic() + max(0.05, COMMANDS_WAIT_TIMEOUT_SEC)
    else:
        ready = True; prompt(config["prompt"])

def frame(value):
    global finished, settings, saw_acp_thought, commands_received
    global active_prompt_id, native_steer_supported, steering_item, cancelling_for_steer, steer_cancel_at, steer_retry_at
    global last_subagent_scan, last_subagent_active_at
    if "method" in value:
        method, params = value["method"], value.get("params", {})
        if "id" in value:
            rid = str(value["id"])
            if stopping:
                send({"id": value["id"], "error": {"code": -32603, "message": "Turn cancelled"}}); return
            if params.get("sessionId") != state["sessionId"]:
                send({"id": value["id"], "error": {"code": -32602, "message": "Unknown session"}}); return
            if len(json.dumps(params)) > 500000:
                send({"id": value["id"], "error": {"code": -32602, "message": "Approval exceeds display limit"}}); return
            if method == "session/request_permission":
                tool = params.get("toolCall", {})
                pending[rid] = {"id": rid, "rpcId": value["id"], "kind": "acp-permission", "tool": tool.get("title", "工具"),
                                "input": tool, "options": params.get("options", [])}
            elif method == "elicitation/create" and params.get("mode") == "form":
                try: form_fields = fields(params["requestedSchema"])
                except (ValueError, KeyError) as error:
                    send({"id": value["id"], "result": {"action": "decline"}})
                    emit("permission", text="未支持的提问表单，已退回 Agent: " + str(error)); return
                pending[rid] = {"id": rid, "rpcId": value["id"], "kind": "acp-form", "tool": "提问", "input": params["requestedSchema"],
                                "fields": form_fields, "description": params.get("message", "")}
            else:
                send({"id": value["id"], "error": {"code": -32601, "message": "Client method not supported"}}); return
            state["status"] = "waiting_permission"
        elif method == "session/update" and (
            params.get("sessionId") == state["sessionId"]
            or (not state["sessionId"] and params.get("update", {}).get("sessionUpdate") == "available_commands_update")
        ):
            update = params.get("update", {}); kind = update.get("sessionUpdate")
            if kind == "agent_message_chunk" and ready:
                text = update.get("content", {}).get("text", "")
                events = state["events"]
                if events and events[-1]["kind"] == "assistant": events[-1]["text"] = (events[-1]["text"] + text)[-60000:]
                else: emit("assistant", text=text)
                state["text"] = (state["text"] + text)[-120000:]
            elif kind == "agent_thought_chunk" and ready:
                thought = update.get("content", {}).get("text", "")
                if thought:
                    saw_acp_thought = True
                    events = state["events"]
                    if events and events[-1]["kind"] == "thinking":
                        events[-1]["text"] = (events[-1]["text"] + thought)[-30000:]
                        events[-1]["at"] = int(time.time() * 1000)
                    else:
                        emit("thinking", text=thought[:30000])
            elif kind == "plan" and ready:
                entries = update.get("entries")
                if isinstance(entries, list) and entries:
                    lines = []
                    for step in entries[:30]:
                        if not isinstance(step, dict): continue
                        st = str(step.get("status") or "pending")
                        mark = "✓" if st == "completed" else ("●" if st == "in_progress" else "○")
                        txt = str(step.get("content") or step.get("title") or "").strip()
                        if txt:
                            lines.append(f"{mark} {txt[:200]}")
                    if lines:
                        plan_text = "\n".join(lines)
                        events = state["events"]
                        if events and events[-1]["kind"] == "plan":
                            events[-1]["text"] = plan_text
                            events[-1]["at"] = int(time.time() * 1000)
                        else:
                            emit("plan", text=plan_text)
            elif kind in ("tool_call", "tool_call_update") and ready:
                tid = update.get("toolCallId")
                title = str(update.get("title") or "")
                raw_in = update.get("rawInput") if isinstance(update.get("rawInput"), dict) else {}
                item = next((e for e in reversed(state["events"]) if e.get("id") == tid and e["kind"] == "tool"), None)
                if not item:
                    emit("tool", id=tid, name=title or "工具", input={}); item = state["events"][-1]
                elif title and (not item.get("name") or item.get("name") == "工具"):
                    item["name"] = title
                item["input"].update({k: update[k] for k in ("kind", "rawInput", "content", "status", "locations") if k in update})
                title_norm = title.strip()
                title_base = title_norm[4:].strip() if title_norm.startswith("Run ") else title_norm
                is_spawn_call = bool(
                    tid and (
                        tid in pending_spawns
                        or title_base == "invoke_subagent"
                        or ("Role" in raw_in and "TypeName" in raw_in)
                        or (raw_in.get("action") == "add" and ("brief" in raw_in or "tasks" in raw_in))
                    )
                )
                if is_spawn_call:
                    prompt_preview = _clean_arg(raw_in.get("Prompt") or raw_in.get("brief") or "")[:480]
                    meta = pending_spawns.get(tid) or {
                        "role": str(raw_in.get("Role") or raw_in.get("name") or title_base or "子代理")[:120],
                        "typeName": str(raw_in.get("TypeName") or ("swarm" if "brief" in raw_in else "subagent"))[:60],
                        **({"promptPreview": prompt_preview} if prompt_preview else {}),
                    }
                    if raw_in.get("Role"): meta["role"] = str(raw_in["Role"])[:120]
                    if raw_in.get("TypeName"): meta["typeName"] = str(raw_in["TypeName"])[:60]
                    if prompt_preview and not meta.get("promptPreview"): meta["promptPreview"] = prompt_preview
                    pending_spawns[tid] = meta

                    cid = item.get("childId") or ""
                    if not cid and "content" in update:
                        found_cid = _extract_conversation_id(update["content"])
                        if found_cid:
                            cid = found_cid
                            item["childId"] = cid

                    if cid:
                        pending_spawns.pop(tid, None)
                        entry = subagents.get(cid) or {
                            "id": cid,
                            "childId": cid,
                            "agentId": cid,
                            "role": meta["role"],
                            "typeName": meta["typeName"],
                            "background": True,
                            "status": "working",
                            "lastAction": "运行中",
                            "hasWorkflow": True,
                            "updatedAt": int(time.time() * 1000),
                            **({"promptPreview": meta["promptPreview"]} if meta.get("promptPreview") else {}),
                        }
                        if meta.get("role"): entry["role"] = meta["role"]
                        if meta.get("typeName"): entry["typeName"] = meta["typeName"]
                        if meta.get("promptPreview") and not entry.get("promptPreview"):
                            entry["promptPreview"] = meta["promptPreview"]
                        if update.get("status") in ("failed", "error"):
                            entry["status"] = "failed"
                            entry["lastAction"] = "执行失败"
                        else:
                            entry["updatedAt"] = int(time.time() * 1000)
                        subagents[cid] = entry
                    elif update.get("status") in ("failed", "error", "cancelled"):
                        pending_spawns.pop(tid, None)
                if len(json.dumps(item["input"])) > 60000:
                    item["input"] = {"preview": json.dumps(item["input"], ensure_ascii=False)[:60000], "truncated": True}
            elif kind == "available_commands_update":
                state["commands"] = update.get("availableCommands", [])
                commands_received = True
                flush_deferred_prompt()
            if finished and last_subagent_active_at > 0.0 and kind in ("agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"):
                last_subagent_active_at = time.monotonic()
        return
    rpc_id = value.get("id")
    phase = requests.pop(rpc_id, None)
    if not phase: return
    meta = prompt_meta.pop(rpc_id, None) if phase == "prompt" else None
    if "error" in value:
        err_msg = str(value["error"].get("message", "ACP request failed"))
        if is_gemini_cli and phase == "setting":
            # Optional ACP setting RPCs (e.g. session/set_model or plan mode when disabled)
            # are already passed via Gemini CLI startup flags (-m / --approval-mode).
            next_setting()
            return
        if phase == "prompt":
            if isinstance(meta, dict) and meta.get("is_steer") and meta.get("item") is not None and not stopping:
                item = meta["item"]
                retries = int(meta.get("retries", 0))
                if ("permission" in err_msg.lower() or "question" in err_msg.lower()) and retries < 3:
                    item["_retries"] = retries + 1
                    steering_item = item
                    steer_retry_at = time.monotonic() + 0.3
                    if active_prompt_id == rpc_id:
                        active_prompt_id = max(prompt_meta.keys(), default=None)
                    return
                if native_steer_supported:
                    # Legacy ACP servers that reject concurrent session/prompt fall back to session/cancel.
                    native_steer_supported = False
                    steering_item = item
                    steer_retry_at = 0.0
                    if active_prompt_id == rpc_id:
                        active_prompt_id = max(prompt_meta.keys(), default=None)
                    cancelling_for_steer = True
                    steer_cancel_at = time.monotonic()
                    send({"method": "session/cancel", "params": {"sessionId": state["sessionId"]}})
                    return
            if active_prompt_id is not None and rpc_id != active_prompt_id:
                return
        raise RuntimeError(err_msg)
    result = value.get("result", {})
    if phase == "initialize":
        if result.get("protocolVersion") != 1: raise RuntimeError("Unsupported ACP version")
        params = {"cwd": config["cwd"], "mcpServers": []}
        if config.get("resumeSessionId"):
            params["sessionId"] = config["resumeSessionId"]
            call("session/load", params, "session")
        else: call("session/new", params, "session")
    elif phase == "session":
        if config.get("resumeSessionId") and result.get("sessionId") and result["sessionId"] != config["resumeSessionId"]:
            raise RuntimeError(f"{cli_label} 返回了不同的会话 ID，已取消发送")
        state["sessionId"] = result.get("sessionId") or config.get("resumeSessionId")
        if not state["sessionId"]: raise RuntimeError("ACP missing session ID")
        snapshot_preexisting_subagents()
        settings = []
        if config.get("model") and not (is_gemini_cli and config["model"] == "auto"):
            settings.append(("session/set_model", {"modelId": config["model"]}))
        if config.get("effort") and not is_gemini_cli:
            settings.append(("session/set_config_option", {"configId": "thought_level", "value": config["effort"]}))
        if is_gemini_cli:
            mode = {"workspace": "auto_edit", "auto": "auto_edit", "full": "yolo", "plan": "plan"}.get(config.get("permissionMode"), "default")
        else:
            mode = {"workspace": "accept-edits", "full": "default"}.get(config["permissionMode"], config["permissionMode"])
        settings.append(("session/set_mode", {"modeId": mode}))
        next_setting()
    elif phase == "setting": next_setting()
    elif phase == "prompt":
        if active_prompt_id is not None and rpc_id != active_prompt_id:
            # Earlier prompt superseded by a native concurrent steer session/prompt; keep waiting for active_prompt_id.
            return
        if cancelling_for_steer:
            state["error"] = None
        else:
            if result.get("stopReason") in ("refusal", "max_tokens", "max_turn_requests"):
                state["error"] = f"{cli_label} 未完成本轮: " + result["stopReason"]
            if active_prompt.strip().startswith("/") and result.get("stopReason") == "end_turn":
                emit("permission", text="原生命令已完成：" + active_prompt.strip().split()[0])
        finished = True
        active_prompt_id = None
        last_subagent_scan = time.monotonic()
        sync_brain_subagents()

args = [config["executable"], "acp"]
resume_dir = None
if is_gemini_cli:
    args = [*base_argv, "--acp"]
    if config.get("model") and config["model"] != "auto":
        args += ["-m", config["model"]]
    gemini_approval = {
        "full": "yolo",
        "workspace": "auto_edit",
        "auto": "auto_edit",
        "plan": "plan",
    }.get(config.get("permissionMode"))
    if gemini_approval:
        args += ["--approval-mode", gemini_approval]
else:
    if config.get("executableArgv"):
        args = [*base_argv, "acp"]
    if config["permissionMode"] in ("workspace", "auto"): args.append("--sandbox")
    if config["permissionMode"] == "full": args.append("--dangerously-skip-permissions")
chunks_q = None
try:
    resume_dir = _resume_data_dir()
    agy_env = _agy_env()
    _verify_login(resume_dir, agy_env)
    if resume_dir:
        args.append("--app-data-dir=" + Path(resume_dir.name).name)
    with (root / "agy-stderr").open("wb") as errors:
        popen_kw = {
            "cwd": config["cwd"],
            "env": agy_env,
            "stdin": subprocess.PIPE,
            "stdout": subprocess.PIPE,
            "stderr": errors,
        }
        if os.name == "nt":
            popen_kw["creationflags"] = 0x08000200
        else:
            popen_kw["start_new_session"] = True
        child = subprocess.Popen(args, **popen_kw)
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
        call("initialize", {"protocolVersion": 1, "clientInfo": {"name": "scope", "version": "0.3.0"},
                            "clientCapabilities": {"elicitation": {"form": {}}}}, "initialize")
        buffer, started = b"", time.monotonic()
        snapshot_dirty = True
        while child.poll() is None:
            # A quiet selector tick still checks controls and timers, but does
            # not need to serialize an unchanged interactive snapshot or rewrite
            # disk on every streaming token chunk.
            if last_snapshot is None:
                snapshot_dirty = True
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
                for key, _ in selector.select(.15):
                    chunk = os.read(key.fd, 65536)
                    if chunk:
                        raw_chunks.append(chunk)
            for chunk in raw_chunks:
                buffer += chunk
                if len(buffer) > 8000000: raise RuntimeError("ACP event exceeds limit")
                while b"\n" in buffer:
                    line, buffer = buffer.split(b"\n", 1)
                    try: value = json.loads(line)
                    except ValueError: continue
                    frame(value)
                    snapshot_dirty = True
            if deferred_prompt is not None and not stopping and time.monotonic() >= deferred_prompt_deadline:
                flush_deferred_prompt()
                snapshot_dirty = True
            _lock_ex(mutex)
            try:
                incoming = [(p, json.loads(p.read_text(encoding="utf-8"))) for p in controls.glob("*.json") if p.name not in seen]
                for file, control in sorted(incoming, key=lambda item: item[1].get("_sequence", 0)):
                    seen.add(file.name)
                    try:
                        if stopping: raise ValueError("本轮正在停止")
                        action = control["action"]
                        if action == "message":
                            now_ms = int(time.time() * 1000)
                            item = {
                                "id": control["id"],
                                "prompt": control["prompt"],
                                "display": control.get("displayPrompt") or control["prompt"],
                                "createdAt": now_ms,
                            }
                            if control.get("mode") == "steer":
                                begin_steer(item)
                            else:
                                queue.append(item)
                        elif action == "steer":
                            qid = control.get("queueId")
                            if qid:
                                idx = next((i for i, q in enumerate(queue) if q["id"] == qid), None)
                                if idx is None:
                                    raise ValueError("该排队消息已发送或已取消")
                                item = queue.pop(idx)
                            else:
                                raw_prompt = control.get("prompt")
                                if not raw_prompt:
                                    raise ValueError("缺少引导消息内容")
                                item = {
                                    "id": control["id"],
                                    "prompt": raw_prompt,
                                    "display": control.get("displayPrompt") or raw_prompt,
                                    "createdAt": int(time.time() * 1000),
                                }
                            begin_steer(item)
                        elif action == "cancel_queued":
                            qid = control.get("queueId")
                            idx = next((i for i, q in enumerate(queue) if q["id"] == qid), None)
                            if idx is None:
                                raise ValueError("该排队消息已发送或已取消")
                            queue.pop(idx)
                        elif action == "permission":
                            request = pending.get(control["requestId"])
                            if not request: raise ValueError("请求已失效")
                            if request["kind"] == "acp-form":
                                decision = control.get("decision")
                                result = {"action": "accept" if decision == "allow" else "cancel" if decision == "cancel" else "decline"}
                                if decision == "allow": result["content"] = validate(request["input"], control.get("content"))
                            else:
                                option = next((o for o in request["options"] if o["optionId"] == control.get("optionId")), None)
                                if control.get("optionId") and not option: raise ValueError("审批选项已失效")
                                if not option and control.get("decision") == "allow": raise ValueError("请选择审批范围")
                                result = {"outcome": {"outcome": "selected", "optionId": option["optionId"]} if option else {"outcome": "cancelled"}}
                            send({"id": request["rpcId"], "result": result}); del pending[control["requestId"]]
                            emit("permission", text="回答已提交" if request["kind"] == "acp-form" else "审批已提交")
                            state["status"] = "waiting_permission" if pending else "running"
                        elif action == "stop":
                            stopping = time.monotonic(); queue.clear(); steering_item = None; cancelling_for_steer = False
                            steer_retry_at = 0.0; last_subagent_active_at = 0.0
                            deferred_prompt = None; deferred_prompt_deadline = 0.0
                            clear_transient_notices({"bg_subagent"})
                            cancel_pending_interactions()
                            if state["sessionId"]:
                                send({"method": "session/cancel", "params": {"sessionId": state["sessionId"]}})
                            if not ready:
                                finished = True
                            state["status"] = "stopping"
                        else: raise ValueError("未知操作")
                        state["controlResults"].append({"id": control["id"], "status": "accepted"})
                    except (ValueError, KeyError) as error:
                        state["controlResults"].append({"id": control.get("id"), "status": "rejected", "error": str(error)})
                if ready and steering_item is not None and not cancelling_for_steer and not finished and not stopping:
                    snapshot_dirty = True
                    if native_steer_supported:
                        if steer_retry_at == 0.0 or time.monotonic() >= steer_retry_at:
                            if cancel_pending_interactions():
                                steer_retry_at = time.monotonic() + 0.05
                                state["status"] = "running"
                            else:
                                dispatch_native_steer(steering_item, retries=int(steering_item.get("_retries", 0)))
                    else:
                        cancel_pending_interactions()
                        cancelling_for_steer = True
                        steer_cancel_at = time.monotonic()
                        send({"method": "session/cancel", "params": {"sessionId": state["sessionId"]}})
                        state["status"] = "running"
                if finished and not pending:
                    if stopping:
                        break
                    if steering_item is not None:
                        dispatch_native_steer(steering_item, retries=int(steering_item.get("_retries", 0)))
                        snapshot_dirty = True
                    elif queue:
                        dispatch_queued_item(queue.pop(0), delivery="queued")
                        snapshot_dirty = True
                    else:
                        now_mono = time.monotonic()
                        if now_mono - last_subagent_scan >= SUBAGENT_POLL_SEC:
                            last_subagent_scan = now_mono
                            sync_brain_subagents()
                            snapshot_dirty = True
                        active_subs = _active_disk_subagents()
                        if active_subs:
                            last_subagent_active_at = now_mono
                            if snapshot_dirty or incoming:
                                sync_active_subagent_notice(active_subs)
                        elif last_subagent_active_at > 0.0 and now_mono - last_subagent_active_at < SUBAGENT_GRACE_SEC:
                            pass
                        else:
                            clear_transient_notices({"bg_subagent"})
                            break
                elif cancelling_for_steer and steering_item is not None and time.monotonic() - steer_cancel_at > 6.0:
                    dispatch_native_steer(steering_item, retries=int(steering_item.get("_retries", 0)))
                    snapshot_dirty = True
                if time.monotonic() - last_subagent_scan >= 2.0:
                    last_subagent_scan = time.monotonic()
                    sync_brain_subagents()
                    snapshot_dirty = True
                if snapshot_dirty or incoming:
                    urgent_save = (
                        bool(incoming)
                        or last_save_at == 0.0
                        or state["status"] != last_saved_status
                        or len(pending) != last_saved_pending
                        or finished
                        or bool(stopping)
                    )
                    if urgent_save or (time.monotonic() - last_save_at >= SNAPSHOT_MIN_INTERVAL_SEC):
                        save()
                        snapshot_dirty = False
            finally: _unlock(mutex)
            if not ready and time.monotonic() - started > 60: raise RuntimeError(f"{cli_label} ACP 初始化超时")
            if stopping and time.monotonic() - stopping > 3: break
        sync_brain_subagents()
        state["status"] = "stopped" if stopping else "completed" if finished and not state.get("error") else "failed"
        if state["status"] == "failed" and not state.get("error"):
            state["error"] = (root / "agy-stderr").read_text(encoding="utf-8", errors="replace")[-2000:] or f"{cli_label} exited without a result"
except Exception as error:
    state.update(status="failed", error=str(error))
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
    if resume_dir:
        try:
            resume_dir.cleanup()
        except OSError as error:
            print("AGY temporary directory cleanup failed:", error, file=sys.stderr)
    if config.get("resumeSessionId") and not ready and state["status"] == "failed":
        state["agyResumeFailed"] = True
    pending.clear(); queue.clear(); steering_item = None; save()
