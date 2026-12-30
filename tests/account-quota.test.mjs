import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  createAccountQuotaService,
  PROVIDER_AUTH_PROBE_PY,
} from "../bridge/account-quotas.mjs";
import { AppServerManager } from "../bridge/app-server-client.mjs";
import { pythonExecutable } from "../bridge/local/python-probe.mjs";
import {
  formatQuotaWindowLabel,
  normalizeAccountQuota,
  quotaHeadline,
} from "../lib/account-quota.js";
import { LOCAL_HOST } from "../lib/execution-host.js";

class QuotaMockChild extends EventEmitter {
  constructor(handler) {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killed = false;
    this.messages = [];
    this.buffer = "";
    this.handler = handler;
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk) => {
      this.buffer += chunk;
      let newline;
      while ((newline = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        this.messages.push(message);
        this.handler?.(message, this);
      }
    });
  }

  send(message) {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  kill() {
    this.killed = true;
    this.emit("exit", 0, null);
  }
}

function nextTurn() {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

test("normalizeAccountQuota supports camelCase and snake_case, dual windows, expired resets, and credits", () => {
  const nowMs = Date.parse("2026-11-18T09:00:00Z");
  const futureReset = Math.floor(nowMs / 1000) + 3600;
  const pastReset = Math.floor(nowMs / 1000) - 60;

  const camel = normalizeAccountQuota(
    {
      rateLimits: {
        planType: "pro",
        primary: {
          usedPercent: 38.4,
          windowDurationMins: 300,
          resetsAt: futureReset,
        },
        secondary: {
          usedPercent: 72,
          windowDurationMins: 10080,
          resetsAt: futureReset + 86400,
        },
        credits: { hasCredits: false, unlimited: false, balance: "0" },
      },
    },
    nowMs,
  );
  assert.deepEqual(camel, {
    planType: "pro",
    primary: {
      usedPercent: 38,
      remainingPercent: 62,
      windowMinutes: 300,
      resetsAt: futureReset,
      expired: false,
    },
    secondary: {
      usedPercent: 72,
      remainingPercent: 28,
      windowMinutes: 10080,
      resetsAt: futureReset + 86400,
      expired: false,
    },
    credits: null,
  });
  // Tightest non-expired window wins headline (28% remaining vs 62%)
  assert.equal(quotaHeadline(camel)?.remainingPercent, 28);
  assert.equal(formatQuotaWindowLabel(300), "5h 额度");
  assert.equal(formatQuotaWindowLabel(10080), "周额度");
  assert.equal(formatQuotaWindowLabel(10080, "en-US"), "7d");

  const snakeExpired = normalizeAccountQuota(
    {
      plan_type: "plus",
      primary: {
        used_percent: 95,
        window_minutes: 300,
        resets_at: pastReset,
      },
      credits: { has_credits: true, unlimited: false, balance: "12.50" },
    },
    nowMs,
  );
  assert.equal(snakeExpired?.planType, "plus");
  assert.equal(snakeExpired?.primary?.expired, true);
  assert.equal(snakeExpired?.primary?.remainingPercent, 100);
  assert.equal(snakeExpired?.credits?.balance, "12.50");
  assert.equal(normalizeAccountQuota({ planType: "free" }), null);
});

test("AppServerManager reads and streams rate limits into connections and sessions", async () => {
  let child;
  const resetAt = Math.floor(Date.now() / 1000) + 7200;
  const manager = new AppServerManager({
    spawnConnection() {
      child = new QuotaMockChild((message, mock) => {
        if (message.method === "initialize") {
          mock.send({
            id: message.id,
            result: { userAgent: "codex-cli/0.141.0", codexHome: "/home/u/.codex" },
          });
        } else if (message.method === "thread/resume") {
          mock.send({
            id: message.id,
            result: {
              thread: { id: message.params.threadId, path: "/p/t.jsonl", cwd: "/w", status: { type: "idle" } },
              model: "model-default",
              cwd: "/w",
            },
          });
        } else if (message.method === "account/rateLimits/read") {
          mock.send({
            id: message.id,
            result: {
              rateLimits: {
                planType: "pro",
                primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: resetAt },
              },
            },
          });
        }
      });
      return child;
    },
    requestTimeoutMs: 1000,
  });

  try {
    await manager.resumeSession({ host: "gpu-a", sessionId: "s-1", cwd: "/w" });
    const quota = await manager.getRateLimits("gpu-a");
    assert.equal(quota?.primary?.remainingPercent, 75);
    assert.equal(manager.publicState().connections[0].rateLimits?.primary?.remainingPercent, 75);
    assert.equal(manager.sessionRecords()[0].rateLimits?.primary?.remainingPercent, 75);

    child.send({
      method: "account/rateLimits/updated",
      params: {
        rateLimits: {
          planType: "pro",
          primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: resetAt },
        },
      },
    });
    await nextTurn();
    assert.equal(manager.publicState().connections[0].rateLimits?.primary?.remainingPercent, 58);
    assert.equal(manager.sessionRecords()[0].rateLimits?.primary?.remainingPercent, 58);
  } finally {
    manager.close();
  }
});

