import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { LOCAL_HOST, workingDirectory } from "../lib/execution-host.js";
import { localDirectory } from "../bridge/local/directories.mjs";
import { LocalCodexRuntime } from "../bridge/local/runtime.mjs";
import { sessionLifecycleRoutes } from "../bridge/routes/session-lifecycle.mjs";
import { APP_SERVER_HANDOFF_PROBE } from "../bridge/probes/app-server-handoff-probe.mjs";

function makeJsonReq(method, body) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = { "content-type": "application/json" };
  queueMicrotask(() => {
    req.emit("data", Buffer.from(JSON.stringify(body), "utf8"));
    req.emit("end");
  });
  return req;
}

function makeRes() {
  const out = { status: 0, body: null };
  return {
    out,
    res: {
      writeHead(status) {
        out.status = status;
      },
      end(chunk) {
        out.body = chunk ? JSON.parse(String(chunk)) : null;
      },
    },
  };
}

function buildContext(overrides = {}) {
  const historicalSessions = new Map();
  const calls = { ssh: [], host: [], prepareHost: [], resume: [] };
  const ctx = {
    TAKEOVER_TIMEOUT_MS: 5000,
    appServerAuthRecoveryHosts: new Set(),
    appServerManager: {
      isConnected: () => false,
      isManaged: () => false,
      prepareHost: async (...args) => {
        calls.prepareHost.push(args);
      },
    },
    appServerRestoreFailures: new Map(),
    auditLifecycle: async () => {},
    cleanSshError: (msg) => String(msg || "").trim(),
    clients: new Set(),
    codexExecutable: (exe) => exe || "codex",
    codexUpgrades: { view: () => null },
    detectRemoteSessionWriter: async () => null,
    findLiveAgent: () => null,
    getManagementState: () => ({ sessions: {} }),
    getSnapshot: () => ({ hosts: [] }),
    historicalSessions,
    hostConfigRestarts: { view: () => null },
    hostRuntimeConfig: () => ({ yolo: true }),
    jsonResponse: (response, status, payload) => {
      response.writeHead(status);
      response.end(JSON.stringify(payload));
    },
    localCodex: { activePids: async () => [424242] },
    localDirectory,
    localNativeCliSupported: false,
    newSessionConnectionKey: async () => "active",
    notifyClients: () => {},
    persistAppServerSessions: async () => {},
    persistHistoryIndex: async () => {},
    persistManagementState: async () => {},
    persistSnapshotCache: async () => {},
    publishSnapshotSync: () => {},
    readJsonBody: async (req) =>
      new Promise((resolve) => {
        let raw = "";
        req.on("data", (c) => {
          raw += c;
        });
        req.on("end", () => resolve(JSON.parse(raw || "{}")));
      }),
    recoverAuthenticationFailedSessions: async () => ({ ok: true }),
    recoverHostAppServerSessions: async () => ({ ok: true }),
    recoveryAgent: async (agent, activeAgent, requestedCwd) => {
      if (activeAgent) return agent;
      if (agent.host === LOCAL_HOST) {
        return { ...agent, cwd: await localDirectory(requestedCwd) };
      }
      return { ...agent, cwd: requestedCwd };
    },
    rememberTmuxAgent: () => {},
    removeEventClient: () => {},
    resolveCatalogCodex: () => null,
    resolveUploadedAttachments: () => [],
    resumeAgentInTmux: async () => ({}),
    resumeManagedAppServerSession: async (opts) => {
      calls.resume.push(opts);
      return { sessionId: opts.sessionId, host: opts.host, cwd: opts.cwd, model: opts.model || "" };
    },
    revealUnarchivedSession: () => {},
    runHostCommand: async (...args) => {
      calls.host.push(args);
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, killedPid: null, forced: false, cwd: "/repo", reconnectedOwnerPids: [] }),
        stderr: "",
      };
    },
    runSshCommand: async (...args) => {
      calls.ssh.push(args);
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, killedPid: null, forced: false, cwd: "/repo", reconnectedOwnerPids: [] }),
        stderr: "",
      };
    },
    saveHostRuntimeConfig: async () => {},
    scanAll: async () => {},
    sendTmuxText: async () => {},
    sessionKey: (host, id) => `${host}:${id}`,
    sessionProfileAssignment: () => null,
    sessionYolo: (_rollout, fallback) => fallback,
    setSnapshot: () => {},
    shellQuote: (value) => `'${String(value ?? "").replace(/'/g, `'"'"'`)}'`,
    snapshotInvalidationPayload: () => "",
    snapshotSyncStore: {},
    tmuxAgentForDelivery: () => null,
    writeEventClient: () => {},
    ...overrides,
  };
  return { ctx, calls };
}

