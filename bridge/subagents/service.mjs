import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LOCAL_HOST } from "../../lib/execution-host.js";
import {
  SUBAGENT_WORKTREE_SEGMENT,
  isSubagentWorktreePath,
} from "../../lib/subagent-detect.js";
import { catalogKey } from "../session-catalog/catalog.mjs";
import { createGitRunner } from "../plugins/git-runner.mjs";

export { SUBAGENT_WORKTREE_SEGMENT, isSubagentWorktreePath };
export const VALID_SUBAGENT_PROVIDERS = ["codex", "claude", "antigravity"];
export const VALID_ISOLATION_MODES = ["readonly", "worktree", "shared"];
export const MAX_SUBAGENT_DEPTH = Math.max(
  1,
  Math.min(5, Number(process.env.SCOPE_MAX_SUBAGENT_DEPTH || 2) || 2),
);
export const MAX_CONCURRENT_PER_PARENT = Math.max(
  1,
  Math.min(12, Number(process.env.SCOPE_MAX_SUBAGENTS_PER_PARENT || 4) || 4),
);
const MAX_STORED_SUBAGENTS = 300;
const MAX_DIFF_CHARS = 48_000;
const MAX_SUMMARY_CHARS = 4_000;
const ACTIVE_STATUSES = new Set([
  "launching",
  "running",
  "working",
  "waiting_permission",
  "stopping",
  "finishing",
]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped"]);
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const SAFETY_BLOCK_CODES = new Set([
  "claude_policy_refusal",
  "claude_risk_control",
  "claude_account_restricted",
  "claude_classifier_blocked",
  "claude_auth_error",
  "claude_billing_error",
]);
const FAIL_FAST_ERROR_CODES = new Set([
  ...SAFETY_BLOCK_CODES,
  "claude_rate_limit",
]);
const DEFAULT_CLAUDE_VERIFY_STARTUP_SEC = 10;
const DEFAULT_STARTUP_VERIFY_POLL_MS = 800;
const DEFAULT_INIT_TIMEOUT_MS = 45_000;
const DEFAULT_FIRST_FRAME_TIMEOUT_MS = 90_000;
const DEFAULT_API_STALL_TIMEOUT_MS = 150_000;
const DEFAULT_WAIT_POLL_MS = 1_500;

function normalizePathKey(value = "") {
  const norm = String(value || "").trim().replace(/\\/g, "/");
  if (!norm) return "";
  return norm.length > 1 ? norm.replace(/\/+$/, "") : norm;
}

function isPathWithin(candidatePath, basePath) {
  const cand = normalizePathKey(candidatePath);
  const base = normalizePathKey(basePath);
  if (!cand || !base) return false;
  return cand === base || cand.startsWith(`${base}/`);
}

function slugify(value, maxLen = 28) {
  return (
    String(value || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, maxLen) || "task"
  );
}

function repoHash(repoRoot) {
  return createHash("sha256").update(String(repoRoot || "")).digest("hex").slice(0, 10);
}

function clip(value, maxLen) {
  const text = String(value || "").trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}\n…[已截断]`;
}

function summarizeInput(input) {
  if (typeof input === "string") return clip(input, 120);
  if (input && typeof input === "object") {
    for (const key of ["command", "cmd", "path", "file_path", "Path", "pattern", "query", "description", "Role"]) {
      const v = input[key];
      if (typeof v === "string" && v.trim()) return clip(v.trim().split(/\r?\n/)[0], 100);
    }
    try {
      return clip(JSON.stringify(input), 120);
    } catch {
      return "";
    }
  }
  return "";
}

function stringifyPreview(value, maxLen = 4000) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return clip(value, maxLen);
  try {
    return clip(JSON.stringify(value, null, 2), maxLen);
  } catch {
    return clip(String(value), maxLen);
  }
}

export function normalizeCliConversationSteps(session, fallbackPrompt = "") {
  const steps = [];
  let seq = 0;
  const turns = Array.isArray(session?.turns) ? session.turns : [];
  if (!turns.length && fallbackPrompt) {
    steps.push({ id: "prompt-0", kind: "prompt", title: "委派任务", text: clip(fallbackPrompt, 6000) });
    return steps;
  }
  for (const turn of turns) {
    if (turn.prompt) {
      seq += 1;
      steps.push({
        id: `prompt-${seq}`,
        kind: "prompt",
        title: seq === 1 ? "委派任务" : "追问 / 引导",
        text: clip(turn.prompt, 6000),
        timestamp: turn.createdAt || null,
      });
    }
    for (const ev of turn.events || []) {
      if (!ev || typeof ev !== "object") continue;
      seq += 1;
      if (ev.kind === "thinking" && ev.text) {
        steps.push({
          id: `think-${seq}`,
          kind: "thinking",
          title: "内部思考",
          text: clip(ev.text, 6000),
          timestamp: ev.at || null,
        });
      } else if (ev.kind === "tool") {
        const name = String(ev.name || ev.toolName || "tool");
        steps.push({
          id: `tool-${seq}`,
          kind: /bash|command|shell/i.test(name) ? "command" : "tool",
          toolName: name,
          title: name,
          summary: summarizeInput(ev.input),
          inputPreview: stringifyPreview(ev.input, 3000),
          output: stringifyPreview(ev.output ?? ev.result, 4000),
          status: ev.status || (ev.isError ? "failed" : "completed"),
          isError: Boolean(ev.isError),
          timestamp: ev.at || null,
        });
      } else if (ev.kind === "assistant" && ev.text) {
        steps.push({
          id: `asst-${seq}`,
          kind: "assistant",
          title: "阶段回复",
          text: clip(ev.text, 12_000),
          timestamp: ev.at || null,
        });
      } else if (ev.kind === "user" && ev.text) {
        steps.push({
          id: `user-${seq}`,
          kind: "prompt",
          title: "追问 / 引导",
          text: clip(ev.text, 6000),
          timestamp: ev.at || null,
        });
      } else if (ev.kind === "error" && ev.text) {
        steps.push({
          id: `err-${seq}`,
          kind: "error",
          title: "执行错误",
          text: clip(ev.text, 4000),
          isError: true,
          timestamp: ev.at || null,
        });
      }
    }
    if (turn.text && (!steps.length || steps.at(-1)?.kind !== "assistant" || steps.at(-1)?.text !== clip(turn.text, 12_000))) {
      seq += 1;
      steps.push({
        id: `final-${seq}`,
        kind: "assistant",
        title: "最终回复",
        text: clip(turn.text, 16_000),
        timestamp: turn.completedAt || turn.createdAt || null,
      });
    }
    if (turn.error) {
      seq += 1;
      steps.push({
        id: `turn-err-${seq}`,
        kind: "error",
        title: "执行错误",
        text: clip(turn.error, 4000),
        isError: true,
        timestamp: turn.completedAt || null,
      });
    }
  }
  return steps;
}

export function normalizeDialogueMessagesToSteps(messages, fallbackPrompt = "") {
  const steps = [];
  let seq = 0;
  for (const msg of messages || []) {
    if (!msg || typeof msg !== "object") continue;
    const role = msg.role || msg.kind || "";
    const text = String(msg.text || "").trim();
    if (role === "user") {
      if (!text) continue;
      seq += 1;
      steps.push({
        id: `u-${seq}`,
        kind: "prompt",
        title: seq === 1 ? "委派任务" : "追问 / 引导",
        text: clip(text, 6000),
        timestamp: msg.createdAt || msg.timestamp || null,
      });
    } else if (role === "reasoning" || role === "thinking") {
      if (!text) continue;
      seq += 1;
      steps.push({
        id: `th-${seq}`,
        kind: "thinking",
        title: "内部思考",
        text: clip(text, 6000),
        timestamp: msg.createdAt || msg.timestamp || null,
      });
    } else if (role === "tool" || role === "command" || role === "activity") {
      seq += 1;
      steps.push({
        id: `act-${seq}`,
        kind: role === "command" ? "command" : "tool",
        toolName: msg.toolName || msg.title || role,
        title: msg.title || msg.toolName || "工具执行",
        summary: clip(msg.activity || msg.summary || text.split(/\r?\n/)[0] || "", 120),
        output: clip(text, 4000),
        status: msg.isError ? "failed" : "completed",
        isError: Boolean(msg.isError),
        timestamp: msg.createdAt || msg.timestamp || null,
      });
    } else if (role === "assistant") {
      if (msg.thinking) {
        seq += 1;
        steps.push({
          id: `mth-${seq}`,
          kind: "thinking",
          title: "内部思考",
          text: clip(msg.thinking, 6000),
          timestamp: msg.createdAt || null,
        });
      }
      if (Array.isArray(msg.toolCalls)) {
        for (const tc of msg.toolCalls) {
          seq += 1;
          steps.push({
            id: `tc-${seq}`,
            kind: /command|bash|shell/i.test(String(tc.name || "")) ? "command" : "tool",
            toolName: String(tc.name || "tool"),
            title: String(tc.name || "tool"),
            summary: clip(tc.summary || summarizeInput(tc.args), 120),
            inputPreview: stringifyPreview(tc.args, 3000),
            status: "completed",
            timestamp: msg.createdAt || null,
          });
        }
      }
      if (text) {
        seq += 1;
        steps.push({
          id: `a-${seq}`,
          kind: "assistant",
          title: "回复",
          text: clip(text, 16_000),
          timestamp: msg.createdAt || msg.timestamp || null,
        });
      }
    } else if (role === "error") {
      seq += 1;
      steps.push({
        id: `e-${seq}`,
        kind: "error",
        title: "执行错误",
        text: clip(text || msg.errorDetail || "执行错误", 4000),
        isError: true,
        timestamp: msg.createdAt || msg.timestamp || null,
      });
    }
  }
  if (!steps.length && fallbackPrompt) {
    steps.push({ id: "prompt-0", kind: "prompt", title: "委派任务", text: clip(fallbackPrompt, 6000) });
  }
  return steps;
}

function normalizeStatus(raw, { allowTransientUnknown = false } = {}) {
  const s = String(raw || "").trim().toLowerCase();
  if (["launching", "running", "working", "stopping", "finishing"].includes(s)) return "working";
  if (s === "waiting_permission" || s === "needs_permission" || s === "attention") return "waiting_permission";
  if (s === "completed" || s === "idle") return "completed";
  if (s === "stopped" || s === "offline") return "stopped";
  if (s === "failed" || s === "error" || s === "not_found") return "failed";
  if (s === "unknown") return allowTransientUnknown ? "working" : "failed";
  return "working";
}

function recommendedActionFor(rec) {
  if (!rec) return "none";
  if (rec.status === "completed") return "none";
  if (rec.status === "waiting_permission") return "approve_permission";
  if (rec.safetyBlocked || rec.health === "safety_blocked") {
    if (rec.errorCode === "claude_auth_error") return "check_claude_auth_or_switch_provider";
    if (rec.errorCode === "claude_risk_control" || rec.errorCode === "claude_account_restricted") {
      return "do_not_retry_claude_switch_provider";
    }
    return "rephrase_or_switch_provider";
  }
  if (rec.health === "stalled") return "retry_narrower_or_switch_provider";
  if (rec.status === "failed") return "inspect_error_and_fallback";
  if (rec.status === "stopped") return "none";
  return "wait_more";
}

function summarizeActivity(rec, now = Date.now()) {
  const act = rec.activity && typeof rec.activity === "object" ? rec.activity : null;
  const elapsedSec = rec.createdAt ? Math.max(0, Math.round((now - rec.createdAt) / 1000)) : 0;
  const lastBeat = Math.max(
    Number(act?.lastProgressAt) || 0,
    Number(act?.lastEventAt) || 0,
    Number(rec.lastProgressAt) || 0,
  );
  const silentSec = lastBeat > 0
    ? Math.max(0, Math.round((now - lastBeat) / 1000))
    : elapsedSec;
  return {
    phase: String(act?.phase || rec.health || rec.status || "working"),
    initialized: Boolean(act?.initializedAt),
    frameCount: Number(act?.frameCount) || 0,
    thinkingTokens: Number(act?.thinkingTokens) || 0,
    thinkingChars: Number(act?.thinkingChars) || 0,
    textChars: Number(act?.textChars) || 0,
    toolCalls: Number(act?.toolCalls) || 0,
    activeToolCount: Number(act?.activeToolCount) || 0,
    apiRetryCount: Number(act?.apiRetryCount) || 0,
    safetyBlockCount: Array.isArray(act?.safetyBlocks) ? act.safetyBlocks.length : (rec.safetyBlocks?.length || 0),
    elapsedSec,
    silentSec,
    lastProgressAt: lastBeat || null,
  };
}

function buildSubagentPrompt({ prompt, role, isolation, parentProvider, parentCwd, worktreePath, branch }) {
  const directives = [
    `[SCOPE 跨模型 Subagent 委派]`,
    `角色：${role || "Specialist Subagent"}`,
    `父会话来源：${parentProvider || "agent"}`,
    isolation === "readonly"
      ? `隔离模式：只读（readonly）— 严禁修改、新建或删除任何代码文件，仅分析并返回结论与建议。`
      : isolation === "worktree"
        ? `隔离模式：独立 Git Worktree（${worktreePath}，分支 ${branch}）— 你可以在当前隔离目录内自由修改与运行测试，严禁改动主目录 ${parentCwd}。`
        : `隔离模式：共享目录（${parentCwd}）— 请专注委派范围，完成后清晰列出修改的文件与验证结果。`,
    `输出要求：完成后请给出简洁、结构化的最终汇报（结论、关键改动/证据、风险或待确认项），避免冗长过程复述。`,
  ];
  return `${directives.join("\n")}\n\n## 任务指令\n${String(prompt || "").trim()}`;
}

