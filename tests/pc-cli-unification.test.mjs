import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { jsonResponse, readJsonBody, requestHandler } from "../bridge/http.mjs";
import {
  readLocalAgentApiEnv,
  resolveClaudeRuntime,
  resolveCodexExecutable,
  resolveGeminiCliRuntime,
} from "../bridge/local/cli-discovery.mjs";
import {
  inspectLocalPcClis,
  localCliRoutes,
  unifyLocalPcClis,
} from "../bridge/local/cli-unification.mjs";
import { pythonExecutable } from "../bridge/local/python-probe.mjs";
import { prepareLocalProfileHome } from "../bridge/local/runtime.mjs";
import { syncLocalSubagentMcp } from "../bridge/mcp/install-subagent-mcp.mjs";
import { PROFILE_DELETE_PROBE } from "../bridge/probes/profile-delete-probe.mjs";
import { antigravityInteractiveCommand } from "../bridge/providers/antigravity-interactive.mjs";
import { claudeInteractiveCommand } from "../bridge/providers/claude-interactive.mjs";
import { parseGeminiCliModels } from "../bridge/providers/native-models.mjs";
import { nativeGuardCommand } from "../bridge/providers/native-session-state.mjs";
import { remoteCliAdapter } from "../bridge/providers/remote-cli.mjs";
import { SessionCatalog, catalogKey } from "../bridge/session-catalog/catalog.mjs";
import { createHostCommand } from "../bridge/transport/host-command.mjs";
import { LOCAL_HOST } from "../lib/execution-host.js";

test("deflated interactive command lengths remain safely below 30 KB guard budget", async () => {
  const cCmd = await claudeInteractiveCommand({
    id: "00000000-0000-4000-8000-000000000001",
  });
  const cGuarded = await nativeGuardCommand({
    action: "run",
    provider: "claude",
    sessionId: "00000000-0000-4000-8000-000000000002",
    command: cCmd,
  });
  const aCmd = await antigravityInteractiveCommand({
    id: "00000000-0000-4000-8000-000000000001",
  });
  assert.ok(cCmd.length < 27_000, `claudeInteractiveCommand too large: ${cCmd.length}`);
  assert.ok(cGuarded.length < 30_000, `nativeGuardCommand too large: ${cGuarded.length}`);
  assert.ok(aCmd.length < 25_000, `antigravityInteractiveCommand too large: ${aCmd.length}`);
});

