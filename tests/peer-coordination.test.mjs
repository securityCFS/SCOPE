import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { jsonResponse, readJsonBody, requestHandler } from "../bridge/http.mjs";
import { buildSubagentInstructionBlock } from "../bridge/mcp/install-subagent-mcp.mjs";
import { createMcpHandler, MCP_TOOLS } from "../bridge/mcp/subagent-server.mjs";
import { peerCoordinationRoutes } from "../bridge/peer-coordination/routes.mjs";
import { PeerCoordinationService } from "../bridge/peer-coordination/service.mjs";
import {
  classifyPeerTier,
  cloneDefaultPeerCoordPolicy,
  formatPeerInquiryEnvelope,
  isSameCwd,
  normalizeCwdPath,
  normalizePeerCoordPolicy,
  parsePeerInquiryEnvelope,
  peerCoordToolAction,
} from "../lib/peer-coordination.js";

test("normalizePeerCoordPolicy validates strict inputs and clamps permissive inputs", () => {
  const defaults = cloneDefaultPeerCoordPolicy();
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.sameCwd.mode, "ask");
  assert.equal(defaults.sameCwd.allowWake, true);
  assert.equal(defaults.sameCwd.recentActiveMinutes, 120);
  assert.equal(defaults.crossCwdRunning.mode, "ask");
  assert.equal(defaults.crossHostRunning.mode, "ask");
  assert.equal(defaults.defaultDelivery, "steer");
  assert.equal(defaults.maxBroadcastTargets, 5);
  assert.equal(defaults.maxHops, 2);

  // Permissive mode clamps out-of-range numbers and falls back on invalid enums
  const clamped = normalizePeerCoordPolicy({
    enabled: true,
    sameCwd: { mode: "bogus", allowWake: false, recentActiveMinutes: 99999 },
    crossCwdRunning: { mode: "peek" },
    crossHostRunning: { mode: "off" },
    defaultDelivery: "invalid",
    maxBroadcastTargets: 99,
    maxHops: 0,
  });
  assert.equal(clamped.sameCwd.mode, "ask");
  assert.equal(clamped.sameCwd.allowWake, false);
  assert.equal(clamped.sameCwd.recentActiveMinutes, 1440);
  assert.equal(clamped.crossCwdRunning.mode, "peek");
  assert.equal(clamped.crossHostRunning.mode, "off");
  assert.equal(clamped.defaultDelivery, "steer");
  assert.equal(clamped.maxBroadcastTargets, 12);
  assert.equal(clamped.maxHops, 1);

  // Strict mode rejects bad modes / bounds
  assert.throws(
    () => normalizePeerCoordPolicy({ sameCwd: { mode: "admin" } }, { strict: true }),
    /sameCwd\.mode/,
  );
  assert.throws(
    () => normalizePeerCoordPolicy({ sameCwd: { recentActiveMinutes: 2 } }, { strict: true }),
    /5–1440/,
  );
  assert.throws(
    () => normalizePeerCoordPolicy({ maxHops: 9 }, { strict: true }),
    /1–3/,
  );
  assert.throws(
    () => normalizePeerCoordPolicy({ defaultDelivery: "instant" }, { strict: true }),
    /defaultDelivery/,
  );
});

