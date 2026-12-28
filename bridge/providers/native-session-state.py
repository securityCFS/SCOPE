"""Reversible SCOPE visibility state; never move/delete native agent history."""
import base64
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import zlib

raw_arg = sys.argv[1]
config = json.loads(
    zlib.decompress(base64.urlsafe_b64decode(raw_arg[2:] + "==="))
    if raw_arg.startswith("z:")
    else base64.urlsafe_b64decode(raw_arg + "===")
)
provider = config.get("provider", "claude")
if provider not in ("claude", "antigravity"):
    raise ValueError("Unsupported provider")
label = "Claude" if provider == "claude" else "Antigravity"
sid = config.get("sessionId", "")
if not re.fullmatch(r"[a-fA-F0-9-]{36}", sid):
    raise ValueError("Invalid native session ID")
root = Path.home() / ".local/state/scope" / (provider + "-sessions")
root.mkdir(parents=True, exist_ok=True, mode=0o700)
lock = (root / (sid + ".lock")).open("a")
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    raise RuntimeError("此 Agent 会话正在被 SCOPE 使用，请等待本轮结束")
filename = root / (sid + ".json")
state = json.loads(filename.read_text()) if filename.exists() else {"sessionId": sid, "phase": "active"}

def agy_dir(profile):
    if not profile:
        return Path.home() / ".gemini/antigravity-cli"
    if not re.fullmatch(r"[a-zA-Z0-9._-]{1,64}", profile) or profile in (".", ".."):
        raise ValueError("无效的 Antigravity 账号配置名")
    return Path.home() / ".agy-profiles" / profile / ".gemini/antigravity-cli"

def active_writer():
    if provider == "antigravity":
        # Probe native presence locks; stale files alone do not mean active.
        agy_base = agy_dir(config.get("agyProfile", ""))
        native_lock = agy_base / "presence" / (sid + ".lock")
        if native_lock.exists():
            with native_lock.open("r") as presence:
                try:
                    fcntl.flock(presence, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return "native presence lock"
                finally:
                    fcntl.flock(presence, fcntl.LOCK_UN)
        for entry in Path("/proc").glob("[0-9]*/cmdline"):
            try:
                args = entry.read_bytes().decode(errors="replace").split("\0")
                if any(Path(a).name == "agy" or "antigravity" in a for a in args[:2]):
                    if sid in args:
                        return entry.parent.name
                    # A native session started without --conversation still
                    # owns its presence file, even on CLIs that do not use flock.
                    for fd in (entry.parent / "fd").iterdir():
                        try:
                            if os.readlink(fd) == str(native_lock):
                                return entry.parent.name
                        except OSError:
                            continue
            except (FileNotFoundError, ProcessLookupError, PermissionError):
                continue
        return None
    registry = Path(os.environ.get("CLAUDE_CONFIG_DIR", str(Path.home() / ".claude"))) / "sessions"
    for entry in registry.glob("*.json"):
        try:
            record = json.loads(entry.read_text())
            if record.get("sessionId") != sid:
                continue
            pid = int(record["pid"])
            if pid <= 0:
                continue
            os.kill(pid, 0)
            # Reject conservatively on a live registered PID; never signal it.
            return pid
        except (FileNotFoundError, ProcessLookupError, ValueError, KeyError):
            continue
    # Older CLIs can lack registry files. Check explicit --resume/--session-id arguments.
    for entry in Path("/proc").glob("[0-9]*/cmdline"):
        try:
            args = entry.read_bytes().decode(errors="replace").split("\0")
            if sid in args and any("claude" in a for a in args[:2]):
                return int(entry.parent.name)
        except (FileNotFoundError, ProcessLookupError):
            continue
    return None

action = config["action"]
if action != "status":
    writer = active_writer()
    if writer:
        raise RuntimeError("%s 会话仍被远端终端或其他客户端使用（%s），请先正常退出该会话" % (label, writer))
if action == "run":
    if state["phase"] != "active":
        raise RuntimeError("会话已归档或在回收站，请先恢复")
    # This lock is held throughout the child turn, serializing SCOPE clients on the same host.
    sys.exit(subprocess.call(["bash", "-ic", config["command"]], stdin=subprocess.DEVNULL))
elif action in ("archive", "delete", "restore"):
    if action == "delete" and state["phase"] not in ("archived", "deleted"):
        raise RuntimeError("请先归档，再移入回收站")
    state.update(phase={"archive": "archived", "delete": "deleted", "restore": "active"}[action],
                 updatedAt=int(time.time() * 1000))
    temporary = filename.with_suffix(".tmp")
    temporary.write_text(json.dumps(state))
    temporary.replace(filename)
elif action not in ("status", "check"):
    raise ValueError("Unsupported action")
elif action == "check" and state["phase"] != "active":
    raise RuntimeError("会话已归档或在回收站，请先恢复")
elif action == "check" and provider == "antigravity" and "agyTargetProfile" in config:
    database = agy_dir(config.get("agyProfile", "")) / "conversations" / (sid + ".db")
    target = agy_dir(config["agyTargetProfile"])
    token = target / "antigravity-oauth-token-unified"
    if not token.is_file():
        token = target / "antigravity-oauth-token"
    if database.resolve() != database or not database.is_file() or not database.stat().st_size:
        raise RuntimeError("未找到原会话的 AGY CLI 数据库，无法换号续聊")
    if token.resolve() != token or not token.is_file():
        raise RuntimeError("目标 AGY 账号尚未登录或账号目录异常")
print(json.dumps(state))
