"""Read metadata for native CLI histories. No agent process is started."""
import base64
import glob
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time
from urllib.parse import unquote, urlparse

try:
    import fcntl
except ImportError:
    fcntl = None

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

config = json.loads(base64.urlsafe_b64decode(sys.argv[1] + "=="))
roots = {
    "codex": os.path.join(os.environ.get("CODEX_HOME", os.path.expanduser("~/.codex")), "sessions"),
    "claude": os.path.join(os.environ.get("CLAUDE_CONFIG_DIR", os.path.expanduser("~/.claude")), "projects"),
    "antigravity": os.path.expanduser("~/.gemini/antigravity-cli"),
    "gemini_cli": os.path.join(os.environ.get("GEMINI_CLI_HOME", os.path.expanduser("~/.gemini")), "tmp"),
}


def _normalize_cwd(raw):
    cwd = str(raw or "").strip()
    if not cwd:
        return ""
    if os.name == "nt":
        if cwd.startswith("\\\\?\\"):
            cwd = cwd[4:]
        cwd = cwd.replace("\\", "/")
        if len(cwd) >= 3 and cwd[0] == "/" and cwd[2] == ":":
            cwd = cwd[1].upper() + cwd[2:]
        elif len(cwd) >= 2 and cwd[1] == ":":
            cwd = cwd[0].upper() + cwd[1:]
        if len(cwd) > 3 and cwd.endswith("/"):
            cwd = cwd.rstrip("/")
    return cwd


def _pid_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name != "nt":
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False
    try:
        import ctypes
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x1000, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == 259
        finally:
            kernel32.CloseHandle(handle)
    except Exception:
        return False

def text(content):
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return "\n".join(part.get("text", "") for part in content if isinstance(part, dict) and part.get("type") in ("text", "input_text", "output_text"))

def records(filename, full=False, max_bytes=2_000_000):
    with open(filename, "rb") as handle:
        size = os.fstat(handle.fileno()).st_size
        if full:
            # Stream line-by-line over a bounded tail; skip oversized debug/request blobs before json.loads.
            if size > max_bytes:
                handle.seek(size - max_bytes)
                handle.readline()
            for line in handle:
                if not line.strip():
                    continue
                head = line[:160]
                if b'"type":"api-request' in head or b'"type": "api-request' in head or b'"type":"data-flow-records' in head or b'"type": "data-flow-records' in head:
                    continue
                try:
                    value = json.loads(line)
                    if isinstance(value, dict):
                        yield value
                except (ValueError, UnicodeError):
                    pass
            return
        data = handle.read(24_000)
        if size > 24_000:
            data = data.rsplit(b"\n", 1)[0] + b"\n"
            handle.seek(max(24_000, size - 24_000))
            handle.readline()
            data += handle.read(24_000)
    for line in data.splitlines():
        try:
            value = json.loads(line)
            if isinstance(value, dict):
                yield value
        except (ValueError, UnicodeError):
            pass

CLAUDE_MODEL_RE = re.compile(rb'"model"\s*:\s*"([^"\\]{2,120})"')


def extract_claude_model_fallback(filename, window_bytes=524_288):
    try:
        with open(filename, "rb") as handle:
            size = os.fstat(handle.fileno()).st_size
            chunks = []
            if size <= window_bytes:
                chunks.append(handle.read())
            else:
                handle.seek(max(0, size - window_bytes))
                chunks.append(handle.read(window_bytes))
                handle.seek(0)
                chunks.append(handle.read(window_bytes))
    except OSError:
        return ""
    for chunk in chunks:
        matches = CLAUDE_MODEL_RE.findall(chunk)
        for raw in reversed(matches):
            candidate = raw.decode("utf-8", errors="ignore").strip()
            if candidate and candidate != "<synthetic>":
                return candidate
    return ""


def metadata(provider, filename):
    item = {"provider": provider, "sessionId": Path(filename).stem, "path": filename,
            "cwd": "", "title": "", "model": "", "updatedAt": int(os.path.getmtime(filename) * 1000)}
    for row in records(filename):
        if provider == "codex":
            payload = row.get("payload") if isinstance(row.get("payload"), dict) else {}
            if row.get("type") == "session_meta":
                item.update(sessionId=payload.get("id") or item["sessionId"], cwd=payload.get("cwd") or item["cwd"])
                parent_tid = payload.get("parent_thread_id")
                src_info = payload.get("source")
                if (isinstance(parent_tid, str) and parent_tid.strip()) or (
                    isinstance(src_info, dict) and bool(src_info.get("subagent"))
                ):
                    item["isCodexSubagent"] = True
            if row.get("type") == "turn_context":
                item["model"] = payload.get("model") or item["model"]
            if row.get("type") == "response_item" and payload.get("role") == "user":
                value = text(payload.get("content"))
                if value and not value.lstrip().startswith(("<", "# AGENTS", "# Instructions")):
                    item["title"] = item["title"] or value[:160]
        else:
            item["cwd"] = item["cwd"] or row.get("cwd") or ""
            item["sessionId"] = row.get("sessionId") or item["sessionId"]
            message = row.get("message") if isinstance(row.get("message"), dict) else {}
            row_model = message.get("model")
            if isinstance(row_model, str) and row_model and row_model != "<synthetic>":
                item["model"] = row_model
            if row.get("type") == "user" and not row.get("isMeta"):
                value = text(message.get("content"))
                if value and not value.lstrip().startswith("<"):
                    item["title"] = item["title"] or value[:160]
            if row.get("type") == "summary":
                item["title"] = (row.get("summary") or item["title"])[:160]
    if provider == "claude" and not item["model"]:
        item["model"] = extract_claude_model_fallback(filename)
    item["cwd"] = _normalize_cwd(item["cwd"])
    item["title"] = item["title"] or f"{provider} · {item['sessionId'][:8]}"
    return item

CREATED_SUBAGENT_RE = re.compile(r'Created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})"')
SENDER_RE = re.compile(r'sender=([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})')
CLAUDE_AGENT_ID_RE = re.compile(r'^agent-[a-zA-Z0-9_-]{1,64}$')
CLAUDE_LOOKUP_ID_RE = re.compile(r'^[a-zA-Z0-9_-]{4,96}$')

def read_claude_subagent_meta(jsonl_path):
    meta_path = jsonl_path.with_suffix(".meta.json")
    try:
        if not meta_path.is_file():
            return {}, 0
        st = meta_path.stat()
        with meta_path.open("rb") as h:
            raw = h.read(16_384)
        data = json.loads(raw.decode("utf-8", errors="replace"))
        return (data if isinstance(data, dict) else {}), st.st_mtime_ns
    except (OSError, ValueError):
        return {}, 0

def summarize_tool_input(name, raw_input):
    if isinstance(raw_input, dict):
        for key in ("description", "file_path", "path", "command", "cmd", "pattern", "query", "url", "glob", "notebook_path", "prompt"):
            val = raw_input.get(key)
            if isinstance(val, str) and val.strip():
                line = val.strip().splitlines()[0].strip()
                if key in ("file_path", "path", "notebook_path") and ("/" in line or "\\" in line):
                    short = line.replace("\\", "/").split("/")[-1] or line
                    return short[:90]
                return line[:90]
    if isinstance(raw_input, str) and raw_input.strip():
        return raw_input.strip().splitlines()[0][:90]
    return ""

def clip_text(value, limit):
    if len(value) <= limit:
        return value, False
    omitted = len(value) - limit
    return value[:limit] + f"\n\n… [已截断 {omitted} 个字符]", True

def extract_tool_result_text(content, limit=6000):
    if isinstance(content, str):
        return clip_text(content.replace("\x00", ""), limit)
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, str):
                parts.append(part)
            elif isinstance(part, dict):
                ptype = part.get("type")
                if ptype in ("text", "input_text", "output_text") and isinstance(part.get("text"), str):
                    parts.append(part["text"])
                elif ptype == "image":
                    parts.append("[image]")
                elif isinstance(part.get("content"), str):
                    parts.append(part["content"])
        return clip_text("\n".join(parts).replace("\x00", ""), limit)
    if isinstance(content, dict):
        return clip_text(json.dumps(content, ensure_ascii=False).replace("\x00", ""), limit)
    return "", False

AGENT_MSG_RE = re.compile(r'<agent-message\s+from="([^"]+)"[^>]*>([\s\S]*?)</agent-message>')
TASK_NOTIF_RE = re.compile(r'<task-notification>([\s\S]*?)</task-notification>')

def _xml_tag(body, tag):
    m = re.search(rf'<{tag}>([\s\S]*?)</{tag}>', body)
    return m.group(1).strip() if m else ""

def parse_claude_agent_message(raw_text):
    if not isinstance(raw_text, str) or "<agent-message" not in raw_text:
        return None
    m = AGENT_MSG_RE.search(raw_text)
    if not m:
        return None
    sender = m.group(1).strip()[:120]
    body = m.group(2).strip()
    is_handback = "[Subagent hand-back]" in body[:200]
    if is_handback:
        marker = "The report follows:"
        idx = body.find(marker)
        if idx >= 0:
            body = body[idx + len(marker):].lstrip("\r\n")
            body = "\n".join(line[2:] if line.startswith("  ") else line for line in body.splitlines()).strip()
    first_line = next((ln.strip().lstrip("#*- ").strip() for ln in body.splitlines() if ln.strip()), "")[:110]
    return {
        "from": sender,
        "kind": "handback" if is_handback else "message",
        "summary": first_line,
        "text": body[:16_000],
    }

def parse_claude_task_notification(raw_text):
    if not isinstance(raw_text, str) or "<task-notification>" not in raw_text:
        return None
    m = TASK_NOTIF_RE.search(raw_text)
    if not m:
        return None
    inner = m.group(1)
    task_id = _xml_tag(inner, "task-id")
    tool_use_id = _xml_tag(inner, "tool-use-id")
    status = _xml_tag(inner, "status") or "completed"
    summary = _xml_tag(inner, "summary")
    result = _xml_tag(inner, "result")
    return {
        "taskId": task_id,
        "toolUseId": tool_use_id,
        "status": status,
        "summary": summary[:160],
        "text": (result or summary)[:12_000],
    }

UUID_RE = re.compile(r"^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$")

def collect_tmux_ttys():
    if os.name == "nt":
        return set()
    try:
        proc = subprocess.run(
            ["tmux", "list-panes", "-a", "-F", "#{pane_tty}"],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=1.5,
        )
        if proc.returncode == 0 and proc.stdout:
            return {line.strip() for line in proc.stdout.splitlines() if line.strip()}
    except (OSError, subprocess.SubprocessError):
        pass
    return set()