test("normalizeCwdPath, isSameCwd, inquiry envelope round-trip, and peerCoordToolAction", () => {
  assert.equal(normalizeCwdPath("\\\\?\\D:\\Codespace\\SCOPE\\"), "d:/Codespace/SCOPE");
  assert.equal(isSameCwd("C:\\work\\app\\", "c:/work/app"), true);
  assert.equal(isSameCwd("/home/dev/repo/", "/home/dev/repo"), true);
  assert.equal(isSameCwd("/home/dev/repo-a", "/home/dev/repo-b"), false);

  const raw = formatPeerInquiryEnvelope({
    inquiryId: "inq-abcdef123456",
    hop: 2,
    maxHops: 3,
    callerProvider: "claude",
    callerHost: "@local",
    callerCwd: "/home/dev/repo",
    callerTitle: "Auth Refactor",
    question: "Are you currently modifying middleware.ts?\nPlease confirm.",
  });
  const parsed = parsePeerInquiryEnvelope(raw);
  assert.ok(parsed);
  assert.equal(parsed.inquiryId, "inq-abcdef123456");
  assert.equal(parsed.hop, 2);
  assert.equal(parsed.maxHops, 3);
  assert.match(parsed.fromLabel, /Claude Code/);
  assert.match(parsed.fromLabel, /Auth Refactor/);
  assert.equal(parsed.question, "Are you currently modifying middleware.ts?\nPlease confirm.");
  assert.equal(parsed.preview, "Are you currently modifying middleware.ts?");
  assert.equal(parsePeerInquiryEnvelope("Normal user message"), null);

  assert.equal(peerCoordToolAction("peer_list"), "list");
  assert.equal(peerCoordToolAction("mcp__scope-subagent__peer_peek"), "peek");
  assert.equal(peerCoordToolAction("Run scope_subagent:peer_ask"), "ask");
  assert.equal(peerCoordToolAction("scope-subagent/peer_reply"), "reply");
  assert.equal(peerCoordToolAction("subagent_spawn"), null);
});

