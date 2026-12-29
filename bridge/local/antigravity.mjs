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

/**
 * Local Antigravity Desktop adapter backed by the documented localhost
 * `product.v1.ConversationService` HTTP+JSON API and local brain transcripts.
 */
export class LocalAntigravityRuntime {
  constructor({
    env = process.env,
    fetchImpl = fetch,
    resolveProjectId = null,
    appDataDir = "",
    now = () => Date.now(),
    graceIdleMs = 10_000,
  } = {}) {
    this.address = normalizeLoopbackAddress(
      env.SCOPE_ANTIGRAVITY_LS_ADDRESS || env.ANTIGRAVITY_LS_ADDRESS,
    );
    this.csrfToken = normalizeToken(
      env.SCOPE_ANTIGRAVITY_CSRF_TOKEN || env.ANTIGRAVITY_CSRF_TOKEN,
    );
    this.appDataDir =
      String(
        appDataDir ||
          env.SCOPE_ANTIGRAVITY_APP_DATA_DIR ||
          env.ANTIGRAVITY_APP_DATA_DIR ||
          "",
      ).trim() || path.join(os.homedir(), ".gemini", "antigravity");
    this.fetchImpl = fetchImpl;
    this.resolveProjectId = resolveProjectId;
    this.now = now;
    this.graceIdleMs = graceIdleMs;
    this.supportsResume = false;
    this.supportsControl = false;
    this.localDesktop = true;
  }

  isAvailable() {
    return Boolean(this.address && this.csrfToken);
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
    if (!this.isAvailable()) {
      const error = new Error(
        "未检测到本机 Antigravity Desktop 连接凭据（ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN）；请从 Antigravity 内启动 SCOPE 或显式配置环境变量。",
      );
      error.beforeLaunch = true;
      throw error;
    }
    const url = `http://${this.address}/product.v1.ConversationService/${method}`;
    let response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": this.csrfToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (cause) {
      const error = new Error(
        `无法连接本机 Antigravity Desktop 服务（${this.address}）：${cause?.message || cause}；请确认 Antigravity 已运行，或从 Antigravity 内重启 SCOPE 以刷新连接凭据。`,
      );
      error.beforeLaunch = true;
      throw error;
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

  async readTranscriptSummary(conversationId) {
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
        const start = Math.max(0, info.size - MAX_TRANSCRIPT_TAIL_BYTES);
        const length = info.size - start;
        const handle = await open(filePath, "r");
        let chunk;
        try {
          const buf = Buffer.allocUnsafe(length);
          const { bytesRead } = await handle.read(buf, 0, length, start);
          chunk = buf.subarray(0, bytesRead).toString("utf8");
        } finally {
          await handle.close();
        }
        if (start > 0) {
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
    if (!this.isAvailable()) {
      const error = new Error(
        "未检测到本机 Antigravity Desktop 连接凭据（ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN）；请从 Antigravity 内启动 SCOPE。",
      );
      error.beforeLaunch = true;
      throw error;
    }
    if (task.resumeSessionId) {
      const error = new Error(
        "本机 Antigravity Desktop 的 ConversationService 暂只支持新建会话派发、状态监控与归档/删除，不支持对已有桌面会话追加多轮续聊；请在 SCOPE 中新建本机 Antigravity 会话，或在 Antigravity 桌面端继续此对话。",
      );
      error.beforeLaunch = true;
      throw error;
    }
    const requestedModel = this.validateModel(
      config?.providers?.antigravity?.model || task.model || "",
    );
    const projectId =
      typeof this.resolveProjectId === "function" && task.cwd
        ? await this.resolveProjectId(task.cwd)
        : "";
    const promptBody = String(task.prompt || "").trim();
    if (!promptBody) {
      const error = new Error("任务提示词不能为空");
      error.beforeLaunch = true;
      throw error;
    }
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
    const summary = await this.readTranscriptSummary(conversationId);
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
      String(conv?.state?.summary || "").trim() ||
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