def scope_lock_active(provider, sid):
    if fcntl is None or not sid:
        return False
    lock_file = Path.home() / ".local/state/scope" / f"{provider}-sessions" / f"{sid}.lock"
    if not lock_file.is_file():
        return False
    try:
        with lock_file.open("r") as handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            else:
                fcntl.flock(handle, fcntl.LOCK_UN)
                return False
    except OSError:
        return False

def _scope_active_run_status(raw_status, waiting_perms=0):
    status = str(raw_status or "").strip()
    if status in ("completed", "failed", "stopped"):
        return ""
    if waiting_perms > 0 and status in ("", "running", "launching"):
        return "waiting_permission"
    if status in ("launching", "running", "waiting_permission", "stopping", "finishing"):
        return status
    return "running"

def detect_scope_subagent_markers():
    """Read cross-model subagent lineage markers stored in ~/.local/state/scope/subagents/."""
    markers = {}
    sub_dir = Path.home() / ".local" / "state" / "scope" / "subagents"
    if not sub_dir.is_dir():
        return markers
    try:
        files = list(sub_dir.glob("*.json"))
    except OSError:
        return markers
    for fp in files:
        try:
            data = json.loads(fp.read_text(encoding="utf-8", errors="replace"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        prov = str(data.get("childProvider") or "").strip().lower()
        sid = str(data.get("childSessionId") or "").strip()
        if not prov or not sid:
            continue
        markers[(prov, sid)] = {
            "subagentId": str(data.get("subagentId") or ""),
            "parentKey": str(data.get("parentKey") or ""),
            "parentProvider": str(data.get("parentProvider") or ""),
            "parentSessionId": str(data.get("parentSessionId") or ""),
            "parentCwd": str(data.get("parentCwd") or ""),
            "role": str(data.get("role") or ""),
            "isolation": str(data.get("isolation") or "readonly"),
            "worktreePath": str(data.get("worktreePath") or ""),
            "branch": str(data.get("branch") or ""),
            "depth": int(data.get("depth") or 1),
        }
    return markers

CROSS_MODEL_SUBAGENT_HEADER = "[SCOPE 跨模型 Subagent 委派]"

def _is_subagent_worktree_cwd(cwd):
    norm = str(cwd or "").replace("\\", "/")
    return "/.local/state/scope/subagent-worktrees/" in norm or norm.endswith("/.local/state/scope/subagent-worktrees")

def _infer_cross_model_subagent_from_text(*texts, cwd=""):
    matched = ""
    for text in texts:
        s = str(text or "").lstrip()
        if s.startswith(CROSS_MODEL_SUBAGENT_HEADER):
            matched = s
            break
    is_wt = _is_subagent_worktree_cwd(cwd)
    if not matched and not is_wt:
        return None
    meta = {"isolation": "worktree" if is_wt else "readonly"}
    if matched:
        role_m = re.search(r"角色[：:]\s*([^\n\r]+?)(?:\s+父会话来源[：:]|\s*$)", matched)
        if role_m:
            meta["role"] = role_m.group(1).strip()[:100]
        parent_m = re.search(r"父会话来源[：:]\s*([a-zA-Z0-9_-]+)", matched)
        if parent_m:
            meta["parentProvider"] = parent_m.group(1).strip().lower()
        if is_wt or re.search(r"隔离模式[：:]\s*独立\s*Git\s*Worktree", matched, re.IGNORECASE):
            meta["isolation"] = "worktree"
        elif re.search(r"隔离模式[：:]\s*共享目录", matched):
            meta["isolation"] = "shared"
        elif re.search(r"隔离模式[：:]\s*只读", matched):
            meta["isolation"] = "readonly"
    if is_wt:
        meta["worktreePath"] = str(cwd or "")
    return meta

def detect_scope_active_runs(target_provider=None, target_sid=None):
    """Detect live SCOPE-managed Claude/Antigravity/Gemini runs on this host from shared disk state."""
    runs = {}
    scope_state_root = Path.home() / ".local/state/scope"
    runs_dir = scope_state_root / "runs"
    if runs_dir.is_dir():
        try:
            children = list(runs_dir.iterdir())
        except OSError:
            children = []
        for rd in children:
            status_file = rd / "status.json"
            try:
                with status_file.open("rb") as h:
                    raw = h.read(512)
                if b'"running"' not in raw:
                    continue
                st_stat = status_file.stat()
                st = json.loads(raw.decode("utf-8", errors="replace"))
            except (OSError, ValueError):
                continue
            if not isinstance(st, dict) or st.get("status") != "running":
                continue
            try:
                pid = int(st.get("pid") or 0)
            except (TypeError, ValueError):
                continue
            if pid <= 0 or not _pid_alive(pid):
                continue
            cfg = {}
            cfg_file = rd / "claude-config.json"
            if cfg_file.is_file():
                try:
                    loaded_cfg = json.loads(cfg_file.read_text(encoding="utf-8", errors="replace"))
                    if isinstance(loaded_cfg, dict):
                        cfg = loaded_cfg
                except (OSError, ValueError):
                    pass
            ist = {}
            ij_mtime = 0.0
            ij_file = rd / "interactive.json"
            if ij_file.is_file():
                try:
                    ij_mtime = ij_file.stat().st_mtime
                    loaded_ist = json.loads(ij_file.read_text(encoding="utf-8", errors="replace"))
                    if isinstance(loaded_ist, dict):
                        ist = loaded_ist
                except (OSError, ValueError):
                    pass
            provider = str(cfg.get("provider") or "").strip().lower()
            if provider not in ("claude", "antigravity"):
                exe_name = Path(str(cfg.get("executable") or "")).name.lower()
                if "agy" in exe_name or "antigravity" in exe_name or "gemini" in exe_name:
                    provider = "antigravity"
                elif "claude" in exe_name:
                    provider = "claude"
                else:
                    continue
            if target_provider and provider != target_provider:
                continue
            sid = str(ist.get("sessionId") or cfg.get("resumeSessionId") or "").strip()
            if not sid or (target_sid and sid != target_sid):
                continue
            perms = ist.get("permissions")
            waiting_perms = len(perms) if isinstance(perms, list) else 0
            run_status = _scope_active_run_status(ist.get("status"), waiting_perms)
            if not run_status:
                continue
            subs = ist.get("subagents")
            active_subs = (
                sum(1 for item in subs if isinstance(item, dict) and item.get("status") == "working")
                if isinstance(subs, list)
                else 0
            )
            started_at_raw = st.get("startedAt")
            started_at_ms = int(started_at_raw * 1000) if isinstance(started_at_raw, (int, float)) and started_at_raw > 0 else None
            updated_ms = int(max(ij_mtime, st_stat.st_mtime) * 1000)
            entry = {
                "active": True,
                "runId": rd.name,
                "status": run_status,
                "pid": pid,
                "updatedAt": updated_ms,
                "waitingPermissions": waiting_perms,
                "activeSubagents": active_subs,
            }
            if started_at_ms is not None:
                entry["startedAt"] = started_at_ms
            key = (provider, sid)
            prev = runs.get(key)
            if prev is None or entry["updatedAt"] >= prev.get("updatedAt", 0):
                runs[key] = entry
    if fcntl is not None:
        providers = (target_provider,) if target_provider in ("claude", "antigravity") else ("claude", "antigravity")
        now_ms = int(time.time() * 1000)
        for prov in providers:
            sess_dir = scope_state_root / f"{prov}-sessions"
            if not sess_dir.is_dir():
                continue
            candidates = [sess_dir / f"{target_sid}.lock"] if target_sid else list(sess_dir.glob("*.lock"))
            for lock_file in candidates:
                if not lock_file.is_file():
                    continue
                sid = lock_file.stem
                if not sid or (prov, sid) in runs:
                    continue
                try:
                    with lock_file.open("r") as handle:
                        try:
                            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            runs[(prov, sid)] = {
                                "active": True,
                                "status": "running",
                                "updatedAt": now_ms,
                                "waitingPermissions": 0,
                                "activeSubagents": 0,
                            }
                        else:
                            fcntl.flock(handle, fcntl.LOCK_UN)
                except OSError:
                    continue
    return runs

def _updated_at_ms(value):
    if isinstance(value, (int, float)):
        return int(value) if value > 0 else 0
    if isinstance(value, str) and value.strip():
        raw = value.strip().replace("Z", "+00:00")
        m = re.match(r"^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(.*)$", raw)
        if m:
            frac = (m.group(3) or "")[:6].ljust(6, "0") if m.group(3) else ""
            tz = m.group(4) or "+00:00"
            iso = f"{m.group(1)}T{m.group(2)}" + (f".{frac}" if frac else "") + tz
            try:
                import datetime
                return int(datetime.datetime.fromisoformat(iso).timestamp() * 1000)
            except ValueError:
                return 0
    return 0

def _read_proc_cmdline(pid):
    try:
        raw = Path(f"/proc/{pid}/cmdline").read_bytes()
        return [part for part in raw.decode("utf-8", errors="replace").split("\0") if part]
    except OSError:
        return []

def _read_proc_ppid(pid):
    try:
        stat_txt = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
        rparen = stat_txt.rfind(")")
        if rparen < 0:
            return 0
        fields = stat_txt[rparen + 2:].split()
        return int(fields[1]) if len(fields) > 1 else 0
    except (OSError, ValueError):
        return 0

def pid_tty_and_scope(pid, tmux_ttys):
    if os.name == "nt" or not pid or pid <= 0:
        return "", False, False
    args = _read_proc_cmdline(pid)
    is_scope = False
    if "--input-format" in args and "stream-json" in args:
        is_scope = True
    elif len(args) >= 2 and Path(args[0]).name == "agy" and args[1] == "acp":
        is_scope = True
    if not is_scope:
        cur = pid
        for _ in range(5):
            ppid = _read_proc_ppid(cur)
            if ppid <= 1 or ppid == cur:
                break
            pargs = " ".join(_read_proc_cmdline(ppid))
            if (
                ".local/state/scope/runs" in pargs
                or "claude-interactive" in pargs
                or "antigravity-interactive" in pargs
                or "native-session-state" in pargs
            ):
                is_scope = True
                break
            cur = ppid
    full_tty = ""
    short_tty = ""
    try:
        link = os.readlink(f"/proc/{pid}/fd/0")
        if link.startswith("/dev/pts/") or link.startswith("/dev/tty"):
            full_tty = link
            short_tty = link[len("/dev/"):]
    except OSError:
        pass
    return short_tty, bool(full_tty and full_tty in tmux_ttys), is_scope

def _format_lock_reason(tty, pid, in_tmux):
    where = f"tmux ({tty})" if (in_tmux and tty) else (tty or "远端终端")
    return f"外部终端占用 ({where} · PID {pid})" if pid else f"外部终端占用 ({where})"

def detect_claude_external_locks(tmux_ttys, target_sid=None):
    if os.name == "nt":
        return {}
    locks = {}
    registry = Path(roots["claude"]).parent / "sessions"
    if registry.is_dir():
        for entry in registry.glob("*.json"):
            try:
                record = json.loads(entry.read_text(encoding="utf-8", errors="replace"))
            except (OSError, ValueError):
                continue
            if not isinstance(record, dict):
                continue
            sid = str(record.get("sessionId") or "")
            if not sid or (target_sid and sid != target_sid):
                continue
            try:
                pid = int(record.get("pid") or 0)
            except (TypeError, ValueError):
                continue
            if pid <= 0:
                continue
            try:
                os.kill(pid, 0)
            except OSError:
                continue
            if scope_lock_active("claude", sid):
                continue
            tty, in_tmux, is_scope = pid_tty_and_scope(pid, tmux_ttys)
            if is_scope:
                continue
            locks[sid] = {
                "locked": True,
                "pid": pid,
                "tty": tty,
                "inTmux": in_tmux,
                "entrypoint": str(record.get("entrypoint") or "cli")[:40],
                "status": str(record.get("status") or "active")[:40],
                "name": str(record.get("name") or "")[:80],
                "reason": _format_lock_reason(tty, pid, in_tmux),
            }
    proc_root = Path("/proc")
    if proc_root.is_dir():
        for cmd_file in proc_root.glob("[0-9]*/cmdline"):
            try:
                pid = int(cmd_file.parent.name)
                args = [p for p in cmd_file.read_bytes().decode("utf-8", errors="replace").split("\0") if p]
            except (OSError, ValueError):
                continue
            if not args or not any("claude" in Path(a).name for a in args[:2]):
                continue
            for idx, arg in enumerate(args):
                if arg in ("--resume", "--session-id", "-r") and idx + 1 < len(args):
                    sid = args[idx + 1]
                    if not UUID_RE.fullmatch(sid) or sid in locks or (target_sid and sid != target_sid):
                        continue
                    if scope_lock_active("claude", sid):
                        continue
                    tty, in_tmux, is_scope = pid_tty_and_scope(pid, tmux_ttys)
                    if is_scope:
                        continue
                    locks[sid] = {
                        "locked": True,
                        "pid": pid,
                        "tty": tty,
                        "inTmux": in_tmux,
                        "entrypoint": "cli",
                        "status": "active",
                        "reason": _format_lock_reason(tty, pid, in_tmux),
                    }
    return locks

def agy_desktop_root():
    override = os.environ.get("SCOPE_ANTIGRAVITY_APP_DATA_DIR", "").strip()
    if override:
        return Path(override)
    return Path.home() / ".gemini/antigravity"

def agy_roots():
    items = []
    seen = set()
    for candidate in (agy_desktop_root(), Path(roots["antigravity"])):
        try:
            resolved = str(candidate.resolve())
        except OSError:
            resolved = str(candidate)
        if resolved not in seen and candidate.is_dir():
            seen.add(resolved)
            items.append(("", candidate))
    if not items:
        items.append(("", Path(roots["antigravity"])))
    profiles_dir = Path.home() / ".agy-profiles"
    if profiles_dir.is_dir():
        try:
            for child in sorted(profiles_dir.iterdir(), key=lambda p: p.name):
                if not child.is_dir() or child.name.startswith("."):
                    continue
                if not re.fullmatch(r"[a-zA-Z0-9._-]{1,64}", child.name):
                    continue
                candidate = child / ".gemini/antigravity-cli"
                if candidate.is_dir():
                    items.append((child.name, candidate))
        except OSError:
            pass
    return items

def detect_agy_external_locks(tmux_ttys, target_sid=None):
    if os.name == "nt":
        return {}
    locks = {}
    locked_sids = set()
    for _, agy_root in agy_roots():
        presence_dir = agy_root / "presence"
        if fcntl is not None and presence_dir.is_dir():
            candidates = [presence_dir / f"{target_sid}.lock"] if target_sid else list(presence_dir.glob("*.lock"))
            for lock_file in candidates:
                if not lock_file.is_file():
                    continue
                sid = lock_file.stem
                try:
                    with lock_file.open("r") as handle:
                        try:
                            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            locked_sids.add(sid)
                        else:
                            fcntl.flock(handle, fcntl.LOCK_UN)
                except OSError:
                    continue
    pid_by_sid = {}
    proc_root = Path("/proc")
    if proc_root.is_dir():
        for cmd_file in proc_root.glob("[0-9]*/cmdline"):
            try:
                pid = int(cmd_file.parent.name)
                args = [p for p in cmd_file.read_bytes().decode("utf-8", errors="replace").split("\0") if p]
            except (OSError, ValueError):
                continue
            if not args or not any(Path(a).name == "agy" or "antigravity" in Path(a).name for a in args[:2]):
                continue
            for idx, arg in enumerate(args):
                if arg in ("--conversation", "-c") and idx + 1 < len(args):
                    sid = args[idx + 1]
                    if (not target_sid or sid == target_sid) and sid not in pid_by_sid:
                        pid_by_sid[sid] = pid
                        locked_sids.add(sid)
            fd_dir = cmd_file.parent / "fd"
            try:
                for fd_link in fd_dir.iterdir():
                    try:
                        target = os.readlink(str(fd_link))
                    except OSError:
                        continue
                    if "/antigravity-cli/presence/" in target and target.endswith(".lock"):
                        sid = Path(target).stem
                        if not target_sid or sid == target_sid:
                            pid_by_sid[sid] = pid
                            locked_sids.add(sid)
            except OSError:
                continue
    for sid in locked_sids:
        if scope_lock_active("antigravity", sid):
            continue
        pid = pid_by_sid.get(sid, 0)
        tty, in_tmux, is_scope = pid_tty_and_scope(pid, tmux_ttys) if pid else ("", False, False)
        if is_scope:
            continue
        locks[sid] = {
            "locked": True,
            "pid": pid or None,
            "tty": tty,
            "inTmux": in_tmux,
            "entrypoint": "cli",
            "status": "active",
            "reason": _format_lock_reason(tty, pid, in_tmux),
        }
    return locks

def claude_subagents(filename, now_ts, limit=60):
    sub_dir = Path(filename).with_suffix("") / "subagents"
    if not sub_dir.is_dir():
        return [], 0
    files = []
    for child in sub_dir.glob("agent-*.jsonl"):
        try:
            st = child.stat()
            files.append((st.st_mtime, st.st_size, child))
        except OSError:
            continue
    total_count = len(files)
    files.sort(key=lambda item: item[0])
    result = []
    for mtime, size, child in files[-limit:]:
        meta, _ = read_claude_subagent_meta(child)
        role = str(meta.get("description") or "").strip()[:120]
        type_name = str(meta.get("agentType") or "subagent")[:60]
        tool_use_id = str(meta.get("toolUseId") or "")[:96]
        model = str(meta.get("pickedEffortModel") or meta.get("model") or "")[:80]
        spawn_depth = meta.get("spawnDepth") if isinstance(meta.get("spawnDepth"), int) else None
        finished = meta.get("finished") if isinstance(meta.get("finished"), bool) else None
        background = meta.get("requestShape") != "foreground"
        last_action = ""
        stop_reason = None
        need_tail = (not role) or (finished is not True) or (not model)
        if need_tail:
            try:
                with child.open("rb") as handle:
                    head = handle.read(min(8_192, size)) if not role else b""
                    if size <= 16_384:
                        handle.seek(0)
                        tail = handle.read(16_384)
                    else:
                        handle.seek(max(0, size - 16_384))
                        tail = handle.read(16_384)
                if size > 16_384 and b"\n" in tail:
                    tail = tail.split(b"\n", 1)[1]
                if not role and head:
                    for raw_line in head.splitlines():
                        try:
                            row = json.loads(raw_line)
                        except (ValueError, UnicodeError):
                            continue
                        if isinstance(row, dict) and row.get("type") == "user":
                            val = text((row.get("message") or {}).get("content")).strip()
                            if val:
                                role = val.splitlines()[0][:120]
                                break
                for raw_line in tail.splitlines():
                    if b'"type":"api-request' in raw_line or b'"type": "api-request' in raw_line:
                        continue
                    try:
                        row = json.loads(raw_line)
                    except (ValueError, UnicodeError):
                        continue
                    if not isinstance(row, dict):
                        continue
                    msg = row.get("message") if isinstance(row.get("message"), dict) else {}
                    if "stop_reason" in msg:
                        stop_reason = msg.get("stop_reason")
                    if not model and isinstance(msg.get("model"), str) and msg.get("model") != "<synthetic>":
                        model = msg["model"][:80]
                    if isinstance(msg.get("content"), list):
                        for blk in msg["content"]:
                            if isinstance(blk, dict) and blk.get("type") == "tool_use" and blk.get("name"):
                                summary = summarize_tool_input(blk["name"], blk.get("input"))
                                last_action = f"{blk['name']} · {summary}"[:96] if summary else str(blk["name"])[:80]
            except OSError:
                continue
        if finished is True:
            working = False
        elif finished is False:
            working = (now_ts - mtime) < 300
        else:
            working = (now_ts - mtime < 180) and (stop_reason != "end_turn")
        entry = {
            "id": child.stem,
            "agentId": child.stem,
            "role": role or f"Subagent {child.stem[:10]}",
            "typeName": type_name,
            "background": background,
            "status": "working" if working else "completed",
            "lastAction": last_action or ("运行中" if working else "已完成"),
            "updatedAt": int(mtime * 1000),
            "sizeBytes": size,
            "hasWorkflow": True,
        }
        if tool_use_id:
            entry["toolUseId"] = tool_use_id
        if model:
            entry["model"] = model
        if spawn_depth is not None:
            entry["spawnDepth"] = spawn_depth
        result.append(entry)
    return result, total_count

def resolve_claude_subagent_file(sub_dir, subagent_id):
    if not isinstance(subagent_id, str) or not subagent_id:
        raise ValueError("缺少子代理标识")
    sub_root = os.path.realpath(str(sub_dir))
    candidate = None
    if CLAUDE_AGENT_ID_RE.fullmatch(subagent_id):
        candidate = sub_dir / f"{subagent_id}.jsonl"
    elif CLAUDE_LOOKUP_ID_RE.fullmatch(subagent_id):
        direct = sub_dir / f"agent-{subagent_id}.jsonl"
        if direct.is_file():
            candidate = direct
        else:
            for meta_file in sub_dir.glob("*.meta.json"):
                try:
                    data = json.loads(meta_file.read_bytes()[:16_384].decode("utf-8", errors="replace"))
                except (OSError, ValueError):
                    continue
                if isinstance(data, dict) and data.get("toolUseId") == subagent_id:
                    stem = meta_file.name[:-len(".meta.json")]
                    if CLAUDE_AGENT_ID_RE.fullmatch(stem):
                        candidate = sub_dir / f"{stem}.jsonl"
                        break
    else:
        raise ValueError("子代理标识无效")
    if candidate is None or not candidate.is_file():
        return None
    resolved = os.path.realpath(str(candidate))
    if os.path.commonpath([sub_root, resolved]) != sub_root:
        raise ValueError("子代理路径超出允许范围")
    return Path(resolved)

def claude_subagent_workflow(parent_filename, subagent_id, known_version=None):
    sub_dir = Path(parent_filename).with_suffix("") / "subagents"
    if not sub_dir.is_dir():
        return {"found": False, "steps": [], "status": "unknown"}
    target = resolve_claude_subagent_file(sub_dir, subagent_id)
    if target is None:
        return {"found": False, "steps": [], "status": "unknown"}
    st = target.stat()
    meta, meta_mtime_ns = read_claude_subagent_meta(target)
    version = f"{st.st_mtime_ns}:{st.st_size}:{meta_mtime_ns}"
    if known_version and known_version == version:
        return {"found": True, "notModified": True, "version": version}

    steps = []
    tools_by_id = {}
    prompt_captured = False
    stop_reason = None
    model = str(meta.get("pickedEffortModel") or meta.get("model") or "")[:80]
    role = str(meta.get("description") or "").strip()[:160]
    step_seq = 0

    with target.open("rb") as handle:
        for raw_line in handle:
            if not raw_line.strip():
                continue
            if (
                b'"type":"api-request' in raw_line
                or b'"type": "api-request' in raw_line
                or b'"type":"data-flow-records' in raw_line
                or b'"type": "data-flow-records' in raw_line
            ):
                continue
            try:
                row = json.loads(raw_line.decode("utf-8", errors="replace"))
            except ValueError:
                continue
            if not isinstance(row, dict):
                continue
            rtype = row.get("type")
            if rtype not in ("user", "assistant"):
                continue
            ts = row.get("timestamp")
            msg = row.get("message") if isinstance(row.get("message"), dict) else {}
            if not model and isinstance(msg.get("model"), str) and msg.get("model") != "<synthetic>":
                model = msg["model"][:80]
            if "stop_reason" in msg:
                stop_reason = msg.get("stop_reason")
            content = msg.get("content")

            if rtype == "user":
                if isinstance(content, str):
                    val = content.strip()
                    if val and not row.get("isMeta"):
                        is_first = not prompt_captured
                        prompt_captured = True
                        if is_first and not role:
                            role = val.splitlines()[0][:160]
                        clipped, trunc = clip_text(val, 16_000)
                        step_seq += 1
                        steps.append({
                            "id": f"prompt-{step_seq}",
                            "kind": "prompt",
                            "title": "子代理任务" if is_first else "主会话追加指令",
                            "text": clipped,
                            "truncated": trunc,
                            "timestamp": ts,
                        })
                elif isinstance(content, list):
                    plain_parts = []
                    for blk in content:
                        if not isinstance(blk, dict):
                            continue
                        btype = blk.get("type")
                        if btype == "tool_result":
                            tid = str(blk.get("tool_use_id") or "")
                            out_text, out_trunc = extract_tool_result_text(blk.get("content"), 6000)
                            is_err = bool(blk.get("is_error"))
                            tool_step = tools_by_id.get(tid)
                            if tool_step is not None:
                                tool_step["output"] = out_text
                                tool_step["outputTruncated"] = out_trunc
                                tool_step["isError"] = is_err
                                tool_step["status"] = "failed" if is_err else "completed"
                            elif out_text:
                                step_seq += 1
                                steps.append({
                                    "id": f"tool-out-{step_seq}",
                                    "kind": "tool",
                                    "toolName": "tool_result",
                                    "title": "工具输出",
                                    "summary": "",
                                    "output": out_text,
                                    "outputTruncated": out_trunc,
                                    "isError": is_err,
                                    "status": "failed" if is_err else "completed",
                                    "timestamp": ts,
                                })
                        elif btype in ("text", "input_text") and isinstance(blk.get("text"), str):
                            plain_parts.append(blk["text"])
                    if plain_parts and not row.get("isMeta"):
                        val = "\n".join(plain_parts).strip()
                        if val:
                            is_first = not prompt_captured
                            prompt_captured = True
                            if is_first and not role:
                                role = val.splitlines()[0][:160]
                            clipped, trunc = clip_text(val, 16_000)
                            step_seq += 1
                            steps.append({
                                "id": f"prompt-{step_seq}",
                                "kind": "prompt",
                                "title": "子代理任务" if is_first else "主会话追加指令",
                                "text": clipped,
                                "truncated": trunc,
                                "timestamp": ts,
                            })
            elif rtype == "assistant" and isinstance(content, list):
                thinking_ms = row.get("thinkingDurationMs") if isinstance(row.get("thinkingDurationMs"), (int, float)) else None
                row_is_api_err = bool(row.get("isApiErrorMessage") or row.get("error") or msg.get("stop_reason") == "refusal")
                for blk in content:
                    if not isinstance(blk, dict):
                        continue
                    btype = blk.get("type")
                    if btype == "thinking":
                        tval = str(blk.get("thinking") or blk.get("text") or "").strip()
                        if tval:
                            clipped, trunc = clip_text(tval, 6000)
                            step_seq += 1
                            steps.append({
                                "id": f"think-{step_seq}",
                                "kind": "thinking",
                                "title": "思考过程",
                                "text": clipped,
                                "truncated": trunc,
                                "durationMs": int(thinking_ms) if thinking_ms is not None else None,
                                "timestamp": ts,
                            })
                    elif btype == "text":
                        tval = str(blk.get("text") or "").strip()
                        if tval:
                            clipped, trunc = clip_text(tval, 24_000)
                            step_seq += 1
                            steps.append({
                                "id": f"asst-{step_seq}",
                                "kind": "assistant",
                                "title": "接口错误 / 拒答" if row_is_api_err else "回复",
                                "text": clipped,
                                "truncated": trunc,
                                "isError": row_is_api_err,
                                "timestamp": ts,
                            })
                    elif btype == "tool_use":
                        tname = str(blk.get("name") or "Tool")[:80]
                        tid = str(blk.get("id") or f"tool-{step_seq + 1}")
                        raw_in = blk.get("input")
                        summary = summarize_tool_input(tname, raw_in)
                        try:
                            in_str = json.dumps(raw_in, ensure_ascii=False, indent=2) if raw_in is not None else ""
                        except (TypeError, ValueError):
                            in_str = str(raw_in)
                        in_clipped, in_trunc = clip_text(in_str, 4000)
                        step_seq += 1
                        tstep = {
                            "id": tid,
                            "kind": "tool",
                            "toolName": tname,
                            "title": tname,
                            "summary": summary,
                            "inputPreview": in_clipped,
                            "inputTruncated": in_trunc,
                            "output": "",
                            "outputTruncated": False,
                            "isError": False,
                            "status": "running",
                            "timestamp": ts,
                        }
                        steps.append(tstep)
                        tools_by_id[tid] = tstep

    finished = meta.get("finished") if isinstance(meta.get("finished"), bool) else None
    now_ts = time.time()
    if finished is True:
        working = False
    elif finished is False:
        working = (now_ts - st.st_mtime) < 300
    else:
        working = (now_ts - st.st_mtime < 180) and (stop_reason != "end_turn")

    if not working:
        for s in steps:
            if s.get("kind") == "tool" and s.get("status") == "running":
                s["status"] = "completed"

    total_steps = len(steps)
    truncated = False
    MAX_STEPS = 160
    if total_steps > MAX_STEPS:
        truncated = True
        if steps and steps[0].get("kind") == "prompt":
            steps = [steps[0]] + steps[-(MAX_STEPS - 1):]
        else:
            steps = steps[-MAX_STEPS:]

    return {
        "found": True,
        "provider": "claude",
        "subagentId": target.stem,
        "toolUseId": str(meta.get("toolUseId") or ""),
        "role": role or f"Subagent {target.stem[:10]}",
        "typeName": str(meta.get("agentType") or "subagent")[:60],
        "model": model,
        "spawnDepth": meta.get("spawnDepth") if isinstance(meta.get("spawnDepth"), int) else None,
        "background": meta.get("requestShape") != "foreground",
        "status": "working" if working else "completed",
        "updatedAt": int(st.st_mtime * 1000),
        "sizeBytes": st.st_size,
        "version": version,
        "totalSteps": total_steps,
        "truncated": truncated,
        "steps": steps,
    }

def agy_active_subagents(brain_root, transcript_file, now_ts):
    try:
        size = transcript_file.stat().st_size
        start = max(0, size - 131_072)
        with transcript_file.open("rb") as h:
            h.seek(start)
            data = h.read(131_072)
        if start > 0 and b"\n" in data:
            data = data.split(b"\n", 1)[1]
        cids, done = [], set()
        for line in data.splitlines():
            try:
                row = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            if not isinstance(row, dict):
                continue
            if row.get("type") == "GENERIC" and isinstance(row.get("content"), str):
                for m in CREATED_SUBAGENT_RE.finditer(row["content"]):
                    cid = m.group(1)
                    if cid not in cids:
                        cids.append(cid)
            elif row.get("type") == "SYSTEM_MESSAGE" and isinstance(row.get("content"), str):
                m = SENDER_RE.search(row["content"])
                if m:
                    done.add(m.group(1))
        count = 0
        for cid in cids[-24:]:
            if cid in done:
                continue
            logs = brain_root / cid / ".system_generated/logs"
            cf = next((p for p in (logs / "transcript_full.jsonl", logs / "transcript.jsonl") if p.is_file()), None)
            if cf is not None and (now_ts - cf.stat().st_mtime) < 180:
                count += 1
        return count
    except OSError:
        return 0

def agy_entries():
    by_key = {}
    now_ts = time.time()
    desktop_resolved = str(agy_desktop_root().resolve())
    for profile_name, agy_root in agy_roots():
        filename = str(agy_root / "conversation_summaries.db")
        if not os.path.exists(filename):
            continue
        is_desktop = not profile_name and str(agy_root.resolve()) == desktop_resolved
        connection = sqlite3.connect(Path(filename).resolve().as_uri() + "?mode=ro", uri=True, timeout=2)
        try:
            columns = {row[1] for row in connection.execute("PRAGMA table_info(conversation_summaries)")}
            has_project = "project_id" in columns
            has_parent = "parent_conversation_id" in columns
            has_spawner = "spawner_conversation_id" in columns
            has_non_top_level = "non_top_level" in columns
            has_nesting_depth = "nesting_depth" in columns
            has_status = "status" in columns
            select_cols = ["conversation_id", "title", "preview", "workspace_uris", "last_modified_time"]
            if has_project:
                select_cols.append("project_id")
            if has_parent:
                select_cols.append("parent_conversation_id")
            if has_spawner:
                select_cols.append("spawner_conversation_id")
            if has_non_top_level:
                select_cols.append("non_top_level")
            if has_nesting_depth:
                select_cols.append("nesting_depth")
            if has_status:
                select_cols.append("status")
            rows = connection.execute("SELECT " + ",".join(select_cols) + " FROM conversation_summaries").fetchall()
            brain_root = (agy_root / "brain").resolve()
            active_db_children = {}
            top_rows = []
            for row in rows:
                sid, title, preview, workspaces, updated = row[:5]
                idx = 5
                project_id = row[idx] if has_project else ""
                if has_project:
                    idx += 1
                parent_id = row[idx] if has_parent else ""
                if has_parent:
                    idx += 1
                spawner_id = row[idx] if has_spawner else ""
                if has_spawner:
                    idx += 1
                non_top_level = row[idx] if has_non_top_level else 0
                if has_non_top_level:
                    idx += 1
                nesting_depth = row[idx] if has_nesting_depth else 0
                if has_nesting_depth:
                    idx += 1
                row_status = row[idx] if has_status else ""
                owner_id = (
                    parent_id.strip()
                    if isinstance(parent_id, str) and parent_id.strip()
                    else spawner_id.strip()
                    if isinstance(spawner_id, str) and spawner_id.strip()
                    else ""
                )
                is_non_top = non_top_level in (1, True, "1", "true", "True") or (
                    isinstance(nesting_depth, (int, float)) and nesting_depth > 0
                )
                if owner_id or is_non_top:
                    if owner_id and isinstance(row_status, str) and "RUNNING" in row_status.upper():
                        active_db_children[owner_id] = active_db_children.get(owner_id, 0) + 1
                    continue
                top_rows.append((sid, title, preview, workspaces, updated, project_id))
            for sid, title, preview, workspaces, updated, project_id in top_rows:
                try:
                    workspaces = json.loads(workspaces or "[]")
                except ValueError:
                    workspaces = [workspaces] if workspaces else []
                if isinstance(workspaces, str):
                    workspaces = [workspaces]
                workspace = next((value for value in workspaces if isinstance(value, str)), "")
                cwd = unquote(urlparse(workspace).path) if workspace.startswith("file:") else workspace
                cwd = _normalize_cwd(cwd)
                if not cwd and is_desktop:
                    cwd = _normalize_cwd(str(Path.home()))
                item = {"provider": "antigravity", "sessionId": sid, "cwd": cwd, "title": (title or preview or sid)[:160], "preview": (preview or "")[:1000], "model": "", "updatedAt": str(updated or ""), "path": filename}
                if profile_name:
                    item["profile"] = profile_name
                if isinstance(project_id, str) and project_id.strip() and project_id.strip() != "outside-of-project":
                    item["projectId"] = project_id.strip()
                if is_desktop:
                    item["desktop"] = True
                # Metadata only: scans never transfer conversation bodies.
                active_sub_count = active_db_children.get(sid, 0)
                if isinstance(sid, str) and sid and all(c.isalnum() or c in "-_" for c in sid):
                    folder = agy_root / "brain" / sid / ".system_generated/logs"
                    for name in ("transcript_full.jsonl", "transcript.jsonl"):
                        try:
                            tf = folder / name
                            stat = tf.stat()
                            item["historyVersion"] = f"{name}:{stat.st_mtime_ns}:{stat.st_size}"
                            if now_ts - stat.st_mtime < 600:
                                active_sub_count = max(active_sub_count, agy_active_subagents(brain_root, tf, now_ts))
                            break
                        except OSError:
                            continue
                if active_sub_count > 0:
                    item["activeSubagents"] = active_sub_count
                dedup_key = (profile_name, sid)
                prev = by_key.get(dedup_key)
                if prev is None:
                    by_key[dedup_key] = item
                else:
                    prev_has_hist = bool(prev.get("historyVersion"))
                    cur_has_hist = bool(item.get("historyVersion"))
                    if (cur_has_hist and not prev_has_hist) or (cur_has_hist == prev_has_hist and item["updatedAt"] > prev["updatedAt"]):
                        by_key[dedup_key] = item
        finally:
            connection.close()
    return list(by_key.values())

def codex_labels():
    root = Path(roots["codex"]).parent
    labels = {}
    database = root / "state_5.sqlite"
    if database.exists():
        connection = None
        try:
            connection = sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True, timeout=2)
            columns = {row[1] for row in connection.execute("PRAGMA table_info(threads)")}
            selected = [name for name in ("id", "title", "name", "model", "cwd") if name in columns]
            if "id" in selected:
                for row in connection.execute("SELECT " + ",".join(selected) + " FROM threads"):
                    item = dict(zip(selected, row))
                    labels[item["id"]] = item
        except sqlite3.Error:
            pass  # The index is optional; JSONL remains the source of discoverable records.
        finally:
            if connection:
                connection.close()
    try:
        with (root / "session_index.jsonl").open(encoding="utf-8") as handle:
            for line in handle:
                try:
                    item = json.loads(line)
                    if item.get("id") and item.get("thread_name"):
                        labels.setdefault(item["id"], {})["name"] = item["thread_name"]
                except ValueError:
                    pass
    except OSError:
        pass
    return labels


def _gemini_part_list_to_text(content):
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, dict):
        if isinstance(content.get("text"), str):
            return content["text"].strip()
        return ""
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, str) and item.strip():
                parts.append(item.strip())
            elif isinstance(item, dict) and isinstance(item.get("text"), str) and item["text"].strip():
                parts.append(item["text"].strip())
        return "\n".join(parts).strip()
    return ""


