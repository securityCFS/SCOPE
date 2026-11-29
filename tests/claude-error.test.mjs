import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  classifyClaudeError,
  CLAUDE_ERROR_CODES,
  isDuplicateErrorText,
} from "../lib/claude-error.js";
import { historyContainsTurn, visibleSpoolTurns } from "../lib/native-history.js";
import { parseCliResult } from "../bridge/providers/cli-command.mjs";
import { CliConversations } from "../bridge/providers/conversations.mjs";
import { NativeModels } from "../bridge/providers/native-models.mjs";
import { createAccountQuotaService } from "../bridge/account-quotas.mjs";
import { pythonExecutable } from "../bridge/local/python-probe.mjs";
import { LOCAL_HOST } from "../lib/execution-host.js";

test("classifyClaudeError distinguishes risk control, account restrictions, policy refusals, auth, rate limit, billing, classifier, and overloaded", () => {
  const restricted = classifyClaudeError({
    message: "API Error: 400 Your account can't receive replies from Claude right now.",
  });
  assert.equal(restricted.code, CLAUDE_ERROR_CODES.ACCOUNT_RESTRICTED);
  assert.equal(restricted.severity, "danger");
  assert.equal(restricted.fatalForQueue, true);

  const risk403 = classifyClaudeError({
    message: 'API Error: 403 {"error":{"type":"forbidden","message":"Request not allowed"}}',
  });
  assert.equal(risk403.code, CLAUDE_ERROR_CODES.RISK_CONTROL);
  assert.equal(risk403.httpStatus, 403);
  assert.equal(risk403.fatalForQueue, true);
  assert.match(risk403.titleZh, /HTTP 403/);

  const wafHtml = classifyClaudeError({
    stderr: "<html><title>Attention Required! | Cloudflare</title></html>",
  });
  assert.equal(wafHtml.code, CLAUDE_ERROR_CODES.RISK_CONTROL);

  const refusal200 = classifyClaudeError({
    stopReason: "refusal",
    stopDetails: {
      type: "refusal",
      category: "cyber",
      explanation: "Blocked by safety classifier",
    },
  });
  assert.equal(refusal200.code, CLAUDE_ERROR_CODES.POLICY_REFUSAL);
  assert.equal(refusal200.severity, "warning");
  assert.equal(refusal200.stopCategory, "cyber");
  assert.match(refusal200.titleZh, /cyber/);
  assert.match(refusal200.rawDetail, /Blocked by safety classifier/);

  const auth401 = classifyClaudeError({
    apiError: "authentication_failed",
    message: "API Error: 401 Invalid bearer token",
  });
  assert.equal(auth401.code, CLAUDE_ERROR_CODES.AUTH_ERROR);
  assert.equal(auth401.httpStatus, 401);

  const rateLimit = classifyClaudeError({
    rateLimitInfo: {
      status: "rejected",
      rateLimitType: "five_hour",
      resetsAt: 1796000000,
    },
    message: "You've hit your limit",
  });
  assert.equal(rateLimit.code, CLAUDE_ERROR_CODES.RATE_LIMIT);
  assert.equal(rateLimit.resetAt, 1796000000);
  assert.match(rateLimit.titleZh, /预计重置/);

  const billing = classifyClaudeError({
    apiError: "billing_error",
    message: "Your credit balance is too low to access the Anthropic API.",
  });
  assert.equal(billing.code, CLAUDE_ERROR_CODES.BILLING_ERROR);

  const classifier = classifyClaudeError({
    permissionDenials: [
      { tool_name: "Bash", reason: "Blocked by auto mode classifier: judged this action dangerous" },
    ],
  });
  assert.equal(classifier.code, CLAUDE_ERROR_CODES.CLASSIFIER_BLOCKED);

  const normalPerm = classifyClaudeError({
    permissionDenials: [{ tool_name: "Write", reason: "User approval required" }],
  });
  assert.equal(normalPerm.code, CLAUDE_ERROR_CODES.PERMISSION_REQUIRED);

  const overloaded = classifyClaudeError({
    message: "API Error: 529 overloaded_error",
  });
  assert.equal(overloaded.code, CLAUDE_ERROR_CODES.OVERLOADED);
  assert.equal(overloaded.retryable, true);

  const contextLimit = classifyClaudeError({
    apiError: "max_output_tokens",
    message: "prompt is too long",
  });
  assert.equal(contextLimit.code, CLAUDE_ERROR_CODES.CONTEXT_LIMIT);

  const maxTurns = classifyClaudeError({
    subtype: "error_max_turns",
  });
  assert.equal(maxTurns.code, CLAUDE_ERROR_CODES.EXECUTION_ERROR);
  assert.match(maxTurns.titleZh, /error_max_turns/);

  assert.equal(
    isDuplicateErrorText(
      'API Error: 403 {"error":{"type":"forbidden","message":"Request not allowed"}}',
      "触发 Claude 风控或访问拦截 (HTTP 403)",
      'API Error: 403 {"error":{"type":"forbidden","message":"Request not allowed"}}',
    ),
    true,
  );
  assert.equal(
    isDuplicateErrorText("Normal partial work summary", "触发风控", "API Error: 403"),
    false,
  );
});

