import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { LOCAL_HOST } from "../lib/execution-host.js";
import { createAppServerWakeController } from "../bridge/app-server-wake.mjs";
import { releaseIdleSessions } from "../bridge/idle-sessions.mjs";
import { localDirectory } from "../bridge/local/directories.mjs";
import { dialogueRoutes } from "../bridge/routes/dialogue.mjs";
import { sessionDeliveryRoutes } from "../bridge/routes/session-delivery.mjs";

function makeStreamReq(method, bodyText = "") {
  const req = new EventEmitter();
  req.method = method;
  req.headers = { "content-type": "application/octet-stream" };
  queueMicrotask(() => {
    if (bodyText) req.emit("data", Buffer.from(bodyText, "utf8"));
    req.emit("end");
  });
  return req;
}

function makeHarness(overrides = {}) {
  const sessions = new Map();
  const historicalSessions = new Map();
  const managementState = { sessions: {} };
  const uploadedAttachments = new Map();
  const calls = {
    prepareHost: [],
    resume: [],
    startTurn: [],
    handoffProbes: [],
  };

  const appServerManager = new EventEmitter();
  Object.assign(appServerManager, {
    sessions,
    items: new Map(),
    requests: new Map(),
    capacityRecoveries: new Map(),
    now: () => 60 * 60_000,
    sessionRecords: () => Array.from(sessions.values()),
    isConnected: (host, sessionId) => sessions.has(`${host}:${sessionId}`),
    prepareHost: async (host, executable, connectionKey) => {
      calls.prepareHost.push({ host, executable, connectionKey });
      return {
        request: async (method) =>
          method === "thread/read"
            ? { thread: { status: { type: "idle" } } }
            : { status: "unsubscribed" },
      };
    },
    startTurn: async (host, sessionId, prompt, opts = {}) => {
      calls.startTurn.push({ host, sessionId, prompt, opts });
      const rec = sessions.get(`${host}:${sessionId}`);
      if (rec) rec.status = "working";
      return { turnId: "turn-1" };
    },
    steerTurn: async () => ({ ok: true }),
    enqueueTurn: (_h, _s, prompt) => ({ id: "q-1", prompt }),
  });

  appServerManager.on("session-release", ({ host, sessionId, reason, record }) => {
    if (["stop", "idle"].includes(reason) && record) {
      const key = `${host}:${sessionId}`;
      managementState.sessions[key] = {
        ...managementState.sessions[key],
        closedSession: {
          host,
          sessionId,
          path: record.path || null,
          cwd: record.cwd || "",
          model: record.model || "",
          effort: record.effort || "",
          yolo: record.yolo !== false,
          executable: record.executable || "codex",
          connectionKey: record.connectionKey || "active",
          resumeOnRecovery: false,
          updatedAt: new Date().toISOString(),
        },
      };
    }
  });

  const baseCtx = {
    ATTACHMENT_TTL_MS: 60_000,
    TAKEOVER_TIMEOUT_MS: 5_000,
    appServerManager,
    appServerRestoreFailures: new Map(),
    auditLifecycle: () => {},
    cancelTmuxCapacityRecovery: () => {},
    cleanSshError: (msg) => String(msg || "").trim(),
    codexExecutable: (exe) => exe || "codex",
    detectRemoteSessionWriter: async () => null,
    findLiveAgent: () => null,
    findAgent: (host, id) => historicalSessions.get(`${host}:${id}`) || null,
    getManagementState: () => managementState,
    getSnapshot: () => ({
      hosts: [{ alias: "gpu-a", reachable: true, agents: [], sessions: [] }],
    }),
    historicalSessions,
    hostRuntimeConfig: () => ({ yolo: true }),
    jsonResponse: (res, status, payload) => {
      res.status = status;
      res.payload = payload;
    },
    localCodex: {
      host: () => ({ alias: LOCAL_HOST, reachable: true }),
      activePids: async () => [],
    },
    localNativeCliSupported: false,
    newSessionConnectionKey: async () => "active",
    notifyClients: () => {},
    persistManagementState: async () => {},
    readJsonBody: async (req) => req._body,
    recoverHostAppServerSessions: async () => ({ ok: true }),
    recoveryAgent: async (agent, activeAgent, requestedCwd) => {
      if (activeAgent) return agent;
      const cwd = String(requestedCwd || "").trim();
      if (!cwd) {
        const err = new Error("历史 Session 必须明确选择新的恢复工作目录");
        err.statusCode = 400;
        throw err;
      }
      if (/^\/(?:tmp|var\/tmp)(?:\/|$)/.test(cwd)) {
        const err = new Error(`拒绝恢复到临时目录 ${cwd}`);
        err.statusCode = 400;
        throw err;
      }
      if (agent.host === LOCAL_HOST) {
        return { ...agent, cwd: await localDirectory(cwd) };
      }
      return { ...agent, cwd };
    },
    renderResourcePrompt: () => "",
    resolveCatalogCodex: () => null,
    resolveUploadedAttachments: (items, host, sessionId) =>
      (Array.isArray(items) ? items : [])
        .map((item) => uploadedAttachments.get(item?.token))
        .filter((rec) => rec && rec.host === host && rec.sessionId === sessionId),
    resumeManagedAppServerSession: async (opts) => {
      calls.resume.push(opts);
      const record = {
        host: opts.host,
        sessionId: opts.sessionId,
        path: opts.path,
        cwd: opts.cwd,
        model: opts.model || "gpt-5.4",
        effort: opts.effort || "high",
        yolo: opts.yolo,
        executable: opts.executable || "codex",
        connectionKey: opts.connectionKey || "active",
        status: "idle",
        connectedAt: new Date(0).toISOString(),
        lastEventAt: new Date(0).toISOString(),
      };
      sessions.set(`${opts.host}:${opts.sessionId}`, record);
      return record;
    },
    runHostCommand: async (...args) => {
      calls.handoffProbes.push(args);
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, killedPid: null, forced: false }),
        stderr: "",
      };
    },
    runSshCommand: async (...args) => {
      calls.handoffProbes.push(args);
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, killedPid: null, forced: false }),
        stderr: "",
      };
    },
    scanAll: async () => {},
    sendTmuxText: async () => {
      throw new Error("should not fall back to tmux for non-pane session");
    },
    sessionKey: (host, id) => `${host}:${id}`,
    sessionYolo: (_rollout, fallback) => fallback,
    setManagementState: (next) => Object.assign(managementState, next),
    shellQuote: (s) => `'${String(s ?? "")}'`,
    storeUploadedAttachment: (record) => {
      uploadedAttachments.set(record.token, record);
    },
    streamAttachmentToHost: async () => ({
      size: 12,
      sha256: "abc123",
      remotePath: "/home/user/.codex/scope-attachments/sess/att.txt",
    }),
    ...overrides,
  };

  const wake = createAppServerWakeController(() => baseCtx);
  baseCtx.ensureAppServerConnected = wake.ensureConnected;
  const deliveryHandler = sessionDeliveryRoutes(() => baseCtx);

  return {
    ctx: baseCtx,
    wake,
    deliveryHandler,
    appServerManager,
    sessions,
    historicalSessions,
    managementState,
    calls,
  };
}

