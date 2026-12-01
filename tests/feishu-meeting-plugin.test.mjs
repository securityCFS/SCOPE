import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { WebSocketServer } from "ws";
import { LOCAL_HOST } from "../lib/execution-host.js";
import { createGitRunner } from "../bridge/plugins/git-runner.mjs";
import { createGitWorktreePlugin } from "../bridge/plugins/git-worktree/index.mjs";
import { PluginRegistry } from "../bridge/plugins/registry.mjs";
import {
  FRAME_METHOD_CONTROL,
  FRAME_METHOD_DATA,
  FrameAssembler,
  buildDataAckFrame,
  buildPingFrame,
  buildPongFrame,
  decodeFrame,
  encodeFrame,
  getHeader,
} from "../bridge/plugins/feishu-meeting/pbbp2.mjs";
import {
  FeishuApiClient,
  normalizeMeetingNo,
} from "../bridge/plugins/feishu-meeting/feishu-client.mjs";
import {
  matchWakeTrigger,
  normalizeFeishuEvent,
} from "../bridge/plugins/feishu-meeting/meeting-state.mjs";
import {
  buildFeishuTopbarBadge,
  createFeishuMeetingPlugin,
} from "../bridge/plugins/feishu-meeting/index.mjs";

function initTempRepo(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "scope-feishu-repo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "app-repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "scope-test@example.com"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "SCOPE Test"], { cwd: repo, stdio: "pipe" });
  writeFileSync(path.join(repo, "README.md"), "# App\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "pipe" });
  return { root, repo };
}

test("pbbp2 codec round-trips 64-bit seq/log IDs, control/ACK frames, and out-of-order chunk reassembly", () => {
  const bigSeq = 9223372036854775809n; // > Number.MAX_SAFE_INTEGER
  const bigLog = 18446744073709551000n;
  const raw = encodeFrame({
    seqId: bigSeq,
    logId: bigLog,
    service: 33554433,
    method: FRAME_METHOD_DATA,
    headers: [
      { key: "type", value: "event" },
      { key: "message_id", value: "msg_123" },
    ],
    payloadEncoding: "none",
    payloadType: "application/json",
    payload: Buffer.from('{"hello":"飞书"}', "utf8"),
    logIdNew: "log-uuid-9",
  });

  const decoded = decodeFrame(raw);
  assert.equal(decoded.seqId, bigSeq);
  assert.equal(decoded.logId, bigLog);
  assert.equal(decoded.service, 33554433);
  assert.equal(decoded.method, FRAME_METHOD_DATA);
  assert.equal(getHeader(decoded, "type"), "event");
  assert.equal(getHeader(decoded, "message_id"), "msg_123");
  assert.equal(decoded.payloadEncoding, "none");
  assert.equal(decoded.payloadType, "application/json");
  assert.equal(decoded.payload.toString("utf8"), '{"hello":"飞书"}');
  assert.equal(decoded.logIdNew, "log-uuid-9");

  // Ping / pong / ACK frames
  const ping = decodeFrame(buildPingFrame(42, 7n));
  assert.equal(ping.method, FRAME_METHOD_CONTROL);
  assert.equal(ping.service, 42);
  assert.equal(getHeader(ping, "type"), "ping");

  const pong = decodeFrame(buildPongFrame(ping));
  assert.equal(pong.method, FRAME_METHOD_CONTROL);
  assert.equal(getHeader(pong, "type"), "pong");

  const ack = decodeFrame(buildDataAckFrame(decoded, { code: 200, bizRtMs: 5 }));
  assert.equal(ack.seqId, bigSeq);
  assert.equal(ack.logId, bigLog);
  assert.equal(getHeader(ack, "biz_rt"), "5");
  assert.deepEqual(JSON.parse(ack.payload.toString("utf8")), { code: 200 });

  // Multi-chunk out-of-order reassembly
  const assembler = new FrameAssembler();
  const makeChunk = (seq, sum, text) => ({
    headers: [
      { key: "message_id", value: "chunked-1" },
      { key: "sum", value: String(sum) },
      { key: "seq", value: String(seq) },
    ],
    payload: Buffer.from(text, "utf8"),
  });
  assert.equal(assembler.push(makeChunk(2, 3, "World!")), null);
  assert.equal(assembler.push(makeChunk(0, 3, "Hello ")), null);
  const full = assembler.push(makeChunk(1, 3, "Feishu "));
  assert.equal(full.toString("utf8"), "Hello Feishu World!");
});

