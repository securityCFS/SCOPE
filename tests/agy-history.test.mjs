import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  appendFile,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { pythonExecutable } from "../bridge/local/python-probe.mjs";
import {
  historyContainsTurn,
  historyContainsUserPrompt,
  historyContainsUserTurn,
  visibleSpoolTurns,
} from "../lib/native-history.js";

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), "scope-agy-history-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = path.join(
    home,
    ".gemini/antigravity-cli/brain/test-session/.system_generated/logs",
  );
  await mkdir(dir, { recursive: true });
  const filename = path.join(dir, "transcript_full.jsonl");
  const script = await readFile(
    new URL("../bridge/session-catalog/agy-history.py", import.meta.url),
    "utf8",
  );
  const probe = (options = {}) => {
    const result = spawnSync(
      pythonExecutable(),
      [
        "-",
        Buffer.from(
          JSON.stringify({ sessionId: "test-session", ...options }),
        ).toString("base64url"),
      ],
      {
        input: script,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          PYTHONIOENCODING: "utf-8",
        },
        encoding: "utf8",
        maxBuffer: 8_000_000,
      },
    );
    if (result.status !== 0) throw Error(result.stderr);
    return JSON.parse(result.stdout);
  };
  return {
    filename,
    probe,
    write: (rows) =>
      writeFile(
        filename,
        rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
      ),
  };
}
const row = (index, content = `message ${index}`) => ({
  step_index: index,
  type: index % 2 ? "PLANNER_RESPONSE" : "USER_INPUT",
  source: index % 2 ? "MODEL" : "USER_EXPLICIT",
  content,
  created_at: "2026-11-09T00:00:00Z",
});

test("AGY reads user, assistant, thinking, structured tools and filters raw system messages", async (t) => {
  const f = await fixture(t);
  await f.write([
    row(
      0,
      "<USER_REQUEST>\nhello\n</USER_REQUEST>\n<ADDITIONAL_METADATA>hidden</ADDITIONAL_METADATA>",
    ),
    {
      ...row(1, "answer"),
      thinking: "plan step by step",
      tool_calls: [{ name: "read_file", args: { path: "demo.txt" } }],
    },
    {
      ...row(2, "Created At: 2026-11-09T00:00:01Z\nCompleted At: 2026-11-09T00:00:02Z\ntool result"),
      type: "GENERIC",
      source: "MODEL",
    },
    { ...row(3, "not a user instruction"), type: "SYSTEM_MESSAGE" },
  ]);
  const value = f.probe();
  assert.deepEqual(
    value.messages.map((m) => m.role),
    ["user", "assistant", "activity"],
  );
  assert.equal(value.messages[0].text, "hello");
  assert.equal(value.messages[1].thinking, "plan step by step");
  assert.equal(value.messages[1].toolCalls[0].name, "read_file");
  assert.equal(value.messages[1].toolCalls[0].summary, "demo.txt");
  assert.match(value.messages[1].title, /read_file/);
  assert.match(value.messages[1].activity, /read_file/);
  assert.match(value.messages[2].title, /工具结果 · read_file \(demo\.txt\) · 1\.0s/);
  assert.equal(value.messages[2].text, "tool result");
  assert.doesNotMatch(
    JSON.stringify(value),
    /hidden|not a user instruction/,
  );
  assert.equal(value.nextBefore, null);
});

test("AGY pages backwards without duplicates and resets after a source rewrite", async (t) => {
  const f = await fixture(t);
  await f.write(Array.from({ length: 205 }, (_, i) => row(i)));
  const latest = f.probe();
  assert.equal(latest.messages.length, 100);
  const older = f.probe({ before: latest.nextBefore, version: latest.version });
  const first = f.probe({ before: older.nextBefore, version: older.version });
  assert.deepEqual(
    [...first.messages, ...older.messages, ...latest.messages].map((m) =>
      Number(m.id),
    ),
    Array.from({ length: 205 }, (_, i) => i),
  );
  assert.equal(first.nextBefore, null);
  await f.write([row(0, "rewritten")]);
  const changed = f.probe({
    before: latest.nextBefore,
    version: latest.version,
  });
  assert.equal(changed.reset, true);
  assert.equal(changed.messages[0].text, "rewritten");
});