test("first message + pre-wake attachment on historical Codex session auto-wakes app-server with staged model/effort/yolo", async () => {
  const { deliveryHandler, calls, sessions } = makeHarness({
    resolveCatalogCodex: (host, id) =>
      host === "gpu-a" && id === "hist-sess-1"
        ? {
            host: "gpu-a",
            cwd: "/home/user/project",
            historical: true,
            executable: "codex",
            rollout: {
              id: "hist-sess-1",
              path: "/home/user/.codex/sessions/hist-sess-1.jsonl",
              model: "gpt-5.3",
              reasoningEffort: "medium",
            },
          }
        : null,
  });

  // 1. Pre-wake attachment upload succeeds without requiring manual connectAppServer
  const attachRes = { status: 0, payload: null };
  await deliveryHandler(
    makeStreamReq("POST", "hello world\n"),
    attachRes,
    new URL(
      "http://127.0.0.1:4815/api/session/attachment?host=gpu-a&sessionId=hist-sess-1&name=notes.txt&mimeType=text/plain",
    ),
  );
  assert.equal(attachRes.status, 201, JSON.stringify(attachRes.payload));
  const token = attachRes.payload.attachment.token;
  assert.ok(token);
  assert.equal(sessions.size, 0, "attachment upload keeps session dormant until message send");

  // 2. First message wakes app-server automatically with staged model/effort/yolo and delivers turn
  const instructRes = { status: 0, payload: null };
  await deliveryHandler(
    {
      method: "POST",
      _body: {
        host: "gpu-a",
        sessionId: "hist-sess-1",
        prompt: "请总结这个附件",
        attachments: [{ token }],
        model: "gpt-5.4",
        effort: "xhigh",
        yolo: false,
      },
    },
    instructRes,
    new URL("http://127.0.0.1:4815/api/session/instruct"),
  );

  assert.equal(instructRes.status, 202, JSON.stringify(instructRes.payload));
  assert.equal(instructRes.payload.transport, "app-server");
  assert.equal(instructRes.payload.deliveryMode, "turn");
  assert.equal(instructRes.payload.woken, true);
  assert.equal(instructRes.payload.attachments, 1);

  assert.equal(calls.resume.length, 1);
  assert.equal(calls.resume[0].cwd, "/home/user/project");
  assert.equal(calls.resume[0].model, "gpt-5.4");
  assert.equal(calls.resume[0].effort, "xhigh");
  assert.equal(calls.resume[0].yolo, false);

  assert.equal(calls.startTurn.length, 1);
  assert.equal(calls.startTurn[0].prompt, "请总结这个附件");
  assert.equal(calls.startTurn[0].opts.attachments.length, 1);
});

