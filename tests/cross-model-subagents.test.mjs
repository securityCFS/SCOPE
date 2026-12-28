import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { jsonResponse, readJsonBody, requestHandler } from "../bridge/http.mjs";
import { pythonExecutable } from "../bridge/local/python-probe.mjs";
import {
  SCOPE_SUBAGENT_PROMPT_BEGIN,
  SCOPE_SUBAGENT_PROMPT_END,
  syncSubagentInstructions,
} from "../bridge/mcp/install-subagent-mcp.mjs";
import {
  createMcpHandler,
  MCP_TOOLS,
  resolveParentContext,
} from "../bridge/mcp/subagent-server.mjs";
import { subagentRoutes } from "../bridge/subagents/routes.mjs";
import {
  CrossModelSubagentService,
  isSubagentWorktreePath,
} from "../bridge/subagents/service.mjs";
import { CliConversations } from "../bridge/providers/conversations.mjs";
import {
  inferCrossModelSubagentOf,
  isCrossModelSubagentEntry,
  isCrossModelSubagentText,
} from "../lib/subagent-detect.js";
import { mergeCatalogEntries } from "../lib/session-catalog-merge.js";

function runGit(cwd, args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

test("CrossModelSubagentService manages spawn, wait, steer, workflow, depth & concurrency guardrails", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "scope-xsub-state-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const spawned = [];
  const sent = [];
  const controls = [];
  const cliSessions = new Map();

  const service = await new CrossModelSubagentService({
    stateDirectory: stateDir,
    hostStateRoot: path.join(stateDir, "host-state"),
    maxDepth: 2,
    maxConcurrentPerParent: 2,
    runHostCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    runSshCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    getSnapshot: () => ({ hosts: [{ alias: "@local", reachable: true, agents: [] }], appServer: { pendingRequests: [] } }),
    cliConversations: {
      sessions: cliSessions,
      read: async () => {},
      control: async (body) => {
        controls.push(body);
        if (body.action === "stop" && cliSessions.has(body.key)) {
          cliSessions.get(body.key).status = "stopped";
        }
      },
    },
    sessionCatalog: { dialogue: async () => ({ messages: [] }) },
    appServerManager: {
      sessionRecords: () => [],
      interruptTurn: async () => {},
    },
    spawnSession: async (opts) => {
      spawned.push(opts);
      const key = `cli:child-${spawned.length}`;
      const sid = `sid-${opts.provider}-${spawned.length}`;
      cliSessions.set(key, {
        key,
        host: opts.host,
        provider: opts.provider,
        sessionId: sid,
        status: "running",
        permissions: [],
        turns: [
          {
            id: `t-${spawned.length}`,
            prompt: opts.prompt,
            status: "running",
            events: [{ kind: "tool", name: "Read", input: { path: "app.py" }, output: "ok" }],
            partial: "Analyzing...",
            text: "",
            createdAt: Date.now(),
          },
        ],
        updatedAt: Date.now(),
      });
      return { key, sessionId: sid, host: opts.host, provider: opts.provider, cwd: opts.cwd, status: "running" };
    },
    sendSession: async (opts) => {
      sent.push(opts);
      return { ok: true, deliveryMode: opts.deliveryMode };
    },
    readSession: async () => null,
  }).load();

  // Spawn two specialists in parallel from an Antigravity parent
  const child1 = await service.spawn({
    host: "@local",
    parentProvider: "antigravity",
    parentSessionId: "agy-parent-1",
    parentCwd: "/home/dev/project",
    provider: "claude",
    role: "Security Auditor",
    prompt: "Audit auth middleware",
    isolation: "readonly",
    depth: 0,
  });
  const child2 = await service.spawn({
    host: "@local",
    parentProvider: "antigravity",
    parentSessionId: "agy-parent-1",
    parentCwd: "/home/dev/project",
    provider: "claude",
    role: "Perf Reviewer",
    prompt: "Check hot loops",
    isolation: "readonly",
    depth: 0,
  });
  assert.equal(child1.depth, 1);
  assert.equal(spawned[0].permissionMode, "plan");
  assert.equal(spawned[0].subagentDepth, 1);

  // lookupChild returns subagentOf metadata for sidebar hiding
  const meta = service.lookupChild({
    host: "@local",
    provider: "claude",
    sessionId: child1.childSessionId,
  });
  assert.equal(meta?.parentSessionId, "agy-parent-1");
  assert.equal(meta?.isolation, "readonly");

  // Concurrency cap blocks 3rd active subagent for same parent
  await assert.rejects(
    service.spawn({
      host: "@local",
      parentProvider: "antigravity",
      parentSessionId: "agy-parent-1",
      parentCwd: "/home/dev/project",
      provider: "claude",
      role: "Extra Worker",
      prompt: "Too many",
      isolation: "readonly",
    }),
    /上限 2/,
  );

  // Depth guardrail blocks grandchildren beyond maxDepth=2
  await assert.rejects(
    service.spawn({
      host: "@local",
      parentProvider: "claude",
      parentSessionId: child1.childSessionId,
      parentCwd: "/home/dev/project",
      provider: "codex",
      role: "Deep Grandchild",
      prompt: "Nested too deep",
      isolation: "readonly",
      depth: 2,
    }),
    /最大嵌套深度/,
  );

  // Workflow normalizes live CLI events into drawer steps
  const wf = await service.workflow(child1.id);
  assert.equal(wf.found, true);
  assert.equal(wf.crossModel, true);
  assert.ok(wf.steps.some((s) => s.kind === "prompt"));
  assert.ok(wf.steps.some((s) => s.kind === "tool" && s.toolName === "Read"));

  // Default send mode steers directly without queuing; explicit queue still works
  await service.send(child1.id, { message: "Focus on token expiry" });
  assert.equal(sent.at(-1).deliveryMode, "steer");
  await service.send(child1.id, { message: "Optional follow-up", mode: "queue" });
  assert.equal(sent.at(-1).deliveryMode, "queue");

  // Complete child1 and cancel child2, then wait resolves with concise summary
  const c1 = cliSessions.get(child1.childKey);
  c1.status = "completed";
  c1.turns[0].status = "completed";
  c1.turns[0].text = "Audit complete: 0 critical issues.";
  await service.cancel(child2.id);
  assert.equal(controls.at(-1).action, "stop");

  const waited = await service.wait({ subagentIds: [child1.id, child2.id], waitMode: "all", timeoutSec: 5 });
  assert.equal(waited.completed, true);
  assert.equal(waited.results[0].status, "completed");
  assert.match(waited.results[0].summary, /Audit complete/);
  assert.equal(waited.results[1].status, "stopped");
});

