import assert from "node:assert/strict";
import test from "node:test";
import {
  conversationEntries,
  dialogueContainsPendingUser,
  hasConversationReply,
  mergeConversationPage,
} from "../lib/conversation.js";
import { conversationRoutes } from "../bridge/workbench/conversation-routes.mjs";

const event = (id, kind = "assistant", text = id) => ({ id, kind, text });
test("identical replies in separate turns clear waiting without mistaking an old loaded reply for new work", () => {
  const pending = { baselineAssistantId: "old", baselineAssistant: "收到" };
  assert.equal(
    hasConversationReply(pending, {
      latestAssistantId: "new",
      latestAssistant: "收到",
    }),
    true,
  );
  assert.equal(
    hasConversationReply(pending, {
      latestAssistantId: "old",
      latestAssistant: "收到，旧消息的完整文本",
    }),
    false,
  );
  assert.equal(
    hasConversationReply(pending, {
      latestAssistantId: "new",
      latestAssistant: "",
    }),
    false,
  );
  // Never clear optimistic waiting while the newly sent user bubble is not yet in dialogue
  assert.equal(
    hasConversationReply(pending, {
      latestAssistantId: "new",
      latestAssistant: "收到",
      userPersisted: false,
    }),
    false,
  );
  assert.equal(
    hasConversationReply(pending, {
      latestAssistantId: "new",
      latestAssistant: "收到",
      userPersisted: true,
    }),
    true,
  );
  // Never clear optimistic waiting on initial historical dialogue hydration before send baseline existed
  assert.equal(
    hasConversationReply(
      { baselineAssistantId: "", baselineAssistant: "", baselineLoaded: false },
      { latestAssistantId: "hist-1", latestAssistant: "旧回复", userPersisted: false },
    ),
    false,
  );
  assert.equal(
    hasConversationReply(
      { baselineAssistantId: "", baselineAssistant: "", baselineLoaded: true },
      { latestAssistantId: "first-reply", latestAssistant: "首条回复", userPersisted: true },
    ),
    true,
  );
});

test("dialogueContainsPendingUser tracks repeated prompts past baselineUserId and matches attachment previews", () => {
  const sentAt = Date.parse("2026-12-13T07:00:00Z");
  const historyEvents = [
    { id: "u1", kind: "user", text: "继续", timestamp: null },
    { id: "a1", kind: "assistant", text: "第一轮完成", timestamp: null },
  ];
  // Repeated prompt "继续" with null timestamps must NOT match old u1 at/before baselineUserId
  assert.equal(
    dialogueContainsPendingUser(historyEvents, {
      prompt: "继续",
      sentAt,
      baselineUserId: "u1",
      baselineLoaded: true,
    }),
    false,
  );
  // Once the new user event u2 arrives after baselineUserId, it is persisted
  assert.equal(
    dialogueContainsPendingUser(
      [...historyEvents, { id: "u2", kind: "user", text: "继续", timestamp: null }],
      { prompt: "继续", sentAt, baselineUserId: "u1", baselineLoaded: true },
    ),
    true,
  );
  // Attachment preview matches full SCOPE uploaded-attachment envelope
  assert.equal(
    dialogueContainsPendingUser(
      [
        ...historyEvents,
        {
          id: "u3",
          kind: "user",
          text:
            "分析图表\n\n[SCOPE 网页附件：文件已安全上传到当前目标主机，请按以下绝对路径读取]\n- chart.png (image/png, 420 bytes): /tmp/chart.png",
          timestamp: new Date(sentAt + 1500).toISOString(),
        },
      ],
      {
        prompt: "分析图表\n[附件: chart.png]",
        sentAt,
        baselineUserId: "u1",
        baselineLoaded: true,
      },
    ),
    true,
  );
  // Before initial dialogue loaded, older history event with earlier timestamp must not count
  assert.equal(
    dialogueContainsPendingUser(
      [{ id: "u0", kind: "user", text: "继续", timestamp: new Date(sentAt - 30_000).toISOString() }],
      { prompt: "继续", sentAt, baselineUserId: "", baselineLoaded: false },
    ),
    false,
  );
  // Even when baselineLoaded is true with empty baselineUserId (long tool tail had no user event),
  // an older repeated user message loaded via pagination before baselineAssistantId/sentAt must NOT hide the new bubble.
  assert.equal(
    dialogueContainsPendingUser(
      [
        { id: "u-old", kind: "user", text: "继续", timestamp: new Date(sentAt - 120_000).toISOString() },
        { id: "a-prev", kind: "assistant", text: "旧回复", timestamp: new Date(sentAt - 60_000).toISOString() },
      ],
      {
        prompt: "继续",
        sentAt,
        baselineUserId: "",
        baselineAssistantId: "a-prev",
        baselineLoaded: true,
      },
    ),
    false,
  );
});

