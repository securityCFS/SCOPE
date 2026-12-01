import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { tmpdir } from "node:os";
import { pythonExecutable } from "../bridge/local/python-probe.mjs";
import {
  buildHandoffMarkdown,
  buildHandoffPrompt,
  createTaskHandoffService,
  findTaskGroupForSession,
  normalizeTaskGroups,
  upsertTaskGroupSession,
} from "../bridge/session-handoff.mjs";
import { taskHandoffRoutes } from "../bridge/routes/task-handoff.mjs";

test("taskGroups helpers normalize, upsert, deduplicate, and match sessions across providers", () => {
  const { group, taskGroups } = upsertTaskGroupSession({}, {
    title: "Refactor Auth",
    host: "gpu-box-1",
    cwd: "/work/app",
    handoffPath: "/home/u/.local/state/scope/handoffs/tg-1/latest.md",
    sessions: [
      {
        provider: "codex",
        host: "gpu-box-1",
        sessionId: "c-1",
        key: '["gpu-box-1","codex","c-1"]',
        roleLabel: "主实现",
      },
      {
        provider: "antigravity",
        host: "gpu-box-1",
        sessionId: "g-1",
        key: '["gpu-box-1","antigravity","g-1"]',
        profile: "acc2",
        roleLabel: "代码审阅",
      },
    ],
  });
  assert.equal(group.sessions.length, 2);
  const found = findTaskGroupForSession(normalizeTaskGroups(taskGroups), {
    host: "gpu-box-1",
    provider: "antigravity",
    sessionId: "g-1",
  });
  assert.equal(found?.id, group.id);
  const md = buildHandoffMarkdown({
    title: "Refactor Auth",
    mode: "delegate",
    roleLabel: "代码审阅",
    source: { host: "gpu-box-1", cwd: "/work/app", provider: "codex", sessionId: "c-1" },
    gitInfo: { isGit: true, branch: "feat/auth", status: ["M bridge/auth.mjs"], recentCommits: ["abc1234 init"] },
    turns: [{ role: "user", text: "Fix profile switch" }, { role: "assistant", text: "Implemented activate endpoint." }],
    siblingSessions: group.sessions,
  });
  assert.match(md, /Workspace Git Ground Truth/);
  assert.match(md, /feat\/auth/);
  assert.match(md, /Linked Task Agents/);
  const prompt = buildHandoffPrompt({
    handoffPath: "/tmp/latest.md",
    markdown: md,
    mode: "handoff",
    skillInstalled: true,
  });
  assert.match(prompt, /scope-session-handoff/);
  assert.match(prompt, /\/tmp\/latest\.md/);
});

