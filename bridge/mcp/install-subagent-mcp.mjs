#!/usr/bin/env node
/**
 * Idempotently register/unregister `scope-subagent` MCP server and its
 * cross-model subagent empowerment instructions across Antigravity
 * (default + all ~/.agy-profiles/*), Claude Code, and Codex CLI.
 *
 * Usage:
 *   node bridge/mcp/install-subagent-mcp.mjs --install
 *   node bridge/mcp/install-subagent-mcp.mjs --uninstall
 *   node bridge/mcp/install-subagent-mcp.mjs --status
 *   node bridge/mcp/install-subagent-mcp.mjs --prompts-only
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  removeMarkedBlock,
  upsertMarkedBlock,
} from "../remote-bootstrap/scope-protocol.mjs";

const SERVER_NAME = "scope-subagent";
export const SCOPE_SUBAGENT_PROMPT_BEGIN = "<!-- SCOPE_CROSS_MODEL_SUBAGENTS_BEGIN -->";
export const SCOPE_SUBAGENT_PROMPT_END = "<!-- SCOPE_CROSS_MODEL_SUBAGENTS_END -->";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(scriptDir, "subagent-server.mjs");
const nodeBin = process.execPath;

export function buildSubagentInstructionBlock(client = "generic") {
  const peerLine =
    client === "claude"
      ? "As **Claude Code**, SCOPE empowers you to spawn and coordinate cross-model subagents via the `scope-subagent` MCP server — including **Codex / GPT** (`provider=\"codex\"`), **Antigravity / Gemini** (`provider=\"antigravity\"`), or isolated **Claude Code** workers (`provider=\"claude\"`)."
      : client === "codex"
        ? "As **Codex / GPT**, SCOPE empowers you to spawn and coordinate cross-model subagents via the `scope-subagent` MCP server — including **Claude Code** (`provider=\"claude\"`), **Antigravity / Gemini** (`provider=\"antigravity\"`), or isolated **Codex** workers (`provider=\"codex\"`)."
        : client === "antigravity"
          ? "As **Antigravity / Gemini**, SCOPE empowers you to spawn and coordinate cross-model subagents via the `scope-subagent` MCP server — including **Codex / GPT** (`provider=\"codex\"`), **Claude Code** (`provider=\"claude\"`), or isolated **Antigravity** workers (`provider=\"antigravity\"`, optional `agyProfile`)."
          : "SCOPE empowers you to spawn and coordinate cross-model subagents (`codex`, `claude`, `antigravity`) via the `scope-subagent` MCP server.";

  return [
    SCOPE_SUBAGENT_PROMPT_BEGIN,
    "## SCOPE Cross-Model Subagent Orchestration (`scope-subagent` MCP)",
    "",
    peerLine,
    "",
    "### Available MCP Tools",
    "- `subagent_models(provider?, agyProfile?, host?, refresh?)`: Query exact available model IDs and supported reasoning `effort` levels for `codex`, `claude`, and `antigravity` on this host before choosing a non-default `model` or `effort`.",
    "- `subagent_spawn(provider, role, prompt, isolation=\"readonly\"|\"worktree\"|\"shared\", model?, effort?, agyProfile?, host?, cwd?, verifyStartupSec?)`: Launch a subagent and verify startup execution (for Claude, checks up to 10s by default to catch immediate safety/risk-control blocks or init errors early); returns `subagentId`, `startupVerified`, `health`, `safetyBlocked`, `errorCode`, and `recommendedAction`.",
    "- `subagent_wait(subagentIds, waitMode=\"all\"|\"any\", timeoutSec=90, stallTimeoutSec?, autoCancelStalled=true)`: Waits (capped at 120s per MCP call to prevent client timeouts) until subagents settle, pause in `waiting_permission`, or fail fast on `safety_blocked` / `stalled`; returns summaries, live `activity` (`phase`, `thinkingTokens`, `toolCalls`, `activeToolCount`, `silentSec`), `errorCode`, `recommendedAction`, and worktree diff stats.",
    "- `subagent_status(subagentId)`: Non-blocking progress check.",
    "- `subagent_message(subagentId, message, mode=\"steer\"|\"queue\")`: Send a live mid-turn steering instruction (default `steer`, no queuing) or follow-up message.",
    "- `subagent_approve(subagentId, requestId, decision=\"allow\"|\"deny\"|\"cancel\", optionId?, answers?)`: Review and approve or deny a subagent's pending permission request directly (instead of interrupting the user), then resume `subagent_wait`.",
    "- `subagent_diff(subagentId, action=\"stat\"|\"patch\"|\"apply\"|\"discard\", cleanupWorktree?)`: Inspect, cleanly merge, or discard changes produced by an isolated `worktree` subagent.",
    "- `subagent_cancel(subagentId, cleanupWorktree?)`: Stop a running subagent and optionally clean up its worktree.",
    "",
    "### Isolation, Delegated Approval & Usage Rules",
    "1. **Default to `isolation=\"readonly\"`** for audits, code reviews, second opinions, debugging hypotheses, and research (zero disk clutter).",
    "2. **Use `isolation=\"worktree\"`** whenever a subagent needs to edit code inside a Git repo: SCOPE creates an off-repo Git worktree under `~/.local/state/scope/subagent-worktrees/` so the main project directory stays clean. Review via `subagent_diff(action=\"stat\"|\"patch\")`, then merge (`action=\"apply\", cleanupWorktree=true`) or discard (`action=\"discard\"`). Avoid `isolation=\"shared\"` unless explicitly necessary.",
    "3. **Delegated Approval Authority**: You (the parent agent) are empowered to review and approve/deny your subagents' permission prompts via `subagent_approve` whenever `subagent_wait` returns `status=\"waiting_permission\"`. Autonomously approve routine, in-scope file reads, searches, test commands, and edits inside an isolated `worktree`, then call `subagent_wait` again so the user is not interrupted unnecessarily. Deny or escalate to the user ONLY if the action is destructive (`rm -rf`, force-push, dropping data), escapes the repo/worktree scope, accesses secrets/credentials, or requires a genuine product decision.",
    "4. **Execution Liveness & Claude Safety-Block Guard**: Always inspect `startupVerified`, `health`, `safetyBlocked`, `errorCode`, `activity`, and `recommendedAction` returned by `subagent_spawn`, `subagent_wait`, and `subagent_status`. If `safetyBlocked` is `true` or `health` is `\"safety_blocked\"` / `\"stalled\"` (or `status === \"failed\"` with `claude_policy_refusal`, `claude_risk_control`, `claude_classifier_blocked`, `claude_auth_error`, or `subagent_silent_stall`), **DO NOT keep polling or blindly re-spawning the same prompt**: immediately rephrase/narrow the task, lower `effort` (e.g. `high` instead of `max`), fall back to `codex` or `antigravity`, or complete the check yourself. If `subagent_wait` returns `timedOut: true` while `health` is `\"thinking\"` / `\"running_tool\"` / `\"streaming\"` with advancing `activity`, the worker is alive and you may call `subagent_wait` again (keep `timeoutSec <= 120`).",
    "5. **When to delegate**: Use cross-model subagents when the user asks to invoke/consult another model, for independent cross-model verification/review, or to parallelize distinct specialist workstreams. Do not spawn cross-model subagents for trivial single-step reads.",
    "6. **Visibility & Guardrails**: Child sessions are automatically hidden from SCOPE's main sidebar and nested into the parent conversation's inline subagent cards and Subagent Drawer. Guardrails enforce max nesting depth `2` and max `4` concurrent cross-model subagents per parent session.",
    "",
    "### Tiered Peer Agent Coordination (`peer_list`, `peer_peek`, `peer_ask`, `peer_reply`)",
    "When you need to check whether another Agent session already owns a task, file, branch, GPU, or experiment — or exchange findings across active sessions (Claude Code, Codex, Antigravity) — use SCOPE's tiered peer tools (governed by Settings → General → Peer Agent Coordination):",
    "- `peer_list(tier?, host?, provider?, cwd?, limit?)`: Discover accessible peers across 3 tiers: `same_cwd` (running, resident, or recently active idle sessions in the same directory — supports waking idle peers when enabled), `cross_cwd_running` (currently running peers in other directories on this host), and `cross_host_running` (currently running peers on other online hosts).",
    "- `peer_peek(peerIds, query?)`: **Zero-disturbance read-only check** (0 token cost, never wakes idle sessions or interrupts running turns). **Always call `peer_peek` first** to see what a peer is working on before sending an active question.",
    "- `peer_ask(question, peerIds?, broadcast=\"same_cwd\"|\"alive\"|\"all_allowed\", delivery=\"steer\"|\"queue\", waitSec=45)`: Send a concise coordination question to specific peers or broadcast to eligible peers (defaults to `steer` for immediate mid-turn delivery without queuing). Idle peers are only woken in `same_cwd` when enabled; cross-cwd and cross-host tiers only contact running peers. Respects cycle detection and cascade hop limits.",
    "- `peer_reply(inquiryId, answer)`: Whenever you receive an incoming `[SCOPE 跨会话协调询问 · inquiryId=...]` message from another peer Agent, answer briefly and accurately based on your current context (do NOT modify code or hijack your current task) and prefer calling `peer_reply(inquiryId, answer)` immediately so the caller receives your response without delay.",
    "",
    "### Calendar & Autonomous Scheduling (`schedule_list`, `schedule_create`, `schedule_update`, `schedule_pause`, `schedule_resume`, `schedule_run`, `schedule_delete`)",
    "When the user asks to schedule recurring checks, delayed follow-ups, daily summaries, or autonomous periodic tasks in SCOPE's Calendar:",
    "- `schedule_list(category?, status?, host?, includeDisabled?)`: List existing schedules and summary counters.",
    "- `schedule_create(title, prompt, scheduleType=\"once\"|\"cron\"|\"interval\", runAt?, cronExpr?, intervalMinutes?, timezone?, category?, host?, cwd?, provider?, maxRunsPerDay?, overlapPolicy?)`: Create a calendar task (auto-tagged `category=\"autonomous\"` with your parent session origin). Always set a sensible `maxRunsPerDay` guardrail and `overlapPolicy=\"skip\"` for recurring checks.",
    "- `schedule_update(scheduleId, ...)` / `schedule_pause(scheduleId)` / `schedule_resume(scheduleId)` / `schedule_run(scheduleId, force?)` / `schedule_delete(scheduleId)`: Manage or immediately run existing calendar schedules.",
    SCOPE_SUBAGENT_PROMPT_END,
  ].join("\n");
}

function canonicalTarget(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    try {
      return path.join(realpathSync(path.dirname(filePath)), path.basename(filePath));
    } catch {
      return path.resolve(filePath);
    }
  }
}

export function discoverInstructionTargets(homeDir = os.homedir()) {
  const targets = [
    { target: "codex (AGENTS.md)", client: "codex", file: path.join(homeDir, ".codex", "AGENTS.md") },
    { target: "claude (CLAUDE.md)", client: "claude", file: path.join(homeDir, ".claude", "CLAUDE.md") },
    {
      target: "antigravity (default GEMINI.md)",
      client: "antigravity",
      file: path.join(homeDir, ".gemini", "config", "GEMINI.md"),
    },
  ];

  const legacyGemini = path.join(homeDir, ".gemini", "GEMINI.md");
  try {
    if (existsSync(legacyGemini) && !lstatSync(legacyGemini).isSymbolicLink()) {
      targets.push({
        target: "antigravity (legacy GEMINI.md)",
        client: "antigravity",
        file: legacyGemini,
      });
    }
  } catch {
    /* ignore */
  }

  const agyProfilesDir = path.join(homeDir, ".agy-profiles");
  if (existsSync(agyProfilesDir)) {
    for (const entry of readdirSync(agyProfilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(entry.name)) continue;
      targets.push({
        target: `antigravity (${entry.name} GEMINI.md)`,
        client: "antigravity",
        file: path.join(agyProfilesDir, entry.name, ".gemini", "config", "GEMINI.md"),
      });
    }
  }

  const codexProfilesDir = path.join(homeDir, ".codex", "scope-auth-profiles");
  if (existsSync(codexProfilesDir)) {
    for (const entry of readdirSync(codexProfilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const sub of ["home", "scope-home"]) {
        const subDir = path.join(codexProfilesDir, entry.name, sub);
        if (existsSync(path.join(subDir, "config.toml"))) {
          targets.push({
            target: `codex (${entry.name}/${sub} AGENTS.md)`,
            client: "codex",
            file: path.join(subDir, "AGENTS.md"),
          });
        }
      }
    }
  }

  const seen = new Set();
  return targets.filter((item) => {
    const key = canonicalTarget(item.file);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function syncSubagentInstructions({ homeDir = os.homedir(), mode = "install" } = {}) {
  const targets = discoverInstructionTargets(homeDir);
  const results = [];

  for (const item of targets) {
    const exists = existsSync(item.file);
    const current = exists ? readFileSync(item.file, "utf8") : "";
    const hasBlock =
      current.includes(SCOPE_SUBAGENT_PROMPT_BEGIN) &&
      current.includes(SCOPE_SUBAGENT_PROMPT_END);

    if (mode === "status") {
      results.push({
        target: item.target,
        path: item.file,
        ok: true,
        configured: hasBlock,
      });
      continue;
    }

    if (mode === "uninstall") {
      if (exists && hasBlock) {
        const cleaned = removeMarkedBlock(
          current,
          SCOPE_SUBAGENT_PROMPT_BEGIN,
          SCOPE_SUBAGENT_PROMPT_END,
        );
        writeFileSync(item.file, cleaned, "utf8");
      }
      results.push({
        target: item.target,
        path: item.file,
        ok: true,
        removed: Boolean(exists && hasBlock),
      });
      continue;
    }

    mkdirSync(path.dirname(item.file), { recursive: true, mode: 0o700 });
    const block = buildSubagentInstructionBlock(item.client);
    const updated = upsertMarkedBlock(
      current,
      SCOPE_SUBAGENT_PROMPT_BEGIN,
      SCOPE_SUBAGENT_PROMPT_END,
      block,
    );
    writeFileSync(item.file, updated, "utf8");
    results.push({
      target: item.target,
      path: item.file,
      ok: true,
      configured: true,
      action: hasBlock ? "updated" : "added",
    });
  }

  return results;
}

function run(cmd, args, env = process.env) {
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    env,
    timeout: 15_000,
    windowsHide: true,
  });
  return {
    ok: res.status === 0,
    code: res.status ?? 1,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
    missing: res.error?.code === "ENOENT",
  };
}

