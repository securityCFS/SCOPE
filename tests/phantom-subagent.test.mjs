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