test("parseCliResult classifies Claude risk control, HTTP 200 refusal, classifier blocks, and non-JSON 403 stdout/stderr", () => {
  const riskJson = parseCliResult("claude", {
    status: "failed",
    code: 1,
    stdout: JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      session_id: "sess-403",
      result: 'API Error: 403 {"error":{"type":"forbidden","message":"Request not allowed"}}',
    }),
    stderr: "",
  });
  assert.equal(riskJson.status, "failed");
  assert.equal(riskJson.errorCode, CLAUDE_ERROR_CODES.RISK_CONTROL);
  assert.equal(riskJson.sessionId, "sess-403");
  assert.match(riskJson.error, /Request not allowed/);

  const refusalJson = parseCliResult("claude", {
    status: "completed",
    code: 0,
    stdout: JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "cyber", explanation: "Policy stop" },
      session_id: "sess-refusal",
      result: "",
    }),
    stderr: "",
  });
  assert.equal(refusalJson.status, "failed");
  assert.equal(refusalJson.errorCode, CLAUDE_ERROR_CODES.POLICY_REFUSAL);
  assert.match(refusalJson.error, /cyber/);

  const wafPlain = parseCliResult("claude", {
    status: "failed",
    code: 1,
    stdout: "<html><title>Attention Required! | Cloudflare</title></html>",
    stderr: "HTTP 403 Forbidden",
  });
  assert.equal(wafPlain.status, "failed");
  assert.equal(wafPlain.errorCode, CLAUDE_ERROR_CODES.RISK_CONTROL);
  assert.match(wafPlain.errorDetail, /Cloudflare/);

  const classifierJson = parseCliResult("claude", {
    status: "completed",
    code: 0,
    stdout: JSON.stringify({
      type: "result",
      is_error: false,
      result: "Stopped before running command",
      permission_denials: [
        { tool_name: "Bash", reason: "Blocked by auto mode classifier" },
      ],
    }),
    stderr: "",
  });
  assert.equal(classifierJson.status, "failed");
  assert.equal(classifierJson.errorCode, CLAUDE_ERROR_CODES.CLASSIFIER_BLOCKED);
});

test("CliConversations persists errorCode, errorDetail, and rateLimit metadata across poll", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "scope-claude-err-conv-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const client = await new CliConversations({
    filename: path.join(dir, "sessions.json"),
    hosts: () => [{ alias: "test-host", reachable: true }],
    settings: () => ({ executable: "claude" }),
    catalog: { get: () => null, refresh: async () => {} },
    adapter: {
      launch: async () => {},
      poll: async () => ({
        status: "failed",
        sessionId: "claude-sid-1",
        text: "",
        error: "触发 Claude 风控或访问拦截 (HTTP 403)",
        errorCode: CLAUDE_ERROR_CODES.RISK_CONTROL,
        errorDetail: 'API Error: 403 {"error":{"type":"forbidden","message":"Request not allowed"}}',
        rateLimit: { status: "rejected", rateLimitType: "five_hour" },
        events: [],
      }),
    },
  }).load();

  const created = await client.send({
    host: "test-host",
    cwd: "/workspace",
    provider: "claude",
    prompt: "hello",
  });
  const afterPoll = await client.read(created.key);
  assert.equal(afterPoll.status, "failed");
  assert.equal(afterPoll.turns[0].errorCode, CLAUDE_ERROR_CODES.RISK_CONTROL);
  assert.match(afterPoll.turns[0].errorDetail, /Request not allowed/);
  assert.equal(afterPoll.turns[0].rateLimit?.status, "rejected");
});