test("FeishuApiClient caches/refreshes tenant token, uses official VC join/message schemas, and formats errors", async () => {
  const calls = [];
  let tokenCount = 0;
  let expiredOnce = false;

  const client = new FeishuApiClient({
    appId: "cli_test_app",
    appSecret: "sec_test_secret",
    domain: "feishu",
    fetchImpl: async (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : null;
      calls.push({ url, method: opts?.method || "GET", headers: opts?.headers || {}, body });
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        tokenCount++;
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: `tok_${tokenCount}`, expire: 7200 }),
          { status: 200 },
        );
      }
      if (url.endsWith("/open-apis/vc/v1/bots/join")) {
        if (body.join_identify?.meeting_no === "999999999") {
          return new Response(JSON.stringify({ code: 121016, msg: "bot not allowed" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ code: 0, data: { meeting_id: "7628148899983674909", topic: "架构评审" } }),
          { status: 200 },
        );
      }
      if (url.endsWith("/open-apis/vc/v1/bots/message")) {
        if (!expiredOnce) {
          expiredOnce = true;
          return new Response(JSON.stringify({ code: 99991663, msg: "token expired" }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 0, data: { message_id: "om_1" } }), { status: 200 });
      }
      if (url.includes("/open-apis/vc/v1/bots/events")) {
        return new Response(JSON.stringify({ code: 0, data: { items: [] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    },
  });

  assert.equal(normalizeMeetingNo("123 456-789"), "123456789");
  assert.throws(() => normalizeMeetingNo("12345"), /9 位飞书会议号/);

  const joined = await client.joinMeeting({ meetingNo: "123 456 789", password: "888" });
  assert.equal(joined.meetingId, "7628148899983674909");
  assert.equal(joined.meetingNo, "123456789");
  const joinReq = calls.find((c) => c.url.endsWith("/open-apis/vc/v1/bots/join"));
  assert.deepEqual(joinReq.body, {
    join_type: 1,
    join_identify: { meeting_no: "123456789" },
    password: "888",
  });

  // Error 121016 surfaces actionable Chinese guidance
  await assert.rejects(() => client.joinMeeting({ meetingNo: "999999999" }), /AI 摘要/);

  // Token expiry auto-refreshes once and retries sendMeetingMessage
  await client.sendMeetingMessage({ meetingId: "7628148899983674909", text: "结论：采用方案 B" });
  assert.equal(tokenCount, 2);
  const msgCalls = calls.filter((c) => c.url.endsWith("/open-apis/vc/v1/bots/message"));
  assert.equal(msgCalls.length, 2);
  assert.equal(msgCalls[1].headers.Authorization, "Bearer tok_2");
  assert.deepEqual(msgCalls[1].body, {
    meeting_id: "7628148899983674909",
    msg_type: "text",
    content: { text: "结论：采用方案 B" },
  });
});

test("feishu-meeting end-to-end over real pbbp2 WebSocket: auto-join, gzip subtitles, wake decision, continuous send, chat postback, and git-worktree dispatch", async (t) => {
  const { root, repo } = initTempRepo(t);
  const stateDir = path.join(root, ".scope");

  // Local WebSocket server speaking real Feishu pbbp2 binary frames
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => wss.close());
  await new Promise((resolve) => wss.once("listening", resolve));
  const wsPort = wss.address().port;

  let serverSocket = null;
  const receivedAcks = [];
  const connectedPromise = new Promise((resolve) => {
    wss.on("connection", (ws) => {
      serverSocket = ws;
      ws.on("message", (data) => {
        const frame = decodeFrame(data);
        receivedAcks.push(frame);
      });
      resolve(ws);
    });
  });

  const apiCalls = [];
  const mockFetch = async (url, opts) => {
    const body = opts?.body ? JSON.parse(opts.body) : null;
    apiCalls.push({ url, method: opts?.method || "GET", body });
    if (url.endsWith("/callback/ws/endpoint")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            URL: `ws://127.0.0.1:${wsPort}/ws/v2?service_id=9001`,
            ClientConfig: { PingInterval: 120 },
          },
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "tok_live", expire: 7200 }),
        { status: 200 },
      );
    }
    if (url.endsWith("/open-apis/vc/v1/bots/join")) {
      return new Response(
        JSON.stringify({ code: 0, data: { meeting_id: "mtg_live_001", topic: "缓存方案评审" } }),
        { status: 200 },
      );
    }
    if (url.endsWith("/open-apis/vc/v1/bots/message")) {
      return new Response(JSON.stringify({ code: 0, data: { message_id: "om_sent_1" } }), { status: 200 });
    }
    if (url.endsWith("/open-apis/vc/v1/bots/leave")) {
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 0, data: { items: [] } }), { status: 200 });
  };

  const spawnedCalls = [];
  const sendCalls = [];
  let sessionStatus = "running";
  let lastAssistantText = "";

  const registry = new PluginRegistry();
  const hostServices = {
    registry,
    listHosts: () => [{ alias: LOCAL_HOST, reachable: true }],
    runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    runGit: createGitRunner(),
    listSessions: async () => [],
    readSession: async ({ key }) => ({
      key,
      host: LOCAL_HOST,
      provider: "claude",
      sessionId: "cc-live-1",
      cwd: repo,
      title: "Meeting Copilot",
      status: sessionStatus,
      summary: lastAssistantText ? `[Assistant]\n${lastAssistantText}` : "",
      lastAssistantText,
    }),
    spawnSession: async (req) => {
      spawnedCalls.push(req);
      const id = `cc-live-${spawnedCalls.length}`;
      return {
        key: `cli:${id}`,
        sessionId: id,
        host: req.host,
        provider: req.provider,
        cwd: req.cwd,
        status: "running",
      };
    },
    sendSession: async (req) => {
      sendCalls.push(req);
      return {
        ok: true,
        key: req.key,
        sessionId: req.sessionId || "cc-live-1",
        host: req.host,
        provider: req.provider,
        deliveryMode: "steer",
        status: "running",
      };
    },
    readCoordinatorSnapshot: () => ({
      generatedAt: "2026-12-01T16:40:00Z",
      projects: [{ host: LOCAL_HOST, cwd: repo, name: "app-repo" }],
      hosts: [{ alias: LOCAL_HOST, reachable: true, gpus: [], activeSessions: [] }],
      recentTasks: [],
    }),
  };

  registry.register(createGitWorktreePlugin({ stateDirectory: stateDir, hostServices }));
  registry.register(
    createFeishuMeetingPlugin({
      stateDirectory: stateDir,
      hostServices,
      fetchImpl: mockFetch,
      replyPollMs: 40,
      autoTriggerCooldownMs: 0,
    }),
  );
  registry.start();
  t.after(() => registry.stop());

  // Disabled by default -> zero topbar slots & zero connections
  assert.equal(registry.activeSlots().topbarPanels.length, 0);

  // Enable git-worktree + feishu-meeting
  registry.configure("git-worktree", { enabled: true, config: { baseDir: "", branchPrefix: "scope/", autoPrune: "true" } }, 0);
  const desc = registry.configure(
    "feishu-meeting",
    {
      enabled: true,
      config: {
        domain: "feishu",
        appId: "cli_enterprise_1",
        appSecret: "sec_enterprise_secret",
        defaultProvider: "claude",
        defaultHost: LOCAL_HOST,
        defaultCwd: repo,
        autoJoinOnInvite: "true",
        autoTriggerMode: "chat-and-keyword",
        wakeKeywords: "SCOPE,评估一下",
        autoPostDecision: "false",
        useWorktreeForImplement: "true",
      },
    },
    0,
  );
  assert.equal(desc.config.appSecret, "", "secret must stay redacted");
  assert.deepEqual(desc.configuredSecrets, ["appSecret"]);

  // Wait for real WebSocket connection
  await connectedPromise;
  for (let i = 0; i < 50 && registry.activeSlots().topbarPanels[0]?.badge !== "WS 已连"; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(registry.activeSlots().topbarPanels[0].badge, "WS 已连");
  assert.equal(registry.activeSlots().conversationPanels.length, 2); // git-worktree + feishu-meeting

  // 1. Server pushes vc.bot.meeting_invited_v1 -> ACK + auto joinMeeting
  const invitePayload = Buffer.from(
    JSON.stringify({
      schema: "2.0",
      header: { event_id: "evt_inv_1", event_type: "vc.bot.meeting_invited_v1" },
      event: { meeting: { id: "mtg_live_001", meeting_no: "555666777", topic: "缓存方案评审" } },
    }),
    "utf8",
  );
  serverSocket.send(
    encodeFrame({
      seqId: 1001n,
      logId: 2001n,
      service: 9001,
      method: FRAME_METHOD_DATA,
      headers: [
        { key: "type", value: "event" },
        { key: "message_id", value: "m_inv_1" },
      ],
      payload: invitePayload,
    }),
  );

  for (let i = 0; i < 60 && !apiCalls.some((c) => c.url.endsWith("/open-apis/vc/v1/bots/join")); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(apiCalls.some((c) => c.url.endsWith("/open-apis/vc/v1/bots/join")));
  assert.ok(receivedAcks.some((f) => f.seqId === 1001n && getHeader(f, "biz_rt") !== ""));

  // 2. Server pushes gzip-compressed vc.bot.meeting_activity_v1 with subtitle + wake keyword
  const activityPayload = gzipSync(
    Buffer.from(
      JSON.stringify({
        schema: "2.0",
        header: { event_id: "evt_act_1", event_type: "vc.bot.meeting_activity_v1" },
        event: {
          meeting_activity_items: [
            {
              meeting: { id: "mtg_live_001", meeting_no: "555666777", topic: "缓存方案评审" },
              activity_type: "subtitle",
              subtitle: {
                id: "sub_1",
                text: "我们需要决定用内存 LRU 还是 Redis，SCOPE 评估一下当前仓库。",
                start_time: "1733000000",
                user: { name: "张工" },
              },
            },
          ],
        },
      }),
      "utf8",
    ),
  );
  serverSocket.send(
    encodeFrame({
      seqId: 1002n,
      logId: 2002n,
      service: 9001,
      method: FRAME_METHOD_DATA,
      headers: [
        { key: "type", value: "event" },
        { key: "message_id", value: "m_act_1" },
      ],
      payloadEncoding: "gzip",
      payload: activityPayload,
    }),
  );

  for (let i = 0; i < 60 && spawnedCalls.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(spawnedCalls.length, 1);
  assert.equal(spawnedCalls[0].permissionMode, "plan", "advice mode uses read-only plan permission for Claude");
  assert.match(spawnedCalls[0].prompt, /内存 LRU 还是 Redis/);
  assert.match(spawnedCalls[0].prompt, /当前工作台设备快照/);

  // 3. Simulate Agent completing analysis -> reply watcher updates decision card automatically
  sessionStatus = "completed";
  lastAssistantText = "推荐方案 A：先用进程内有界 LRU，无需引入 Redis 运维复杂度。";
  for (let i = 0; i < 50; i++) {
    const st = await registry.invoke("feishu-meeting", "status", {});
    if (st.recentDecisions[0]?.status === "completed") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const stAfterReply = await registry.invoke("feishu-meeting", "status", {});
  assert.equal(stAfterReply.recentDecisions[0].status, "completed");
  assert.match(stAfterReply.recentDecisions[0].reply, /推荐方案 A/);
  const decisionId = stAfterReply.recentDecisions[0].id;

  // 4. Follow-up ask-agent reuses the bound session via sessions:send instead of spawning
  await registry.invoke("feishu-meeting", "ask-agent", {
    mode: "implement",
    question: "如果直接实现 LRU，列出需要修改的文件",
  });
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].key, "cli:cc-live-1");
  assert.equal(spawnedCalls.length, 1, "must reuse bound session rather than spawning a duplicate");

  // 5. Post decision back to Feishu meeting chat
  await registry.invoke("feishu-meeting", "send-meeting-message", { decisionId });
  const postCall = apiCalls.find((c) => c.url.endsWith("/open-apis/vc/v1/bots/message"));
  assert.ok(postCall);
  assert.equal(postCall.body.meeting_id, "mtg_live_001");
  assert.match(postCall.body.content.text, /推荐方案 A/);

  // Echoing our own bot message back via WebSocket must NOT self-trigger another Agent turn
  const selfEcho = Buffer.from(
    JSON.stringify({
      schema: "2.0",
      header: { event_id: "evt_echo_1", event_type: "vc.bot.meeting_activity_v1" },
      event: {
        meeting_activity_items: [
          {
            meeting: { id: "mtg_live_001" },
            activity_type: "chat_message",
            chat_message: {
              message_id: "om_sent_1",
              content: postCall.body.content.text,
              sender: { name: "SCOPE Bot" },
            },
          },
        ],
      },
    }),
    "utf8",
  );
  serverSocket.send(
    encodeFrame({
      seqId: 1003n,
      logId: 2003n,
      service: 9001,
      method: FRAME_METHOD_DATA,
      headers: [{ key: "type", value: "event" }],
      payload: selfEcho,
    }),
  );
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(sendCalls.length, 1, "self-sent message must never trigger recursive agent call");

  // 6. Dispatch implementation composes with git-worktree to isolate cwd in a fresh branch
  const dispatched = await registry.invoke("feishu-meeting", "dispatch-implement", {
    decisionId,
    note: "请实现有界 LRU 并补齐单测",
  });
  assert.equal(dispatched.resultType, "panel/v1");
  assert.equal(spawnedCalls.length, 2);
  assert.notEqual(spawnedCalls[1].cwd, repo, "dispatch-implement should isolate cwd via git-worktree");
  assert.match(spawnedCalls[1].prompt, /推荐方案 A/);
  assert.match(spawnedCalls[1].prompt, /请实现有界 LRU 并补齐单测/);
  assert.match(dispatched.data.branch, /^scope\/meeting-claude-/);

  // 7. Leave meeting & verify persistence on disk
  await registry.invoke("feishu-meeting", "leave-meeting", {});
  assert.ok(apiCalls.some((c) => c.url.endsWith("/open-apis/vc/v1/bots/leave")));
  const persisted = JSON.parse(
    readFileSync(path.join(stateDir, "plugin-data", "feishu-meeting", "state.json"), "utf8"),
  );
  assert.equal(persisted.meeting.active, false);
  assert.ok(persisted.entries.length >= 1);
  assert.ok(persisted.decisions.length >= 2);
});

