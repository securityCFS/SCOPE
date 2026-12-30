#!/usr/bin/env node
/**
 * SCOPE Heterogeneous Subagent MCP Server (stdio, JSON-RPC 2.0, zero dependencies).
 *
 * Allows any CLI agent (Antigravity/Gemini, Claude Code, Codex/GPT) to spawn,
 * monitor, message, diff, and cancel subagents backed by ANY other model/CLI
 * through SCOPE Bridge, with off-repo worktree isolation and unified UI visibility.
 */
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const SERVER_INFO = { name: "scope-subagent", version: "0.1.0" };
const DEFAULT_BRIDGE_URL = (process.env.SCOPE_BRIDGE_URL || "http://127.0.0.1:4815").replace(/\/+$/, "");

export const MCP_TOOLS = [
  {
    name: "subagent_models",
    description:
      "List exact available model IDs and supported reasoning effort levels for cross-model subagents ('codex', 'claude', 'antigravity') on the target SCOPE host. " +
      "Call this before subagent_spawn whenever you want to select a specific non-default model or reasoning effort level.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          enum: ["codex", "claude", "antigravity"],
          description: "Optional provider filter; omit to inspect all three providers in parallel.",
        },
        agyProfile: {
          type: "string",
          description: "Optional Antigravity profile name (e.g. 'acc2') when inspecting Antigravity models.",
        },
        host: {
          type: "string",
          description: "Target SCOPE host alias (defaults to current parent host '@local').",
        },
        refresh: {
          type: "boolean",
          default: false,
          description: "Force a fresh CLI capability probe instead of reading SCOPE Bridge's cached catalog.",
        },
      },
    },
  },
  {
    name: "subagent_spawn",
    description:
      "Spawn an isolated cross-model subagent (Codex/GPT, Claude Code, or Antigravity/Gemini) managed by SCOPE. " +
      "For Claude subagents, SCOPE performs a brief startup liveness & safety-block verification (default 10s, returning immediately once initialized and streaming or if blocked by Claude safety/risk control) so blocked launches fail fast instead of stalling. " +
      "Returns with subagentId, startupVerified, health, safetyBlocked, errorCode, and recommendedAction so you can launch multiple specialists in parallel and call subagent_wait. " +
      "Use isolation='readonly' for audits/research (zero disk clutter) or isolation='worktree' for code edits (creates an off-repo git worktree under ~/.local/state/scope/subagent-worktrees/, never polluting the main repo directory). " +
      "Subagents are automatically hidden from the main sidebar and nested inside the parent session's Subagent Drawer.",
    inputSchema: {
      type: "object",
      required: ["provider", "role", "prompt"],
      properties: {
        provider: {
          type: "string",
          enum: ["codex", "claude", "antigravity"],
          description: "Target agent runtime: 'codex' (GPT/Codex), 'claude' (Claude Code), or 'antigravity' (Gemini/AGY).",
        },
        role: {
          type: "string",
          description: "Short 2-5 word role title shown in SCOPE UI (e.g. 'Security Reviewer', 'CUDA Optimizer').",
        },
        prompt: {
          type: "string",
          description: "Clear, self-contained task brief including expected deliverables.",
        },
        isolation: {
          type: "string",
          enum: ["readonly", "worktree", "shared"],
          default: "readonly",
          description: "Workspace isolation mode: 'readonly' (default, no file edits), 'worktree' (isolated off-repo git worktree), or 'shared' (explicit opt-in shared cwd).",
        },
        model: {
          type: "string",
          description:
            "Optional model identifier for the chosen provider (omit for provider default; call subagent_models first to discover exact model IDs on this host).",
        },
        effort: {
          type: "string",
          description:
            "Optional reasoning effort level supported by the chosen model (e.g. 'low', 'medium', 'high', 'xhigh', 'max', or Codex 'ultra'/'persistent'; call subagent_models to check exact supported levels; for Antigravity, specify model alongside effort).",
        },
        agyProfile: {
          type: "string",
          description: "Optional Antigravity profile name (e.g. 'acc2') when provider='antigravity'.",
        },
        codexProfile: {
          type: "string",
          description: "Optional Codex/GPT profile slug (or '__host_default__') when provider='codex'.",
        },
        host: {
          type: "string",
          description: "Target SCOPE host alias (defaults to '@local').",
        },
        cwd: {
          type: "string",
          description: "Target project directory (defaults to current parent session cwd).",
        },
        verifyStartupSec: {
          type: "integer",
          minimum: 0,
          maximum: 25,
          description:
            "Optional startup liveness check window in seconds (defaults to 10s for Claude, 0s for others). Returns immediately once execution starts or fails/blocks.",
        },
      },
    },
  },
  {
    name: "subagent_wait",
    description:
      "Wait for one or more cross-model subagents to complete, pause in status='waiting_permission', or fail fast on safety blocks / silent stalls. " +
      "Returns structured health, startupVerified, safetyBlocked, errorCode, live activity telemetry (phase, thinkingTokens, toolCalls, activeToolCount, silentSec), recommendedAction, summaries, and diff stats. " +
      "Defaults to timeoutSec=90 (max 120s per MCP call to prevent client tool-call deadline errors); if timedOut=true and health is 'thinking'/'running_tool'/'streaming', call subagent_wait again. If health is 'safety_blocked' or 'stalled', STOP waiting and follow recommendedAction.",
    inputSchema: {
      type: "object",
      required: ["subagentIds"],
      properties: {
        subagentIds: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "List of subagentId values returned by subagent_spawn.",
        },
        waitMode: {
          type: "string",
          enum: ["all", "any"],
          default: "all",
          description: "'all' waits until every subagent settles; 'any' returns as soon as the first one finishes, needs approval, or hits a block/stall.",
        },
        timeoutSec: {
          type: "integer",
          default: 90,
          minimum: 5,
          maximum: 120,
          description: "Maximum seconds to wait in this MCP call (default 90, capped at 120 so MCP clients never hit a 3-minute transport timeout).",
        },
        stallTimeoutSec: {
          type: "integer",
          minimum: 30,
          maximum: 300,
          description: "Optional silent API stall threshold in seconds (defaults to 90s before first API frame / 150s mid-turn with no active tool).",
        },
        autoCancelStalled: {
          type: "boolean",
          default: true,
          description: "Automatically stop wedged/safety-blocked subagents on detection so resources and concurrency slots are freed immediately.",
        },
      },
    },
  },
  {
    name: "subagent_status",
    description: "Check live non-blocking status, current action, and pending permission count of a cross-model subagent.",
    inputSchema: {
      type: "object",
      required: ["subagentId"],
      properties: {
        subagentId: { type: "string", description: "The subagentId returned by subagent_spawn." },
      },
    },
  },
  {
    name: "subagent_message",
    description: "Send a follow-up question or live steering instruction to a running or completed cross-model subagent.",
    inputSchema: {
      type: "object",
      required: ["subagentId", "message"],
      properties: {
        subagentId: { type: "string", description: "Target subagentId." },
        message: { type: "string", description: "Follow-up prompt or steering feedback." },
        mode: {
          type: "string",
          enum: ["steer", "queue"],
          default: "steer",
          description: "'steer' (default) injects/redirects mid-turn directly without queuing; 'queue' waits for current turn end.",
        },
      },
    },
  },
  {
    name: "subagent_approve",
    description:
      "Approve or deny a pending permission request raised by one of your cross-model subagents (returned in subagent_wait or subagent_status under waitingPermissions). " +
      "Review the tool/command/path first: approve routine, in-scope reads, tests, and edits inside isolated worktrees; deny or escalate destructive, out-of-scope, or credential-access actions to the user. " +
      "After approving, call subagent_wait again to continue waiting for completion.",
    inputSchema: {
      type: "object",
      required: ["subagentId", "requestId", "decision"],
      properties: {
        subagentId: { type: "string", description: "The subagentId that raised the permission request." },
        requestId: {
          type: "string",
          description: "The requestId (or id) from waitingPermissions returned by subagent_wait / subagent_status.",
        },
        decision: {
          type: "string",
          enum: ["allow", "deny", "cancel"],
          description: "Approval decision: 'allow', 'deny', or 'cancel'.",
        },
        optionId: {
          type: "string",
          description: "Optional provider-specific optionId from waitingPermissions[].options (auto-selected if omitted).",
        },
        answers: {
          type: "object",
          description: "Optional key-value answers if the subagent asked structured user-input questions.",
        },
      },
    },
  },
  {
    name: "subagent_diff",
    description:
      "Inspect, apply, or discard git changes produced by an isolated 'worktree' subagent. " +
      "Use action='stat' or 'patch' to review changes safely; action='apply' merges onto the clean parent repo; action='discard' removes the off-repo worktree and branch.",
    inputSchema: {
      type: "object",
      required: ["subagentId"],
      properties: {
        subagentId: { type: "string", description: "Target subagentId." },
        action: {
          type: "string",
          enum: ["stat", "patch", "apply", "discard"],
          default: "stat",
          description: "Diff operation to perform.",
        },
        cleanupWorktree: {
          type: "boolean",
          default: false,
          description: "When action='apply', also remove the off-repo worktree after a clean merge.",
        },
      },
    },
  },
  {
    name: "subagent_cancel",
    description: "Stop a running cross-model subagent and optionally clean up its off-repo worktree.",
    inputSchema: {
      type: "object",
      required: ["subagentId"],
      properties: {
        subagentId: { type: "string", description: "Target subagentId." },
        cleanupWorktree: {
          type: "boolean",
          default: false,
          description: "Also remove the isolated off-repo git worktree and branch.",
        },
      },
    },
  },
  {
    name: "peer_list",
    description:
      "Discover accessible peer Agent sessions (Claude Code, Codex/GPT, Antigravity/Gemini) under SCOPE's tiered coordination policy configured in Settings: " +
      "(1) 'same_cwd': running, resident, or recently active idle sessions in your current directory on the same host (supports waking idle sessions when enabled); " +
      "(2) 'cross_cwd_running': currently running/alive sessions in other directories on the same host; " +
      "(3) 'cross_host_running': currently running/alive sessions on other online hosts. " +
      "Returns each peer's peerId, tier, liveness, provider, host, cwd, title, status, canPeek, canAsk, and canWake.",
    inputSchema: {
      type: "object",
      properties: {
        tier: {
          type: "string",
          enum: ["same_cwd", "cross_cwd_running", "cross_host_running"],
          description: "Optional tier filter.",
        },
        host: {
          type: "string",
          description: "Optional SCOPE host alias filter (e.g. '@local' or a remote SSH alias).",
        },
        provider: {
          type: "string",
          enum: ["codex", "claude", "antigravity"],
          description: "Optional provider filter.",
        },
        cwd: {
          type: "string",
          description: "Optional working directory substring filter.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 60,
          default: 30,
          description: "Maximum number of peers to return.",
        },
      },
    },
  },
  {
    name: "peer_peek",
    description:
      "Read-only, zero-disturbance inspection of one or more peer sessions' recent conversation summary, last assistant response, status, and current action. " +
      "Consumes 0 tokens, never wakes idle sessions, and never interrupts running sessions. Always prefer peer_peek before peer_ask when checking ownership or status.",
    inputSchema: {
      type: "object",
      required: ["peerIds"],
      properties: {
        peerIds: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 10,
          description: "List of peerId values returned by peer_list.",
        },
        query: {
          type: "string",
          description: "Optional short topic note describing what you are looking for (for audit context).",
        },
      },
    },
  },
  {
    name: "peer_ask",
    description:
      "Send a concise coordination inquiry to specific peer sessions (peerIds) or broadcast across eligible tiers (broadcast='same_cwd' | 'alive' | 'all_allowed') — e.g. asking who owns a module, branch, or port. " +
      "Enforces Settings page tier permissions, only wakes idle sessions in 'same_cwd' when allowWake is enabled (never wakes idle cross-cwd or cross-host sessions), guards against A->B->A cycles and cascade hop limits, " +
      "and waits up to waitSec for each peer's peer_reply or turn reply.",
    inputSchema: {
      type: "object",
      required: ["question"],
      properties: {
        question: {
          type: "string",
          description: "Concise, specific coordination question (1-8000 chars).",
        },
        peerIds: {
          type: "array",
          items: { type: "string" },
          description: "Explicit peerId list from peer_list (omit when using broadcast).",
        },
        broadcast: {
          type: "string",
          enum: ["same_cwd", "alive", "all_allowed"],
          description:
            "Broadcast target group when peerIds is omitted: 'same_cwd' (askable peers in current cwd), 'alive' (all askable running/resident peers across permitted tiers), or 'all_allowed' (all askable peers across permitted tiers).",
        },
        delivery: {
          type: "string",
          enum: ["steer", "queue"],
          description: "Delivery mode for currently running peers: 'steer' (default, inject mid-turn directly without queuing) or 'queue' (wait for turn end). Defaults to Settings page preference ('steer').",
        },
        waitSec: {
          type: "integer",
          minimum: 0,
          maximum: 110,
          default: 45,
          description: "Seconds to wait for peer replies (0 = fire-and-forget, max 110s).",
        },
      },
    },
  },
  {
    name: "peer_reply",
    description:
      "Fast-path reply to a coordination inquiry from another live Agent ([SCOPE 跨会话协调询问 · inquiryId=...]). " +
      "Immediately delivers your concise answer back to the waiting caller without forcing it to wait for your full turn to end.",
    inputSchema: {
      type: "object",
      required: ["inquiryId", "answer"],
      properties: {
        inquiryId: {
          type: "string",
          description: "The inquiryId shown in the incoming [SCOPE 跨会话协调询问 · inquiryId=...] header.",
        },
        answer: {
          type: "string",
          description: "Concise, accurate answer based on your current context (1-8000 chars).",
        },
      },
    },
  },
  {
    name: "schedule_list",
    description:
      "List scheduled tasks in SCOPE's Ghost Bot-inspired Calendar (one-shot reminders, cron jobs, interval heartbeats, and autonomous agent schedules). " +
      "Returns matching schedules and summary counts by status and category.",
    inputSchema: {
      type: "object",
      properties: {
        category: {
          type: "string",
          enum: ["scheduled", "autonomous", "maintenance"],
          description: "Optional category filter ('scheduled', 'autonomous', or 'maintenance').",
        },
        status: {
          type: "string",
          enum: ["active", "paused", "completed", "error"],
          description: "Optional status filter.",
        },
        host: {
          type: "string",
          description: "Optional target SCOPE host alias filter (e.g. '@local').",
        },
        includeDisabled: {
          type: "boolean",
          default: true,
          description: "Include paused/disabled schedules (default true).",
        },
      },
    },
  },
  {
    name: "schedule_create",
    description:
      "Create a calendar schedule that automatically launches a Codex, Claude Code, or Antigravity session at a future time (scheduleType='once'), on a 5-field cron expression (scheduleType='cron'), or every N minutes (scheduleType='interval'). " +
      "Schedules created via MCP are tagged origin.source='agent' and default to category='autonomous' with your current host, cwd, and provider.",
    inputSchema: {
      type: "object",
      required: ["title", "prompt", "scheduleType"],
      properties: {
        title: {
          type: "string",
          description: "Short schedule title displayed on the SCOPE calendar (1-120 chars).",
        },
        description: {
          type: "string",
          description: "Optional longer note describing what this schedule monitors or automates.",
        },
        category: {
          type: "string",
          enum: ["scheduled", "autonomous", "maintenance"],
          default: "autonomous",
          description: "Calendar category (defaults to 'autonomous' for agent-created schedules).",
        },
        scheduleType: {
          type: "string",
          enum: ["once", "cron", "interval"],
          description: "Trigger mode: 'once' (requires runAt ISO-8601), 'cron' (requires cronExpr), or 'interval' (requires intervalMinutes).",
        },
        runAt: {
          type: "string",
          description: "ISO-8601 timestamp with offset or Z (e.g. '2026-12-30T09:00:00+08:00') when scheduleType='once'.",
        },
        cronExpr: {
          type: "string",
          description: "Standard 5-field cron expression or preset ('@hourly', '@daily', '@weekly', '@monthly') when scheduleType='cron'.",
        },
        intervalMinutes: {
          type: "integer",
          minimum: 1,
          maximum: 43200,
          description: "Repeat interval in minutes (1-43200) when scheduleType='interval'.",
        },
        timezone: {
          type: "string",
          description: "IANA timezone name (e.g. 'Asia/Shanghai', 'UTC'). Defaults to host local timezone.",
        },
        host: {
          type: "string",
          description: "Target SCOPE host alias (defaults to current parent host).",
        },
        cwd: {
          type: "string",
          description: "Target working directory on host (defaults to current parent cwd).",
        },
        provider: {
          type: "string",
          enum: ["codex", "claude", "antigravity"],
          description: "Agent runtime to launch when triggered (defaults to current parent provider or 'codex').",
        },
        prompt: {
          type: "string",
          description: "Prompt sent to the agent when this schedule fires (1-16000 chars).",
        },
        model: { type: "string", description: "Optional model ID override." },
        effort: { type: "string", description: "Optional reasoning effort override." },
        permissionMode: { type: "string", description: "Optional permission mode override." },
        agyProfile: { type: "string", description: "Optional Antigravity profile name." },
        codexProfile: { type: "string", description: "Optional Codex auth profile slug." },
        maxRunsPerDay: {
          type: "integer",
          minimum: 0,
          maximum: 200,
          default: 24,
          description: "Daily execution guardrail (0 = unlimited, default 24).",
        },
        maxTotalRuns: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Total execution guardrail (0 = unlimited).",
        },
        overlapPolicy: {
          type: "string",
          enum: ["skip", "allow"],
          default: "skip",
          description: "Whether to 'skip' or 'allow' launching if a previous run is still active.",
        },
        enabled: {
          type: "boolean",
          default: true,
          description: "Whether the schedule starts active immediately (default true).",
        },
      },
    },
  },
  {
    name: "schedule_update",
    description: "Update fields (title, schedule timing, prompt, target, or guardrails) of an existing SCOPE calendar schedule.",
    inputSchema: {
      type: "object",
      required: ["scheduleId"],
      properties: {
        scheduleId: { type: "string", description: "Schedule ID returned by schedule_list or schedule_create." },
        title: { type: "string" },
        description: { type: "string" },
        category: { type: "string", enum: ["scheduled", "autonomous", "maintenance"] },
        scheduleType: { type: "string", enum: ["once", "cron", "interval"] },
        runAt: { type: "string" },
        cronExpr: { type: "string" },
        intervalMinutes: { type: "integer", minimum: 1, maximum: 43200 },
        timezone: { type: "string" },
        enabled: { type: "boolean" },
        host: { type: "string" },
        cwd: { type: "string" },
        provider: { type: "string", enum: ["codex", "claude", "antigravity"] },
        prompt: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        permissionMode: { type: "string" },
        agyProfile: { type: "string" },
        codexProfile: { type: "string" },
        maxRunsPerDay: { type: "integer", minimum: 0, maximum: 200 },
        maxTotalRuns: { type: "integer", minimum: 0 },
        overlapPolicy: { type: "string", enum: ["skip", "allow"] },
      },
    },
  },
  {
    name: "schedule_pause",
    description: "Pause an active SCOPE calendar schedule without deleting it.",
    inputSchema: {
      type: "object",
      required: ["scheduleId"],
      properties: {
        scheduleId: { type: "string", description: "Target scheduleId." },
      },
    },
  },
  {
    name: "schedule_resume",
    description: "Resume a paused SCOPE calendar schedule and recompute its next run time.",
    inputSchema: {
      type: "object",
      required: ["scheduleId"],
      properties: {
        scheduleId: { type: "string", description: "Target scheduleId." },
      },
    },
  },
  {
    name: "schedule_run",
    description: "Trigger an immediate execution of a SCOPE calendar schedule (tagged trigger='mcp').",
    inputSchema: {
      type: "object",
      required: ["scheduleId"],
      properties: {
        scheduleId: { type: "string", description: "Target scheduleId." },
        force: {
          type: "boolean",
          default: false,
          description: "Bypass overlap skip guard if a previous run is still marked running.",
        },
      },
    },
  },
  {
    name: "schedule_delete",
    description: "Permanently delete a SCOPE calendar schedule and its run history.",
    inputSchema: {
      type: "object",
      required: ["scheduleId"],
      properties: {
        scheduleId: { type: "string", description: "Target scheduleId." },
      },
    },
  },
  {
    name: "compute_overview",
    description:
      "Inspect cluster-wide and per-host GPU/CPU/VRAM occupancy, rolling average utilization (15m/1h/6h/24h), truly idle GPU placement recommendations, and low-utilization experiment bottlenecks. " +
      "ALWAYS call this BEFORE launching GPU training/eval/simulation jobs (to discover idle cluster hosts and free CUDA_VISIBLE_DEVICES without mistaking momentary checkpoint pauses for idle GPUs) " +
      "and AFTER an experiment reaches steady state (to audit whether average GPU compute or VRAM utilization is abnormally low due to small batch/num_envs, CPU DataLoader bottlenecks, idle sibling GPUs, or hung VRAM-hoarding processes).",
    inputSchema: {
      type: "object",
      properties: {
        window: {
          type: "string",
          enum: ["15m", "1h", "6h", "24h"],
          default: "1h",
          description: "Rolling time window for average/peak GPU compute, memory-bus, VRAM, and CPU statistics ('15m' for fresh launches, '1h' default, '6h'/'24h' for long runs).",
        },
        host: {
          type: "string",
          description: "Optional host alias or comma-separated aliases to inspect in detail (omit to inspect all online hosts; cluster-wide placementRecommendations are always returned).",
        },
        cwd: {
          type: "string",
          description: "Optional experiment directory path (defaults to current session cwd) to highlight matchingWorkloads for your project.",
        },
        onlyActionable: {
          type: "boolean",
          default: false,
          description: "When true, filters detailed host cards down to idle, partially idle, or underutilized hosts/workloads.",
        },
      },
    },
  },
];

