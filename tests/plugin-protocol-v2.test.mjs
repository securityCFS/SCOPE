import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const execFileAsync = promisify(execFile);
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LOCAL_HOST } from "../lib/execution-host.js";
import { createAgentCollabPlugin } from "../bridge/plugins/agent-collab/index.mjs";
import { loadExternalPlugins } from "../bridge/plugins/external.mjs";
import { createGitRunner } from "../bridge/plugins/git-runner.mjs";
import {
  createGitWorktreePlugin,
  parsePorcelainWorktrees,
} from "../bridge/plugins/git-worktree/index.mjs";
import { installPackage } from "../bridge/plugins/package.mjs";
import { PluginRegistry } from "../bridge/plugins/registry.mjs";
import { pluginRoutes } from "../bridge/plugins/routes.mjs";

function initTempGitRepo(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "scope-wt-repo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "demo-repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "scope-test@example.com"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "SCOPE Test"], { cwd: repo, stdio: "pipe" });
  writeFileSync(path.join(repo, "README.md"), "# Demo\nhello\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "pipe" });
  return { root, repo };
}

test("Protocol v2 external plugin gets capability-gated host context, parallel reads, and declarative slots", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "scope-v2-ext-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, "src");
  const state = path.join(root, "state");
  mkdirSync(src, { recursive: true });

  const manifest = {
    protocolVersion: 2,
    id: "v2-inspector",
    name: "V2 Inspector",
    version: "1.0.0",
    description: "Tests Protocol v2 capability gating and declarative slots.",
    entry: "index.mjs",
    files: ["index.mjs"],
    capabilities: ["hosts:read", "ui:conversation-drawer"],
    permissions: ["读取主机列表"],
    settings: [
      { key: "verbose", type: "boolean", label: "详细输出", default: "false" },
      {
        key: "mode",
        type: "select",
        label: "模式",
        default: "fast",
        options: [
          { value: "fast", label: "快速" },
          { value: "full", label: "完整" },
        ],
      },
    ],
    actions: [
      { id: "inspect", label: "查看", result: "panel/v1", concurrency: "parallel" },
    ],
    slots: {
      conversationPanel: {
        id: "v2-panel",
        label: "巡检",
        action: "inspect",
      },
    },
  };
  writeFileSync(path.join(src, "scope-plugin.json"), JSON.stringify(manifest));
  writeFileSync(
    path.join(src, "index.mjs"),
    `export function apply(ctx) {
      ctx.action("inspect", async () => {
        await new Promise((r) => setTimeout(r, 25));
        return {
          resultType: "panel/v1",
          summary: "ok",
          hasHosts: Boolean(ctx.host?.hosts),
          hasSsh: Boolean(ctx.host?.ssh),
          hasSessions: Boolean(ctx.host?.sessions),
          hosts: ctx.host.hosts.list(),
          mode: ctx.config.mode,
          verbose: ctx.config.verbose,
        };
      });
    }`,
  );

  installPackage(src, state);
  const registry = new PluginRegistry();
  const hostServices = {
    registry,
    listHosts: () => [{ alias: "@local", reachable: true }],
    runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    listSessions: async () => [],
  };
  loadExternalPlugins(registry, state, hostServices);
  registry.start();
  t.after(() => registry.stop());

  // Disabled plugin contributes zero active slots
  assert.equal(registry.activeSlots().conversationPanels.length, 0);

  // Enable plugin
  registry.configure("v2-inspector", { enabled: true, config: { verbose: "true", mode: "full" } }, 0);
  for (let i = 0; i < 100 && registry.describe("v2-inspector").status.state === "loading"; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(registry.describe("v2-inspector").status.state, "idle");
  assert.equal(registry.activeSlots().conversationPanels.length, 1);

  // Parallel read calls succeed concurrently without 409 conflict
  const [a, b] = await Promise.all([
    registry.invoke("v2-inspector", "inspect", {}),
    registry.invoke("v2-inspector", "inspect", {}),
  ]);
  assert.equal(a.hasHosts, true);
  assert.equal(a.hasSsh, false, "undeclared ssh:exec capability must not be injected");
  assert.equal(a.hasSessions, false, "undeclared sessions:read capability must not be injected");
  assert.equal(b.mode, "full");
  assert.equal(b.verbose, "true");

  // GET /api/plugins/slots returns active slot metadata
  const route = pluginRoutes(registry);
  const req = Readable.from([]);
  req.method = "GET";
  let statusCode = 0;
  let body = null;
  await route(
    req,
    { writeHead: (s) => (statusCode = s), end: (v) => (body = JSON.parse(v)) },
    new URL("http://localhost/api/plugins/slots"),
  );
  assert.equal(statusCode, 200);
  assert.equal(body.protocolVersion, 2);
  assert.equal(body.conversationPanels[0].pluginId, "v2-inspector");
});