test("createAccountQuotaService reads live cache, forces refresh, and probes local host when idle", async () => {
  const futureReset = Math.floor(Date.now() / 1000) + 3600;
  let remoteReadCount = 0;
  const fakeManager = {
    publicState: () => ({
      connections: [
        {
          host: "gpu-remote",
          connectionKey: "active",
          status: "connected",
          rateLimits: {
            planType: "pro",
            primary: { usedPercent: 10, windowMinutes: 300, resetsAt: futureReset, remainingPercent: 90, expired: false },
            secondary: null,
            credits: null,
          },
        },
      ],
    }),
    getRateLimits: async () => {
      remoteReadCount += 1;
      return {
        planType: "pro",
        primary: { usedPercent: 35, windowMinutes: 300, resetsAt: futureReset, remainingPercent: 65, expired: false },
        secondary: null,
        credits: null,
      };
    },
  };

  let probeCount = 0;
  const service = createAccountQuotaService({
    appServerManager: fakeManager,
    localCodex: {
      host: () => ({ agents: [] }),
      probe() {
        probeCount += 1;
        return new QuotaMockChild((message, mock) => {
          if (message.method === "initialize") {
            mock.send({ id: message.id, result: { userAgent: "codex-local" } });
          } else if (message.method === "account/read") {
            mock.send({ id: message.id, result: { account: { email: "me@example.com", planType: "plus" } } });
          } else if (message.method === "account/rateLimits/read") {
            mock.send({
              id: message.id,
              result: {
                rateLimits: {
                  planType: "plus",
                  primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: futureReset },
                },
              },
            });
          }
        });
      },
    },
    listAuthProfiles: async () => ({
      defaultAuthPresent: true,
      currentAccount: { email: "remote@example.com", planType: "pro" },
      profiles: [],
    }),
    hostCodexExecutable: () => "codex",
    hostRuntimeConfig: () => ({}),
    wrapBootstrapAppServer: (cmd) => cmd,
    shellQuote: (s) => `'${s}'`,
    mapLimit: async (items, _limit, fn) => Promise.all(items.map(fn)),
    sshTimeoutMs: 5000,
    getSnapshot: () => ({ hosts: [{ alias: "gpu-remote" }, { alias: LOCAL_HOST }] }),
  });

  const cachedRemote = await service.readSingleQuota("gpu-remote");
  assert.equal(cachedRemote.source, "app-server");
  assert.equal(cachedRemote.quota?.primary?.remainingPercent, 90);
  assert.equal(remoteReadCount, 0);

  const forcedRemote = await service.readSingleQuota("gpu-remote", { force: true });
  assert.equal(forcedRemote.quota?.primary?.remainingPercent, 65);
  assert.equal(remoteReadCount, 1);

  const localAll = await service.readHostQuotas(LOCAL_HOST);
  assert.equal(localAll.local, true);
  assert.equal(localAll.currentQuota?.primary?.remainingPercent, 85);
  assert.equal(localAll.currentAccount?.email, "me@example.com");
  assert.equal(probeCount, 1);
});

