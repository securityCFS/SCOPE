import assert from "node:assert/strict";
import test from "node:test";
import {
  historyContainsTurn,
  historyContainsUserPrompt,
  visibleSpoolTurns,
} from "../lib/native-history.js";
import {
  isFallbackSessionTitle,
  mergeCatalogEntries,
} from "../lib/session-catalog-merge.js";

test("mergeCatalogEntries prefers canonical native disk metadata over stale local managed records", () => {
  const now = Date.parse("2026-12-13T03:15:00Z");
  const nativeEntries = [
    {
      key: JSON.stringify(["gpu-box", "antigravity", "74ef969f-1b63-4ba2-8ded-53a81b682d42"]),
      host: "gpu-box",
      provider: "antigravity",
      sessionId: "74ef969f-1b63-4ba2-8ded-53a81b682d42",
      cwd: "/home/dev/workspace/project-alpha",
      title: "Training 27B Model Evaluation",
      model: "",
      updatedAt: "2026-12-13 02:52:06.145328442+00:00",
      phase: "active",
      profile: "work",
      historyVersion: "v-dec13",
      activeSubagents: 0,
    },
    {
      key: JSON.stringify(["gpu-box", "claude", "dc43f0cc-d0c9-4da8-95f7-4e22d46b18cd"]),
      host: "gpu-box",
      provider: "claude",
      sessionId: "dc43f0cc-d0c9-4da8-95f7-4e22d46b18cd",
      cwd: "/home/dev/workspace/project-beta",
      title: "Resume benchmark evaluation pipeline",
      model: "",
      updatedAt: Date.parse("2026-12-05T09:35:00Z"),
      phase: "active",
      historyVersion: "v-dec05",
      activeSubagents: 0,
    },
    {
      key: JSON.stringify(["gpu-box", "claude", "f9886ce2-1111-2222-3333-444455556666"]),
      host: "gpu-box",
      provider: "claude",
      sessionId: "f9886ce2-1111-2222-3333-444455556666",
      cwd: "/home/dev/workspace/scope",
      title: "claude · f9886ce2",
      model: "",
      updatedAt: Date.parse("2026-12-12T01:00:00Z"),
      phase: "active",
      historyVersion: "v-stub",
      activeSubagents: 0,
    },
  ];
  const managedEntries = [
    // Stale local record from Nov 30 with old prompt as title and stale working subagent count
    {
      key: JSON.stringify(["gpu-box", "antigravity", "74ef969f-1b63-4ba2-8ded-53a81b682d42"]),
      host: "gpu-box",
      provider: "antigravity",
      sessionId: "74ef969f-1b63-4ba2-8ded-53a81b682d42",
      cwd: "/home/dev",
      title: "旧的局部追问消息",
      model: "gemini-4-neon-high",
      status: "completed",
      updatedAt: Date.parse("2026-11-30T09:23:00Z"),
      managed: true,
      activeSubagents: 2,
    },
    // Old completed session whose managed updatedAt was erroneously bumped on restart > 60s ago
    {
      key: "cli:75b0285b-867e-4f3e-ac7e-9226a3f660c7",
      host: "gpu-box",
      provider: "claude",
      sessionId: "dc43f0cc-d0c9-4da8-95f7-4e22d46b18cd",
      cwd: "/home/dev",
      title: "换成这张吧",
      model: "claude-opus-4-6",
      status: "completed",
      updatedAt: Date.parse("2026-12-13T03:07:49Z"),
      managed: true,
      activeSubagents: 0,
    },
    // Native title is a fallback stub ("claude · f9886ce2"), so preserve managed title
    {
      key: JSON.stringify(["gpu-box", "claude", "f9886ce2-1111-2222-3333-444455556666"]),
      host: "gpu-box",
      provider: "claude",
      sessionId: "f9886ce2-1111-2222-3333-444455556666",
      cwd: "/home/dev/workspace/scope",
      title: "有意义的会话标题",
      model: "claude-sonnet-4-6",
      status: "completed",
      updatedAt: Date.parse("2026-12-12T01:00:05Z"),
      managed: true,
      activeSubagents: 0,
    },
  ];

  const merged = mergeCatalogEntries(nativeEntries, managedEntries, now);
  assert.equal(merged.length, 3);

  const agy = merged.find((e) => e.sessionId === "74ef969f-1b63-4ba2-8ded-53a81b682d42");
  assert.equal(agy.updatedAt, "2026-12-13 02:52:06.145328442+00:00");
  assert.equal(agy.title, "Training 27B Model Evaluation");
  assert.equal(agy.cwd, "/home/dev/workspace/project-alpha");
  assert.equal(agy.profile, "work");
  assert.equal(agy.activeSubagents, 0);

  const dc = merged.find((e) => e.sessionId === "dc43f0cc-d0c9-4da8-95f7-4e22d46b18cd");
  assert.equal(dc.updatedAt, Date.parse("2026-12-05T09:35:00Z"));
  assert.equal(dc.title, "Resume benchmark evaluation pipeline");
  assert.equal(dc.cwd, "/home/dev/workspace/project-beta");

  const stub = merged.find((e) => e.sessionId === "f9886ce2-1111-2222-3333-444455556666");
  assert.equal(stub.title, "有意义的会话标题");
});