test("git-worktree plugin creates, inspects, diffs, validates safety, and removes real local worktrees", async (t) => {
  const { root, repo } = initTempGitRepo(t);
  const stateDir = path.join(root, ".scope");
  const registry = new PluginRegistry();
  const hostServices = {
    registry,
    listHosts: () => [{ alias: LOCAL_HOST, reachable: true }],
    runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    runGit: createGitRunner(),
  };
  const wtPlugin = createGitWorktreePlugin({ stateDirectory: stateDir, hostServices });
  registry.register(wtPlugin);
  registry.start();
  t.after(() => registry.stop());

  // Disabled by default: zero slots & 409 on invoke
  assert.equal(registry.activeSlots().newSession.length, 0);
  assert.throws(() => registry.invoke("git-worktree", "list", { host: LOCAL_HOST, cwd: repo }), {
    statusCode: 409,
  });

  // Enable plugin
  registry.configure("git-worktree", { enabled: true, config: { baseDir: "", branchPrefix: "scope/", autoPrune: "true" } }, 0);
  assert.equal(registry.activeSlots().newSession.length, 1);
  assert.equal(registry.activeSlots().conversationPanels.length, 1);

  // Reject unsafe branch names
  await assert.rejects(
    registry.invoke("git-worktree", "prepare-session", { host: LOCAL_HOST, cwd: repo, branch: "../evil" }),
    /分支名称格式无效/,
  );

  // Create isolated worktree for a new session
  const prepared = await registry.invoke("git-worktree", "prepare-session", {
    host: LOCAL_HOST,
    cwd: repo,
    branch: "scope/exp-1",
  });
  assert.equal(prepared.created, true);
  assert.equal(prepared.branch, "scope/exp-1");
  assert.equal(existsSync(prepared.worktreePath), true);

  // Modify a file inside the worktree and inspect diff
  writeFileSync(path.join(prepared.worktreePath, "README.md"), "# Demo\nhello\nworktree change\n", "utf8");
  const diffPanel = await registry.invoke("git-worktree", "diff", {
    host: LOCAL_HOST,
    cwd: repo,
    targetPath: prepared.worktreePath,
  });
  assert.equal(diffPanel.resultType, "panel/v1");
  assert.match(diffPanel.sections[0].items[0].code, /\+worktree change/);
  assert.equal(diffPanel.data.worktrees.length, 2);

  // Refuse removing main repository worktree
  await assert.rejects(
    registry.invoke("git-worktree", "remove", {
      host: LOCAL_HOST,
      cwd: prepared.worktreePath,
      targetPath: repo,
    }),
    /不能移除主仓库/,
  );

  // Refuse removing current active worktree
  await assert.rejects(
    registry.invoke("git-worktree", "remove", {
      host: LOCAL_HOST,
      cwd: prepared.worktreePath,
      targetPath: prepared.worktreePath,
    }),
    /当前会话正在使用/,
  );

  // Clean the dirty edit and safely remove sibling worktree
  execFileSync("git", ["checkout", "--", "README.md"], { cwd: prepared.worktreePath, stdio: "pipe" });
  const afterRemove = await registry.invoke("git-worktree", "remove", {
    host: LOCAL_HOST,
    cwd: repo,
    targetPath: prepared.worktreePath,
  });
  assert.equal(afterRemove.data.worktrees.length, 1);
  assert.equal(existsSync(prepared.worktreePath), false);

  // Porcelain parser sanity check
  const parsed = parsePorcelainWorktrees("worktree /a\nHEAD 1234567890abcdef\nbranch refs/heads/main\n\nworktree /b\nHEAD fedcba0987654321\ndetached\n");
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].isMain, true);
  assert.equal(parsed[0].branch, "main");
  assert.equal(parsed[1].detached, true);
});

