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

  const builtInSafety = classifyClaudeError({
    message:
      "Permission for this command was denied by a built-in Claude Code safety check, not by the user.",
  });
  assert.equal(builtInSafety.code, CLAUDE_ERROR_CODES.CLASSIFIER_BLOCKED);

  const hookBlocked = classifyClaudeError({
    message:
      "PreToolUse:Bash hook error: [python3 guard.py]: BLOCKED by guard-sensitive-egress",
  });
  assert.equal(hookBlocked.code, CLAUDE_ERROR_CODES.CLASSIFIER_BLOCKED);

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

test("Claude harness audit regressions: overageStatus=rejected with status=allowed never triggers rate_limit spam or fails succeeded turns", async (t) => {
  const realHealthyRateLimit = {
    status: "allowed",
    resetsAt: 1796134200,
    rateLimitType: "five_hour",
    overageStatus: "rejected",
    overageDisabledReason: "org_level_disabled",
    isUsingOverage: false,
    unifiedWindows: {
      five_hour: { utilization: 0.03, resetsAt: 1796134200, status: "allowed" },
      seven_day: { utilization: 0.02, resetsAt: 1796580000, status: "allowed" },
    },
  };

  // P0-3: unrelated network error with healthy rateLimit (overageStatus=rejected) must NOT become RATE_LIMIT
  const netErr = classifyClaudeError({
    message: "ECONNRESET",
    rateLimitInfo: realHealthyRateLimit,
  });
  assert.notEqual(netErr.code, CLAUDE_ERROR_CODES.RATE_LIMIT);
  assert.equal(netErr.code, CLAUDE_ERROR_CODES.EXECUTION_ERROR);

  // P0-5: normal prose on error_max_turns mentioning "unauthorized" / "proxy" / "403" must NOT become AUTH/RISK error
  const maxTurnsProse = parseCliResult("claude", {
    status: "completed",
    code: 0,
    stdout: JSON.stringify({
      type: "result",
      subtype: "error_max_turns",
      is_error: false,
      result: "I checked the proxy logs for 403 unauthorized errors and will finish next turn.",
      session_id: "sess-mt",
    }),
    stderr: "",
  });
  assert.equal(maxTurnsProse.errorCode, CLAUDE_ERROR_CODES.EXECUTION_ERROR);
  assert.match(maxTurnsProse.error, /error_max_turns/);

  // P0-1, P0-2, P1-1, P1-5, P1-6: replay live frames through claude-interactive.py frame()
  const scriptPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
    "../bridge/providers/claude-interactive.py",
  );
  const harness = `
import json, pathlib, sys, types
sys.modules.setdefault("fcntl", types.SimpleNamespace(flock=lambda *a, **k: None, LOCK_EX=2, LOCK_UN=8))
src = pathlib.Path(${JSON.stringify(scriptPath)}).read_text(encoding="utf-8")
prefix = src.split('\\nargs = [config["executable"]')[0]
head = prefix.split('root = Path.home()')[0]
marker = 'state = {"status": "running"'
tail = marker + prefix.split(marker, 1)[1]
ns = {"config": {"resumeSessionId": None}, "sys": sys}
exec(head + "\\n" + tail, ns)
ns["send"] = lambda v: None

# 1. Healthy rate_limit_event with overageStatus=rejected (repeated twice between tool calls)
rl = json.loads(${JSON.stringify(JSON.stringify(realHealthyRateLimit))})
ns["frame"]({"type": "rate_limit_event", "rate_limit_info": rl})
ns["frame"]({"type": "rate_limit_event", "rate_limit_info": rl})
# 1b. Primary rejected while isUsingOverage=True emits overage notice, NOT rate_limit rejection
ns["frame"]({"type": "rate_limit_event", "rate_limit_info": {"status": "rejected", "isUsingOverage": True, "overageStatus": "allowed", "rateLimitType": "five_hour"}})
# 1c. allowed_warning with utilization nested in unifiedWindows
ns["frame"]({"type": "rate_limit_event", "rate_limit_info": {"status": "allowed_warning", "unifiedWindows": {"five_hour": {"utilization": 0.85}}}})
# 1d. Back to allowed clears any rejection
ns["frame"]({"type": "rate_limit_event", "rate_limit_info": rl})
# 2. Non-error <synthetic> placeholder must not fail the turn
ns["frame"]({"type": "assistant", "message": {"role": "assistant", "model": "<synthetic>", "content": [{"type": "text", "text": "No response requested."}]}})
# 3. Background local_bash task_notification must not fabricate a subagent
ns["frame"]({"type": "system", "subtype": "task_notification", "task_id": "bash-bg-1", "status": "completed", "summary": "done"})
# 4. Killed agent task_updated empties inflight and marks stopped
ns["frame"]({"type": "system", "subtype": "task_started", "task_id": "agent-t1", "task_type": "local_agent", "description": "worker"})
ns["frame"]({"type": "system", "subtype": "task_updated", "task_id": "agent-t1", "patch": {"status": "killed"}})
# 5. Normal assistant reply + succeeded result (with non-fatal permission_denials)
ns["frame"]({"type": "assistant", "message": {"role": "assistant", "model": "claude-opus-5-5", "content": [{"type": "text", "text": "All checks passed."}]}})
ns["frame"]({"type": "result", "subtype": "success", "is_error": False, "result": "All checks passed.", "permission_denials": [{"tool_name": "WebFetch", "tool_use_id": "tu-1"}]})

rl_notices = [e for e in ns["state"]["events"] if e.get("kind") == "system_notice" and e.get("subtype") == "rate_limit"]
warn_notices = [e for e in ns["state"]["events"] if e.get("kind") == "system_notice" and e.get("subtype") == "rate_limit_warning"]
perm_notices = [e for e in ns["state"]["events"] if e.get("kind") == "system_notice" and e.get("subtype") == "permission_denial"]
print(json.dumps({
    "turn_failed": ns["turn_failed"],
    "errorCode": ns["state"].get("errorCode"),
    "text": ns["state"].get("text"),
    "rl_notices": len(rl_notices),
    "warn_text": warn_notices[0]["text"] if warn_notices else "",
    "perm_notices": len(perm_notices),
    "subagent_ids": list(ns["subagents"].keys()),
    "agent_t1_status": ns["subagents"]["agent-t1"]["status"],
    "inflight": list(ns["inflight"]),
}))
`;
  const pyRes = spawnSync(pythonExecutable(), ["-c", harness], {
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    encoding: "utf8",
  });
  assert.equal(pyRes.status, 0, pyRes.stderr);
  const out = JSON.parse(pyRes.stdout.trim());
  assert.equal(out.turn_failed, false);
  assert.equal(out.errorCode, null);
  assert.equal(out.text, "All checks passed.");
  assert.equal(out.rl_notices, 0, "overageStatus=rejected with status=allowed must emit 0 rate_limit notices");
  assert.match(out.warn_text, /85%/, "allowed_warning reads utilization from unifiedWindows");
  assert.equal(out.perm_notices, 1, "non-fatal permission_denials on succeeded turn emit notice without failing turn");
  assert.deepEqual(out.subagent_ids, ["agent-t1"], "background bash notification must not create a phantom subagent");
  assert.equal(out.agent_t1_status, "stopped");
  assert.deepEqual(out.inflight, []);

  // P1-1 & P1-3: probe.py drops recovered system/api_error retry rows and ignores non-error <synthetic> placeholders
  const home = await mkdtemp(path.join(tmpdir(), "scope-claude-recovered-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const projDir = path.join(home, ".claude", "projects", "demo");
  await mkdir(projDir, { recursive: true });
  const histPath = path.join(projDir, "sess-ok.jsonl");
  const histRows = [
    { type: "user", sessionId: "sess-ok", timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Hi" } },
    { type: "system", subtype: "api_error", timestamp: "2026-12-01T10:00:01Z", retryAttempt: 1, maxRetries: 5, error: { message: "API Error: 529 overloaded_error" } },
    { type: "assistant", sessionId: "sess-ok", timestamp: "2026-12-01T10:00:02Z", message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] } },
    { type: "assistant", sessionId: "sess-ok", timestamp: "2026-12-01T10:00:03Z", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Recovered answer!" }] } },
  ];
  await writeFile(histPath, histRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  const probeScript = await readFile(new URL("../bridge/session-catalog/probe.py", import.meta.url), "utf8");
  const pRes = spawnSync(
    pythonExecutable(),
    ["-", Buffer.from(JSON.stringify({ operation: "dialogue", provider: "claude", path: histPath })).toString("base64url")],
    { input: probeScript, env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, ".claude"), PYTHONIOENCODING: "utf-8" }, encoding: "utf8" },
  );
  assert.equal(pRes.status, 0, pRes.stderr);
  const dlg = JSON.parse(pRes.stdout);
  assert.equal(dlg.messages.filter((m) => m.role === "error").length, 0, "recovered retry & non-error <synthetic> must produce 0 error cards");
  assert.equal(dlg.messages.some((m) => m.role === "assistant" && m.text.includes("Recovered answer!")), true);
});