test("silent background idle reclaim preserves dialogue access and re-wakes on next message using original connectionKey", async () => {
  const {
    ctx,
    deliveryHandler,
    appServerManager,
    sessions,
    managementState,
    calls,
  } = makeHarness();

  // Start with a connected idle session bound to isolated profile connectionKey
  sessions.set("gpu-a:idle-sess-1", {
    host: "gpu-a",
    sessionId: "idle-sess-1",
    path: "/home/user/.codex/sessions/idle-sess-1.jsonl",
    cwd: "/home/user/repo",
    model: "gpt-5.4",
    effort: "high",
    yolo: true,
    executable: "codex",
    connectionKey: "account-work1",
    status: "idle",
    connectedAt: new Date(0).toISOString(),
    lastEventAt: new Date(0).toISOString(),
  });

  // 1. Background reaper silently unsubscribes idle session
  const released = await releaseIdleSessions(appServerManager, {
    timeoutMs: 1_000,
    residentLimit: 0,
  });
  assert.deepEqual(released, [{ host: "gpu-a", sessionId: "idle-sess-1" }]);
  assert.equal(sessions.size, 0);
  assert.equal(
    managementState.sessions["gpu-a:idle-sess-1"]?.closedSession?.connectionKey,
    "account-work1",
  );

  // 2. Dialogue route still resolves rollout path after background release (no 404!)
  const dlgHandler = dialogueRoutes(() => ({
    ...ctx,
    DIALOGUE_PROBE: "probe",
    DIALOGUE_TIMEOUT_MS: 5_000,
    RAW_CONTEXT_PROBE: "raw",
    runSshCommand: async () => ({
      code: 0,
      stdout: JSON.stringify({ events: [{ id: "e1", kind: "assistant", text: "hi" }], hasMore: false }),
      stderr: "",
    }),
  }));
  const dlgRes = { status: 0, payload: null };
  await dlgHandler(
    { method: "POST", _body: { host: "gpu-a", sessionId: "idle-sess-1", limit: 10 } },
    dlgRes,
    new URL("http://127.0.0.1:4815/api/dialogue"),
  );
  assert.equal(dlgRes.status, 200, JSON.stringify(dlgRes.payload));
  assert.equal(dlgRes.payload.events.length, 1);

  // 3. Next message transparently wakes the reclaimed session on account-work1 without /proc probe
  calls.handoffProbes.length = 0;
  calls.resume.length = 0;
  const instructRes = { status: 0, payload: null };
  await deliveryHandler(
    {
      method: "POST",
      _body: {
        host: "gpu-a",
        sessionId: "idle-sess-1",
        prompt: "继续下一步实验",
      },
    },
    instructRes,
    new URL("http://127.0.0.1:4815/api/session/instruct"),
  );
  assert.equal(instructRes.status, 202, JSON.stringify(instructRes.payload));
  assert.equal(instructRes.payload.woken, true);
  assert.equal(calls.handoffProbes.length, 0, "reclaimed session reuses closedSession.connectionKey directly");
  assert.equal(calls.resume.length, 1);
  assert.equal(calls.resume[0].connectionKey, "account-work1");
  assert.equal(calls.resume[0].cwd, "/home/user/repo");
  assert.equal(calls.startTurn.length, 1);
  assert.equal(calls.startTurn[0].prompt, "继续下一步实验");
});