test("readProviderAuthStatuses probes Claude & Antigravity state without exposing tokens", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-provider-auth-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agyDir = path.join(home, ".gemini", "antigravity-cli");
  await mkdir(agyDir, { recursive: true });
  const fakeToken = "oauth-credential-never-export-99887766";
  await writeFile(
    path.join(agyDir, "antigravity-oauth-token"),
    JSON.stringify({
      token: fakeToken,
      auth_method: "Google OAuth",
      id_token_email: "dev@example.com",
    }),
  );
  await writeFile(
    path.join(agyDir, "settings.json"),
    JSON.stringify({ model: "gemini-default-model", useG1Credits: true }),
  );
  await writeFile(
    path.join(home, ".claude.json"),
    JSON.stringify({
      oauthAccount: {
        emailAddress: "claude-dev@example.com",
        organizationName: "Example Org",
      },
    }),
  );

  let sshCalls = 0;
  let claudeExe = "nonexistent-test-claude";
  const service = createAccountQuotaService({
    appServerManager: { publicState: () => ({ connections: [] }) },
    localCodex: { host: () => ({ agents: [] }) },
    listAuthProfiles: async () => ({ profiles: [] }),
    hostCodexExecutable: () => "codex",
    hostRuntimeConfig: () => ({}),
    wrapBootstrapAppServer: (cmd) => cmd,
    shellQuote: (s) => `'${s}'`,
    mapLimit: async (items, _limit, fn) => Promise.all(items.map(fn)),
    sshTimeoutMs: 5000,
    getSnapshot: () => ({ hosts: [{ alias: LOCAL_HOST }, { alias: "gpu-remote" }] }),
    providerSettings: (p) => ({ executable: p === "claude" ? claudeExe : `nonexistent-test-${p}` }),
    localPython: async (script, args) => {
      const res = spawnSync(pythonExecutable(), ["-", ...args], {
        input: script,
        encoding: "utf8",
        env: { ...process.env, HOME: home, USERPROFILE: home, PYTHONIOENCODING: "utf-8" },
      });
      return { code: res.status ?? 1, stdout: res.stdout || "", stderr: res.stderr || "" };
    },
    runSshCommand: async (_host, _cmd, script) => {
      sshCalls += 1;
      assert.equal(script, PROVIDER_AUTH_PROBE_PY);
      return {
        code: 0,
        stdout: JSON.stringify({
          claude: { installed: true, executable: "/bin/claude", loggedIn: true, email: "remote@example.com", authMethod: "claude.ai", subscriptionType: "max", planTier: "max_20x", orgName: "", loginExpiresAt: "", error: null },
          antigravity: { installed: true, executable: "/bin/agy", loggedIn: true, email: "agy@example.com", authMethod: "Google OAuth", defaultModel: "gemini-default", useG1Credits: false, error: null },
        }),
        stderr: "",
      };
    },
  });

  const localRes = await service.readProviderAuthStatuses(LOCAL_HOST);
  assert.equal(localRes.local, true);
  assert.equal(localRes.antigravity?.loggedIn, true);
  assert.equal(localRes.antigravity?.email, "dev@example.com");
  assert.equal(localRes.antigravity?.useG1Credits, true);
  assert.equal(localRes.claude?.loggedIn, true);
  assert.equal(localRes.claude?.email, "claude-dev@example.com");
  assert.equal(JSON.stringify(localRes).includes(fakeToken), false);

  const prettyPayload = JSON.stringify(
    {
      loggedIn: true,
      email: "pretty@example.com",
      authMethod: "claude.ai",
      subscriptionType: "max",
      planTier: "max_20x",
      orgName: "Example Lab",
    },
    null,
    2,
  );
  const pyHelper = path.join(home, "emit_claude_status.py");
  await writeFile(
    pyHelper,
    `print("proxy initialized")\nprint(${JSON.stringify(prettyPayload)})\n`,
  );
  if (process.platform === "win32") {
    claudeExe = path.join(home, "fake-claude.cmd");
    await writeFile(claudeExe, `@echo off\r\n"${pythonExecutable()}" "${pyHelper}"\r\n`);
  } else {
    claudeExe = path.join(home, "fake-claude");
    await writeFile(claudeExe, `#!/bin/sh\n"${pythonExecutable()}" "${pyHelper}"\n`);
    await chmod(claudeExe, 0o755);
  }
  const prettyRes = await service.readProviderAuthStatuses(LOCAL_HOST, { force: true });
  assert.equal(prettyRes.claude?.installed, true);
  assert.equal(prettyRes.claude?.loggedIn, true);
  assert.equal(prettyRes.claude?.email, "pretty@example.com");
  assert.equal(prettyRes.claude?.subscriptionType, "max");
  assert.equal(prettyRes.claude?.planTier, "max_20x");
  assert.equal(prettyRes.claude?.orgName, "Example Lab");
  assert.equal(prettyRes.claude?.error, null);

  const remoteFirst = await service.readProviderAuthStatuses("gpu-remote");
  const remoteCached = await service.readProviderAuthStatuses("gpu-remote");
  assert.equal(remoteFirst.claude?.planTier, "max_20x");
  assert.equal(remoteCached.antigravity?.email, "agy@example.com");
  assert.equal(sshCalls, 1);

  await service.readProviderAuthStatuses("gpu-remote", { force: true });
  assert.equal(sshCalls, 2);
});

