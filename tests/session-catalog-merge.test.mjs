import assert from "node:assert/strict";
import test from "node:test";
import {
  historyContainsAssistantMessage,
  historyContainsTurn,
  historyContainsUserPrompt,
  mergeLiveTurnEvents,
  mergeNativeHistory,
  splitHistoryForActiveSpool,
  stableLiveEventKeys,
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

  // Repeating "继续" within 1.5s of a previous turn whose reply finished before sendMs (or lacked createdAt)
  // must NOT match the old user entry and hide the freshly sent user bubble.
  const tightMessages = [
    { role: "user", text: "继续", createdAt: new Date(sendMs - 1_500).toISOString() },
    { role: "assistant", text: "刚完成的上一轮回复", createdAt: new Date(sendMs - 300).toISOString() },
  ];
  assert.equal(historyContainsUserPrompt(tightMessages, "继续", sendMs), false);
  const noReplyTsMessages = [
    { role: "user", text: "继续", createdAt: new Date(sendMs - 1_500).toISOString() },
    { role: "assistant", text: "缺少时间戳的上一轮回复" },
  ];
  assert.equal(historyContainsUserPrompt(noReplyTsMessages, "继续", sendMs), false);
});

test("historyContainsTurn deduplicates Claude auto-compacted turns and 100-item tail-window overflow turns", () => {
  const t0 = Date.parse("2026-12-26T18:05:41Z");
  // Fixture 1: Claude turn that auto-compacted mid-turn, inserting a synthetic continuation user message
  const compactedMessages = [
    { role: "user", text: "请修复这两项竞态并运行测试", createdAt: new Date(t0 + 12_000).toISOString() },
    { role: "assistant", text: "我先读相关代码。", createdAt: new Date(t0 + 15_000).toISOString() },
    {
      role: "user",
      text: "This session is being continued from a previous conversation that ran out of context.",
      createdAt: new Date(t0 + 690_000).toISOString(),
    },
    {
      role: "assistant",
      text: "## 结论\n\n两项修复都已完成，所有相关测试全部通过。",
      createdAt: new Date(t0 + 1_200_000).toISOString(),
    },
  ];
  const compactedTurn = {
    id: "turn-compacted",
    status: "completed",
    prompt: "请修复这两项竞态并运行测试",
    text: "## 结论\n\n两项修复都已完成，所有相关测试全部通过。",
    createdAt: t0,
    completedAt: t0 + 1_205_000,
    events: [
      { kind: "assistant", at: t0 + 15_000, text: "我先读相关代码。" },
      { kind: "assistant", at: t0 + 1_200_000, text: "## 结论\n\n两项修复都已完成，所有相关测试全部通过。" },
    ],
  };
  assert.equal(historyContainsTurn(compactedMessages, compactedTurn), true);
  assert.deepEqual(visibleSpoolTurns(compactedMessages, [compactedTurn]), []);

  // Fixture 2: Long AGY turn whose originating user message scrolled off the 100-item tail window
  const t1 = Date.parse("2026-12-27T07:27:27Z");
  const tailOverflowMessages = [
    { role: "activity", text: "tool output 98", createdAt: new Date(t1 + 900_000).toISOString() },
    { role: "assistant", text: "正在收尾校验全部结果。", createdAt: new Date(t1 + 1_200_000).toISOString() },
    { role: "activity", text: "tool output 99", createdAt: new Date(t1 + 1_400_000).toISOString() },
    {
      role: "assistant",
      text: "两项冻结验证与 CPU 并发审计已全部完成，完整报告已落盘。",
      createdAt: new Date(t1 + 1_534_000).toISOString(),
    },
  ];
  const overflowTurn = {
    id: "turn-overflow",
    status: "completed",
    prompt: "请分担两项 GPU 验证并输出完整报告",
    text: "先启动脚本。\n\n正在收尾校验全部结果。\n\n两项冻结验证与 CPU 并发审计已全部完成，完整报告已落盘。",
    createdAt: t1,
    completedAt: t1 + 1_555_000,
    events: [
      { kind: "assistant", at: t1 + 1_200_000, text: "正在收尾校验全部结果。" },
      { kind: "assistant", at: t1 + 1_535_000, text: "\n\n两项冻结验证与 CPU 并发审计已全部完成，完整报告已落盘。" },
    ],
  };
  assert.equal(historyContainsTurn(tailOverflowMessages, overflowTurn), true);
  assert.deepEqual(visibleSpoolTurns(tailOverflowMessages, [overflowTurn]), []);
});