function realHome(env = process.env) {
  return env.SCOPE_REAL_HOME || env.HOME || env.USERPROFILE || os.homedir();
}

export function resolveParentContext(env = process.env, cwdFallback = process.cwd()) {
  const home = realHome(env);
  let parentSessionId = String(env.SCOPE_PARENT_SESSION_ID || env.CODEX_THREAD_ID || "").trim();
  const runId = String(env.SCOPE_PARENT_RUN_ID || "").trim();
  if (!parentSessionId && runId && /^[a-zA-Z0-9_-]{4,128}$/.test(runId)) {
    try {
      const interactivePath = path.join(home, ".local", "state", "scope", "runs", runId, "interactive.json");
      const parsed = JSON.parse(readFileSync(interactivePath, "utf8"));
      if (typeof parsed?.sessionId === "string" && parsed.sessionId.trim()) {
        parentSessionId = parsed.sessionId.trim();
      }
    } catch {
      /* run interactive.json may not exist yet */
    }
  }
  const parentProvider = String(
    env.SCOPE_PARENT_PROVIDER ||
      (env.CODEX_THREAD_ID ? "codex" : env.CLAUDE_CODE_SDK_READS_SESSION_STATE ? "claude" : ""),
  ).trim();
  const parentHost = String(env.SCOPE_PARENT_HOST || "@local").trim() || "@local";
  const parentCwd = String(env.SCOPE_PARENT_CWD || cwdFallback || "").trim();
  const parentKey =
    String(env.SCOPE_PARENT_KEY || "").trim() ||
    (parentProvider && parentSessionId
      ? JSON.stringify([parentHost, parentProvider, parentSessionId])
      : "");
  const depth = Math.max(0, Math.floor(Number(env.SCOPE_SUBAGENT_DEPTH || 0) || 0));
  return {
    parentHost,
    parentProvider,
    parentSessionId,
    parentKey,
    parentCwd,
    depth,
  };
}