test("cross-platform PC CLI discovery resolves Codex (semver-ranked), Claude, and Gemini/AGY runtimes", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "scope-pc-discover-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const appData = path.join(root, "AppData", "Roaming");
  const localAppData = path.join(root, "AppData", "Local");
  const home = path.join(root, "home");

  // 1. Seed staged npm codex 0.173.0, standalone acp-tooling codex 0.180.0, and VS Code extension 26.1218.0
  const stagedVendor = path.join(
    appData,
    "npm",
    "node_modules",
    "@openai",
    ".codex-STAGE1",
    "node_modules",
    "@openai",
    "codex-win32-x64",
  );
  await mkdir(path.join(stagedVendor, "vendor", "x86_64-pc-windows-msvc", "bin"), {
    recursive: true,
  });
  await writeFile(
    path.join(stagedVendor, "package.json"),
    JSON.stringify({ name: "@openai/codex-win32-x64", version: "0.173.0" }),
  );
  const stagedExe = path.join(
    stagedVendor,
    "vendor",
    "x86_64-pc-windows-msvc",
    "bin",
    "codex.exe",
  );
  await writeFile(stagedExe, "MZ-0.173");

  const newerVendor = path.join(
    localAppData,
    "algorithm-ops",
    "acp-tooling",
    "node_modules",
    "@openai",
    "codex-win32-x64",
  );
  await mkdir(path.join(newerVendor, "vendor", "x86_64-pc-windows-msvc", "bin"), {
    recursive: true,
  });
  await writeFile(
    path.join(newerVendor, "package.json"),
    JSON.stringify({ name: "@openai/codex-win32-x64", version: "0.180.0" }),
  );
  const newerExe = path.join(
    newerVendor,
    "vendor",
    "x86_64-pc-windows-msvc",
    "bin",
    "codex.exe",
  );
  await writeFile(newerExe, "MZ-0.180");

  const extDir = path.join(
    home,
    ".vscode",
    "extensions",
    "openai.chatgpt-26.1218.102019-win32-x64",
  );
  await mkdir(path.join(extDir, "bin", "windows-x86_64"), { recursive: true });
  await writeFile(
    path.join(extDir, "package.json"),
    JSON.stringify({ name: "chatgpt", version: "26.1218.102019" }),
  );
  await writeFile(path.join(extDir, "bin", "windows-x86_64", "codex.exe"), "MZ-ext");

  const winEnv = {
    USERPROFILE: home,
    HOME: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    PATH: path.join(appData, "npm"),
  };
  assert.equal(resolveCodexExecutable(winEnv, "win32", "x64"), newerExe);

  // 2. Claude npm JS script fallback + native binary precedence
  const claudeJs = path.join(
    appData,
    "npm",
    "node_modules",
    "@anthropic-ai",
    "claude-code",
    "cli.js",
  );
  await mkdir(path.dirname(claudeJs), { recursive: true });
  await writeFile(claudeJs, "// claude cli.js");
  const claudeScriptRt = resolveClaudeRuntime(winEnv, "win32", {
    nodePath: "C:\\node.exe",
  });
  assert.equal(claudeScriptRt.available, true);
  assert.equal(claudeScriptRt.kind, "node-script");
  assert.deepEqual(claudeScriptRt.argv, ["C:\\node.exe", claudeJs]);

  const claudeBin = path.join(home, ".local", "bin", "claude.exe");
  await mkdir(path.dirname(claudeBin), { recursive: true });
  await writeFile(claudeBin, "MZ-claude");
  const claudeBinRt = resolveClaudeRuntime(winEnv, "win32");
  assert.equal(claudeBinRt.kind, "binary");
  assert.equal(claudeBinRt.executable, claudeBin);

  // 3. Gemini CLI (@google/gemini-cli) discovery + AGY primary precedence
  const geminiBundle = path.join(
    appData,
    "npm",
    "node_modules",
    "@google",
    "gemini-cli",
    "bundle",
    "gemini.js",
  );
  await mkdir(path.dirname(geminiBundle), { recursive: true });
  await writeFile(geminiBundle, "// gemini bundle");
  const geminiRt = resolveGeminiCliRuntime(winEnv, "win32", {
    nodePath: "C:\\node.exe",
  });
  assert.equal(geminiRt.available, true);
  assert.equal(geminiRt.flavor, "gemini");
  assert.equal(geminiRt.nativeCli, true);
  assert.deepEqual(geminiRt.argv, ["C:\\node.exe", geminiBundle]);

  const agyBin = path.join(home, ".local", "bin", "agy.exe");
  await writeFile(agyBin, "MZ-agy");
  const agyRt = resolveGeminiCliRuntime(winEnv, "win32", {
    nodePath: "C:\\node.exe",
  });
  assert.equal(agyRt.flavor, "agy");
  assert.equal(agyRt.executable, agyBin);

  // 4. parseGeminiCliModels parses `gemini --list-models`
  const models = parseGeminiCliModels(
    "Available models (use -m <model> to select):\n  auto (Auto)\n  gemini-2.5-pro (gemini-2.5-pro)\n  gemini-3.5-flash (gemini-3.5-flash)\n",
  );
  assert.deepEqual(
    models.map((m) => m.id),
    ["auto", "gemini-2.5-pro", "gemini-3.5-flash"],
  );
  assert.equal(models[0].supportsAutoMode, true);
  assert.equal(models[0].supportsPlanMode, true);

  // 5. readLocalAgentApiEnv reads ~/.config/scope/agent-api.json cleanly
  await mkdir(path.join(home, ".config", "scope"), { recursive: true });
  await writeFile(
    path.join(home, ".config", "scope", "agent-api.json"),
    JSON.stringify({
      version: 1,
      providers: {
        claude: {
          enabled: true,
          apiKey: "sk-ant-test",
          authStyle: "bearer",
          baseUrl: "https://claude.example",
        },
        codex: {
          enabled: true,
          apiKey: "sk-oai-test",
          baseUrl: "https://codex.example/v1",
        },
        antigravity: {
          enabled: true,
          apiKey: "gm-test-key",
          model: "gemini-2.5-pro",
        },
      },
    }),
  );
  const apiEnv = readLocalAgentApiEnv(home);
  assert.equal(apiEnv.ANTHROPIC_AUTH_TOKEN, "sk-ant-test");
  assert.equal(apiEnv.OPENAI_API_KEY, "sk-oai-test");
  assert.equal(apiEnv.GEMINI_API_KEY, "gm-test-key");
  assert.equal(apiEnv.GEMINI_MODEL, "gemini-2.5-pro");
});

