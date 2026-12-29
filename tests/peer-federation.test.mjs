import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { peekJsonBody, readJsonBody } from "../bridge/http.mjs";
import { scanOutbound } from "../bridge/peers/egress-guard.mjs";
import { WebSocket, WebSocketServer } from "ws";
import {
  createPeerFederation,
  mapPeerHost,
  preparePeerRequest,
  preparePeerTerminal,
} from "../bridge/peers/federation.mjs";
import { createPeerClient, gatewayCookieFrom, loginUrlFor } from "../bridge/peers/peer-client.mjs";
import {
  execOnPeer,
  parseWrappedOutput,
  stripAnsi,
  wrapCommand,
} from "../bridge/peers/peer-terminal-client.mjs";
import {
  createPeerStore,
  normalizePeer,
  parsePeerHost,
  peerHostAlias,
} from "../bridge/peers/peer-store.mjs";
import { createSshCommand } from "../bridge/transport/ssh-command.mjs";

const IDENTIFIERS = ["workstation-7", "alice", "/home/alice", "10.1.2.3"];

function peerConfig(overrides = {}) {
  return normalizePeer({
    id: "lab",
    baseUrl: "https://lab.example.ts.net",
    allowedHosts: ["gpu-1"],
    allowedCwdPrefixes: ["/data/guest"],
    ...overrides,
  });
}

test("peer host aliases round-trip and reject malformed values", () => {
  assert.equal(peerHostAlias("lab", "gpu-1"), "peer:lab/gpu-1");
  assert.deepEqual(parsePeerHost("peer:lab/gpu-1"), { peerId: "lab", alias: "gpu-1" });
  assert.equal(parsePeerHost("gpu-1"), null);
  assert.equal(parsePeerHost("peer:/gpu-1"), null);
  assert.equal(parsePeerHost("peer:LAB/gpu-1"), null);
  assert.equal(parsePeerHost("peer:lab/"), null);
});

test("hostLabel renders peer hosts readably", async () => {
  const { hostLabel, isPeerHost } = await import("../lib/execution-host.js");
  assert.equal(hostLabel("peer:lab/gpu-1"), "gpu-1 @lab");
  assert.equal(hostLabel("gpu-1"), "gpu-1");
  assert.equal(isPeerHost("peer:lab/gpu-1"), true);
  assert.equal(isPeerHost("@local"), false);
});

test("peer config requires https except on loopback and strips trailing paths", () => {
  assert.throws(() => normalizePeer({ id: "lab", baseUrl: "http://lab.example.com" }), /https/);
  assert.throws(() => normalizePeer({ id: "lab", baseUrl: "https://u:p@lab.example.com" }), /凭据/);
  assert.throws(() => normalizePeer({ id: "Lab!", baseUrl: "https://lab.example.com" }), /id/);
  assert.equal(normalizePeer({ id: "lab", baseUrl: "http://127.0.0.1:9/x" }).baseUrl, "http://127.0.0.1:9");
  assert.deepEqual(peerConfig().allowedCwdPrefixes, ["/data/guest/"]);
});

test("egress guard blocks local identifiers and secrets but allows ordinary prompts", () => {
  const scan = (text) => scanOutbound(text, { identifiers: IDENTIFIERS });
  assert.deepEqual(scan("train resnet50 on 4 GPUs, serve on 127.0.0.1:8000"), []);
  assert.ok(scan("copy from /home/alice/projects").length);
  assert.ok(scan("ssh WORKSTATION-7").length, "case-insensitive");
  assert.ok(scan("connect to 192.168.0.4").some((r) => r.startsWith("ip address")));
  assert.ok(scan("mail me at someone@example.com").includes("email address"));
  // Fixtures are assembled at runtime so the open-source leak scanner does not
  // flag this file.
  assert.ok(scan(`token ${["gh", "p_"].join("")}${"a".repeat(36)}`).includes("github token"));
  assert.ok(scan(`${"-".repeat(5)}BEGIN OPENSSH ${"PRIVATE"} KEY${"-".repeat(5)}`).includes("private key"));
  assert.ok(scanOutbound("x", { identifiers: [], denylist: ["x-secret"] }).length === 0);
  assert.ok(scanOutbound("my x-secret", { identifiers: [], denylist: ["x-secret"] }).length);
  // Reasons never echo the full sensitive value.
  assert.ok(scan("/home/alice").every((reason) => !reason.includes("/home/alice")));
});

