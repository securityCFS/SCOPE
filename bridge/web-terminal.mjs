function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\"'\"'`)}'`;
}

export function terminalDimension(value, fallback, maximum) {
  const numeric = Math.floor(Number(value));
  return Number.isFinite(numeric)
    ? Math.max(2, Math.min(maximum, numeric))
    : fallback;
}

export function buildRemoteTerminalCommand({
  cwd,
  tmuxSession = "",
  cols = 100,
  rows = 28,
}) {
  // When `ssh -tt` runs without a local TTY (e.g. piped stdio on Windows),
  // OpenSSH sends a zeroed termios struct (-echo, -icanon, -opost, intr=<undef>),
  // making typed characters invisible and disabling Ctrl+C/Backspace. Reset to
  // sane interactive defaults + UTF-8 mode before applying dimensions.
  const size = [
    "stty sane 2>/dev/null || true;",
    "stty iutf8 2>/dev/null || true;",
    `stty rows ${terminalDimension(rows, 28, 200)} cols ${terminalDimension(cols, 100, 400)} 2>/dev/null || true;`,
  ].join(" ");
  if (tmuxSession) {
    return `${size} exec tmux attach-session -t ${shellQuote(tmuxSession)}`;
  }
  const changeDirectory = cwd ? `cd -- ${shellQuote(cwd)} || exit $?;` : "";
  return [
    size,
    changeDirectory,
    'if [ -n "$SHELL" ] && [ -x "$SHELL" ]; then exec "$SHELL" -l; fi;',
    "exec /bin/sh -l",
  ]
    .filter(Boolean)
    .join(" ");
}

export const POSIX_PTY_RUNNER = String.raw`
import errno
import fcntl
import os
import pty
import pwd
import select
import signal
import struct
import sys
import termios

rows = max(2, min(200, int(sys.argv[1])))
cols = max(2, min(400, int(sys.argv[2])))
cwd = sys.argv[3]
ctrl_fd = int(sys.argv[4]) if len(sys.argv) > 4 and sys.argv[4].isdigit() else -1
resolve_login_shell = len(sys.argv) > 5 and sys.argv[5] == "1"
cmd = sys.argv[6:]

if not cmd:
    sys.stderr.write("missing command\n")
    raise SystemExit(2)

master_fd, slave_fd = pty.openpty()

def set_winsize(fd, r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except OSError:
        pass

set_winsize(slave_fd, rows, cols)
try:
    attrs = termios.tcgetattr(slave_fd)
    if hasattr(termios, "IUTF8"):
        attrs[0] |= termios.IUTF8
    termios.tcsetattr(slave_fd, termios.TCSANOW, attrs)
except OSError:
    pass

env = os.environ.copy()
if resolve_login_shell:
    try:
        pw_shell = pwd.getpwuid(os.getuid()).pw_shell
        if pw_shell and os.path.isfile(pw_shell) and os.access(pw_shell, os.X_OK):
            env["SHELL"] = pw_shell
    except Exception:
        pass

pid = os.fork()
if pid == 0:
    try:
        os.close(master_fd)
        if ctrl_fd >= 0:
            try:
                os.close(ctrl_fd)
            except OSError:
                pass
        os.setsid()
        try:
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        except OSError:
            pass
        os.dup2(slave_fd, 0)
        os.dup2(slave_fd, 1)
        os.dup2(slave_fd, 2)
        if slave_fd > 2:
            os.close(slave_fd)
        if cwd:
            os.chdir(cwd)
        elif resolve_login_shell:
            home = env.get("HOME") or os.path.expanduser("~")
            if home and os.path.isdir(home):
                os.chdir(home)
        os.execvpe(cmd[0], cmd, env)
    except Exception as exc:
        os.write(2, f"PTY exec failed: {exc}\r\n".encode("utf-8", "replace"))
        os._exit(127)

os.close(slave_fd)
stopping = False

def shutdown_child(_signum=None, _frame=None):
    global stopping
    stopping = True
    try:
        os.killpg(pid, signal.SIGHUP)
    except OSError:
        pass

signal.signal(signal.SIGTERM, shutdown_child)
signal.signal(signal.SIGHUP, shutdown_child)
signal.signal(signal.SIGINT, shutdown_child)

def write_all(fd, data):
    view = memoryview(data)
    written = 0
    while written < len(view):
        try:
            n = os.write(fd, view[written:])
            if n <= 0:
                return False
            written += n
        except OSError as exc:
            if exc.errno in (errno.EINTR, errno.EAGAIN):
                continue
            return False
    return True

stdin_open = True
ctrl_open = ctrl_fd >= 0
ctrl_buf = b""

try:
    while not stopping:
        watch = [master_fd]
        if stdin_open:
            watch.append(0)
        if ctrl_open:
            watch.append(ctrl_fd)
        try:
            readable, _, _ = select.select(watch, [], [], 0.25)
        except (OSError, ValueError):
            if stopping:
                break
            continue
        if master_fd in readable:
            try:
                chunk = os.read(master_fd, 16384)
            except OSError as exc:
                if exc.errno == errno.EIO:
                    break
                if exc.errno in (errno.EINTR, errno.EAGAIN):
                    continue
                break
            if not chunk:
                break
            if not write_all(1, chunk):
                shutdown_child()
                break
        if stdin_open and 0 in readable:
            try:
                data = os.read(0, 16384)
            except OSError:
                data = b""
            if not data:
                stdin_open = False
                shutdown_child()
                break
            if not write_all(master_fd, data):
                break
        if ctrl_open and ctrl_fd in readable:
            try:
                cdata = os.read(ctrl_fd, 1024)
            except OSError:
                cdata = b""
            if not cdata:
                ctrl_open = False
            else:
                ctrl_buf += cdata
                while b"\n" in ctrl_buf:
                    line, ctrl_buf = ctrl_buf.split(b"\n", 1)
                    parts = line.strip().split()
                    if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                        nr = max(2, min(200, int(parts[0])))
                        nc = max(2, min(400, int(parts[1])))
                        set_winsize(master_fd, nr, nc)
                        try:
                            os.killpg(pid, signal.SIGWINCH)
                        except OSError:
                            pass
        if not readable:
            try:
                done_pid, status = os.waitpid(pid, os.WNOHANG)
                if done_pid == pid:
                    raise SystemExit(os.waitstatus_to_exitcode(status))
            except ChildProcessError:
                raise SystemExit(0)
finally:
    try:
        os.close(master_fd)
    except OSError:
        pass
    if ctrl_fd >= 0:
        try:
            os.close(ctrl_fd)
        except OSError:
            pass

try:
    _, status = os.waitpid(pid, 0)
    raise SystemExit(os.waitstatus_to_exitcode(status))
except ChildProcessError:
    raise SystemExit(0)
`;

export function posixPtyRunnerArguments({
  rows = 28,
  cols = 100,
  cwd = "",
  controlFd = 3,
  resolveLoginShell = false,
  commandArgs,
}) {
  return [
    "-u",
    "-c",
    POSIX_PTY_RUNNER,
    String(terminalDimension(rows, 28, 200)),
    String(terminalDimension(cols, 100, 400)),
    String(cwd || ""),
    String(controlFd),
    resolveLoginShell ? "1" : "0",
    ...commandArgs,
  ];
}

export function sshTerminalArguments({ host, command, timeoutSeconds = 7 }) {
  return [
    "-tt",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectionAttempts=1",
    "-o",
    `ConnectTimeout=${Math.max(2, Math.ceil(Number(timeoutSeconds) || 7))}`,
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "--",
    host,
    command,
  ];
}
