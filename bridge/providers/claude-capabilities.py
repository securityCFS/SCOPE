"""Query CLI initialization metadata only; never send a user turn or export account data."""
import json
import os
import queue
import selectors
import subprocess
import sys
import tempfile
import threading
import time

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

raw_exe = sys.argv[1]
base_argv = json.loads(raw_exe) if raw_exe.startswith("[") else [raw_exe]

with tempfile.TemporaryDirectory(prefix="scope-claude-probe-") as cwd:
    popen_kw = {
        "cwd": cwd,
        "stdin": subprocess.PIPE,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.DEVNULL,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
    }
    if os.name == "nt":
        popen_kw["creationflags"] = 0x08000000
    child = subprocess.Popen(
        [*base_argv, "-p", "--input-format", "stream-json", "--output-format",
         "stream-json", "--verbose", "--no-session-persistence"],
        **popen_kw,
    )
    try:
        child.stdin.write(json.dumps({"type": "control_request", "request_id": "scope-models",
                                     "request": {"subtype": "initialize", "hooks": {}}}) + "\n")
        child.stdin.flush()
        deadline = time.monotonic() + 20
        found = False
        if os.name == "nt":
            lines_q = queue.Queue()
            def _pump():
                try:
                    for ln in child.stdout:
                        lines_q.put(ln)
                except Exception:
                    pass
                finally:
                    lines_q.put(None)
            threading.Thread(target=_pump, daemon=True).start()
            while time.monotonic() < deadline:
                try:
                    line = lines_q.get(timeout=0.5)
                except queue.Empty:
                    if child.poll() is not None:
                        break
                    continue
                if line is None:
                    break
                try:
                    value = json.loads(line)
                except ValueError:
                    continue
                if value.get("type") != "control_response":
                    continue
                response = value.get("response", {}).get("response", {})
                models = []
                for model in response.get("models", []):
                    models.append({"id": model.get("value"), "label": model.get("displayName"),
                                   "resolvedModel": model.get("resolvedModel"),
                                   "efforts": model.get("supportedEffortLevels", []) if model.get("supportsEffort") else [],
                                   "supportsAutoMode": model.get("supportsAutoMode") is True})
                if models:
                    print(json.dumps({"models": models, "version": response.get("claude_code_version")}))
                    found = True
                break
        else:
            selector = selectors.DefaultSelector()
            selector.register(child.stdout, selectors.EVENT_READ)
            while time.monotonic() < deadline:
                if not selector.select(1):
                    continue
                line = child.stdout.readline()
                if not line:
                    break
                try:
                    value = json.loads(line)
                except ValueError:
                    continue
                if value.get("type") != "control_response":
                    continue
                response = value.get("response", {}).get("response", {})
                models = []
                for model in response.get("models", []):
                    models.append({"id": model.get("value"), "label": model.get("displayName"),
                                   "resolvedModel": model.get("resolvedModel"),
                                   "efforts": model.get("supportedEffortLevels", []) if model.get("supportsEffort") else [],
                                   "supportsAutoMode": model.get("supportsAutoMode") is True})
                if models:
                    print(json.dumps({"models": models, "version": response.get("claude_code_version")}))
                    found = True
                break
        if not found:
            raise RuntimeError("Claude CLI did not return model capabilities; check version and login")
    finally:
        child.terminate()
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
