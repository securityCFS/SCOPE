import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const LOOPBACK_ADDR_RE = /^(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/i;
const SAFE_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,120}$/;
const SAFE_SID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const MAX_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const MAX_EVENTS = 60;
const MAX_TEXT = 30_000;

export const LOCAL_ANTIGRAVITY_MODELS = Object.freeze([
  {
    id: "flash",
    label: "Flash (默认)",
    efforts: [],
    effortModels: {},
    currentEffort: "",
    supportsAutoMode: false,
    supportsPlanMode: false,
  },
  {
    id: "pro",
    label: "Pro",
    efforts: [],
    effortModels: {},
    currentEffort: "",
    supportsAutoMode: false,
    supportsPlanMode: false,
  },
  {
    id: "flash_lite",
    label: "Flash Lite",
    efforts: [],
    effortModels: {},
    currentEffort: "",
    supportsAutoMode: false,
    supportsPlanMode: false,
  },
]);

function normalizeLoopbackAddress(raw) {
  const value = String(raw || "").trim();
  const match = LOOPBACK_ADDR_RE.exec(value);
  if (!match) return "";
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "";
  return `${match[1]}:${port}`;
}

function normalizeToken(raw) {
  const value = String(raw || "").trim();
  if (!value || /[\r\n\x00-\x1f]/.test(value)) return "";
  return value;
}

function parseTimestampMs(raw, fallback) {
  const ms = Date.parse(String(raw || ""));
  return Number.isFinite(ms) ? ms : fallback;
}

function cleanArgPreview(raw) {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const decoded = JSON.parse(trimmed);
      if (typeof decoded === "string") return decoded;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function normalizeToolInput(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    out[k] = cleanArgPreview(v);
  }
  return out;
}

const CREATED_SUBAGENT_RE =
  /Created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})"/g;
const SENDER_RE = /sender=([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})/;
const TIMESTAMP_HEADER_LINE_RE = /^(Created At|Completed At):\s*\S+\s*$/;

function cleanGenericOutput(raw) {
  const lines = String(raw || "").split(/\r?\n/);
  let idx = 0;
  while (idx < lines.length && idx < 8 && TIMESTAMP_HEADER_LINE_RE.test(lines[idx].trim())) {
    idx += 1;
  }
  const cleaned = lines.slice(idx).join("\n").trim();
  return cleaned || String(raw || "").trim();
}