def _parse_gemini_cli_conversation(filename):
    """Parse @google/gemini-cli session-*.json and session-*.jsonl conversation files."""
    try:
        raw_text = Path(filename).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    stripped = raw_text.strip()
    if not stripped:
        return None

    # 1. Legacy single-JSON format: {"sessionId": ..., "messages": [...]}
    if stripped.startswith("{") and "\n" not in stripped or (stripped.startswith("{") and stripped.endswith("}") and '"messages"' in stripped[:4096]):
        try:
            single = json.loads(stripped)
            if isinstance(single, dict) and isinstance(single.get("messages"), list):
                return single
        except ValueError:
            pass

    # 2. Modern JSONL record accumulator format (metadata + message rows + $patch/$set/$rewindTo)
    meta = {}
    msg_order = []
    msg_map = {}
    for line in stripped.splitlines():
        ln = line.strip()
        if not ln:
            continue
        try:
            rec = json.loads(ln)
        except ValueError:
            continue
        if not isinstance(rec, dict):
            continue
        if "$rewindTo" in rec:
            target_id = rec.get("$rewindTo")
            if target_id in msg_order:
                idx = msg_order.index(target_id)
                for rid in msg_order[idx:]:
                    msg_map.pop(rid, None)
                del msg_order[idx:]
            else:
                msg_order.clear()
                msg_map.clear()
            continue
        if "$patch" in rec and isinstance(rec["$patch"], dict):
            p = rec["$patch"]
            updates = p.get("updates") if isinstance(p.get("updates"), list) else ([p] if "id" in p else [])
            for u in updates:
                if not isinstance(u, dict):
                    continue
                mid = u.get("id")
                existing = msg_map.get(mid)
                if existing is not None:
                    if "content" in u and u["content"] is not None:
                        existing["content"] = u["content"]
                    if "toolCalls" in u and isinstance(u["toolCalls"], list):
                        existing["toolCalls"] = u["toolCalls"]
            continue
        if "$set" in rec and isinstance(rec["$set"], dict):
            meta.update(rec["$set"])
            continue
        if "type" in rec and rec.get("type") in ("user", "gemini", "model", "assistant", "info", "error", "warning"):
            mid = str(rec.get("id") or f"m-{len(msg_order)}")
            if mid not in msg_map:
                msg_order.append(mid)
            msg_map[mid] = dict(rec)
            continue
        if "sessionId" in rec:
            if isinstance(rec.get("messages"), list):
                return rec
            meta.update(rec)
    if not meta and not msg_order:
        return None
    meta["messages"] = [msg_map[mid] for mid in msg_order if mid in msg_map]
    return meta