test("worktree isolation creates off-repo directory outside project root, diffs, merges, and cleans up", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "scope-xsub-git-"));
  const repoDir = path.join(workspace, "demo-repo");
  const stateDir = path.join(workspace, "state");
  await mkdir(repoDir, { recursive: true });
  t.after(() => rm(workspace, { recursive: true, force: true }));

  runGit(repoDir, ["init"]);
  runGit(repoDir, ["config", "user.name", "Test User"]);
  runGit(repoDir, ["config", "user.email", "test@example.com"]);
  await writeFile(path.join(repoDir, "README.md"), "hello\n", "utf8");
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "initial"]);

  const hostStateDir = path.join(workspace, "host-state", ".local", "state", "scope");
  const service = await new CrossModelSubagentService({
    stateDirectory: stateDir,
    hostStateRoot: hostStateDir,
    runHostCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    runSshCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    getSnapshot: () => ({ hosts: [{ alias: "@local", reachable: true, agents: [] }] }),
    cliConversations: { sessions: new Map() },
    sessionCatalog: { dialogue: async () => ({ messages: [] }) },
    appServerManager: { sessionRecords: () => [] },
    spawnSession: async (opts) => ({
      key: "cli:wt-1",
      sessionId: "wt-sid-1",
      host: opts.host,
      provider: opts.provider,
      cwd: opts.cwd,
      status: "completed",
    }),
    sendSession: async () => ({ ok: true }),
    readSession: async () => null,
  }).load();

  const sub = await service.spawn({
    host: "@local",
    parentProvider: "antigravity",
    parentSessionId: "agy-git-1",
    parentCwd: repoDir,
    provider: "codex",
    role: "Doc Updater",
    prompt: "Update README",
    isolation: "worktree",
  });
  t.after(async () => {
    await service.diff(sub.id, { action: "discard" }).catch(() => {});
  });

  // Worktree MUST live under <hostStateRoot>/subagent-worktrees/, NEVER inside repoDir!
  assert.equal(isSubagentWorktreePath(sub.worktreePath), true);
  assert.ok(!path.resolve(sub.worktreePath).startsWith(path.resolve(repoDir)));
  assert.equal(existsSync(sub.worktreePath), true);

  // Edit file inside isolated worktree: parent repo stays completely clean
  await writeFile(path.join(sub.worktreePath, "README.md"), "hello from subagent\n", "utf8");
  assert.equal(runGit(repoDir, ["status", "--porcelain"]), "");

  const patch = await service.diff(sub.id, { action: "patch" });
  assert.equal(patch.hasWorktree, true);
  assert.match(patch.patch, /hello from subagent/);

  // Apply & clean merges cleanly into parent repo and removes off-repo worktree
  const applied = await service.diff(sub.id, { action: "apply", cleanupWorktree: true });
  assert.equal(applied.ok, true);
  assert.equal(applied.cleaned, true);
  assert.equal(existsSync(sub.worktreePath), false);
  assert.equal((await readFile(path.join(repoDir, "README.md"), "utf8")).trim(), "hello from subagent");

  // Non-Git directory fails closed for worktree isolation
  const nonGitDir = path.join(workspace, "plain-folder");
  await mkdir(nonGitDir, { recursive: true });
  await assert.rejects(
    service.spawn({
      host: "@local",
      parentCwd: nonGitDir,
      provider: "claude",
      role: "Writer",
      prompt: "Edit",
      isolation: "worktree",
    }),
    /不是 Git 仓库/,
  );
});