test("classifyPeerTier enforces 3-tier access matrix, wake rules, locks, and federation boundaries", () => {
  const now = 1_750_000_000_000;
  const caller = {
    host: "@local",
    provider: "claude",
    sessionId: "caller-1",
    key: '["@local","claude","caller-1"]',
    cwd: "/work/repo-a",
  };
  const policy = cloneDefaultPeerCoordPolicy();

  // Self, archived, and subagent are always hidden
  assert.equal(
    classifyPeerTier(caller, { ...caller, running: true }, policy, now),
    null,
  );
  assert.equal(
    classifyPeerTier(
      caller,
      { host: "@local", provider: "codex", sessionId: "arch-1", cwd: "/work/repo-a", running: true, archived: true },
      policy,
      now,
    ),
    null,
  );
  assert.equal(
    classifyPeerTier(
      caller,
      { host: "@local", provider: "codex", sessionId: "sub-1", cwd: "/work/repo-a", running: true, isSubagent: true },
      policy,
      now,
    ),
    null,
  );

  // Master switch off hides everything
  assert.equal(
    classifyPeerTier(
      caller,
      { host: "@local", provider: "codex", sessionId: "peer-1", cwd: "/work/repo-a", running: true },
      { ...policy, enabled: false },
      now,
    ),
    null,
  );

  // Tier 1: same_cwd recent idle is wakeable when allowWake=true, blocked when allowWake=false
  const recentIdle = {
    host: "@local",
    provider: "codex",
    sessionId: "idle-same",
    cwd: "/work/repo-a/",
    running: false,
    resident: false,
    updatedAt: now - 30 * 60_000,
  };
  const t1Wake = classifyPeerTier(caller, recentIdle, policy, now);
  assert.equal(t1Wake?.tier, "same_cwd");
  assert.equal(t1Wake?.liveness, "recent_idle");
  assert.equal(t1Wake?.canPeek, true);
  assert.equal(t1Wake?.canAsk, true);
  assert.equal(t1Wake?.canWake, true);

  const t1NoWake = classifyPeerTier(
    caller,
    recentIdle,
    { ...policy, sameCwd: { ...policy.sameCwd, allowWake: false } },
    now,
  );
  assert.equal(t1NoWake?.canPeek, true);
  assert.equal(t1NoWake?.canAsk, false);
  assert.equal(t1NoWake?.canWake, false);
  assert.equal(t1NoWake?.askBlockedReason, "wake_disabled");

  // Expired idle session outside recentActiveMinutes is hidden
  assert.equal(
    classifyPeerTier(
      caller,
      { ...recentIdle, updatedAt: now - 180 * 60_000 },
      policy,
      now,
    ),
    null,
  );

  // Tier 2: cross_cwd_running allows running only, never idle or resident
  const crossCwdRunning = {
    host: "@local",
    provider: "antigravity",
    sessionId: "other-dir-run",
    cwd: "/work/repo-b",
    running: true,
    updatedAt: now,
  };
  const t2Run = classifyPeerTier(caller, crossCwdRunning, policy, now);
  assert.equal(t2Run?.tier, "cross_cwd_running");
  assert.equal(t2Run?.canPeek, true);
  assert.equal(t2Run?.canAsk, true);
  assert.equal(t2Run?.canWake, false);

  assert.equal(
    classifyPeerTier(caller, { ...crossCwdRunning, running: false, resident: true }, policy, now),
    null,
  );

  // Tier 2 peek-only mode blocks ask
  const t2Peek = classifyPeerTier(
    caller,
    crossCwdRunning,
    { ...policy, crossCwdRunning: { mode: "peek" } },
    now,
  );
  assert.equal(t2Peek?.canPeek, true);
  assert.equal(t2Peek?.canAsk, false);
  assert.equal(t2Peek?.askBlockedReason, "policy_peek_only");

  // Tier 3: cross_host_running allows running on SSH host, blocks idle, keeps peer:* read-only
  const remoteRun = {
    host: "gpu-box",
    provider: "codex",
    sessionId: "gpu-run",
    cwd: "/work/repo-a",
    running: true,
    updatedAt: now,
  };
  const t3Run = classifyPeerTier(caller, remoteRun, policy, now);
  assert.equal(t3Run?.tier, "cross_host_running");
  assert.equal(t3Run?.canAsk, true);
  assert.equal(t3Run?.canWake, false);

  assert.equal(
    classifyPeerTier(caller, { ...remoteRun, running: false, resident: true }, policy, now),
    null,
  );

  const federated = classifyPeerTier(
    caller,
    { ...remoteRun, host: "peer:lab-box" },
    policy,
    now,
  );
  assert.equal(federated?.tier, "cross_host_running");
  assert.equal(federated?.canPeek, true);
  assert.equal(federated?.canAsk, false);
  assert.equal(federated?.askBlockedReason, "peer_federation_readonly");

  // External lock forces read-only peek
  const locked = classifyPeerTier(
    caller,
    { ...remoteRun, externalLocked: true },
    policy,
    now,
  );
  assert.equal(locked?.canPeek, true);
  assert.equal(locked?.canAsk, false);
  assert.equal(locked?.askBlockedReason, "locked_by_external_terminal");
});