export function parseTranscriptRows(rows, fallbackNow = Date.now()) {
  let sawPlannerResponse = false;
  let lastAssistantText = "";
  let lastError = "";
  const events = [];
  const pendingToolIds = [];
  const pendingSpawns = [];
  const subagentsById = new Map();

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const type = row.type;
    const at = parseTimestampMs(row.created_at, fallbackNow);
    const stepId = String(row.step_index ?? events.length);

    if (type === "PLANNER_RESPONSE") {
      sawPlannerResponse = true;
      const thinking = typeof row.thinking === "string" ? row.thinking.trim() : "";
      if (thinking) {
        events.push({
          kind: "thinking",
          id: `step-${stepId}-think`,
          text: thinking.slice(0, MAX_TEXT),
          at,
        });
      }
      const content = typeof row.content === "string" ? row.content.trim() : "";
      const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      for (let i = 0; i < calls.length; i += 1) {
        const call = calls[i];
        if (!call || typeof call !== "object") continue;
        const name = String(call.name || call.tool_name || "tool").slice(0, 80);
        const input = normalizeToolInput(call.args || call.arguments || {});
        const toolId = `step-${stepId}-tool-${i}`;
        pendingToolIds.push(toolId);
        if (name === "invoke_subagent" && input && typeof input === "object") {
          pendingSpawns.push({
            toolId,
            role: String(input.Role || "子代理").slice(0, 120),
            typeName: String(input.TypeName || "subagent").slice(0, 60),
            promptPreview: String(input.Prompt || "").slice(0, 480),
          });
        } else if (name === "swarm" && input?.action === "add") {
          pendingSpawns.push({
            toolId,
            role: String(input.name || "worker").slice(0, 120),
            typeName: "swarm",
            promptPreview: String(input.brief || "").slice(0, 480),
          });
        }
        events.push({
          kind: "tool",
          id: toolId,
          name,
          input,
          at,
        });
      }
      if (content) {
        lastAssistantText = content.slice(-MAX_TEXT);
        events.push({
          kind: "assistant",
          id: `step-${stepId}-asst`,
          text: content.slice(0, MAX_TEXT),
          at,
        });
      }
    } else if (type === "GENERIC") {
      const rawContent = typeof row.content === "string" ? row.content : "";
      const pairedId = pendingToolIds.shift() || "";
      let matchedSubagent = false;
      for (const match of rawContent.matchAll(CREATED_SUBAGENT_RE)) {
        matchedSubagent = true;
        const cid = match[1];
        const meta = pendingSpawns.shift() || {
          toolId: pairedId,
          role: `子代理 ${cid.slice(0, 8)}`,
          typeName: "subagent",
          promptPreview: "",
        };
        const toolEvent = events.find((ev) => ev.kind === "tool" && ev.id === meta.toolId);
        if (toolEvent) toolEvent.childId = cid;
        subagentsById.set(cid, {
          id: cid,
          agentId: cid,
          childId: cid,
          role: meta.role,
          typeName: meta.typeName,
          background: true,
          status: "working",
          lastAction: "运行中",
          hasWorkflow: true,
          updatedAt: at,
          ...(meta.promptPreview ? { promptPreview: meta.promptPreview } : {}),
        });
      }
      const cleaned = cleanGenericOutput(rawContent || row.error || "");
      if (pairedId && cleaned && !matchedSubagent) {
        events.push({
          kind: "tool_result",
          id: pairedId,
          text: cleaned.slice(0, 6000),
          at,
        });
      }
    } else if (type === "SYSTEM_MESSAGE" && typeof row.content === "string") {
      const m = SENDER_RE.exec(row.content);
      if (m && subagentsById.has(m[1])) {
        const sub = subagentsById.get(m[1]);
        sub.status = "completed";
        sub.lastAction = "已完成";
        sub.updatedAt = at;
      }
    } else if (type === "ERROR_MESSAGE" || row.status === "ERROR") {
      const errText = String(row.content || row.error || "Antigravity 执行出错")
        .trim()
        .slice(0, 4000);
      if (errText) {
        lastError = errText;
        events.push({
          kind: "error",
          id: `step-${stepId}-err`,
          text: errText,
          at,
        });
      }
    }
  }

  const truncated = events.length > MAX_EVENTS;
  return {
    sawPlannerResponse,
    lastAssistantText,
    lastError,
    events: truncated ? events.slice(-MAX_EVENTS) : events,
    subagents: [...subagentsById.values()].slice(-24),
    truncated,
  };
}