test("NativeModels surfaces classified Claude 403 risk-control reason on discovery failure", async () => {
  const models = new NativeModels({
    hosts: () => [{ alias: "gpu-a", reachable: true }],
    settings: () => ({ executable: "claude" }),
    run: async () => ({
      code: 1,
      stdout: "",
      stderr: 'API Error: 403 {"error":{"type":"forbidden","message":"Request not allowed"}}',
    }),
  });
  await assert.rejects(
    models.list("gpu-a", "claude", true),
    /触发 Claude 风控或访问拦截 \(HTTP 403\)/,
  );
});

test("probe.py classifies Claude JSONL isApiErrorMessage, refusal, and system api_error streaks as role=error", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-claude-hist-err-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const projDir = path.join(home, ".claude", "projects", "demo");
  const subDir = path.join(projDir, "sess-err", "subagents");
  await mkdir(subDir, { recursive: true });
  const parentPath = path.join(projDir, "sess-err.jsonl");

  const rows = [
    {
      type: "user",
      sessionId: "sess-err",
      cwd: "/work",
      timestamp: "2026-11-29T10:00:00Z",
      message: { role: "user", content: "Run check" },
    },
    {
      type: "system",
      subtype: "api_error",
      timestamp: "2026-11-29T10:00:01Z",
      retryAttempt: 1,
      maxRetries: 5,
      error: { message: "API Error: 529 overloaded_error" },
    },
    {
      type: "system",
      subtype: "api_error",
      timestamp: "2026-11-29T10:00:03Z",
      retryAttempt: 2,
      maxRetries: 5,
      error: { message: "API Error: 529 overloaded_error" },
    },
    {
      type: "assistant",
      sessionId: "sess-err",
      timestamp: "2026-11-29T10:00:05Z",
      isApiErrorMessage: true,
      error: "unknown",
      message: {
        role: "assistant",
        model: "<synthetic>",
        content: [
          {
            type: "text",
            text: 'API Error: 403 {"error":{"type":"forbidden","message":"Request not allowed"}}',
          },
        ],
      },
    },
    {
      type: "user",
      sessionId: "sess-err",
      timestamp: "2026-11-29T10:01:00Z",
      message: { role: "user", content: "Second prompt" },
    },
    {
      type: "assistant",
      sessionId: "sess-err",
      timestamp: "2026-11-29T10:01:02Z",
      message: {
        role: "assistant",
        model: "claude-opus-5-5",
        stop_reason: "refusal",
        stop_details: { type: "refusal", category: "cyber", explanation: "Blocked" },
        content: [{ type: "text", text: "I cannot assist with that." }],
      },
    },
  ];
  await writeFile(parentPath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

  const subPath = path.join(subDir, "agent-errsub.jsonl");
  await writeFile(
    subPath,
    [
      {
        type: "user",
        sessionId: "sess-err",
        timestamp: "2026-11-29T10:00:00Z",
        message: { role: "user", content: "Subtask" },
      },
      {
        type: "assistant",
        sessionId: "sess-err",
        timestamp: "2026-11-29T10:00:02Z",
        isApiErrorMessage: true,
        message: {
          role: "assistant",
          model: "<synthetic>",
          content: [{ type: "text", text: "API Error: 403 Request not allowed" }],
        },
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );

  const script = await readFile(
    new URL("../bridge/session-catalog/probe.py", import.meta.url),
    "utf8",
  );
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    PYTHONIOENCODING: "utf-8",
  };
  function runProbe(payload) {
    const res = spawnSync(
      pythonExecutable(),
      ["-", Buffer.from(JSON.stringify(payload)).toString("base64url")],
      { input: script, env, encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  }

  const dialogue = runProbe({
    operation: "dialogue",
    provider: "claude",
    path: parentPath,
  });
  const errors = dialogue.messages.filter((m) => m.role === "error");
  assert.equal(errors.length, 3, "2 retry rows collapse to 1 + 403 api error + refusal");
  assert.equal(errors[0].errorCode, CLAUDE_ERROR_CODES.OVERLOADED);
  assert.match(errors[0].text, /第 2\/5 次重试/);
  assert.equal(errors[1].errorCode, CLAUDE_ERROR_CODES.RISK_CONTROL);
  assert.equal(errors[2].errorCode, CLAUDE_ERROR_CODES.POLICY_REFUSAL);
  assert.equal(errors[2].stopReason, "refusal");
  assert.equal(errors[2].stopDetails?.category, "cyber");

  // Deduplication: once disk history contains that exact failed turn, visibleSpoolTurns hides the duplicate spool copy
  const matchingFailedTurn = {
    id: "turn-1",
    prompt: "Run check",
    status: "failed",
    text: "",
    error: "触发 Claude 风控或访问拦截 (HTTP 403)",
    errorCode: CLAUDE_ERROR_CODES.RISK_CONTROL,
    createdAt: Date.parse("2026-11-29T10:00:00Z"),
  };
  assert.equal(historyContainsTurn(dialogue.messages, matchingFailedTurn), true);
  assert.equal(visibleSpoolTurns(dialogue.messages, [matchingFailedTurn]).length, 0);

  // Subagent workflow also flags isApiErrorMessage as isError: true
  const subWf = runProbe({
    operation: "subagent_workflow",
    provider: "claude",
    path: parentPath,
    subagentId: "agent-errsub",
  });
  const errStep = subWf.steps.find((s) => s.kind === "assistant");
  assert.equal(errStep?.isError, true);
});

test("account-quotas classifies Claude /usage 403 risk-control error instead of blaming API key billing", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-claude-quota-403-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const helper = path.join(home, "fake_claude_403.py");
  await writeFile(
    helper,
    [
      "import json, sys",
      "args = sys.argv[1:]",
      "if args[:2] == ['auth', 'status']:",
      '    print(json.dumps({"loggedIn": True, "authMethod": "claude.ai", "email": "dev@example.com", "subscriptionType": "max"}))',
      "elif '/usage' in args:",
      '    print(json.dumps({"type": "result", "is_error": True, "result": \'API Error: 403 {"error":{"type":"forbidden","message":"Request not allowed"}}\'}))',
    ].join("\n") + "\n",
  );
  let claudeExe;
  if (process.platform === "win32") {
    claudeExe = path.join(home, "fake-claude-403.cmd");
    await writeFile(
      claudeExe,
      `@echo off\r\n"${pythonExecutable()}" "${helper}" %*\r\n`,
    );
  } else {
    claudeExe = path.join(home, "fake-claude-403");
    await writeFile(
      claudeExe,
      `#!/bin/sh\nexec "${pythonExecutable()}" "${helper}" "$@"\n`,
    );
    await chmod(claudeExe, 0o755);
  }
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
    getSnapshot: () => ({ hosts: [{ alias: LOCAL_HOST }] }),
    providerSettings: (p) => ({
      executable: p === "claude" ? claudeExe : "nonexistent-agy",
    }),
    localPython: async (script, args) => {
      const res = spawnSync(pythonExecutable(), ["-", ...args], {
        input: script,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          PYTHONIOENCODING: "utf-8",
        },
      });
      return {
        code: res.status ?? 1,
        stdout: res.stdout || "",
        stderr: res.stderr || "",
      };
    },
  });
  const res = await service.readProviderAuthStatuses(LOCAL_HOST, { force: true });
  assert.match(res.claude?.quotaError || "", /风控拦截 \(403\)/);
});