test("readProviderAuthStatuses queries Claude and AGY /usage via their CLIs, and honors host preLaunchCommand", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-provider-quota-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const claudeDir = path.join(home, ".claude");
  const agyDir = path.join(home, ".gemini", "antigravity-cli");
  await mkdir(claudeDir, { recursive: true });
  await mkdir(agyDir, { recursive: true });

  const claudeSecret = "claude-oauth-token-never-export-55443322";
  await writeFile(
    path.join(claudeDir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: claudeSecret,
        expiresAt: Date.now() + 3_600_000,
        subscriptionType: "max",
        rateLimitTier: "default_claude_max_20x",
      },
    }),
  );
  await writeFile(
    path.join(home, ".claude.json"),
    JSON.stringify({
      oauthAccount: {
        emailAddress: "claude-quota@example.com",
        organizationName: "Example Org",
      },
    }),
  );
  await writeFile(
    path.join(agyDir, "antigravity-oauth-token"),
    JSON.stringify({
      token: "agy-token-never-export-11223344",
      auth_method: "consumer",
      id_token_email: "agy-quota@example.com",
    }),
  );
  await writeFile(
    path.join(agyDir, "settings.json"),
    JSON.stringify({ model: "model-default", useG1Credits: true }),
  );

  const minuteNow = Math.floor(Date.now() / 60_000) * 60_000;
  const fiveHourResetDate = new Date(minuteNow + 2 * 3600 * 1000);
  const sevenDayResetDate = new Date(minuteNow + 5 * 86400 * 1000);
  const fiveHourReset = fiveHourResetDate.toISOString();
  const sevenDayReset = sevenDayResetDate.toISOString();
  // Mirrors Claude Code's /usage labels, e.g. "Nov 27, 8:19am (UTC)" or "Nov 29, 6pm (UTC)".
  const claudeResetLabel = (date) => {
    const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getUTCMonth()];
    const hours = date.getUTCHours();
    const minutes = date.getUTCMinutes();
    const clock = `${hours % 12 || 12}${minutes ? `:${String(minutes).padStart(2, "0")}` : ""}${hours >= 12 ? "pm" : "am"}`;
    return `${month} ${date.getUTCDate()}, ${clock} (UTC)`;
  };
  const claudeUsageText = [
    "You are currently using your subscription to power your Claude Code usage",
    "",
    `Current session: 12% used · resets ${claudeResetLabel(fiveHourResetDate)}`,
    `Current week (all models): 5% used · resets ${claudeResetLabel(sevenDayResetDate)}`,
    `Current week (Sonnet only): 30% used · resets ${claudeResetLabel(sevenDayResetDate)}`,
  ].join("\n");
  const claudeArgvLog = path.join(home, "claude-argv.jsonl");
  const claudeHelper = path.join(home, "fake_claude.py");
  await writeFile(
    claudeHelper,
    [
      "import json, sys",
      "args = sys.argv[1:]",
      `with open(${JSON.stringify(claudeArgvLog)}, "a", encoding="utf-8") as log:`,
      "    log.write(json.dumps(args) + \"\\n\")",
      "if args[:2] == ['auth', 'status']:",
      `    print(${JSON.stringify(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "claude-quota@example.com", subscriptionType: "max", planTier: "max_20x", orgName: "Example Org" }))})`,
      "elif '/usage' in args:",
      `    print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "local_command": "usage", "result": ${JSON.stringify(claudeUsageText)}}))`,
      "else:",
      "    sys.exit(2)",
      "",
    ].join("\n"),
  );
  let claudeExe;
  if (process.platform === "win32") {
    claudeExe = path.join(home, "fake-claude.cmd");
    await writeFile(claudeExe, `@echo off\r\n"${pythonExecutable()}" "${claudeHelper}" %*\r\n`);
  } else {
    claudeExe = path.join(home, "fake-claude");
    await writeFile(claudeExe, `#!/bin/sh\nexec "${pythonExecutable()}" "${claudeHelper}" "$@"\n`);
    await chmod(claudeExe, 0o755);
  }

  const agyUsagePayload = JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    num_turns: 0,
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Primary Gemini group",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.84, reset_time: sevenDayReset },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.96, reset_time: fiveHourReset },
            ],
          },
          {
            name: "Claude and GPT models",
            description: "Third-party models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 0.91, reset_time: sevenDayReset },
              { id: "3p-5h", window: "5h", remaining_fraction: 1.0, reset_time: fiveHourReset },
            ],
          },
        ],
      },
    },
  });
  const agyHelper = path.join(home, "emit_agy_usage.py");
  await writeFile(agyHelper, `print(${JSON.stringify(agyUsagePayload)})\n`);
  let agyExe;
  if (process.platform === "win32") {
    agyExe = path.join(home, "fake-agy.cmd");
    await writeFile(agyExe, `@echo off\r\n"${pythonExecutable()}" "${agyHelper}"\r\n`);
  } else {
    agyExe = path.join(home, "fake-agy");
    await writeFile(agyExe, `#!/bin/sh\n"${pythonExecutable()}" "${agyHelper}"\n`);
    await chmod(agyExe, 0o755);
  }

  const remoteCmds = [];
  const service = createAccountQuotaService({
    appServerManager: { publicState: () => ({ connections: [] }) },
    localCodex: { host: () => ({ agents: [] }) },
    listAuthProfiles: async () => ({ profiles: [] }),
    hostCodexExecutable: () => "codex",
    hostRuntimeConfig: (alias) => (alias === "gpu-proxy" ? { preLaunchCommand: "source ~/.proxy_env" } : {}),
    wrapBootstrapAppServer: (cmd, pre) => `WRAPPED(${pre})::${cmd}`,
    shellQuote: (s) => `'${s}'`,
    mapLimit: async (items, _limit, fn) => Promise.all(items.map(fn)),
    sshTimeoutMs: 5000,
    getSnapshot: () => ({ hosts: [{ alias: LOCAL_HOST }, { alias: "gpu-proxy" }] }),
    providerSettings: (p) => ({
      executable: p === "antigravity" ? agyExe : claudeExe,
      preLaunchCommand: "",
    }),
    localPython: (script, args) =>
      new Promise((resolve) => {
        const child = spawn(pythonExecutable(), ["-", ...args], {
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            PYTHONIOENCODING: "utf-8",
            NO_PROXY: "127.0.0.1,localhost",
            no_proxy: "127.0.0.1,localhost",
            HTTP_PROXY: "",
            HTTPS_PROXY: "",
            http_proxy: "",
            https_proxy: "",
          },
          windowsHide: true,
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d) => {
          stderr += d.toString("utf8");
        });
        child.on("close", (code) => {
          resolve({ code: code ?? 1, stdout, stderr });
        });
        child.stdin.end(script);
      }),
    runSshCommand: async (_host, cmd) => {
      remoteCmds.push(cmd);
      return {
        code: 0,
        stdout: JSON.stringify({
          claude: { installed: true, executable: "/bin/claude", loggedIn: true, email: "r@example.com", authMethod: "claude.ai", subscriptionType: "max", planTier: "max_20x", orgName: "", loginExpiresAt: "", quota: null, quotaError: null, error: null },
          antigravity: { installed: true, executable: "/bin/agy", loggedIn: true, email: "a@example.com", authMethod: "consumer", defaultModel: "", useG1Credits: false, quota: null, quotaError: null, error: null },
        }),
        stderr: "",
      };
    },
  });

  const local = await service.readProviderAuthStatuses(LOCAL_HOST, { force: true });
  const claudeCalls = (await readFile(claudeArgvLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const usageCall = claudeCalls.find((args) => args.includes("/usage"));
  assert.ok(usageCall, "Claude quota must come from the claude CLI /usage command");
  assert.ok(usageCall.includes("--no-session-persistence"));
  assert.ok(usageCall.includes("--strict-mcp-config"));
  assert.equal(local.claude?.quota?.primary?.usedPercent, 12);
  assert.equal(local.claude?.quota?.primary?.remainingPercent, 88);
  assert.equal(local.claude?.quota?.primary?.windowMinutes, 300);
  assert.equal(local.claude?.quota?.secondary?.remainingPercent, 95);
  assert.equal(local.claude?.quota?.secondary?.windowMinutes, 10080);
  assert.equal(local.claude?.quota?.primary?.resetsAt, Math.floor(fiveHourResetDate.getTime() / 1000));
  assert.equal(local.claude?.quota?.secondary?.resetsAt, Math.floor(sevenDayResetDate.getTime() / 1000));
  assert.equal(local.claude?.quota?.groups?.[1]?.name, "Sonnet");
  assert.equal(local.claude?.quota?.groups?.[1]?.secondary?.remainingPercent, 70);
  assert.equal(local.claude?.quotaError, null);

  assert.equal(local.antigravity?.quota?.primary?.remainingPercent, 96);
  assert.equal(local.antigravity?.quota?.secondary?.remainingPercent, 84);
  assert.equal(local.antigravity?.quota?.groups?.length, 2);
  assert.equal(local.antigravity?.quota?.groups?.[0]?.name, "Gemini Models");
  assert.equal(local.antigravity?.quota?.groups?.[1]?.name, "Claude and GPT models");
  assert.equal(local.antigravity?.quota?.groups?.[1]?.secondary?.remainingPercent, 91);
  assert.equal(quotaHeadline(local.antigravity?.quota)?.remainingPercent, 84);
  assert.equal(local.antigravity?.quotaError, null);
  assert.equal(JSON.stringify(local).includes(claudeSecret), false);
  assert.equal(JSON.stringify(local).includes("agy-token-never-export"), false);

  await service.readProviderAuthStatuses("gpu-proxy", { force: true });
  assert.equal(remoteCmds.length, 1);
  assert.match(remoteCmds[0], /WRAPPED\(\{ source ~\/\.proxy_env; \} >&2 \|\| exit \$\?\)/);
});

