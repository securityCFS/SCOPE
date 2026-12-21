import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import test from "node:test";
import { WebSocket } from "ws";
import { LOCAL_HOST } from "../lib/execution-host.js";
import { attachTerminalGateway } from "../bridge/terminal-gateway.mjs";
import {
  buildRemoteTerminalCommand,
  posixPtyRunnerArguments,
  sshTerminalArguments,
  terminalDimension,
} from "../bridge/web-terminal.mjs";

test("web terminal starts the remote login shell in the selected directory with sane termios", () => {
  const command = buildRemoteTerminalCommand({
    cwd: "/data/researcher's run",
    cols: 132,
    rows: 41,
  });
  assert.match(command, /stty sane/);
  assert.match(command, /stty iutf8/);
  assert.match(command, /stty rows 41 cols 132/);
  assert.match(command, /cd -- '\/data\/researcher'"'"'s run'/);
  assert.match(command, /exec "\$SHELL" -l/);
  assert.doesNotMatch(command, /bashrc|zshrc|kill|pkill/);
});

test("web terminal attaches an exact tmux target without terminating it", () => {
  const command = buildRemoteTerminalCommand({
    tmuxSession: "=scope-lab's-run",
  });
  assert.match(command, /stty sane/);
  assert.match(command, /exec tmux attach-session -t '=scope-lab'"'"'s-run'/);
  assert.doesNotMatch(command, /kill-session|kill-server|pkill/);
});

test("web terminal SSH arguments force a PTY and keep the connection alive", () => {
  const arguments_ = sshTerminalArguments({
    host: "gpu-box",
    command: "exec /bin/sh -l",
    timeoutSeconds: 9,
  });
  assert.deepEqual(arguments_.slice(0, 3), ["-tt", "-o", "BatchMode=yes"]);
  assert.ok(arguments_.includes("StrictHostKeyChecking=yes"));
  assert.ok(arguments_.includes("ConnectTimeout=9"));
  assert.ok(arguments_.includes("ServerAliveInterval=15"));
  assert.deepEqual(arguments_.slice(-3), ["--", "gpu-box", "exec /bin/sh -l"]);
});

test("terminal dimensions are clamped to safe bounds", () => {
  assert.equal(terminalDimension("0", 28, 200), 2);
  assert.equal(terminalDimension("999", 28, 200), 200);
  assert.equal(terminalDimension("nope", 28, 200), 28);
});

test("posixPtyRunnerArguments formats bounded dimensions, control fd, and command", () => {
  const args = posixPtyRunnerArguments({
    rows: 32,
    cols: 120,
    cwd: "/home/demo",
    controlFd: 3,
    resolveLoginShell: true,
    commandArgs: ["/bin/sh", "-c", "exec /bin/sh -l"],
  });
  assert.equal(args[0], "-u");
  assert.equal(args[1], "-c");
  assert.equal(args[3], "32");
  assert.equal(args[4], "120");
  assert.equal(args[5], "/home/demo");
  assert.equal(args[6], "3");
  assert.equal(args[7], "1");
  assert.deepEqual(args.slice(8), ["/bin/sh", "-c", "exec /bin/sh -l"]);
});

test("terminal gateway handles @local cleanly (real PTY + resize on POSIX, clear notice on Windows)", async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  attachTerminalGateway({
    server,
    host: "127.0.0.1",
    trustedOrigins: new Set(),
    getSnapshot: () => ({ hosts: [{ alias: LOCAL_HOST, reachable: true }] }),
    sshTimeoutMs: 5_000,
    auditLifecycle: () => {},
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  t.after(() => server.close());

  const query = new URLSearchParams({
    host: LOCAL_HOST,
    cwd: os.tmpdir(),
    mode: "shell",
    cols: "90",
    rows: "30",
  });
  const socket = new WebSocket(`ws://127.0.0.1:${port}/terminal?${query}`);
  const messages = [];
  let output = "";

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`terminal test timeout; output=${JSON.stringify(output)}`));
    }, 10_000);
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      messages.push(msg);
      if (msg.type === "output") output += msg.data;
      if (process.platform !== "win32" && msg.type === "status" && msg.status === "connected") {
        setTimeout(() => {
          socket.send(JSON.stringify({ type: "resize", cols: 111, rows: 37 }));
          socket.send(JSON.stringify({ type: "input", data: "echo SCOPE_LOCAL_PTY_OK; stty size; exit\r" }));
        }, 250);
      }
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });

  if (process.platform === "win32") {
    const errMsg = messages.find((m) => m.type === "error");
    assert.ok(errMsg, `expected clear Windows local notice, got ${JSON.stringify(messages)}`);
    assert.match(errMsg.message, /本机 Windows 暂不支持网页 PTY 终端/);
  } else {
    assert.match(output, /echo SCOPE_LOCAL_PTY_OK/, "typed input must echo in @local PTY");
    assert.match(output, /SCOPE_LOCAL_PTY_OK/);
    assert.match(output, /37 111/, "live resize control pipe must update PTY winsize");
    const exitMsg = messages.find((m) => m.type === "exit");
    assert.equal(exitMsg?.code, 0);
  }
});