test("mergeCatalogEntries preserves fresh local completion and live running session metadata", () => {
  const now = Date.parse("2026-12-13T03:15:00Z");
  const nativeEntries = [
    {
      key: JSON.stringify(["gpu-box", "antigravity", "run-1"]),
      host: "gpu-box",
      provider: "antigravity",
      sessionId: "run-1",
      cwd: "/work",
      title: "Active Session",
      model: "",
      updatedAt: now - 120_000,
      activeSubagents: 0,
    },
    {
      key: JSON.stringify(["gpu-box", "claude", "just-done"]),
      host: "gpu-box",
      provider: "claude",
      sessionId: "just-done",
      cwd: "/work",
      title: "Just Done",
      model: "",
      updatedAt: now - 30_000,
      activeSubagents: 0,
    },
  ];
  const managedEntries = [
    {
      key: JSON.stringify(["gpu-box", "antigravity", "run-1"]),
      host: "gpu-box",
      provider: "antigravity",
      sessionId: "run-1",
      cwd: "/work",
      title: "Old local title",
      model: "",
      status: "running",
      updatedAt: now - 2_000,
      activeSubagents: 3,
      managed: true,
    },
    {
      key: JSON.stringify(["gpu-box", "claude", "just-done"]),
      host: "gpu-box",
      provider: "claude",
      sessionId: "just-done",
      cwd: "/work",
      title: "Just Done",
      model: "",
      status: "completed",
      updatedAt: now - 5_000,
      activeSubagents: 0,
      managed: true,
    },
  ];
  const merged = mergeCatalogEntries(nativeEntries, managedEntries, now);
  const running = merged.find((e) => e.sessionId === "run-1");
  assert.equal(running.updatedAt, now - 2_000);
  assert.equal(running.activeSubagents, 3);
  assert.equal(running.title, "Active Session");

  const justDone = merged.find((e) => e.sessionId === "just-done");
  assert.equal(justDone.updatedAt, now - 5_000);
});

test("isFallbackSessionTitle identifies empty, UUID, and provider-prefix placeholders", () => {
  assert.equal(isFallbackSessionTitle("", "abc"), true);
  assert.equal(isFallbackSessionTitle("f7647f60-d0fc-4543-b826-7de035eda5ec"), true);
  assert.equal(isFallbackSessionTitle("claude · f9886ce2"), true);
  assert.equal(isFallbackSessionTitle("codex · 01a267d4"), true);
  assert.equal(isFallbackSessionTitle("Paper Writing Plan"), false);
});

test("visibleSpoolTurns drops stale cross-instance turns older than loaded disk tail or superseded by newer user turns", () => {
  const dec12 = Date.parse("2026-12-12T18:00:00Z");
  const dec13 = Date.parse("2026-12-13T02:52:00Z");
  const messages = [
    { role: "user", text: "新进展如何？", createdAt: new Date(dec12).toISOString() },
    { role: "assistant", text: "正在运行实验", createdAt: new Date(dec12 + 30_000).toISOString() },
    { role: "user", text: "正式实验一下吧", createdAt: new Date(dec13 - 60_000).toISOString() },
    { role: "assistant", text: "评测环境已完成检出。", createdAt: new Date(dec13).toISOString() },
  ];

  const staleNov30 = {
    id: "old-1",
    status: "completed",
    prompt: "十一月的旧消息",
    text: "十一月的旧回复",
    createdAt: Date.parse("2026-11-30T08:26:00Z"),
  };
  const staleSuperseded = {
    id: "old-2",
    status: "completed",
    prompt: "中午发的一条消息",
    text: "回复格式与落盘略有不同的旧回复",
    createdAt: dec12 + 60_000,
    completedAt: dec12 + 120_000,
  };
  const freshUnflushed = {
    id: "fresh-1",
    status: "completed",
    prompt: "刚刚发完还没落盘的消息",
    text: "刚刚生成的最终回复",
    createdAt: dec13 + 10_000,
    completedAt: dec13 + 15_000,
  };
  const liveRunning = {
    id: "live-1",
    status: "running",
    prompt: "正在跑的新任务",
    text: "",
    createdAt: dec13 + 20_000,
  };

  assert.deepEqual(
    visibleSpoolTurns(messages, [staleNov30, staleSuperseded]).map((t) => t.id),
    [],
  );
  assert.deepEqual(
    visibleSpoolTurns(messages, [staleNov30, staleSuperseded, freshUnflushed, liveRunning]).map(
      (t) => t.id,
    ),
    ["fresh-1", "live-1"],
  );
});

