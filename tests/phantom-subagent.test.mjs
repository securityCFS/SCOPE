import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { pythonExecutable } from "../bridge/local/python-probe.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROBE_PY = path.join(REPO_ROOT, "bridge", "session-catalog", "probe.py");

test("Claude probe.py omits subagent_group and handback when Agent tool call failed or never established a subagent", async (t) => {
  const fakeHome = await mkdtemp(path.join(tmpdir(), "scope-phantom-sub-"));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));

  const projDir = path.join(fakeHome, ".claude", "projects", "demo-proj");
  await mkdir(projDir, { recursive: true });
  const sessionFile = path.join(projDir, "sess-phantom.jsonl");
  const rows = [
    {
      type: "user",
      sessionId: "sess-phantom",
      timestamp: "2026-12-01T08:00:00Z",
      message: { role: "user", content: "Try running subagents" },
    },
    {
      type: "assistant",
      sessionId: "sess-phantom",
      timestamp: "2026-12-01T08:00:01Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_denied",
            name: "Agent",
            input: { description: "Denied agent", prompt: "Inspect secret file" },
          },
          {
            type: "tool_use",
            id: "toolu_pending",
            name: "Agent",
            input: { description: "Unfinished agent", prompt: "Waiting for approval" },
          },
        ],
      },
    },
    {
      type: "user",
      sessionId: "sess-phantom",
      timestamp: "2026-12-01T08:00:02Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_denied",
            is_error: true,
            content: "User rejected permission for Agent tool",
          },
        ],
      },
    },
  ];
  await writeFile(sessionFile, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  const arg = Buffer.from(
    JSON.stringify({ operation: "dialogue", provider: "claude", path: sessionFile }),
    "utf8",
  ).toString("base64url");
  const res = spawnSync(pythonExecutable(), [PROBE_PY, arg], {
    env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, PYTHONIOENCODING: "utf-8" },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  const groups = (parsed.messages || []).filter((m) => m.role === "subagent_group");
  const handbacks = (parsed.messages || []).filter(
    (m) => m.role === "agent_interaction" && m.interactionKind === "handback",
  );
  assert.equal(groups.length, 0, "denied/pending Agent calls without child files must not emit subagent_group");
  assert.equal(handbacks.length, 0, "failed Agent call must not emit fake handback card");
  assert.equal((parsed.subagents || []).length, 0);
});

test("Claude probe.py still emits subagent_group when an Agent call succeeded or created a child transcript", async (t) => {
  const fakeHome = await mkdtemp(path.join(tmpdir(), "scope-real-sub-"));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));

  const projDir = path.join(fakeHome, ".claude", "projects", "demo-proj");
  const subDir = path.join(projDir, "sess-real", "subagents");
  await mkdir(subDir, { recursive: true });
  await writeFile(
    path.join(subDir, "agent-abc123.meta.json"),
    JSON.stringify({ agentType: "Explore", description: "Code explorer", toolUseId: "toolu_ok" }),
    "utf8",
  );
  await writeFile(
    path.join(subDir, "agent-abc123.jsonl"),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-01T08:01:02Z",
      message: { role: "assistant", content: [{ type: "text", text: "Done exploring." }] },
    }) + "\n",
    "utf8",
  );

  const sessionFile = path.join(projDir, "sess-real.jsonl");
  const rows = [
    {
      type: "user",
      sessionId: "sess-real",
      timestamp: "2026-12-01T08:01:00Z",
      message: { role: "user", content: "Explore codebase" },
    },
    {
      type: "assistant",
      sessionId: "sess-real",
      timestamp: "2026-12-01T08:01:01Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_ok",
            name: "Agent",
            input: { description: "Code explorer", prompt: "List files" },
          },
          {
            type: "tool_use",
            id: "toolu_rejected",
            name: "Agent",
            input: { description: "Rejected sibling", prompt: "Blocked" },
          },
        ],
      },
    },
    {
      type: "user",
      sessionId: "sess-real",
      timestamp: "2026-12-01T08:01:03Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_ok",
            is_error: false,
            content: "Done exploring.",
          },
          {
            type: "tool_result",
            tool_use_id: "toolu_rejected",
            is_error: true,
            content: "Denied by user",
          },
        ],
      },
    },
  ];
  await writeFile(sessionFile, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  const arg = Buffer.from(
    JSON.stringify({ operation: "dialogue", provider: "claude", path: sessionFile }),
    "utf8",
  ).toString("base64url");
  const res = spawnSync(pythonExecutable(), [PROBE_PY, arg], {
    env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, PYTHONIOENCODING: "utf-8" },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  const groups = (parsed.messages || []).filter((m) => m.role === "subagent_group");
  assert.equal(groups.length, 1);
  assert.equal(groups[0].subagents.length, 1);
  assert.equal(groups[0].subagents[0].toolUseId, "toolu_ok");
});