test("mapPeerHost namespaces aliases, agent hosts and composite ids", () => {
  const mapped = mapPeerHost(peerConfig(), {
    alias: "gpu-1",
    reachable: true,
    agents: [{ id: "app-server:gpu-1:s1", host: "gpu-1", rollout: { id: "s1" } }],
    sessions: [{ id: "s1", host: "gpu-1" }],
  });
  assert.equal(mapped.alias, "peer:lab/gpu-1");
  assert.equal(mapped.agents[0].host, "peer:lab/gpu-1");
  assert.equal(mapped.agents[0].id, "app-server:peer:lab/gpu-1:s1");
  assert.equal(mapped.sessions[0].host, "peer:lab/gpu-1");
  assert.deepEqual(mapped.peer, { id: "lab", alias: "gpu-1", writable: true });
  const stale = mapPeerHost(peerConfig(), { alias: "gpu-2", reachable: true }, { stale: true, error: "down" });
  assert.equal(stale.reachable, false);
  assert.equal(stale.peer.writable, false);
});

test("preparePeerRequest enforces host, cwd, attachment and egress policy", () => {
  const peer = peerConfig();
  const opts = { identifiers: IDENTIFIERS };
  const ok = preparePeerRequest(peer, "/api/session/instruct", { host: "peer:lab/gpu-1", sessionId: "s1", prompt: "run eval" }, opts);
  assert.deepEqual(ok.body, { host: "gpu-1", sessionId: "s1", prompt: "run eval" });

  const status = (fn) => {
    try {
      fn();
    } catch (error) {
      return error.statusCode;
    }
    return 0;
  };
  assert.equal(status(() => preparePeerRequest(peer, "/api/session/instruct", { host: "peer:lab/gpu-2", prompt: "x" }, opts)), 403);
  // Reads are allowed on non-writable hosts.
  assert.equal(status(() => preparePeerRequest(peer, "/api/dialogue", { host: "peer:lab/gpu-2", sessionId: "s" }, opts)), 0);
  assert.equal(status(() => preparePeerRequest(peer, "/api/session/create", { host: "peer:lab/gpu-1", cwd: "/data/other", prompt: "x" }, opts)), 403);
  assert.equal(status(() => preparePeerRequest(peer, "/api/session/create", { host: "peer:lab/gpu-1", cwd: "/data/guestbook", prompt: "x" }, opts)), 403);
  assert.equal(status(() => preparePeerRequest(peer, "/api/session/create", { host: "peer:lab/gpu-1", cwd: "/data/guest/run1", prompt: "x" }, opts)), 0);
  assert.equal(status(() => preparePeerRequest(peer, "/api/session/create", { host: "peer:lab/gpu-1", cwd: "/data/guest", prompt: "x" }, opts)), 0);
  assert.equal(status(() => preparePeerRequest(peer, "/api/session/instruct", { host: "peer:lab/gpu-1", prompt: "x", attachments: [{}] }, opts)), 409);
  assert.equal(status(() => preparePeerRequest(peer, "/api/session/instruct", { host: "peer:lab/gpu-1", prompt: "scp /home/alice/x ." }, opts)), 422);
  assert.equal(status(() => preparePeerRequest(peer, "/api/session/model", { host: "peer:lab/gpu-1" }, opts)), 409);
  assert.equal(status(() => preparePeerRequest(peerConfig({ allowedCwdPrefixes: [] }), "/api/session/create", { host: "peer:lab/gpu-1", cwd: "/data/guest", prompt: "x" }, opts)), 403);
});

test("login helpers accept only the peer origin and extract the gateway cookie", () => {
  const peer = peerConfig();
  assert.throws(() => loginUrlFor(peer, "https://evil.example/?scope_login=abc"), /必须属于/);
  assert.throws(() => loginUrlFor(peer, "https://lab.example.ts.net/"), /登录码/);
  assert.equal(loginUrlFor(peer, "https://lab.example.ts.net/?scope_login=abc").origin, peer.baseUrl);
  assert.equal(gatewayCookieFrom(["other=1; Path=/", "scope_private=d.1.secret; HttpOnly"]), "d.1.secret");
  assert.equal(gatewayCookieFrom(["other=1"]), "");
});

