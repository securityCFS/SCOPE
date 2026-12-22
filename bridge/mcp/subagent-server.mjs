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
          enum: ["queue", "steer"],
          default: "queue",
          description: "'queue' waits for current turn end; 'steer' interrupts/redirects mid-turn when supported.",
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
        mode: args.mode || "queue",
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
            "Use subagent_spawn to delegate work to Codex (GPT), Claude Code, or Antigravity (Gemini) subagents managed by SCOPE. " +
            "Always prefer isolation='readonly' for audits/research and isolation='worktree' for code edits so the main project directory stays clean.",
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