export class CrossModelSubagentService {
  constructor({
    stateDirectory,
    runHostCommand,
    runSshCommand,
    getSnapshot,
    cliConversations,
    sessionCatalog,
    appServerManager,
    spawnSession,
    sendSession,
    readSession,
    loadCodexDialogue = null,
    listProviderModels = null,
    notifyClients = null,
    maxDepth = MAX_SUBAGENT_DEPTH,
    maxConcurrentPerParent = MAX_CONCURRENT_PER_PARENT,
    hostStateRoot = path.join(os.homedir(), ".local", "state", "scope"),
    claudeVerifyStartupSec = DEFAULT_CLAUDE_VERIFY_STARTUP_SEC,
    startupVerifyPollMs = DEFAULT_STARTUP_VERIFY_POLL_MS,
    initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
    firstFrameTimeoutMs = DEFAULT_FIRST_FRAME_TIMEOUT_MS,
    apiStallTimeoutMs = DEFAULT_API_STALL_TIMEOUT_MS,
    waitPollMs = DEFAULT_WAIT_POLL_MS,
  }) {
    this.stateDirectory = stateDirectory;
    this.hostStateRoot = hostStateRoot;
    this.filename = path.join(stateDirectory, "subagents.json");
    this.tokenFile = path.join(stateDirectory, "subagent-mcp-token");
    this.runHostCommand = runHostCommand;
    this.runSshCommand = runSshCommand;
    this.runGit = createGitRunner({ runSshCommand });
    this.getSnapshot = getSnapshot;
    this.cliConversations = cliConversations;
    this.sessionCatalog = sessionCatalog;
    this.appServerManager = appServerManager;
    this.spawnSession = spawnSession;
    this.sendSession = sendSession;
    this.readSession = readSession;
    this.loadCodexDialogue = loadCodexDialogue;
    this.listProviderModels = listProviderModels;
    this.notifyClients = notifyClients;
    this.maxDepth = maxDepth;
    this.maxConcurrentPerParent = maxConcurrentPerParent;
    this.claudeVerifyStartupSec = claudeVerifyStartupSec;
    this.startupVerifyPollMs = startupVerifyPollMs;
    this.initTimeoutMs = initTimeoutMs;
    this.firstFrameTimeoutMs = firstFrameTimeoutMs;
    this.apiStallTimeoutMs = apiStallTimeoutMs;
    this.waitPollMs = waitPollMs;
    this.records = new Map();
    this.writes = Promise.resolve();
    this.authToken = "";
  }

  async load() {
    await mkdir(this.stateDirectory, { recursive: true });
    try {
      const raw = JSON.parse(await readFile(this.filename, "utf8"));
      if (Array.isArray(raw)) {
        for (const rec of raw) {
          if (rec?.id) this.records.set(rec.id, rec);
        }
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.error("[scope-subagents] load failed:", error.message);
      }
    }
    await this.#ensureToken();
    return this;
  }