def _gemini_project_map():
    gemini_home = Path(roots["gemini_cli"]).parent
    by_short_id = {}
    projects_file = gemini_home / "projects.json"
    if projects_file.is_file():
        try:
            data = json.loads(projects_file.read_text(encoding="utf-8", errors="replace"))
            projects = data.get("projects") if isinstance(data, dict) else None
            if isinstance(projects, dict):
                for raw_cwd, short_id in projects.items():
                    if isinstance(raw_cwd, str) and isinstance(short_id, str) and short_id.strip():
                        norm_cwd = _normalize_cwd(raw_cwd)
                        by_short_id[short_id.strip()] = norm_cwd
                        by_short_id[hashlib.sha256(raw_cwd.encode("utf-8")).hexdigest()] = norm_cwd
                        if norm_cwd != raw_cwd:
                            by_short_id[hashlib.sha256(norm_cwd.encode("utf-8")).hexdigest()] = norm_cwd
        except (OSError, ValueError):
            pass
    return by_short_id


def gemini_cli_entries():
    tmp_root = Path(roots["gemini_cli"])
    if not tmp_root.is_dir():
        return []
    proj_map = _gemini_project_map()
    found = {}
    try:
        proj_dirs = list(tmp_root.iterdir())
    except OSError:
        return []
    for proj_dir in proj_dirs:
        if not proj_dir.is_dir():
            continue
        chats_dir = proj_dir / "chats"
        if not chats_dir.is_dir():
            continue
        cwd = ""
        proj_root_marker = proj_dir / ".project_root"
        if proj_root_marker.is_file():
            try:
                cwd = _normalize_cwd(proj_root_marker.read_text(encoding="utf-8", errors="replace").strip())
            except OSError:
                cwd = ""
        if not cwd:
            cwd = proj_map.get(proj_dir.name, "")
        try:
            chat_files = sorted(chats_dir.iterdir(), key=lambda p: p.name)
        except OSError:
            continue
        for cf in chat_files:
            if not cf.is_file():
                continue
            if not cf.name.startswith("session-") or not (cf.name.endswith(".json") or cf.name.endswith(".jsonl")):
                continue
            try:
                st = cf.stat()
            except OSError:
                continue
            parsed = _parse_gemini_cli_conversation(str(cf))
            if not isinstance(parsed, dict):
                continue
            if str(parsed.get("kind") or "").lower() == "subagent":
                continue
            sid = str(parsed.get("sessionId") or "").strip()
            if not sid:
                stem = cf.stem
                sid = stem[len("session-"):] if stem.startswith("session-") else stem
            if not sid:
                continue
            msgs = parsed.get("messages") if isinstance(parsed.get("messages"), list) else []
            first_user = ""
            last_text = ""
            model = ""
            has_turn = False
            for msg in msgs:
                if not isinstance(msg, dict):
                    continue
                mtype = str(msg.get("type") or "").lower()
                txt = _gemini_part_list_to_text(msg.get("content"))
                if mtype == "user" and txt and not txt.startswith("<"):
                    has_turn = True
                    if not first_user:
                        first_user = txt
                    last_text = txt
                elif mtype in ("gemini", "model", "assistant"):
                    if isinstance(msg.get("model"), str) and msg["model"].strip():
                        model = msg["model"].strip()[:120]
                    if txt:
                        has_turn = True
                        last_text = txt
            if not has_turn:
                continue
            summary = str(parsed.get("summary") or "").strip()
            updated_raw = parsed.get("lastUpdated") or parsed.get("startTime")
            updated_ms = _updated_at_ms(updated_raw) or int(st.st_mtime * 1000)
            item = {
                "provider": "antigravity",
                "cliFlavor": "gemini",
                "geminiCli": True,
                "sessionId": sid,
                "path": str(cf),
                "cwd": cwd,
                "title": (summary or first_user or f"gemini · {sid[:8]}")[:160],
                "preview": (last_text or summary or first_user)[:1000],
                "model": model,
                "updatedAt": updated_ms,
                "historyVersion": f"gemini:{st.st_mtime_ns}:{st.st_size}",
            }
            prev = found.get(sid)
            if prev is None or _updated_at_ms(item["updatedAt"]) >= _updated_at_ms(prev["updatedAt"]):
                found[sid] = item
    return list(found.values())


