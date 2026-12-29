import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { assertOutboundSafe, localIdentifiers, scanOutbound } from "./egress-guard.mjs";
import { preparePeerTerminal } from "./federation.mjs";

/**
 * Command-line access to a peer host's web terminal, reusing the peer
 * gateway's own `/terminal` relay (no SSH keys are exchanged). Policy and the
 * egress guard are the same as for the workbench terminal.
 */

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\r/g;

export function stripAnsi(text) {
  return String(text).replace(ANSI, "");
}

export function terminalUrl(peer, query) {
  const url = new URL("/scope-api/terminal", peer.baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  return url;
}

function openTerminal(peer, cookie, target, { identifiers, headers = {}, createWebSocket }) {
  const prepared = preparePeerTerminal(peer, target, { identifiers });
  const socket = createWebSocket(terminalUrl(peer, prepared.query), {
    headers: { ...(headers || {}), Cookie: `scope_private=${cookie}` },
    followRedirects: false,
    handshakeTimeout: 20_000,
    perMessageDeflate: false,
  });
  return { socket, prepared };
}

/**
 * Builds the line typed into the remote shell. Markers are split with
 * adjacent quotes so the shell's echo of the typed line never matches them;
 * only the executed `printf` output does.
 */
export function wrapCommand(command, nonce) {
  return (
    `printf '%s\\n' "__SCOPE_""BEGIN_${nonce}"; ${command}\n` +
    `printf '%s_%s\\n' "__SCOPE_""END_${nonce}" "$?"\r`
  );
}

export function parseWrappedOutput(raw, nonce) {
  const text = stripAnsi(raw);
  const begin = text.indexOf(`__SCOPE_BEGIN_${nonce}\n`);
  const endMatch = new RegExp(`__SCOPE_END_${nonce}_(\\d+)`).exec(text);
  if (begin < 0 || !endMatch) return null;
  const body = text.slice(begin + `__SCOPE_BEGIN_${nonce}\n`.length, endMatch.index);
  // Drop the shell's echo of the second typed line and the trailing prompt.
  const lines = body.split("\n");
  const cleaned = lines.filter((line) => !line.includes(`"__SCOPE_""END_${nonce}"`));
  return { output: cleaned.join("\n").replace(/\n$/, ""), exitCode: Number(endMatch[1]) };
}

/** Runs one command on a peer host through its web terminal. */
export function execOnPeer(
  peer,
  cookie,
  { host, cwd, command, timeoutMs = 120_000 },
  {
    identifiers,
    headers = {},
    createWebSocket = (url, options) => new WebSocket(url, options),
  } = {},
) {
  const effectiveIds = peer?.sameOwner ? [] : (identifiers ?? localIdentifiers());
  assertOutboundSafe(command, { denylist: peer.denylist, allowIps: peer.allowIps, identifiers: effectiveIds });
  const nonce = randomBytes(6).toString("hex");
  const { socket } = openTerminal(peer, cookie, { host, cwd, cols: 400, rows: 50 }, { identifiers: effectiveIds, headers, createWebSocket });
  return new Promise((resolve, reject) => {
    let raw = "";
    let sent = false;
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (socket.readyState === WebSocket.OPEN) {
        try {
          socket.send(JSON.stringify({ type: "input", data: "exit\r" }));
        } catch {
          /* closing anyway */
        }
      }
      socket.close();
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(
      () => finish(Object.assign(new Error(`peer 命令超时（${Math.round(timeoutMs / 1000)} 秒）`), { output: stripAnsi(raw) })),
      timeoutMs,
    );
    socket.on("unexpected-response", (_request, response) =>
      finish(new Error(`peer 拒绝终端连接（HTTP ${response.statusCode}）`)),
    );
    socket.on("error", (error) => finish(new Error(`peer 终端连接失败：${error.message}`)));
    socket.on("close", () => {
      const parsed = parseWrappedOutput(raw, nonce);
      if (parsed) finish(null, parsed);
      else finish(Object.assign(new Error("peer 终端在命令完成前关闭"), { output: stripAnsi(raw) }));
    });
    socket.on("message", (payload) => {
      let message;
      try {
        message = JSON.parse(payload.toString("utf8"));
      } catch {
        return;
      }
      if (message.type === "status" && message.status === "connected" && !sent) {
        sent = true;
        socket.send(JSON.stringify({ type: "input", data: wrapCommand(command, nonce) }));
      } else if (message.type === "output") {
        raw += message.data;
        const parsed = parseWrappedOutput(raw, nonce);
        if (parsed) finish(null, parsed);
      } else if (message.type === "error") {
        raw += `\n[peer] ${message.message}\n`;
      } else if (message.type === "exit" && !parseWrappedOutput(raw, nonce)) {
        finish(Object.assign(new Error(`peer 终端退出（code ${message.code}）`), { output: stripAnsi(raw) }));
      }
    });
  });
}

/** Interactive terminal bound to the current TTY. Resolves on disconnect. */
export function shellOnPeer(
  peer,
  cookie,
  { host, cwd, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr },
  {
    identifiers,
    headers = {},
    createWebSocket = (url, options) => new WebSocket(url, options),
  } = {},
) {
  const effectiveIds = peer?.sameOwner ? [] : (identifiers ?? localIdentifiers());
  const { socket } = openTerminal(
    peer,
    cookie,
    { host, cwd, cols: stdout.columns || 120, rows: stdout.rows || 32 },
    { identifiers: effectiveIds, headers, createWebSocket },
  );
  const guard = { denylist: peer.denylist, allowIps: peer.allowIps, identifiers: effectiveIds };
  return new Promise((resolve) => {
    let recent = "";
    const restore = () => {
      stdin.off?.("data", onInput);
      if (stdin.isTTY) stdin.setRawMode?.(false);
      stdin.pause?.();
    };
    const onInput = (chunk) => {
      const data = chunk.toString("utf8");
      if (data === "\x1d") {
        // Ctrl-] disconnects locally, like telnet.
        socket.close();
        return;
      }
      const reasons = scanOutbound(recent + data, guard);
      if (reasons.length) {
        if (recent) socket.send(JSON.stringify({ type: "input", data: "\x15" }));
        recent = "";
        stderr.write(`\r\n[SCOPE] 输入包含敏感信息，已拦截并清空当前行：${reasons.join("；")}\r\n`);
        return;
      }
      socket.send(JSON.stringify({ type: "input", data }));
      const combined = recent + data;
      const lineStart = Math.max(combined.lastIndexOf("\r"), combined.lastIndexOf("\n")) + 1;
      recent = combined.slice(lineStart).slice(-256);
    };
    socket.on("open", () => {
      if (stdin.isTTY) stdin.setRawMode?.(true);
      stdin.resume?.();
      stdin.on("data", onInput);
      stderr.write("[SCOPE] 已连接 peer 终端；Ctrl-] 断开\r\n");
    });
    socket.on("message", (payload) => {
      try {
        const message = JSON.parse(payload.toString("utf8"));
        if (message.type === "output") stdout.write(message.data);
        else if (message.type === "error") stderr.write(`\r\n[peer] ${message.message}\r\n`);
      } catch {
        /* ignore malformed frames */
      }
    });
    socket.on("unexpected-response", (_request, response) => {
      stderr.write(`peer 拒绝终端连接（HTTP ${response.statusCode}）\n`);
    });
    socket.on("error", (error) => stderr.write(`peer 终端连接失败：${error.message}\n`));
    socket.on("close", () => {
      restore();
      resolve();
    });
  });
}
