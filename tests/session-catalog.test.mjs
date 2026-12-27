import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pythonExecutable } from "../bridge/local/python-probe.mjs";
import { SessionCatalog } from "../bridge/session-catalog/catalog.mjs";

test("catalog scans all three native history formats and keeps only resumable Claude sessions", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-catalog-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const codex = path.join(home, ".codex", "sessions");
  const claude = path.join(home, ".claude", "projects", "project");
  const agy = path.join(home, ".gemini", "antigravity-cli");
  await Promise.all([codex, claude, agy].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(path.join(codex, "one.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "codex-one", cwd: "/work" } }) + "\n");
  await writeFile(path.join(claude, "two.jsonl"), JSON.stringify({ type: "user", sessionId: "claude-two", cwd: "/work", message: { role: "user", content: "hello Claude" } }) + "\n");
  await mkdir(path.join(claude, "subagents"));
  await writeFile(path.join(claude, "subagents", "child.jsonl"), JSON.stringify({ type: "user", sessionId: "claude-two", message: { content: "wrong title" } }) + "\n");
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"), PYTHONIOENCODING: "utf-8" };
  const seed = spawnSync(pythonExecutable(), ["-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('CREATE TABLE conversation_summaries(conversation_id,title,preview,workspace_uris,last_modified_time)'); c.execute(\"INSERT INTO conversation_summaries VALUES ('agy-three','AGY title','preview','[\\\"file:///work\\\"]','2026-11-05')\"); c.commit()", path.join(agy, "conversation_summaries.db")], { env, encoding: "utf8" });
  assert.equal(seed.status, 0, seed.stderr);
  const script = await readFile(new URL("../bridge/session-catalog/probe.py", import.meta.url), "utf8");
  function probe(payload) {
    const result = spawnSync(pythonExecutable(), ["-", Buffer.from(JSON.stringify(payload)).toString("base64url")], { input: script, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  for (let i = 0; i < 2; i++) {
    const result = probe({ operation: "scan" });
    assert.equal(result.entries.length, 3);
    assert.equal(result.entries.find((entry) => entry.provider === "claude").title, "hello Claude");
    assert.equal(result.entries.find((entry) => entry.provider === "antigravity").cwd, "/work");
    assert.deepEqual(result.errors, []);
  }
  assert.equal(probe({ operation: "dialogue", provider: "claude", path: path.join(claude, "two.jsonl") }).messages[0].text, "hello Claude");
});

test("catalog retains cached sessions when one host fails and never sends local probes through SSH", async () => {
  let fails = false;
  const catalog = new SessionCatalog({ hosts: () => [{ alias: "@local", reachable: true }, { alias: "remote", reachable: true }],
    local: async () => ({ code: 0, stdout: '{"entries":[],"errors":[]}' }),
    run: async (host) => { assert.equal(host, "remote"); if (fails) throw new Error("offline"); return { code: 0, stdout: '{"entries":[{"provider":"claude","sessionId":"a","cwd":"/work"}],"errors":[]}' }; },
  });
  await catalog.refresh(true); fails = true; await catalog.refresh(true);
  assert.equal(catalog.records.size, 1);
  assert.equal(catalog.scans.get("remote").stale, true);
  assert.equal(catalog.scans.get("@local").errors.length, 0);
});

test("probe detects active cross-server SCOPE runs on scan and dialogue while ignoring dead PIDs", { skip: process.platform === "win32" }, async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-catalog-runs-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const claudeDir = path.join(home, ".claude", "projects", "demo");
  const agyDir = path.join(home, ".gemini", "antigravity-cli");
  const liveClaudeRun = path.join(home, ".local", "state", "scope", "runs", "run-live-claude");
  const liveAgyRun = path.join(home, ".local", "state", "scope", "runs", "run-live-agy");
  const deadRun = path.join(home, ".local", "state", "scope", "runs", "run-dead");
  await Promise.all(
    [claudeDir, agyDir, liveClaudeRun, liveAgyRun, deadRun].map((dir) =>
      mkdir(dir, { recursive: true }),
    ),
  );
  const claudeFile = path.join(claudeDir, "c-live.jsonl");
  await writeFile(
    claudeFile,
    JSON.stringify({
      type: "user",
      sessionId: "c-live",
      cwd: "/work",
      message: { role: "user", content: "live claude task" },
    }) + "\n",
  );
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    PYTHONIOENCODING: "utf-8",
  };
  const seed = spawnSync(
    pythonExecutable(),
    [
      "-c",
      "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('CREATE TABLE conversation_summaries(conversation_id,title,preview,workspace_uris,last_modified_time)'); c.execute(\"INSERT INTO conversation_summaries VALUES ('a-live','Live AGY','preview','[\\\"file:///work\\\"]','2026-12-13')\"); c.commit()",
      path.join(agyDir, "conversation_summaries.db"),
    ],
    { env, encoding: "utf8" },
  );
  assert.equal(seed.status, 0, seed.stderr);

  const nowSec = Date.now() / 1000;
  await writeFile(
    path.join(liveClaudeRun, "status.json"),
    JSON.stringify({ status: "running", pid: process.pid, startedAt: nowSec - 10 }),
  );
  await writeFile(
    path.join(liveClaudeRun, "claude-config.json"),
    JSON.stringify({ provider: "claude", executable: "claude", resumeSessionId: "c-live" }),
  );
  await writeFile(
    path.join(liveClaudeRun, "interactive.json"),
    JSON.stringify({
      status: "running",
      sessionId: "c-live",
      permissions: [{ id: "p1", toolName: "Bash" }],
      subagents: [{ id: "sub-1", status: "working" }],
    }),
  );

  await writeFile(
    path.join(liveAgyRun, "status.json"),
    JSON.stringify({ status: "running", pid: process.pid, startedAt: nowSec - 5 }),
  );
  await writeFile(
    path.join(liveAgyRun, "claude-config.json"),
    JSON.stringify({ provider: "antigravity", executable: "agy" }),
  );
  await writeFile(
    path.join(liveAgyRun, "interactive.json"),
    JSON.stringify({
      status: "running",
      sessionId: "a-live",
      permissions: [],
      subagents: [{ id: "sub-a", status: "working" }, { id: "sub-b", status: "completed" }],
    }),
  );

  // Dead PID must be ignored
  await writeFile(
    path.join(deadRun, "status.json"),
    JSON.stringify({ status: "running", pid: 99999999, startedAt: nowSec - 100 }),
  );
  await writeFile(
    path.join(deadRun, "claude-config.json"),
    JSON.stringify({ provider: "claude", executable: "claude", resumeSessionId: "c-dead" }),
  );

  const script = await readFile(new URL("../bridge/session-catalog/probe.py", import.meta.url), "utf8");
  const runProbe = (payload) => {
    const result = spawnSync(
      pythonExecutable(),
      ["-", Buffer.from(JSON.stringify(payload)).toString("base64url")],
      { input: script, env, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  const scanned = runProbe({ operation: "scan" });
  const claudeEntry = scanned.entries.find((e) => e.provider === "claude" && e.sessionId === "c-live");
  assert.equal(claudeEntry.scopeRun?.active, true);
  assert.equal(claudeEntry.scopeRun?.status, "waiting_permission");
  assert.equal(claudeEntry.scopeRun?.waitingPermissions, 1);
  assert.equal(claudeEntry.activeSubagents, 1);

  const agyEntry = scanned.entries.find((e) => e.provider === "antigravity" && e.sessionId === "a-live");
  assert.equal(agyEntry.scopeRun?.active, true);
  assert.equal(agyEntry.scopeRun?.status, "running");
  assert.equal(agyEntry.activeSubagents, 1);

  const dialogue = runProbe({ operation: "dialogue", provider: "claude", path: claudeFile });
  assert.equal(dialogue.scopeRun?.active, true);
  assert.equal(dialogue.scopeRun?.status, "waiting_permission");
  assert.equal(dialogue.scopeRun?.runId, "run-live-claude");
});

test("probe.py preserves initial launch cwd for Claude sessions despite transient cd into worktrees", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-claude-cwd-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const claudeDir = path.join(home, ".claude", "projects", "-work-myrepo");
  await mkdir(claudeDir, { recursive: true });
  const rows = [
    { type: "session-owner", pid: 1234 },
    {
      type: "user",
      sessionId: "claude-stable-cwd",
      cwd: "/work/myrepo",
      message: { role: "user", content: "Build feature" },
    },
    {
      type: "assistant",
      sessionId: "claude-stable-cwd",
      cwd: "/work/myrepo/.agents/worktrees/feature-a",
      message: { role: "assistant", content: "Checking worktree" },
    },
    {
      type: "assistant",
      sessionId: "claude-stable-cwd",
      cwd: "/home/dev/.local/state/scope/subagent-worktrees/myrepo-abc/xsub-123",
      message: { role: "assistant", content: "Inspecting child worktree" },
    },
  ];
  await writeFile(
    path.join(claudeDir, "claude-stable-cwd.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    PYTHONIOENCODING: "utf-8",
  };
  const script = await readFile(new URL("../bridge/session-catalog/probe.py", import.meta.url), "utf8");
  const result = spawnSync(
    pythonExecutable(),
    ["-", Buffer.from(JSON.stringify({ operation: "scan" })).toString("base64url")],
    { input: script, env, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const scanned = JSON.parse(result.stdout);
  const entry = scanned.entries.find((e) => e.sessionId === "claude-stable-cwd");
  assert.equal(entry?.cwd, "/work/myrepo");
  assert.equal(entry?.subagentOf, undefined);
});

test("probe.py excludes AGY workflow/non-top-level child sessions via spawner_conversation_id and non_top_level", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-agy-non-top-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agyDir = path.join(home, ".gemini", "antigravity-cli");
  await mkdir(agyDir, { recursive: true });
  const dbPath = path.join(agyDir, "conversation_summaries.db");

  const seed = spawnSync(
    pythonExecutable(),
    [
      "-c",
      `import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute("""CREATE TABLE conversation_summaries(
  conversation_id TEXT,
  title TEXT,
  preview TEXT,
  workspace_uris TEXT,
  last_modified_time TEXT,
  project_id TEXT,
  parent_conversation_id TEXT,
  spawner_conversation_id TEXT,
  non_top_level INTEGER,
  status TEXT
)""")
con.execute("INSERT INTO conversation_summaries VALUES ('parent-main-1', 'Main Session', 'Main Session', '[\\\"file:///work/UniRUA\\\"]', '2026-12-27T13:19:32Z', 'default-cli-project', '', '', 0, 'CASCADE_RUN_STATUS_IDLE')")
con.execute("INSERT INTO conversation_summaries VALUES ('wf-batch-1', '', 'Audit Batch 1/7', '[\\\"file:///work/UniRUA\\\"]', '2026-12-27T13:20:00Z', 'default-cli-project', '', 'parent-main-1', 1, 'CASCADE_RUN_STATUS_RUNNING')")
con.execute("INSERT INTO conversation_summaries VALUES ('legacy-sub-1', '', 'Legacy Subagent', '[\\\"file:///work/UniRUA\\\"]', '2026-12-27T13:20:01Z', 'default-cli-project', 'parent-main-1', 'parent-main-1', 1, 'CASCADE_RUN_STATUS_IDLE')")
con.execute("INSERT INTO conversation_summaries VALUES ('headless-worker-1', '', 'Headless helper', '[\\\"file:///work/UniRUA\\\"]', '2026-12-27T13:20:02Z', 'default-cli-project', '', '', 1, 'CASCADE_RUN_STATUS_IDLE')")
con.commit()
con.close()`,
      dbPath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(seed.status, 0, seed.stderr);

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    PYTHONIOENCODING: "utf-8",
  };
  const script = await readFile(new URL("../bridge/session-catalog/probe.py", import.meta.url), "utf8");
  const result = spawnSync(
    pythonExecutable(),
    ["-", Buffer.from(JSON.stringify({ operation: "scan" })).toString("base64url")],
    { input: script, env, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const scanned = JSON.parse(result.stdout);
  const agyEntries = scanned.entries.filter((e) => e.provider === "antigravity");
  assert.deepEqual(
    agyEntries.map((e) => e.sessionId),
    ["parent-main-1"],
  );
  assert.equal(agyEntries[0].activeSubagents, 1);
});