test("session-catalog probe recovers claude-opus-5-5 across large attachments and ignores <synthetic> model", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-claude-model-meta-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const projDir = path.join(home, ".claude", "projects", "demo");
  await mkdir(projDir, { recursive: true });

  // Case 1: assistant model sits in the middle beyond head 24KB and tail 24KB due to large attachment blobs
  const midPath = path.join(projDir, "sess-mid-opus.jsonl");
  const bigAttach = (tag) => ({ type: "attachment", sessionId: "sess-mid-opus", payload: tag + "x".repeat(45_000) });
  const midRows = [
    { type: "user", sessionId: "sess-mid-opus", cwd: "/workspace/demo", message: { role: "user", content: "Check Opus" } },
    bigAttach("head1-"),
    bigAttach("head2-"),
    bigAttach("head3-"),
    { type: "assistant", sessionId: "sess-mid-opus", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Done." }] } },
    bigAttach("tail1-"),
  ];
  await writeFile(midPath, midRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  // Case 2: trailing <synthetic> row must never overwrite real claude-opus-5-5 model
  const synPath = path.join(projDir, "sess-syn-tail.jsonl");
  const synRows = [
    { type: "user", sessionId: "sess-syn-tail", cwd: "/workspace/demo", message: { role: "user", content: "Hi" } },
    { type: "assistant", sessionId: "sess-syn-tail", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "OK" }] } },
    { type: "assistant", sessionId: "sess-syn-tail", message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "Auth error" }] } },
  ];
  await writeFile(synPath, synRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  const probeScript = await readFile(new URL("../bridge/session-catalog/probe.py", import.meta.url), "utf8");
  const res = spawnSync(
    pythonExecutable(),
    ["-", Buffer.from(JSON.stringify({ operation: "list", limit: 20 })).toString("base64url")],
    { input: probeScript, env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, ".claude"), PYTHONIOENCODING: "utf-8" }, encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  const listed = JSON.parse(res.stdout);
  const byId = new Map((listed.entries || []).map((e) => [e.sessionId, e]));
  assert.equal(byId.get("sess-mid-opus")?.model, "claude-opus-5-5");
  assert.equal(byId.get("sess-syn-tail")?.model, "claude-opus-5-5");
});

