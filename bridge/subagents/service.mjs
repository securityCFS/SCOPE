import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LOCAL_HOST } from "../../lib/execution-host.js";
import { catalogKey } from "../session-catalog/catalog.mjs";
import { createGitRunner } from "../plugins/git-runner.mjs";

export const VALID_SUBAGENT_PROVIDERS = ["codex", "claude", "antigravity"];
export const VALID_ISOLATION_MODES = ["readonly", "worktree", "shared"];
export const SUBAGENT_WORKTREE_SEGMENT = ".local/state/scope/subagent-worktrees";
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

export function isSubagentWorktreePath(cwd = "") {
  const norm = String(cwd || "").replace(/\\/g, "/");
  return norm.includes(`/${SUBAGENT_WORKTREE_SEGMENT}/`) || norm.endsWith(`/${SUBAGENT_WORKTREE_SEGMENT}`);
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

function normalizeStatus(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (["launching", "running", "working", "stopping", "finishing"].includes(s)) return "working";
  if (s === "waiting_permission" || s === "needs_permission" || s === "attention") return "waiting_permission";
  if (s === "completed" || s === "idle") return "completed";
  if (s === "stopped" || s === "offline") return "stopped";
  if (s === "failed" || s === "error") return "failed";
  return "working";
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

  async #cleanupWorktree(rec) {
    if (!rec.worktreePath || !rec.repoRoot || rec.worktreeCleaned) return { cleaned: false };
    try {
      await this.#runGitOrThrow(
        rec.host,
        rec.repoRoot,
        ["worktree", "remove", "--force", rec.worktreePath],
        { timeoutMs: 20_000 },
      );
    } catch {
      if (rec.host === LOCAL_HOST) {
        await rm(rec.worktreePath, { recursive: true, force: true }).catch(() => {});
      }
    }
    await this.runGit(rec.host, rec.repoRoot, ["worktree", "prune"]).catch(() => {});
    if (rec.branch) {
      await this.runGit(rec.host, rec.repoRoot, ["branch", "-D", rec.branch]).catch(() => {});
    }
    rec.worktreeCleaned = true;
    rec.updatedAt = Date.now();
    await this.save();
    return { cleaned: true, worktreePath: rec.worktreePath, branch: rec.branch };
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
      lastAction: "正在启动子代理…",
      resultSummary: "",
      error: "",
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
        subagentDepth: nextDepth,
      });
      record.childKey = spawned.key || "";
      record.childSessionId = spawned.sessionId || "";
      record.status = normalizeStatus(spawned.status || "running");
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
    this.notifyClients?.();
    return this.#publicView(record);
  }

  async reconcileRecord(rec) {
    if (!rec) return null;
    const prevStatus = rec.status;
    const prevSid = rec.childSessionId;
    const prevAction = rec.lastAction;
    const prevSummary = rec.resultSummary;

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
        if (ACTIVE_STATUSES.has(cli.status) && typeof this.cliConversations?.read === "function") {
          try {
            await this.cliConversations.read(cli.key);
          } catch {
            /* keep last known state */
          }
        }
        if (cli.sessionId && !rec.childSessionId) {
          rec.childSessionId = cli.sessionId;
        }
        rec.status = normalizeStatus(cli.status);
        rec.waitingPermissions = Array.isArray(cli.permissions) ? cli.permissions : [];
        if (rec.waitingPermissions.length > 0 && rec.status === "working") {
          rec.status = "waiting_permission";
        }
        const lastTurn = Array.isArray(cli.turns) ? cli.turns.at(-1) : null;
        if (lastTurn) {
          const lastEv = Array.isArray(lastTurn.events) ? lastTurn.events.at(-1) : null;
          if (rec.status === "working") {
            if (lastEv?.kind === "tool") {
              rec.lastAction = `${lastEv.name || "tool"} · ${summarizeInput(lastEv.input) || "执行中"}`.slice(0, 120);
            } else if (lastEv?.kind === "thinking") {
              rec.lastAction = "思考中…";
            } else if (lastTurn.partial) {
              rec.lastAction = clip(lastTurn.partial.split(/\r?\n/).at(-1) || "输出中…", 100);
            }
          } else if (rec.status === "waiting_permission") {
            rec.lastAction = `等待审批 (${rec.waitingPermissions.length})`;
          } else if (rec.status === "completed") {
            rec.lastAction = "已完成";
            rec.completedAt = rec.completedAt || lastTurn.completedAt || Date.now();
          } else if (rec.status === "failed" || rec.status === "stopped") {
            rec.lastAction = rec.status === "stopped" ? "已停止" : "执行失败";
            rec.completedAt = rec.completedAt || lastTurn.completedAt || Date.now();
          }
          if (lastTurn.text) rec.resultSummary = clip(lastTurn.text, MAX_SUMMARY_CHARS);
          else if (lastTurn.partial) rec.resultSummary = clip(lastTurn.partial, MAX_SUMMARY_CHARS);
          if (lastTurn.error) rec.error = clip(lastTurn.error, 2000);
        }
        rec.updatedAt = Math.max(rec.updatedAt || 0, cli.updatedAt || Date.now());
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
        rec.lastAction = `等待审批 (${pendingReqs.length})`;
      } else if (managed) {
        rec.status = normalizeStatus(managed.status);
        if (rec.status === "working") {
          rec.lastAction = clip(agent?.suggestedSummary?.progress || "Codex 执行中…", 100);
        } else {
          rec.lastAction = rec.status === "completed" ? "已完成" : rec.status === "failed" ? "执行失败" : "已停止";
          rec.completedAt = rec.completedAt || Date.now();
        }
      } else if (agent) {
        rec.status = normalizeStatus(agent.status);
      } else if (!TERMINAL_STATUSES.has(rec.status) && Date.now() - rec.createdAt > 15_000) {
        rec.status = "completed";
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
      rec.resultSummary !== prevSummary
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
      lastAction: rec.lastAction,
      resultSummary: rec.resultSummary,
      error: rec.error,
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

  async wait({ subagentIds = [], waitMode = "all", timeoutSec = 180 } = {}) {
    const ids = (Array.isArray(subagentIds) ? subagentIds : [subagentIds])
      .map((s) => String(s || "").trim())
      .filter(Boolean);
    if (!ids.length) throw new Error("请提供至少一个 subagentId");
    for (const id of ids) {
      if (!this.records.has(id)) throw Object.assign(new Error(`未找到子代理：${id}`), { statusCode: 404 });
    }
    const clampedTimeoutMs = Math.max(2_000, Math.min(600_000, (Number(timeoutSec) || 180) * 1000));
    const deadline = Date.now() + clampedTimeoutMs;
    const isSettled = (rec) =>
      TERMINAL_STATUSES.has(rec.status) || rec.status === "waiting_permission";

    while (true) {
      const items = await Promise.all(
        ids.map((id) => this.reconcileRecord(this.records.get(id))),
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
          results.push({
            subagentId: rec.id,
            childSessionId: rec.childSessionId || "",
            provider: rec.provider,
            role: rec.role,
            model: rec.model,
            status: rec.status,
            isolation: rec.isolation,
            branch: rec.branch,
            waitingPermissionsCount: (rec.waitingPermissions || []).length,
            ...(pendingSummary.length ? { waitingPermissions: pendingSummary } : {}),
            summary: rec.resultSummary || (rec.error ? `错误：${rec.error}` : rec.lastAction || ""),
            error: rec.error || "",
            ...(diffStat ? { diffStat } : {}),
          });
        }
        return {
          completed: done,
          timedOut: !done,
          results,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
  }

  async send(subagentId, { message = "", mode = "queue" } = {}) {
    const rec = this.records.get(subagentId);
    if (!rec) throw Object.assign(new Error(`未找到子代理：${subagentId}`), { statusCode: 404 });
    const text = String(message || "").trim();
    if (!text) throw new Error("消息内容不能为空");
    const deliveryMode = mode === "steer" ? "steer" : "queue";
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
    rec.status = "working";
    rec.lastAction = deliveryMode === "steer" ? "已发送引导消息…" : "已追加任务…";
    rec.updatedAt = Date.now();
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
      rec.lastAction = "已停止";
      rec.completedAt = Date.now();
      rec.updatedAt = rec.completedAt;
      await this.save();
    }
    const cleaned = cleanupWorktree ? await this.#cleanupWorktree(rec) : { cleaned: false };
    this.notifyClients?.();
    return { ok: true, subagentId: rec.id, status: rec.status, ...cleaned };
  }
}