test("MCP stdio JSON-RPC handler enforces auth token, resolves profile-isolated parent run, and drives subagent routes", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "scope-xsub-mcp-"));
  const stateDir = path.join(tmp, "state");
  t.after(() => rm(tmp, { recursive: true, force: true }));

  // Verify parent context resolves live sessionId from SCOPE_REAL_HOME + SCOPE_PARENT_RUN_ID even under isolated AGY profile HOME
  const runDir = path.join(tmp, "real-home", ".local", "state", "scope", "runs", "run-xyz");
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(runDir, "interactive.json"), JSON.stringify({ sessionId: "agy-live-999" }), "utf8");
  const resolved = resolveParentContext(
    {
      HOME: path.join(tmp, "real-home", ".agy-profiles", "acc2"),
      SCOPE_REAL_HOME: path.join(tmp, "real-home"),
      SCOPE_PARENT_RUN_ID: "run-xyz",
      SCOPE_PARENT_PROVIDER: "antigravity",
      SCOPE_PARENT_CWD: "/home/dev/repo",
      SCOPE_SUBAGENT_DEPTH: "1",
    },
    "/fallback",
  );
  assert.equal(resolved.parentSessionId, "agy-live-999");
  assert.equal(resolved.parentProvider, "antigravity");
  assert.equal(resolved.depth, 1);

  // Boot HTTP server with subagentRoutes + auth token enforcement
  const service = await new CrossModelSubagentService({
    stateDirectory: stateDir,
    hostStateRoot: path.join(tmp, "host-state"),
    runHostCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    runSshCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    getSnapshot: () => ({ hosts: [{ alias: "@local", reachable: true, agents: [] }] }),
    cliConversations: { sessions: new Map(), control: async () => {} },
    sessionCatalog: { dialogue: async () => ({ messages: [] }) },
    appServerManager: { sessionRecords: () => [] },
    spawnSession: async (opts) => ({
      key: "cli:mcp-1",
      sessionId: "mcp-sid-1",
      host: opts.host,
      provider: opts.provider,
      cwd: opts.cwd,
      status: "completed",
    }),
    sendSession: async () => ({ ok: true, deliveryMode: "queue" }),
    readSession: async () => ({ status: "completed", lastAssistantText: "MCP subagent result" }),
    listProviderModels: async ({ provider, agyProfile }) => {
      if (provider === "codex") {
        return [
          {
            id: "gpt-6.3-astra",
            model: "gpt-6.3-astra",
            displayName: "GPT-6.3 Astra",
            isDefault: true,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
          },
        ];
      }
      if (provider === "claude") {
        return [
          {
            id: "opus",
            label: "Opus",
            resolvedModel: "claude-opus-4-6",
            efforts: ["low", "medium", "high", "max"],
            supportsAutoMode: true,
          },
        ];
      }
      if (provider === "antigravity" && agyProfile === "acc2") {
        return [{ id: "gemini-3.1-pro-high", label: "Gemini 3.1 Pro", efforts: ["low", "high"], supportsPlanMode: true }];
      }
      throw new Error("default agy offline");
    },
  }).load();

  const route = subagentRoutes(service, {
    readJsonBody,
    jsonResponse,
    trustedOrigins: new Set(["http://localhost:3000"]),
    mcpServerPath: "/scope/bridge/mcp/subagent-server.mjs",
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

  // Unauthorized POST without token or trusted origin is rejected (403)
  const unauth = await fetch(`${bridgeUrl}/api/subagents/spawn`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "claude", role: "Bad", prompt: "nope", cwd: "/work" }),
  });
  assert.equal(unauth.status, 403);

  // Authorized MCP handler drives initialize -> tools/list -> subagent_spawn -> subagent_status
  const mcp = createMcpHandler({
    bridgeUrl,
    env: {
      SCOPE_PARENT_PROVIDER: "antigravity",
      SCOPE_PARENT_SESSION_ID: "agy-root-1",
      SCOPE_PARENT_CWD: "/home/dev/repo",
      SCOPE_SUBAGENT_DEPTH: "0",
    },
    tokenLoader: () => service.authToken,
  });

  const init = await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(init.result.serverInfo.name, "scope-subagent");
  const listed = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(listed.result.tools.length, MCP_TOOLS.length);

  const spawned = await mcp({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "subagent_spawn",
      arguments: { provider: "codex", role: "GPT Analyst", prompt: "Check math", isolation: "readonly" },
    },
  });
  assert.equal(Boolean(spawned.result.isError), false);
  const sub = JSON.parse(spawned.result.content[0].text);
  assert.equal(sub.provider, "codex");
  assert.equal(sub.parentSessionId, "agy-root-1");

  const statusRes = await mcp({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "subagent_status", arguments: { subagentId: sub.id } },
  });
  assert.equal(Boolean(statusRes.result.isError), false);
  assert.equal(JSON.parse(statusRes.result.content[0].text).subagent.id, sub.id);

  // subagent_models queries all 3 providers with partial-failure isolation
  const allModelsRes = await mcp({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "subagent_models", arguments: {} },
  });
  assert.equal(Boolean(allModelsRes.result.isError), false);
  const allModels = JSON.parse(allModelsRes.result.content[0].text);
  assert.equal(allModels.providers.codex.available, true);
  assert.deepEqual(allModels.providers.codex.models[0].efforts, ["low", "medium", "high", "xhigh"]);
  assert.equal(allModels.providers.claude.available, true);
  assert.equal(allModels.providers.claude.models[0].resolvedModel, "claude-opus-4-6");
  assert.equal(allModels.providers.antigravity.available, false);
  assert.match(allModels.providers.antigravity.error, /offline/);

  // subagent_models with provider + agyProfile targets specific profile
  const agyModelsRes = await mcp({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "subagent_models", arguments: { provider: "antigravity", agyProfile: "acc2" } },
  });
  assert.equal(Boolean(agyModelsRes.result.isError), false);
  const agyModels = JSON.parse(agyModelsRes.result.content[0].text);
  assert.equal(agyModels.providers.antigravity.available, true);
  assert.equal(agyModels.providers.antigravity.agyProfile, "acc2");
  assert.equal(agyModels.providers.antigravity.models[0].id, "gemini-3.1-pro-high");

  // Gateway-proxied loopback permission POST (origin stripped by private-gateway) is accepted,
  // while cross-origin POST is rejected (403) and Antigravity ACP auto-resolves optionId.
  const evilPerm = await fetch(`${bridgeUrl}/api/subagents/${encodeURIComponent(sub.id)}/permission`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ requestId: "1", decision: "allow" }),
  });
  assert.equal(evilPerm.status, 403);

  const agyControls = [];
  service.cliConversations.control = async (body) => {
    agyControls.push(body);
    return { status: "queued" };
  };
  const agySub = await service.spawn({
    host: "@local",
    provider: "antigravity",
    role: "AGY Reviewer",
    prompt: "Check file",
    isolation: "readonly",
    cwd: "/home/dev/repo",
    parentProvider: "claude",
    parentSessionId: "claude-root-1",
  });
  service.cliConversations.sessions.set(agySub.childKey, {
    key: agySub.childKey,
    provider: "antigravity",
    host: "@local",
    status: "waiting_permission",
    permissions: [
      {
        id: "1",
        kind: "acp-permission",
        tool: "File docs/harness/tools.md",
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
    ],
    turns: [],
  });
  const gatewayPerm = await fetch(`${bridgeUrl}/api/subagents/${encodeURIComponent(agySub.id)}/permission`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: "1", decision: "allow" }),
  });
  assert.equal(gatewayPerm.status, 200);
  assert.equal(agyControls.length, 1);
  assert.equal(agyControls[0].optionId, "allow");
  assert.equal(agyControls[0].decision, "allow");

  // Parent agent delegated approval via MCP `subagent_approve`:
  // - `subagent_wait` returns structured `waitingPermissions` details
  // - Owning parent approves via `subagent_approve`
  // - Unrelated parent session is rejected (403)
  const ownedChild = await service.spawn({
    host: "@local",
    provider: "antigravity",
    role: "AGY Owned Child",
    prompt: "Read docs",
    isolation: "readonly",
    cwd: "/home/dev/repo",
    parentProvider: "antigravity",
    parentSessionId: "agy-root-1",
  });
  service.cliConversations.sessions.set(ownedChild.childKey, {
    key: ownedChild.childKey,
    provider: "antigravity",
    host: "@local",
    status: "waiting_permission",
    permissions: [
      {
        id: "perm-9",
        kind: "acp-permission",
        tool: "File README.md",
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
    ],
    turns: [],
  });
  const waitPermRes = await mcp({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "subagent_wait", arguments: { subagentIds: [ownedChild.id], timeoutSec: 5 } },
  });
  const waitPermData = JSON.parse(waitPermRes.result.content[0].text);
  assert.equal(waitPermData.results[0].status, "waiting_permission");
  assert.equal(waitPermData.results[0].waitingPermissions[0].requestId, "perm-9");
  assert.equal(waitPermData.results[0].waitingPermissions[0].options[0].optionId, "allow");

  const strangerMcp = createMcpHandler({
    bridgeUrl,
    env: {
      SCOPE_PARENT_PROVIDER: "claude",
      SCOPE_PARENT_SESSION_ID: "other-parent-session",
      SCOPE_PARENT_CWD: "/home/dev/repo",
    },
    tokenLoader: () => service.authToken,
  });
  const strangerApprove = await strangerMcp({
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: {
      name: "subagent_approve",
      arguments: { subagentId: ownedChild.id, requestId: "perm-9", decision: "allow" },
    },
  });
  assert.equal(strangerApprove.result.isError, true);

  const ownerApprove = await mcp({
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: {
      name: "subagent_approve",
      arguments: { subagentId: ownedChild.id, requestId: "perm-9", decision: "allow" },
    },
  });
  assert.equal(Boolean(ownerApprove.result.isError), false);
  assert.equal(agyControls.length, 2);
  assert.equal(agyControls[1].requestId, "perm-9");
  assert.equal(agyControls[1].optionId, "allow");
});