test("bridge/server.mjs imports NEW_SESSION_PREFLIGHT and supports LOCAL_HOST in recoveryAgent", async () => {
  const serverSource = await readFile(
    new URL("../bridge/server.mjs", import.meta.url),
    "utf8",
  );
  assert.match(
    serverSource,
    /import\s*\{[^}]*\bNEW_SESSION_PREFLIGHT\b[^}]*\}\s*from\s*['"]\.\/probes\/index\.mjs['"]/,
    "bridge/server.mjs must import NEW_SESSION_PREFLIGHT used by recoveryAgent",
  );
  const recoveryStart = serverSource.indexOf("async function recoveryAgent(");
  const recoveryEnd = serverSource.indexOf("const runSshCommand =", recoveryStart);
  const recoveryFn = serverSource.slice(recoveryStart, recoveryEnd);
  assert.match(recoveryFn, /if \(agent\.host === LOCAL_HOST\)/);
  assert.match(recoveryFn, /await localDirectory\(cwd\)/);
});

test("workingDirectory strips Windows extended-length \\\\?\\ prefix for @local paths", () => {
  assert.equal(
    workingDirectory(LOCAL_HOST, "\\\\?\\D:\\codespace\\game_harness\\"),
    "D:/codespace/game_harness",
  );
  assert.equal(
    workingDirectory(LOCAL_HOST, "//?/c:/work/repo/"),
    "C:/work/repo",
  );
});

test("/api/app-server/connect resumes @local historical Codex sessions on Windows without SSH and falls back to catalog", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "scope-connect-local-"));
  const catalogAgent = {
    host: LOCAL_HOST,
    cwd: tmpDir,
    executable: "codex",
    historical: true,
    rollout: {
      id: "01a288ff-659d-71a0-a9dc-db0276b1a1b8",
      path: path.join(tmpDir, "rollout.jsonl"),
      model: "gpt-6.3-astra",
      reasoningEffort: "high",
    },
  };
  const { ctx, calls } = buildContext({
    localNativeCliSupported: false,
    resolveCatalogCodex: (host, id) =>
      host === LOCAL_HOST && id === catalogAgent.rollout.id ? catalogAgent : null,
  });
  const handler = sessionLifecycleRoutes(() => ctx);
  const { res, out } = makeRes();
  const handled = await handler(
    makeJsonReq("POST", {
      host: LOCAL_HOST,
      sessionId: catalogAgent.rollout.id,
      pid: 0,
      cwd: process.platform === "win32" ? `\\\\?\\${tmpDir}` : tmpDir,
      yolo: true,
    }),
    res,
    new URL("http://127.0.0.1:4815/api/app-server/connect"),
  );
  assert.equal(handled, true);
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.ok, true);
  assert.equal(out.body.mode, "history");
  assert.equal(calls.ssh.length, 0, "must never call SSH for @local");
  assert.equal(calls.host.length, 0, "must skip POSIX /proc probe on Windows @local");
  assert.equal(calls.resume.length, 1);
  assert.equal(calls.resume[0].host, LOCAL_HOST);
  assert.equal(calls.resume[0].sessionId, catalogAgent.rollout.id);
});