function agyProfileHomes() {
  const home = os.homedir();
  const list = [{ name: "default", env: { ...process.env } }];
  const profilesDir = path.join(home, ".agy-profiles");
  if (existsSync(profilesDir)) {
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(entry.name)) continue;
      const pHome = path.join(profilesDir, entry.name);
      const env = { ...process.env };
      delete env.DBUS_SESSION_BUS_ADDRESS;
      delete env.ANTIGRAVITY_APP_DATA_DIR;
      delete env.ANTIGRAVITY_AGENTAPI_EXE;
      delete env.ANTIGRAVITY_SOURCE_METADATA;
      env.HOME = pHome;
      env.XDG_CONFIG_HOME = path.join(pHome, ".config");
      env.XDG_CACHE_HOME = path.join(pHome, ".cache");
      env.AGY_PROFILE = entry.name;
      list.push({ name: entry.name, env });
    }
  }
  return list;
}

function main() {
  const mode = process.argv.includes("--uninstall")
    ? "uninstall"
    : process.argv.includes("--status")
      ? "status"
      : "install";
  const promptsOnly = process.argv.includes("--prompts-only");
  const mcpOnly = process.argv.includes("--mcp-only");

  const results = [];

  if (!promptsOnly) {
    // 1. Antigravity (default + isolated profiles)
    for (const profile of agyProfileHomes()) {
      const label = `antigravity (${profile.name})`;
      if (mode === "status") {
        const r = run("agy", ["mcp", "list"], profile.env);
        results.push({
          target: label,
          ok: r.ok,
          configured: r.stdout.includes(SERVER_NAME),
          detail: r.missing ? "agy not installed" : r.stdout || r.stderr,
        });
      } else if (mode === "uninstall") {
        const r = run("agy", ["mcp", "remove", SERVER_NAME], profile.env);
        results.push({ target: label, ok: r.ok, detail: r.stdout || r.stderr });
      } else {
        const r = run(
          "agy",
          ["mcp", "add", "--env", `SCOPE_REAL_HOME=${os.homedir()}`, SERVER_NAME, nodeBin, serverPath],
          profile.env,
        );
        results.push({ target: label, ok: r.ok, detail: r.missing ? "agy not installed" : r.stdout || r.stderr });
      }
    }

    // 2. Claude Code (user scope)
    {
      const label = "claude (user)";
      if (mode === "status") {
        const r = run("claude", ["mcp", "get", SERVER_NAME]);
        results.push({
          target: label,
          ok: r.ok,
          configured: r.ok,
          detail: r.missing ? "claude not installed" : r.stdout || r.stderr,
        });
      } else if (mode === "uninstall") {
        const r = run("claude", ["mcp", "remove", "-s", "user", SERVER_NAME]);
        results.push({ target: label, ok: r.ok, detail: r.stdout || r.stderr });
      } else {
        run("claude", ["mcp", "remove", "-s", "user", SERVER_NAME]);
        const r = run("claude", [
          "mcp",
          "add",
          "-s",
          "user",
          SERVER_NAME,
          "-e",
          `SCOPE_REAL_HOME=${os.homedir()}`,
          "--",
          nodeBin,
          serverPath,
        ]);
        results.push({ target: label, ok: r.ok, detail: r.missing ? "claude not installed" : r.stdout || r.stderr });
      }
    }

    // 3. Codex CLI
    {
      const label = "codex";
      if (mode === "status") {
        const r = run("codex", ["mcp", "get", SERVER_NAME]);
        results.push({
          target: label,
          ok: r.ok,
          configured: r.ok,
          detail: r.missing ? "codex not installed" : r.stdout || r.stderr,
        });
      } else if (mode === "uninstall") {
        const r = run("codex", ["mcp", "remove", SERVER_NAME]);
        results.push({ target: label, ok: r.ok, detail: r.stdout || r.stderr });
      } else {
        run("codex", ["mcp", "remove", SERVER_NAME]);
        const r = run("codex", [
          "mcp",
          "add",
          SERVER_NAME,
          "--env",
          `SCOPE_REAL_HOME=${os.homedir()}`,
          "--",
          nodeBin,
          serverPath,
        ]);
        results.push({ target: label, ok: r.ok, detail: r.missing ? "codex not installed" : r.stdout || r.stderr });
      }
    }
  }

  const instructions = mcpOnly ? [] : syncSubagentInstructions({ mode });

  console.log(
    JSON.stringify(
      { mode, serverName: SERVER_NAME, serverPath, results, instructions },
      null,
      2,
    ),
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  main();
}