test("splitHistoryForActiveSpool prevents duplicate live replies and keeps just-sent prompts in chronological order", () => {
  const tPrev = Date.parse("2026-12-27T08:00:00Z");
  const tLive = Date.parse("2026-12-27T09:00:00Z");
  const diskMessages = [
    { id: "m1", role: "user", text: "旧问题", createdAt: new Date(tPrev).toISOString() },
    { id: "m2", role: "assistant", text: "旧回复", createdAt: new Date(tPrev + 10_000).toISOString() },
    { id: "m3", role: "user", text: "新发送的问题", createdAt: new Date(tLive + 1_000).toISOString() },
    { id: "m4", role: "assistant", text: "正在分析日志，马上给你结论。", createdAt: new Date(tLive + 5_000).toISOString() },
    { id: "m5", role: "user", text: "顺便也看下错误栈", createdAt: new Date(tLive + 9_000).toISOString() },
  ];
  const liveTurn = {
    id: "live-turn-1",
    status: "running",
    prompt: "新发送的问题",
    text: "",
    createdAt: tLive,
    events: [
      { kind: "tool", at: tLive + 2_000, name: "Bash" },
      { kind: "assistant", at: tLive + 5_000, text: "正在分析日志，马上给你结论。" },
      { kind: "user", at: tLive + 9_000, text: "顺便也看下错误栈" },
    ],
  };

  const split = splitHistoryForActiveSpool(diskMessages, [liveTurn]);
  assert.equal(split.trimmed, true);
  assert.deepEqual(
    split.messages.map((m) => m.id),
    ["m1", "m2"],
    "NativeHistoryView must stop strictly before the active spool turn",
  );
  // Against the sliced history, neither the initial prompt nor follow-up prompt is hidden,
  // and assistant reply renders exactly once inside the live spool turn.
  assert.equal(historyContainsUserPrompt(split.messages, "新发送的问题", tLive), false);
  assert.equal(historyContainsUserPrompt(split.messages, "顺便也看下错误栈", tLive + 9_000), false);
  assert.equal(
    historyContainsAssistantMessage(diskMessages, "正在分析日志，马上给你结论。", tLive),
    true,
  );
  assert.equal(
    historyContainsAssistantMessage(split.messages, "正在分析日志，马上给你结论。", tLive),
    false,
  );

  // When a long running turn pushes its prompt off the tail window, overlapping tail messages are also trimmed
  const longRunningTail = [
    { id: "a1", role: "activity", text: "step 1", createdAt: new Date(tLive + 20_000).toISOString() },
    { id: "a2", role: "assistant", text: "中间汇报", createdAt: new Date(tLive + 30_000).toISOString() },
  ];
  const tailSplit = splitHistoryForActiveSpool(longRunningTail, [liveTurn]);
  assert.equal(tailSplit.trimmed, true);
  assert.deepEqual(tailSplit.messages, []);
});