def gemini_cli_dialogue(filename):
    parsed = _parse_gemini_cli_conversation(filename)
    if not isinstance(parsed, dict):
        return {"messages": [], "limited": False}
    msgs = parsed.get("messages") if isinstance(parsed.get("messages"), list) else []
    out = []
    for idx, msg in enumerate(msgs):
        if not isinstance(msg, dict):
            continue
        mtype = str(msg.get("type") or "").lower()
        mid = str(msg.get("id") or f"gm-{idx}")
        ts = msg.get("timestamp")
        txt = _gemini_part_list_to_text(msg.get("content"))
        if mtype == "user":
            if txt:
                out.append({
                    "id": f"u-{mid}",
                    "role": "user",
                    "text": txt[:30_000],
                    **({"createdAt": ts} if isinstance(ts, str) and ts else {}),
                })
        elif mtype in ("gemini", "model", "assistant"):
            thoughts = msg.get("thoughts")
            if isinstance(thoughts, list) and thoughts:
                t_lines = []
                for th in thoughts:
                    if isinstance(th, dict):
                        subj = str(th.get("subject") or "").strip()
                        desc = str(th.get("description") or "").strip()
                        if subj and desc:
                            t_lines.append(f"**{subj}**: {desc}")
                        elif desc or subj:
                            t_lines.append(desc or subj)
                    elif isinstance(th, str) and th.strip():
                        t_lines.append(th.strip())
                if t_lines:
                    out.append({
                        "id": f"th-{mid}",
                        "role": "thinking",
                        "text": "\n\n".join(t_lines)[:20_000],
                        **({"createdAt": ts} if isinstance(ts, str) and ts else {}),
                    })
            if txt:
                out.append({
                    "id": f"a-{mid}",
                    "role": "assistant",
                    "text": txt[:30_000],
                    **({"createdAt": ts} if isinstance(ts, str) and ts else {}),
                })
        elif mtype == "error" and txt:
            out.append({
                "id": f"err-{mid}",
                "role": "error",
                "text": txt[:4000],
                **({"createdAt": ts} if isinstance(ts, str) and ts else {}),
            })
    try:
        st = os.stat(filename)
        version = f"{st.st_mtime_ns}:{st.st_size}"
    except OSError:
        version = ""
    sid = str(parsed.get("sessionId") or "").strip()
    return {
        "messages": out[-120:],
        "limited": len(out) > 120,
        "summaryOnly": False,
        **({"version": version} if version else {}),
        **({"scopeRun": detect_scope_active_runs("antigravity", sid).get(("antigravity", sid))} if sid else {}),
    }