test("AGY handles byte boundaries, oversized records, missing files and partial writes", async (t) => {
  const f = await fixture(t);
  assert.equal(f.probe().summaryOnly, true);
  await f.write(
    Array.from({ length: 90 }, (_, i) => row(i, "字".repeat(9000))),
  );
  const latest = f.probe();
  const older = f.probe({ before: latest.nextBefore, version: latest.version });
  assert.deepEqual(
    [...older.messages, ...latest.messages].map((m) => Number(m.id)),
    Array.from({ length: 90 }, (_, i) => i),
  );
  await f.write([row(0, "a".repeat(3_000_000)), row(1, "latest")]);
  const huge = f.probe();
  assert.equal(huge.messages.at(-1).text, "latest");
  const previous = f.probe({ before: huge.nextBefore, version: huge.version });
  assert.ok(
    previous.nextBefore === null || previous.nextBefore < huge.nextBefore,
  );
  assert.equal(previous.limited, true);
  await appendFile(f.filename, '{"unfinished":');
  assert.equal(f.probe().limited, true);
  assert.throws(() => f.probe({ sessionId: "../../outside" }), /Invalid AGY/);
});

test("native history hides only a confirmed matching completed spool turn", () => {
  const createdAt = Date.parse("2026-11-09T00:00:00Z");
  const messages = [
    {
      role: "user",
      text: "hello",
      createdAt: new Date(createdAt + 1000).toISOString(),
    },
    { role: "assistant", text: "done" },
  ];
  const turn = {
    status: "completed",
    prompt: "hello",
    text: "done\n",
    createdAt,
  };
  assert.equal(historyContainsTurn(messages, turn), true);
  assert.equal(
    historyContainsTurn(messages, { ...turn, status: "running" }),
    false,
  );
  assert.equal(
    historyContainsTurn(messages, { ...turn, text: "different" }),
    false,
  );
  assert.equal(
    historyContainsTurn(messages, { ...turn, createdAt: createdAt + 10000 }),
    false,
  );
});

test("native history matches attachment-annotated prompts and drops superseded stopped spool turns", () => {
  const createdAt = Date.parse("2026-11-18T09:26:40Z");
  const messages = [
    {
      role: "user",
      text:
        "分析截图\n\n[SCOPE 网页附件：文件已安全上传到当前目标主机，请按以下绝对路径读取]\n- a.png (image/png, 100 bytes): /tmp/a.png",
      createdAt: new Date(createdAt + 1000).toISOString(),
    },
    {
      role: "user",
      text: "请查看并处理本条消息附带的文件。\n\n[SCOPE 网页附件：文件已安全上传到当前目标主机，请按以下绝对路径读取]\n- b.png (image/png, 100 bytes): /tmp/b.png",
      createdAt: new Date(createdAt + 20_000).toISOString(),
    },
    { role: "assistant", text: "已分析完毕" },
    {
      role: "user",
      text: "继续",
      createdAt: new Date(createdAt + 60_000).toISOString(),
    },
    { role: "assistant", text: "第二轮回复" },
  ];

  const stoppedTurn = {
    id: "t1",
    status: "stopped",
    prompt: "分析截图\n\n[附件: a.png]",
    text: "",
    createdAt,
  };
  const attachmentOnlyCompletedTurn = {
    id: "t2",
    status: "completed",
    prompt: "[附件: b.png]",
    text: "已分析完毕",
    createdAt: createdAt + 19_000,
  };
  const completedTurn = {
    id: "t3",
    status: "completed",
    prompt: "继续",
    text: "第二轮回复",
    createdAt: createdAt + 59_000,
  };
  const activeTurn = {
    id: "t4",
    status: "running",
    prompt: "下一步怎么做",
    text: "",
    createdAt: createdAt + 120_000,
  };

  assert.equal(historyContainsUserTurn(messages, stoppedTurn), true);
  assert.equal(historyContainsTurn(messages, attachmentOnlyCompletedTurn), true);
  assert.deepEqual(
    visibleSpoolTurns(messages, [
      stoppedTurn,
      attachmentOnlyCompletedTurn,
      completedTurn,
      activeTurn,
    ]).map((turn) => turn.id),
    ["t4"],
  );
  // A single stopped turn with no subsequent turns stays visible.
  assert.deepEqual(
    visibleSpoolTurns(messages.slice(0, 1), [stoppedTurn]).map((turn) => turn.id),
    ["t1"],
  );
  // An earlier stopped turn present in native history stays hidden as soon as a new turn starts.
  assert.deepEqual(
    visibleSpoolTurns(messages.slice(0, 1), [stoppedTurn, activeTurn]).map(
      (turn) => turn.id,
    ),
    ["t4"],
  );
});