test("probe.py stamps subagentOf from host markers and worktree paths, and mergeCatalogEntries preserves it", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "scope-probe-sub-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const claudeDir = path.join(home, ".claude", "projects", "demo");
  const subDir = path.join(home, ".local", "state", "scope", "subagents");
  await Promise.all([mkdir(claudeDir, { recursive: true }), mkdir(subDir, { recursive: true })]);

  await writeFile(
    path.join(claudeDir, "child-claude.jsonl"),
    JSON.stringify({
      type: "user",
      sessionId: "child-claude",
      cwd: "/home/dev/repo",
      message: { role: "user", content: "audit" },
    }) + "\n",
  );
  await writeFile(
    path.join(claudeDir, "wt-claude.jsonl"),
    JSON.stringify({
      type: "user",
      sessionId: "wt-claude",
      cwd: "/home/dev/.local/state/scope/subagent-worktrees/repo-123/xsub-1",
      message: { role: "user", content: "edit in wt" },
    }) + "\n",
  );
  await writeFile(
    path.join(subDir, "claude-child-claude.json"),
    JSON.stringify({
      subagentId: "xsub-abc",
      parentProvider: "antigravity",
      parentSessionId: "agy-parent",
      childProvider: "claude",
      childSessionId: "child-claude",
      role: "Reviewer",
      isolation: "readonly",
      depth: 1,
    }),
  );

  const script = await readFile(new URL("../bridge/session-catalog/probe.py", import.meta.url), "utf8");
  const res = spawnSync(
    pythonExecutable(),
    ["-", Buffer.from(JSON.stringify({ operation: "scan" })).toString("base64url")],
    {
      input: script,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: path.join(home, ".codex"),
        CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
        PYTHONIOENCODING: "utf-8",
      },
      encoding: "utf8",
    },
  );
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  const marked = parsed.entries.find((e) => e.sessionId === "child-claude");
  assert.equal(marked.subagentOf?.parentSessionId, "agy-parent");
  assert.equal(marked.subagentOf?.role, "Reviewer");
  const wtMarked = parsed.entries.find((e) => e.sessionId === "wt-claude");
  assert.equal(wtMarked.subagentOf?.isolation, "worktree");

  const merged = mergeCatalogEntries(
    [{ ...marked, key: JSON.stringify(["gpu-box", "claude", "child-claude"]), host: "gpu-box" }],
    [
      {
        key: "cli:child-1",
        host: "gpu-box",
        provider: "claude",
        sessionId: "child-claude",
        cwd: "/home/dev/repo",
        title: "audit",
        status: "running",
        updatedAt: Date.now(),
        managed: true,
      },
    ],
  );
  assert.equal(merged[0].subagentOf?.parentSessionId, "agy-parent");
});

test("Codex subagent detects live appServerManager pendingRequests, approves inline, and extracts final dialogue summary", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "scope-xsub-codex-"));
  const hostStateRoot = path.join(dir, "host-state");
  t.after(() => rm(dir, { recursive: true, force: true }));

  const codexSid = "codex-thread-live-1";
  let managedStatus = "working";
  let pendingRequests = [
    {
      key: "req-codex-1",
      kind: "command-approval",
      host: "@local",
      threadId: codexSid,
      status: "pending",
      title: "命令执行审批",
      reason: "允许查看测试文件",
      command: "cat verified.txt",
      decisionOptions: [
        { id: "opt-accept", value: "accept", tone: "accept" },
        { id: "opt-cancel", value: "cancel", tone: "danger" },
      ],
    },
  ];
  const answered = [];

  const appServerManager = {
    sessionRecords: () => [{ host: "@local", sessionId: codexSid, status: managedStatus }],
    snapshot: () => ({ pendingRequests }),
    async answerHumanRequest(key, payload) {
      answered.push({ key, payload });
      pendingRequests = [];
      managedStatus = "idle";
      return { key, answeredAt: new Date().toISOString() };
    },
  };

  const svc = await new CrossModelSubagentService({
    stateDirectory: dir,
    hostStateRoot,
    getSnapshot: () => ({ hosts: [{ alias: "@local", agents: [] }] }), // intentionally lacks snap.appServer
    appServerManager,
    async spawnSession({ provider, cwd }) {
      return {
        key: JSON.stringify(["@local", provider, codexSid]),
        sessionId: codexSid,
        host: "@local",
        provider,
        cwd,
        status: "working",
      };
    },
    async loadCodexDialogue() {
      return {
        events: [
          { kind: "user", text: "Read verified.txt" },
          { kind: "assistant", text: "SCOPE_CROSS_MODEL_OK" },
        ],
      };
    },
  }).load();

  const spawned = await svc.spawn({
    host: "@local",
    provider: "codex",
    role: "GPT Auditor",
    prompt: "Read verified.txt",
    isolation: "readonly",
    cwd: dir,
    parentProvider: "antigravity",
    parentSessionId: "agy-parent-1",
  });

  // wait() should wake immediately on waiting_permission rather than timing out
  const waitedPending = await svc.wait({ subagentIds: [spawned.id], timeoutSec: 5 });
  assert.equal(waitedPending.completed, true);
  assert.equal(waitedPending.timedOut, false);
  assert.equal(waitedPending.results[0].status, "waiting_permission");
  assert.equal(waitedPending.results[0].waitingPermissionsCount, 1);
  assert.equal(waitedPending.results[0].childSessionId, codexSid);

  // Inline approval via drawer endpoint resolves Codex pending request
  const approved = await svc.approvePermission(spawned.id, {
    requestId: "req-codex-1",
    decision: "allow",
  });
  assert.equal(approved.ok, true);
  assert.equal(answered.length, 1);
  assert.deepEqual(answered[0], { key: "req-codex-1", payload: { decision: "accept" } });

  // After turn completes, wait() extracts final assistant reply via loadCodexDialogue
  const waitedDone = await svc.wait({ subagentIds: [spawned.id], timeoutSec: 5 });
  assert.equal(waitedDone.completed, true);
  assert.equal(waitedDone.results[0].status, "completed");
  assert.equal(waitedDone.results[0].summary, "SCOPE_CROSS_MODEL_OK");
});

test("syncSubagentInstructions idempotently writes and removes provider-specific instructions across CLAUDE.md, AGENTS.md, and GEMINI.md profiles", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "scope-xsub-md-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const claudeMd = path.join(home, ".claude", "CLAUDE.md");
  const codexMd = path.join(home, ".codex", "AGENTS.md");
  const geminiMd = path.join(home, ".gemini", "config", "GEMINI.md");
  const acc2GeminiMd = path.join(home, ".agy-profiles", "acc2", ".gemini", "config", "GEMINI.md");

  await mkdir(path.dirname(claudeMd), { recursive: true });
  await mkdir(path.dirname(codexMd), { recursive: true });
  await mkdir(path.dirname(geminiMd), { recursive: true });
  await mkdir(path.dirname(acc2GeminiMd), { recursive: true });
  await writeFile(claudeMd, "# Existing Claude Rules\nKeep me.\n", "utf8");
  await writeFile(codexMd, "# Existing Codex Rules\nKeep me.\n", "utf8");
  await writeFile(geminiMd, "# Existing Gemini Rules\nKeep me.\n", "utf8");

  const first = syncSubagentInstructions({ homeDir: home, mode: "install" });
  assert.equal(first.length, 4);
  assert.ok(first.every((r) => r.ok && r.configured && r.action === "added"));

  const claudeText = await readFile(claudeMd, "utf8");
  const codexText = await readFile(codexMd, "utf8");
  const geminiText = await readFile(geminiMd, "utf8");
  const acc2Text = await readFile(acc2GeminiMd, "utf8");

  assert.ok(claudeText.includes("# Existing Claude Rules"));
  assert.ok(claudeText.includes("As **Claude Code**"));
  assert.ok(codexText.includes("As **Codex / GPT**"));
  assert.ok(geminiText.includes("As **Antigravity / Gemini**"));
  assert.ok(acc2Text.includes("As **Antigravity / Gemini**"));

  // Idempotent re-install must not duplicate markers
  const second = syncSubagentInstructions({ homeDir: home, mode: "install" });
  assert.ok(second.every((r) => r.action === "updated"));
  const claudeAfterSecond = await readFile(claudeMd, "utf8");
  assert.equal(claudeAfterSecond.split(SCOPE_SUBAGENT_PROMPT_BEGIN).length - 1, 1);

  const status = syncSubagentInstructions({ homeDir: home, mode: "status" });
  assert.ok(status.every((r) => r.configured === true));

  // Uninstall cleanly removes only the marked block while preserving user text
  const removed = syncSubagentInstructions({ homeDir: home, mode: "uninstall" });
  assert.ok(removed.every((r) => r.removed === true));
  const claudeCleaned = await readFile(claudeMd, "utf8");
  assert.ok(claudeCleaned.includes("# Existing Claude Rules"));
  assert.ok(!claudeCleaned.includes(SCOPE_SUBAGENT_PROMPT_BEGIN));
  assert.ok(!claudeCleaned.includes(SCOPE_SUBAGENT_PROMPT_END));
});