test("conversationEntries collapses consecutive identical assistant replies within the same turn", () => {
  const entries = conversationEntries([
    event("u1", "user", "检查日志"),
    { id: "a1-msg", kind: "assistant", text: "已完成检查。", phase: "commentary", turnId: "t1" },
    { id: "a1-final", kind: "assistant", text: "已完成检查。", phase: "final_answer", turnId: "t1" },
    event("u2", "user", "再发一次"),
    { id: "a2-final", kind: "assistant", text: "已完成检查。", phase: "final_answer", turnId: "t2" },
  ]);
  assert.deepEqual(
    entries.map((e) => [e.type, e.id]),
    [
      ["message", "u1"],
      ["message", "a1-final"],
      ["message", "u2"],
      ["message", "a2-final"],
    ],
  );
});
test("conversation preserves final replies and collapses adjacent thinking and execution", () => {
  const input = [
    event("u", "user"),
    event("c", "intermediate"),
    event("t", "tool"),
    event("cmd", "command"),
    event("a"),
    event("e", "error"),
    event("a"),
  ];
  const entries = conversationEntries(input);
  assert.deepEqual(
    entries.map((e) => [e.type, e.id]),
    [
      ["message", "u"],
      ["activity", "c"],
      ["message", "a"],
      ["message", "e"],
    ],
  );
  assert.deepEqual(
    entries[1].events.map((e) => e.id),
    ["c", "t", "cmd"],
  );
  assert.equal(input.length, 7);
});
test("progress reports split tool groups and stay expanded in chronological order", () => {
  const entries = conversationEntries([
    event("u", "user"),
    { ...event("p1"), phase: "commentary", category: "reasoning" },
    event("cmd1", "command"), event("tool1", "tool"),
    { ...event("p2"), phase: "commentary", category: "reasoning" },
    event("think", "reasoning"), event("cmd2", "command"),
    { ...event("p3"), phase: "commentary", category: "dialogue" },
    event("final"),
  ]);
  assert.deepEqual(entries.map(e => [e.type, e.id]), [
    ["message", "u"], ["message", "p1"], ["activity", "cmd1"],
    ["message", "p2"], ["activity", "think"], ["message", "p3"], ["message", "final"],
  ]);
  assert.deepEqual(entries.filter(e => e.type === "activity").map(e => e.events.map(v => v.id)), [["cmd1", "tool1"], ["think", "cmd2"]]);
});

test("live tail refresh preserves older pages and updates a streaming message without duplicates", () => {
  const previous = {
    host: "h",
    sessionId: "s",
    events: [event("old"), event("a", "assistant", "partial")],
    hasMore: true,
    nextBefore: 10,
  };
  const incoming = {
    host: "h",
    sessionId: "s",
    events: [event("a", "assistant", "complete"), event("new")],
    hasMore: true,
    nextBefore: 40,
  };
  const merged = mergeConversationPage(previous, incoming);
  assert.deepEqual(
    merged.events.map((e) => e.text),
    ["old", "complete", "new"],
  );
  assert.equal(merged.nextBefore, 10);
  assert.equal(
    mergeConversationPage(
      { ...previous, hasMore: false, nextBefore: null },
      incoming,
    ).hasMore,
    false,
  );
  assert.equal(
    mergeConversationPage(previous, { ...incoming, host: "other" }).events
      .length,
    2,
  );
});
test("interrupt route validates a target and surfaces offline failure instead of claiming success", async () => {
  let result,
    persisted = 0,
    calls = 0;
  const route = conversationRoutes(
    {
      async interruptTurn() {
        calls++;
        throw new Error("offline");
      },
    },
    {
      readJsonBody: async (req) => req.body,
      jsonResponse: (_res, status, body) => {
        result = { status, body };
      },
      persist: async () => {
        persisted++;
      },
    },
  );
  const url = new URL("http://localhost/api/session/interrupt");
  await route({ method: "POST", body: { host: "", sessionId: "s" } }, {}, url);
  assert.equal(calls, 0);
  assert.equal(result.status, 409);
  await route({ method: "POST", body: { host: "h", sessionId: "s" } }, {}, url);
  assert.equal(result.body.error, "offline");
  assert.equal(persisted, 0);
});