test("concurrent wake requests for the same session coalesce and external terminal sessions stay protected", async (t) => {
  const tmpDir = await mkdtemp(path.join(process.cwd(), ".scope-wake-coalesce-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  let resumeCount = 0;
  const { wake, deliveryHandler } = makeHarness({
    findLiveAgent: (host, id) =>
      host === "gpu-a" && id === "ext-cli"
        ? {
            host: "gpu-a",
            pid: 9988,
            tty: "pts/3",
            appServerManaged: false,
            pane: null,
            rollout: { id: "ext-cli", path: "/home/user/.codex/sessions/ext.jsonl" },
          }
        : null,
    resolveCatalogCodex: (host, id) =>
      host === LOCAL_HOST && id === "local-sess"
        ? {
            host: LOCAL_HOST,
            cwd: tmpDir,
            historical: true,
            rollout: { id: "local-sess", path: path.join(tmpDir, "r.jsonl") },
          }
        : null,
    resumeManagedAppServerSession: async (opts) => {
      resumeCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { host: opts.host, sessionId: opts.sessionId, status: "idle" };
    },
  });

  const [w1, w2] = await Promise.all([
    wake.ensureConnected({ host: LOCAL_HOST, sessionId: "local-sess" }),
    wake.ensureConnected({ host: LOCAL_HOST, sessionId: "local-sess" }),
  ]);
  assert.equal(resumeCount, 1, "concurrent wake calls must coalesce into one resume");
  assert.equal(w1.woken, true);
  assert.equal(w2.woken, true);

  // External CLI session is strictly protected with 409 on both attachment and instruct
  const extRes = { status: 0, payload: null };
  await deliveryHandler(
    {
      method: "POST",
      _body: { host: "gpu-a", sessionId: "ext-cli", prompt: "do not hijack" },
    },
    extRes,
    new URL("http://127.0.0.1:4815/api/session/instruct"),
  );
  assert.equal(extRes.status, 409);
  assert.match(extRes.payload.error, /安全策略禁止终止或接管活动 CLI\/VS Code Session/);
});

test("Codex UI removes manual recovery panel and header reserve pin in favor of natural wake-on-send composer", async () => {
  const [composerSrc, conversationSrc, controlsSrc, toolsSrc] = await Promise.all([
    readFile(new URL("../features/workspace/SessionComposer.tsx", import.meta.url), "utf8"),
    readFile(new URL("../features/conversation/SessionConversation.tsx", import.meta.url), "utf8"),
    readFile(new URL("../features/conversation/ComposerControls.tsx", import.meta.url), "utf8"),
    readFile(new URL("../features/conversation/WorkspaceTools.tsx", import.meta.url), "utf8"),
  ]);

  assert.doesNotMatch(composerSrc, /session-recovery-panel/);
  assert.doesNotMatch(composerSrc, /恢复到 App Server/);
  assert.doesNotMatch(conversationSrc, /session-reserve-trigger/);
  assert.doesNotMatch(conversationSrc, /恢复会话后即可继续对话/);
  assert.doesNotMatch(toolsSrc, /接入 App Server/);
  assert.doesNotMatch(toolsSrc, /断开托管/);
  assert.match(controlsSrc, /canStagePreWake/);
});