test("provider probe never reads Claude credentials or calls Anthropic OAuth endpoints directly", () => {
  assert.doesNotMatch(PROVIDER_AUTH_PROBE_PY, /\.credentials\.json|api\/oauth\/usage|find-generic-password|Claude Code-credentials|accessToken/);
});

test("a slow Claude usage retry cannot consume the transport timeout or lose login state", () => {
  const result = spawnSync(pythonExecutable(), ["-"], {
    input: `
import base64, json, subprocess, sys, time
sys.argv.append(base64.urlsafe_b64encode(json.dumps({
    "providers": ["claude"], "claudeExe": sys.executable,
}).encode()).decode())
clock = [0]
time.monotonic = lambda: clock[0]
timeouts = []
def fake_run(argv, **kwargs):
    timeouts.append(kwargs["timeout"])
    if "auth" in argv:
        clock[0] += 6
        return subprocess.CompletedProcess(argv, 0, '{"loggedIn": true}', "")
    if "--strict-mcp-config" in argv:
        clock[0] += 5
        return subprocess.CompletedProcess(argv, 1, "", "unknown option")
    raise subprocess.TimeoutExpired(argv, kwargs["timeout"])
subprocess.run = fake_run
${PROVIDER_AUTH_PROBE_PY}
assert len(timeouts) == 3 and timeouts[0] == 8, timeouts
assert 0 < timeouts[2] == timeouts[1] - 5 and 6 + timeouts[1] < 45, timeouts
`,
    encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
  assert.equal(result.status, 0, result.stderr);
  const { claude } = JSON.parse(result.stdout);
  assert.equal(claude.loggedIn, true);
  assert.equal(claude.quota, null);
  assert.match(claude.quotaError, /超时/);
});

test("AGY headless probes use the CLI's unified SSH identity instead of stale legacy metadata", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-agy-unified-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = path.join(home, ".agy-profiles", "acc2", ".gemini", "antigravity-cli");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "antigravity-oauth-token"), '{"token":"old","email":"old@example.org"}');
  await writeFile(path.join(dir, "antigravity-oauth-token-unified"), "opaque");
  const result = spawnSync(pythonExecutable(), ["-"], {
    input: `
import base64, json, os, subprocess, sys
sys.argv.append(base64.urlsafe_b64encode(json.dumps({
    "providers": ["antigravity"], "agyExe": sys.executable,
}).encode()).decode())
for k in ("DISPLAY","WAYLAND_DISPLAY","SSH_CLIENT","SSH_TTY","SSH_CONNECTION"):os.environ.pop(k,None)
def fake_run(argv, **kwargs):
    assert kwargs["env"]["AGY_PROFILE"] == "acc2"
    assert kwargs["env"].get("SSH_CLIENT")
    if argv[1:] == ["login", "--status"]:
        return subprocess.CompletedProcess(argv, 0, "Signed in as new@example.org (Google OAuth).", "")
    return subprocess.CompletedProcess(argv, 0, "Gemini\\t5h\\t90%", "")
subprocess.run = fake_run
${PROVIDER_AUTH_PROBE_PY}
`,
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, PYTHONIOENCODING: "utf-8" },
  });
  assert.equal(result.status, 0, result.stderr);
  const account = JSON.parse(result.stdout).antigravity.profiles[0];
  assert.equal(account.email, "new@example.org");
  assert.equal(account.quota.primary.usedPercent, 10);
  assert.doesNotMatch(result.stdout, /old@example|opaque/);
});

