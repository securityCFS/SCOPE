import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  maskApiKey,
  normalizeAgentApiSavePayload,
  normalizeBaseUrl,
  normalizeExtraEnv,
} from "../lib/agent-api.js";
import {
  AGENT_API_PROBE_PY,
  createAgentApiService,
} from "../bridge/agent-api/service.mjs";
import { agentApiRoutes } from "../bridge/agent-api/routes.mjs";
import { runLocalPython } from "../bridge/local/python-probe.mjs";

test("agent-api validation masks secrets and rejects unsafe URLs or protected system env vars", () => {
  assert.equal(maskApiKey(""), "");
  assert.equal(maskApiKey("short"), "••••");
  assert.equal(maskApiKey("sk-ant-api03-1234567890abcdef"), "sk-ant••••cdef");

  assert.equal(normalizeBaseUrl("https://relay.example.com/v1/"), "https://relay.example.com/v1");
  assert.throws(() => normalizeBaseUrl("ftp://bad.example.com"), /http:\/\/ 或 https:\/\//);
  assert.throws(() => normalizeBaseUrl("https://bad.com; rm -rf /"), /空格|无效/);

  assert.throws(() => normalizeExtraEnv({ PATH: "/evil" }), /禁止覆盖系统安全环境变量/);
  assert.throws(() => normalizeExtraEnv({ LD_PRELOAD: "/evil.so" }), /禁止覆盖系统安全环境变量/);
  assert.deepEqual(normalizeExtraEnv({ api_timeout_ms: "600000" }), {
    API_TIMEOUT_MS: "600000",
  });

  const normalized = normalizeAgentApiSavePayload({
    provider: "codex",
    enabled: true,
    apiKey: "sk-test-key-123456789",
    baseUrl: "https://relay.example.com/v1",
    modelProviderId: "my_relay",
    wireApi: "responses",
  });
  assert.equal(normalized.modelProviderId, "my_relay");
  assert.equal(normalized.wireApi, "responses");
});

test("AGENT_API_PROBE_PY writes native Claude settings.json & Codex config.toml non-destructively, masks reads, and restores OAuth cleanly on disable", async () => {
  const fakeHome = await mkdtemp(path.join(tmpdir(), "scope-agent-api-home-"));
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  try {
    // Seed existing Claude settings.json & Codex config.toml with user data that must be preserved!
    await mkdir(path.join(fakeHome, ".claude"), { recursive: true });
    await writeFile(
      path.join(fakeHome, ".claude", "settings.json"),
      JSON.stringify({ theme: "dark", hooks: { PreToolUse: [] } }, null, 2),
      "utf8",
    );
    await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
    await writeFile(
      path.join(fakeHome, ".codex", "config.toml"),
      '[tui]\nscreen_reader_detection_done = true\n\n[projects."/work/app"]\ntrust_level = "trusted"\n',
      "utf8",
    );

    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    const run = async (payload) => {
      const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
      const res = await runLocalPython(AGENT_API_PROBE_PY, [b64], 15_000);
      assert.equal(res.code, 0, res.stderr || res.stdout);
      return JSON.parse(res.stdout);
    };

    // 1. Save Claude custom relay config
    const secretClaude = "sk-ant-secret-9876543210wxyz";
    const afterClaude = await run({
      op: "save",
      provider: "claude",
      enabled: true,
      apiKey: secretClaude,
      baseUrl: "https://claude-relay.example.com",
      model: "claude-sonnet-4-6",
      authStyle: "bearer",
      extraEnv: { API_TIMEOUT_MS: "600000" },
    });
    assert.equal(afterClaude.providers.claude.enabled, true);
    assert.equal(afterClaude.providers.claude.hasApiKey, true);
    assert.equal(afterClaude.providers.claude.maskedKey, "sk-ant••••wxyz");
    assert.ok(!JSON.stringify(afterClaude).includes(secretClaude), "plaintext secret must never appear in response");

    const claudeJson = JSON.parse(
      await readFile(path.join(fakeHome, ".claude", "settings.json"), "utf8"),
    );
    assert.equal(claudeJson.theme, "dark", "existing Claude settings must be preserved");
    assert.deepEqual(claudeJson.hooks, { PreToolUse: [] });
    assert.equal(claudeJson.env.ANTHROPIC_AUTH_TOKEN, secretClaude);
    assert.equal(claudeJson.env.ANTHROPIC_BASE_URL, "https://claude-relay.example.com");
    assert.equal(claudeJson.env.API_TIMEOUT_MS, "600000");

    // 2. Save Codex custom relay config -> updates config.toml with delimited block without touching [projects.*]
    const secretCodex = "sk-openai-secret-1122334455abcd";
    const afterCodex = await run({
      op: "save",
      provider: "codex",
      enabled: true,
      apiKey: secretCodex,
      baseUrl: "https://codex-relay.example.com/v1",
      model: "gpt-5.4",
      modelProviderId: "team_relay",
      wireApi: "responses",
      extraEnv: {},
    });
    assert.equal(afterCodex.providers.codex.maskedKey, "sk-ope••••abcd");
    assert.equal(afterCodex.envFileExists, true);

    const codexToml = await readFile(path.join(fakeHome, ".codex", "config.toml"), "utf8");
    assert.match(codexToml, /^model_provider = "team_relay"/m);
    assert.match(codexToml, /\[model_providers\.team_relay\]/);
    assert.match(codexToml, /base_url = "https:\/\/codex-relay\.example\.com\/v1"/);
    assert.match(codexToml, /\[projects\."\/work\/app"\]/, "existing Codex projects must remain intact");

    // 3. Updating baseUrl with empty apiKey preserves saved key!
    const afterUpdate = await run({
      op: "save",
      provider: "codex",
      enabled: true,
      baseUrl: "https://codex-relay-2.example.com/v1",
      model: "gpt-5.4",
      modelProviderId: "team_relay",
      wireApi: "chat",
      extraEnv: {},
    });
    assert.equal(afterUpdate.providers.codex.hasApiKey, true);
    assert.equal(afterUpdate.providers.codex.maskedKey, "sk-ope••••abcd");

    // 4. Disabling both removes native overrides and agent-api.env cleanly (restoring OAuth!)
    await run({ op: "save", provider: "claude", enabled: false, baseUrl: "", model: "", authStyle: "bearer", extraEnv: {} });
    const afterDisable = await run({ op: "save", provider: "codex", enabled: false, baseUrl: "", model: "", modelProviderId: "team_relay", wireApi: "responses", extraEnv: {} });
    assert.equal(afterDisable.envFileExists, false, "agent-api.env should be removed when no provider API override is active");
    const claudeClean = JSON.parse(await readFile(path.join(fakeHome, ".claude", "settings.json"), "utf8"));
    assert.equal(claudeClean.env, undefined);
    assert.equal(claudeClean.theme, "dark");
    const codexClean = await readFile(path.join(fakeHome, ".codex", "config.toml"), "utf8");
    assert.doesNotMatch(codexClean, /BEGIN SCOPE_AGENT_API/);
    assert.match(codexClean, /\[projects\."\/work\/app"\]/);
  } finally {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("agentApiRoutes handles GET /api/agent-api and rejects invalid methods cleanly", async () => {
  const svc = createAgentApiService({
    getSnapshot: () => ({ hosts: [] }),
    runSshCommand: async () => ({ code: 1, stdout: "", stderr: "unused" }),
  });
  let statusCode = 0;
  let bodyOut = null;
  const handler = agentApiRoutes(svc, {
    readJsonBody: async () => ({}),
    jsonResponse: (_res, s, b) => {
      statusCode = s;
      bodyOut = b;
    },
  });
  const handled = await handler(
    { method: "DELETE" },
    { setHeader() {} },
    new URL("http://127.0.0.1:4815/api/agent-api/save"),
  );
  assert.equal(handled, true);
  assert.equal(statusCode, 405);
  assert.match(bodyOut.error, /不支持/);
});

test("createAgentApiService calls runSshCommand with positional args and wraps preLaunchCommand once", async () => {
  const calls = [];
  const svc = createAgentApiService({
    getSnapshot: () => ({ hosts: [{ alias: "gpu-box", reachable: true }] }),
    hostRuntimeConfig: () => ({ preLaunchCommand: "export HTTP_PROXY=http://127.0.0.1:7890" }),
    runSshCommand: async (...args) => {
      calls.push(args);
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          envFileExists: false,
          providers: { claude: {}, codex: {}, antigravity: {} },
        }),
        stderr: "",
      };
    },
  });
  await svc.readHost("gpu-box");
  await svc.testProvider({
    host: "gpu-box",
    provider: "codex",
    baseUrl: "https://relay.example.com/v1",
  });
  assert.equal(calls.length, 2);
  for (const [alias, command, stdin, timeoutMs, maxStdout] of calls) {
    assert.equal(alias, "gpu-box");
    assert.equal(typeof command, "string");
    assert.equal(typeof stdin, "string");
    assert.equal(stdin, AGENT_API_PROBE_PY);
    assert.equal(typeof timeoutMs, "number");
    assert.equal(typeof maxStdout, "number");
  }
  const preOccurrences = calls[1][1].split("HTTP_PROXY=http://127.0.0.1:7890").length - 1;
  assert.equal(preOccurrences, 1, "preLaunchCommand should be wrapped once without leaking stdout");
});