test("mergeNativeHistory preserves earlier loaded messages and nextBefore cursor across sliding tail refreshes", () => {
  const mk = (i, text = `msg-${i}`) => ({
    id: `m-${i}`,
    role: i % 2 === 0 ? "user" : "assistant",
    text,
    createdAt: new Date(Date.parse("2026-12-28T01:00:00Z") + i * 1000).toISOString(),
  });
  const previous = {
    messages: Array.from({ length: 120 }, (_, i) => mk(i)),
    nextBefore: 4096,
    limited: true,
    version: "v1",
  };
  // New poll shifts 120-message tail window forward by 5 messages
  const incoming = {
    messages: Array.from({ length: 120 }, (_, i) => mk(i + 5)),
    nextBefore: 8192,
    limited: true,
    version: "v2",
  };
  const merged = mergeNativeHistory(previous, incoming);
  assert.equal(merged.messages.length, 125);
  assert.equal(merged.messages[0].id, "m-0", "oldest already-loaded messages must not be evicted");
  assert.equal(merged.messages.at(-1).id, "m-124");
  assert.equal(merged.nextBefore, 4096, "earlier pagination cursor must be preserved");
  assert.equal(merged.version, "v2");

  // Works even for legacy messages without `id` (e.g. older remote probe.py)
  const legacyPrev = {
    messages: [
      { role: "user", text: "继续", createdAt: "2026-12-28T01:00:00Z" },
      { role: "assistant", text: "第一轮回复", createdAt: "2026-12-28T01:00:05Z" },
      { role: "user", text: "继续", createdAt: "2026-12-28T01:01:00Z" },
      { role: "assistant", text: "第二轮回复", createdAt: "2026-12-28T01:01:05Z" },
    ],
    version: "l1",
  };
  const legacyIncoming = {
    messages: [
      { role: "user", text: "继续", createdAt: "2026-12-28T01:01:00Z" },
      { role: "assistant", text: "第二轮回复", createdAt: "2026-12-28T01:01:05Z" },
      { role: "user", text: "第三轮问题", createdAt: "2026-12-28T01:02:00Z" },
    ],
    version: "l2",
  };
  const legacyMerged = mergeNativeHistory(legacyPrev, legacyIncoming);
  assert.equal(legacyMerged.messages.length, 5);
  assert.equal(legacyMerged.messages[1].text, "第一轮回复");
  assert.equal(legacyMerged.messages[4].text, "第三轮问题");

  // Explicit reset replaces history cleanly
  const resetIncoming = { ...incoming, reset: true };
  assert.equal(mergeNativeHistory(previous, resetIncoming), resetIncoming);
});

test("mergeLiveTurnEvents and stableLiveEventKeys prevent front-eviction jitter when active turns exceed 200 events", () => {
  const mkEv = (i) => ({
    kind: i === 0 ? "user" : i % 3 === 0 ? "assistant" : "tool",
    id: i === 0 ? undefined : `ev-${i}`,
    controlId: i === 0 ? "ctrl-u0" : undefined,
    name: i % 3 === 0 || i === 0 ? undefined : "Bash",
    at: 1_700_000_000_000 + i * 100,
    text: `event-${i}`,
  });
  const prevEvents = Array.from({ length: 201 }, (_, i) => mkEv(i));
  // Server compacts turn to [preservedUser(0), ...last 200 events (ev 2..201)]
  const compactedIncoming = [mkEv(0), ...Array.from({ length: 200 }, (_, i) => mkEv(i + 2))];
  const mergedTurns = mergeLiveTurnEvents(
    [{ id: "t1", truncated: false, events: prevEvents }],
    [{ id: "t1", truncated: true, events: compactedIncoming }],
  );
  assert.equal(mergedTurns[0].events.length, 202);
  assert.equal(mergedTurns[0].events[0].controlId, "ctrl-u0");
  assert.equal(mergedTurns[0].events[1].id, "ev-1", "ev-1 must not be evicted above the reader");
  assert.equal(mergedTurns[0].events.at(-1).id, "ev-201");

  // Keys stay position-independent even if an event is trimmed from the front
  const fullKeys = stableLiveEventKeys(prevEvents.slice(0, 6));
  const slicedKeys = stableLiveEventKeys(prevEvents.slice(2, 6));
  assert.deepEqual(
    slicedKeys,
    fullKeys.slice(2),
    "remaining live events must keep identical React keys regardless of front slicing",
  );
});