test("Claude subagent startup verification catches immediate safety blocks, wait() auto-cancels silent stalls without killing active tools/thinking, and MCP wait caps timeout <= 120s", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "scope-xsub-claude-guard-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const cliSessions = new Map();
  const controls = [];
  let seq = 0;

  const service = await new CrossModelSubagentService({
    stateDirectory: stateDir,
    hostStateRoot: path.join(stateDir, "host-state"),
    claudeVerifyStartupSec: 2,
    startupVerifyPollMs: 25,
    initTimeoutMs: 200,
    firstFrameTimeoutMs: 250,
    apiStallTimeoutMs: 300,
    waitPollMs: 30,
    runHostCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    runSshCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    getSnapshot: () => ({ hosts: [{ alias: "@local", reachable: true, agents: [] }] }),
    cliConversations: {
      sessions: cliSessions,
      read: async (key) => {
        const s = cliSessions.get(key);
        if (s?.onRead) s.onRead(s);
      },
      control: async (body) => {
        controls.push(body);
        const s = cliSessions.get(body.key);
        if (s && body.action === "stop") s.status = "stopping";
      },
    },
    sessionCatalog: { dialogue: async () => ({ messages: [] }) },
    appServerManager: { sessionRecords: () => [] },
    spawnSession: async (opts) => {
      seq += 1;
      const key = `cli:guard-${seq}`;
      const sid = `sid-guard-${seq}`;
      const scenario = opts.prompt.includes("SCENARIO_SAFETY_403")
        ? "safety403"
        : opts.prompt.includes("SCENARIO_SILENT_STALL")
          ? "silent_stall"
          : opts.prompt.includes("SCENARIO_ACTIVE_BASH")
            ? "active_bash"
            : "healthy_thinking";
      const now = Date.now();
      let polls = 0;
      const sess = {
        key,
        host: opts.host,
        provider: opts.provider,
        sessionId: sid,
        status: "running",
        permissions: [],
        activity: {
          startedAt: now,
          initializedAt: now,
          firstApiEventAt: null,
          lastEventAt: now,
          lastProgressAt: null,
          phase: "waiting_api",
          frameCount: 1,
          thinkingTokens: 0,
          thinkingChars: 0,
          textChars: 0,
          toolCalls: 0,
          activeToolCount: 0,
          apiRetryCount: 0,
          lastApiRetryError: "",
          fatalApiError: null,
          safetyBlocks: [],
        },
        turns: [{ id: `t-${seq}`, prompt: opts.prompt, status: "running", events: [], partial: "", text: "", createdAt: now }],
        updatedAt: now,
        onRead(self) {
          polls += 1;
          const t = Date.now();
          if (scenario === "safety403" && polls >= 2) {
            self.activity.phase = "safety_blocked";
            self.activity.fatalApiError = {
              code: "claude_risk_control",
              summary: "触发 Claude 风控或访问拦截 (HTTP 403)",
              detail: "API Error: 403 Request not allowed",
              at: t,
            };
            self.activity.safetyBlocks = [{ at: t, code: "claude_risk_control", tool: "", message: "HTTP 403 Request not allowed" }];
          } else if (scenario === "healthy_thinking" && polls >= 2) {
            self.activity.phase = "thinking";
            self.activity.firstApiEventAt = self.activity.firstApiEventAt || t;
            self.activity.lastEventAt = t;
            self.activity.lastProgressAt = t;
            self.activity.thinkingTokens += 150;
          } else if (scenario === "active_bash") {
            self.activity.phase = "tool_use";
            self.activity.firstApiEventAt = self.activity.firstApiEventAt || now - 5000;
            self.activity.lastEventAt = now - 5000;
            self.activity.lastProgressAt = now - 5000;
            self.activity.toolCalls = 1;
            self.activity.activeToolCount = 1;
            self.turns[0].events = [{ kind: "tool", name: "Bash", input: { command: "pytest -q" }, at: now - 5000 }];
          }
        },
      };
      cliSessions.set(key, sess);
      return { key, sessionId: sid, host: opts.host, provider: opts.provider, cwd: opts.cwd, status: "running" };
    },
    sendSession: async () => ({ ok: true, deliveryMode: "queue" }),
    readSession: async () => null,
  }).load();

  // 1. Immediate Claude safety/403 block is caught during spawn() startup verification and auto-stopped
  const blocked = await service.spawn({
    host: "@local",
    parentProvider: "antigravity",
    parentSessionId: "agy-guard-parent",
    parentCwd: "/home/dev/repo",
    provider: "claude",
    role: "Blocked Auditor",
    prompt: "SCENARIO_SAFETY_403 audit",
    isolation: "readonly",
  });
  assert.equal(blocked.status, "failed");
  assert.equal(blocked.health, "safety_blocked");
  assert.equal(blocked.safetyBlocked, true);
  assert.equal(blocked.errorCode, "claude_risk_control");
  assert.equal(blocked.recommendedAction, "do_not_retry_claude_switch_provider");
  assert.ok(controls.some((c) => c.key === blocked.childKey && c.action === "stop"));

  // Even if reconciled again while CLI is still draining "stopping", cancelled/failed status never regresses to "working"
  const afterDrain = await service.get(blocked.id);
  assert.equal(afterDrain.status, "failed");
  assert.equal(afterDrain.health, "safety_blocked");

  // 2. Healthy Claude thinking verifies startup rapidly with thinkingTokens telemetry
  const thinking = await service.spawn({
    host: "@local",
    parentProvider: "antigravity",
    parentSessionId: "agy-guard-parent",
    parentCwd: "/home/dev/repo",
    provider: "claude",
    role: "Deep Thinker",
    prompt: "SCENARIO_HEALTHY thinking",
    isolation: "readonly",
  });
  assert.equal(thinking.status, "working");
  assert.equal(thinking.startupVerified, true);
  assert.equal(thinking.health, "thinking");
  assert.match(thinking.lastAction, /深度思考中/);
  await service.cancel(thinking.id);
  // Cancel race regression check: trailing "stopping" state never flips cancelled record back to "working"
  const afterCancel = await service.get(thinking.id);
  assert.equal(afterCancel.status, "stopped");
  assert.equal(afterCancel.health, "stopped");

  // 3. Silent API stall (0 progress frames beyond firstFrameTimeoutMs) wakes wait() early and auto-cancels
  const stalled = await service.spawn({
    host: "@local",
    parentProvider: "antigravity",
    parentSessionId: "agy-guard-parent",
    parentCwd: "/home/dev/repo",
    provider: "claude",
    role: "Silent Stall",
    prompt: "SCENARIO_SILENT_STALL audit",
    isolation: "readonly",
    verifyStartupSec: 0,
  });
  // Backdate creation/lastEvent to simulate silent stall
  const stalledRec = service.records.get(stalled.id);
  stalledRec.createdAt = Date.now() - 1000;
  cliSessions.get(stalled.childKey).activity.lastEventAt = Date.now() - 1000;

  const waitStalled = await service.wait({ subagentIds: [stalled.id], timeoutSec: 5 });
  assert.equal(waitStalled.completed, true);
  assert.equal(waitStalled.timedOut, false);
  assert.equal(waitStalled.results[0].status, "failed");
  assert.equal(waitStalled.results[0].health, "stalled");
  assert.equal(waitStalled.results[0].errorCode, "subagent_silent_stall");
  assert.equal(waitStalled.results[0].recommendedAction, "retry_narrower_or_switch_provider");
  assert.ok(controls.some((c) => c.key === stalled.childKey && c.action === "stop"));

  // 4. Long-running active Bash tool (activeToolCount > 0) MUST NOT be falsely aborted as stalled
  const bashSub = await service.spawn({
    host: "@local",
    parentProvider: "antigravity",
    parentSessionId: "agy-guard-parent",
    parentCwd: "/home/dev/repo",
    provider: "claude",
    role: "Pytest Runner",
    prompt: "SCENARIO_ACTIVE_BASH run tests",
    isolation: "readonly",
    verifyStartupSec: 0,
  });
  service.records.get(bashSub.id).createdAt = Date.now() - 10_000;
  const waitBash = await service.wait({ subagentIds: [bashSub.id], timeoutSec: 0.5 });
  assert.equal(waitBash.timedOut, true);
  assert.equal(waitBash.results[0].status, "working");
  assert.equal(waitBash.results[0].health, "running_tool");
  assert.equal(controls.some((c) => c.key === bashSub.childKey && c.action === "stop"), false);
  await service.cancel(bashSub.id);

  // 5. MCP subagent_wait clamps timeoutSec <= 120 so MCP clients never hit 3m deadline
  const seenPayloads = [];
  const mcp = createMcpHandler({
    bridgeUrl: "http://127.0.0.1:4815",
    tokenLoader: () => "test-token",
    fetchImpl: async (_url, init) => {
      seenPayloads.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ completed: false, timedOut: true, results: [] }), { status: 200 });
    },
  });
  await mcp({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: { name: "subagent_wait", arguments: { subagentIds: ["xsub-1"], timeoutSec: 300 } },
  });
  assert.equal(seenPayloads[0].timeoutSec, 120);
});