test("chat login checks run only the selected AGY CLI identity, never usage or Claude", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-agy-login-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const profile of ["second", "other"]) {
    await mkdir(path.join(home, ".agy-profiles", profile, ".gemini", "antigravity-cli"), { recursive: true });
  }
  const service = createAccountQuotaService({
    providerSettings: () => ({ executable: pythonExecutable() }),
    localPython: async (script, args) => {
      const result = spawnSync(pythonExecutable(), ["-", ...args], {
        input: `import json, subprocess, sys
calls = []
def run(argv, **kwargs):
    calls.append([argv[1:], kwargs["env"].get("AGY_PROFILE", "")])
    return subprocess.CompletedProcess(argv, 0, "login@example.test", "")
subprocess.run = run
${script}
assert calls == ([[["login", "--status"], cfg["agyProfile"]]] if cfg["agyProfile"] != "missing" else []), calls
`,
        encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, AGY_PROFILE: "", PYTHONIOENCODING: "utf-8" },
      });
      assert.equal(result.status, 0, result.stderr);
      return { code: 0, stdout: result.stdout, stderr: "" };
    },
  });
  const second = await service.readAgyLogin(LOCAL_HOST, "second");
  assert.equal(second.antigravity.profiles[0].email, "login@example.test");
  assert.equal(second.claude, undefined);
  assert.equal((await service.readAgyLogin(LOCAL_HOST, "")).antigravity.email, "login@example.test");
  assert.deepEqual((await service.readAgyLogin(LOCAL_HOST, "missing")).antigravity.profiles, []);
});