test("PeerCoordinationService supports tiered discovery, zero-disturbance peek, wake, instant peer_reply, cycle & hop guards, and persistence", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "scope-peer-coord-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const nowMs = Date.now();
  const sentCalls = [];
  const wokenCodex = [];
  const connectedCodex = new Set();

  const cliSessions = new Map([
    [
      "cli:same-run-agy",
      {
        key: "cli:same-run-agy",
        host: "@local",
        provider: "antigravity",
        sessionId: "agy-same-1",
        cwd: "/work/repo-a",
        title: "AGY Same Dir Running",
        status: "running",
        managed: true,
        updatedAt: nowMs,
        turns: [
          {
            id: "t-agy-1",
            prompt: "Investigate GPU training",
            status: "running",
            events: [{ kind: "tool", name: "Bash" }],
            partial: "Inspecting loss curve",
            text: "",
          },
        ],
      },
    ],
    [
      "cli:cross-cwd-claude",
      {
        key: "cli:cross-cwd-claude",
        host: "@local",
        provider: "claude",
        sessionId: "claude-other-dir",
        cwd: "/work/repo-b",
        title: "Claude Other Dir Running",
        status: "running",
        managed: true,
        updatedAt: nowMs - 5_000,
        turns: [{ id: "t-c-1", status: "running", events: [], text: "" }],
      },
    ],
    [
      "cli:stale-completed-same",
      {
        key: "cli:stale-completed-same",
        host: "@local",
        provider: "claude",
        sessionId: "stale-completed-same",
        cwd: "/work/repo-a",
        title: "Old Completed CLI Session",
        status: "completed",
        managed: true,
        updatedAt: nowMs - 5 * 60 * 60_000,
        turns: [{ id: "t-old", status: "completed", events: [], text: "old" }],
      },
    ],
  ]);

  const catalogEntries = [
    {
      key: '["@local","claude","caller-claude"]',
      host: "@local",
      provider: "claude",
      sessionId: "caller-claude",
      cwd: "/work/repo-a",
      title: "Caller Claude",
      updatedAt: nowMs,
    },
    {
      key: '["@local","claude","idle-same-claude"]',
      host: "@local",
      provider: "claude",
      sessionId: "idle-same-claude",
      cwd: "/work/repo-a",
      title: "Idle Same Dir Claude",
      updatedAt: nowMs - 15 * 60_000,
    },
    {
      key: '["@local","codex","idle-same-codex"]',
      host: "@local",
      provider: "codex",
      sessionId: "idle-same-codex",
      cwd: "/work/repo-a",
      title: "Idle Same Dir Codex",
      updatedAt: nowMs - 20 * 60_000,
    },
    {
      key: '["@local","claude","idle-other-dir"]',
      host: "@local",
      provider: "claude",
      sessionId: "idle-other-dir",
      cwd: "/work/repo-b",
      title: "Idle Other Dir Should Hide",
      updatedAt: nowMs - 5 * 60_000,
    },
  ];

  let codexReplyText = "Initial codex summary";
  const snapshot = {
    hosts: [
      { alias: "@local", reachable: true, agents: [] },
      {
        alias: "gpu-box",
        reachable: true,
        agents: [
          {
            status: "working",
            cwd: "/remote/train",
            title: "GPU Box Codex Worker",
            rollout: {
              id: "gpu-codex-1",
              cwd: "/remote/train",
              firstUser: "GPU Box Codex Worker",
              lastEventAt: nowMs,
            },
          },
        ],
      },
      {
        alias: "peer:lab-box",
        reachable: true,
        agents: [
          {
            status: "working",
            cwd: "/lab/sim",
            title: "Federated Lab Worker",
            rollout: {
              id: "lab-codex-1",
              cwd: "/lab/sim",
              firstUser: "Federated Lab Worker",
              lastEventAt: nowMs,
            },
          },
        ],
      },
    ],
  };

  const service = await new PeerCoordinationService({
    stateDirectory: stateDir,
    getSnapshot: () => snapshot,
    cliConversations: {
      sessions: cliSessions,
      entries: () => [...cliSessions.values()],
      read: async () => {},
    },
    sessionCatalog: {
      state: () => ({ state: { entries: catalogEntries } }),
    },
    appServerManager: {
      isConnected: (h, sid) => connectedCodex.has(`${h}:${sid}`) || (h === "gpu-box" && sid === "gpu-codex-1"),
      sessionRecords: () => [
        { host: "gpu-box", sessionId: "gpu-codex-1", status: "working", cwd: "/remote/train", title: "GPU Box Codex Worker" },
      ],
    },
    readSession: async ({ sessionId }) => {
      if (sessionId === "agy-same-1") {
        return { summary: "[Assistant]\nTraining epoch 42", lastAssistantText: "Training epoch 42" };
      }
      if (sessionId === "idle-same-codex") {
        return { summary: `[Assistant]\n${codexReplyText}`, lastAssistantText: codexReplyText };
      }
      return { summary: `[Assistant]\nSummary for ${sessionId}`, lastAssistantText: `Last reply ${sessionId}` };
    },
    wakeCodexSession: async ({ host, sessionId }) => {
      wokenCodex.push({ host, sessionId });
      connectedCodex.add(`${host}:${sessionId}`);
    },
    sendSession: async (opts) => {
      sentCalls.push(opts);
      // Simulate waking idle-same-claude producing a new completed turn reply
      if (opts.sessionId === "idle-same-claude") {
        cliSessions.set(opts.key, {
          key: opts.key,
          host: opts.host,
          provider: opts.provider,
          sessionId: opts.sessionId,
          cwd: opts.cwd,
          status: "completed",
          managed: true,
          updatedAt: Date.now(),
          turns: [
            {
              id: "woken-turn-1",
              prompt: opts.prompt,
              status: "completed",
              events: [{ kind: "assistant", text: "Yes, I owned the auth migration.", at: Date.now() }],
              text: "Yes, I owned the auth migration.",
            },
          ],
        });
      }
      if (opts.sessionId === "idle-same-codex") {
        codexReplyText = "Codex woken: I own build pipeline.";
      }
      return { ok: true, deliveryMode: opts.deliveryMode === "auto" ? "turn" : opts.deliveryMode };
    },
  }).load();

  const caller = {
    host: "@local",
    provider: "claude",
    sessionId: "caller-claude",
    key: '["@local","claude","caller-claude"]',
    cwd: "/work/repo-a",
  };

  // 1. Tiered discovery finds all 3 tiers and hides self + idle cross-cwd
  const listed = service.listPeers({ caller });
  assert.equal(listed.enabled, true);
  assert.equal(listed.counts.same_cwd, 3); // agy-same-1, idle-same-claude, idle-same-codex
  assert.equal(listed.counts.cross_cwd_running, 1); // claude-other-dir (idle-other-dir hidden!)
  assert.equal(listed.counts.cross_host_running, 2); // gpu-codex-1 + peer:lab-box
  assert.ok(!listed.peers.some((p) => p.sessionId === "caller-claude"));
  assert.ok(!listed.peers.some((p) => p.sessionId === "idle-other-dir"));
  assert.ok(!listed.peers.some((p) => p.sessionId === "stale-completed-same"));

  const agyPeer = listed.peers.find((p) => p.sessionId === "agy-same-1");
  const idleClaudePeer = listed.peers.find((p) => p.sessionId === "idle-same-claude");
  const idleCodexPeer = listed.peers.find((p) => p.sessionId === "idle-same-codex");
  const labPeer = listed.peers.find((p) => p.host === "peer:lab-box");
  assert.equal(labPeer.canPeek, true);
  assert.equal(labPeer.canAsk, false);
  assert.equal(labPeer.askBlockedReason, "peer_federation_readonly");

  // 2. peer_peek is strictly read-only and never invokes sendSession or wakeCodexSession
  const peeked = await service.peekPeers({
    caller,
    peerIds: [agyPeer.peerId, labPeer.peerId],
    query: "Check GPU training",
  });
  assert.equal(peeked.results.length, 2);
  assert.equal(peeked.results[0].ok, true);
  assert.equal(peeked.results[0].lastAssistantText, "Training epoch 42");
  assert.equal(peeked.results[1].ok, true);
  assert.equal(peeked.results[1].canAsk, false);
  assert.equal(sentCalls.length, 0);
  assert.equal(wokenCodex.length, 0);

  // 3. Asking idle same-cwd Claude & Codex wakes both and returns their replies
  const askWoke = await service.askPeers({
    caller,
    peerIds: [idleClaudePeer.peerId, idleCodexPeer.peerId, labPeer.peerId],
    question: "Who owns auth and build?",
    waitSec: 5,
  });
  assert.equal(askWoke.status, "completed");
  const rClaude = askWoke.results.find((r) => r.peerId === idleClaudePeer.peerId);
  const rCodex = askWoke.results.find((r) => r.peerId === idleCodexPeer.peerId);
  const rLab = askWoke.results.find((r) => r.peerId === labPeer.peerId);
  assert.equal(rClaude.status, "answered");
  assert.equal(rClaude.woke, true);
  assert.match(rClaude.answer, /auth migration/);
  assert.equal(rCodex.status, "answered");
  assert.equal(rCodex.woke, true);
  assert.equal(wokenCodex.length, 1);
  assert.match(rCodex.answer, /build pipeline/);
  assert.equal(rLab.status, "denied");
  assert.equal(rLab.reason, "peer_federation_readonly");

  // 4. Instant peer_reply + automatic A -> B -> A cycle detection + maxHops guard
  let capturedInquiryId = "";
  const origSend = service.sendSession;
  service.sendSession = async (opts) => {
    const parsed = parsePeerInquiryEnvelope(opts.prompt);
    capturedInquiryId = parsed?.inquiryId || "";
    // While inquiry A -> B is active, B trying to ask A back must be denied as cycle_detected!
    if (opts.sessionId === "agy-same-1" && capturedInquiryId) {
      setTimeout(async () => {
        const backRes = await service.askPeers({
          caller: {
            host: "@local",
            provider: "antigravity",
            sessionId: "agy-same-1",
            key: "cli:same-run-agy",
            cwd: "/work/repo-a",
          },
          peerIds: ['["@local","claude","caller-claude"]'],
          question: "Loop back test",
          waitSec: 1,
        });
        assert.equal(backRes.hop, 2);
        assert.equal(backRes.results[0].status, "denied");
        assert.equal(backRes.results[0].reason, "cycle_detected");

        // Now reply explicitly via peer_reply to wake caller immediately
        service.replyInquiry({
          caller: {
            host: "@local",
            provider: "antigravity",
            sessionId: "agy-same-1",
            key: "cli:same-run-agy",
          },
          inquiryId: capturedInquiryId,
          answer: "No, I am only tuning CUDA kernels.",
        });
      }, 30);
    }
    return origSend(opts);
  };

  const askLive = await service.askPeers({
    caller,
    peerIds: [agyPeer.peerId],
    question: "Are you editing the web UI?",
    waitSec: 10,
  });
  assert.equal(askLive.results[0].status, "answered");
  assert.equal(askLive.results[0].deliveryMode, "steer");
  assert.equal(askLive.results[0].repliedVia, "peer_reply");
  assert.equal(askLive.results[0].answer, "No, I am only tuning CUDA kernels.");

  // Verify steered implicit reply ignores pre-steer interrupted assistant chunks and matches only post-inquiry assistant events
  const claudeTarget = listed.peers.find((p) => p.sessionId === "claude-other-dir");
  const claudeSession = cliSessions.get("cli:cross-cwd-claude");
  service.sendSession = async (opts) => {
    assert.equal(opts.deliveryMode, "steer");
    const t0 = Date.now();
    // Pre-steer interrupted assistant chunk emitted right before the inquiry user event arrives
    claudeSession.turns[0].events.push({ kind: "assistant", text: "stale interrupted pre-steer text", at: t0 + 10 });
    setTimeout(() => {
      claudeSession.turns[0].events.push({ kind: "user", text: opts.prompt, at: t0 + 30 });
    }, 25);
    setTimeout(() => {
      claudeSession.turns[0].events.push({ kind: "assistant", text: "Steered reply from Claude!", at: t0 + 60 });
    }, 55);
    return { ok: true, deliveryMode: "steer" };
  };
  const askSteerImplicit = await service.askPeers({
    caller,
    peerIds: [claudeTarget.peerId],
    question: "Quick check via steer",
    waitSec: 5,
  });
  assert.equal(askSteerImplicit.results[0].status, "answered");
  assert.equal(askSteerImplicit.results[0].deliveryMode, "steer");
  assert.equal(askSteerImplicit.results[0].answer, "Steered reply from Claude!");
  service.sendSession = origSend;

  // Exceeding maxHops fails closed with 409
  await assert.rejects(
    service.askPeers({
      caller,
      peerIds: [agyPeer.peerId],
      question: "Too deep",
      hop: 3,
      waitSec: 1,
    }),
    /最大级联跳数上限/,
  );

  // 5. Policy updates persist to disk and reload cleanly
  await service.updatePolicy({
    enabled: true,
    sameCwd: { mode: "peek", allowWake: false, recentActiveMinutes: 60 },
    crossCwdRunning: { mode: "off" },
    crossHostRunning: { mode: "peek" },
    defaultDelivery: "queue",
    maxBroadcastTargets: 3,
    maxHops: 1,
  });

  const reloaded = await new PeerCoordinationService({
    stateDirectory: stateDir,
    getSnapshot: () => snapshot,
    cliConversations: { sessions: cliSessions, entries: () => [...cliSessions.values()] },
    sessionCatalog: { state: () => ({ state: { entries: catalogEntries } }) },
    appServerManager: { isConnected: () => false, sessionRecords: () => [] },
    readSession: async () => null,
    sendSession: async () => ({ ok: true }),
  }).load();

  const p = reloaded.getPolicy();
  assert.equal(p.sameCwd.mode, "peek");
  assert.equal(p.sameCwd.allowWake, false);
  assert.equal(p.sameCwd.recentActiveMinutes, 60);
  assert.equal(p.crossCwdRunning.mode, "off");
  assert.equal(p.crossHostRunning.mode, "peek");
  assert.equal(p.defaultDelivery, "queue");
  assert.equal(p.maxBroadcastTargets, 3);
  assert.equal(p.maxHops, 1);

  const reset = await reloaded.resetPolicy();
  assert.deepEqual(reset, cloneDefaultPeerCoordPolicy());
});