test("agent-collab composes with git-worktree for spawn-peer, handoff, fanout, and read-peer", async (t) => {
  const { root, repo } = initTempGitRepo(t);
  const stateDir = path.join(root, ".scope");
  const registry = new PluginRegistry();
  const spawnedCalls = [];
  const hostServices = {
    registry,
    listHosts: () => [{ alias: LOCAL_HOST, reachable: true }],
    runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
    runGit: createGitRunner(),
    listSessions: async () => [
      {
        key: JSON.stringify([LOCAL_HOST, "claude", "parent-sid"]),
        host: LOCAL_HOST,
        provider: "claude",
        sessionId: "parent-sid",
        cwd: repo,
        title: "Parent task",
        status: "completed",
      },
    ],
    readSession: async ({ key }) => ({
      key,
      host: LOCAL_HOST,
      provider: "claude",
      sessionId: "parent-sid",
      cwd: repo,
      title: "Parent task",
      status: "completed",
      summary: "[Assistant]\nImplemented core parser; needs independent Codex review.",
    }),
    spawnSession: async (req) => {
      spawnedCalls.push(req);
      const id = `child-${spawnedCalls.length}`;
      return {
        key: JSON.stringify([req.host, req.provider, id]),
        sessionId: id,
        host: req.host,
        provider: req.provider,
        cwd: req.cwd,
        status: "running",
      };
    },
  };

  registry.register(createGitWorktreePlugin({ stateDirectory: stateDir, hostServices }));
  registry.register(createAgentCollabPlugin({ stateDirectory: stateDir, hostServices }));
  registry.start();
  t.after(() => registry.stop());

  registry.configure("git-worktree", { enabled: true, config: { baseDir: "", branchPrefix: "scope/", autoPrune: "true" } }, 0);
  registry.configure("agent-collab", { enabled: true, config: { defaultUseWorktree: "true", handoffMaxChars: "4000" } }, 0);

  const parentKey = JSON.stringify([LOCAL_HOST, "claude", "parent-sid"]);

  // 1. Handoff extracts summary and isolates into a new git worktree
  const handoffRes = await registry.invoke("agent-collab", "handoff", {
    host: LOCAL_HOST,
    cwd: repo,
    provider: "claude",
    key: parentKey,
    targetProvider: "codex",
    note: "Audit edge cases",
    useWorktree: true,
  });
  assert.equal(handoffRes.resultType, "panel/v1");
  assert.equal(spawnedCalls.length, 1);
  assert.equal(spawnedCalls[0].provider, "codex");
  assert.notEqual(spawnedCalls[0].cwd, repo, "handoff with useWorktree must isolate cwd");
  assert.match(spawnedCalls[0].prompt, /Implemented core parser/);
  assert.match(spawnedCalls[0].prompt, /Audit edge cases/);

  // 2. Fanout launches multiple providers in parallel isolated worktrees
  const fanoutRes = await registry.invoke("agent-collab", "fanout", {
    host: LOCAL_HOST,
    cwd: repo,
    provider: "claude",
    key: parentKey,
    targets: "claude,codex",
    prompt: "Compare two refactor approaches",
    useWorktree: true,
  });
  assert.equal(fanoutRes.data.fanout.length, 2);
  assert.equal(spawnedCalls.length, 3);
  assert.notEqual(spawnedCalls[1].cwd, spawnedCalls[2].cwd);

  // 3. Lineage persisted cleanly on disk & readable via list-peers / read-peer
  const peers = await registry.invoke("agent-collab", "list-peers", {
    host: LOCAL_HOST,
    cwd: repo,
    key: parentKey,
  });
  assert.equal(peers.relatedLinks.length, 3);
  assert.equal(peers.worktreePluginEnabled, true);

  const readRes = await registry.invoke("agent-collab", "read-peer", {
    host: LOCAL_HOST,
    cwd: repo,
    provider: "claude",
    key: parentKey,
    targetKey: parentKey,
  });
  assert.match(readRes.data.peer.summary, /Implemented core parser/);

  const lineageFile = path.join(stateDir, "plugin-data", "agent-collab", "lineage.json");
  assert.equal(JSON.parse(readFileSync(lineageFile, "utf8")).links.length, 3);
});

test("plugin-cli status and call invoke Bridge plugin HTTP endpoints cleanly", async (t) => {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
      received.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/api/plugins") {
        res.end(JSON.stringify({ protocolVersion: 2, plugins: [] }));
      } else {
        res.end(JSON.stringify({ ok: true, echoed: body }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const cliPath = fileURLToPath(new URL("../scripts/plugin-cli.mjs", import.meta.url));

  const statusRun = await execFileAsync(
    process.execPath,
    [cliPath, "status", "--bridge-port", String(port)],
    { encoding: "utf8", timeout: 10_000 },
  );
  assert.equal(JSON.parse(statusRun.stdout).protocolVersion, 2);

  const callRun = await execFileAsync(
    process.execPath,
    [
      cliPath,
      "call",
      "agent-collab",
      "spawn-peer",
      "--bridge-port",
      String(port),
      "--host=@local",
      "--provider=codex",
      "--useWorktree=true",
      "--prompt",
      "Check tests",
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  const parsed = JSON.parse(callRun.stdout);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.echoed, {
    host: "@local",
    provider: "codex",
    useWorktree: true,
    prompt: "Check tests",
  });
  assert.equal(received[1].url, "/api/plugins/agent-collab/actions/spawn-peer");
});