test("prepareLocalProfileHome and PROFILE_DELETE_PROBE work safely on both Windows NTFS junctions and POSIX symlinks", async (t) => {
  const tempHome = await mkdtemp(path.join(tmpdir(), "scope-xplat-prof-"));
  t.after(() => rm(tempHome, { recursive: true, force: true }));

  const sessionsDir = path.join(tempHome, ".codex", "sessions");
  const sentinelRollout = path.join(sessionsDir, "keep-me.jsonl");
  const profileHome = path.join(
    tempHome,
    ".codex",
    "scope-auth-profiles",
    "work1",
    "home",
  );
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(profileHome, { recursive: true });
  await writeFile(sentinelRollout, '{"keep":true}\n');
  await writeFile(path.join(tempHome, ".codex", "config.toml"), 'model = "gpt-5.4"\n');
  await writeFile(path.join(profileHome, "auth.json"), '{"tokens":{}}\n');

  const prepared = await prepareLocalProfileHome("work1", {
    env: { ...process.env, HOME: tempHome, USERPROFILE: tempHome },
  });
  assert.equal(
    (await realpath(prepared)).toLowerCase(),
    (await realpath(profileHome)).toLowerCase(),
  );
  assert.equal(
    (await realpath(path.join(prepared, "thread-writer-locks"))).toLowerCase(),
    (
      await realpath(path.join(tempHome, ".codex", "thread-writer-locks"))
    ).toLowerCase(),
  );
  assert.equal(
    (await realpath(path.join(prepared, "sessions"))).toLowerCase(),
    (await realpath(sessionsDir)).toLowerCase(),
  );

  // Deleting profile `work1` via PROFILE_DELETE_PROBE must unlink the junction/symlink without touching ~/.codex/sessions!
  const delRes = spawnSync(pythonExecutable(), ["-", "work1", "work1"], {
    input: PROFILE_DELETE_PROBE,
    env: {
      ...process.env,
      HOME: tempHome,
      USERPROFILE: tempHome,
      PYTHONIOENCODING: "utf-8",
    },
    encoding: "utf8",
  });
  assert.equal(delRes.status, 0, delRes.stderr);
  assert.equal(existsSync(sentinelRollout), true, "shared sessions rollout must stay intact!");
  assert.equal(
    existsSync(path.join(tempHome, ".codex", "scope-auth-profiles", "work1")),
    false,
  );
});