if config.get("operation") == "subagent_workflow":
    provider, filename = config["provider"], os.path.realpath(config["path"])
    root = os.path.realpath(roots.get(provider, ""))
    if provider != "claude" or os.path.commonpath([root, filename]) != root or not filename.endswith(".jsonl"):
        raise ValueError("不支持读取这个子代理工作流路径")
    payload = claude_subagent_workflow(filename, config.get("subagentId"), config.get("version"))
    print(json.dumps(payload, ensure_ascii=False))
elif config.get("operation") == "dialogue":
    provider, filename = config["provider"], os.path.realpath(config["path"])
    root = os.path.realpath(roots.get(provider, ""))
    if provider == "gemini_cli":
        if os.path.commonpath([root, filename]) != root or not (filename.endswith(".json") or filename.endswith(".jsonl")):
            raise ValueError("不支持读取这个 Gemini CLI 会话路径")
        print(json.dumps(gemini_cli_dialogue(filename), ensure_ascii=False))
        sys.exit(0)
    if provider not in ("codex", "claude") or os.path.commonpath([root, filename]) != root or not filename.endswith(".jsonl"):
        raise ValueError("不支持读取这个会话路径")
    messages = []
    subs = []
    total_subs = 0
    subs_by_tool = {}
    subs_by_agent = {}
    seen_agent_msgs = set()
    spawned_tool_meta = {}
    session_id = Path(filename).stem
    if provider == "claude":
        subs, total_subs = claude_subagents(filename, time.time(), limit=60)
        for s in subs:
            if s.get("toolUseId"):
                subs_by_tool[s["toolUseId"]] = s
            aid = s.get("agentId") or s.get("id") or ""
            if aid:
                subs_by_agent[aid] = s
                if aid.startswith("agent-"):
                    subs_by_agent[aid[len("agent-"):]] = s
    current_task = ""
    turn_index = 0
    max_tail = 24_000_000 if provider == "claude" else 2_000_000
    seen_msg_ids = {}

    def stable_msg_id(prefix, raw_uid="", ts_val="", fallback_text=""):
        base = str(raw_uid or "").strip()
        if not base:
            sig = f"{ts_val}|{str(fallback_text or '')[:120]}"
            base = hashlib.sha1(sig.encode("utf-8", "ignore")).hexdigest()[:12]
        key = f"{prefix}-{base}"
        occ = seen_msg_ids.get(key, 0)
        seen_msg_ids[key] = occ + 1
        return key if occ == 0 else f"{key}-{occ}"

    def emit_claude_agent_message(raw_str, ts_val, row_uid=""):
        parsed = parse_claude_agent_message(raw_str)
        if not parsed:
            return False
        dedup_key = (parsed["from"], parsed["text"][:140])
        if dedup_key in seen_agent_msgs:
            return True
        seen_agent_msgs.add(dedup_key)
        matched = subs_by_agent.get(parsed["from"]) or subs_by_agent.get(f"agent-{parsed['from']}")
        peer_name = matched.get("role") if matched else parsed["from"]
        sub_id = (matched.get("agentId") or matched.get("id")) if matched else ""
        messages.append({
            "id": stable_msg_id("agent-in", row_uid or parsed["from"][:16], ts_val or "", parsed["text"]),
            "role": "agent_interaction",
            "direction": "inbound",
            "interactionKind": parsed["kind"],
            "peerId": parsed["from"],
            "peerName": peer_name,
            "subagentId": sub_id,
            "summary": parsed["summary"],
            "text": parsed["text"],
            **({"createdAt": ts_val} if ts_val else {}),
        })
        return True

    def classify_claude_history_error(raw_text="", api_error="", stop_reason="", stop_details=None):
        blob = str(raw_text or "").strip()
        api_err = str(api_error or "").strip().lower()
        stop = str(stop_reason or "").strip().lower()
        if re.search(r"your\s+account\s+(?:has\s+been\s+)?(?:disabled|suspended|banned|restricted)|organization\s+(?:has\s+been\s+)?(?:disabled|suspended)|account_on_hold|oauth_org_not_allowed|can'?t\s+receive\s+replies\s+from\s+claude|verify\s+your\s+identity", blob, re.I):
            return "claude_account_restricted"
        if stop == "refusal" or (isinstance(stop_details, dict) and stop_details.get("type") == "refusal") or re.search(r"violat(?:e|es|ing)\s+our\s+usage\s+policy|content\s+filtering\s+policy|unable\s+to\s+respond\s+to\s+this\s+request|usage_policy", blob, re.I):
            return "claude_policy_refusal"
        if api_err == "billing_error" or re.search(r"credit\s+balance\s+is\s+too\s+low|insufficient[_\s]+(?:quota|credits|balance)|billing[_\s]+error|(?:API\s+Error:|HTTP(?:/[\d.]+)?|status(?:\s+code)?[\s:=]+)\s*402\b", blob, re.I):
            return "claude_billing_error"
        if api_err == "authentication_failed" or re.search(r"(?:API\s+Error:|HTTP(?:/[\d.]+)?|status(?:\s+code)?[\s:=]+)\s*401\b|authentication_failed|authentication_error|invalid\s+bearer\s+token|oauth\s+token\s+(?:has\s+)?expired|not\s+logged\s+in", blob, re.I):
            return "claude_auth_error"
        if api_err == "rate_limit" or re.search(r"(?:API\s+Error:|HTTP(?:/[\d.]+)?|status(?:\s+code)?[\s:=]+)\s*429\b|rate_limit|too\s+many\s+requests|hit\s+your\s+limit|extra\s+usage\s+(?:is\s+)?(?:required|not\s+enabled|disabled|limit)|usage\s+limit\s+reached", blob, re.I):
            return "claude_rate_limit"
        if re.search(r"(?:API\s+Error:|HTTP(?:/[\d.]+)?|status(?:\s+code)?[\s:=]+)\s*403\b|request\s+not\s+allowed|\"type\"\s*:\s*\"forbidden\"|permission_error|cf-mitigated|attention\s+required!\s*\|\s*cloudflare|unsupported\s+(?:country|region)", blob, re.I):
            return "claude_risk_control"
        if api_err == "server_error" or re.search(r"(?:API\s+Error:|HTTP(?:/[\d.]+)?|status(?:\s+code)?[\s:=]+)\s*(?:529|503)\b|overloaded_error|experiencing\s+high\s+load", blob, re.I):
            return "claude_overloaded"
        if api_err == "max_output_tokens" or stop == "model_context_window_exceeded" or re.search(r"prompt\s+is\s+too\s+long|model_context_window_exceeded|maximum\s+context\s+length", blob, re.I):
            return "claude_context_limit"
        return "claude_execution_error"

    tail_rows = list(records(filename, full=True, max_bytes=max_tail))
    failed_tool_use_ids = set()
    succeeded_tool_use_ids = set()
    tool_result_xsub_ids = {}
    if provider == "claude":
        for row in tail_rows:
            msg = row.get("message")
            if not isinstance(msg, dict) or msg.get("role") != "user":
                continue
            c = msg.get("content")
            if not isinstance(c, list):
                continue
            for blk in c:
                if not isinstance(blk, dict) or blk.get("type") != "tool_result":
                    continue
                tid = str(blk.get("tool_use_id") or "")
                if not tid:
                    continue
                if blk.get("is_error"):
                    failed_tool_use_ids.add(tid)
                else:
                    succeeded_tool_use_ids.add(tid)
                    res_txt, _ = extract_tool_result_text(blk.get("content"), 2048)
                    xm = re.search(r'"(?:id|subagentId)"\s*:\s*"(xsub-[a-zA-Z0-9_-]+)"', res_txt or "")
                    if xm:
                        tool_result_xsub_ids[tid] = xm.group(1)

    for row in tail_rows:
        if provider == "claude" and isinstance(row.get("sessionId"), str) and row.get("sessionId"):
            session_id = row["sessionId"]
        ts = row.get("timestamp")
        row_uid = str(row.get("uuid") or "")
        rtype = row.get("type")
        if provider == "claude":
            if rtype == "queue-operation" and row.get("operation") == "enqueue":
                emit_claude_agent_message(row.get("content"), ts, row_uid)
                continue
            if rtype == "attachment":
                att = row.get("attachment")
                if isinstance(att, dict) and att.get("type") == "queued_command":
                    emit_claude_agent_message(att.get("prompt"), ts, row_uid)
                continue
            if rtype == "system" and row.get("subtype") in ("api_error", "api_retry", "error"):
                raw_err = row.get("error") or row.get("cause") or row.get("message") or ""
                raw_str = raw_err if isinstance(raw_err, str) else json.dumps(raw_err, ensure_ascii=False)
                err_code = classify_claude_history_error(raw_str)
                attempt = row.get("retryAttempt")
                max_r = row.get("maxRetries")
                attempt_label = f"（第 {attempt}/{max_r} 次重试）" if attempt and max_r else (f"（第 {attempt} 次重试）" if attempt else "")
                summary = f"Claude 接口异常{attempt_label}：{raw_str[:220]}" if raw_str else f"Claude 接口异常{attempt_label}"
                err_item = {
                    "id": stable_msg_id("sys-err", row_uid, ts or "", raw_str),
                    "role": "error",
                    "errorCode": err_code,
                    "text": summary,
                    "errorDetail": raw_str[:3000],
                    **({"createdAt": ts} if ts else {}),
                }
                if messages and messages[-1].get("role") == "error" and messages[-1].get("errorCode") == err_code and messages[-1].get("id", "").startswith("sys-err-"):
                    messages[-1] = {**err_item, "id": messages[-1]["id"]}
                else:
                    messages.append(err_item)
                continue
        message = row.get("payload", {}) if provider == "codex" and rtype == "response_item" else row.get("message", {}) if provider == "claude" else {}
        if not isinstance(message, dict):
            continue
        role = message.get("role")
        content = message.get("content")
        value = text(content)
        if role == "user":
            if provider == "claude":
                if value and emit_claude_agent_message(value, ts, row_uid):
                    continue
                if value:
                    notif = parse_claude_task_notification(value)
                    if notif:
                        matched = subs_by_tool.get(notif["toolUseId"]) if notif.get("toolUseId") else None
                        messages.append({
                            "id": stable_msg_id("task-notif", notif["taskId"] or notif["toolUseId"] or row_uid, ts or "", notif["text"]),
                            "role": "agent_interaction",
                            "direction": "inbound",
                            "interactionKind": "notification",
                            "peerId": notif["taskId"] or notif["toolUseId"],
                            "peerName": (matched.get("role") if matched else "") or notif["taskId"] or "后台任务",
                            "subagentId": (matched.get("agentId") or matched.get("id")) if matched else "",
                            "status": notif["status"],
                            "summary": notif["summary"],
                            "text": notif["text"],
                            **({"createdAt": ts} if ts else {}),
                        })
                        continue
                if isinstance(content, list):
                    for blk in content:
                        if not isinstance(blk, dict) or blk.get("type") != "tool_result":
                            continue
                        tid = str(blk.get("tool_use_id") or "")
                        if tid not in spawned_tool_meta and tid not in subs_by_tool:
                            continue
                        if tid in failed_tool_use_ids and tid not in subs_by_tool:
                            continue
                        out_txt, _ = extract_tool_result_text(blk.get("content"), 12_000)
                        if not out_txt.strip():
                            continue
                        if "was delivered to you as a message from" in out_txt[:260]:
                            continue
                        matched = subs_by_tool.get(tid) or spawned_tool_meta.get(tid) or {}
                        if matched.get("crossModel"):
                            continue
                        sub_id = matched.get("agentId") or matched.get("id") or ""
                        peer_name = matched.get("role") or "Subagent"
                        first_ln = next((ln.strip().lstrip("#*- ").strip() for ln in out_txt.splitlines() if ln.strip()), "")[:110]
                        messages.append({
                            "id": stable_msg_id("agent-res", tid or row_uid, ts or "", out_txt),
                            "role": "agent_interaction",
                            "direction": "inbound",
                            "interactionKind": "handback",
                            "peerId": sub_id or tid,
                            "peerName": peer_name,
                            "subagentId": sub_id,
                            "status": "failed" if blk.get("is_error") else "completed",
                            "summary": first_ln,
                            "text": out_txt,
                            **({"createdAt": ts} if ts else {}),
                        })
            if value:
                if provider == "claude" and not row.get("isMeta") and not value.lstrip().startswith("<"):
                    turn_index += 1
                    current_task = value.strip().splitlines()[0][:90]
                messages.append({
                    "id": stable_msg_id("u", row_uid, ts or "", value),
                    "role": role,
                    "text": value[:30_000],
                    **({"createdAt": ts} if ts else {}),
                })
        elif role == "assistant":
            is_claude_synthetic = provider == "claude" and str(message.get("model") or "") == "<synthetic>"
            is_claude_api_err = provider == "claude" and bool(
                row.get("isApiErrorMessage")
                or row.get("error")
                or message.get("stop_reason") == "refusal"
                or (isinstance(message.get("stop_details"), dict) and message.get("stop_details", {}).get("type") == "refusal")
            )
            if is_claude_api_err:
                stop_r = str(message.get("stop_reason") or "")
                stop_d = message.get("stop_details") if isinstance(message.get("stop_details"), dict) else None
                api_err_val = row.get("error") if isinstance(row.get("error"), str) else (json.dumps(row.get("error"), ensure_ascii=False) if row.get("error") else "")
                raw_detail = "\n".join(p for p in (value, api_err_val) if p).strip()
                err_code = classify_claude_history_error(raw_detail, api_error=api_err_val, stop_reason=stop_r, stop_details=stop_d)
                messages.append({
                    "id": stable_msg_id("claude-err", row_uid or str(message.get("id") or ""), ts or "", value or api_err_val),
                    "role": "error",
                    "errorCode": err_code,
                    "text": (value or api_err_val or "Claude 接口返回错误")[:4000],
                    "errorDetail": raw_detail[:4000],
                    **({"stopReason": stop_r} if stop_r else {}),
                    **({"stopDetails": stop_d} if stop_d else {}),
                    **({"createdAt": ts} if ts else {}),
                })
            elif not is_claude_synthetic:
                # A healthy assistant reply following transient system/api_retry rows means the retry recovered;
                # remove trailing transient retry error cards so recovered turns don't show red errors.
                while messages and messages[-1].get("role") == "error" and str(messages[-1].get("id") or "").startswith("sys-err-"):
                    messages.pop()
                if value:
                    messages.append({
                        "id": stable_msg_id("a", row_uid or str(message.get("id") or ""), ts or "", value),
                        "role": role,
                        "text": value[:30_000],
                        **({"createdAt": ts} if ts else {}),
                    })
            if provider == "claude" and isinstance(content, list):
                spawned = []
                outbound_msgs = []
                for blk in content:
                    if not isinstance(blk, dict) or blk.get("type") != "tool_use":
                        continue
                    bname = str(blk.get("name") or "")
                    bname_norm = re.sub(r"^(?:mcp__)?scope[-_]subagent(?:__|[:./])", "", bname, flags=re.IGNORECASE).lower()
                    tid = str(blk.get("id") or "")
                    inp = blk.get("input") if isinstance(blk.get("input"), dict) else {}
                    if bname == "SendMessage" or bname_norm == "subagent_message":
                        to_target = str(inp.get("subagentId") or inp.get("to") or inp.get("recipient") or "").strip()[:120]
                        msg_body = str(inp.get("message") or inp.get("content") or "").strip()
                        msg_summary = str(inp.get("summary") or "").strip()[:120]
                        if to_target or msg_body:
                            matched = subs_by_agent.get(to_target) or subs_by_agent.get(f"agent-{to_target}")
                            outbound_msgs.append({
                                "id": stable_msg_id("agent-out", tid or row_uid, ts or "", msg_body),
                                "role": "agent_interaction",
                                "direction": "outbound",
                                "interactionKind": "message",
                                "peerId": to_target,
                                "peerName": (matched.get("role") if matched else "") or to_target,
                                "subagentId": ((matched.get("agentId") or matched.get("id")) if matched else "") or (to_target if bname_norm == "subagent_message" else ""),
                                "summary": msg_summary or (msg_body.splitlines()[0][:100] if msg_body else ""),
                                "text": msg_body[:12_000],
                                **({"createdAt": ts} if ts else {}),
                            })
                        continue
                    if bname_norm == "subagent_spawn" and tid not in failed_tool_use_ids:
                        xsub_id = tool_result_xsub_ids.get(tid, "")
                        x_provider = str(inp.get("provider") or "").strip().lower()
                        x_iso = str(inp.get("isolation") or "readonly").strip().lower()
                        x_role = str(inp.get("role") or f"{x_provider or 'cross-model'} subagent").strip()[:120]
                        x_model = str(inp.get("model") or "")[:80]
                        x_prompt = str(inp.get("prompt") or "").strip()[:480]
                        prov_label = "Codex · GPT" if x_provider == "codex" else ("Claude Code" if x_provider == "claude" else "Antigravity")
                        iso_label = "Worktree" if x_iso == "worktree" else ("Shared" if x_iso == "shared" else "只读")
                        outbound_msgs.append({
                            "id": stable_msg_id("xsub-spawn", tid or xsub_id or row_uid, ts or "", x_prompt),
                            "role": "agent_interaction",
                            "direction": "outbound",
                            "interactionKind": "spawn",
                            "peerId": xsub_id or tid,
                            "peerName": x_role,
                            "subagentId": xsub_id,
                            "summary": x_prompt.splitlines()[0][:100] if x_prompt else "",
                            "text": x_prompt[:12_000],
                            **({"createdAt": ts} if ts else {}),
                        })
                        item_ref = {
                            "id": xsub_id or tid,
                            "agentId": xsub_id or tid,
                            "childId": xsub_id or tid,
                            "toolUseId": tid,
                            "role": x_role,
                            **({"provider": x_provider} if x_provider in ("codex", "claude", "antigravity") else {}),
                            "crossModel": True,
                            "isolation": x_iso,
                            "typeName": f"{prov_label} · {iso_label}",
                            "model": x_model,
                            "background": True,
                            "status": "completed",
                            "lastAction": "已完成",
                            "hasWorkflow": bool(xsub_id),
                            "taskTitle": current_task,
                            "turnIndex": turn_index,
                            "spawnedAt": ts,
                            **({"promptPreview": x_prompt} if x_prompt else {}),
                        }
                        spawned.append(item_ref)
                        if tid:
                            spawned_tool_meta[tid] = item_ref
                        continue
                    if bname not in ("Agent", "Task"):
                        continue
                    matched = subs_by_tool.get(tid)
                    s_name = str(inp.get("name") or inp.get("description") or "").strip()[:120]
                    s_type = str(inp.get("subagent_type") or "subagent")[:60]
                    s_model = str(inp.get("model") or "")[:80]
                    s_prompt = str(inp.get("prompt") or "").strip()[:480]
                    if matched is not None:
                        if current_task and not matched.get("taskTitle"):
                            matched["taskTitle"] = current_task
                        if turn_index and not matched.get("turnIndex"):
                            matched["turnIndex"] = turn_index
                        if ts and not matched.get("spawnedAt"):
                            matched["spawnedAt"] = ts
                        item_ref = dict(matched)
                        if s_name and item_ref.get("role", "").startswith("Subagent "):
                            item_ref["role"] = s_name
                        if s_prompt:
                            item_ref["promptPreview"] = s_prompt
                        spawned.append(item_ref)
                        if tid:
                            spawned_tool_meta[tid] = item_ref
                    elif tid and tid not in failed_tool_use_ids and tid in succeeded_tool_use_ids:
                        item_ref = {
                            "id": tid,
                            "toolUseId": tid,
                            "role": s_name or "Subagent",
                            "typeName": s_type,
                            "model": s_model,
                            "background": bool(inp.get("run_in_background", True)),
                            "status": "completed",
                            "lastAction": "已完成",
                            "hasWorkflow": False,
                            "taskTitle": current_task,
                            "turnIndex": turn_index,
                            "spawnedAt": ts,
                            **({"promptPreview": s_prompt} if s_prompt else {}),
                        }
                        spawned.append(item_ref)
                        spawned_tool_meta[tid] = item_ref
                spawn_outbound = [m for m in outbound_msgs if m.get("interactionKind") == "spawn"]
                other_outbound = [m for m in outbound_msgs if m.get("interactionKind") != "spawn"]
                messages.extend(spawn_outbound)
                if spawned:
                    if messages and messages[-1].get("role") == "subagent_group" and messages[-1].get("turnIndex") == turn_index:
                        existing_ids = {s.get("toolUseId") or s.get("id") for s in messages[-1]["subagents"]}
                        for sp in spawned:
                            k = sp.get("toolUseId") or sp.get("id")
                            if k not in existing_ids:
                                messages[-1]["subagents"].append(sp)
                                existing_ids.add(k)
                    else:
                        first_sub_key = spawned[0].get("toolUseId") or spawned[0].get("id") or str(turn_index)
                        messages.append({
                            "id": stable_msg_id("subgrp", first_sub_key, ts or "", current_task),
                            "role": "subagent_group",
                            "text": "",
                            "taskTitle": current_task,
                            "turnIndex": turn_index,
                            "subagents": spawned,
                            **({"createdAt": ts} if ts else {}),
                        })
                messages.extend(other_outbound)
    try:
        st = os.stat(filename)
        dialogue_version = f"{st.st_mtime_ns}:{st.st_size}"
    except OSError:
        dialogue_version = ""
    payload = {
        "messages": messages[-120:],
        "limited": os.path.getsize(filename) > max_tail or len(messages) > 120,
        **({"version": dialogue_version} if dialogue_version else {}),
    }
    if provider == "claude":
        payload["subagents"] = list(reversed(subs))
        payload["totalSubagents"] = total_subs
        tmux_ttys = collect_tmux_ttys()
        ext_lock = detect_claude_external_locks(tmux_ttys, target_sid=session_id).get(session_id)
        payload["externalLock"] = ext_lock
        payload["scopeRun"] = detect_scope_active_runs("claude", session_id).get(("claude", session_id))
    print(json.dumps(payload, ensure_ascii=False))