test("AGY extracts working and completed background subagents without leaking raw logs", async (t) => {
  const f = await fixture(t);
  const root = path.resolve(path.dirname(f.filename), "../../..");
  const childDir = path.join(root, "child-sub-1/.system_generated/logs");
  await mkdir(childDir, { recursive: true });
  const childFile = path.join(childDir, "transcript_full.jsonl");
  await writeFile(
    childFile,
    [
      JSON.stringify({
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        status: "DONE",
        created_at: "2026-11-09T00:00:01Z",
        content:
          "The following is a <SYSTEM_MESSAGE>\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-09T00:00:01Z sender=test-session priority=MESSAGE_PRIORITY_HIGH content=Audit /tmp/a.py carefully\n</SYSTEM_MESSAGE>",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-3.5-flash",
        created_at: "2026-11-09T00:00:02Z",
        thinking: "Checking a.py before replying",
        tool_calls: [{ name: "read_file", args: { path: "/tmp/a.py" } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-09T00:00:03Z",
        content: "Created At: 2026-11-09T00:00:02Z\nCompleted At: 2026-11-09T00:00:03Z\nline1: ok",
      }),
    ].join("\n") + "\n",
  );

  await f.write([
    row(0, "dispatch subagents"),
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      content: "",
      tool_calls: [
        {
          name: "invoke_subagent",
          args: {
            Role: '"Codebase Researcher"',
            TypeName: '"research"',
            Prompt: '"Audit /tmp/a.py carefully"',
          },
        },
      ],
    },
    {
      step_index: 2,
      type: "GENERIC",
      source: "MODEL",
      status: "DONE",
      content: 'Created the following subagent:\n{\n  "conversationId": "child-sub-1"\n}',
    },
    {
      step_index: 3,
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM",
      status: "DONE",
      content:
        "The following is a <SYSTEM_MESSAGE>\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-09T00:00:05Z sender=test-session/task-9 priority=MESSAGE_PRIORITY_HIGH content=Command exited with code 0\n</SYSTEM_MESSAGE>",
    },
  ]);

  const live = f.probe();
  assert.equal(live.totalSubagents, 1);
  assert.equal(live.subagents.length, 1);
  assert.equal(live.subagents[0].id, "child-sub-1");
  assert.equal(live.subagents[0].agentId, "child-sub-1");
  assert.equal(live.subagents[0].childId, "child-sub-1");
  assert.equal(live.subagents[0].role, "Codebase Researcher");
  assert.equal(live.subagents[0].typeName, "research");
  assert.equal(live.subagents[0].model, "gemini-3.5-flash");
  assert.equal(live.subagents[0].hasWorkflow, true);
  assert.equal(live.subagents[0].status, "working");
  assert.equal(live.subagents[0].lastAction, "read_file · tmp/a.py");
  const subGroup = live.messages.find((m) => m.role === "subagent_group");
  assert.ok(subGroup);
  assert.equal(subGroup.subagents[0].id, "child-sub-1");
  const notif = live.messages.find((m) => m.role === "agent_interaction" && m.interactionKind === "notification");
  assert.ok(notif);
  assert.match(notif.peerName, /task-9/);

  await appendFile(
    childFile,
    JSON.stringify({
      step_index: 3,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "gemini-3.5-flash",
      tool_calls: [
        {
          name: "send_message",
          args: { Recipient: "test-session", Message: "Audit report: looks good." },
        },
      ],
    }) +
      "\n" +
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-3.5-flash",
        content: "finished analysis",
        tool_calls: [],
      }) +
      "\n",
  );
  await appendFile(
    f.filename,
    JSON.stringify({
      step_index: 4,
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM",
      status: "DONE",
      content:
        "The following is a <SYSTEM_MESSAGE>\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-09T00:00:08Z sender=child-sub-1 priority=MESSAGE_PRIORITY_HIGH content=Audit report: looks good.\n</SYSTEM_MESSAGE>",
    }) + "\n",
  );
  const done = f.probe();
  assert.equal(done.subagents[0].status, "completed");
  const handback = done.messages.find(
    (m) => m.role === "agent_interaction" && m.interactionKind === "handback",
  );
  assert.ok(handback);
  assert.equal(handback.subagentId, "child-sub-1");
  assert.equal(handback.peerName, "Codebase Researcher");
  assert.equal(handback.text, "Audit report: looks good.");

  // Subagent workflow inspection reads steps, pairs tool outputs, caches by version, and rejects foreign/traversal IDs
  const wf = f.probe({
    operation: "subagent_workflow",
    subagentId: "child-sub-1",
  });
  assert.equal(wf.found, true);
  assert.equal(wf.provider, "antigravity");
  assert.equal(wf.subagentId, "child-sub-1");
  assert.equal(wf.role, "Codebase Researcher");
  assert.equal(wf.model, "gemini-3.5-flash");
  assert.equal(wf.status, "completed");
  assert.deepEqual(
    wf.steps.map((s) => s.kind),
    ["prompt", "thinking", "tool", "tool", "assistant"],
  );
  assert.equal(wf.steps[0].text, "Audit /tmp/a.py carefully");
  assert.equal(wf.steps[1].text, "Checking a.py before replying");
  assert.equal(wf.steps[2].toolName, "read_file");
  assert.equal(wf.steps[2].output, "line1: ok");
  assert.equal(wf.steps[2].durationMs, 1000);
  assert.equal(wf.steps[3].toolName, "send_message");
  assert.equal(wf.steps[4].text, "finished analysis");

  const cached = f.probe({
    operation: "subagent_workflow",
    subagentId: "child-sub-1",
    version: wf.version,
  });
  assert.equal(cached.notModified, true);

  // Foreign conversation under brain/ cannot be probed via another parent sessionId
  const foreignDir = path.join(root, "foreign-conv/.system_generated/logs");
  await mkdir(foreignDir, { recursive: true });
  await writeFile(
    path.join(foreignDir, "transcript.jsonl"),
    JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", content: "secret" }) + "\n",
  );
  const foreign = f.probe({
    operation: "subagent_workflow",
    subagentId: "foreign-conv",
  });
  assert.equal(foreign.found, false);

  assert.throws(
    () =>
      f.probe({
        operation: "subagent_workflow",
        subagentId: "../test-session",
      }),
    /Invalid AGY subagent/,
  );
});