test("AGY login rechecks identity and does not forget pending verification for the same login", async () => {
  let email = "first@example.test";
  const service = createAccountQuotaService({ localPython: async (_, [arg]) => {
    const cfg = JSON.parse(Buffer.from(arg, "base64url"));
    const entry = { installed: true, loggedIn: true, email };
    if (!cfg.loginOnly) entry.verificationRequired = true;
    return { code: 0, stdout: JSON.stringify({ antigravity: entry }) };
  } });
  await service.readProviderAuthStatuses(LOCAL_HOST);
  assert.equal((await service.readAgyLogin(LOCAL_HOST, "")).antigravity.verificationRequired, true);
  email = "other@example.test";
  assert.equal((await service.readAgyLogin(LOCAL_HOST, "")).antigravity.verificationRequired, undefined);
});

test("Antigravity checks profiles alongside the default and isolates verification errors", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-agy-usage-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const root of [home, path.join(home, ".agy-profiles", "second")]) {
    const dir = path.join(root, ".gemini", "antigravity-cli");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "antigravity-oauth-token"), '{"token":"test-only"}');
  }
  const result = spawnSync(pythonExecutable(), ["-"], {
    input: `
import base64, json, subprocess, sys, threading
sys.argv.append(base64.urlsafe_b64encode(json.dumps({
    "providers": ["antigravity"], "agyExe": sys.executable,
}).encode()).decode())
started = threading.Barrier(2, timeout=3)
def fake_run(argv, **kwargs):
    started.wait()
    if kwargs.get("env"):
        return subprocess.CompletedProcess(argv, 1, "", "Verify your account\\nhttps://example.org/?private=1")
    return subprocess.CompletedProcess(argv, 0, "Gemini\\t5h\\t91%", "")
subprocess.run = fake_run
${PROVIDER_AUTH_PROBE_PY}
`,
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, PYTHONIOENCODING: "utf-8" },
  });
  assert.equal(result.status, 0, result.stderr);
  const { antigravity } = JSON.parse(result.stdout);
  assert.equal(antigravity.quota.primary.usedPercent, 9);
  assert.equal(antigravity.profiles[0].profile, "second");
  assert.equal(antigravity.profiles[0].loggedIn, true);
  assert.equal(antigravity.profiles[0].verificationRequired, true);
  assert.match(antigravity.profiles[0].quotaError, /验证/);
  assert.doesNotMatch(result.stdout, /private=1|test-only/);
});

