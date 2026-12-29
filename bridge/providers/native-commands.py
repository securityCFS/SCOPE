"""Discover session-scoped commands without sending a prompt. No account data exported."""
import json
import os
import queue
import selectors
import signal
import subprocess
import sys
import threading
import time

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

provider, raw_executable, cwd = sys.argv[1:4]
if provider != "claude":
    raise ValueError("Use the owned ACP session command catalog")
base_argv = json.loads(raw_executable) if raw_executable.startswith("[") else [raw_executable]
args = [*base_argv, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"]
popen_kw = {
    "cwd": cwd,
    "stdin": subprocess.PIPE,
    "stdout": subprocess.PIPE,
    "stderr": subprocess.DEVNULL,
}
if os.name == "nt":
    popen_kw["creationflags"] = 0x08000200
else:
    popen_kw["start_new_session"] = True
child = subprocess.Popen(args, **popen_kw)


def send(value):
    child.stdin.write((json.dumps(value) + "\n").encode())
    child.stdin.flush()


try:
    send({"type": "control_request", "request_id": "commands", "request": {"subtype": "initialize", "hooks": {}}})
    buffer, deadline, found = b"", time.monotonic() + 25, False
    if os.name == "nt":
        chunks_q = queue.Queue()
        def _pump():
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
        threading.Thread(target=_pump, daemon=True).start()
        while time.monotonic() < deadline and not found:
            try:
                chunk = chunks_q.get(timeout=0.5)
            except queue.Empty:
                if child.poll() is not None:
                    break
                continue
            if not chunk:
                break
            buffer += chunk
            if len(buffer) > 1000000:
                raise RuntimeError("Command catalog exceeds limit")
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                try:
                    value = json.loads(line)
                except ValueError:
                    continue
                if provider == "claude" and value.get("type") == "control_response":
                    response = value.get("response", {})
                    if response.get("subtype") == "error":
                        raise RuntimeError("Claude command discovery failed")
                    print(json.dumps({"commands": response.get("response", {}).get("commands", [])}))
                    found = True
                    break
    else:
        selector = selectors.DefaultSelector()
        selector.register(child.stdout, selectors.EVENT_READ)
        while time.monotonic() < deadline and not found:
            if not selector.select(.5):
                continue
            chunk = os.read(child.stdout.fileno(), 65536)
            if not chunk:
                break
            buffer += chunk
            if len(buffer) > 1000000:
                raise RuntimeError("Command catalog exceeds limit")
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                try:
                    value = json.loads(line)
                except ValueError:
                    continue
                if provider == "claude" and value.get("type") == "control_response":
                    response = value.get("response", {})
                    if response.get("subtype") == "error":
                        raise RuntimeError("Claude command discovery failed")
                    print(json.dumps({"commands": response.get("response", {}).get("commands", [])}))
                    found = True
                    break
    if not found:
        raise RuntimeError("Agent did not return command catalog")
finally:
    if child.poll() is None:
        if os.name == "nt":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(child.pid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
    try:
        child.wait(timeout=3)
    except subprocess.TimeoutExpired:
        if os.name == "nt":
            child.kill()
        else:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        child.wait()