test("claude-interactive frame() tracks thinking_tokens telemetry, catches merged stream refusal, fatal api_retry 403, and built-in safety tool blocks", () => {
  const scriptPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
    "../bridge/providers/claude-interactive.py",
  );
  const harness = `
import json, pathlib, sys, types
sys.modules.setdefault("fcntl", types.SimpleNamespace(flock=lambda *a, **k: None, LOCK_EX=2, LOCK_UN=8))
src = pathlib.Path(${JSON.stringify(scriptPath)}).read_text(encoding="utf-8")
prefix = src.split('\\nargs = [config["executable"]')[0]
head = prefix.split('root = Path.home()')[0]
marker = 'state = {"status": "running"'
tail = marker + prefix.split(marker, 1)[1]

def make_ns():
    ns = {"config": {"resumeSessionId": None, "prompt": "audit"}, "sys": sys}
    exec(head + "\\n" + tail, ns)
    ns["send"] = lambda v: None
    return ns

# Case 1: thinking_tokens + thinking_delta advance live activity telemetry without waiting for text
ns1 = make_ns()
ns1["frame"]({"type": "control_response", "response": {"request_id": "scope-init", "subtype": "success", "response": {"commands": []}}})
ns1["frame"]({"type": "stream_event", "event": {"type": "message_start"}})
ns1["frame"]({"type": "stream_event", "event": {"type": "content_block_start", "content_block": {"type": "thinking"}}})
ns1["frame"]({"type": "system", "subtype": "thinking_tokens", "tokens": 420})
ns1["frame"]({"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "thinking_delta", "thinking": "checking invariants"}}})

# Case 2: stream_event refusal followed by result WITHOUT stop_reason still fails turn with claude_policy_refusal
ns2 = make_ns()
ns2["frame"]({"type": "stream_event", "event": {"type": "message_delta", "delta": {"stop_reason": "refusal", "stop_details": {"type": "refusal", "category": "cyber"}}}})
ns2["frame"]({"type": "result", "subtype": "success", "is_error": False, "result": ""})

# Case 3: mid-turn api_retry HTTP 403 immediately records fatalApiError + safety_blocked phase
ns3 = make_ns()
ns3["frame"]({"type": "system", "subtype": "api_retry", "retryAttempt": 1, "maxRetries": 5, "error_status": 403, "error": "Request not allowed"})

# Case 4: built-in Claude Code safety check in tool_result is recorded in activity.safetyBlocks + unrecovered classifier denial fails result
ns4 = make_ns()
ns4["frame"]({"type": "assistant", "message": {"role": "assistant", "content": [{"type": "tool_use", "id": "tu-s1", "name": "Bash", "input": {"command": "rm -rf /tmp/x"}}]}})
ns4["frame"]({"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu-s1", "is_error": True, "content": "Permission for this command was denied by a built-in Claude Code safety check, not by the user."}]}})
ns4["frame"]({"type": "result", "subtype": "success", "is_error": False, "result": "", "permission_denials": [{"tool_name": "Bash", "reason": "Blocked by auto mode classifier"}]})

print(json.dumps({
    "c1_phase": ns1["state"]["activity"]["phase"],
    "c1_init": bool(ns1["state"]["activity"]["initializedAt"]),
    "c1_first": bool(ns1["state"]["activity"]["firstApiEventAt"]),
    "c1_toks": ns1["state"]["activity"]["thinkingTokens"],
    "c1_chars": ns1["state"]["activity"]["thinkingChars"],
    "c2_failed": ns2["turn_failed"],
    "c2_code": ns2["state"].get("errorCode"),
    "c3_phase": ns3["state"]["activity"]["phase"],
    "c3_fatal": ns3["state"]["activity"]["fatalApiError"]["code"],
    "c4_blocks": len(ns4["state"]["activity"]["safetyBlocks"]),
    "c4_failed": ns4["turn_failed"],
    "c4_code": ns4["state"].get("errorCode"),
    "c4_open": ns4["state"]["activity"]["activeToolCount"],
}))
`;
  const res = spawnSync(pythonExecutable(), ["-c", harness], {
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout.trim());
  assert.equal(out.c1_phase, "thinking");
  assert.equal(out.c1_init, true);
  assert.equal(out.c1_first, true);
  assert.equal(out.c1_toks, 420);
  assert.equal(out.c1_chars, "checking invariants".length);
  assert.equal(out.c2_failed, true);
  assert.equal(out.c2_code, CLAUDE_ERROR_CODES.POLICY_REFUSAL);
  assert.equal(out.c3_phase, "safety_blocked");
  assert.equal(out.c3_fatal, CLAUDE_ERROR_CODES.RISK_CONTROL);
  assert.equal(out.c4_blocks >= 1, true);
  assert.equal(out.c4_failed, true);
  assert.equal(out.c4_code, CLAUDE_ERROR_CODES.CLASSIFIER_BLOCKED);
  assert.equal(out.c4_open, 0);
});