test("historyContainsTurn matches multi-step AGY assistant replies split across separate disk messages", () => {
  const t0 = Date.parse("2026-12-05T06:31:00Z");
  const messages = [
    { role: "user", text: "去实际评测一下", createdAt: new Date(t0 + 1000).toISOString() },
    {
      role: "assistant",
      text: "正在启动评测脚本，几秒后汇报完整结果。",
      createdAt: new Date(t0 + 10_000).toISOString(),
    },
    {
      role: "assistant",
      text: "评测全部完成：主要指标已通过校验，全部结果已归档到日志目录。",
      createdAt: new Date(t0 + 40_000).toISOString(),
    },
  ];
  const concatenatedTurn = {
    id: "agy-multi",
    status: "completed",
    prompt: "去实际评测一下",
    text: "正在启动评测脚本，几秒后汇报完整结果。评测全部完成：主要指标已通过校验，全部结果已归档到日志目录。",
    createdAt: t0,
    completedAt: t0 + 42_000,
  };
  assert.equal(historyContainsTurn(messages, concatenatedTurn), true);
  assert.deepEqual(visibleSpoolTurns(messages, [concatenatedTurn]), []);
});

test("mergeCatalogEntries propagates cross-server scopeRun active state onto unmanaged and stale managed entries", () => {
  const now = Date.parse("2026-12-13T07:20:00Z");
  const nativeEntries = [
    {
      key: JSON.stringify(["gpu-box", "claude", "remote-live-1"]),
      host: "gpu-box",
      provider: "claude",
      sessionId: "remote-live-1",
      cwd: "/home/dev/project",
      title: "Remote Active Claude",
      model: "",
      updatedAt: now - 60_000,
      phase: "active",
      activeSubagents: 0,
      scopeRun: {
        active: true,
        runId: "run-abc",
        status: "waiting_permission",
        pid: 4242,
        updatedAt: now - 1_500,
        waitingPermissions: 1,
        activeSubagents: 2,
      },
    },
    {
      key: JSON.stringify(["gpu-box", "antigravity", "remote-live-2"]),
      host: "gpu-box",
      provider: "antigravity",
      sessionId: "remote-live-2",
      cwd: "/home/dev/project",
      title: "Remote Active AGY",
      model: "",
      updatedAt: now - 120_000,
      phase: "active",
      activeSubagents: 0,
      scopeRun: {
        active: true,
        runId: "run-def",
        status: "running",
        pid: 4243,
        updatedAt: now - 500,
        waitingPermissions: 0,
        activeSubagents: 1,
      },
    },
  ];
  // Local server only has a stale completed managed record for remote-live-1
  const managedEntries = [
    {
      key: JSON.stringify(["gpu-box", "claude", "remote-live-1"]),
      host: "gpu-box",
      provider: "claude",
      sessionId: "remote-live-1",
      cwd: "/home/dev/project",
      title: "Old local title",
      model: "claude-opus-4-6",
      status: "completed",
      updatedAt: now - 300_000,
      managed: true,
      activeSubagents: 0,
    },
  ];

  const merged = mergeCatalogEntries(nativeEntries, managedEntries, now);
  const claude = merged.find((e) => e.sessionId === "remote-live-1");
  assert.equal(claude.scopeRun?.active, true);
  assert.equal(claude.scopeRun?.status, "waiting_permission");
  assert.equal(claude.scopeRun?.waitingPermissions, 1);
  assert.equal(claude.activeSubagents, 2);
  assert.equal(claude.updatedAt, now - 1_500);

  const agy = merged.find((e) => e.sessionId === "remote-live-2");
  assert.equal(agy.scopeRun?.active, true);
  assert.equal(agy.scopeRun?.status, "running");
  assert.equal(agy.activeSubagents, 1);
  assert.equal(agy.updatedAt, now - 500);

  // When scopeRun stops on remote host, subsequent merge clears scopeRun
  const cleared = mergeCatalogEntries(
    nativeEntries.map((entry) => ({ ...entry, scopeRun: null })),
    managedEntries,
    now + 5_000,
  );
  assert.equal(Boolean(cleared.find((e) => e.sessionId === "remote-live-1").scopeRun), false);
  assert.equal(Boolean(cleared.find((e) => e.sessionId === "remote-live-2").scopeRun), false);
});

test("historyContainsUserPrompt ignores an older repeated prompt already replied to before sinceMs", () => {
  const sendMs = Date.parse("2026-12-13T07:25:00Z");
  const messages = [
    {
      role: "user",
      text: "继续",
      createdAt: new Date(sendMs - 8_000).toISOString(),
    },
    {
      role: "assistant",
      text: "上一轮已经回复完毕。",
      createdAt: new Date(sendMs - 4_000).toISOString(),
    },
  ];
  // Even within the 15s clock-skew tolerance, the older "继续" already received a reply before sendMs - 2000
  assert.equal(historyContainsUserPrompt(messages, "继续", sendMs), false);

  // Once the new "继续" is appended after the previous assistant reply, it matches
  assert.equal(
    historyContainsUserPrompt(
      [...messages, { role: "user", text: "继续", createdAt: new Date(sendMs + 500).toISOString() }],
      "继续",
      sendMs,
    ),
    true,
  );
});