export function loadAuthToken(env = process.env, scriptDir = path.dirname(fileURLToPath(import.meta.url))) {
  if (env.SCOPE_SUBAGENT_TOKEN?.trim()) return env.SCOPE_SUBAGENT_TOKEN.trim();
  const home = realHome(env);
  const candidates = [
    path.join(home, ".local", "state", "scope", "subagent-mcp-token"),
    path.resolve(scriptDir, "..", "..", ".scope", "subagent-mcp-token"),
  ];
  for (const candidate of candidates) {
    try {
      const token = readFileSync(candidate, "utf8").trim();
      if (token.length >= 16) return token;
    } catch {
      /* try next */
    }
  }
  return "";
}

export function createMcpHandler({
  bridgeUrl = DEFAULT_BRIDGE_URL,
  fetchImpl = fetch,
  env = process.env,
  cwdFallback = () => process.cwd(),
  tokenLoader = () => loadAuthToken(env),
} = {}) {
  async function bridgeApi(method, apiPath, body) {
    const token = tokenLoader();
    const headers = {
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { "X-Scope-Subagent-Token": token } : {}),
    };
    const res = await fetchImpl(`${bridgeUrl}${apiPath}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      throw new Error(parsed.error || `SCOPE Bridge HTTP ${res.status}`);
    }
    return parsed;
  }

  async function callTool(name, args = {}) {
    const ctx = resolveParentContext(env, cwdFallback());
    if (name === "subagent_models") {
      const qs = new URLSearchParams();
      qs.set("host", String(args.host || ctx.parentHost || "@local"));
      if (args.provider) qs.set("provider", String(args.provider));
      if (args.agyProfile) qs.set("agyProfile", String(args.agyProfile));
      if (args.refresh) qs.set("refresh", "1");
      return bridgeApi("GET", `/api/subagents/models?${qs.toString()}`);
    }
    if (name === "subagent_spawn") {
      const data = await bridgeApi("POST", "/api/subagents/spawn", {
        host: args.host || ctx.parentHost,
        cwd: args.cwd || ctx.parentCwd,
        parentCwd: args.cwd || ctx.parentCwd,
        parentKey: ctx.parentKey,
        parentProvider: ctx.parentProvider,
        parentSessionId: ctx.parentSessionId,
        depth: ctx.depth,
        provider: args.provider,
        role: args.role,
        prompt: args.prompt,
        isolation: args.isolation || "readonly",
        model: args.model || "",
        effort: args.effort || "",
        agyProfile: args.agyProfile || "",
        ...(args.codexProfile ? { codexProfile: String(args.codexProfile) } : {}),
        ...(args.verifyStartupSec !== undefined ? { verifyStartupSec: args.verifyStartupSec } : {}),
      });
      return data.subagent || data;
    }
    if (name === "subagent_wait") {
      const requestedTimeout = Number(args.timeoutSec ?? 90);
      const safeTimeoutSec = Number.isFinite(requestedTimeout)
        ? Math.max(5, Math.min(120, Math.round(requestedTimeout)))
        : 90;
      return bridgeApi("POST", "/api/subagents/wait", {
        subagentIds: args.subagentIds,
        waitMode: args.waitMode || "all",
        timeoutSec: safeTimeoutSec,
        ...(args.stallTimeoutSec !== undefined ? { stallTimeoutSec: args.stallTimeoutSec } : {}),
        ...(args.autoCancelStalled !== undefined ? { autoCancelStalled: Boolean(args.autoCancelStalled) } : {}),
      });
    }
    if (name === "subagent_status") {
      const id = encodeURIComponent(String(args.subagentId || "").trim());
      if (!id) throw new Error("subagentId is required");
      return bridgeApi("GET", `/api/subagents/${id}`);
    }
    if (name === "subagent_message") {
      const id = encodeURIComponent(String(args.subagentId || "").trim());
      if (!id) throw new Error("subagentId is required");
      return bridgeApi("POST", `/api/subagents/${id}/message`, {
        message: args.message,
        mode: args.mode || "steer",
      });
    }
    if (name === "subagent_approve") {
      const id = encodeURIComponent(String(args.subagentId || "").trim());
      if (!id) throw new Error("subagentId is required");
      if (!args.requestId) throw new Error("requestId is required");
      return bridgeApi("POST", `/api/subagents/${id}/permission`, {
        requestId: String(args.requestId),
        decision: String(args.decision || "deny"),
        ...(args.optionId !== undefined ? { optionId: String(args.optionId) } : {}),
        ...(args.answers ? { answers: args.answers } : {}),
        callerParentSessionId: ctx.parentSessionId,
        callerParentKey: ctx.parentKey,
      });
    }
    if (name === "subagent_diff") {
      const id = encodeURIComponent(String(args.subagentId || "").trim());
      if (!id) throw new Error("subagentId is required");
      const action = String(args.action || "stat");
      if (action === "stat" || action === "patch") {
        return bridgeApi("GET", `/api/subagents/${id}/diff?action=${encodeURIComponent(action)}`);
      }
      return bridgeApi("POST", `/api/subagents/${id}/diff`, {
        action,
        cleanupWorktree: Boolean(args.cleanupWorktree),
      });
    }
    if (name === "subagent_cancel") {
      const id = encodeURIComponent(String(args.subagentId || "").trim());
      if (!id) throw new Error("subagentId is required");
      return bridgeApi("POST", `/api/subagents/${id}/cancel`, {
        cleanupWorktree: Boolean(args.cleanupWorktree),
      });
    }
    const caller = {
      host: ctx.parentHost,
      provider: ctx.parentProvider,
      sessionId: ctx.parentSessionId,
      key: ctx.parentKey,
      cwd: ctx.parentCwd,
    };
    if (name === "peer_list") {
      return bridgeApi("POST", "/api/peer-coordination/peers", {
        caller,
        ...(args.tier ? { tier: String(args.tier) } : {}),
        ...(args.host ? { host: String(args.host) } : {}),
        ...(args.provider ? { provider: String(args.provider) } : {}),
        ...(args.cwd ? { cwd: String(args.cwd) } : {}),
        ...(args.limit !== undefined ? { limit: Number(args.limit) } : {}),
      });
    }
    if (name === "peer_peek") {
      return bridgeApi("POST", "/api/peer-coordination/peek", {
        caller,
        peerIds: Array.isArray(args.peerIds) ? args.peerIds : [],
        ...(args.query ? { query: String(args.query) } : {}),
      });
    }
    if (name === "peer_ask") {
      const requestedWait = args.waitSec !== undefined ? Number(args.waitSec) : 45;
      const safeWaitSec = Number.isFinite(requestedWait)
        ? Math.max(0, Math.min(110, Math.round(requestedWait)))
        : 45;
      return bridgeApi("POST", "/api/peer-coordination/ask", {
        caller,
        ...(Array.isArray(args.peerIds) ? { peerIds: args.peerIds } : {}),
        ...(args.broadcast ? { broadcast: String(args.broadcast) } : {}),
        question: String(args.question || ""),
        ...(args.delivery ? { delivery: String(args.delivery) } : {}),
        waitSec: safeWaitSec,
      });
    }
    if (name === "peer_reply") {
      return bridgeApi("POST", "/api/peer-coordination/reply", {
        caller,
        inquiryId: String(args.inquiryId || ""),
        answer: String(args.answer || ""),
      });
    }
    if (name === "schedule_list") {
      const qs = new URLSearchParams();
      if (args.category) qs.set("category", String(args.category));
      if (args.status) qs.set("status", String(args.status));
      if (args.host) qs.set("host", String(args.host));
      if (args.includeDisabled !== undefined) {
        qs.set("includeDisabled", args.includeDisabled ? "1" : "0");
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return bridgeApi("GET", `/api/schedules${suffix}`);
    }
    if (name === "schedule_create") {
      const target = {
        host: String(args.host || ctx.parentHost || "@local"),
        cwd: String(args.cwd || ctx.parentCwd || ""),
        provider: String(args.provider || ctx.parentProvider || "codex"),
        prompt: String(args.prompt || ""),
        ...(args.model !== undefined ? { model: String(args.model) } : {}),
        ...(args.effort !== undefined ? { effort: String(args.effort) } : {}),
        ...(args.permissionMode !== undefined
          ? { permissionMode: String(args.permissionMode) }
          : {}),
        ...(args.agyProfile !== undefined
          ? { agyProfile: String(args.agyProfile) }
          : {}),
        ...(args.codexProfile !== undefined
          ? { codexProfile: String(args.codexProfile) }
          : {}),
      };
      const guardrails = {
        ...(args.maxRunsPerDay !== undefined
          ? { maxRunsPerDay: Number(args.maxRunsPerDay) }
          : {}),
        ...(args.maxTotalRuns !== undefined
          ? { maxTotalRuns: Number(args.maxTotalRuns) }
          : {}),
        ...(args.overlapPolicy !== undefined
          ? { overlapPolicy: String(args.overlapPolicy) }
          : {}),
      };
      return bridgeApi("POST", "/api/schedules", {
        title: String(args.title || ""),
        ...(args.description !== undefined
          ? { description: String(args.description) }
          : {}),
        category: String(args.category || "autonomous"),
        scheduleType: String(args.scheduleType || ""),
        ...(args.runAt !== undefined ? { runAt: String(args.runAt) } : {}),
        ...(args.cronExpr !== undefined
          ? { cronExpr: String(args.cronExpr) }
          : {}),
        ...(args.intervalMinutes !== undefined
          ? { intervalMinutes: Number(args.intervalMinutes) }
          : {}),
        ...(args.timezone !== undefined
          ? { timezone: String(args.timezone) }
          : {}),
        ...(args.enabled !== undefined ? { enabled: Boolean(args.enabled) } : {}),
        target,
        ...(Object.keys(guardrails).length ? { guardrails } : {}),
        origin: {
          source: "agent",
          parentKey: ctx.parentKey,
          parentSessionId: ctx.parentSessionId,
          parentProvider: ctx.parentProvider,
        },
      });
    }
    if (name === "schedule_update") {
      const id = encodeURIComponent(String(args.scheduleId || "").trim());
      if (!id) throw new Error("scheduleId is required");
      const patch = {};
      for (const field of [
        "title",
        "description",
        "category",
        "scheduleType",
        "runAt",
        "cronExpr",
        "timezone",
      ]) {
        if (args[field] !== undefined) patch[field] = String(args[field]);
      }
      if (args.intervalMinutes !== undefined) {
        patch.intervalMinutes = Number(args.intervalMinutes);
      }
      if (args.enabled !== undefined) patch.enabled = Boolean(args.enabled);
      const target = {};
      for (const field of [
        "host",
        "cwd",
        "provider",
        "prompt",
        "model",
        "effort",
        "permissionMode",
        "agyProfile",
        "codexProfile",
      ]) {
        if (args[field] !== undefined) target[field] = String(args[field]);
      }
      if (Object.keys(target).length) patch.target = target;
      const guardrails = {};
      if (args.maxRunsPerDay !== undefined) {
        guardrails.maxRunsPerDay = Number(args.maxRunsPerDay);
      }
      if (args.maxTotalRuns !== undefined) {
        guardrails.maxTotalRuns = Number(args.maxTotalRuns);
      }
      if (args.overlapPolicy !== undefined) {
        guardrails.overlapPolicy = String(args.overlapPolicy);
      }
      if (Object.keys(guardrails).length) patch.guardrails = guardrails;
      return bridgeApi("PATCH", `/api/schedules/${id}`, patch);
    }
    if (name === "schedule_pause") {
      const id = encodeURIComponent(String(args.scheduleId || "").trim());
      if (!id) throw new Error("scheduleId is required");
      return bridgeApi("POST", `/api/schedules/${id}/pause`);
    }
    if (name === "schedule_resume") {
      const id = encodeURIComponent(String(args.scheduleId || "").trim());
      if (!id) throw new Error("scheduleId is required");
      return bridgeApi("POST", `/api/schedules/${id}/resume`);
    }
    if (name === "schedule_run") {
      const id = encodeURIComponent(String(args.scheduleId || "").trim());
      if (!id) throw new Error("scheduleId is required");
      return bridgeApi("POST", `/api/schedules/${id}/run`, {
        trigger: "mcp",
        force: Boolean(args.force),
      });
    }
    if (name === "schedule_delete") {
      const id = encodeURIComponent(String(args.scheduleId || "").trim());
      if (!id) throw new Error("scheduleId is required");
      return bridgeApi("DELETE", `/api/schedules/${id}`);
    }
    if (name === "compute_overview") {
      const qs = new URLSearchParams();
      qs.set("window", String(args.window || "1h"));
      if (args.host) qs.set("host", String(args.host));
      const effectiveCwd =
        args.cwd !== undefined ? String(args.cwd) : ctx.parentCwd || "";
      if (effectiveCwd) qs.set("cwd", effectiveCwd);
      if (args.onlyActionable) qs.set("onlyActionable", "1");
      return bridgeApi("GET", `/api/resource-stats/diagnose?${qs.toString()}`);
    }
    throw new Error(`Unknown tool: ${name}`);
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return null;
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions:
            "Use subagent_spawn to delegate work to Codex (GPT), Claude Code, or Antigravity (Gemini) subagents managed by SCOPE (prefer isolation='readonly' for audits and 'worktree' for code edits). " +
            "Use peer_list, peer_peek, peer_ask, and peer_reply to coordinate with other live or same-directory resident/recent sessions across Claude, Codex, and Antigravity (always prefer zero-disturbance peer_peek before peer_ask, and reply promptly with peer_reply when receiving a [SCOPE 跨会话协调询问] inquiry). " +
            "Use schedule_list, schedule_create, schedule_update, schedule_pause, schedule_resume, schedule_run, and schedule_delete to manage autonomous recurring, cron, or one-shot calendar tasks in SCOPE. " +
            "Use compute_overview before launching GPU training/eval/simulation jobs to select idle hosts/GPUs and after steady-state startup to audit rolling average GPU compute/VRAM/CPU utilization and fix low-utilization bottlenecks.",
        },
      };
    }
    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
    }
    if (method === "tools/call") {
      try {
        const result = await callTool(params?.name, params?.arguments || {});
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          },
        };
      } catch (error) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: `Error: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
          },
        };
      }
    }
    if (isNotification) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  };
}

function runStdioServer() {
  const handle = createMcpHandler();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const writeLine = (obj) => {
    if (!obj) return;
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      writeLine({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    Promise.resolve(handle(msg))
      .then(writeLine)
      .catch((err) => {
        if (msg?.id !== undefined && msg?.id !== null) {
          writeLine({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          });
        }
      });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runStdioServer();
}
