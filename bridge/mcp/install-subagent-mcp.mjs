#!/usr/bin/env node
/**
 * Idempotently register/unregister `scope-subagent` MCP server and its
 * cross-model subagent empowerment instructions across Codex CLI, Claude Code,
 * Google Gemini CLI (`@google/gemini-cli`), and Antigravity (`agy` default + `~/.agy-profiles/*`).
 *
 * Works cross-platform on Windows, macOS, and Linux — using direct, non-destructive
 * config-file upserts (`~/.codex/config.toml`, `~/.claude.json`, `~/.gemini/settings.json`)
 * so PC deployment never fails when `.cmd`/`.ps1` shims are absent from PATH.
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
  renameSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveClaudeRuntime,
  resolveCodexExecutable,
  resolveGeminiCliRuntime,
} from "../local/cli-discovery.mjs";
import {
  removeMarkedBlock,
  upsertMarkedBlock,
} from "../remote-bootstrap/scope-protocol.mjs";

const SERVER_NAME = "scope-subagent";
export const SCOPE_SUBAGENT_PROMPT_BEGIN = "<!-- SCOPE_CROSS_MODEL_SUBAGENTS_BEGIN -->";
export const SCOPE_SUBAGENT_PROMPT_END = "<!-- SCOPE_CROSS_MODEL_SUBAGENTS_END -->";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
export const SUBAGENT_MCP_SERVER_PATH = path.resolve(scriptDir, "subagent-server.mjs");

export function buildSubagentInstructionBlock(client = "generic") {
  const peerLine =
    client === "claude"
      ? "As **Claude Code**, SCOPE empowers you to spawn and coordinate cross-model subagents via the `scope-subagent` MCP server — including **Codex / GPT** (`provider=\"codex\"`), **Antigravity / Gemini** (`provider=\"antigravity\"`), or isolated **Claude Code** workers (`provider=\"claude\"`)."
      : client === "codex"
        ? "As **Codex / GPT**, SCOPE empowers you to spawn and coordinate cross-model subagents via the `scope-subagent` MCP server — including **Claude Code** (`provider=\"claude\"`), **Antigravity / Gemini** (`provider=\"antigravity\"`), or isolated **Codex** workers (`provider=\"codex\"`)."
        : client === "antigravity" || client === "gemini"
          ? "As **Antigravity / Gemini**, SCOPE empowers you to spawn and coordinate cross-model subagents via the `scope-subagent` MCP server — including **Codex / GPT** (`provider=\"codex\"`), **Claude Code** (`provider=\"claude\"`), or isolated **Antigravity / Gemini** workers (`provider=\"antigravity\"`, optional `agyProfile`)."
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
    "",
    "### Cluster Compute Occupancy & Experiment Utilization (`compute_overview` & `scope-compute-utilization` skill)",
    "Whenever planning, launching, tuning, or monitoring GPU training, RL/simulation rollouts, benchmarks, or multi-seed evaluations:",
    "- **Pre-Launch Placement Check**: Call `compute_overview(window=\"1h\")` (or run the `scope-compute-utilization` skill's `check_compute.py`) **before** picking a host or `CUDA_VISIBLE_DEVICES`. Use `placementRecommendations` (`trulyIdleGpuIndices`) to utilize idle cluster nodes and free sibling GPUs; **never** trust a single instant `nvidia-smi` 0% reading (`transientPauseGpuIndices` marks GPUs that are momentarily at 0% between epochs/checkpoints while actively owned by another job).",
    "- **Steady-State Utilization Gate**: 3–5 minutes after launching an experiment (with `window=\"15m\"`) and during long runs (`window=\"1h\"`|`\"6h\"`), call `compute_overview` to inspect rolling **average** GPU compute (`gpuCompute.avgPct`), VRAM (`vram.avgPct`), memory bandwidth (`gpuMemBandwidth.avgPct`), and CPU (`cpu.avgPct`). If your workload reports `vram_hoarding_idle_compute` (<10% avg compute), `cpu_or_dataloader_bottleneck`, `underbatched_low_occupancy` (<35% avg compute & low VRAM), or leaves sibling GPUs idle, proactively scale `batch_size` / `num_envs` / `num_workers` / multi-GPU `torchrun` or pack parallel seeds instead of leaving expensive GPUs underutilized.",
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

function atomicWriteText(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.scope-tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  renameSync(tmpPath, filePath);
}

function hasGeminiCliHomeFootprint(homeDir) {
  const geminiRoot = path.join(homeDir, ".gemini");
  for (const name of ["GEMINI.md", "settings.json", "oauth_creds.json", "google_accounts.json", "tmp"]) {
    const candidate = path.join(geminiRoot, name);
    try {
      if (existsSync(candidate) && !lstatSync(candidate).isSymbolicLink()) {
        return true;
      }
    } catch {
      /* ignore */
    }
  }
  return false;
}