function defaultTitle(prompt) {
  const firstLine = String(prompt || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return (firstLine || "SCOPE Task").slice(0, 80);
}

function pidIsAlive(pid) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function discoverRunningDesktopHub(appDataDir) {
  if (!appDataDir) return null;
  const daemonDir = path.join(appDataDir, "daemon");
  try {
    if (!existsSync(daemonDir) || !statSync(daemonDir).isDirectory()) return null;
    const files = readdirSync(daemonDir)
      .filter((name) => /^hub_\d+\.json$/i.test(name))
      .map((name) => {
        const full = path.join(daemonDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of files) {
      let data;
      try {
        data = JSON.parse(readFileSync(item.full, "utf8"));
      } catch {
        continue;
      }
      if (!data || typeof data !== "object") continue;
      if (!pidIsAlive(data.pid)) continue;
      const address = normalizeLoopbackAddress(`127.0.0.1:${data.httpPort}`);
      const csrfToken = normalizeToken(data.csrfToken);
      if (address && csrfToken) {
        return { address, csrfToken, pid: Number(data.pid) };
      }
    }
  } catch {
    /* ignore unreadable daemon directory */
  }
  return null;
}

function resolveAgentApiBinary(env = process.env, platform = process.platform) {
  const explicit = String(
    env.SCOPE_ANTIGRAVITY_AGENTAPI_EXE || env.ANTIGRAVITY_AGENTAPI_EXE || "",
  ).trim();
  if (explicit) {
    if (
      platform === "win32" &&
      /\.(bat|cmd)$/i.test(explicit) &&
      existsSync(explicit)
    ) {
      try {
        const raw = readFileSync(explicit, "utf8");
        const match = /"([^"]+language_server(?:\.exe)?)"/i.exec(raw);
        if (match && existsSync(match[1])) return match[1];
      } catch {
        /* ignore */
      }
    }
    if (!/\.(bat|cmd|ps1)$/i.test(explicit) && existsSync(explicit)) {
      return explicit;
    }
  }
  if (env !== process.env && !env.LOCALAPPDATA && !env.HOME && !env.USERPROFILE) {
    return "";
  }
  const candidates = [];
  if (platform === "win32") {
    const localAppData =
      env.LOCALAPPDATA ||
      (env === process.env && os.homedir()
        ? path.join(os.homedir(), "AppData", "Local")
        : "");
    if (localAppData) {
      candidates.push(
        path.join(localAppData, "Programs", "antigravity", "resources", "bin", "language_server.exe"),
        path.join(localAppData, "Programs", "Antigravity", "resources", "bin", "language_server.exe"),
      );
    }
  } else if (platform === "darwin") {
    candidates.push(
      "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
      "/Applications/Antigravity.app/Contents/Resources/app/resources/bin/language_server",
    );
  } else {
    candidates.push(
      "/opt/Antigravity/resources/bin/language_server",
      "/usr/lib/antigravity/resources/bin/language_server",
    );
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {
      /* ignore */
    }
  }
  return "";
}

function runAgentApiSendMessage(
  binary,
  { address, csrfToken, projectId = "", conversationId, prompt, baseEnv = process.env },
) {
  return new Promise((resolve, reject) => {
    const cleanEnv = { ...baseEnv };
    for (const key of Object.keys(cleanEnv)) {
      if (key.startsWith("ANTIGRAVITY_")) delete cleanEnv[key];
    }
    cleanEnv.ANTIGRAVITY_LS_ADDRESS = address;
    cleanEnv.ANTIGRAVITY_CSRF_TOKEN = csrfToken;
    if (projectId && projectId !== "outside-of-project") {
      cleanEnv.ANTIGRAVITY_PROJECT_ID = projectId;
    }
    const child = spawn(
      binary,
      ["agentapi", "send-message", conversationId, prompt],
      {
        env: cleanEnv,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      reject(new Error("本机 Antigravity Desktop 消息派发超时"));
    }, 15_000);
    child.stdout.setEncoding("utf8").on("data", (d) => {
      stdout = (stdout + d).slice(0, 64_000);
    });
    child.stderr.setEncoding("utf8").on("data", (d) => {
      stderr = (stderr + d).slice(0, 64_000);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      let parsed = null;
      try {
        parsed = stdout.trim() ? JSON.parse(stdout.trim()) : null;
      } catch {
        parsed = null;
      }
      if (code !== 0 || parsed?.error) {
        const detail =
          parsed?.error ||
          stderr.trim() ||
          stdout.trim() ||
          `exit ${code ?? 1}`;
        reject(
          new Error(`本机 Antigravity Desktop 唤醒续聊失败：${detail}`),
        );
        return;
      }
      resolve(parsed || { ok: true });
    });
  });
}

/**
 * Local Antigravity Desktop adapter backed by the documented localhost
 * `product.v1.ConversationService` HTTP+JSON API, `<appDataDir>/daemon/hub_*.json`
 * auto-discovery, `language_server agentapi send-message` wake/continue, and
 * local brain transcripts.
 */
export class LocalAntigravityRuntime {
  constructor({
    env = process.env,
    fetchImpl = fetch,
    resolveProjectId = null,
    appDataDir = "",
    agentApiExe = "",
    sendDesktopMessage = null,
    allowHubDiscovery = undefined,
    now = () => Date.now(),
    graceIdleMs = 10_000,
  } = {}) {
    this.env = env;
    const explicitAddr =
      env.SCOPE_ANTIGRAVITY_LS_ADDRESS || env.ANTIGRAVITY_LS_ADDRESS || "";
    this.hasExplicitInvalidAddress = Boolean(
      String(explicitAddr).trim() && !normalizeLoopbackAddress(explicitAddr),
    );
    this.explicitAddress = normalizeLoopbackAddress(explicitAddr);
    this.explicitCsrfToken = normalizeToken(
      env.SCOPE_ANTIGRAVITY_CSRF_TOKEN || env.ANTIGRAVITY_CSRF_TOKEN,
    );
    const configuredAppData = String(
      appDataDir ||
        env.SCOPE_ANTIGRAVITY_APP_DATA_DIR ||
        env.ANTIGRAVITY_APP_DATA_DIR ||
        "",
    ).trim();
    this.appDataDir =
      configuredAppData || path.join(os.homedir(), ".gemini", "antigravity");
    this.allowHubDiscovery =
      allowHubDiscovery !== undefined
        ? Boolean(allowHubDiscovery)
        : !this.hasExplicitInvalidAddress &&
          (env === process.env || Boolean(configuredAppData));
    this.discoveredHub = null;
    this.address = this.explicitAddress;
    this.csrfToken = this.explicitCsrfToken;
    this.agentApiExe = String(agentApiExe || "").trim();
    this.sendDesktopMessage = sendDesktopMessage;
    this.fetchImpl = fetchImpl;
    this.resolveProjectId = resolveProjectId;
    this.now = now;
    this.graceIdleMs = graceIdleMs;
    this.supportsControl = false;
    this.localDesktop = true;
  }

  #resolveAgentApi() {
    if (this.agentApiExe) return this.agentApiExe;
    return resolveAgentApiBinary(this.env);
  }

  get supportsResume() {
    return Boolean(
      typeof this.sendDesktopMessage === "function" || this.#resolveAgentApi(),
    );
  }

  #resolveConnection({ forceRefresh = false } = {}) {
    if (
      !forceRefresh &&
      this.explicitAddress &&
      this.explicitCsrfToken
    ) {
      this.address = this.explicitAddress;
      this.csrfToken = this.explicitCsrfToken;
      return { address: this.explicitAddress, csrfToken: this.explicitCsrfToken };
    }
    if (!this.allowHubDiscovery) {
      if (this.explicitAddress && this.explicitCsrfToken) {
        return { address: this.explicitAddress, csrfToken: this.explicitCsrfToken };
      }
      return null;
    }
    if (
      !forceRefresh &&
      this.discoveredHub &&
      pidIsAlive(this.discoveredHub.pid)
    ) {
      this.address = this.discoveredHub.address;
      this.csrfToken = this.discoveredHub.csrfToken;
      return this.discoveredHub;
    }
    const found = discoverRunningDesktopHub(this.appDataDir);
    if (found) {
      this.discoveredHub = found;
      this.address = found.address;
      this.csrfToken = found.csrfToken;
      return found;
    }
    if (this.explicitAddress && this.explicitCsrfToken) {
      return { address: this.explicitAddress, csrfToken: this.explicitCsrfToken };
    }
    this.discoveredHub = null;
    return null;
  }

  isAvailable() {
    return Boolean(this.#resolveConnection());
  }

  models() {
    return LOCAL_ANTIGRAVITY_MODELS.map((item) => ({
      ...item,
      efforts: [...item.efforts],
      effortModels: { ...item.effortModels },
    }));
  }

  validateModel(model) {
    const clean = String(model || "").trim();
    if (!clean) return "";
    if (!SAFE_MODEL_RE.test(clean)) {
      throw new Error("无效的本机 Antigravity 模型名称");
    }
    return clean;
  }

  async call(method, body = {}) {
    let conn = this.#resolveConnection();
    if (!conn) {
      const error = new Error(
        "未检测到本机运行中的 Antigravity Desktop 服务（daemon/hub_*.json 或 ANTIGRAVITY_LS_ADDRESS）；请先启动 Antigravity 桌面客户端。",
      );
      error.beforeLaunch = true;
      throw error;
    }
    const invoke = async (target) => {
      const url = `http://${target.address}/product.v1.ConversationService/${method}`;
      return this.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": target.csrfToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    };
    let response;
    try {
      response = await invoke(conn);
      if ((response.status === 401 || response.status === 403) && this.allowHubDiscovery) {
        const refreshed = this.#resolveConnection({ forceRefresh: true });
        if (
          refreshed &&
          (refreshed.address !== conn.address ||
            refreshed.csrfToken !== conn.csrfToken)
        ) {
          conn = refreshed;
          response = await invoke(conn);
        }
      }
    } catch (cause) {
      if (this.allowHubDiscovery) {
        const refreshed = this.#resolveConnection({ forceRefresh: true });
        if (refreshed && refreshed.address !== conn.address) {
          try {
            conn = refreshed;
            response = await invoke(conn);
          } catch (retryCause) {
            const error = new Error(
              `无法连接本机 Antigravity Desktop 服务（${conn.address}）：${retryCause?.message || retryCause}；请确认 Antigravity 已运行。`,
            );
            error.beforeLaunch = true;
            throw error;
          }
        }
      }
      if (!response) {
        const error = new Error(
          `无法连接本机 Antigravity Desktop 服务（${conn.address}）：${cause?.message || cause}；请确认 Antigravity 已运行，或重启桌面端刷新连接凭据。`,
        );
        error.beforeLaunch = true;
        throw error;
      }
    }
    const raw = await response.text();
    let data = {};
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch {
        data = { message: raw.slice(0, 400) };
      }
    }
    if (!response.ok) {
      const detail = data?.message || data?.error || `HTTP ${response.status}`;
      const error = new Error(`本机 Antigravity Desktop 接口调用失败（${method}）：${detail}`);
      error.statusCode = response.status;
      if (response.status >= 400 && response.status < 500) {
        error.beforeLaunch = true;
      }
      throw error;
    }
    return data;
  }

  async #measureTranscriptBytes(conversationId) {
    const out = {};
    if (!SAFE_SID_RE.test(String(conversationId || ""))) return out;
    const brainRoot = path.resolve(this.appDataDir, "brain");
    const logDir = path.resolve(brainRoot, conversationId, ".system_generated", "logs");
    if (!logDir.startsWith(brainRoot + path.sep)) return out;
    for (const filename of ["transcript.jsonl", "transcript_full.jsonl"]) {
      try {
        const info = await stat(path.join(logDir, filename));
        if (info.isFile()) out[filename] = info.size;
      } catch {
        /* ignore */
      }
    }
    return out;
  }

  async readTranscriptSummary(conversationId, { baselineOffsets = null } = {}) {
    if (!SAFE_SID_RE.test(String(conversationId || ""))) {
      return parseTranscriptRows([], this.now());
    }
    const brainRoot = path.resolve(this.appDataDir, "brain");
    const logDir = path.resolve(brainRoot, conversationId, ".system_generated", "logs");
    if (!logDir.startsWith(brainRoot + path.sep)) {
      return parseTranscriptRows([], this.now());
    }
    for (const filename of ["transcript.jsonl", "transcript_full.jsonl"]) {
      const filePath = path.join(logDir, filename);
      try {
        const info = await stat(filePath);
        if (!info.isFile() || info.size === 0) continue;
        const rawBase =
          baselineOffsets && typeof baselineOffsets === "object"
            ? Number(baselineOffsets[filename] || 0)
            : 0;
        const floorOffset =
          Number.isFinite(rawBase) && rawBase > 0 && rawBase <= info.size
            ? rawBase
            : 0;
        const start = Math.max(floorOffset, info.size - MAX_TRANSCRIPT_TAIL_BYTES);
        const length = info.size - start;
        if (length <= 0) {
          return parseTranscriptRows([], this.now());
        }
        const handle = await open(filePath, "r");
        let chunk;
        try {
          const buf = Buffer.allocUnsafe(length);
          const { bytesRead } = await handle.read(buf, 0, length, start);
          chunk = buf.subarray(0, bytesRead).toString("utf8");
        } finally {
          await handle.close();
        }
        if (start > floorOffset) {
          const newline = chunk.indexOf("\n");
          if (newline >= 0) chunk = chunk.slice(newline + 1);
        }
        const rows = [];
        for (const line of chunk.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === "object") rows.push(parsed);
          } catch {
            /* skip partial line while actively written */
          }
        }
        return parseTranscriptRows(rows, this.now());
      } catch (error) {
        if (error?.code !== "ENOENT") {
          continue;
        }
      }
    }
    return parseTranscriptRows([], this.now());
  }

  async launch(task, config = {}, checkpoint = null) {
    const conn = this.#resolveConnection();
    if (!conn) {
      const error = new Error(
        "未检测到本机运行中的 Antigravity Desktop 服务（daemon/hub_*.json 或 ANTIGRAVITY_LS_ADDRESS）；请先启动 Antigravity 桌面客户端。",
      );
      error.beforeLaunch = true;
      throw error;
    }
    const promptBody = String(task.prompt || "").trim();
    if (!promptBody) {
      const error = new Error("任务提示词不能为空");
      error.beforeLaunch = true;
      throw error;
    }
    if (task.resumeSessionId) {
      const conversationId = String(task.resumeSessionId).trim();
      if (!SAFE_SID_RE.test(conversationId)) {
        const error = new Error("无效的本机 Antigravity 会话 ID");
        error.beforeLaunch = true;
        throw error;
      }
      const agentApiBin = this.#resolveAgentApi();
      if (typeof this.sendDesktopMessage !== "function" && !agentApiBin) {
        const error = new Error(
          "本机 Antigravity Desktop 的 ConversationService 暂只支持新建会话派发、状态监控与归档/删除，不支持对已有桌面会话追加多轮续聊；请在 SCOPE 中新建本机 Antigravity 会话，或在 Antigravity 桌面端继续此对话。",
        );
        error.beforeLaunch = true;
        throw error;
      }
      const conv = await this.call("GetConversation", { conversationId });
      const runState = String(conv?.state?.runState || "");
      if (runState === "RUN_STATE_RUNNING" || runState === "RUN_STATE_CANCELLING") {
        const error = new Error(
          "该 Antigravity Desktop 会话当前正在桌面端运行中，请等待本轮完成后再发送后续消息。",
        );
        error.beforeLaunch = true;
        throw error;
      }
      const projectId = String(conv?.metadata?.projectId || "").trim();
      const baselineOffsets = await this.#measureTranscriptBytes(conversationId);
      const activeConn = this.#resolveConnection() || conn;
      try {
        if (typeof this.sendDesktopMessage === "function") {
          await this.sendDesktopMessage({
            address: activeConn.address,
            csrfToken: activeConn.csrfToken,
            projectId,
            conversationId,
            prompt: promptBody,
          });
        } else {
          await runAgentApiSendMessage(agentApiBin, {
            address: activeConn.address,
            csrfToken: activeConn.csrfToken,
            projectId,
            conversationId,
            prompt: promptBody,
            baseEnv: this.env,
          });
        }
      } catch (cause) {
        const error =
          cause instanceof Error ? cause : new Error(String(cause));
        error.beforeLaunch = true;
        throw error;
      }
      const remote = {
        kind: "local-antigravity",
        id: task.id,
        sessionId: conversationId,
        conversationId,
        resumed: true,
        baselineOffsets,
        ...(projectId ? { projectId } : {}),
        launchedAt: this.now(),
      };
      if (typeof checkpoint === "function") {
        await checkpoint(remote);
      }
      return remote;
    }
    const requestedModel = this.validateModel(
      config?.providers?.antigravity?.model || task.model || "",
    );
    const projectId =
      typeof this.resolveProjectId === "function" && task.cwd
        ? await this.resolveProjectId(task.cwd)
        : "";
    const effectivePrompt =
      !projectId && task.cwd
        ? `[工作目录：${task.cwd}]\n\n${promptBody}`
        : promptBody;
    const payload = {
      title: defaultTitle(promptBody),
      tags: ["scope"],
      ...(requestedModel ? { model: requestedModel } : {}),
      ...(projectId ? { projectId } : {}),
      prompt: [{ text: effectivePrompt }],
    };
    const result = await this.call("CreateConversation", payload);
    const conversation = result?.conversation || result;
    const conversationId = String(conversation?.id || "").trim();
    if (!conversationId) {
      throw new Error("本机 Antigravity Desktop 未返回会话 ID");
    }
    const remote = {
      kind: "local-antigravity",
      id: task.id,
      sessionId: conversationId,
      conversationId,
      ...(projectId ? { projectId } : {}),
      launchedAt: this.now(),
    };
    if (typeof checkpoint === "function") {
      await checkpoint(remote);
    }
    return remote;
  }

  async poll(task) {
    const conversationId = String(
      task.conversationId ||
        task.remote?.conversationId ||
        task.remote?.sessionId ||
        task.sessionId ||
        "",
    ).trim();
    if (!conversationId) {
      if (!task.launchedAt && !task.remote?.launchedAt) {
        return { status: "running", partial: "", events: [], truncated: false };
      }
      return {
        status: "failed",
        error: "缺少本机 Antigravity 会话标识",
      };
    }
    const conv = await this.call("GetConversation", { conversationId });
    const runState = String(conv?.state?.runState || "");
    const baselineOffsets =
      task.baselineOffsets || task.remote?.baselineOffsets || null;
    const isResumed = Boolean(task.resumed || task.remote?.resumed);
    const summary = await this.readTranscriptSummary(conversationId, {
      baselineOffsets,
    });
    const launchedAt = Number(task.launchedAt || task.remote?.launchedAt || 0);
    const withinGrace =
      launchedAt > 0 && this.now() - launchedAt < this.graceIdleMs;

    if (runState === "RUN_STATE_RUNNING") {
      return {
        status: "running",
        sessionId: conversationId,
        partial: summary.lastAssistantText,
        events: summary.events,
        subagents: summary.subagents,
        truncated: summary.truncated,
      };
    }
    if (runState === "RUN_STATE_CANCELLING") {
      return {
        status: "stopping",
        sessionId: conversationId,
        partial: summary.lastAssistantText,
        events: summary.events,
        subagents: summary.subagents,
        truncated: summary.truncated,
      };
    }
    if (
      runState === "RUN_STATE_IDLE" &&
      !summary.sawPlannerResponse &&
      !summary.lastError &&
      withinGrace
    ) {
      return {
        status: "running",
        sessionId: conversationId,
        partial: "",
        events: summary.events,
        subagents: summary.subagents,
        truncated: summary.truncated,
      };
    }
    if (summary.lastError && !summary.lastAssistantText) {
      return {
        status: "failed",
        sessionId: conversationId,
        text: "",
        error: summary.lastError,
        events: summary.events,
        subagents: summary.subagents,
        truncated: summary.truncated,
      };
    }
    const finalText =
      summary.lastAssistantText ||
      (!isResumed ? String(conv?.state?.summary || "").trim() : "") ||
      "";
    return {
      status: "completed",
      sessionId: conversationId,
      text: finalText,
      events: summary.events,
      subagents: summary.subagents,
      truncated: summary.truncated,
    };
  }

  async control() {
    throw new Error(
      "本机 Antigravity Desktop 会话暂不支持在 SCOPE 中途发消息或停止，请在 Antigravity 客户端中直接操作。",
    );
  }

  async changeState(sessionId, action) {
    const conversationId = String(sessionId || "").trim();
    if (!SAFE_SID_RE.test(conversationId)) {
      throw new Error("无效的 Antigravity 会话 ID");
    }
    if (action === "check") {
      const conv = await this.call("GetConversation", { conversationId });
      return {
        phase: conv?.annotations?.archived ? "archived" : "active",
        running: conv?.state?.runState === "RUN_STATE_RUNNING",
      };
    }
    if (action === "archive") {
      await this.call("UpdateConversation", {
        conversationId,
        annotations: { archived: true },
      });
      return { phase: "archived" };
    }
    if (action === "restore") {
      await this.call("UpdateConversation", {
        conversationId,
        annotations: { archived: false },
      });
      return { phase: "active" };
    }
    if (action === "delete") {
      await this.call("DeleteConversation", { conversationId });
      return { phase: "deleted" };
    }
    throw new Error(`不支持的本机 Antigravity 状态操作：${action}`);
  }

  async archive(task) {
    const conversationId =
      task?.remote?.conversationId || task?.remote?.sessionId || task?.conversationId;
    if (!conversationId) return { phase: "archived" };
    return this.changeState(conversationId, "archive");
  }

  async restore(task) {
    const conversationId =
      task?.remote?.conversationId || task?.remote?.sessionId || task?.conversationId;
    if (!conversationId) return { phase: "active" };
    return this.changeState(conversationId, "restore");
  }
}

export function createRoutedAntigravityAdapter({
  local,
  remote,
  localHost = "@local",
  preferLocal = true,
}) {
  const isPreferred = () =>
    typeof preferLocal === "function" ? Boolean(preferLocal()) : Boolean(preferLocal);
  const shouldUseLocal = (task) =>
    isPreferred() && task?.host === localHost && Boolean(local?.isAvailable?.());
  return {
    launch(task, config, checkpoint) {
      return shouldUseLocal(task)
        ? local.launch(task, config, checkpoint)
        : remote.launch(task, config, checkpoint);
    },
    poll(task) {
      return shouldUseLocal(task) || task?.remote?.kind === "local-antigravity"
        ? local.poll(task)
        : remote.poll(task);
    },
    control(task, control) {
      return shouldUseLocal(task) ? local.control(task, control) : remote.control(task, control);
    },
    archive(task) {
      return shouldUseLocal(task) || task?.remote?.kind === "local-antigravity"
        ? local.archive(task)
        : remote.archive(task);
    },
    restore(task) {
      return shouldUseLocal(task) || task?.remote?.kind === "local-antigravity"
        ? local.restore(task)
        : remote.restore(task);
    },
  };
}