test("CrossModelSubagentService summary & cleanup protect active/dirty/in-use worktrees, prune CLI cache, and preserve sidebar markers", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "scope-xsub-cleanup-"));
  const repoDir = path.join(workspace, "demo-repo");
  const stateDir = path.join(workspace, "state");
  const hostStateDir = path.join(workspace, "host-state", ".local", "state", "scope");
  await mkdir(repoDir, { recursive: true });
  t.after(() => rm(workspace, { recursive: true, force: true }));

  runGit(repoDir, ["init"]);
  runGit(repoDir, ["config", "user.name", "Test User"]);
  runGit(repoDir, ["config", "user.email", "test@example.com"]);
  await writeFile(path.join(repoDir, "README.md"), "base\n", "utf8");
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "initial"]);

  const cliSessions = new Map();
  let cliSaveCalls = 0;
  const cliConversations = {
    sessions: cliSessions,
    launchingKeys: new Set(),
    save: async () => {
      cliSaveCalls += 1;
    },
    read: async () => {},
    control: async () => {},
    async pruneFinished({ keys = [], sessions = [], markerSessionSet = null } = {}) {
      const keySet = new Set([...keys].filter(Boolean));
      const sidSet = new Set(
        [...sessions]
          .filter((item) => item?.provider && item?.sessionId)
          .map((item) => `${item.host || "@local"}|${item.provider}|${item.sessionId}`),
      );
      const removedKeys = [];
      for (const [k, s] of cliSessions.entries()) {
        if (["launching", "running", "waiting_permission", "stopping", "finishing"].includes(s.status)) {
          continue;
        }
        const sidKey = `${s.host || "@local"}|${s.provider}|${s.sessionId}`;
        if (keySet.has(k) || sidSet.has(sidKey) || markerSessionSet?.has(sidKey)) {
          cliSessions.delete(k);
          removedKeys.push(k);
        }
      }
      if (removedKeys.length > 0) await this.save();
      return { removed: removedKeys.length, removedKeys };
    },
  };

  let spawnIdx = 0;
  const service = await new CrossModelSubagentService({
    stateDirectory: stateDir,
    hostStateRoot: hostStateDir,
    maxConcurrentPerParent: 10,
    runHostCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    runSshCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    getSnapshot: () => ({ hosts: [{ alias: "@local", reachable: true, agents: [] }], appServer: { pendingRequests: [] } }),
    cliConversations,
    sessionCatalog: { dialogue: async () => ({ messages: [] }) },
    appServerManager: { sessionRecords: () => [], interruptTurn: async () => {} },
    spawnSession: async (opts) => {
      spawnIdx += 1;
      const key = `cli:cleanup-${spawnIdx}`;
      const sid = `sid-clean-${spawnIdx}`;
      const isRunning = opts.prompt.includes("KEEP_RUNNING");
      cliSessions.set(key, {
        key,
        host: opts.host,
        provider: opts.provider,
        sessionId: sid,
        cwd: opts.cwd,
        status: isRunning ? "running" : "completed",
        permissions: [],
        turns: [
          {
            id: `t-${spawnIdx}`,
            prompt: opts.prompt,
            status: isRunning ? "running" : "completed",
            events: [],
            text: isRunning ? "" : "done",
            createdAt: Date.now(),
          },
        ],
        updatedAt: Date.now(),
      });
      return {
        key,
        sessionId: sid,
        host: opts.host,
        provider: opts.provider,
        cwd: opts.cwd,
        status: isRunning ? "running" : "completed",
      };
    },
    sendSession: async () => ({ ok: true }),
    readSession: async () => null,
  }).load();

  // 1. Old completed readonly subagent (48h old)
  const roOld = await service.spawn({
    host: "@local",
    parentProvider: "antigravity",
    parentSessionId: "parent-cleanup-1",
    parentCwd: repoDir,
    provider: "claude",
    role: "Old Readonly Reviewer",
    prompt: "Review docs",
    isolation: "readonly",
    verifyStartupSec: 0,
  });
  service.records.get(roOld.id).completedAt = Date.now() - 48 * 3600_000;
  service.records.get(roOld.id).updatedAt = Date.now() - 48 * 3600_000;

  // 2. Completed clean worktree subagent
  const wtClean = await service.spawn({
    host: "@local",
    parentProvider: "antigravity",
    parentSessionId: "parent-cleanup-1",
    parentCwd: repoDir,
    provider: "claude",
    role: "Clean Worktree Worker",
    prompt: "No edits",
    isolation: "worktree",
    verifyStartupSec: 0,
  });

  // 3. Completed dirty worktree subagent (tracked edit + untracked file)
  const wtDirty = await service.spawn({
    host: "@local",
    parentProvider: "antigravity",
    parentSessionId: "parent-cleanup-1",
    parentCwd: repoDir,
    provider: "claude",
    role: "Dirty Worktree Worker",
    prompt: "Edit files",
    isolation: "worktree",
    verifyStartupSec: 0,
  });
  await writeFile(path.join(wtDirty.worktreePath, "README.md"), "unmerged edit\n", "utf8");
  await writeFile(path.join(wtDirty.worktreePath, "notes.tmp"), "temp\n", "utf8");

  // 4. Completed worktree whose directory is actively used as cwd by ANOTHER running subagent!
  const wtInUse = await service.spawn({
    host: "@local",
    parentProvider: "antigravity",
    parentSessionId: "parent-cleanup-1",
    parentCwd: repoDir,
    provider: "claude",
    role: "Shared Base Worktree",
    prompt: "Prepare env",
    isolation: "worktree",
    verifyStartupSec: 0,
  });
  const activeBorrower = await service.spawn({
    host: "@local",
    parentProvider: "antigravity",
    parentSessionId: "parent-cleanup-1",
    parentCwd: wtInUse.worktreePath,
    provider: "claude",
    role: "Active Borrower",
    prompt: "KEEP_RUNNING long experiment",
    isolation: "shared",
    verifyStartupSec: 0,
  });

  // Also add an already-evicted subagent marker & stale cli conversation to verify global orphan CLI pruning
  const evictedMarkerPath = path.join(hostStateDir, "subagents", "claude-sid-evicted-99.json");
  await mkdir(path.dirname(evictedMarkerPath), { recursive: true });
  await writeFile(
    evictedMarkerPath,
    JSON.stringify({ childProvider: "claude", childSessionId: "sid-evicted-99", subagentId: "xsub-evicted" }),
    "utf8",
  );
  cliSessions.set("cli:evicted-99", {
    key: "cli:evicted-99",
    host: "@local",
    provider: "claude",
    sessionId: "sid-evicted-99",
    cwd: repoDir,
    status: "completed",
  });
  // Plus a normal user conversation that must NEVER be touched
  cliSessions.set("cli:normal-user", {
    key: "cli:normal-user",
    host: "@local",
    provider: "claude",
    sessionId: "sid-normal-user",
    cwd: repoDir,
    status: "completed",
  });

  // Check summary()
  const sum = await service.summary();
  assert.equal(sum.total, 5);
  assert.equal(sum.active, 1);
  assert.equal(sum.finished, 4);
  assert.equal(sum.uncleanedWorktrees, 3);
  assert.equal(sum.olderThan24h, 1);

  // Dry run inspects everything without deleting anything
  const preview = await service.cleanup({ dryRun: true, cleanupWorktrees: true, forceDirtyWorktrees: false });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.removedCount, 2); // roOld + wtClean
  assert.equal(preview.cleanedWorktrees.length, 1); // wtClean
  assert.equal(preview.skippedActive, 1); // activeBorrower
  assert.equal(preview.skippedDirtyWorktrees.length, 1); // wtDirty
  assert.equal(preview.skippedDirtyWorktrees[0].trackedModified, 1);
  assert.equal(preview.skippedDirtyWorktrees[0].untracked, 1);
  assert.equal(preview.skippedInUseWorktrees.length, 1); // wtInUse
  assert.deepEqual(preview.skippedInUseWorktrees[0].usedByIds, [activeBorrower.id]);
  assert.equal(service.records.size, 5);
  assert.equal(existsSync(wtClean.worktreePath), true);

  // Real safe cleanup removes roOld + wtClean + cleans wtClean worktree + prunes CLI cache, protects dirty & in-use & active
  const cleaned = await service.cleanup({ cleanupWorktrees: true, forceDirtyWorktrees: false });
  assert.equal(cleaned.dryRun, false);
  assert.equal(cleaned.removedCount, 2);
  assert.equal(cleaned.cleanedWorktrees.length, 1);
  assert.equal(cleaned.cleanedWorktrees[0].id, wtClean.id);
  assert.equal(existsSync(wtClean.worktreePath), false);
  assert.equal(existsSync(wtDirty.worktreePath), true);
  assert.equal(existsSync(wtInUse.worktreePath), true);
  assert.equal(service.records.has(roOld.id), false);
  assert.equal(service.records.has(wtClean.id), false);
  assert.equal(service.records.has(wtDirty.id), true);
  assert.equal(service.records.has(wtInUse.id), true);
  assert.equal(service.records.has(activeBorrower.id), true);
  // Host marker for roOld MUST still exist so native transcript stays hidden from main sidebar!
  assert.equal(
    existsSync(path.join(hostStateDir, "subagents", `claude-${roOld.childSessionId}.json`)),
    true,
  );
  // Finished subagent CLI sessions (roOld, wtClean, evicted-99) pruned; normal user & active preserved!
  assert.equal(cliSessions.has(roOld.childKey), false);
  assert.equal(cliSessions.has(wtClean.childKey), false);
  assert.equal(cliSessions.has("cli:evicted-99"), false);
  assert.equal(cliSessions.has("cli:normal-user"), true);
  assert.equal(cliSessions.has(activeBorrower.childKey), true);
  assert.ok(cliSaveCalls >= 1);

  // Force cleanup removes wtDirty worktree + record, but STILL protects wtInUse because activeBorrower uses its cwd!
  const forced = await service.cleanup({ cleanupWorktrees: true, forceDirtyWorktrees: true });
  assert.equal(forced.removedCount, 1);
  assert.deepEqual(forced.removedIds, [wtDirty.id]);
  assert.equal(existsSync(wtDirty.worktreePath), false);
  assert.equal(existsSync(wtInUse.worktreePath), true);
  assert.equal(forced.skippedInUseWorktrees.length, 1);
  assert.equal(service.records.has(wtInUse.id), true);

  // HTTP routes: GET /api/subagents/summary, POST /api/subagents/cleanup, DELETE /api/subagents/:id
  const routes = subagentRoutes(service, {
    readJsonBody,
    jsonResponse,
    trustedOrigins: new Set(["http://127.0.0.1:3000"]),
  });
  const server = http.createServer(
    requestHandler(
      async (req, res, url) => {
        if (!(await routes(req, res, url))) jsonResponse(res, 404, { error: "not found" });
      },
      { host: "127.0.0.1", trustedOrigins: new Set(["http://127.0.0.1:3000"]) },
    ),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const sumRes = await fetch(`${baseUrl}/api/subagents/summary`);
  assert.equal(sumRes.status, 200);
  const sumJson = await sumRes.json();
  assert.equal(sumJson.total, 2);
  assert.equal(sumJson.active, 1);

  // Untrusted origin rejected on cleanup & delete
  const evilCleanup = await fetch(`${baseUrl}/api/subagents/cleanup`, {
    method: "POST",
    headers: { origin: "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({ dryRun: true }),
  });
  assert.equal(evilCleanup.status, 403);

  // DELETE active subagent returns 409 Conflict
  const delActive = await fetch(`${baseUrl}/api/subagents/${encodeURIComponent(activeBorrower.id)}`, {
    method: "DELETE",
    headers: { origin: "http://127.0.0.1:3000" },
  });
  assert.equal(delActive.status, 409);

  // Stop activeBorrower, then DELETE wtInUse cleanly removes worktree + record
  await service.cancel(activeBorrower.id);
  const delWt = await fetch(`${baseUrl}/api/subagents/${encodeURIComponent(wtInUse.id)}`, {
    method: "DELETE",
    headers: { origin: "http://127.0.0.1:3000" },
  });
  assert.equal(delWt.status, 200);
  const delWtJson = await delWt.json();
  assert.equal(delWtJson.removedCount, 1);
  assert.equal(existsSync(wtInUse.worktreePath), false);
});