test("peerCoordinationRoutes auth & MCP peer_list / peer_peek / peer_ask / peer_reply round-trip", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "scope-peer-http-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const validToken = "scope-peer-test-token-1234567890";
  const cliSessions = new Map([
    [
      "cli:peer-b",
      {
        key: "cli:peer-b",
        host: "@local",
        provider: "claude",
        sessionId: "sid-peer-b",
        cwd: "/work/demo",
        title: "Peer B Worker",
        status: "running",
        managed: true,
        updatedAt: Date.now(),
        turns: [{ id: "t-1", status: "running", events: [], text: "" }],
      },
    ],
  ]);

  let latestInquiryId = "";
  const service = await new PeerCoordinationService({
    stateDirectory: stateDir,
    getSnapshot: () => ({ hosts: [{ alias: "@local", reachable: true, agents: [] }] }),
    cliConversations: {
      sessions: cliSessions,
      entries: () => [...cliSessions.values()],
      read: async () => {},
    },
    sessionCatalog: { state: () => ({ state: { entries: [] } }) },
    appServerManager: { isConnected: () => false, sessionRecords: () => [] },
    readSession: async () => ({
      summary: "[Assistant]\nHandling auth endpoint",
      lastAssistantText: "Handling auth endpoint",
    }),
    sendSession: async (opts) => {
      const parsed = parsePeerInquiryEnvelope(opts.prompt);
      latestInquiryId = parsed?.inquiryId || "";
      setTimeout(() => {
        service.replyInquiry({
          caller: { host: "@local", provider: "claude", sessionId: "sid-peer-b", key: "cli:peer-b" },
          inquiryId: latestInquiryId,
          answer: "Yes, I am handling /api/auth.",
        });
      }, 20);
      return { ok: true, deliveryMode: opts.deliveryMode === "queue" ? "queue" : "steer" };
    },
  }).load();

  const route = peerCoordinationRoutes(service, {
    readJsonBody,
    jsonResponse,
    trustedOrigins: new Set(["http://localhost:3000"]),
    verifyToken: (tok) => tok === validToken,
  });

  const server = http.createServer(
    requestHandler(
      async (req, res, url) => {
        if (!(await route(req, res, url))) jsonResponse(res, 404, { error: "not found" });
      },
      { host: "127.0.0.1", trustedOrigins: new Set(["http://localhost:3000"]) },
    ),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const bridgeUrl = `http://127.0.0.1:${server.address().port}`;

  // Untrusted origin rejected
  const evil = await fetch(`${bridgeUrl}/api/peer-coordination/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(evil.status, 403);

  // Active ask without Origin or Token rejected
  const unauthAsk = await fetch(`${bridgeUrl}/api/peer-coordination/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question: "hi", broadcast: "same_cwd" }),
  });
  assert.equal(unauthAsk.status, 403);

  // CORS preflight allows POST for browser Settings UI saves
  const preflight = await fetch(`${bridgeUrl}/api/peer-coordination/config`, {
    method: "OPTIONS",
    headers: { Origin: "http://localhost:3000" },
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-methods") || "", /POST/);

  // Trusted browser origin POST config save succeeds
  const postCfg = await fetch(`${bridgeUrl}/api/peer-coordination/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
    body: JSON.stringify({ policy: { ...cloneDefaultPeerCoordPolicy(), maxBroadcastTargets: 4 } }),
  });
  assert.equal(postCfg.status, 200);
  const cfgData = await postCfg.json();
  assert.equal(cfgData.policy.maxBroadcastTargets, 4);

  // Loopback UI config save (gateway stripped Origin) also succeeds
  const loopbackCfg = await fetch(`${bridgeUrl}/api/peer-coordination/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ policy: { ...cloneDefaultPeerCoordPolicy(), maxBroadcastTargets: 4 } }),
  });
  assert.equal(loopbackCfg.status, 200);

  // MCP handler lists all 12 tools and executes peer_list -> peer_peek -> peer_ask
  assert.ok(MCP_TOOLS.some((tool) => tool.name === "peer_list"));
  assert.ok(MCP_TOOLS.some((tool) => tool.name === "peer_peek"));
  assert.ok(MCP_TOOLS.some((tool) => tool.name === "peer_ask"));
  assert.ok(MCP_TOOLS.some((tool) => tool.name === "peer_reply"));

  const mcp = createMcpHandler({
    bridgeUrl,
    env: {
      SCOPE_PARENT_HOST: "@local",
      SCOPE_PARENT_PROVIDER: "antigravity",
      SCOPE_PARENT_SESSION_ID: "agy-caller-1",
      SCOPE_PARENT_CWD: "/work/demo",
    },
    tokenLoader: () => validToken,
  });

  const listRes = await mcp({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "peer_list", arguments: {} },
  });
  assert.equal(Boolean(listRes.result.isError), false);
  const listed = JSON.parse(listRes.result.content[0].text);
  assert.equal(listed.peers.length, 1);
  const peerId = listed.peers[0].peerId;

  const peekRes = await mcp({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "peer_peek", arguments: { peerIds: [peerId] } },
  });
  assert.equal(Boolean(peekRes.result.isError), false);
  const peeked = JSON.parse(peekRes.result.content[0].text);
  assert.equal(peeked.results[0].lastAssistantText, "Handling auth endpoint");

  const askRes = await mcp({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "peer_ask", arguments: { peerIds: [peerId], question: "Who owns /api/auth?", waitSec: 5 } },
  });
  assert.equal(Boolean(askRes.result.isError), false);
  const asked = JSON.parse(askRes.result.content[0].text);
  assert.equal(asked.results[0].status, "answered");
  assert.equal(asked.results[0].answer, "Yes, I am handling /api/auth.");

  // Prompt instruction block includes tiered peer coordination tools
  const promptBlock = buildSubagentInstructionBlock("claude");
  assert.match(promptBlock, /peer_list/);
  assert.match(promptBlock, /peer_peek/);
  assert.match(promptBlock, /peer_ask/);
  assert.match(promptBlock, /peer_reply/);
});