test("syncLocalSubagentMcp, unifyLocalPcClis, and /api/local-clis unify all 3 PC CLIs non-destructively", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-pc-unify-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  // Pre-seed user configs & instructions that MUST be preserved
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(
    path.join(home, ".codex", "config.toml"),
    'model = "gpt-5.4"\n\n[mcp_servers.other-tool]\ncommand = "npx"\n',
  );
  await writeFile(path.join(home, ".codex", "AGENTS.md"), "# User Codex Rules\n");
  await writeFile(
    path.join(home, ".claude.json"),
    JSON.stringify({ oauthAccount: { emailAddress: "dev@example.com" } }, null, 2),
  );
  await mkdir(path.join(home, ".gemini"), { recursive: true });
  await writeFile(
    path.join(home, ".gemini", "settings.json"),
    JSON.stringify({ theme: "Default", mcpServers: { existing: { command: "echo" } } }, null, 2),
  );
  await mkdir(path.join(home, ".agents", "skills", "demo-skill"), { recursive: true });
  await writeFile(
    path.join(home, ".agents", "skills", "demo-skill", "SKILL.md"),
    "---\nname: demo-skill\ndescription: Demo\n---\nBody\n",
  );

  // Create HTTP server for /api/local-clis
  const handler = localCliRoutes({
    inspect: () =>
      inspectLocalPcClis({
        homeDir: home,
        env: { HOME: home, USERPROFILE: home, PATH: "" },
        probeVersions: false,
      }),
    unify: (body) =>
      unifyLocalPcClis({
        homeDir: home,
        env: { HOME: home, USERPROFILE: home, PATH: "" },
        operatorName: body?.operatorName || "Tester",
      }),
    readJsonBody,
    jsonResponse,
  });
  const server = http.createServer(
    requestHandler(
      async (req, res, url) => {
        if (!(await handler(req, res, url))) {
          jsonResponse(res, 404, { error: "not found" });
        }
      },
      { host: "127.0.0.1", trustedOrigins: new Set(["http://localhost:3000"]) },
    ),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  // Before sync: allUnified is false
  const initialRes = await fetch(`http://127.0.0.1:${port}/api/local-clis`);
  assert.equal(initialRes.status, 200);
  const initial = await initialRes.json();
  assert.equal(initial.allUnified, false);
  assert.equal(initial.clis.claude.loggedIn, true);

  // POST /api/local-clis/sync unifies all 3 CLIs + mirrors canonical skills
  const syncRes = await fetch(`http://127.0.0.1:${port}/api/local-clis/sync`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://localhost:3000",
    },
    body: JSON.stringify({ operatorName: "Alice" }),
  });
  assert.equal(syncRes.status, 200);
  const unified = await syncRes.json();
  assert.equal(unified.allUnified, true);
  assert.equal(unified.clis.codex.mcpConfigured, true);
  assert.equal(unified.clis.claude.mcpConfigured, true);
  assert.equal(unified.clis.gemini.mcpConfigured, true);
  assert.equal(unified.clis.codex.protocolConfigured, true);
  assert.equal(unified.clis.claude.protocolConfigured, true);
  assert.equal(unified.clis.gemini.protocolConfigured, true);

  // Verify user settings were preserved across all 3 config files
  const codexToml = await readFile(path.join(home, ".codex", "config.toml"), "utf8");
  assert.match(codexToml, /model = "gpt-5\.4"/);
  assert.match(codexToml, /\[mcp_servers\.other-tool\]/);
  assert.match(codexToml, /\[mcp_servers\.scope-subagent\]/);

  const claudeJson = JSON.parse(await readFile(path.join(home, ".claude.json"), "utf8"));
  assert.equal(claudeJson.oauthAccount.emailAddress, "dev@example.com");
  assert.equal(claudeJson.mcpServers["scope-subagent"].type, "stdio");

  const geminiSettings = JSON.parse(
    await readFile(path.join(home, ".gemini", "settings.json"), "utf8"),
  );
  assert.equal(geminiSettings.theme, "Default");
  assert.equal(geminiSettings.mcpServers.existing.command, "echo");
  assert.equal(geminiSettings.mcpServers["scope-subagent"].trust, true);

  const geminiMd = await readFile(path.join(home, ".gemini", "GEMINI.md"), "utf8");
  assert.match(geminiMd, /SCOPE_PROTOCOL_BEGIN/);
  assert.match(geminiMd, /Alice/);
  assert.match(geminiMd, /SCOPE_CROSS_MODEL_SUBAGENTS_BEGIN/);

  // Canonical skill was mirrored to codex, claude, and antigravity skills dirs
  assert.equal(
    existsSync(path.join(home, ".codex", "skills", "demo-skill", "SKILL.md")),
    true,
  );
  assert.equal(
    existsSync(path.join(home, ".claude", "skills", "demo-skill", "SKILL.md")),
    true,
  );
  assert.equal(
    existsSync(
      path.join(home, ".gemini", "config", "skills", "demo-skill", "SKILL.md"),
    ),
    true,
  );

  // Uninstall removes only scope-subagent while keeping user entries intact
  syncLocalSubagentMcp({
    homeDir: home,
    mode: "uninstall",
    env: { HOME: home, USERPROFILE: home, PATH: "" },
  });
  const afterUninstallToml = await readFile(
    path.join(home, ".codex", "config.toml"),
    "utf8",
  );
  assert.doesNotMatch(afterUninstallToml, /scope-subagent/);
  assert.match(afterUninstallToml, /\[mcp_servers\.other-tool\]/);
});