test("AGY recovers subagents from conversation_summaries.db beyond 1MB tail and suppresses fake sender=system workflow links", async (t) => {
  const f = await fixture(t);
  const agyBase = path.resolve(path.dirname(f.filename), "../../../..");
  const brainRoot = path.join(agyBase, "brain");
  const childId = "db-child-001";
  const childDir = path.join(brainRoot, childId, ".system_generated/logs");
  await mkdir(childDir, { recursive: true });
  await writeFile(
    path.join(childDir, "transcript.jsonl"),
    [
      {
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        status: "DONE",
        created_at: "2026-12-01T00:00:01Z",
        content:
          "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-01T00:00:01Z sender=test-session priority=MESSAGE_PRIORITY_HIGH content=Inspect directory tree of ref_rua\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-carbon",
        content: "Inspection finished.",
        tool_calls: [],
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );

  // Seed conversation_summaries.db with parent_conversation_id linkage
  const dbPath = path.join(agyBase, "conversation_summaries.db");
  const seed = spawnSync(
    pythonExecutable(),
    [
      "-c",
      `import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute("CREATE TABLE conversation_summaries(conversation_id, title, preview, agent_name, parent_conversation_id, nesting_depth, last_modified_time, killed)")
con.execute("INSERT INTO conversation_summaries VALUES ('db-child-001', '', '', 'self', 'test-session', 1, '2026-12-01T00:00:05Z', 0)")
con.commit()
con.close()`,
      dbPath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(seed.status, 0, seed.stderr);

  // Parent transcript has >1.2MB of later messages after the spawn so 1MB tail scan alone would miss it,
  // plus a sender=system SYSTEM_MESSAGE notice that must NOT become a clickable subagent workflow link.
  const paddingRows = Array.from({ length: 65 }, (_, i) => ({
    step_index: i + 1,
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    status: "DONE",
    content: `pad-${i} ` + "x".repeat(22_000),
    created_at: "2026-12-01T00:01:00Z",
  }));
  await f.write([
    row(0, "start long session"),
    ...paddingRows,
    {
      step_index: 99,
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM",
      status: "DONE",
      created_at: "2026-12-01T00:02:00Z",
      content:
        "The following is a <SYSTEM_MESSAGE>\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-01T00:02:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[Notice] All your subagents and background tasks have been stopped.\n</SYSTEM_MESSAGE>",
    },
  ]);

  const res = f.probe();
  assert.equal(res.totalSubagents, 1);
  assert.equal(res.subagents.length, 1);
  assert.equal(res.subagents[0].id, childId);
  assert.equal(res.subagents[0].role, "Inspect directory tree of ref_rua");
  assert.equal(res.subagents[0].typeName, "self");
  assert.equal(res.subagents[0].spawnDepth, 1);
  assert.equal(res.subagents[0].model, "gemini-4-carbon");
  assert.equal(res.subagents[0].status, "completed");

  const sysNotice = res.messages.find(
    (m) => m.role === "agent_interaction" && m.peerId === "system",
  );
  assert.ok(sysNotice);
  assert.equal(sysNotice.interactionKind, "notification");
  assert.equal(sysNotice.peerName, "系统通知");
  assert.equal(sysNotice.subagentId, "");

  const wf = f.probe({ operation: "subagent_workflow", subagentId: childId });
  assert.equal(wf.found, true);
  assert.equal(wf.steps.length, 2);
  assert.equal(wf.steps[0].kind, "prompt");
  assert.equal(wf.steps[1].kind, "assistant");
});

test("AGY recovers workflow subagents linked via spawner_conversation_id when parent_conversation_id is empty", async (t) => {
  const f = await fixture(t);
  const agyBase = path.resolve(path.dirname(f.filename), "../../../..");
  const brainRoot = path.join(agyBase, "brain");
  const childId = "wf-batch-001";
  const childDir = path.join(brainRoot, childId, ".system_generated/logs");
  await mkdir(childDir, { recursive: true });
  await writeFile(
    path.join(childDir, "transcript.jsonl"),
    [
      {
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        created_at: "2026-12-27T13:19:02Z",
        content: "<USER_REQUEST>\nAudit Batch 1/7 of RUABench tasks\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        content: "Batch 1/7 audit complete.",
        tool_calls: [],
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );

  const dbPath = path.join(agyBase, "conversation_summaries.db");
  const seed = spawnSync(
    pythonExecutable(),
    [
      "-c",
      `import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute("CREATE TABLE conversation_summaries(conversation_id, title, preview, agent_name, parent_conversation_id, spawner_conversation_id, non_top_level, nesting_depth, last_modified_time, killed)")
con.execute("INSERT INTO conversation_summaries VALUES ('wf-batch-001', '', 'Audit Batch 1/7 of RUABench tasks', 'self', '', 'test-session', 1, 0, '2026-12-27T13:20:05Z', 0)")
con.commit()
con.close()`,
      dbPath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(seed.status, 0, seed.stderr);

  await f.write([row(0, "Run 7 parallel audit batches")]);

  const res = f.probe();
  assert.equal(res.totalSubagents, 1);
  assert.equal(res.subagents.length, 1);
  assert.equal(res.subagents[0].id, childId);
  assert.equal(res.subagents[0].role, "Audit Batch 1/7 of RUABench tasks");
  assert.equal(res.subagents[0].status, "completed");

  const wf = f.probe({ operation: "subagent_workflow", subagentId: childId });
  assert.equal(wf.found, true);
  assert.equal(wf.steps.length, 2);
  assert.equal(wf.steps[0].text, "Audit Batch 1/7 of RUABench tasks");
  assert.equal(wf.steps[1].text, "Batch 1/7 audit complete.");
});

test("historyContainsTurn and historyContainsUserPrompt deduplicate multi-prompt (steered/queued) turns and running prompts", () => {
  const baseMs = Date.parse("2026-12-01T04:11:08Z");
  const messages = [
    { role: "user", text: "少写黑话，给出参考", createdAt: "2026-12-01T04:11:22Z" },
    { role: "assistant", text: "", createdAt: "2026-12-01T04:11:24Z" },
    { role: "user", text: "让 claude 参与审核", createdAt: "2026-12-01T04:12:16Z" },
    { role: "assistant", text: "已完成 6 个核心落地问题的修订。", createdAt: "2026-12-01T04:14:00Z" },
  ];
  const multiPromptCompletedTurn = {
    id: "turn-12",
    status: "completed",
    prompt: "少写黑话，给出参考",
    text: "已完成 6 个核心落地问题的修订。",
    createdAt: baseMs,
    events: [
      { kind: "user", text: "让 claude 参与审核" },
      { kind: "assistant", text: "已完成 6 个核心落地问题的修订。" },
    ],
  };

  assert.equal(historyContainsUserTurn(messages, multiPromptCompletedTurn), true);
  assert.equal(historyContainsUserPrompt(messages, "让 claude 参与审核", baseMs), true);
  assert.equal(historyContainsUserPrompt(messages, "未出现的新消息", baseMs), false);
  assert.equal(historyContainsTurn(messages, multiPromptCompletedTurn), true);
  assert.deepEqual(visibleSpoolTurns(messages, [multiPromptCompletedTurn]), []);
});

test("AGY history reports active cross-server scopeRun when live supervisor is running", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t);
  await f.write([row(0, "start work"), row(1, "working on it")]);
  const home = path.resolve(path.dirname(f.filename), "../../../../../..");
  const runDir = path.join(home, ".local", "state", "scope", "runs", "agy-run-live");
  await mkdir(runDir, { recursive: true });
  await writeFile(
    path.join(runDir, "status.json"),
    JSON.stringify({ status: "running", pid: process.pid, startedAt: Date.now() / 1000 }),
  );
  await writeFile(
    path.join(runDir, "claude-config.json"),
    JSON.stringify({ provider: "antigravity", executable: "agy" }),
  );
  await writeFile(
    path.join(runDir, "interactive.json"),
    JSON.stringify({
      status: "running",
      sessionId: "test-session",
      permissions: [],
      subagents: [{ id: "sub-1", status: "working" }],
    }),
  );

  const active = f.probe();
  assert.equal(active.scopeRun?.active, true);
  assert.equal(active.scopeRun?.runId, "agy-run-live");
  assert.equal(active.scopeRun?.status, "running");
  assert.equal(active.scopeRun?.activeSubagents, 1);

  await writeFile(
    path.join(runDir, "interactive.json"),
    JSON.stringify({ status: "completed", sessionId: "test-session" }),
  );
  const done = f.probe();
  assert.equal(done.scopeRun, null);
});