test("createTaskHandoffService installs skill, previews git + dialogue, dispatches handoff capsule, links and messages siblings", async (t) => {
  const fakeHome = await mkdtemp(path.join(tmpdir(), "scope-handoff-home-"));
  const repoDir = path.join(fakeHome, "repo");
  await mkdir(repoDir, { recursive: true });
  t.after(() => rm(fakeHome, { recursive: true, force: true }));

  // Initialize tiny git repo to test live git ground-truth extraction
  spawnSync("git", ["init", "-b", "main"], { cwd: repoDir, encoding: "utf8" });
  await writeFile(path.join(repoDir, "README.md"), "# Demo\n");
  spawnSync("git", ["add", "README.md"], { cwd: repoDir, encoding: "utf8" });
  spawnSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
    { cwd: repoDir, encoding: "utf8" },
  );
  await writeFile(path.join(repoDir, "README.md"), "# Demo modified\n");

  const runIsolatedPython = async (script, args) => {
    const res = spawnSync(pythonExecutable(), ["-", ...args], {
      input: script,
      env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, PYTHONIOENCODING: "utf-8" },
      encoding: "utf8",
    });
    return { code: res.status ?? 1, stdout: res.stdout || "", stderr: res.stderr || "" };
  };

  let managementState = { taskGroups: {} };
  const spawnedCalls = [];
  const sentCalls = [];
  let notified = 0;

  const service = createTaskHandoffService({
    getSnapshot: () => ({ hosts: [{ alias: "@local", reachable: true }] }),
    getManagementState: () => managementState,
    setManagementState: (next) => { managementState = next; },
    persistManagementState: async () => {},
    notifyClients: () => { notified += 1; },
    localPython: runIsolatedPython,
    sessionCatalog: {
      dialogue: async () => ({
        messages: [
          { role: "user", text: "Implement AGY profile switching" },
          { role: "assistant", text: "Added /api/auth/agy-profiles/activate." },
        ],
      }),
    },
    spawnSession: async (opts) => {
      spawnedCalls.push(opts);
      return {
        key: `cli:new-${spawnedCalls.length}`,
        sessionId: `target-sid-${spawnedCalls.length}`,
        host: opts.host,
        provider: opts.provider,
        cwd: opts.cwd,
        status: "running",
      };
    },
    sendToSession: async (opts) => {
      sentCalls.push(opts);
      return { ok: true };
    },
    hostRuntimeConfig: () => ({ defaultAgyProfile: "acc2" }),
  });

  // 1. Install portable SKILL.md into all standard agent skill directories
  const installed = await service.installSkill("@local");
  assert.equal(installed.ok, true);
  assert.ok(installed.installedPaths.length >= 4);
  const claudeSkill = await readFile(
    path.join(fakeHome, ".claude", "skills", "scope-session-handoff", "SKILL.md"),
    "utf8",
  );
  assert.match(claudeSkill, /name:\s*scope-session-handoff/);

  // 2. Preview extracts git branch/dirty file + source dialogue + skillInstalled=true
  const prev = await service.preview({
    host: "@local",
    cwd: repoDir,
    provider: "claude",
    sessionId: "src-claude-1",
    key: '["@local","claude","src-claude-1"]',
    title: "AGY Fixes",
  });
  assert.equal(prev.skillInstalled, true);
  assert.equal(prev.git.isGit, true);
  assert.equal(prev.git.branch, "main");
  assert.ok(prev.git.status.some((line) => line.includes("README.md")));
  assert.equal(prev.turnsCount, 2);
  assert.match(prev.markdown, /Implement AGY profile switching/);

  // 3. Dispatch handoff into Antigravity (inheriting acc2) writes capsule & links TaskGroup
  const dispatched = await service.dispatch({
    host: "@local",
    cwd: repoDir,
    mode: "handoff",
    taskTitle: "AGY Fixes",
    roleLabel: "AGY 接力验证",
    sourceProvider: "claude",
    sourceSessionId: "src-claude-1",
    sourceKey: '["@local","claude","src-claude-1"]',
    targetProvider: "antigravity",
    extraInstruction: "Run final checks on acc2",
  });
  assert.equal(dispatched.ok, true);
  assert.equal(spawnedCalls.length, 1);
  assert.equal(spawnedCalls[0].provider, "antigravity");
  assert.equal(spawnedCalls[0].agyProfile, "acc2");
  assert.match(spawnedCalls[0].prompt, /Run final checks on acc2/);
  assert.ok(dispatched.handoffPath);
  const capsuleOnDisk = await readFile(dispatched.handoffPath, "utf8");
  assert.match(capsuleOnDisk, /SCOPE Task Handoff Capsule/);
  assert.equal(dispatched.taskGroup.sessions.length, 2);
  assert.ok(notified >= 1);

  // 4. Send coordination message to linked sibling agent via route handler
  let routeResp = null;
  const route = taskHandoffRoutes(service, {
    readJsonBody: async () => ({
      key: dispatched.target.key,
      host: "@local",
      provider: "antigravity",
      sessionId: dispatched.target.sessionId,
      cwd: repoDir,
      profile: "acc2",
      prompt: "Please share your verification summary.",
    }),
    jsonResponse: (_res, status, value) => { routeResp = { status, value }; },
  });
  await route({ method: "POST" }, { setHeader() {} }, new URL("http://localhost/api/task-handoff/message"));
  assert.equal(routeResp.status, 200);
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].agyProfile, "acc2");

  // 5. Unlink session cleanly
  const unlinked = await service.linkSession({
    action: "unlink",
    groupId: dispatched.taskGroup.id,
    host: "@local",
    provider: "antigravity",
    sessionId: dispatched.target.sessionId,
    key: dispatched.target.key,
  });
  assert.equal(unlinked.taskGroup.sessions.length, 1);
});