else:
    cache_file = Path.home() / ".cache" / "scope" / "session-catalog-v1.json"
    try:
        cache = json.loads(cache_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        cache = {}
    entries, errors, next_cache = [], [], {}
    now_ts = time.time()
    tmux_ttys = collect_tmux_ttys()
    claude_locks = detect_claude_external_locks(tmux_ttys)
    agy_locks = detect_agy_external_locks(tmux_ttys)
    scope_runs = detect_scope_active_runs()
    subagent_markers = detect_scope_subagent_markers()
    for provider in ("codex", "claude"):
        for filename in glob.iglob(os.path.join(roots[provider], "**", "*.jsonl"), recursive=True):
            if provider == "claude" and "subagents" in Path(filename).parts:
                continue  # Child transcripts share the parent sessionId; they are not resumable sessions.
            try:
                stat = os.stat(filename)
                sub_dir = Path(filename).with_suffix("") / "subagents" if provider == "claude" else None
                sub_mtime = os.stat(sub_dir).st_mtime if sub_dir and sub_dir.is_dir() else 0
                recent = (now_ts - max(stat.st_mtime, sub_mtime)) < 600
                stamp = [5, stat.st_mtime_ns, stat.st_size]
                saved = cache.get(filename)
                item = dict(saved["item"]) if saved and saved.get("stamp") == stamp else metadata(provider, filename)
                next_cache[filename] = {"stamp": stamp, "item": item}
                if provider == "codex" and item.get("isCodexSubagent"):
                    continue
                if provider == "claude":
                    if recent and sub_dir and sub_dir.is_dir():
                        sub_list, _ = claude_subagents(filename, now_ts, limit=32)
                        active = sum(1 for sub in sub_list if sub["status"] == "working")
                        if active > 0:
                            item = {**item, "activeSubagents": active}
                    ext = claude_locks.get(item.get("sessionId"))
                    if ext:
                        item = {**item, "externalLock": ext}
                    sr = scope_runs.get(("claude", item.get("sessionId")))
                    if sr:
                        item = {
                            **item,
                            "scopeRun": sr,
                            "updatedAt": max(_updated_at_ms(item.get("updatedAt")), sr.get("updatedAt", 0)),
                            **({"activeSubagents": max(item.get("activeSubagents", 0), sr.get("activeSubagents", 0))} if sr.get("activeSubagents", 0) > 0 else {}),
                        }
                entries.append(item)
            except (OSError, ValueError, TypeError) as error:
                errors.append(f"{provider}: {type(error).__name__}")
    labels = codex_labels()
    for item in entries:
        if item["provider"] != "codex":
            continue
        label = labels.get(item["sessionId"], {})
        item["title"] = (label.get("name") or label.get("title") or item["title"])[:160]
        item["cwd"] = _normalize_cwd(label.get("cwd") or item["cwd"])
        item["model"] = label.get("model") or item["model"]
    seen_agy_sids = set()
    try:
        for agy_item in agy_entries():
            if agy_item.get("sessionId"):
                seen_agy_sids.add(agy_item["sessionId"])
            ext = agy_locks.get(agy_item.get("sessionId"))
            if ext:
                agy_item["externalLock"] = ext
            sr = scope_runs.get(("antigravity", agy_item.get("sessionId")))
            if sr:
                agy_item["scopeRun"] = sr
                if sr.get("activeSubagents", 0) > agy_item.get("activeSubagents", 0):
                    agy_item["activeSubagents"] = sr["activeSubagents"]
                if sr.get("updatedAt", 0) > _updated_at_ms(agy_item.get("updatedAt")):
                    agy_item["updatedAt"] = sr["updatedAt"]
            entries.append(agy_item)
    except (sqlite3.Error, ValueError, TypeError) as error:
        errors.append("antigravity: " + str(error))
    try:
        for g_item in gemini_cli_entries():
            if g_item.get("sessionId") in seen_agy_sids:
                continue
            sr = scope_runs.get(("antigravity", g_item.get("sessionId")))
            if sr:
                g_item["scopeRun"] = sr
                if sr.get("updatedAt", 0) > _updated_at_ms(g_item.get("updatedAt")):
                    g_item["updatedAt"] = sr["updatedAt"]
            entries.append(g_item)
    except (OSError, ValueError, TypeError) as error:
        errors.append("gemini_cli: " + str(error))
    for item in entries:
        sub_marker = subagent_markers.get((item.get("provider"), item.get("sessionId")))
        if sub_marker:
            item["subagentOf"] = sub_marker
        else:
            inferred_sub = _infer_cross_model_subagent_from_text(
                item.get("title"),
                item.get("preview"),
                cwd=item.get("cwd"),
            )
            if inferred_sub:
                item["subagentOf"] = inferred_sub
        if item["provider"] in ("claude", "antigravity"):
            try:
                state = json.loads((Path.home() / ".local/state/scope" / (item["provider"] + "-sessions") / (item["sessionId"] + ".json")).read_text())
                item["phase"] = state.get("phase", "active")
            except FileNotFoundError:
                item["phase"] = "active"
    try:
        cache_file.parent.mkdir(parents=True, exist_ok=True)
        temporary = cache_file.with_suffix(f".{os.getpid()}.tmp")
        temporary.write_text(json.dumps(next_cache, ensure_ascii=False), encoding="utf-8")
        os.chmod(temporary, 0o600)
        os.replace(temporary, cache_file)
    except OSError:
        pass
    print(json.dumps({"entries": entries, "errors": list(dict.fromkeys(errors)), "roots": roots}, ensure_ascii=False))