test("/api/app-server/connect runs local handoff probe with localCodex PIDs on POSIX @local", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "scope-connect-posix-"));
  const agent = {
    host: LOCAL_HOST,
    cwd: tmpDir,
    executable: "codex",
    historical: true,
    rollout: {
      id: "01a296f9-5272-7491-abbc-43f539cfd254",
      path: path.join(tmpDir, "rollout.jsonl"),
      model: "gpt-6.3-astra",
      reasoningEffort: "",
    },
  };
  const { ctx, calls } = buildContext({
    localNativeCliSupported: true,
    localCodex: { activePids: async () => [3758341, 400001] },
  });
  ctx.historicalSessions.set(`${LOCAL_HOST}:${agent.rollout.id}`, agent);
  const handler = sessionLifecycleRoutes(() => ctx);
  const { res, out } = makeRes();
  await handler(
    makeJsonReq("POST", {
      host: LOCAL_HOST,
      sessionId: agent.rollout.id,
      pid: 0,
      cwd: tmpDir,
      yolo: true,
    }),
    res,
    new URL("http://127.0.0.1:4815/api/app-server/connect"),
  );
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(calls.ssh.length, 0, "POSIX @local must use runHostCommand, not runSshCommand");
  assert.equal(calls.host.length, 1);
  assert.equal(calls.host[0][0], LOCAL_HOST);
  assert.match(calls.host[0][1], /'3758341,400001'/);
  assert.equal(calls.host[0][2], APP_SERVER_HANDOFF_PROBE);
});

test("/api/app-server/connect uses SSH without local PID allowlist for remote hosts", async () => {
  const agent = {
    host: "gpu-box",
    cwd: "/home/user/repo",
    executable: "codex",
    historical: true,
    rollout: {
      id: "01a296f9-5272-7491-abbc-43f539cfd254",
      path: "/home/user/.codex/sessions/rollout.jsonl",
      model: "gpt-6.3-astra",
      reasoningEffort: "",
    },
  };
  const { ctx, calls } = buildContext({
    localNativeCliSupported: true,
    localCodex: { activePids: async () => [3758341] },
  });
  ctx.historicalSessions.set(`gpu-box:${agent.rollout.id}`, agent);
  const handler = sessionLifecycleRoutes(() => ctx);
  const { res, out } = makeRes();
  await handler(
    makeJsonReq("POST", {
      host: "gpu-box",
      sessionId: agent.rollout.id,
      pid: 0,
      cwd: "/home/user/repo",
      yolo: true,
    }),
    res,
    new URL("http://127.0.0.1:4815/api/app-server/connect"),
  );
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(calls.ssh.length, 1);
  assert.equal(calls.host.length, 0);
  assert.doesNotMatch(calls.ssh[0][1], /3758341/);
});

test("/api/session/takeover rejects @local cleanly instead of invoking SSH", async () => {
  const { ctx, calls } = buildContext();
  ctx.historicalSessions.set(`${LOCAL_HOST}:sid-1`, {
    host: LOCAL_HOST,
    cwd: "/tmp/ignored",
    historical: true,
    rollout: { id: "sid-1", path: "/tmp/rollout.jsonl" },
  });
  const handler = sessionLifecycleRoutes(() => ctx);
  const { res, out } = makeRes();
  await handler(
    makeJsonReq("POST", { host: LOCAL_HOST, sessionId: "sid-1", cwd: "/repo" }),
    res,
    new URL("http://127.0.0.1:4815/api/session/takeover"),
  );
  assert.equal(out.status, 400);
  assert.match(out.body.error, /不支持远端 tmux/);
  assert.equal(calls.ssh.length, 0);
});

test("LocalCodexRuntime.activePids collects live default and isolated profile PIDs", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "scope-local-pids-"));
  const runtimeDir = path.join(stateDir, "local-codex");
  const profileDir = path.join(runtimeDir, "profiles", "alt");
  await mkdir(profileDir, { recursive: true });
  await writeFile(
    path.join(runtimeDir, "runtime.json"),
    JSON.stringify({ pid: process.pid, url: "ws://127.0.0.1:12345", token: "tok" }),
  );
  await writeFile(
    path.join(profileDir, "runtime.json"),
    JSON.stringify({ pid: 99999999, url: "ws://127.0.0.1:12346", token: "tok" }),
  );
  const runtime = new LocalCodexRuntime(stateDir, { executable: "codex" });
  const pids = await runtime.activePids();
  assert.deepEqual(pids, [process.pid]);
});