test("SessionCatalog probe.py discovers Gemini CLI (.json + .jsonl) chats and normalizes Windows paths", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-gemini-catalog-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const projCwd = process.platform === "win32" ? "d:\\codespace\\my-app" : "/workspace/my-app";
  const expectedCwd = process.platform === "win32" ? "D:/codespace/my-app" : "/workspace/my-app";

  await mkdir(path.join(home, ".gemini", "tmp", "my-app", "chats"), {
    recursive: true,
  });
  await writeFile(
    path.join(home, ".gemini", "projects.json"),
    JSON.stringify({ projects: { [projCwd]: "my-app" } }),
  );

  // 1. Legacy JSON session
  await writeFile(
    path.join(home, ".gemini", "tmp", "my-app", "chats", "session-legacy-001.json"),
    JSON.stringify({
      sessionId: "gm-legacy-001",
      startTime: "2026-12-29T08:00:00Z",
      lastUpdated: "2026-12-29T08:05:00Z",
      summary: "Gemini Legacy Test",
      messages: [
        { id: "u1", type: "user", content: "Explain ACP v1", timestamp: "2026-12-29T08:00:01Z" },
        {
          id: "g1",
          type: "gemini",
          model: "gemini-2.5-pro",
          thoughts: [{ subject: "ACP", description: "Checking JSON-RPC handshake" }],
          content: [{ text: "ACP v1 uses JSON-RPC 2.0 over stdio." }],
          timestamp: "2026-12-29T08:00:05Z",
        },
      ],
    }),
  );

  // 2. Modern JSONL session with $patch and $set
  await writeFile(
    path.join(home, ".gemini", "tmp", "my-app", "chats", "session-modern-002.jsonl"),
    [
      JSON.stringify({
        sessionId: "gm-modern-002",
        startTime: "2026-12-29T09:00:00Z",
        lastUpdated: "2026-12-29T09:01:00Z",
        kind: "main",
      }),
      JSON.stringify({ id: "m1", type: "user", content: "Run tests" }),
      JSON.stringify({ id: "m2", type: "gemini", model: "gemini-3.5-flash", content: "Running..." }),
      JSON.stringify({ $patch: { id: "m2", content: "All 42 tests passed!" } }),
      JSON.stringify({ $set: { summary: "Modern JSONL Run", lastUpdated: "2026-12-29T09:02:00Z" } }),
    ].join("\n") + "\n",
  );

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    GEMINI_CLI_HOME: path.join(home, ".gemini"),
    CODEX_HOME: path.join(home, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    SCOPE_ANTIGRAVITY_APP_DATA_DIR: path.join(home, ".gemini", "antigravity"),
    PYTHONIOENCODING: "utf-8",
  };

  const runLocal = (script, args) => {
    const res = spawnSync(pythonExecutable(), ["-", ...args], {
      input: script,
      env,
      encoding: "utf8",
    });
    return Promise.resolve({
      code: res.status ?? 1,
      stdout: res.stdout || "",
      stderr: res.stderr || "",
    });
  };

  const catalog = new SessionCatalog({
    hosts: () => [{ alias: LOCAL_HOST, reachable: true }],
    run: async () => ({ code: 1, stdout: "", stderr: "unused" }),
    local: runLocal,
    scanCooldownMs: 0,
  });
  await catalog.refresh(true);

  const legacyEntry = catalog.get(catalogKey(LOCAL_HOST, "antigravity", "gm-legacy-001"));
  assert.ok(legacyEntry, "should discover legacy Gemini CLI session");
  assert.equal(legacyEntry.geminiCli, true);
  assert.equal(legacyEntry.cliFlavor, "gemini");
  assert.equal(legacyEntry.cwd, expectedCwd);
  assert.equal(legacyEntry.model, "gemini-2.5-pro");
  assert.equal(legacyEntry.title, "Gemini Legacy Test");

  const modernEntry = catalog.get(catalogKey(LOCAL_HOST, "antigravity", "gm-modern-002"));
  assert.ok(modernEntry, "should discover modern JSONL Gemini CLI session");
  assert.equal(modernEntry.cwd, expectedCwd);
  assert.equal(modernEntry.model, "gemini-3.5-flash");
  assert.equal(modernEntry.title, "Modern JSONL Run");

  const legacyDialogue = await catalog.dialogue(
    catalogKey(LOCAL_HOST, "antigravity", "gm-legacy-001"),
  );
  assert.deepEqual(
    legacyDialogue.messages.map((m) => [m.role, m.text]),
    [
      ["user", "Explain ACP v1"],
      ["thinking", "**ACP**: Checking JSON-RPC handshake"],
      ["assistant", "ACP v1 uses JSON-RPC 2.0 over stdio."],
    ],
  );

  const modernDialogue = await catalog.dialogue(
    catalogKey(LOCAL_HOST, "antigravity", "gm-modern-002"),
  );
  assert.deepEqual(
    modernDialogue.messages.map((m) => [m.role, m.text]),
    [
      ["user", "Run tests"],
      ["assistant", "All 42 tests passed!"],
    ],
  );
});