test("event normalizer, wake trigger matcher, and topbar badge helper handle edge cases", () => {
  const norm = normalizeFeishuEvent({
    header: { event_id: "e1", event_type: "vc.bot.meeting_activity_v1" },
    event: {
      meeting_activity_items: [
        {
          activity_type: "chat_message",
          chat_message: {
            message_id: "c1",
            content: JSON.stringify({ text: "@SCOPE 查下日志" }),
            sender: { name: "李总" },
          },
        },
      ],
    },
  });
  assert.equal(norm.items.length, 1);
  assert.equal(norm.items[0].kind, "chat");
  assert.equal(norm.items[0].text, "@SCOPE 查下日志");
  assert.equal(
    matchWakeTrigger(norm.items[0], { mode: "chat-only", keywords: ["scope"] }),
    true,
  );
  assert.equal(
    matchWakeTrigger(norm.items[0], { mode: "manual", keywords: ["scope"] }),
    false,
  );
  assert.deepEqual(
    buildFeishuTopbarBadge({ wsState: { state: "reconnecting" }, meeting: null }),
    { text: "重连中", tone: "warning" },
  );
  assert.deepEqual(
    buildFeishuTopbarBadge({
      wsState: { state: "connected" },
      meeting: { active: true },
      entriesCount: 12,
      pendingDecisions: 0,
    }),
    { text: "会议中 · 12条", tone: "accent" },
  );
});