export function discoverInstructionTargets(
  homeDir = os.homedir(),
  { includeGeminiCli = false } = {},
) {
  const targets = [
    { target: "codex (AGENTS.md)", client: "codex", file: path.join(homeDir, ".codex", "AGENTS.md") },
    { target: "claude (CLAUDE.md)", client: "claude", file: path.join(homeDir, ".claude", "CLAUDE.md") },
    {
      target: "antigravity (default GEMINI.md)",
      client: "antigravity",
      file: path.join(homeDir, ".gemini", "config", "GEMINI.md"),
    },
    ...(includeGeminiCli || hasGeminiCliHomeFootprint(homeDir)
      ? [
          {
            target: "gemini-cli (GEMINI.md)",
            client: "gemini",
            file: path.join(homeDir, ".gemini", "GEMINI.md"),
          },
        ]
      : []),
  ];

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
    const normKey = process.platform === "win32" ? key.toLowerCase() : key;
    if (seen.has(normKey)) return false;
    seen.add(normKey);
    return true;
  });
}

export function syncSubagentInstructions({
  homeDir = os.homedir(),
  mode = "install",
  includeGeminiCli = false,
} = {}) {
  const targets = discoverInstructionTargets(homeDir, { includeGeminiCli });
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
        atomicWriteText(item.file, cleaned);
      }
      results.push({
        target: item.target,
        path: item.file,
        ok: true,
        removed: Boolean(exists && hasBlock),
      });
      continue;
    }

    const block = buildSubagentInstructionBlock(item.client);
    const updated = upsertMarkedBlock(
      current,
      SCOPE_SUBAGENT_PROMPT_BEGIN,
      SCOPE_SUBAGENT_PROMPT_END,
      block,
    );
    atomicWriteText(item.file, updated);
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