test("remoteCliAdapter + createHostCommand execute interactive Gemini CLI (--acp) and Claude CLI turns natively on @local", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-local-e2e-spool-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  // Create fake cross-platform Node scripts simulating `gemini --acp` and `claude -p --input-format stream-json`
  const fakeGeminiJs = path.join(home, "gemini.js");
  await writeFile(
    fakeGeminiJs,
    `
import readline from "node:readline";
const argv = process.argv.slice(2);
if (!argv.includes("--acp")) {
  console.error("expected --acp, got", argv);
  process.exit(2);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "gem-acp-sess-1" } }) + "\\n");
  } else if (msg.method === "session/set_model") {
    // Simulate methodNotFound (-32601) to verify graceful fallback!
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
  } else if (msg.method === "session/set_mode") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text || "";
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "gem-acp-sess-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Gemini ACP echo: " + text } }
      }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
  );

  const fakeClaudeJs = path.join(home, "claude-cli.js");
  await writeFile(
    fakeClaudeJs,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    process.stdout.write(JSON.stringify({
      type: "control_response",
      response: { subtype: "success", request_id: msg.request_id, response: { commands: [{ name: "compact" }] } }
    }) + "\\n");
  } else if (msg.type === "user") {
    const prompt = msg.message?.content || "";
    process.stdout.write(JSON.stringify({
      type: "assistant",
      session_id: "claude-local-sess-1",
      message: { role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "Claude local echo: " + prompt }] }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: "claude-local-sess-1",
      result: "Claude local echo: " + prompt
    }) + "\\n");
  }
});
`,
  );
  await chmod(fakeGeminiJs, 0o755).catch(() => {});
  await chmod(fakeClaudeJs, 0o755).catch(() => {});

  const origGemini = process.env.SCOPE_LOCAL_GEMINI;
  const origClaude = process.env.SCOPE_LOCAL_CLAUDE;
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  process.env.SCOPE_LOCAL_GEMINI = fakeGeminiJs;
  process.env.SCOPE_LOCAL_CLAUDE = fakeClaudeJs;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
    if (origGemini === undefined) delete process.env.SCOPE_LOCAL_GEMINI;
    else process.env.SCOPE_LOCAL_GEMINI = origGemini;
    if (origClaude === undefined) delete process.env.SCOPE_LOCAL_CLAUDE;
    else process.env.SCOPE_LOCAL_CLAUDE = origClaude;
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
  });

  const runHost = createHostCommand(
    async () => {
      throw new Error("SSH should not be called for @local");
    },
    { allowLocal: true },
  );
  const adapter = remoteCliAdapter(runHost, {
    localSpoolDir: path.join(home, ".local", "state", "scope"),
  });

  // 1. Run @local Gemini CLI interactive turn (including Chinese UTF-8 prompt!)
  const gemTask = {
    id: randomUUID(),
    host: LOCAL_HOST,
    provider: "antigravity",
    cwd: home,
    prompt: "你好 PC 三端统一",
    permissionMode: "workspace",
    interactive: true,
  };
  await adapter.launch(gemTask, {
    providers: { antigravity: { executable: fakeGeminiJs, model: "gemini-2.5-pro" } },
  });
  let gemSnap = null;
  for (let i = 0; i < 60; i += 1) {
    gemSnap = await adapter.poll(gemTask);
    if (gemSnap.status === "completed" || gemSnap.status === "failed") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(gemSnap?.status, "completed", JSON.stringify(gemSnap));
  assert.equal(gemSnap?.sessionId, "gem-acp-sess-1");
  assert.equal(gemSnap?.text, "Gemini ACP echo: 你好 PC 三端统一");

  // 2. Run @local Claude CLI interactive turn
  const claudeTask = {
    id: randomUUID(),
    host: LOCAL_HOST,
    provider: "claude",
    cwd: home,
    prompt: "Check PC Claude",
    permissionMode: "workspace",
    interactive: true,
  };
  await adapter.launch(claudeTask, {
    providers: { claude: { executable: fakeClaudeJs, model: "sonnet" } },
  });
  let claudeSnap = null;
  for (let i = 0; i < 60; i += 1) {
    claudeSnap = await adapter.poll(claudeTask);
    if (claudeSnap.status === "completed" || claudeSnap.status === "failed") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(claudeSnap?.status, "completed", JSON.stringify(claudeSnap));
  assert.equal(claudeSnap?.sessionId, "claude-local-sess-1");
  assert.equal(claudeSnap?.text, "Claude local echo: Check PC Claude");
});