test("cross-model subagents never leak into normal sidebar during launch race, after eviction, or without markers", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "scope-xsub-noleak-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  // 1. Subagent header & metadata inference works even without registry/markers
  const headerPrompt =
    "[SCOPE 跨模型 Subagent 委派]\n角色：RSS Paper Strategist\n父会话来源：antigravity\n隔离模式：只读（readonly）— 严禁修改";
  assert.equal(isCrossModelSubagentText(headerPrompt), true);
  const inferred = inferCrossModelSubagentOf({ cwd: "/home/dev/ARIEL-RSS", title: headerPrompt });
  assert.equal(inferred?.role, "RSS Paper Strategist");
  assert.equal(inferred?.parentProvider, "antigravity");
  assert.equal(inferred?.isolation, "readonly");
  assert.equal(isCrossModelSubagentEntry({ cwd: "/home/dev/ARIEL-RSS", title: headerPrompt }), true);
  assert.equal(isCrossModelSubagentEntry({ cwd: "/home/dev/ARIEL-RSS", title: "Normal user task" }), false);

  // 2. CliConversations stamps subagentOf BEFORE adapter.launch completes (zero race window!)
  //    AND falls back to title/worktree inference for evicted historical subagents.
  let entriesDuringLaunch = [];
  const convs = new CliConversations({
    filename: path.join(tmp, "cli-conversations.json"),
    allowLocal: true,
    hosts: () => [{ alias: "@local", reachable: true }],
    settings: () => ({}),
    catalog: { get: () => null, refresh: () => {} },
    models: { list: async () => [] },
    commands: {},
    lifecycle: {},
    lookupSubagent: () => null, // Simulate subagentService.records not registered yet / evicted!
    adapter: {
      supportsControl: true,
      launch: async () => {
        entriesDuringLaunch = convs.entries();
        return { sessionId: "claude-rss-1", conversationId: "claude-rss-1", launchedAt: Date.now() };
      },
    },
  });

  // Pre-seed an evicted historical subagent without session.subagentOf and without lookupSubagent
  convs.sessions.set("cli:evicted-sub", {
    key: "cli:evicted-sub",
    host: "@local",
    provider: "claude",
    sessionId: "evicted-sid-1",
    cwd: "/home/dev/ARIEL-RSS",
    title: headerPrompt.slice(0, 120),
    status: "completed",
    updatedAt: Date.now(),
    turns: [],
  });

  await convs.send({
    host: "@local",
    provider: "claude",
    cwd: "/home/dev/ARIEL-RSS",
    prompt: headerPrompt,
    subagentDepth: 1,
    subagentOf: {
      subagentId: "xsub-rss-001",
      parentKey: '["@local","antigravity","parent-rss-1"]',
      parentProvider: "antigravity",
      parentSessionId: "parent-rss-1",
      role: "RSS Paper Strategist",
      isolation: "readonly",
      depth: 1,
    },
  });

  // During launch (before spawnSession returns!), subagentOf is ALREADY present on entries()!
  const launchedEntry = entriesDuringLaunch.find((e) => e.key !== "cli:evicted-sub");
  assert.equal(launchedEntry?.subagentOf?.subagentId, "xsub-rss-001");
  assert.equal(launchedEntry?.subagentOf?.parentSessionId, "parent-rss-1");

  // Evicted historical subagent ALSO gets subagentOf inferred from its title!
  const evictedEntry = entriesDuringLaunch.find((e) => e.key === "cli:evicted-sub");
  assert.equal(evictedEntry?.subagentOf?.role, "RSS Paper Strategist");
  assert.equal(evictedEntry?.subagentOf?.isolation, "readonly");

  // 3. probe.py stamps subagentOf from title even when host marker is missing and cwd is normal repo
  const fakeHome = path.join(tmp, "home");
  const claudeProj = path.join(fakeHome, ".claude", "projects", "-home-dev-ariel");
  await mkdir(claudeProj, { recursive: true });
  await writeFile(
    path.join(claudeProj, "unmarked-sub-1.jsonl"),
    `${JSON.stringify({
      type: "user",
      sessionId: "unmarked-sub-1",
      cwd: "/home/dev/ARIEL-RSS",
      timestamp: new Date().toISOString(),
      message: { role: "user", content: headerPrompt },
    })}\n`,
    "utf8",
  );
  const probePath = path.resolve("bridge", "session-catalog", "probe.py");
  const payloadB64 = Buffer.from(JSON.stringify({ operation: "scan" })).toString("base64url");
  const py = spawnSync(pythonExecutable(), [probePath, payloadB64], {
    encoding: "utf8",
    env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
  });
  assert.equal(py.status, 0, py.stderr);
  const scanned = JSON.parse(py.stdout);
  const unmarked = scanned.entries.find((e) => e.sessionId === "unmarked-sub-1");
  assert.ok(unmarked, "unmarked Claude subagent should be scanned");
  assert.equal(unmarked.subagentOf?.role, "RSS Paper Strategist");
  assert.equal(unmarked.subagentOf?.isolation, "readonly");
});