test("peekJsonBody lets the normal handler read the same body", async () => {
  const request = Readable.from([Buffer.from('{"host":"gpu-1","prompt":"hi"}')]);
  const peeked = await peekJsonBody(request);
  assert.equal(await readJsonBody(request), peeked);
});

test("ssh transport refuses federated peer aliases without spawning ssh", async () => {
  let spawned = false;
  const run = createSshCommand({
    inventoryOperations: new Map(),
    operationCounts: new Map(),
    connectTimeoutMs: 1000,
    audit: () => {},
    spawn: () => {
      spawned = true;
      throw new Error("should not spawn");
    },
  });
  const result = await run("peer:lab/gpu-1", "true");
  assert.equal(result.code, 255);
  assert.equal(spawned, false);
});

async function fakePeerGateway() {
  const received = [];
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://x");
    if (url.searchParams.get("scope_login") === "good-code") {
      response.writeHead(303, { Location: "/", "Set-Cookie": "scope_private=d.dev.s3cret; HttpOnly; Path=/" });
      response.end();
      return;
    }
    if (request.headers.cookie !== "scope_private=d.dev.s3cret") {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end('{"code":"gateway_auth_required"}');
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    received.push({ method: request.method, path: url.pathname, body });
    response.writeHead(200, { "Content-Type": "application/json" });
    if (url.pathname === "/scope-api/api/snapshot") {
      response.end(JSON.stringify({
        hosts: [{ alias: "gpu-1", reachable: true, agents: [{ id: "app-server:gpu-1:s1", host: "gpu-1" }], sessions: [] }],
      }));
    } else {
      response.end(JSON.stringify({ ok: true, host: body?.host, sessionId: "s1" }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, received, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function fakeResponse() {
  return {
    status: 0,
    body: null,
  };
}

test("federation logs in, merges peer hosts and forwards guarded session actions", async (t) => {
  const peer = await fakePeerGateway();
  const stateDir = mkdtempSync(path.join(tmpdir(), "scope-peer-"));
  t.after(() => {
    peer.server.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const store = createPeerStore(stateDir);
  await store.upsertPeer({
    id: "lab",
    baseUrl: peer.baseUrl,
    allowedHosts: ["gpu-1"],
    allowedCwdPrefixes: ["/data/guest"],
  });
  let changes = 0;
  const federation = createPeerFederation({
    store,
    client: createPeerClient(),
    peekJsonBody,
    jsonResponse: (response, status, body) => Object.assign(response, { status, body }),
    onChange: () => (changes += 1),
    identifiers: IDENTIFIERS,
    log: () => {},
  });
  const call = async (method, pathname, body) => {
    const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    request.method = method;
    const response = fakeResponse();
    const handled = await federation.handle(request, response, new URL(pathname, "http://bridge"));
    return { handled, request, ...response };
  };

  await federation.start();
  t.after(() => federation.stop());
  assert.deepEqual(federation.decorateHosts([]), [], "no hosts before login");
  assert.equal((await call("GET", "/api/peers")).body.peers[0].authRequired, true);

  const login = await call("POST", "/api/peers/login", { id: "lab", link: `${peer.baseUrl}/?scope_login=good-code` });
  assert.equal(login.status, 200);
  if (process.platform !== "win32") {
    assert.equal(statSync(path.join(stateDir, "peers", "lab.cookie")).mode & 0o777, 0o600);
  }
  const hosts = federation.decorateHosts([{ alias: "local-1", agents: [] }]);
  assert.deepEqual(hosts.map((host) => host.alias), ["local-1", "peer:lab/gpu-1"]);
  assert.ok(changes > 0);

  const instruct = await call("POST", "/api/session/instruct", { host: "peer:lab/gpu-1", sessionId: "s1", prompt: "nvidia-smi" });
  assert.equal(instruct.status, 200);
  assert.equal(instruct.body.host, "peer:lab/gpu-1", "response mapped back to local namespace");
  const forwarded = peer.received.find((item) => item.path === "/scope-api/api/session/instruct");
  assert.deepEqual(forwarded.body, { host: "gpu-1", sessionId: "s1", prompt: "nvidia-smi" });

  const actions = () => peer.received.filter((item) => item.path !== "/scope-api/api/snapshot").length;
  const actionsBefore = actions();
  const leak = await call("POST", "/api/session/instruct", { host: "peer:lab/gpu-1", sessionId: "s1", prompt: "rsync alice@10.1.2.3:/home/alice ." });
  assert.equal(leak.status, 422);
  assert.ok(leak.body.egressBlocked.length);
  const denied = await call("POST", "/api/session/create", { host: "peer:lab/gpu-1", cwd: "/root", prompt: "x" });
  assert.equal(denied.status, 403);
  assert.equal(actions(), actionsBefore, "blocked requests never reach the peer");

  const blockedGet = await call("GET", "/api/session/raw-context?host=peer:lab/gpu-1");
  assert.equal(blockedGet.status, 409);

  // Local hosts fall through untouched and the handler can still read the body.
  const local = await call("POST", "/api/session/instruct", { host: "local-1", sessionId: "x", prompt: "hi" });
  assert.equal(local.handled, false);
  assert.equal((await readJsonBody(local.request)).host, "local-1");

  const logout = await call("POST", "/api/peers/logout", { id: "lab" });
  assert.equal(logout.status, 200);
  assert.deepEqual(federation.decorateHosts([]), []);
});

test("preparePeerTerminal enforces host and start-directory policy", () => {
  const opts = { identifiers: IDENTIFIERS };
  const status = (fn) => {
    try {
      fn();
    } catch (error) {
      return error.statusCode;
    }
    return 0;
  };
  const ok = preparePeerTerminal(peerConfig(), { host: "peer:lab/gpu-1", cols: 100, rows: 30 }, opts);
  assert.equal(ok.query.host, "gpu-1");
  assert.equal(ok.query.cwd, "/data/guest", "defaults to the first allowed prefix");
  assert.equal(status(() => preparePeerTerminal(peerConfig(), { host: "peer:lab/gpu-2" }, opts)), 403);
  assert.equal(status(() => preparePeerTerminal(peerConfig(), { host: "peer:lab/gpu-1", cwd: "/etc" }, opts)), 403);
  assert.equal(status(() => preparePeerTerminal(peerConfig({ allowedCwdPrefixes: [] }), { host: "peer:lab/gpu-1" }, opts)), 403);
  assert.equal(status(() => preparePeerTerminal(peerConfig({ allowedCwdPrefixes: ["/data/alice"] }), { host: "peer:lab/gpu-1" }, opts)), 422);
  const tmux = preparePeerTerminal(peerConfig(), { host: "peer:lab/gpu-1", cwd: "/data/guest/x", tmuxSession: "train" }, opts);
  assert.deepEqual([tmux.query.mode, tmux.query.tmux], ["tmux", "train"]);
});

async function listenWs(handler) {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, wss, port: server.address().port };
}

function nextMessage(socket) {
  return new Promise((resolve) => socket.once("message", (data) => resolve(JSON.parse(data.toString()))));
}

test("peer terminal relays keystrokes, blocks sensitive input and clears the line", async (t) => {
  // Fake peer gateway terminal: requires the gateway cookie, echoes input.
  const upstreamInputs = [];
  const peer = await listenWs((socket, request) => {
    assert.equal(request.headers.cookie, "scope_private=tok");
    const url = new URL(request.url, "http://x");
    assert.equal(url.pathname, "/scope-api/terminal");
    assert.equal(url.searchParams.get("host"), "gpu-1");
    socket.send(JSON.stringify({ type: "status", status: "connected" }));
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString());
      upstreamInputs.push(message.data);
      socket.send(JSON.stringify({ type: "output", data: `echo:${message.data}` }));
    });
  });
  const stateDir = mkdtempSync(path.join(tmpdir(), "scope-peer-term-"));
  const store = createPeerStore(stateDir);
  await store.upsertPeer({
    id: "lab",
    baseUrl: `http://127.0.0.1:${peer.port}`,
    allowedHosts: ["gpu-1"],
    allowedCwdPrefixes: ["/data/guest"],
  });
  await store.writeCookie("lab", "tok");
  const federation = createPeerFederation({
    store,
    client: createPeerClient(),
    peekJsonBody,
    jsonResponse: () => {},
    identifiers: IDENTIFIERS,
    log: () => {},
  });
  // Local side: stands in for the bridge terminal gateway.
  const local = await listenWs(async (socket) => {
    const session = await federation.prepareTerminal({ host: "peer:lab/gpu-1", cols: 80, rows: 24 });
    federation.connectTerminal(socket, session);
  });
  t.after(() => {
    for (const client of [...local.wss.clients, ...peer.wss.clients]) client.terminate();
    local.server.close();
    peer.server.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const browser = new WebSocket(`ws://127.0.0.1:${local.port}/terminal`);
  const first = nextMessage(browser);
  await new Promise((resolve) => browser.once("open", resolve));
  assert.deepEqual(await first, { type: "status", status: "connected" });

  browser.send(JSON.stringify({ type: "input", data: "ls -la\r" }));
  assert.deepEqual(await nextMessage(browser), { type: "output", data: "echo:ls -la\r" });

  // Typing a local identifier key by key: the completing key is dropped.
  for (const key of "cd /home/alic") {
    browser.send(JSON.stringify({ type: "input", data: key }));
    await nextMessage(browser);
  }
  const blockedNext = nextMessage(browser);
  browser.send(JSON.stringify({ type: "input", data: "e" }));
  const blocked = await blockedNext;
  assert.equal(blocked.type, "error");
  assert.match(blocked.message, /敏感信息/);
  assert.deepEqual(await nextMessage(browser), { type: "output", data: "echo:\u0015" }, "line cleared on peer");
  assert.deepEqual(upstreamInputs.slice(-2), ["c", "\u0015"], "completing key dropped, then Ctrl-U");
  assert.ok(!upstreamInputs.join("").includes("/home/alice"));

  // A pasted secret is blocked as a whole.
  browser.send(JSON.stringify({ type: "input", data: "export K=10.1.2.3\r" }));
  assert.equal((await nextMessage(browser)).type, "error");
  browser.close();
});

test("peer terminal refuses hosts outside policy before contacting the peer", async (t) => {
  const stateDir = mkdtempSync(path.join(tmpdir(), "scope-peer-term-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const store = createPeerStore(stateDir);
  await store.upsertPeer({ id: "lab", baseUrl: "https://lab.example.ts.net", allowedHosts: ["gpu-1"], allowedCwdPrefixes: ["/data/guest"] });
  let dialled = false;
  const federation = createPeerFederation({
    store,
    client: createPeerClient(),
    peekJsonBody,
    jsonResponse: () => {},
    identifiers: IDENTIFIERS,
    log: () => {},
    createWebSocket: () => {
      dialled = true;
      throw new Error("should not dial");
    },
  });
  await assert.rejects(federation.prepareTerminal({ host: "peer:lab/gpu-9" }), (error) => error.statusCode === 403);
  await assert.rejects(federation.prepareTerminal({ host: "peer:lab/gpu-1" }), (error) => error.statusCode === 401, "not logged in");
  await assert.rejects(federation.prepareTerminal({ host: "peer:other/gpu-1" }), (error) => error.statusCode === 404);
  assert.equal(dialled, false);
});

test("wrapped command markers never match the shell's echo of the typed line", () => {
  const typed = wrapCommand("nvidia-smi", "abc123");
  assert.equal(parseWrappedOutput(typed, "abc123"), null);
  const parsed = parseWrappedOutput(
    `${typed.replaceAll("\r", "\r\n")}\x1b[?2004l__SCOPE_BEGIN_abc123\r\nGPU 0: A100\r\n${typed.split("\n")[1]}\r\n__SCOPE_END_abc123_0\r\n$ `,
    "abc123",
  );
  assert.deepEqual(parsed, { output: "GPU 0: A100", exitCode: 0 });
  assert.equal(stripAnsi("\x1b[1;32mok\x1b[0m\r"), "ok");
});

test("scope peer exec runs a command through the peer terminal and returns its exit code", async (t) => {
  const typedInputs = [];
  const peer = await listenWs((socket, request) => {
    const url = new URL(request.url, "http://x");
    assert.equal(url.searchParams.get("host"), "gpu-1");
    assert.equal(url.searchParams.get("cwd"), "/data/guest/run1");
    socket.send(JSON.stringify({ type: "status", status: "connected" }));
    socket.on("message", (data) => {
      const { data: input } = JSON.parse(data.toString());
      typedInputs.push(input);
      // Kernel echo of the typed text, then the executed output.
      socket.send(JSON.stringify({ type: "output", data: input.replaceAll("\n", "\r\n") }));
      const nonce = /BEGIN_([0-9a-f]+)/.exec(input)?.[1];
      if (nonce) {
        socket.send(JSON.stringify({ type: "output", data: `__SCOPE_BEGIN_${nonce}\r\nhello from gpu\r\n__SCOPE_END_${nonce}_3\r\n$ ` }));
      }
    });
  });
  t.after(() => {
    for (const client of peer.wss.clients) client.terminate();
    peer.server.close();
  });
  const config = peerConfig({ baseUrl: `http://127.0.0.1:${peer.port}` });
  const result = await execOnPeer(
    config,
    "tok",
    { host: "peer:lab/gpu-1", cwd: "/data/guest/run1", command: "echo hello from gpu; exit 3" },
    { identifiers: IDENTIFIERS },
  );
  assert.deepEqual(result, { output: "hello from gpu", exitCode: 3 });
  assert.ok(typedInputs[0].includes("echo hello from gpu; exit 3"));

  let dialled = false;
  assert.throws(
    () =>
      execOnPeer(config, "tok", { host: "peer:lab/gpu-1", command: "cat /home/alice/.bashrc" }, {
        identifiers: IDENTIFIERS,
        createWebSocket: () => {
          dialled = true;
        },
      }),
    (error) => error.statusCode === 422,
  );
  assert.equal(dialled, false, "blocked commands never open a connection");
});

test("Windows peer:@local paths, CF-Access headers, and full 3-CLI catalog/conversation federation", async (t) => {
  const { hostLabel, workingDirectory } = await import("../lib/execution-host.js");
  const { projectIdentity } = await import("../lib/projects.js");
  const { within } = await import("../bridge/peers/federation.mjs");

  assert.equal(hostLabel("peer:pc/@local"), "本机 @pc");
  assert.equal(hostLabel("peer:pc/@local", "en"), "Local @pc");
  assert.equal(workingDirectory("peer:pc/@local", "\\\\?\\d:\\codespace\\scope\\"), "D:/codespace/scope");
  assert.deepEqual(projectIdentity("peer:pc/@local", "D:\\codespace\\scope"), {
    host: "peer:pc/@local",
    cwd: "D:/codespace/scope",
    key: '["peer:pc/@local","D:/codespace/scope"]',
  });
  assert.equal(projectIdentity("ssh-host", "C:\\work"), null);
  assert.equal(within("D:\\codespace\\scope", ["D:/", "C:/"]), true);
  assert.equal(within("\\\\?\\c:\\Users\\demo\\work", ["C:/Users/"]), true);
  assert.equal(within("E:\\other", ["D:/", "C:/"]), false);

  const received = [];
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://x");
    // Enforce Cloudflare Access Service Token headers on every gateway request!
    if (
      request.headers["cf-access-client-id"] !== "cf-id-test.access" ||
      request.headers["cf-access-client-secret"] !== "cf-secret-test-val"
    ) {
      response.writeHead(403, { "Content-Type": "text/plain" });
      response.end("CF Access Denied");
      return;
    }
    if (url.searchParams.get("scope_login") === "pc-code") {
      response.writeHead(303, {
        Location: "/",
        "Set-Cookie": "scope_private=d.pc.tok; HttpOnly; Path=/",
      });
      response.end();
      return;
    }
    if (request.headers.cookie !== "scope_private=d.pc.tok") {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end('{"code":"gateway_auth_required"}');
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    received.push({
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
    });
    response.writeHead(200, { "Content-Type": "application/json" });
    if (url.pathname === "/scope-api/api/snapshot") {
      response.end(
        JSON.stringify({
          generatedAt: "2026-12-29T15:00:00Z",
          hosts: [
            {
              alias: "@local",
              kind: "local",
              reachable: true,
              nativeCliSupported: true,
              localProviders: { codex: true, claude: true, antigravity: true },
              agents: [],
              sessions: [],
            },
          ],
        }),
      );
    } else if (url.pathname === "/scope-api/api/session-catalog") {
      response.end(
        JSON.stringify({
          entries: [
            {
              key: '["@local","codex","codex-pc-1"]',
              host: "@local",
              provider: "codex",
              sessionId: "codex-pc-1",
              cwd: "D:/codespace/demo",
              title: "PC Codex Session",
              model: "gpt-5.4",
              updatedAt: 1798550000000,
            },
            {
              key: '["@local","antigravity","agy-pc-1"]',
              host: "@local",
              provider: "antigravity",
              desktop: true,
              sessionId: "agy-pc-1",
              cwd: "D:/codespace/demo",
              title: "PC Antigravity Desktop Session",
              model: "pro",
              updatedAt: 1798550001000,
            },
          ],
          scans: [{ host: "@local", count: 2, errors: [] }],
        }),
      );
    } else if (url.pathname === "/scope-api/api/cli-conversations" && !url.searchParams.get("key")) {
      response.end(
        JSON.stringify({
          entries: [
            {
              key: "cli:uuid-123",
              host: "@local",
              provider: "claude",
              sessionId: "claude-pc-1",
              cwd: "D:/codespace/demo",
              title: "PC Claude Live Session",
              model: "sonnet",
              status: "running",
              managed: true,
              updatedAt: 1798550002000,
            },
          ],
        }),
      );
    } else if (url.pathname === "/scope-api/api/cli-conversations") {
      response.end(
        JSON.stringify({
          key: url.searchParams.get("key"),
          host: "@local",
          provider: "claude",
          sessionId: "claude-pc-1",
          status: "completed",
          turns: [{ id: "t1", prompt: "hi", text: "hello from pc claude", status: "completed" }],
        }),
      );
    } else if (url.pathname === "/scope-api/api/session-catalog/dialogue") {
      response.end(
        JSON.stringify({
          messages: [{ id: "m1", role: "assistant", text: "PC AGY history" }],
          summaryOnly: false,
        }),
      );
    } else if (url.pathname === "/scope-api/api/cli-conversations/models") {
      response.end(JSON.stringify({ models: [{ id: "pro", label: "Pro" }] }));
    } else if (url.pathname === "/scope-api/api/cli-conversations/send") {
      response.end(
        JSON.stringify({
          key: body.key || "cli:new-pc-conv",
          host: "@local",
          provider: body.provider || "antigravity",
          sessionId: "agy-pc-1",
          cwd: body.cwd || "D:/codespace/demo",
          status: "running",
          turns: [{ id: "t2", prompt: body.prompt, text: "", status: "running" }],
        }),
      );
    } else if (url.pathname === "/scope-api/api/cli-conversations/control") {
      response.end(JSON.stringify({ controlId: body.id, status: "steering" }));
    } else if (url.pathname === "/scope-api/api/session/ensure-connected") {
      response.end(JSON.stringify({ ok: true, woken: true, host: "@local", sessionId: body.sessionId }));
    } else {
      response.end(JSON.stringify({ ok: true, host: body?.host || url.searchParams.get("host") }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const stateDir = mkdtempSync(path.join(tmpdir(), "scope-peer-pc-"));
  t.after(() => {
    server.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const store = createPeerStore(stateDir);
  await store.upsertPeer({
    id: "pc",
    baseUrl,
    allowedHosts: ["@local"],
    allowedCwdPrefixes: ["D:\\codespace"],
  });
  await store.writeHeaders("pc", {
    "CF-Access-Client-Id": "cf-id-test.access",
    "CF-Access-Client-Secret": "cf-secret-test-val",
  });

  const federation = createPeerFederation({
    store,
    client: createPeerClient(),
    peekJsonBody,
    jsonResponse: (res, status, body) => Object.assign(res, { status, body }),
    identifiers: IDENTIFIERS,
    log: () => {},
  });
  const call = async (method, pathname, body) => {
    const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    request.method = method;
    const response = fakeResponse();
    const handled = await federation.handle(request, response, new URL(pathname, "http://bridge"));
    return { handled, ...response };
  };

  await federation.start();
  t.after(() => federation.stop());

  // Login succeeds through CF-Access header gate and never leaks secrets in /api/peers
  const login = await call("POST", "/api/peers/login", {
    id: "pc",
    link: `${baseUrl}/?scope_login=pc-code`,
  });
  assert.equal(login.status, 200);
  const peersJson = JSON.stringify((await call("GET", "/api/peers")).body);
  assert.equal(peersJson.includes("cf-secret-test-val"), false);

  // Catalog & CLI conversations are merged with peer:pc/@local namespace
  const decoratedCat = federation.decorateCatalogState({ entries: [], scans: [], scanning: false });
  assert.equal(decoratedCat.entries.length, 2);
  assert.equal(decoratedCat.entries[0].host, "peer:pc/@local");
  assert.equal(decoratedCat.entries[0].key, '["peer:pc/@local","codex","codex-pc-1"]');
  assert.equal(decoratedCat.entries[1].key, '["peer:pc/@local","antigravity","agy-pc-1"]');

  const selectedCodex = federation.resolveCatalogCodex('["peer:pc/@local","codex","codex-pc-1"]');
  assert.equal(selectedCodex.host, "peer:pc/@local");
  assert.equal(selectedCodex.rollout.id, "codex-pc-1");

  const decoratedCli = federation.decorateCliEntries([]);
  assert.equal(decoratedCli.length, 1);
  assert.equal(decoratedCli[0].host, "peer:pc/@local");
  assert.equal(decoratedCli[0].key, "cli:peer:pc:%40local:uuid-123");

  // Wake Codex session via /api/session/ensure-connected
  const wakeCodex = await call("POST", "/api/session/ensure-connected", {
    host: "peer:pc/@local",
    sessionId: "codex-pc-1",
    cwd: "D:\\codespace\\demo",
  });
  assert.equal(wakeCodex.status, 200);
  assert.equal(wakeCodex.body.woken, true);
  assert.equal(wakeCodex.body.host, "peer:pc/@local");

  // Read AGY dialogue & models and wake/reply to PC Antigravity session
  const agyHist = await call(
    "GET",
    `/api/session-catalog/dialogue?key=${encodeURIComponent('["peer:pc/@local","antigravity","agy-pc-1"]')}`,
  );
  assert.equal(agyHist.status, 200);
  assert.equal(agyHist.body.messages[0].text, "PC AGY history");

  const cliModels = await call(
    "GET",
    "/api/cli-conversations/models?host=peer%3Apc%2F%40local&provider=antigravity",
  );
  assert.equal(cliModels.status, 200);
  assert.equal(cliModels.body.models[0].id, "pro");

  const sendAgy = await call("POST", "/api/cli-conversations/send", {
    key: '["peer:pc/@local","antigravity","agy-pc-1"]',
    host: "peer:pc/@local",
    cwd: "D:\\codespace\\demo",
    provider: "antigravity",
    prompt: "Check build status",
  });
  assert.equal(sendAgy.status, 200);
  assert.equal(sendAgy.body.host, "peer:pc/@local");
  assert.equal(sendAgy.body.key, '["peer:pc/@local","antigravity","agy-pc-1"]');

  const createAgy = await call("POST", "/api/cli-conversations/send", {
    host: "peer:pc/@local",
    cwd: "D:\\codespace\\demo",
    provider: "antigravity",
    prompt: "Start fresh PC session",
  });
  assert.equal(createAgy.status, 200);
  assert.equal(createAgy.body.host, "peer:pc/@local");
  assert.equal(createAgy.body.key, "cli:peer:pc:%40local:new-pc-conv");

  // Disallowed Windows drive outside D:\codespace is blocked with 403
  const blockedSend = await call("POST", "/api/cli-conversations/send", {
    host: "peer:pc/@local",
    cwd: "C:\\Windows\\System32",
    provider: "claude",
    prompt: "list files",
  });
  assert.equal(blockedSend.status, 403);

  // Control & detail poll on federated CLI key
  const detail = await call(
    "GET",
    `/api/cli-conversations?key=${encodeURIComponent("cli:peer:pc:%40local:uuid-123")}`,
  );
  assert.equal(detail.status, 200);
  assert.equal(detail.body.key, "cli:peer:pc:%40local:uuid-123");

  const ctrl = await call("POST", "/api/cli-conversations/control", {
    key: "cli:peer:pc:%40local:uuid-123",
    id: "11111111-2222-3333-4444-555555555555",
    action: "steer",
    prompt: "focus on unit tests",
  });
  assert.equal(ctrl.status, 200);
  assert.equal(ctrl.body.status, "steering");

  // /api/session/close rewrites confirmation prefix from peer:pc/@local to @local
  const preparedClose = preparePeerRequest(
    {
      id: "pc",
      baseUrl,
      visibleHosts: ["@local"],
      allowedHosts: ["@local"],
      allowedCwdPrefixes: ["D:/codespace/"],
      denylist: [],
      allowIps: [],
      sameOwner: true,
    },
    "/api/session/close",
    {
      host: "peer:pc/@local",
      sessionId: "codex-pc-1",
      confirmation: "peer:pc/@local:codex-pc-1",
    },
    { identifiers: ["yifya"] },
  );
  assert.equal(preparedClose.body.host, "@local");
  assert.equal(preparedClose.body.confirmation, "@local:codex-pc-1");
});