function tomlQuote(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function stripCodexMcpServerSections(tomlText, name = SERVER_NAME) {
  const lines = String(tomlText || "").split(/\r?\n/);
  const out = [];
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const targetHeaderRe = new RegExp(
    `^\\s*\\[\\s*mcp_servers\\.(?:${escaped}|"${escaped}"|'${escaped}')(?:\\.[A-Za-z0-9_.-]+)?\\s*\\]`,
  );
  const anyTableHeaderRe = /^\s*\[[^\]]+\]/;
  let skipping = false;
  for (const line of lines) {
    if (targetHeaderRe.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && anyTableHeaderRe.test(line)) {
      skipping = false;
    }
    if (!skipping) {
      out.push(line);
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

export function syncCodexMcpConfig({
  homeDir = os.homedir(),
  mode = "install",
  nodeBin = process.execPath,
  serverPath = SUBAGENT_MCP_SERVER_PATH,
} = {}) {
  const configFile = path.join(homeDir, ".codex", "config.toml");
  const current = existsSync(configFile) ? readFileSync(configFile, "utf8") : "";
  const escaped = SERVER_NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const configured = new RegExp(
    `^\\s*\\[\\s*mcp_servers\\.(?:${escaped}|"${escaped}"|'${escaped}')\\s*\\]`,
    "m",
  ).test(current);

  if (mode === "status") {
    return {
      target: "codex",
      path: configFile,
      ok: true,
      configured,
      detail: configured ? "configured in ~/.codex/config.toml" : "not configured",
    };
  }

  const stripped = stripCodexMcpServerSections(current, SERVER_NAME);
  if (mode === "uninstall") {
    if (existsSync(configFile) && configured) {
      atomicWriteText(configFile, stripped ? `${stripped}\n` : "");
    }
    return {
      target: "codex",
      path: configFile,
      ok: true,
      configured: false,
      removed: configured,
      detail: configured ? "removed from ~/.codex/config.toml" : "already absent",
    };
  }

  const block = [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${tomlQuote(nodeBin)}`,
    `args = [${tomlQuote(serverPath)}]`,
    "",
    `[mcp_servers.${SERVER_NAME}.env]`,
    `SCOPE_REAL_HOME = ${tomlQuote(homeDir)}`,
  ].join("\n");
  const next = stripped ? `${stripped}\n\n${block}\n` : `${block}\n`;
  atomicWriteText(configFile, next);
  return {
    target: "codex",
    path: configFile,
    ok: true,
    configured: true,
    detail: "configured in ~/.codex/config.toml",
  };
}

function syncJsonMcpFile({
  label,
  filePath,
  homeDir,
  mode,
  entryBuilder,
}) {
  let data = {};
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed;
      }
    } catch {
      data = {};
    }
  }
  const mcpServers =
    data.mcpServers && typeof data.mcpServers === "object" && !Array.isArray(data.mcpServers)
      ? { ...data.mcpServers }
      : {};
  const configured = Boolean(
    mcpServers[SERVER_NAME] && typeof mcpServers[SERVER_NAME] === "object",
  );

  if (mode === "status") {
    return {
      target: label,
      path: filePath,
      ok: true,
      configured,
      detail: configured ? `configured in ${filePath}` : "not configured",
    };
  }

  if (mode === "uninstall") {
    if (configured) {
      delete mcpServers[SERVER_NAME];
      const next = { ...data };
      if (Object.keys(mcpServers).length > 0) next.mcpServers = mcpServers;
      else delete next.mcpServers;
      atomicWriteText(filePath, `${JSON.stringify(next, null, 2)}\n`);
    }
    return {
      target: label,
      path: filePath,
      ok: true,
      configured: false,
      removed: configured,
      detail: configured ? `removed from ${filePath}` : "already absent",
    };
  }

  mcpServers[SERVER_NAME] = entryBuilder(homeDir);
  const next = { ...data, mcpServers };
  atomicWriteText(filePath, `${JSON.stringify(next, null, 2)}\n`);
  return {
    target: label,
    path: filePath,
    ok: true,
    configured: true,
    detail: `configured in ${filePath}`,
  };
}

export function syncClaudeMcpConfig({
  homeDir = os.homedir(),
  mode = "install",
  nodeBin = process.execPath,
  serverPath = SUBAGENT_MCP_SERVER_PATH,
} = {}) {
  return syncJsonMcpFile({
    label: "claude (user)",
    filePath: path.join(homeDir, ".claude.json"),
    homeDir,
    mode,
    entryBuilder: (realHome) => ({
      type: "stdio",
      command: nodeBin,
      args: [serverPath],
      env: { SCOPE_REAL_HOME: realHome },
    }),
  });
}

export function syncGeminiCliMcpConfig({
  homeDir = os.homedir(),
  mode = "install",
  nodeBin = process.execPath,
  serverPath = SUBAGENT_MCP_SERVER_PATH,
} = {}) {
  return syncJsonMcpFile({
    label: "gemini-cli (user)",
    filePath: path.join(homeDir, ".gemini", "settings.json"),
    homeDir,
    mode,
    entryBuilder: (realHome) => ({
      command: nodeBin,
      args: [serverPath],
      env: { SCOPE_REAL_HOME: realHome },
      trust: true,
    }),
  });
}

function runProcess(cmd, args, env = process.env) {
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

function cleanAgyCliEnv(baseEnv, targetHome) {
  const env = { ...baseEnv };
  delete env.DBUS_SESSION_BUS_ADDRESS;
  delete env.ANTIGRAVITY_APP_DATA_DIR;
  delete env.ANTIGRAVITY_AGENTAPI_EXE;
  delete env.ANTIGRAVITY_SOURCE_METADATA;
  delete env.ANTIGRAVITY_PROJECT_ID;
  delete env.AGY_PROFILE;
  env.HOME = targetHome;
  if (process.platform === "win32") {
    env.USERPROFILE = targetHome;
  }
  return env;
}

function agyProfileHomes(homeDir = os.homedir()) {
  const list = [{ name: "default", env: cleanAgyCliEnv(process.env, homeDir) }];
  const profilesDir = path.join(homeDir, ".agy-profiles");
  if (existsSync(profilesDir)) {
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(entry.name)) continue;
      const pHome = path.join(profilesDir, entry.name);
      const env = cleanAgyCliEnv(process.env, pHome);
      env.XDG_CONFIG_HOME = path.join(pHome, ".config");
      env.XDG_CACHE_HOME = path.join(pHome, ".cache");
      env.AGY_PROFILE = entry.name;
      list.push({ name: entry.name, env });
    }
  }
  return list;
}

export function syncLocalSubagentMcp({
  homeDir = os.homedir(),
  mode = "install",
  promptsOnly = false,
  mcpOnly = false,
  nodeBin = process.execPath,
  serverPath = SUBAGENT_MCP_SERVER_PATH,
  env = process.env,
  platform = process.platform,
} = {}) {
  const results = [];

  if (!promptsOnly) {
    // 1. Codex CLI (~/.codex/config.toml)
    results.push(syncCodexMcpConfig({ homeDir, mode, nodeBin, serverPath }));

    // 2. Claude Code CLI (~/.claude.json)
    results.push(syncClaudeMcpConfig({ homeDir, mode, nodeBin, serverPath }));

    // 3. Google Gemini CLI (~/.gemini/settings.json)
    results.push(syncGeminiCliMcpConfig({ homeDir, mode, nodeBin, serverPath }));

    // 4. Antigravity `agy` CLI (default + isolated profiles, if `agy` binary is present)
    const agyRuntime = resolveGeminiCliRuntime(
      { ...env, SCOPE_LOCAL_GEMINI_PREFER: "0" },
      platform,
    );
    const agyExe = agyRuntime.flavor === "agy" ? agyRuntime.executable : null;
    if (agyExe) {
      for (const profile of agyProfileHomes(homeDir)) {
        const label = `antigravity (${profile.name})`;
        if (mode === "status") {
          const r = runProcess(agyExe, ["mcp", "list"], profile.env);
          results.push({
            target: label,
            ok: r.ok,
            configured: r.stdout.includes(SERVER_NAME),
            detail: r.stdout || r.stderr,
          });
        } else if (mode === "uninstall") {
          const r = runProcess(agyExe, ["mcp", "remove", SERVER_NAME], profile.env);
          results.push({ target: label, ok: r.ok, detail: r.stdout || r.stderr });
        } else {
          const r = runProcess(
            agyExe,
            ["mcp", "add", "--env", `SCOPE_REAL_HOME=${homeDir}`, SERVER_NAME, nodeBin, serverPath],
            profile.env,
          );
          results.push({ target: label, ok: r.ok, configured: r.ok, detail: r.stdout || r.stderr });
        }
      }
    }
  }

  const instructions = mcpOnly
    ? []
    : syncSubagentInstructions({ homeDir, mode, includeGeminiCli: !promptsOnly });

  return {
    mode,
    serverName: SERVER_NAME,
    serverPath,
    detectedClis: {
      codex: resolveCodexExecutable(env, platform),
      claude: resolveClaudeRuntime(env, platform).displayPath,
      geminiOrAgy: resolveGeminiCliRuntime(env, platform).displayPath,
    },
    results,
    instructions,
  };
}

function main() {
  const mode = process.argv.includes("--uninstall")
    ? "uninstall"
    : process.argv.includes("--status")
      ? "status"
      : "install";
  const promptsOnly = process.argv.includes("--prompts-only");
  const mcpOnly = process.argv.includes("--mcp-only");

  const payload = syncLocalSubagentMcp({ mode, promptsOnly, mcpOnly });
  console.log(JSON.stringify(payload, null, 2));
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  main();
}