test("AGY interactive subagent sync excludes preexisting historical subagents from earlier turns", async (t) => {
  const fakeHome = await mkdtemp(path.join(tmpdir(), "scope-agy-preexist-"));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));

  const parentSid = "sess-parent-1";
  const oldSubId = "old-sub-1111";
  const newSubId = "new-sub-2222";
  const logsDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", parentSid, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  const parentTranscript = path.join(logsDir, "transcript_full.jsonl");

  const oldTs = "2026-12-01T06:00:00Z";
  const newTs = new Date(Date.now() + 1000).toISOString();
  const initialRows = [
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: oldTs,
      tool_calls: [{ name: "invoke_subagent", args: { Role: "Old Blind Reviewer", TypeName: "research", Prompt: "Old task" } }],
    },
    {
      step_index: 2,
      type: "GENERIC",
      created_at: oldTs,
      content: `Created the following subagent: {"conversationId": "${oldSubId}"}`,
    },
  ];
  await writeFile(parentTranscript, initialRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  // Run the exact snapshot_preexisting_subagents + sync_brain_subagents logic from antigravity-interactive.py
  const scriptPath = path.join(REPO_ROOT, "bridge", "providers", "antigravity-interactive.py");
  const harness = `
import json, pathlib, re, sys, time, types
sys.modules.setdefault("fcntl", types.SimpleNamespace(flock=lambda *a, **k: None, LOCK_EX=2, LOCK_UN=8))
sys.modules.setdefault("scope_acp_forms", types.SimpleNamespace(fields=lambda s: [], validate=lambda f, c: c))
src = pathlib.Path(${JSON.stringify(scriptPath)}).read_text(encoding="utf-8")
prefix = src.split("\\nargs = [config[\\"executable\\"]")[0]
# Replace top-level run-dir setup so we can import the pure helpers directly
marker = 'state = {"status": "running"'
head = prefix.split('root = Path.home()')[0]
tail = marker + prefix.split(marker, 1)[1]
ns = {"config": {"resumeSessionId": "${parentSid}", "agyProfile": ""}, "sys": sys}
exec(head + "\\n" + tail, ns)
ns["state"]["sessionId"] = "${parentSid}"
ns["turn_started_at"] = time.time()
ns["snapshot_preexisting_subagents"]()
ns["sync_brain_subagents"]()
before_new = list(ns["subagents"].keys())
# Now append a genuinely new subagent created during this turn
with open(${JSON.stringify(parentTranscript)}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"step_index": 3, "type": "PLANNER_RESPONSE", "created_at": "${newTs}", "tool_calls": [{"name": "invoke_subagent", "args": {"Role": "New Reviewer", "TypeName": "research", "Prompt": "New task"}}]}) + "\\n")
    fh.write(json.dumps({"step_index": 4, "type": "GENERIC", "created_at": "${newTs}", "content": 'Created the following subagent: {"conversationId": "${newSubId}"}'}) + "\\n")
ns["sync_brain_subagents"]()
after_new = list(ns["subagents"].keys())
print(json.dumps({"before_new": before_new, "after_new": after_new}))
`;

  const res = spawnSync(pythonExecutable(), ["-c", harness], {
    env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, PYTHONIOENCODING: "utf-8" },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout.trim());
  assert.deepEqual(out.before_new, [], "preexisting historical subagents must NOT leak into new turn");
  assert.deepEqual(out.after_new, [newSubId], "only newly created subagents in this turn should appear");
});