test("Claude /usage parser handles year-qualified reset dates and preserves real CLAUDE_CONFIG_DIR for atomic OAuth refresh persistence", { skip: process.platform === "win32" }, async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-claude-real-config-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const claudeDir = path.join(home, ".claude");
  const projectsDir = path.join(claudeDir, "projects");
  await mkdir(projectsDir, { recursive: true });
  await writeFile(path.join(projectsDir, "session.jsonl"), "transcript\n");
  await writeFile(path.join(claudeDir, "settings.json"), '{"model":"opus"}');
  const credFile = path.join(claudeDir, ".credentials.json");
  await writeFile(credFile, JSON.stringify({
    claudeAiOauth: { accessToken: "old-access", refreshToken: "old-refresh", expiresAt: 1 },
  }), { mode: 0o600 });

  const markerFile = path.join(home, "seen-config-dir.txt");
  const pyHelper = path.join(home, "fake_claude.py");
  const usageText = [
    "You are currently using your subscription to power your Claude Code usage",
    "",
    "Current week (all models): 72% used · day 2 of 7 · resets Jan 3, 2027, 6pm (UTC)",
    "Current week (Fable): 3% used · resets Jan 3, 2027, 6pm (UTC)",
  ].join("\n");
  await writeFile(pyHelper, [
    "import json, os, pathlib, sys",
    "args = sys.argv[1:]",
    "if 'auth' in args and 'status' in args:",
    '    print(json.dumps({"loggedIn": True, "email": "dev@example.com", "authMethod": "claude.ai", "subscriptionType": "max", "planTier": "max_20x"}))',
    "elif '/usage' in args:",
    '    cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR", "")',
    '    effective_dir = pathlib.Path(cfg_dir) if cfg_dir else (pathlib.Path.home() / ".claude")',
    '    # Simulate Claude Code atomic temp+rename OAuth token rotation during /usage',
    '    tmp_cred = effective_dir / ".credentials.json.tmp"',
    '    tmp_cred.write_text(json.dumps({"claudeAiOauth": {"accessToken": "rotated-access", "refreshToken": "rotated-refresh", "expiresAt": 9999999999999}}))',
    '    os.replace(tmp_cred, effective_dir / ".credentials.json")',
    `    pathlib.Path(${JSON.stringify(markerFile)}).write_text(json.dumps({"cfgDir": cfg_dir}))`,
    `    print(json.dumps({"is_error": False, "result": ${JSON.stringify(usageText)}}))`,
  ].join("\n"));
  const claudeExe = path.join(home, "fake-claude");
  await writeFile(claudeExe, `#!/bin/sh\nexec "${pythonExecutable()}" "${pyHelper}" "$@"\n`);
  await chmod(claudeExe, 0o755);

  const service = createAccountQuotaService({
    providerSettings: (p) => (p === "claude" ? { executable: claudeExe } : { executable: "/nonexistent/agy" }),
    localPython: async (script, args) => {
      const res = spawnSync(pythonExecutable(), ["-", ...args], {
        input: script,
        encoding: "utf8",
        env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: "", PYTHONIOENCODING: "utf-8" },
      });
      return { code: res.status ?? 1, stdout: res.stdout || "", stderr: res.stderr || "" };
    },
  });

  const status = await service.readProviderAuthStatuses(LOCAL_HOST, { force: true });
  assert.equal(status.claude?.quotaError, null);
  assert.equal(status.claude?.quota?.primary, null);
  assert.equal(status.claude?.quota?.secondary?.usedPercent, 72);
  assert.equal(status.claude?.quota?.secondary?.remainingPercent, 28);
  assert.equal(status.claude?.quota?.secondary?.resetsAt, Math.floor(Date.UTC(2027, 0, 3, 18, 0, 0) / 1000));
  assert.equal(status.claude?.quota?.groups?.length, 2);
  assert.equal(status.claude?.quota?.groups?.[1]?.name, "Fable");
  assert.equal(status.claude?.quota?.groups?.[1]?.secondary?.usedPercent, 3);
  assert.equal(status.claude?.quota?.groups?.[1]?.secondary?.resetsAt, Math.floor(Date.UTC(2027, 0, 3, 18, 0, 0) / 1000));

  const seen = JSON.parse(await readFile(markerFile, "utf8"));
  assert.equal(seen.cfgDir, "", "must not override CLAUDE_CONFIG_DIR with a disposable symlink overlay");
  const persisted = JSON.parse(await readFile(credFile, "utf8"));
  assert.equal(
    persisted.claudeAiOauth?.refreshToken,
    "rotated-refresh",
    "atomic OAuth token rotation during /usage must persist to real ~/.claude/.credentials.json",
  );
});
