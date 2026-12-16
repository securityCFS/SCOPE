import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createBridgePluginServices } from "../bridge/plugins/bridge-services.mjs";
import { PluginEventHub } from "../bridge/plugins/event-hub.mjs";
import { loadExternalPlugins } from "../bridge/plugins/external.mjs";
import { inspectPackage, installPackage } from "../bridge/plugins/package.mjs";
import { PluginRegistry } from "../bridge/plugins/registry.mjs";
import { pluginRoutes } from "../bridge/plugins/routes.mjs";

async function waitForIdle(registry, id) {
  for (let i = 0; i < 100 && registry.describe(id).status.state === "loading"; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  return registry.describe(id).status;
}

function makeExternalPlugin(t, manifest, code) {
  const root = mkdtempSync(path.join(os.tmpdir(), "scope-v3-ext-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, "src");
  const state = path.join(root, "state");
  mkdirSync(src, { recursive: true });
  writeFileSync(path.join(src, "scope-plugin.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(path.join(src, "index.mjs"), code);
  return { root, src, state };
}

test("Protocol v3 manifest validation guards secret defaults, topbarPanel version, and live capability", (t) => {
  const base = {
    protocolVersion: 3,
    id: "feishu-meeting-demo",
    name: "Feishu Demo",
    version: "1.0.0",
    description: "Validates Protocol v3 manifest rules.",
    entry: "index.mjs",
    files: ["index.mjs"],
    capabilities: ["events:publish"],
    permissions: ["连接飞书会议长连接"],
    settings: [{ key: "appSecret", type: "secret", label: "App Secret", requiredWhenEnabled: true }],
    actions: [{ id: "inspect", label: "查看", result: "panel/v1", concurrency: "parallel" }],
    slots: {
      topbarPanel: {
        id: "meeting-bar",
        label: "飞书会议",
        icon: "video",
        action: "inspect",
        live: true,
      },
    },
  };

  // Valid v3 manifest passes inspect
  const ok = makeExternalPlugin(t, base, "export function apply() {}");
  assert.equal(inspectPackage(ok.src).manifest.protocolVersion, 3);

  // Hardcoded default on secret field is rejected
  const badSecretDefault = makeExternalPlugin(
    t,
    {
      ...base,
      settings: [{ key: "appSecret", type: "secret", label: "App Secret", default: "hardcoded" }],
    },
    "export function apply() {}",
  );
  assert.throws(() => inspectPackage(badSecretDefault.src), /硬编码默认值/);

  // Secret field on v2 manifest is rejected
  const secretOnV2 = makeExternalPlugin(
    t,
    {
      ...base,
      protocolVersion: 2,
      slots: undefined,
    },
    "export function apply() {}",
  );
  assert.throws(() => inspectPackage(secretOnV2.src), /不支持的插件设置字段/);

  // topbarPanel on v2 manifest is rejected
  const topbarOnV2 = makeExternalPlugin(
    t,
    {
      ...base,
      protocolVersion: 2,
      settings: [],
      slots: {
        topbarPanel: { id: "bar", label: "Bar", action: "inspect" },
      },
    },
    "export function apply() {}",
  );
  assert.throws(() => inspectPackage(topbarOnV2.src), /topbarPanel.*v3/);

  // live: true without events:publish capability is rejected
  const liveWithoutCap = makeExternalPlugin(
    t,
    {
      ...base,
      capabilities: [],
    },
    "export function apply() {}",
  );
  assert.throws(() => inspectPackage(liveWithoutCap.src), /events:publish/);
});

test("Protocol v3 secret settings redact on read, preserve on blank save, update, and clear via clearSecrets", async (t) => {
  const manifest = {
    protocolVersion: 3,
    id: "feishu-secrets",
    name: "Feishu Secrets",
    version: "1.0.0",
    description: "Tests secret redaction and preservation.",
    entry: "index.mjs",
    files: ["index.mjs"],
    capabilities: [],
    permissions: ["本地保存飞书凭据"],
    settings: [
      { key: "appId", type: "text", label: "App ID", requiredWhenEnabled: true },
      { key: "appSecret", type: "secret", label: "App Secret", requiredWhenEnabled: true },
    ],
    actions: [{ id: "check", label: "检查", result: "json/v1", concurrency: "parallel" }],
  };
  const { src, state } = makeExternalPlugin(
    t,
    manifest,
    `export function apply(ctx) {
      ctx.action("check", async () => ({
        appId: ctx.config.appId,
        secretLen: ctx.config.appSecret.length,
        secretPrefix: ctx.config.appSecret.slice(0, 4),
        dataDir: ctx.dataDir,
      }));
    }`,
  );
  installPackage(src, state);
  const registry = new PluginRegistry();
  loadExternalPlugins(registry, state, { registry });
  registry.start();
  t.after(() => registry.stop());

  // 1. Enabling without required secret fails validation
  assert.throws(
    () =>
      registry.configure(
        "feishu-secrets",
        { enabled: true, config: { appId: "cli_123", appSecret: "" } },
        0,
      ),
    /App Secret/,
  );

  // 2. Saving with real secret stores plaintext on disk, redacts in describe(), and delivers plaintext to apply(ctx)
  const saved1 = registry.configure(
    "feishu-secrets",
    { enabled: true, config: { appId: "cli_123", appSecret: "sec_super_secret_1" } },
    0,
  );
  assert.equal(saved1.config.appId, "cli_123");
  assert.equal(saved1.config.appSecret, "", "describe() must never expose secret plaintext");
  assert.deepEqual(saved1.configuredSecrets, ["appSecret"]);
  assert.equal((await waitForIdle(registry, "feishu-secrets")).state, "idle");

  const check1 = await registry.invoke("feishu-secrets", "check", {});
  assert.equal(check1.appId, "cli_123");
  assert.equal(check1.secretLen, "sec_super_secret_1".length);
  assert.equal(check1.secretPrefix, "sec_");
  assert.equal(check1.dataDir, path.join(state, "plugin-data", "feishu-secrets"));

  // Verify GET /api/plugins also redacts secret
  const route = pluginRoutes(registry);
  const req = Readable.from([]);
  req.method = "GET";
  let listBody = null;
  await route(
    req,
    { writeHead() {}, end: (v) => (listBody = JSON.parse(v)) },
    new URL("http://localhost/api/plugins"),
  );
  assert.equal(listBody.protocolVersion, 3);
  assert.deepEqual(listBody.supportedProtocolVersions, [1, 2, 3]);
  assert.equal(listBody.plugins[0].config.appSecret, "");
  assert.deepEqual(listBody.plugins[0].configuredSecrets, ["appSecret"]);

  // 3. Updating appId while leaving appSecret blank preserves existing secret
  const saved2 = registry.configure(
    "feishu-secrets",
    { enabled: true, config: { appId: "cli_456", appSecret: "" } },
    saved1.revision,
  );
  assert.equal(saved2.config.appSecret, "");
  assert.deepEqual(saved2.configuredSecrets, ["appSecret"]);
  assert.equal((await waitForIdle(registry, "feishu-secrets")).state, "idle");
  const check2 = await registry.invoke("feishu-secrets", "check", {});
  assert.equal(check2.appId, "cli_456");
  assert.equal(check2.secretLen, "sec_super_secret_1".length);

  // 4. Clearing secret while enabled fails requiredWhenEnabled; clearing while disabled removes it
  assert.throws(
    () =>
      registry.configure(
        "feishu-secrets",
        {
          enabled: true,
          config: { appId: "cli_456", appSecret: "" },
          clearSecrets: ["appSecret"],
        },
        saved2.revision,
      ),
    /App Secret/,
  );
  const saved3 = registry.configure(
    "feishu-secrets",
    {
      enabled: false,
      config: { appId: "cli_456", appSecret: "" },
      clearSecrets: ["appSecret"],
    },
    saved2.revision,
  );
  assert.equal(saved3.configuredSecrets, undefined);
  const disk = JSON.parse(
    readFileSync(path.join(state, "plugin-data", "feishu-secrets", "settings.json"), "utf8"),
  );
  assert.equal(disk.config.appSecret, "");
});

test("Protocol v3 SSE event stream delivers live events, replays Last-Event-ID, exposes topbarPanel, and resets on disable", async (t) => {
  const manifest = {
    protocolVersion: 3,
    id: "feishu-live",
    name: "Feishu Live",
    version: "1.0.0",
    description: "Tests live SSE event streaming and topbarPanel slot.",
    entry: "index.mjs",
    files: ["index.mjs"],
    capabilities: ["events:publish", "coordinator:read"],
    permissions: ["推送实时会议事件", "读取跨项目状态快照"],
    settings: [],
    actions: [
      { id: "inspect", label: "打开面板", result: "panel/v1", concurrency: "parallel" },
      { id: "emit", label: "发事件", result: "json/v1", concurrency: "parallel" },
    ],
    slots: {
      topbarPanel: {
        id: "meeting-topbar",
        label: "飞书会议",
        icon: "video",
        action: "inspect",
        live: true,
      },
    },
  };
  const { src, state } = makeExternalPlugin(
    t,
    manifest,
    `export function apply(ctx) {
      globalThis.__scopeV3StaleEvents = ctx.host.events;
      ctx.action("inspect", async () => {
        const snap = ctx.host.coordinator.snapshot();
        return {
          resultType: "panel/v1",
          summary: "Meeting ready",
          sections: [
            {
              title: "状态",
              items: [
                {
                  id: "projects",
                  title: "项目数",
                  body: "已发现 " + snap.projects.length + " 个项目",
                },
              ],
            },
          ],
        };
      });
      ctx.action("emit", async (input) => {
        if (input.kind === "panel") {
          return ctx.host.events.publishPanel({ summary: input.summary || "Live Update", sections: [] });
        }
        if (input.kind === "invalidate") {
          return ctx.host.events.invalidate({ reason: "updated" });
        }
        return ctx.host.events.publish(input.event || "transcript", input.data || {});
      });
    }`,
  );
  t.after(() => delete globalThis.__scopeV3StaleEvents);

  installPackage(src, state);
  const registry = new PluginRegistry();
  const hostServices = {
    registry,
    readCoordinatorSnapshot: () => ({
      generatedAt: "2026-11-30T17:00:00.000Z",
      projects: [{ host: "@local", cwd: "/repo/a", name: "a" }],
      hosts: [{ alias: "@local", reachable: true, gpus: [], activeSessions: [] }],
      recentTasks: [],
    }),
  };
  loadExternalPlugins(registry, state, hostServices);
  registry.start();
  t.after(() => registry.stop());

  const handlePlugins = pluginRoutes(registry);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    void handlePlugins(req, res, url);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;

  // Disabled plugin returns 409 on /events and zero topbarPanels
  assert.equal(registry.activeSlots().topbarPanels.length, 0);
  const disabledRes = await fetch(`${origin}/api/plugins/feishu-live/events`);
  assert.equal(disabledRes.status, 409);

  // Enable plugin
  registry.configure("feishu-live", { enabled: true, config: {} }, 0);
  assert.equal((await waitForIdle(registry, "feishu-live")).state, "idle");
  assert.equal(registry.activeSlots().topbarPanels.length, 1);
  assert.equal(registry.activeSlots().topbarPanels[0].live, true);

  // Publish one event before subscribing so replay / Last-Event-ID can be tested
  const first = await registry.invoke("feishu-live", "emit", {
    event: "transcript",
    data: { speaker: "Alice", text: "我们先补协议" },
  });
  assert.equal(first.seq, 1);

  // Subscribe live over real HTTP SSE
  const chunks = [];
  const abort = new AbortController();
  const sseReq = http.get(`${origin}/api/plugins/feishu-live/events?since=0`, {
    signal: abort.signal,
  });
  const sseRes = await new Promise((resolve, reject) => {
    sseReq.once("response", resolve);
    sseReq.once("error", reject);
  });
  assert.equal(sseRes.statusCode, 200);
  assert.match(sseRes.headers["content-type"], /text\/event-stream/);
  sseRes.setEncoding("utf8");
  sseRes.on("data", (chunk) => chunks.push(chunk));

  // Wait for initial connected + replayed seq 1
  for (let i = 0; i < 50 && !chunks.join("").includes("我们先补协议"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.match(chunks.join(""), /: connected/);
  assert.match(chunks.join(""), /id: 1\nevent: transcript/);

  // Publish live panel & invalidate events
  await registry.invoke("feishu-live", "emit", { kind: "panel", summary: "决议：先提协议 PR" });
  await registry.invoke("feishu-live", "emit", { kind: "invalidate" });

  for (let i = 0; i < 50 && !chunks.join("").includes("event: invalidate"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const combined = chunks.join("");
  assert.match(combined, /id: 2\nevent: panel/);
  assert.match(combined, /决议：先提协议 PR/);
  assert.match(combined, /id: 3\nevent: invalidate/);

  // Reconnect with Last-Event-ID: 1 only replays seq 2 and 3
  const replayChunks = [];
  const replayReq = http.get(`${origin}/api/plugins/feishu-live/events`, {
    headers: { "Last-Event-ID": "1" },
  });
  const replayRes = await new Promise((resolve, reject) => {
    replayReq.once("response", resolve);
    replayReq.once("error", reject);
  });
  replayRes.setEncoding("utf8");
  replayRes.on("data", (c) => replayChunks.push(c));
  for (let i = 0; i < 50 && !replayChunks.join("").includes("id: 3"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const replayText = replayChunks.join("");
  assert.doesNotMatch(replayText, /id: 1\n/);
  assert.match(replayText, /id: 2\nevent: panel/);
  assert.match(replayText, /id: 3\nevent: invalidate/);
  replayReq.destroy();

  // Disabling plugin sends reset event, closes active SSE clients, and blocks stale publisher
  const staleEvents = globalThis.__scopeV3StaleEvents;
  const ended = new Promise((resolve) => sseRes.once("end", resolve));
  registry.configure("feishu-live", { enabled: false, config: {} }, 1);
  await ended;
  assert.match(chunks.join(""), /event: reset/);
  assert.equal(registry.eventHub.subscriberCount("feishu-live"), 0);
  assert.equal(registry.eventHub.bufferedCount("feishu-live"), 0);
  assert.throws(() => staleEvents.publish("transcript", { late: true }), { statusCode: 409 });
});

test("PluginEventHub bounds buffer size, rejects oversized/invalid events, and rejects plugins without events:publish", async (t) => {
  const hub = new PluginEventHub({ maxBuffer: 3, maxEventBytes: 128, heartbeatMs: 0 });
  for (let i = 1; i <= 5; i++) {
    hub.publish("demo", "msg", { i });
  }
  assert.equal(hub.bufferedCount("demo"), 3);
  assert.throws(() => hub.publish("demo", "Bad Event!", {}), /事件名称/);
  assert.throws(() => hub.publish("demo", "msg", { big: "x".repeat(200) }), /上限/);

  // Plugin without events:publish gets 403 on /events
  const manifest = {
    protocolVersion: 3,
    id: "no-events",
    name: "No Events",
    version: "1.0.0",
    description: "No event capability.",
    entry: "index.mjs",
    files: ["index.mjs"],
    capabilities: [],
    permissions: [],
    settings: [],
    actions: [{ id: "ping", label: "Ping", result: "json/v1" }],
  };
  const { src, state } = makeExternalPlugin(
    t,
    manifest,
    'export function apply(ctx) { ctx.action("ping", () => ({ hasEvents: Boolean(ctx.host?.events) })); }',
  );
  installPackage(src, state);
  const registry = new PluginRegistry();
  loadExternalPlugins(registry, state, { registry });
  registry.start();
  t.after(() => registry.stop());
  registry.configure("no-events", { enabled: true, config: {} }, 0);
  assert.equal((await waitForIdle(registry, "no-events")).state, "idle");
  assert.deepEqual(await registry.invoke("no-events", "ping", {}), { hasEvents: false });

  const route = pluginRoutes(registry);
  const req = Readable.from([]);
  req.method = "GET";
  let status = 0;
  await route(req, { writeHead: (s) => (status = s), end() {} }, new URL("http://localhost/api/plugins/no-events/events"));
  assert.equal(status, 403);
});

test("createBridgePluginServices supports sessions:send (Claude/Codex turn/steer/queue), lastAssistantText, and coordinator:read", async () => {
  const controlCalls = [];
  const sendCalls = [];
  const codexCalls = [];
  let codexConnected = false;
  let codexStatus = "idle";

  const cliSessions = new Map([
    [
      "cli:active-claude",
      {
        key: "cli:active-claude",
        host: "gpu-a",
        provider: "claude",
        sessionId: "cc-1",
        cwd: "/repo/app",
        title: "Meeting Copilot",
        status: "running",
        job: { interactive: true, supportsControl: true },
        turns: [
          { prompt: "看下接口", text: "旧回复" },
          { prompt: "评估飞书长连接", text: "推荐使用 WebSocket 长连接，无需公网域名。" },
        ],
      },
    ],
    [
      "cli:idle-claude",
      {
        key: "cli:idle-claude",
        host: "gpu-a",
        provider: "claude",
        sessionId: "cc-2",
        cwd: "/repo/app",
        title: "Idle Copilot",
        status: "completed",
        turns: [{ prompt: "hello", text: "ready" }],
      },
    ],
  ]);

  const services = createBridgePluginServices({
    registry: new PluginRegistry(),
    getSnapshot: () => ({
      generatedAt: "2026-11-30T17:05:00.000Z",
      management: {
        projects: [{ host: "gpu-a", cwd: "/repo/app", name: "app" }],
      },
      hosts: [
        {
          alias: "gpu-a",
          reachable: true,
          gpus: [{ index: 0, name: "H100", utilizationGpu: 42, memoryUsedMiB: 20000, memoryTotalMiB: 81920 }],
          agents: [
            {
              cwd: "/repo/app",
              status: "running",
              title: "Train run",
              rollout: { id: "codex-1", firstUser: "train", lastAssistant: "loss=0.12" },
              suggestedSummary: { progress: "epoch 3/10" },
            },
          ],
        },
      ],
    }),
    getWorkbenchState: () => ({
      tasks: [
        {
          id: "t-1",
          host: "gpu-a",
          cwd: "/repo/app",
          provider: "codex",
          status: "completed",
          prompt: "run eval",
        },
      ],
    }),
    cliConversations: {
      sessions: cliSessions,
      entries: () => [...cliSessions.values()],
      async control(payload) {
        controlCalls.push(payload);
        return { ok: true };
      },
      async send(payload) {
        sendCalls.push(payload);
        return {
          key: payload.key,
          sessionId: "cc-2",
          host: payload.host || "gpu-a",
          provider: payload.provider,
          status: "running",
        };
      },
    },
    sessionCatalog: {
      get: () => null,
      dialogue: async () => ({ messages: [] }),
      state: () => ({ state: { entries: [] } }),
    },
    appServerManager: {
      isConnected: () => codexConnected,
      sessionRecords: () => [{ host: "gpu-a", sessionId: "codex-1", status: codexStatus }],
      async startTurn(host, sid, prompt) {
        codexCalls.push({ op: "turn", host, sid, prompt });
      },
      async steerTurn(host, sid, prompt) {
        codexCalls.push({ op: "steer", host, sid, prompt });
      },
      enqueueTurn(host, sid, prompt) {
        codexCalls.push({ op: "queue", host, sid, prompt });
      },
    },
    recoverHostAppServerSessions: async () => {
      codexConnected = true;
      return { ok: true };
    },
  });

  // 1. readSession exposes clean lastAssistantText for both Claude and Codex
  const claudeRead = await services.readSession({ key: "cli:active-claude" });
  assert.equal(claudeRead.lastAssistantText, "推荐使用 WebSocket 长连接，无需公网域名。");
  const codexRead = await services.readSession({ host: "gpu-a", provider: "codex", sessionId: "codex-1" });
  assert.equal(codexRead.lastAssistantText, "loss=0.12");

  // 2. sendSession to active interactive Claude session uses control(steer/queue)
  const resSteer = await services.sendSession({
    key: "cli:active-claude",
    prompt: "补充：需要同时兼容 Windows 和 macOS",
    deliveryMode: "steer",
  });
  assert.equal(resSteer.deliveryMode, "steer");
  assert.equal(controlCalls.length, 1);
  assert.equal(controlCalls[0].mode, "steer");

  // 3. sendSession to idle Claude session resumes via cliConversations.send
  const resResume = await services.sendSession({
    key: "cli:idle-claude",
    prompt: "请总结刚才的架构评审结论",
  });
  assert.equal(resResume.deliveryMode, "turn");
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].key, "cli:idle-claude");

  // 4. sendSession to Codex recovers disconnected app-server and routes turn / steer / queue
  const codexKey = JSON.stringify(["gpu-a", "codex", "codex-1"]);
  const c1 = await services.sendSession({ key: codexKey, prompt: "check diff" });
  assert.equal(c1.deliveryMode, "turn");
  codexStatus = "working";
  const c2 = await services.sendSession({ key: codexKey, prompt: "steer now" });
  assert.equal(c2.deliveryMode, "steer");
  const c3 = await services.sendSession({ key: codexKey, prompt: "queue next", deliveryMode: "queue" });
  assert.equal(c3.deliveryMode, "queue");
  assert.deepEqual(
    codexCalls.map((x) => x.op),
    ["turn", "steer", "queue"],
  );

  // 5. readCoordinatorSnapshot returns bounded structured overview
  const coord = services.readCoordinatorSnapshot();
  assert.equal(coord.projects.length, 1);
  assert.equal(coord.hosts[0].alias, "gpu-a");
  assert.equal(coord.hosts[0].gpus[0].name, "H100");
  assert.equal(coord.hosts[0].activeSessions[0].id, "codex-1");
  assert.equal(coord.recentTasks[0].id, "t-1");
});

test("Protocol v2 manifests do not receive v3-only host capabilities", async (t) => {
  const manifest = {
    protocolVersion: 2,
    id: "v2-cap-guard",
    name: "V2 Guard",
    version: "1.0.0",
    description: "Ensures v3 capabilities stay gated to v3 manifests.",
    entry: "index.mjs",
    files: ["index.mjs"],
    capabilities: ["sessions:read", "sessions:send", "coordinator:read", "events:publish"],
    permissions: [],
    settings: [],
    actions: [{ id: "inspect", label: "Inspect", result: "json/v1" }],
  };
  const { src, state } = makeExternalPlugin(
    t,
    manifest,
    `export function apply(ctx) {
      ctx.action("inspect", () => ({
        hasRead: Boolean(ctx.host?.sessions?.read),
        hasSend: Boolean(ctx.host?.sessions?.send),
        hasCoordinator: Boolean(ctx.host?.coordinator),
        hasEvents: Boolean(ctx.host?.events),
        hasDataDir: "dataDir" in ctx,
      }));
    }`,
  );
  installPackage(src, state);
  const registry = new PluginRegistry();
  loadExternalPlugins(registry, state, {
    registry,
    listSessions: async () => [],
    readSession: async () => null,
    sendSession: async () => ({ ok: true }),
    readCoordinatorSnapshot: () => ({}),
  });
  registry.start();
  t.after(() => registry.stop());
  registry.configure("v2-cap-guard", { enabled: true, config: {} }, 0);
  assert.equal((await waitForIdle(registry, "v2-cap-guard")).state, "idle");
  assert.deepEqual(await registry.invoke("v2-cap-guard", "inspect", {}), {
    hasRead: true,
    hasSend: false,
    hasCoordinator: false,
    hasEvents: false,
    hasDataDir: false,
  });
});

test("Protocol v3 external plugins support @local ssh-host, ctx.topbarBadge, publishBadge SSE, actions[].surface, and mount notify", async (t) => {
  const manifest = {
    protocolVersion: 3,
    id: "ext-topbar-parity",
    name: "External Topbar Parity",
    version: "1.0.0",
    description: "Validates first-class external v3 plugin parity.",
    entry: "index.mjs",
    files: ["index.mjs"],
    capabilities: ["events:publish"],
    permissions: ["推送顶栏实时徽章"],
    settings: [
      { key: "host", type: "ssh-host", label: "目标主机", default: "@local" },
    ],
    actions: [
      { id: "inspect", label: "打开面板", result: "panel/v1", concurrency: "parallel", surface: "slot" },
      { id: "set-badge", label: "更新徽章", result: "json/v1", concurrency: "parallel", surface: "card" },
    ],
    slots: {
      topbarPanel: {
        id: "ext-bar",
        label: "外部插件",
        icon: "video",
        action: "inspect",
        live: true,
      },
    },
  };

  // Validate actions[].surface guards
  const badSurface = makeExternalPlugin(
    t,
    {
      ...manifest,
      actions: [{ id: "inspect", label: "x", result: "panel/v1", surface: "popup" }],
    },
    "export function apply() {}",
  );
  assert.throws(() => inspectPackage(badSurface.src), /展示位置/);

  const slotSurfaceOnV2 = makeExternalPlugin(
    t,
    {
      ...manifest,
      protocolVersion: 2,
      slots: undefined,
      actions: [{ id: "inspect", label: "x", result: "panel/v1", surface: "slot" }],
    },
    "export function apply() {}",
  );
  assert.throws(() => inspectPackage(slotSurfaceOnV2.src), /surface = slot.*v3/);

  const { src, state } = makeExternalPlugin(
    t,
    manifest,
    `export function apply(ctx) {
      let badge = { text: "WS 已连", tone: "success" };
      ctx.topbarBadge(() => badge);
      ctx.action("inspect", () => ({ resultType: "panel/v1", summary: ctx.config.host, sections: [] }));
      ctx.action("set-badge", (input) => {
        badge = { text: input.text, tone: input.tone || "accent" };
        return ctx.host.events.publishBadge(badge);
      });
    }`,
  );
  installPackage(src, state);
  let notifyCount = 0;
  const registry = new PluginRegistry();
  loadExternalPlugins(registry, state, {
    registry,
    notifyClients: () => {
      notifyCount++;
    },
  });
  registry.start();
  t.after(() => registry.stop());

  // Unsafe SSH host is still rejected, while @local is accepted
  assert.throws(
    () => registry.configure("ext-topbar-parity", { enabled: true, config: { host: "-oProxyCommand=x" } }, 0),
    /无效的 SSH 主机/,
  );

  registry.configure("ext-topbar-parity", { enabled: true, config: { host: "@local" } }, 0);
  assert.equal((await waitForIdle(registry, "ext-topbar-parity")).state, "idle");
  assert.ok(notifyCount >= 1, "mount completion should notify Bridge clients");

  // Initial topbar badge is exposed via activeSlots()
  const slots = registry.activeSlots();
  assert.equal(slots.topbarPanels.length, 1);
  assert.equal(slots.topbarPanels[0].badge, "WS 已连");
  assert.equal(slots.topbarPanels[0].badgeTone, "success");

  // publishBadge validates empty text and delivers SSE event: badge
  await assert.rejects(
    () => registry.invoke("ext-topbar-parity", "set-badge", { text: "   " }),
    /badge\.text/,
  );

  const handlePlugins = pluginRoutes(registry);
  const server = http.createServer((req, res) => {
    void handlePlugins(req, res, new URL(req.url || "/", "http://127.0.0.1"));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const sseChunks = [];
  const sseReq = http.get(`http://127.0.0.1:${port}/api/plugins/ext-topbar-parity/events`);
  const sseRes = await new Promise((resolve, reject) => {
    sseReq.once("response", resolve);
    sseReq.once("error", reject);
  });
  sseRes.setEncoding("utf8");
  sseRes.on("data", (c) => sseChunks.push(c));
  for (let i = 0; i < 40 && !sseChunks.join("").includes(": connected"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }

  await registry.invoke("ext-topbar-parity", "set-badge", { text: "会议中 · 3条", tone: "accent" });
  for (let i = 0; i < 50 && !sseChunks.join("").includes("会议中 · 3条"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.match(sseChunks.join(""), /event: badge\ndata: \{"text":"会议中 · 3条","tone":"accent"\}/);
  assert.equal(registry.activeSlots().topbarPanels[0].badge, "会议中 · 3条");
  sseReq.destroy();

  // Disabling clears topbarBadge and slot
  registry.configure("ext-topbar-parity", { enabled: false, config: { host: "@local" } }, 1);
  assert.equal(registry.activeSlots().topbarPanels.length, 0);
});