  async #ensureToken() {
    try {
      const existing = (await readFile(this.tokenFile, "utf8")).trim();
      if (existing.length >= 32) {
        this.authToken = existing;
      }
    } catch {
      /* generate below */
    }
    if (!this.authToken) {
      this.authToken = randomBytes(32).toString("hex");
      await writeFile(this.tokenFile, `${this.authToken}\n`, { mode: 0o600 });
    }
    // Also mirror into ~/.local/state/scope/subagent-mcp-token on POSIX so any local CLI MCP server finds it effortlessly
    if (process.platform !== "win32") {
      try {
        const homeToken = path.join(os.homedir(), ".local", "state", "scope", "subagent-mcp-token");
        if (path.resolve(homeToken) !== path.resolve(this.tokenFile)) {
          await mkdir(path.dirname(homeToken), { recursive: true, mode: 0o700 });
          await writeFile(homeToken, `${this.authToken}\n`, { mode: 0o600 });
        }
      } catch {
        /* ignore mirror failure in restricted environments */
      }
    }
  }

  verifyToken(headerValue) {
    if (!this.authToken) return false;
    const raw = String(headerValue || "").trim();
    return raw.length > 0 && raw === this.authToken;
  }

  save() {
    const ordered = [...this.records.values()]
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      .slice(-MAX_STORED_SUBAGENTS);
    if (ordered.length < this.records.size) {
      this.records = new Map(ordered.map((r) => [r.id, r]));
    }
    const payload = JSON.stringify(ordered, null, 2) + "\n";
    this.writes = this.writes
      .catch(() => {})
      .then(async () => {
        await mkdir(path.dirname(this.filename), { recursive: true });
        const tmp = `${this.filename}.tmp`;
        await writeFile(tmp, payload, { mode: 0o600 });
        await rename(tmp, this.filename);
      });
    return this.writes;
  }

  /** Find if a given session (by childKey or host+provider+sessionId) is a registered cross-model subagent. */
  lookupChild({ key = "", host = "", provider = "", sessionId = "" } = {}) {
    for (const rec of this.records.values()) {
      if (key && rec.childKey && rec.childKey === key) return this.#subagentMeta(rec);
      if (
        sessionId &&
        rec.childSessionId &&
        rec.childSessionId === sessionId &&
        (!provider || rec.provider === provider) &&
        (!host || rec.host === host)
      ) {
        return this.#subagentMeta(rec);
      }
    }
    return null;
  }

  #subagentMeta(rec) {
    return {
      subagentId: rec.id,
      parentKey: rec.parentKey || "",
      parentProvider: rec.parentProvider || "",
      parentSessionId: rec.parentSessionId || "",
      parentCwd: rec.parentCwd || "",
      role: rec.role || "",
      isolation: rec.isolation || "readonly",
      worktreePath: rec.worktreePath || "",
      branch: rec.branch || "",
      depth: rec.depth || 1,
    };
  }

  /** Write host-side marker ~/.local/state/scope/subagents/<provider>-<sessionId>.json so all SCOPE instances hide it from main sidebar. */
  async #writeHostMarker(rec) {
    if (!rec.childSessionId || !SAFE_ID_RE.test(rec.childSessionId)) return;
    const markerData = {
      subagentId: rec.id,
      parentKey: rec.parentKey || "",
      parentProvider: rec.parentProvider || "",
      parentSessionId: rec.parentSessionId || "",
      parentCwd: rec.parentCwd || "",
      childProvider: rec.provider,
      childSessionId: rec.childSessionId,
      childKey: rec.childKey || "",
      role: rec.role || "",
      model: rec.model || "",
      isolation: rec.isolation || "readonly",
      worktreePath: rec.worktreePath || "",
      branch: rec.branch || "",
      depth: rec.depth || 1,
      status: rec.status || "working",
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    };
    const filename = `${rec.provider}-${rec.childSessionId}.json`;
    if (rec.host === LOCAL_HOST) {
      try {
        const dir = path.join(this.hostStateRoot, "subagents");
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const target = path.join(dir, filename);
        const tmp = `${target}.tmp`;
        await writeFile(tmp, JSON.stringify(markerData, null, 2) + "\n", { mode: 0o600 });
        await rename(tmp, target);
      } catch {
        /* ignore local marker failure */
      }
      return;
    }
    if (!this.runHostCommand) return;
    const payloadB64 = Buffer.from(JSON.stringify(markerData), "utf8").toString("base64");
    const py = [
      "import base64, os",
      "from pathlib import Path",
      `d = Path.home() / '.local/state/scope/subagents'`,
      "d.mkdir(parents=True, exist_ok=True, mode=0o700)",
      `t = d / ${JSON.stringify(filename)}`,
      `tmp = t.with_suffix('.tmp')`,
      `tmp.write_bytes(base64.b64decode(${JSON.stringify(payloadB64)}))`,
      "os.chmod(tmp, 0o600)",
      "tmp.replace(t)",
    ].join("\n");
    try {
      await this.runHostCommand(rec.host, "python3 -", py, 10_000, 32_000);
    } catch {
      /* best effort; local subagents.json still tracks it */
    }
  }

  async #resolveHostHome(host) {
    if (host === LOCAL_HOST) return os.homedir();
    const res = await this.runHostCommand(host, 'printf "%s" "$HOME"', "", 8_000, 4096);
    if (res.code !== 0 || !res.stdout.trim()) {
      throw new Error(`无法获取目标主机 ${host} 的主目录`);
    }
    return res.stdout.trim();
  }

  async #runGitOrThrow(host, cwd, args, options = {}) {
    const res = await this.runGit(host, cwd, args, options);
    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout || `git 退出码 ${res.code}`).trim();
      throw new Error(detail.slice(0, 600));
    }
    return res.stdout || "";
  }

  /** Create an isolated Git worktree strictly under ~/.local/state/scope/subagent-worktrees/ (never in the user's repo or ~/codespace). */
  async #createOffRepoWorktree({ host, parentCwd, subagentId, role }) {
    let repoRoot = "";
    try {
      repoRoot = (
        await this.#runGitOrThrow(host, parentCwd, ["rev-parse", "--show-toplevel"])
      ).trim();
    } catch (error) {
      if (/not a git repository/i.test(String(error?.message || ""))) {
        throw new Error(
          `目录 ${parentCwd} 不是 Git 仓库，无法创建隔离 Worktree；只读调研请使用 isolation: "readonly"，确认需共享写入请显式指定 isolation: "shared"`,
        );
      }
      throw error;
    }
    const baseHead = (
      await this.#runGitOrThrow(host, repoRoot, ["rev-parse", "HEAD"])
    ).trim();
    const hostHome = await this.#resolveHostHome(host);
    const isWin = host === LOCAL_HOST && process.platform === "win32";
    const pathMod = isWin ? path.win32 : path.posix;
    const repoName = slugify(pathMod.basename(repoRoot), 24);
    const shortId = subagentId.slice(0, 12);
    const roleSlug = slugify(role, 20);
    const branch = `scope-sub/${roleSlug}-${shortId}`;
    const wtRoot = pathMod.join(
      host === LOCAL_HOST
        ? this.hostStateRoot
        : pathMod.join(hostHome, ".local", "state", "scope"),
      "subagent-worktrees",
      `${repoName}-${repoHash(repoRoot)}`,
    );
    const worktreePath = pathMod.join(wtRoot, shortId);

    // Ensure parent state directory exists on target host
    if (host === LOCAL_HOST) {
      await mkdir(wtRoot, { recursive: true, mode: 0o700 });
    } else {
      const mk = await this.runHostCommand(
        host,
        `mkdir -p -- '${wtRoot.replaceAll("'", `'"'"'`)}'`,
        "",
        8_000,
        4096,
      );
      if (mk.code !== 0) {
        throw new Error(`创建子代理隔离目录失败：${mk.stderr || mk.stdout}`);
      }
    }
    await this.#runGitOrThrow(
      host,
      repoRoot,
      ["worktree", "add", "-b", branch, worktreePath, baseHead],
      { timeoutMs: 30_000 },
    );
    return { repoRoot, baseHead, worktreePath, branch };
  }

  async #cleanupWorktree(rec, { save = true } = {}) {
    if (!rec.worktreePath || !rec.repoRoot || rec.worktreeCleaned) return { cleaned: false };
    try {
      await this.#runGitOrThrow(
        rec.host,
        rec.repoRoot,
        ["worktree", "remove", "--force", rec.worktreePath],
        { timeoutMs: 20_000 },
      );
    } catch {
      if (isSubagentWorktreePath(rec.worktreePath)) {
        if (rec.host === LOCAL_HOST) {
          await rm(rec.worktreePath, { recursive: true, force: true }).catch(() => {});
        } else if (this.runHostCommand) {
          const sq = rec.worktreePath.replaceAll("'", `'"'"'`);
          await this.runHostCommand(rec.host, `rm -rf -- '${sq}'`, "", 20_000, 4096).catch(() => {});
        }
      }
    }
    await this.runGit(rec.host, rec.repoRoot, ["worktree", "prune"]).catch(() => {});
    if (rec.branch) {
      await this.runGit(rec.host, rec.repoRoot, ["branch", "-D", rec.branch]).catch(() => {});
    }
    if (rec.host === LOCAL_HOST && isSubagentWorktreePath(rec.worktreePath)) {
      const parentGroup = path.dirname(rec.worktreePath);
      if (isSubagentWorktreePath(parentGroup)) {
        await rmdir(parentGroup).catch(() => {});
      }
    }
    rec.worktreeCleaned = true;
    rec.updatedAt = Date.now();
    if (save) await this.save();
    return { cleaned: true, worktreePath: rec.worktreePath, branch: rec.branch };
  }

  async #ensureHostMarker(rec) {
    if (!rec?.childSessionId || !SAFE_ID_RE.test(rec.childSessionId)) return;
    if (rec.host === LOCAL_HOST) {
      const target = path.join(this.hostStateRoot, "subagents", `${rec.provider}-${rec.childSessionId}.json`);
      try {
        await access(target);
        return;
      } catch {
        /* write below */
      }
      await this.#writeHostMarker(rec);
    }
  }

  async #worktreeExists(host, worktreePath) {
    if (!worktreePath) return false;
    if (host === LOCAL_HOST) {
      try {
        await access(worktreePath);
        return true;
      } catch {
        return false;
      }
    }
    if (!this.runHostCommand) return false;
    const sq = worktreePath.replaceAll("'", `'"'"'`);
    const res = await this.runHostCommand(
      host,
      `test -d -- '${sq}' && printf 1 || printf 0`,
      "",
      8_000,
      64,
    ).catch(() => ({ code: 1, stdout: "" }));
    return res.code === 0 && res.stdout.trim() === "1";
  }

  #collectActiveCwdsByHost() {
    const byHost = new Map();
    for (const rec of this.records.values()) {
      if (!ACTIVE_STATUSES.has(rec.status)) continue;
      const host = rec.host || LOCAL_HOST;
      let list = byHost.get(host);
      if (!list) {
        list = [];
        byHost.set(host, list);
      }
      if (rec.cwd) list.push({ id: rec.id, path: rec.cwd });
      if (rec.worktreePath && rec.worktreePath !== rec.cwd) {
        list.push({ id: rec.id, path: rec.worktreePath });
      }
    }
    return byHost;
  }

  async #inspectWorktree(rec, activeByHost) {
    const wtPath = rec.worktreePath || "";
    const host = rec.host || LOCAL_HOST;
    const activeEntries = activeByHost.get(host) || [];
    const usedByIds = [
      ...new Set(
        activeEntries
          .filter((entry) => isPathWithin(entry.path, wtPath))
          .map((entry) => entry.id),
      ),
    ];
    if (usedByIds.length > 0) {
      return {
        exists: true,
        inUse: true,
        usedByIds,
        dirty: true,
        hasCodeChanges: false,
        trackedModified: 0,
        untracked: 0,
        unmergedCommits: 0,
      };
    }
    const exists = await this.#worktreeExists(host, wtPath);
    if (!exists) {
      return {
        exists: false,
        inUse: false,
        usedByIds: [],
        dirty: false,
        hasCodeChanges: false,
        trackedModified: 0,
        untracked: 0,
        unmergedCommits: 0,
      };
    }
    const statusRes = await this.runGit(host, wtPath, ["status", "--porcelain"], {
      timeoutMs: 12_000,
    }).catch(() => ({ code: 1, stdout: "", stderr: "git status failed" }));
    if (statusRes.code !== 0) {
      return {
        exists: true,
        inUse: false,
        usedByIds: [],
        dirty: true,
        hasCodeChanges: true,
        inspectError: true,
        trackedModified: 0,
        untracked: 0,
        unmergedCommits: 0,
      };
    }
    let trackedModified = 0;
    let untracked = 0;
    for (const line of String(statusRes.stdout || "").split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (line.startsWith("??")) untracked += 1;
      else trackedModified += 1;
    }
    let unmergedCommits = 0;
    if (rec.baseHead) {
      const revRes = await this.runGit(
        host,
        wtPath,
        ["rev-list", "--count", `${rec.baseHead}..HEAD`],
        { timeoutMs: 8_000 },
      ).catch(() => ({ code: 1, stdout: "" }));
      if (revRes.code === 0) {
        const parsed = Number.parseInt(String(revRes.stdout || "").trim(), 10);
        if (Number.isFinite(parsed) && parsed > 0) unmergedCommits = parsed;
      }
    }
    const hasCodeChanges = trackedModified > 0 || unmergedCommits > 0;
    return {
      exists: true,
      inUse: false,
      usedByIds: [],
      dirty: hasCodeChanges || untracked > 0,
      hasCodeChanges,
      trackedModified,
      untracked,
      unmergedCommits,
    };
  }

  async #collectLocalMarkerSessionSet() {
    const out = new Set();
    const dir = path.join(this.hostStateRoot, "subagents");
    try {
      const files = await readdir(dir);
      for (const name of files) {
        if (!name.endsWith(".json")) continue;
        try {
          const data = JSON.parse(await readFile(path.join(dir, name), "utf8"));
          const prov = String(data?.childProvider || "").trim().toLowerCase();
          const sid = String(data?.childSessionId || "").trim();
          if (prov && sid) out.add(`${LOCAL_HOST}|${prov}|${sid}`);
        } catch {
          /* ignore malformed marker */
        }
      }
    } catch {
      /* ignore missing marker dir */
    }
    return out;
  }

  async #pruneEmptyLocalWorktreeGroups() {
    const root = path.join(this.hostStateRoot, "subagent-worktrees");
    let removed = 0;
    try {
      const entries = await readdir(root, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const full = path.join(root, entry.name);
        try {
          await rmdir(full);
          removed += 1;
        } catch {
          /* non-empty dir stays untouched */
        }
      }
    } catch {
      /* ignore missing root */
    }
    return removed;
  }

  #resolveParentDepth(parentSessionId, parentKey, envDepth) {
    let depth = Number.isFinite(Number(envDepth)) ? Math.max(0, Math.floor(Number(envDepth))) : 0;
    for (const rec of this.records.values()) {
      if (
        (parentSessionId && rec.childSessionId === parentSessionId) ||
        (parentKey && rec.childKey === parentKey)
      ) {
        depth = Math.max(depth, Number(rec.depth) || 1);
      }
    }
    return depth;
  }

  #matchesParent(rec, { parentKey = "", parentSessionId = "", parentProvider = "", host = "" } = {}) {
    if (host && rec.host && rec.host !== host) return false;
    if (parentSessionId && rec.parentSessionId && rec.parentSessionId === parentSessionId) {
      if (!parentProvider || !rec.parentProvider || rec.parentProvider === parentProvider) return true;
    }
    if (parentKey && rec.parentKey && rec.parentKey === parentKey) return true;
    return false;
  }

  async spawn(input = {}) {
    const provider = String(input.provider || "").trim().toLowerCase();
    if (!VALID_SUBAGENT_PROVIDERS.includes(provider)) {
      throw new Error(`不支持的子代理类型：${provider || "（空）"}（仅支持 codex / claude / antigravity）`);
    }
    const prompt = String(input.prompt || "").trim();
    if (!prompt || prompt.length > 48_000) {
      throw new Error("请提供有效的子代理任务提示词（1–48000 字符）");
    }
    const host = String(input.host || LOCAL_HOST).trim() || LOCAL_HOST;
    const parentCwd = String(input.parentCwd || input.cwd || "").trim();
    if (!parentCwd) {
      throw new Error("缺少工作目录（cwd）");
    }
    const isolation = String(input.isolation || "readonly").trim().toLowerCase();
    if (!VALID_ISOLATION_MODES.includes(isolation)) {
      throw new Error(`不支持的隔离模式：${isolation}（仅支持 readonly / worktree / shared）`);
    }
    const parentProvider = String(input.parentProvider || "").trim().toLowerCase();
    const parentSessionId = String(input.parentSessionId || "").trim();
    const parentKey =
      String(input.parentKey || "").trim() ||
      (parentProvider && parentSessionId ? catalogKey(host, parentProvider, parentSessionId) : "");
    const role = String(input.role || `${provider} subagent`).trim().slice(0, 100);
    const model = String(input.model || "").trim().slice(0, 120);
    const effort = String(input.effort || "").trim().slice(0, 32);
    const agyProfile = String(input.agyProfile || "").trim().slice(0, 64);
    const codexProfile = String(input.codexProfile || input.profile || "").trim().slice(0, 64);

    // Guardrail 1: Recursion depth check (env + registry double check)
    const parentDepth = this.#resolveParentDepth(parentSessionId, parentKey, input.depth);
    const nextDepth = parentDepth + 1;
    if (nextDepth > this.maxDepth) {
      throw new Error(
        `已达到跨模型子代理最大嵌套深度（${this.maxDepth}），拒绝继续套娃派发`,
      );
    }

    // Guardrail 2: Max concurrent active subagents per parent
    if (parentKey || parentSessionId) {
      await this.reconcileAll({ parentKey, parentSessionId, parentProvider, host });
      const activeForParent = [...this.records.values()].filter(
        (rec) =>
          this.#matchesParent(rec, { parentKey, parentSessionId, parentProvider, host }) &&
          ACTIVE_STATUSES.has(rec.status),
      );
      if (activeForParent.length >= this.maxConcurrentPerParent) {
        throw new Error(
          `当前父会话已有 ${activeForParent.length} 个运行中的异构子代理（上限 ${this.maxConcurrentPerParent}），请等待完成或取消后再派发`,
        );
      }
    }

    const id = `xsub-${randomUUID().slice(0, 12)}`;
    let executionCwd = parentCwd;
    let worktreeInfo = null;
    if (isolation === "worktree") {
      worktreeInfo = await this.#createOffRepoWorktree({
        host,
        parentCwd,
        subagentId: id,
        role,
      });
      executionCwd = worktreeInfo.worktreePath;
    }

    const permissionMode =
      String(input.permissionMode || "").trim() ||
      (isolation === "readonly"
        ? "plan"
        : provider === "claude"
          ? "auto"
          : provider === "antigravity"
            ? isolation === "worktree"
              ? "full"
              : "workspace"
            : "auto");

    const wrappedPrompt = buildSubagentPrompt({
      prompt,
      role,
      isolation,
      parentProvider,
      parentCwd,
      worktreePath: worktreeInfo?.worktreePath || "",
      branch: worktreeInfo?.branch || "",
    });

    const createdAt = Date.now();
    const record = {
      id,
      host,
      provider,
      role,
      model,
      effort,
      agyProfile: provider === "antigravity" ? agyProfile : "",
      codexProfile: provider === "codex" ? codexProfile : "",
      isolation,
      parentKey,
      parentProvider,
      parentSessionId,
      parentCwd,
      repoRoot: worktreeInfo?.repoRoot || "",
      baseHead: worktreeInfo?.baseHead || "",
      worktreePath: worktreeInfo?.worktreePath || "",
      branch: worktreeInfo?.branch || "",
      worktreeCleaned: false,
      cwd: executionCwd,
      prompt: clip(prompt, 4000),
      childKey: "",
      childSessionId: "",
      status: "working",
      health: "starting",
      startupVerified: false,
      lastAction: "正在启动子代理…",
      resultSummary: "",
      error: "",
      errorCode: "",
      errorDetail: "",
      safetyBlocked: false,
      safetyBlocks: [],
      activity: null,
      lastProgressAt: null,
      cancelledAt: null,
      waitingPermissions: [],
      depth: nextDepth,
      createdAt,
      updatedAt: createdAt,
      completedAt: null,
    };

    try {
      const spawned = await this.spawnSession({
        host,
        provider,
        cwd: executionCwd,
        prompt: wrappedPrompt,
        model,
        effort,
        permissionMode,
        ...(provider === "antigravity" && agyProfile ? { agyProfile } : {}),
        ...(provider === "codex" && codexProfile ? { codexProfile } : {}),
        subagentDepth: nextDepth,
        subagentOf: this.#subagentMeta(record),
      });
      record.childKey = spawned.key || "";
      record.childSessionId = spawned.sessionId || "";
      record.status = normalizeStatus(spawned.status || "running", { allowTransientUnknown: true });
      record.updatedAt = Date.now();
    } catch (error) {
      if (worktreeInfo) {
        await this.#cleanupWorktree(record).catch(() => {});
      }
      throw error;
    }

    this.records.set(record.id, record);
    await this.save();
    if (record.childSessionId) {
      await this.#writeHostMarker(record);
    }

    // Active startup verification (especially for Claude safety-block / 403 / refusal / init-crash fail-fast):
    // Exits immediately (0ms) if the session already produced progress/events or settled;
    // otherwise polls briefly up to verifyStartupSec to prove Claude actually began executing.
    const requestedVerifySec =
      input.verifyStartupSec !== undefined
        ? Number(input.verifyStartupSec)
        : provider === "claude"
          ? this.claudeVerifyStartupSec
          : 0;
    const verifySec = Number.isFinite(requestedVerifySec)
      ? Math.max(0, Math.min(30, requestedVerifySec))
      : 0;
    if (
      verifySec > 0 &&
      (provider === "claude" || provider === "antigravity") &&
      typeof this.cliConversations?.read === "function" &&
      ACTIVE_STATUSES.has(record.status)
    ) {
      await this.#verifyStartupExecution(record, verifySec * 1000);
    } else if (TERMINAL_STATUSES.has(record.status) || record.status === "waiting_permission") {
      await this.reconcileRecord(record).catch(() => {});
    }

    this.notifyClients?.();
    return this.#publicView(record);
  }

  async #stopHungChild(rec, { errorCode, error, errorDetail = "", health = "stalled", safetyBlocked = false } = {}) {
    if (rec.provider === "claude" || rec.provider === "antigravity") {
      try {
        await this.cliConversations?.control?.({ key: rec.childKey, action: "stop" });
      } catch {
        /* child may already have exited */
      }
    } else if (rec.provider === "codex" && rec.childSessionId) {
      try {
        await this.appServerManager?.interruptTurn?.(rec.host, rec.childSessionId);
      } catch {
        /* already stopped */
      }
    }
    const now = Date.now();
    rec.status = "failed";
    rec.health = health;
    rec.safetyBlocked = Boolean(safetyBlocked);
    rec.errorCode = errorCode || rec.errorCode || "subagent_silent_stall";
    rec.error = clip(error || "子代理执行受阻，已自动中止以防父会话无限等待", 2000);
    if (errorDetail) rec.errorDetail = clip(errorDetail, 4000);
    rec.lastAction = safetyBlocked ? "触发安全/风控拦截（已中止）" : "执行卡死（已自动中止）";
    rec.cancelledAt = now;
    rec.completedAt = rec.completedAt || now;
    rec.updatedAt = now;
    await this.save();
    this.notifyClients?.();
  }

  async #verifyStartupExecution(rec, maxWaitMs) {
    const deadline = Date.now() + maxWaitMs;
    while (true) {
      await this.reconcileRecord(rec).catch(() => {});
      if (
        rec.startupVerified ||
        rec.safetyBlocked ||
        rec.health === "safety_blocked" ||
        rec.health === "stalled" ||
        TERMINAL_STATUSES.has(rec.status) ||
        rec.status === "waiting_permission"
      ) {
        if ((rec.safetyBlocked || rec.health === "safety_blocked") && ACTIVE_STATUSES.has(rec.status)) {
          await this.#stopHungChild(rec, {
            errorCode: rec.errorCode || "claude_policy_refusal",
            error: rec.error || "Claude 启动阶段触发安全/风控拦截，已自动中止",
            errorDetail: rec.errorDetail || "",
            health: "safety_blocked",
            safetyBlocked: true,
          });
        }
        return;
      }
      if (Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(this.startupVerifyPollMs, Math.max(50, deadline - Date.now()))));
    }
  }

  async reconcileRecord(rec, { stallTimeoutMs = null, autoCancelBlocked = false } = {}) {
    if (!rec) return null;
    const prevStatus = rec.status;
    const prevSid = rec.childSessionId;
    const prevAction = rec.lastAction;
    const prevSummary = rec.resultSummary;
    const prevHealth = rec.health;
    const prevErrorCode = rec.errorCode;
    const now = Date.now();

    if (rec.provider === "claude" || rec.provider === "antigravity") {
      let cli = rec.childKey ? this.cliConversations?.sessions?.get(rec.childKey) : null;
      if (!cli && rec.childSessionId) {
        for (const candidate of this.cliConversations?.sessions?.values?.() || []) {
          if (
            candidate.sessionId === rec.childSessionId &&
            candidate.provider === rec.provider &&
            candidate.host === rec.host
          ) {
            cli = candidate;
            break;
          }
        }
      }
      if (cli) {
        if (
          (ACTIVE_STATUSES.has(cli.status) || cli.status === "unknown") &&
          !rec.cancelledAt &&
          typeof this.cliConversations?.read === "function"
        ) {
          try {
            await this.cliConversations.read(cli.key);
          } catch {
            /* keep last known state */
          }
        }
        if (cli.sessionId && !rec.childSessionId) {
          rec.childSessionId = cli.sessionId;
        }
        const lastTurn = Array.isArray(cli.turns) ? cli.turns.at(-1) : null;
        const events = Array.isArray(lastTurn?.events) ? lastTurn.events : [];
        const act = (cli.activity && typeof cli.activity === "object")
          ? cli.activity
          : (lastTurn?.activity && typeof lastTurn.activity === "object" ? lastTurn.activity : null);
        if (act) rec.activity = act;

        const rawError = String(lastTurn?.error || cli.error || "").trim();
        const rawErrorCode = String(lastTurn?.errorCode || cli.errorCode || "").trim();
        const rawErrorDetail = String(lastTurn?.errorDetail || cli.errorDetail || "").trim();
        const transientBootUnknown =
          cli.status === "unknown" &&
          now - (rec.createdAt || now) < 15_000 &&
          /等待启动回执/.test(rawError);

        // Preserve user/watchdog stop state even while remote CLI is still draining ("stopping")
        if (rec.cancelledAt) {
          if (rec.status !== "failed") rec.status = "stopped";
          if (!rec.health || ACTIVE_STATUSES.has(rec.health)) rec.health = rec.status === "failed" ? (rec.safetyBlocked ? "safety_blocked" : "stalled") : "stopped";
        } else {
          rec.status = normalizeStatus(cli.status, { allowTransientUnknown: transientBootUnknown });
        }

        rec.waitingPermissions = Array.isArray(cli.permissions) ? cli.permissions : [];
        if (rec.waitingPermissions.length > 0 && rec.status === "working") {
          rec.status = "waiting_permission";
        }

        if (rawErrorCode) rec.errorCode = rawErrorCode;
        if (rawErrorDetail) rec.errorDetail = clip(rawErrorDetail, 4000);
        if (rawError) rec.error = clip(rawError, 2000);
        if (Array.isArray(act?.safetyBlocks) && act.safetyBlocks.length > 0) {
          rec.safetyBlocks = act.safetyBlocks.slice(-5);
        }

        // Track meaningful progress signals for startup verification & stall detection
        const lastEv = events.at(-1) || null;
        const lastEvAt = Number(lastEv?.at) || 0;
        const hasVisibleContent = Boolean(
          events.some((ev) => ev && !["user", "system_notice"].includes(ev.kind)) ||
          lastTurn?.partial ||
          lastTurn?.text ||
          act?.firstApiEventAt ||
          act?.lastProgressAt ||
          (Number(act?.thinkingTokens) || 0) > 0 ||
          (Number(act?.thinkingChars) || 0) > 0 ||
          (Number(act?.toolCalls) || 0) > 0,
        );
        if (
          (hasVisibleContent && !act?.fatalApiError) ||
          rec.status === "completed" ||
          rec.status === "waiting_permission"
        ) {
          rec.startupVerified = true;
        }
        const latestProgressTs = Math.max(
          Number(act?.lastProgressAt) || 0,
          Number(act?.lastEventAt) || 0,
          lastEvAt,
          Number(rec.lastProgressAt) || 0,
        );
        if (latestProgressTs > 0) {
          rec.lastProgressAt = latestProgressTs;
        }

        // Check mid-turn fatal API / safety blocks (e.g., 403/401/refusal/account_restricted in api_retry or stream_event)
        const fatalApi = act?.fatalApiError && typeof act.fatalApiError === "object" ? act.fatalApiError : null;
        const safetyNotice = [...events]
          .reverse()
          .find((ev) => ev?.kind === "system_notice" && ["safety_block", "rate_limit", "api_retry", "stream_error"].includes(ev.subtype));
        const effectiveErrorCode = String(fatalApi?.code || rec.errorCode || "").trim();
        const isSafetyBlocked = Boolean(
          SAFETY_BLOCK_CODES.has(effectiveErrorCode) ||
          (fatalApi && FAIL_FAST_ERROR_CODES.has(fatalApi.code)) ||
          (act?.phase === "safety_blocked"),
        );
        if (isSafetyBlocked) {
          rec.safetyBlocked = true;
          if (effectiveErrorCode) rec.errorCode = effectiveErrorCode;
          if (fatalApi?.summary && !rec.error) rec.error = clip(fatalApi.summary, 2000);
          if (fatalApi?.detail && !rec.errorDetail) rec.errorDetail = clip(fatalApi.detail, 4000);
        }

        // Determine live health & lastAction
        if (rec.status === "failed" && cli.status === "unknown" && !rec.errorCode) {
          rec.errorCode = "subagent_process_lost";
          rec.error = rawError || "远端 Claude 子代理进程已退出或失联，未返回结果";
          rec.health = "stalled";
          rec.lastAction = "进程失联";
          rec.completedAt = rec.completedAt || now;
        } else if (rec.status === "working") {
          const phase = String(act?.phase || "").trim();
          const activeToolCount = Number(act?.activeToolCount) || 0;
          const runningOpenTool = activeToolCount > 0 || phase === "tool_use" || (lastEv?.kind === "tool" && !act);
          const hasBgTask = events.some((ev) => ev?.kind === "system_notice" && ev.subtype === "bg_task");

          if (fatalApi && FAIL_FAST_ERROR_CODES.has(fatalApi.code)) {
            rec.health = "safety_blocked";
            rec.safetyBlocked = true;
            rec.errorCode = fatalApi.code;
            rec.error = clip(fatalApi.summary || "Claude 触发安全或风控拦截", 2000);
            rec.errorDetail = clip(fatalApi.detail || rec.errorDetail || "", 4000);
            rec.lastAction = `触发拦截：${rec.error.slice(0, 90)}`;
          } else if (phase === "retrying" || safetyNotice?.subtype === "api_retry") {
            const retries = Number(act?.apiRetryCount) || 1;
            rec.health = "retrying";
            rec.lastAction = clip(
              `接口重试中 (${retries}) · ${act?.lastApiRetryError || safetyNotice?.text || ""}`,
              110,
            );
          } else if (phase === "thinking") {
            rec.health = "thinking";
            const tTok = Number(act?.thinkingTokens) || 0;
            rec.lastAction = tTok > 0 ? `深度思考中 (${tTok} tokens)…` : "深度思考中…";
          } else if (runningOpenTool || hasBgTask) {
            rec.health = "running_tool";
            if (lastEv?.kind === "tool") {
              rec.lastAction = `${lastEv.name || "tool"} · ${summarizeInput(lastEv.input) || "执行中"}`.slice(0, 120);
            } else {
              rec.lastAction = hasBgTask ? "后台任务执行中…" : "工具执行中…";
            }
          } else if (lastTurn?.partial || phase === "streaming") {
            rec.health = "streaming";
            rec.lastAction = clip((lastTurn?.partial || "").split(/\r?\n/).at(-1) || "输出中…", 100);
          } else if (lastEv?.kind === "thinking") {
            rec.health = "thinking";
            rec.lastAction = "思考中…";
          } else if (act && !act.initializedAt) {
            rec.health = "starting";
            rec.lastAction = "正在初始化 CLI…";
          } else if (act?.initializedAt && !act?.firstApiEventAt) {
            rec.health = "starting";
            rec.lastAction = "已初始化，等待首帧模型响应…";
          } else {
            rec.health = rec.startupVerified ? "healthy" : "starting";
            if (act?.phase === "waiting_api") {
              rec.lastAction = "等待模型下一轮响应…";
            }
          }

          // Active stall watchdog (NEVER aborts while running an open tool or background bash task!)
          if (!runningOpenTool && !hasBgTask && rec.health !== "safety_blocked") {
            const elapsedMs = now - (rec.createdAt || now);
            const effectiveFirstFrameMs = stallTimeoutMs ? Math.min(this.firstFrameTimeoutMs, stallTimeoutMs) : this.firstFrameTimeoutMs;
            const effectiveApiStallMs = stallTimeoutMs || this.apiStallTimeoutMs;
            const lastBeatMs = Math.max(
              Number(act?.lastProgressAt) || 0,
              Number(act?.lastEventAt) || 0,
              lastEvAt,
              Number(rec.lastProgressAt) || 0,
            );
            const silentMs = lastBeatMs > 0 ? now - lastBeatMs : elapsedMs;

            if (
              ((act && !act.initializedAt) || (!act && !rec.startupVerified && (rec.provider === "claude" || cli.status === "launching"))) &&
              elapsedMs >= this.initTimeoutMs
            ) {
              rec.health = "stalled";
              rec.errorCode = "subagent_init_timeout";
              rec.error = `子代理启动超时（${Math.round(elapsedMs / 1000)}s 仍未完成 CLI 初始化），可能被拦截或环境异常`;
              rec.lastAction = `启动超时 (${Math.round(elapsedMs / 1000)}s)`;
            } else if (!rec.startupVerified && elapsedMs >= effectiveFirstFrameMs && silentMs >= effectiveFirstFrameMs) {
              rec.health = "stalled";
              rec.errorCode = "subagent_silent_stall";
              rec.error = `子代理在 ${Math.round(elapsedMs / 1000)}s 内未收到任何模型响应帧（可能遭遇静默拦截或接口挂起）`;
              rec.lastAction = `无响应卡死 (${Math.round(silentMs / 1000)}s)`;
            } else if (act && rec.startupVerified && silentMs >= effectiveApiStallMs) {
              rec.health = "stalled";
              rec.errorCode = "subagent_silent_stall";
              rec.error = `子代理已连续 ${Math.round(silentMs / 1000)}s 无任何流式事件或工具输出（静默挂起）`;
              rec.lastAction = `静默挂起 (${Math.round(silentMs / 1000)}s)`;
            }
          }
        } else if (rec.status === "waiting_permission") {
          rec.health = "waiting_permission";
          rec.lastAction = `等待审批 (${rec.waitingPermissions.length})`;
        } else if (rec.status === "completed") {
          rec.health = "completed";
          rec.lastAction = "已完成";
          rec.completedAt = rec.completedAt || lastTurn?.completedAt || now;
        } else if (rec.status === "failed" || rec.status === "stopped") {
          rec.health = rec.status === "stopped"
            ? "stopped"
            : rec.safetyBlocked
              ? "safety_blocked"
              : "failed";
          rec.lastAction = rec.status === "stopped"
            ? "已停止"
            : rec.safetyBlocked
              ? "触发安全/风控拦截"
              : "执行失败";
          rec.completedAt = rec.completedAt || lastTurn?.completedAt || now;
        }

        if (lastTurn?.text) rec.resultSummary = clip(lastTurn.text, MAX_SUMMARY_CHARS);
        else if (lastTurn?.partial) rec.resultSummary = clip(lastTurn.partial, MAX_SUMMARY_CHARS);
        rec.updatedAt = Math.max(rec.updatedAt || 0, cli.updatedAt || now);

        if (autoCancelBlocked && ACTIVE_STATUSES.has(rec.status) && (rec.health === "safety_blocked" || rec.health === "stalled")) {
          await this.#stopHungChild(rec, {
            errorCode: rec.errorCode,
            error: rec.error,
            errorDetail: rec.errorDetail,
            health: rec.health,
            safetyBlocked: rec.health === "safety_blocked",
          });
        }
      } else if (rec.childSessionId && this.readSession) {
        try {
          const read = await this.readSession({
            key: catalogKey(rec.host, rec.provider, rec.childSessionId),
            host: rec.host,
            provider: rec.provider,
            sessionId: rec.childSessionId,
          });
          if (read) {
            rec.status = normalizeStatus(read.status || "completed");
            rec.health = rec.status;
            if (read.lastAssistantText || read.summary) {
              rec.resultSummary = clip(read.lastAssistantText || read.summary, MAX_SUMMARY_CHARS);
            }
          }
        } catch {
          /* ignore read miss */
        }
      }
    } else if (rec.provider === "codex") {
      const managed = this.appServerManager
        ?.sessionRecords?.()
        ?.find((s) => s.host === rec.host && s.sessionId === rec.childSessionId);
      const snap = this.getSnapshot?.();
      const hostObj = snap?.hosts?.find((h) => h.alias === rec.host);
      const agent = hostObj?.agents?.find((a) => a.rollout?.id === rec.childSessionId);
      const livePending =
        this.appServerManager?.snapshot?.()?.pendingRequests ||
        snap?.appServer?.pendingRequests ||
        snap?.appServer?.pendingInputs ||
        [];
      const pendingReqs = livePending
        .filter(
          (r) =>
            r.host === rec.host &&
            r.threadId === rec.childSessionId &&
            (r.status === undefined || r.status === "pending"),
        )
        .map((r) => ({
          id: String(r.key || r.requestId || ""),
          requestId: String(r.key || r.requestId || ""),
          kind: r.kind || "command-approval",
          tool: r.title || r.kind || "Codex 审批",
          description: [r.reason, r.command].filter(Boolean).join(" — "),
          options: Array.isArray(r.decisionOptions) ? r.decisionOptions : [],
        }));
      rec.waitingPermissions = pendingReqs;
      if (pendingReqs.length > 0) {
        rec.status = "waiting_permission";
        rec.health = "waiting_permission";
        rec.startupVerified = true;
        rec.lastAction = `等待审批 (${pendingReqs.length})`;
      } else if (managed) {
        rec.status = normalizeStatus(managed.status);
        rec.startupVerified = true;
        rec.health = rec.status === "working" ? "healthy" : rec.status;
        if (rec.status === "working") {
          rec.lastAction = clip(agent?.suggestedSummary?.progress || "Codex 执行中…", 100);
        } else {
          rec.lastAction = rec.status === "completed" ? "已完成" : rec.status === "failed" ? "执行失败" : "已停止";
          rec.completedAt = rec.completedAt || Date.now();
        }
      } else if (agent) {
        rec.status = normalizeStatus(agent.status);
        rec.startupVerified = true;
        rec.health = rec.status === "working" ? "healthy" : rec.status;
      } else if (!TERMINAL_STATUSES.has(rec.status) && Date.now() - rec.createdAt > 15_000) {
        rec.status = "completed";
        rec.health = "completed";
        rec.completedAt = rec.completedAt || Date.now();
      }
      if (agent?.rollout?.lastAssistant) {
        rec.resultSummary = clip(agent.rollout.lastAssistant, MAX_SUMMARY_CHARS);
      } else if (TERMINAL_STATUSES.has(rec.status) && !rec.resultSummary) {
        if (typeof this.loadCodexDialogue === "function" && rec.childSessionId) {
          try {
            const dlg = await this.loadCodexDialogue(rec.host, rec.childSessionId);
            const lastAssistant = [...(dlg?.events || [])]
              .reverse()
              .find(
                (ev) =>
                  (ev?.role === "assistant" || ev?.kind === "assistant") &&
                  typeof ev.text === "string" &&
                  ev.text.trim(),
              );
            if (lastAssistant?.text) {
              rec.resultSummary = clip(lastAssistant.text, MAX_SUMMARY_CHARS);
            }
          } catch {
            /* fallback to readSession */
          }
        }
        if (!rec.resultSummary && this.readSession) {
          try {
            const read = await this.readSession({
              key: rec.childKey,
              host: rec.host,
              provider: "codex",
              sessionId: rec.childSessionId,
            });
            if (read?.lastAssistantText || read?.summary) {
              rec.resultSummary = clip(read.lastAssistantText || read.summary, MAX_SUMMARY_CHARS);
            }
          } catch {
            /* ignore */
          }
        }
      }
      rec.updatedAt = Math.max(rec.updatedAt || 0, agent?.lastActivityAt || Date.now());
    }

    if (rec.childSessionId && rec.childSessionId !== prevSid) {
      await this.#writeHostMarker(rec);
    }
    if (
      rec.status !== prevStatus ||
      rec.childSessionId !== prevSid ||
      rec.lastAction !== prevAction ||
      rec.resultSummary !== prevSummary ||
      rec.health !== prevHealth ||
      rec.errorCode !== prevErrorCode
    ) {
      await this.save();
    }
    return rec;
  }

  async reconcileAll(filter = {}) {
    const targets = [...this.records.values()].filter((rec) =>
      filter.parentKey || filter.parentSessionId ? this.#matchesParent(rec, filter) : true,
    );
    await Promise.all(
      targets
        .filter((rec) => ACTIVE_STATUSES.has(rec.status) || !rec.childSessionId || !rec.resultSummary)
        .map((rec) => this.reconcileRecord(rec).catch(() => rec)),
    );
    return targets;
  }

  #publicView(rec) {
    const activity = summarizeActivity(rec);
    return {
      id: rec.id,
      host: rec.host,
      provider: rec.provider,
      role: rec.role,
      model: rec.model,
      effort: rec.effort,
      agyProfile: rec.agyProfile || "",
      isolation: rec.isolation,
      parentKey: rec.parentKey,
      parentProvider: rec.parentProvider,
      parentSessionId: rec.parentSessionId,
      parentCwd: rec.parentCwd,
      worktreePath: rec.worktreePath,
      branch: rec.branch,
      worktreeCleaned: Boolean(rec.worktreeCleaned),
      cwd: rec.cwd,
      prompt: rec.prompt,
      childKey: rec.childKey,
      childSessionId: rec.childSessionId,
      status: rec.status,
      health: rec.health || rec.status,
      startupVerified: Boolean(rec.startupVerified),
      lastAction: rec.lastAction,
      resultSummary: rec.resultSummary,
      error: rec.error,
      errorCode: rec.errorCode || "",
      errorDetail: rec.errorDetail || "",
      safetyBlocked: Boolean(rec.safetyBlocked),
      safetyBlocks: Array.isArray(rec.safetyBlocks) ? rec.safetyBlocks : [],
      activity,
      recommendedAction: recommendedActionFor(rec),
      waitingPermissions: rec.waitingPermissions || [],
      depth: rec.depth,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      completedAt: rec.completedAt,
    };
  }

  async listModels({ host = LOCAL_HOST, provider = "", agyProfile = "", refresh = false } = {}) {
    const resolvedHost = String(host || LOCAL_HOST).trim() || LOCAL_HOST;
    const requestedProvider = String(provider || "").trim().toLowerCase();
    if (requestedProvider && !VALID_SUBAGENT_PROVIDERS.includes(requestedProvider)) {
      throw new Error(
        `不支持的子代理类型：${requestedProvider}（仅支持 codex / claude / antigravity）`,
      );
    }
    const targetProviders = requestedProvider ? [requestedProvider] : [...VALID_SUBAGENT_PROVIDERS];
    const cleanProfile = String(agyProfile || "").trim().slice(0, 64);
    const force = Boolean(refresh);

    const normalizeModelList = (prov, raw) => {
      const list = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : [];
      if (prov === "codex") {
        return list.map((m) => ({
          id: String(m.model || m.id || "").trim(),
          label: String(m.displayName || m.label || m.model || m.id || "").trim(),
          ...(m.isDefault ? { isDefault: true } : {}),
          ...(m.defaultReasoningEffort ? { defaultEffort: String(m.defaultReasoningEffort) } : {}),
          efforts: Array.isArray(m.supportedReasoningEfforts)
            ? m.supportedReasoningEfforts
            : Array.isArray(m.efforts)
              ? m.efforts
              : [],
        })).filter((m) => m.id);
      }
      if (prov === "claude") {
        return list.map((m) => ({
          id: String(m.id || "").trim(),
          label: String(m.label || m.id || "").trim(),
          ...(m.resolvedModel ? { resolvedModel: String(m.resolvedModel) } : {}),
          efforts: Array.isArray(m.efforts) ? m.efforts : [],
          ...(typeof m.supportsAutoMode === "boolean" ? { supportsAutoMode: m.supportsAutoMode } : {}),
        })).filter((m) => m.id);
      }
      return list.map((m) => ({
        id: String(m.id || "").trim(),
        label: String(m.label || m.id || "").trim(),
        efforts: Array.isArray(m.efforts) ? m.efforts : [],
        ...(m.currentEffort ? { currentEffort: String(m.currentEffort) } : {}),
        ...(typeof m.supportsPlanMode === "boolean" ? { supportsPlanMode: m.supportsPlanMode } : {}),
      })).filter((m) => m.id);
    };

    const entries = await Promise.all(
      targetProviders.map(async (prov) => {
        if (typeof this.listProviderModels !== "function") {
          return [prov, { available: false, models: [], error: "模型目录查询服务未配置" }];
        }
        try {
          const raw = await this.listProviderModels({
            host: resolvedHost,
            provider: prov,
            agyProfile: prov === "antigravity" ? cleanProfile : "",
            refresh: force,
          });
          const models = normalizeModelList(prov, raw);
          return [
            prov,
            {
              available: true,
              ...(prov === "antigravity" && cleanProfile ? { agyProfile: cleanProfile } : {}),
              models,
            },
          ];
        } catch (error) {
          return [
            prov,
            {
              available: false,
              ...(prov === "antigravity" && cleanProfile ? { agyProfile: cleanProfile } : {}),
              models: [],
              error: error instanceof Error ? error.message : String(error),
            },
          ];
        }
      }),
    );

    return {
      host: resolvedHost,
      providers: Object.fromEntries(entries),
    };
  }

  async list(filter = {}) {
    const matched = await this.reconcileAll(filter);
    return matched
      .filter((rec) => (filter.includeCompleted === false ? ACTIVE_STATUSES.has(rec.status) : true))
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .map((rec) => this.#publicView(rec));
  }

  async get(subagentId) {
    const rec = this.records.get(subagentId);
    if (!rec) throw Object.assign(new Error(`未找到子代理：${subagentId}`), { statusCode: 404 });
    await this.reconcileRecord(rec);
    return this.#publicView(rec);
  }

  async workflow(subagentId) {
    const rec = this.records.get(subagentId);
    if (!rec) throw Object.assign(new Error(`未找到子代理：${subagentId}`), { statusCode: 404 });
    await this.reconcileRecord(rec);
    let steps = [];
    let partial = "";
    let truncated = false;

    if (rec.provider === "claude" || rec.provider === "antigravity") {
      const cli =
        (rec.childKey ? this.cliConversations?.sessions?.get(rec.childKey) : null) ||
        [...(this.cliConversations?.sessions?.values?.() || [])].find(
          (c) => c.sessionId && c.sessionId === rec.childSessionId && c.provider === rec.provider,
        );
      if (cli) {
        steps = normalizeCliConversationSteps(cli, rec.prompt);
        const lastTurn = cli.turns?.at(-1);
        partial = ACTIVE_STATUSES.has(rec.status) ? lastTurn?.partial || "" : "";
        truncated = Boolean(lastTurn?.truncated);
      }
      if (steps.length <= 1 && rec.childSessionId && this.sessionCatalog) {
        try {
          const dlg = await this.sessionCatalog.dialogue(
            catalogKey(rec.host, rec.provider, rec.childSessionId),
          );
          if (Array.isArray(dlg?.messages) && dlg.messages.length) {
            steps = normalizeDialogueMessagesToSteps(dlg.messages, rec.prompt);
            truncated = Boolean(dlg.limited);
          }
        } catch {
          /* keep cli steps */
        }
      }
    } else if (rec.provider === "codex") {
      if (rec.childSessionId && typeof this.loadCodexDialogue === "function") {
        try {
          const dlg = await this.loadCodexDialogue(rec.host, rec.childSessionId);
          if (Array.isArray(dlg?.events) && dlg.events.length) {
            steps = normalizeDialogueMessagesToSteps(dlg.events, rec.prompt);
            truncated = Boolean(dlg.hasMore);
          }
        } catch {
          /* fallback below */
        }
      }
      if (!steps.length) {
        steps = normalizeDialogueMessagesToSteps(
          rec.resultSummary
            ? [
                { role: "user", text: rec.prompt, createdAt: rec.createdAt },
                { role: "assistant", text: rec.resultSummary, createdAt: rec.updatedAt },
              ]
            : [{ role: "user", text: rec.prompt, createdAt: rec.createdAt }],
          rec.prompt,
        );
      }
    }

    return {
      found: true,
      crossModel: true,
      subagentId: rec.id,
      provider: rec.provider,
      role: rec.role,
      model: rec.model,
      status: rec.status,
      isolation: rec.isolation,
      worktreePath: rec.worktreePath,
      branch: rec.branch,
      worktreeCleaned: Boolean(rec.worktreeCleaned),
      spawnDepth: rec.depth,
      updatedAt: rec.updatedAt,
      waitingPermissions: rec.waitingPermissions || [],
      partial,
      totalSteps: steps.length,
      truncated,
      steps,
    };
  }

  async wait({
    subagentIds = [],
    waitMode = "all",
    timeoutSec = 90,
    stallTimeoutSec = null,
    autoCancelStalled = true,
  } = {}) {
    const ids = (Array.isArray(subagentIds) ? subagentIds : [subagentIds])
      .map((s) => String(s || "").trim())
      .filter(Boolean);
    if (!ids.length) throw new Error("请提供至少一个 subagentId");
    for (const id of ids) {
      if (!this.records.has(id)) throw Object.assign(new Error(`未找到子代理：${id}`), { statusCode: 404 });
    }
    const clampedTimeoutMs = Math.max(500, Math.min(600_000, (Number(timeoutSec) || 90) * 1000));
    const stallTimeoutMs =
      stallTimeoutSec !== null && stallTimeoutSec !== undefined && Number.isFinite(Number(stallTimeoutSec)) && Number(stallTimeoutSec) > 0
        ? Math.max(1_000, Math.min(600_000, Number(stallTimeoutSec) * 1000))
        : null;
    const autoCancelBlocked = autoCancelStalled !== false;
    const deadline = Date.now() + clampedTimeoutMs;
    const isSettled = (rec) =>
      TERMINAL_STATUSES.has(rec.status) ||
      rec.status === "waiting_permission" ||
      rec.health === "safety_blocked" ||
      rec.health === "stalled" ||
      Boolean(rec.safetyBlocked);

    while (true) {
      const items = await Promise.all(
        ids.map((id) =>
          this.reconcileRecord(this.records.get(id), { stallTimeoutMs, autoCancelBlocked }),
        ),
      );
      const done =
        waitMode === "any"
          ? items.some((rec) => isSettled(rec))
          : items.every((rec) => isSettled(rec));
      if (done || Date.now() >= deadline) {
        const results = [];
        for (const rec of items) {
          let diffStat = "";
          if (rec.isolation === "worktree" && rec.worktreePath && !rec.worktreeCleaned && TERMINAL_STATUSES.has(rec.status)) {
            try {
              const d = await this.diff(rec.id, { action: "stat" });
              diffStat = d.stat || "";
            } catch {
              /* ignore */
            }
          }
          const pendingSummary = (rec.waitingPermissions || []).slice(0, 6).map((p) => ({
            requestId: String(p.id || p.requestId || ""),
            tool: String(p.tool || p.toolName || p.kind || "permission"),
            description: clip(
              p.description ||
                (typeof p.input === "string"
                  ? p.input
                  : p.input
                    ? JSON.stringify(p.input)
                    : ""),
              600,
            ),
            ...(Array.isArray(p.options) && p.options.length
              ? {
                  options: p.options.map((o) => ({
                    optionId: String(o.optionId || o.id || ""),
                    label: String(o.name || o.label || o.value || o.optionId || ""),
                    kind: String(o.kind || o.tone || ""),
                  })),
                }
              : {}),
          }));
          const activity = summarizeActivity(rec);
          results.push({
            subagentId: rec.id,
            childSessionId: rec.childSessionId || "",
            provider: rec.provider,
            role: rec.role,
            model: rec.model,
            status: rec.status,
            health: rec.health || rec.status,
            startupVerified: Boolean(rec.startupVerified),
            isolation: rec.isolation,
            branch: rec.branch,
            lastAction: rec.lastAction || "",
            waitingPermissionsCount: (rec.waitingPermissions || []).length,
            ...(pendingSummary.length ? { waitingPermissions: pendingSummary } : {}),
            summary: rec.resultSummary || (rec.error ? `错误：${rec.error}` : rec.lastAction || ""),
            error: rec.error || "",
            ...(rec.errorCode ? { errorCode: rec.errorCode } : {}),
            ...(rec.errorDetail ? { errorDetail: clip(rec.errorDetail, 1200) } : {}),
            safetyBlocked: Boolean(rec.safetyBlocked),
            ...(Array.isArray(rec.safetyBlocks) && rec.safetyBlocks.length
              ? { safetyBlocks: rec.safetyBlocks }
              : {}),
            activity,
            recommendedAction: recommendedActionFor(rec),
            ...(diffStat ? { diffStat } : {}),
          });
        }
        return {
          completed: done,
          timedOut: !done,
          results,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(this.waitPollMs, Math.max(50, deadline - Date.now()))));
    }
  }

  async send(subagentId, { message = "", mode = "steer" } = {}) {
    const rec = this.records.get(subagentId);
    if (!rec) throw Object.assign(new Error(`未找到子代理：${subagentId}`), { statusCode: 404 });
    const text = String(message || "").trim();
    if (!text) throw new Error("消息内容不能为空");
    const deliveryMode = mode === "queue" ? "queue" : "steer";
    const res = await this.sendSession({
      key: rec.childKey || (rec.childSessionId ? catalogKey(rec.host, rec.provider, rec.childSessionId) : ""),
      host: rec.host,
      provider: rec.provider,
      sessionId: rec.childSessionId,
      cwd: rec.cwd,
      prompt: text,
      deliveryMode,
      model: rec.model,
      effort: rec.effort,
      agyProfile: rec.agyProfile,
    });
    const now = Date.now();
    rec.status = "working";
    rec.health = "healthy";
    rec.cancelledAt = null;
    rec.completedAt = null;
    rec.error = "";
    rec.errorCode = "";
    rec.errorDetail = "";
    rec.safetyBlocked = false;
    rec.lastProgressAt = now;
    rec.lastAction = deliveryMode === "steer" ? "已发送引导消息…" : "已追加任务…";
    rec.updatedAt = now;
    await this.save();
    this.notifyClients?.();
    return { ok: true, subagentId: rec.id, deliveryMode: res.deliveryMode || deliveryMode, status: rec.status };
  }

  async approvePermission(
    subagentId,
    {
      requestId,
      decision,
      optionId,
      answers,
      content,
      callerParentSessionId = "",
      callerParentKey = "",
    } = {},
  ) {
    const rec = this.records.get(subagentId);
    if (!rec) throw Object.assign(new Error(`未找到子代理：${subagentId}`), { statusCode: 404 });
    // Enforce parent ownership when an MCP parent agent exercises delegated approval authority
    if (
      (callerParentSessionId || callerParentKey) &&
      (rec.parentSessionId || rec.parentKey) &&
      !this.#matchesParent(rec, {
        parentSessionId: callerParentSessionId,
        parentKey: callerParentKey,
      })
    ) {
      throw Object.assign(
        new Error("仅允许由创建该子代理的父会话或用户在界面中审批权限"),
        { statusCode: 403 },
      );
    }
    if (rec.provider === "claude" || rec.provider === "antigravity") {
      let resolvedOptionId = optionId;
      if (rec.provider === "antigravity" && resolvedOptionId === undefined) {
        const cli = rec.childKey ? this.cliConversations?.sessions?.get(rec.childKey) : null;
        const permList =
          (Array.isArray(cli?.permissions) && cli.permissions.length ? cli.permissions : rec.waitingPermissions) ||
          [];
        const matchedPerm = permList.find(
          (p) => String(p?.id || p?.requestId || "") === String(requestId || ""),
        );
        const opts = Array.isArray(matchedPerm?.options) ? matchedPerm.options : [];
        if (opts.length > 0) {
          const picked =
            decision === "allow"
              ? opts.find((o) => /^allow_once$/i.test(String(o?.kind || ""))) ||
                opts.find((o) => /allow/i.test(String(o?.kind || o?.optionId || ""))) ||
                opts[0]
              : opts.find((o) => /^reject_once$/i.test(String(o?.kind || ""))) ||
                opts.find((o) => /reject|deny/i.test(String(o?.kind || o?.optionId || "")));
          if (picked?.optionId) {
            resolvedOptionId = String(picked.optionId);
          }
        }
      }
      await this.cliConversations.control({
        key: rec.childKey,
        action: "permission",
        requestId,
        decision,
        ...(resolvedOptionId !== undefined ? { optionId: resolvedOptionId } : {}),
        ...(answers ? { answers } : {}),
        ...(content !== undefined ? { content } : {}),
      });
      await this.reconcileRecord(rec);
      this.notifyClients?.();
      return { ok: true, subagentId: rec.id, status: rec.status };
    }
    if (rec.provider === "codex" && typeof this.appServerManager?.answerHumanRequest === "function") {
      const pending = (this.appServerManager.snapshot?.()?.pendingRequests || []).find(
        (r) => String(r.key || "") === String(requestId || ""),
      );
      let payload;
      if (pending?.kind === "permissions-approval") {
        payload = { choice: decision === "allow" ? "grant-turn" : "decline" };
      } else if (pending?.kind === "mcp-elicitation") {
        payload = { action: decision === "allow" ? "accept" : decision === "cancel" ? "cancel" : "decline" };
      } else if (pending?.kind === "user-input") {
        payload = { answers: answers || {} };
      } else {
        const opts = Array.isArray(pending?.decisionOptions) ? pending.decisionOptions : [];
        const picked =
          (optionId ? opts.find((o) => o.id === optionId) : null) ||
          (decision === "allow"
            ? opts.find((o) => o.value === "accept" || o.tone === "accept") || opts[0]
            : opts.find((o) => o.value === "decline" || o.value === "cancel" || o.tone === "danger") ||
              opts.at(-1));
        payload = {
          decision: picked ? picked.value : decision === "allow" ? "accept" : "cancel",
        };
      }
      await this.appServerManager.answerHumanRequest(String(requestId || ""), payload);
      await this.reconcileRecord(rec);
      this.notifyClients?.();
      return { ok: true, subagentId: rec.id, status: rec.status };
    }
    throw new Error("当前子代理暂不支持直接审批权限");
  }

  async diff(subagentId, { action = "stat", cleanupWorktree = false } = {}) {
    const rec = this.records.get(subagentId);
    if (!rec) throw Object.assign(new Error(`未找到子代理：${subagentId}`), { statusCode: 404 });
    if (rec.isolation !== "worktree" || !rec.worktreePath || !rec.repoRoot) {
      return {
        subagentId: rec.id,
        isolation: rec.isolation,
        hasWorktree: false,
        stat: "",
        patch: "",
        changedFiles: [],
      };
    }
    if (rec.worktreeCleaned) {
      return {
        subagentId: rec.id,
        isolation: rec.isolation,
        hasWorktree: false,
        cleaned: true,
        stat: "",
        patch: "",
        changedFiles: [],
      };
    }
    if (action === "discard") {
      const cleaned = await this.#cleanupWorktree(rec);
      this.notifyClients?.();
      return { ok: true, subagentId: rec.id, action: "discard", ...cleaned };
    }

    const base = rec.baseHead || "HEAD";
    const [statusOut, committedStat, workingStat] = await Promise.all([
      this.#runGitOrThrow(rec.host, rec.worktreePath, ["status", "--short"]),
      this.#runGitOrThrow(rec.host, rec.worktreePath, ["diff", "--stat", `${base}..HEAD`]).catch(() => ""),
      this.#runGitOrThrow(rec.host, rec.worktreePath, ["diff", "--stat"]).catch(() => ""),
    ]);
    const changedFiles = statusOut
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => ({ code: line.slice(0, 2).trim() || "M", file: line.slice(3).trim() }));
    const stat = [
      committedStat.trim() ? `# Committed vs base\n${committedStat.trim()}` : "",
      workingStat.trim() ? `# Uncommitted changes\n${workingStat.trim()}` : "",
      statusOut.trim() ? `# Working tree status\n${statusOut.trim()}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    if (action === "stat") {
      return {
        subagentId: rec.id,
        isolation: rec.isolation,
        hasWorktree: true,
        worktreePath: rec.worktreePath,
        branch: rec.branch,
        changedFiles,
        stat,
      };
    }

    if (action === "patch") {
      const [committedDiff, workingDiff] = await Promise.all([
        this.#runGitOrThrow(rec.host, rec.worktreePath, ["diff", "--no-color", `${base}..HEAD`]).catch(() => ""),
        this.#runGitOrThrow(rec.host, rec.worktreePath, ["diff", "--no-color"]).catch(() => ""),
      ]);
      const fullPatch = [committedDiff.trim(), workingDiff.trim()].filter(Boolean).join("\n");
      return {
        subagentId: rec.id,
        isolation: rec.isolation,
        hasWorktree: true,
        worktreePath: rec.worktreePath,
        branch: rec.branch,
        changedFiles,
        stat,
        patch: clip(fullPatch, MAX_DIFF_CHARS),
        truncated: fullPatch.length > MAX_DIFF_CHARS,
      };
    }

    if (action === "apply") {
      // Safety check: refuse to overwrite dirty parent working tree
      const parentStatus = (
        await this.#runGitOrThrow(rec.host, rec.repoRoot, ["status", "--porcelain"])
      ).trim();
      if (parentStatus) {
        throw new Error(
          "主仓库工作区存在未提交改动，为防止覆盖冲突已拒绝自动合并；请先提交或暂存主工作区后再合并",
        );
      }
      // Stage & commit any uncommitted worktree edits onto the subagent branch before merging
      if (changedFiles.length > 0) {
        await this.#runGitOrThrow(rec.host, rec.worktreePath, ["add", "-A"]);
        await this.#runGitOrThrow(rec.host, rec.worktreePath, [
          "-c",
          "user.name=SCOPE Subagent",
          "-c",
          "user.email=scope-subagent@local",
          "commit",
          "-m",
          `scope-subagent(${rec.provider}): ${rec.role}`,
        ]);
      }
      const mergeOut = await this.#runGitOrThrow(rec.host, rec.repoRoot, [
        "merge",
        "--no-edit",
        rec.branch,
      ]);
      const cleaned = cleanupWorktree ? await this.#cleanupWorktree(rec) : { cleaned: false };
      this.notifyClients?.();
      return {
        ok: true,
        subagentId: rec.id,
        action: "apply",
        branch: rec.branch,
        output: clip(mergeOut, 4000),
        ...cleaned,
      };
    }

    throw new Error(`不支持的 diff 操作：${action}`);
  }

  async cancel(subagentId, { cleanupWorktree = false } = {}) {
    const rec = this.records.get(subagentId);
    if (!rec) throw Object.assign(new Error(`未找到子代理：${subagentId}`), { statusCode: 404 });
    if (ACTIVE_STATUSES.has(rec.status)) {
      if (rec.provider === "claude" || rec.provider === "antigravity") {
        try {
          await this.cliConversations.control({ key: rec.childKey, action: "stop" });
        } catch {
          /* already stopped */
        }
      } else if (rec.provider === "codex" && rec.childSessionId) {
        try {
          await this.appServerManager?.interruptTurn?.(rec.host, rec.childSessionId);
        } catch {
          /* already stopped */
        }
      }
      rec.status = "stopped";
      rec.health = "stopped";
      rec.lastAction = "已停止";
      rec.cancelledAt = Date.now();
      rec.completedAt = rec.cancelledAt;
      rec.updatedAt = rec.cancelledAt;
      await this.save();
    }
    const cleaned = cleanupWorktree ? await this.#cleanupWorktree(rec) : { cleaned: false };
    this.notifyClients?.();
    return { ok: true, subagentId: rec.id, status: rec.status, ...cleaned };
  }

  async summary({ host = "", parentKey = "", parentSessionId = "", parentProvider = "" } = {}) {
    const hasParentFilter = Boolean(parentKey || parentSessionId);
    const matching = [...this.records.values()].filter((rec) => {
      if (hasParentFilter) {
        return this.#matchesParent(rec, { host, parentKey, parentSessionId, parentProvider });
      }
      if (host && rec.host !== host) return false;
      if (parentProvider && rec.parentProvider !== parentProvider) return false;
      return true;
    });
    await Promise.all(
      matching
        .filter((rec) => ACTIVE_STATUSES.has(rec.status))
        .map((rec) => this.reconcileRecord(rec).catch(() => rec)),
    );
    const now = Date.now();
    const byStatus = {
      working: 0,
      waiting_permission: 0,
      completed: 0,
      stopped: 0,
      failed: 0,
    };
    let active = 0;
    let finished = 0;
    let uncleanedWorktrees = 0;
    let activeWorktrees = 0;
    let olderThan24h = 0;
    let olderThan72h = 0;
    let olderThan168h = 0;

    for (const rec of matching) {
      const st = rec.status || "completed";
      if (st in byStatus) byStatus[st] += 1;
      const isAct = ACTIVE_STATUSES.has(st);
      const hasUncleanedWt = Boolean(
        rec.isolation === "worktree" && rec.worktreePath && !rec.worktreeCleaned,
      );
      if (isAct) {
        active += 1;
        if (hasUncleanedWt) activeWorktrees += 1;
      } else {
        finished += 1;
        if (hasUncleanedWt) uncleanedWorktrees += 1;
        const ts = Number(rec.completedAt || rec.updatedAt || rec.createdAt || 0);
        const ageMs = ts > 0 ? Math.max(0, now - ts) : 0;
        if (ageMs >= 24 * 3600_000) olderThan24h += 1;
        if (ageMs >= 72 * 3600_000) olderThan72h += 1;
        if (ageMs >= 168 * 3600_000) olderThan168h += 1;
      }
    }

    return {
      total: matching.length,
      active,
      finished,
      byStatus,
      uncleanedWorktrees,
      activeWorktrees,
      olderThan24h,
      olderThan72h,
      olderThan168h,
      maxStored: MAX_STORED_SUBAGENTS,
    };
  }

  async cleanup({
    subagentId = "",
    host = "",
    parentKey = "",
    parentSessionId = "",
    parentProvider = "",
    statuses = null,
    olderThanHours = 0,
    cleanupWorktrees = true,
    forceDirtyWorktrees = false,
    keepDirtyWorktreeRecords = true,
    pruneCliConversations = true,
    dryRun = false,
  } = {}) {
    const cleanId = String(subagentId || "").trim();
    const isSingle = Boolean(cleanId);
    const hasParentFilter = Boolean(parentKey || parentSessionId);
    const isGlobalScope = !isSingle && !hasParentFilter && !host && !parentProvider;

    let candidates;
    if (isSingle) {
      const target = this.records.get(cleanId);
      if (!target) {
        throw Object.assign(new Error(`未找到子代理：${cleanId}`), { statusCode: 404 });
      }
      if (ACTIVE_STATUSES.has(target.status)) {
        await this.reconcileRecord(target).catch(() => target);
      }
      if (ACTIVE_STATUSES.has(target.status)) {
        throw Object.assign(
          new Error("运行中的子代理不可直接清理，请先停止后再清理"),
          { statusCode: 409 },
        );
      }
      candidates = [target];
    } else {
      candidates = [...this.records.values()].filter((rec) => {
        if (hasParentFilter) {
          return this.#matchesParent(rec, { host, parentKey, parentSessionId, parentProvider });
        }
        if (host && rec.host !== host) return false;
        if (parentProvider && rec.parentProvider !== parentProvider) return false;
        return true;
      });
      await Promise.all(
        candidates
          .filter((rec) => ACTIVE_STATUSES.has(rec.status))
          .map((rec) => this.reconcileRecord(rec).catch(() => rec)),
      );
    }

    const allowedStatuses =
      Array.isArray(statuses) && statuses.length > 0
        ? new Set(
            statuses
              .map((s) => String(s || "").trim().toLowerCase())
              .filter((s) => TERMINAL_STATUSES.has(s)),
          )
        : TERMINAL_STATUSES;
    const minAgeMs =
      Number.isFinite(Number(olderThanHours)) && Number(olderThanHours) > 0
        ? Number(olderThanHours) * 3600_000
        : 0;
    const now = Date.now();
    const activeByHost = this.#collectActiveCwdsByHost();

    let skippedActive = 0;
    let skippedRecent = 0;
    const removedIds = [];
    const removedChildKeys = [];
    const removedChildSessions = [];
    const cleanedWorktrees = [];
    const skippedInUseWorktrees = [];
    const skippedDirtyWorktrees = [];
    const keptWithWorktree = [];

    for (const rec of candidates) {
      if (ACTIVE_STATUSES.has(rec.status)) {
        skippedActive += 1;
        continue;
      }
      if (!allowedStatuses.has(rec.status)) {
        skippedRecent += 1;
        continue;
      }
      if (!isSingle && minAgeMs > 0) {
        const ts = Number(rec.completedAt || rec.updatedAt || rec.createdAt || 0);
        if (ts > 0 && now - ts < minAgeMs) {
          skippedRecent += 1;
          continue;
        }
      }

      let canRemoveRecord = true;
      const hasUncleanedWt = Boolean(
        rec.isolation === "worktree" && rec.worktreePath && !rec.worktreeCleaned,
      );

      if (hasUncleanedWt && cleanupWorktrees) {
        const wt = await this.#inspectWorktree(rec, activeByHost);
        if (wt.inUse) {
          skippedInUseWorktrees.push({
            id: rec.id,
            role: rec.role || "",
            host: rec.host,
            worktreePath: rec.worktreePath,
            branch: rec.branch || "",
            usedByIds: wt.usedByIds,
          });
          if (keepDirtyWorktreeRecords || isSingle) {
            canRemoveRecord = false;
            keptWithWorktree.push(rec.id);
          }
        } else if (!wt.exists) {
          if (!dryRun) {
            if (rec.repoRoot) {
              await this.runGit(rec.host, rec.repoRoot, ["worktree", "prune"]).catch(() => {});
              if (rec.branch) {
                await this.runGit(rec.host, rec.repoRoot, ["branch", "-D", rec.branch]).catch(() => {});
              }
            }
            rec.worktreeCleaned = true;
          }
        } else if (wt.dirty && !forceDirtyWorktrees) {
          const ts = Number(rec.completedAt || rec.updatedAt || rec.createdAt || 0);
          skippedDirtyWorktrees.push({
            id: rec.id,
            role: rec.role || "",
            host: rec.host,
            worktreePath: rec.worktreePath,
            branch: rec.branch || "",
            trackedModified: wt.trackedModified,
            untracked: wt.untracked,
            unmergedCommits: wt.unmergedCommits,
            hasCodeChanges: wt.hasCodeChanges,
            ageHours: ts > 0 ? Math.round(((now - ts) / 3600_000) * 10) / 10 : null,
          });
          if (keepDirtyWorktreeRecords) {
            canRemoveRecord = false;
            keptWithWorktree.push(rec.id);
          }
        } else {
          if (!dryRun) {
            await this.#cleanupWorktree(rec, { save: false });
          }
          cleanedWorktrees.push({
            id: rec.id,
            role: rec.role || "",
            host: rec.host,
            worktreePath: rec.worktreePath,
            branch: rec.branch || "",
            forced: Boolean(wt.dirty && forceDirtyWorktrees),
          });
        }
      }

      if (!canRemoveRecord) continue;

      removedIds.push(rec.id);
      if (rec.childKey) removedChildKeys.push(rec.childKey);
      if (rec.childSessionId) {
        removedChildSessions.push({
          host: rec.host,
          provider: rec.provider,
          sessionId: rec.childSessionId,
        });
      }

      if (!dryRun) {
        await this.#ensureHostMarker(rec).catch(() => {});
        this.records.delete(rec.id);
      }
    }

    let removedCliConversations = 0;
    let prunedEmptyWorktreeGroups = 0;
    if (!dryRun) {
      if (removedIds.length > 0 || cleanedWorktrees.length > 0) {
        await this.save();
      }
      if (
        pruneCliConversations &&
        typeof this.cliConversations?.pruneFinished === "function"
      ) {
        const markerSessionSet =
          isGlobalScope && minAgeMs === 0
            ? await this.#collectLocalMarkerSessionSet()
            : null;
        if (
          removedChildKeys.length > 0 ||
          removedChildSessions.length > 0 ||
          (markerSessionSet && markerSessionSet.size > 0)
        ) {
          const pruned = await this.cliConversations.pruneFinished({
            keys: removedChildKeys,
            sessions: removedChildSessions,
            markerSessionSet,
            removeWorktreePaths: false,
          });
          removedCliConversations = pruned?.removed || 0;
        }
      }
      if (cleanupWorktrees && (isGlobalScope || !host || host === LOCAL_HOST)) {
        prunedEmptyWorktreeGroups = await this.#pruneEmptyLocalWorktreeGroups();
      }
      if (
        removedIds.length > 0 ||
        cleanedWorktrees.length > 0 ||
        removedCliConversations > 0
      ) {
        this.notifyClients?.();
      }
    } else if (
      pruneCliConversations &&
      this.cliConversations?.sessions instanceof Map
    ) {
      const keySet = new Set(removedChildKeys);
      const sidSet = new Set(
        removedChildSessions.map((s) => `${s.host || LOCAL_HOST}|${s.provider}|${s.sessionId}`),
      );
      const markerSet =
        isGlobalScope && minAgeMs === 0
          ? await this.#collectLocalMarkerSessionSet()
          : null;
      for (const [key, session] of this.cliConversations.sessions.entries()) {
        if (
          !session ||
          ["launching", "running", "waiting_permission", "stopping", "finishing"].includes(session.status)
        ) {
          continue;
        }
        const sidKey =
          session.provider && session.sessionId
            ? `${session.host || LOCAL_HOST}|${session.provider}|${session.sessionId}`
            : "";
        if (keySet.has(key) || (sidKey && (sidSet.has(sidKey) || markerSet?.has(sidKey)))) {
          removedCliConversations += 1;
        }
      }
    }

    return {
      ok: true,
      dryRun: Boolean(dryRun),
      removedCount: removedIds.length,
      removedIds,
      removedCliConversations,
      cleanedWorktrees,
      prunedEmptyWorktreeGroups,
      skippedActive,
      skippedRecent,
      skippedInUseWorktrees,
      skippedDirtyWorktrees,
      keptWithWorktreeCount: keptWithWorktree.length,
      remainingCount: dryRun
        ? Math.max(0, this.records.size - removedIds.length)
        : this.records.size,
    };
  }
}
