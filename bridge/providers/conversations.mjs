import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { LOCAL_HOST, workingDirectory } from "../../lib/execution-host.js";
import { inferCrossModelSubagentOf } from "../../lib/subagent-detect.js";
import {
  formatUserPromptPreview,
  normalizeTurnAttachments,
  renderInstructionWithAttachments,
} from "../session-attachments.mjs";

import { normalizeAgyProfile } from "./native-models.mjs";
import { isPreLaunchSshFailure } from "./remote-cli.mjs";

const TERMINAL_TURN_STATUSES = new Set(["completed", "failed", "stopped"]);
export const MAX_STORED_TURNS = 12;
export const RECENT_FULL_EVENT_TURNS = 2;
const MAX_COMPLETED_EVENT_INPUT_CHARS = 8_000;
const MAX_LIVE_EVENT_INPUT_CHARS = 16_000;
const MAX_STORED_EVENTS_PER_TURN = 200;

function compactEvent(ev, maxInputChars) {
  if (!ev || typeof ev !== "object") return ev;
  let next = ev;
  if (ev.input !== undefined && ev.input !== null) {
    if (
      typeof ev.input === "object" &&
      !Array.isArray(ev.input) &&
      ev.input.truncated === true &&
      typeof ev.input.preview === "string"
    ) {
      if (ev.input.preview.length > maxInputChars) {
        next = {
          ...next,
          input: { preview: ev.input.preview.slice(0, maxInputChars), truncated: true },
        };
      }
    } else {
      let serialized = "";
      try {
        serialized = typeof ev.input === "string" ? ev.input : JSON.stringify(ev.input);
      } catch {
        serialized = String(ev.input);
      }
      if (serialized.length > maxInputChars) {
        next = {
          ...next,
          input: { preview: serialized.slice(0, maxInputChars), truncated: true },
        };
      }
    }
  }
  if (typeof next.text === "string" && next.text.length > 24_000) {
    next = { ...next, text: next.text.slice(0, 24_000) };
  }
  if (typeof next.detail === "string" && next.detail.length > 4_000) {
    next = { ...next, detail: next.detail.slice(0, 4_000) };
  }
  return next;
}

export function compactSessionTurns(session) {
  if (!session || !Array.isArray(session.turns)) return false;
  let changed = false;

  if (session.turns.length > MAX_STORED_TURNS) {
    const keepStart = session.turns.length - MAX_STORED_TURNS;
    session.turns = session.turns.filter(
      (turn, idx) => idx >= keepStart || !TERMINAL_TURN_STATUSES.has(turn?.status),
    );
    changed = true;
  }

  const fullEventsFrom = Math.max(0, session.turns.length - RECENT_FULL_EVENT_TURNS);
  for (let i = 0; i < session.turns.length; i++) {
    const turn = session.turns[i];
    if (!turn || !Array.isArray(turn.events) || turn.events.length === 0) continue;
    const isTerminal = TERMINAL_TURN_STATUSES.has(turn.status);
    if (isTerminal && i < fullEventsFrom) {
      // Older completed turns are already persisted in native history; retain only
      // follow-up `user` events needed by historyContainsTurn() deduplication.
      const userEvents = turn.events
        .filter((ev) => ev?.kind === "user" && typeof ev.text === "string" && ev.text.trim())
        .map((ev) => compactEvent(ev, MAX_COMPLETED_EVENT_INPUT_CHARS));
      if (userEvents.length !== turn.events.length) {
        turn.events = userEvents;
        changed = true;
      }
      continue;
    }
    const maxInputChars = isTerminal
      ? MAX_COMPLETED_EVENT_INPUT_CHARS
      : MAX_LIVE_EVENT_INPUT_CHARS;
    let events = turn.events;
    if (events.length > MAX_STORED_EVENTS_PER_TURN) {
      const preservedUsers = events
        .slice(0, events.length - MAX_STORED_EVENTS_PER_TURN)
        .filter((ev) => ev?.kind === "user");
      events = [...preservedUsers, ...events.slice(-MAX_STORED_EVENTS_PER_TURN)];
      turn.truncated = true;
      changed = true;
    }
    const compacted = events.map((ev) => {
      const next = compactEvent(ev, maxInputChars);
      if (next !== ev) changed = true;
      return next;
    });
    turn.events = compacted;
  }
  return changed;
}

/** Persistent CLI conversations. One durable spool job per turn; polling never launches work. */
export class CliConversations {
  constructor({ filename, adapter, hosts, settings, catalog, models, commands, lifecycle, resolveAttachments = null, allowLocal = false, localAdapters = {}, defaultAgyProfile = null, lookupSubagent = null }) {
    Object.assign(this, { filename, adapter, hosts, settings, catalog, models, commands, lifecycle, resolveAttachments, allowLocal, localAdapters, defaultAgyProfile, lookupSubagent });
    this.sessions = new Map(); this.pending = new Map(); this.writes = Promise.resolve();
    this.sendRequests = new Map();
    this.controlRequests = new Map();
    this.launchingKeys = new Set();
  }
  #pruneRequestCache(cache) {
    const now = Date.now();
    for (const [id, entry] of cache) {
      if (entry.expiresAt && entry.expiresAt <= now) cache.delete(id);
    }
  }
  localAdapterFor(host, provider) {
    if (host !== LOCAL_HOST || this.allowLocal) return null;
    const candidate = this.localAdapters?.[provider];
    return candidate?.isAvailable?.() ? candidate : null;
  }
  async load() {
    let needsSave = false;
    try {
      for (const session of JSON.parse(await readFile(this.filename, "utf8"))) {
        if (Array.isArray(session.commands) && session.commands.length === 0) {
          delete session.commands;
          needsSave = true;
        }
        // Self-heal persisted sessions trapped in "unknown" by an unambiguous
        // pre-authentication SSH launch drop before remote-job.py ever ran.
        const lastTurn = Array.isArray(session.turns) ? session.turns.at(-1) : null;
        if (
          session.status === "unknown" &&
          lastTurn &&
          lastTurn.status === "launching" &&
          isPreLaunchSshFailure(lastTurn.error)
        ) {
          session.status = "failed";
          lastTurn.status = "failed";
          lastTurn.notLaunched = true;
          lastTurn.error = `SSH 连接在启动前中断（远端任务未创建，可安全重试）：${String(lastTurn.error).trim()}`;
          lastTurn.completedAt = Date.now();
          session.updatedAt = lastTurn.completedAt;
          needsSave = true;
        }
        if (compactSessionTurns(session)) needsSave = true;
        this.sessions.set(session.key, session);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (needsSave) {
      await this.save().catch(() => {});
    }
    return this;
  }
  save() {
    const data = JSON.stringify([...this.sessions.values()]);
    this.writes = this.writes.catch(() => {}).then(async () => {
      await mkdir(path.dirname(this.filename), { recursive: true });
      const temporary = `${this.filename}.tmp`;
      await writeFile(temporary, data, { mode: 0o600 });
      await rename(temporary, this.filename);
    });
    return this.writes;
  }
  entries() {
    return [...this.sessions.values()].map((session) => {
      const { key, host, provider, sessionId, cwd, title, model, status, updatedAt, phase, subagents, agyProfile } = session;
      const subagentOf =
        (typeof this.lookupSubagent === "function"
          ? this.lookupSubagent({ key, host, provider, sessionId: sessionId || "" })
          : null) ||
        session.subagentOf ||
        inferCrossModelSubagentOf({ cwd, title });
      return {
        key,
        host,
        provider,
        sessionId,
        cwd,
        title,
        model,
        status,
        updatedAt,
        phase,
        managed: true,
        ...(agyProfile ? { profile: agyProfile } : {}),
        ...(subagentOf ? { subagentOf } : {}),
        activeSubagents: Array.isArray(subagents) ? subagents.filter((item) => item?.status === "working").length : 0,
      };
    });
  }
  hostAvailable(host, provider = "") {
    if (host === LOCAL_HOST) {
      if (!this.allowLocal) {
        const hasLocalProvider = provider
          ? Boolean(this.localAdapterFor(host, provider))
          : Object.values(this.localAdapters || {}).some((item) => item?.isAvailable?.());
        if (!hasLocalProvider) return false;
      }
      return this.hosts().some((item) => item.alias === LOCAL_HOST);
    }
    return this.hosts().some((item) => item.alias === host && item.reachable);
  }
  start() {
    this.timer = setInterval(() => { void this.refresh(); }, 5000);
    this.timer.unref();
    void this.refresh();
  }
  stop() { clearInterval(this.timer); }
  async refresh() {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const queue = [...this.sessions.values()].filter((session) => {
        if (!session.job) return false;
        if (session.job.localDesktop && session.status === "launching") return false;
        return ["launching", "running", "waiting_permission", "stopping", "finishing", "unknown"].includes(session.status) && this.hostAvailable(session.host, session.provider);
      });
      await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
        for (let session; (session = queue.shift());) await this.read(session.key);
      }));
    } finally { this.refreshing = false; }
  }
  async send(body) {
    const requestId =
      typeof body.requestId === "string" &&
      /^[a-zA-Z0-9_-]{8,100}$/.test(body.requestId.trim())
        ? body.requestId.trim()
        : "";
    if (requestId) {
      this.#pruneRequestCache(this.sendRequests);
      const existingReq = this.sendRequests.get(requestId);
      if (existingReq) {
        return existingReq.promise;
      }
    }
    const run = async () => {
      const lockKey = typeof body.key === "string" ? body.key : "";
      if (lockKey && this.launchingKeys.has(lockKey)) {
        throw new Error("上一轮正在启动中，请勿重复发送");
      }
      if (lockKey) this.launchingKeys.add(lockKey);
      try {
        return await this.#sendUnlocked(body, requestId);
      } finally {
        if (lockKey) this.launchingKeys.delete(lockKey);
      }
    };
    if (!requestId) return run();
    const entry = { promise: null, expiresAt: 0 };
    entry.promise = run().then(
      (result) => {
        entry.expiresAt = Date.now() + 5 * 60_000;
        return result;
      },
      (error) => {
        this.sendRequests.delete(requestId);
        throw error;
      },
    );
    this.sendRequests.set(requestId, entry);
    return entry.promise;
  }
  async #sendUnlocked(body, requestId = "") {
    const rawPrompt = String(body.prompt || "").trim();
    if (rawPrompt.length > 60_000) throw new Error("请输入消息（不超过 60000 字符）");
    let session = body.key ? this.sessions.get(body.key) : null;
    const existing = body.key && !session ? this.catalog.get(body.key) : null;
    if (!session && existing?.sessionId) {
      for (const candidate of this.sessions.values()) {
        if (
          candidate.host === existing.host &&
          candidate.provider === existing.provider &&
          candidate.sessionId === existing.sessionId
        ) {
          session = candidate;
          break;
        }
      }
    }
    if (body.key && !session && !existing) throw new Error("找不到会话，请重新扫描");
    const provider = session?.provider || existing?.provider || body.provider;
    const hasRawAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
    if (!rawPrompt && !hasRawAttachments) throw new Error("请输入消息（不超过 60000 字符）");
    if (!["claude", "antigravity"].includes(provider)) throw new Error("不支持此 Agent");
    const host = session?.host || existing?.host || body.host;
    const localAdapter = this.localAdapterFor(host, provider);
    if (host === LOCAL_HOST && !this.allowLocal && !localAdapter) throw new Error("Claude / Antigravity 网页会话暂需选择远程设备；本机历史可浏览");
    if (!this.hostAvailable(host, provider)) throw new Error("设备当前离线");
    const defaultProfile =
      provider === "antigravity" && !session && !existing && typeof this.defaultAgyProfile === "function"
        ? this.defaultAgyProfile(host)
        : "";
    const agyProfile = provider === "antigravity"
      ? normalizeAgyProfile(body.agyProfile ?? session?.agyProfile ?? existing?.profile ?? defaultProfile ?? "")
      : "";
    const cwd = workingDirectory(host, session?.cwd || existing?.cwd || body.cwd);
    const scopeKey = String(body.attachmentScope || body.key || "new-session");
    const attachments = hasRawAttachments
      ? (this.resolveAttachments
          ? this.resolveAttachments(body.attachments, host, { scope: scopeKey })
          : normalizeTurnAttachments(body.attachments))
      : [];
    if (!rawPrompt && !attachments.length) throw new Error("请输入消息（不超过 60000 字符）");
    if (session && ["launching", "running", "waiting_permission", "stopping", "finishing", "unknown"].includes(session.status)) throw new Error("上一轮尚未结束或状态待确认，请稍后重试");
    const hasLaunchedTurn = Boolean(session?.turns?.some((turn) => !turn?.notLaunched));
    if (hasLaunchedTurn && !session.sessionId) throw new Error("上一轮未返回可续接的会话标识，请新建会话；不会悄悄丢失上下文继续");
    let model = String(body.model ?? session?.model ?? "").trim();
    if (model.length > 200 || /[\x00-\x1f]/.test(model)) throw new Error("模型名称无效");
    const config = { ...this.settings(provider, host), model };
    const permissionMode = body.permissionMode ?? session?.permissionMode ?? (provider === "claude" ? "auto" : "default");
    if (!["auto", "default", "workspace", "plan", ...(provider === "antigravity" ? ["full"] : [])].includes(permissionMode)) throw new Error("不支持此权限设置");
    const effort = String(body.effort ?? session?.effort ?? "");
    if (effort && !["low", "medium", "high", "xhigh", "max"].includes(effort)) throw new Error("不支持此推理强度");
    const resumeId = session?.sessionId || existing?.sessionId;
    if (resumeId && localAdapter && localAdapter.supportsResume === false) {
      throw new Error("本机 Antigravity Desktop 的 ConversationService 暂只支持新建会话派发、状态监控与归档/删除，不支持对已有桌面会话追加多轮续聊；请在 SCOPE 中新建本机 Antigravity 会话，或在 Antigravity 桌面端继续此对话。");
    }
    const agyNeedsProbe =
      provider === "antigravity" &&
      (Boolean(model) || Boolean(effort) || permissionMode === "auto" || permissionMode === "plan");
    const agyModelOpts = agyProfile ? { agyProfile } : undefined;
    const preflightTasks = [];
    if (rawPrompt && this.commands?.validate) {
      preflightTasks.push(this.commands.validate(host, provider, cwd, rawPrompt));
    }
    let agyResolveTask = null;
    if (provider === "claude") {
      if (this.models?.validateClaudeOptions) {
        preflightTasks.push(this.models.validateClaudeOptions(host, model, effort, permissionMode));
      }
    } else if (provider === "antigravity" && agyNeedsProbe) {
      agyResolveTask = (async () => {
        await this.models?.validate?.(host, provider, model, agyModelOpts);
        if (this.models?.validateAgyOptions) {
          return this.models.validateAgyOptions(host, model, effort, permissionMode, agyModelOpts);
        }
        return model;
      })();
      preflightTasks.push(agyResolveTask);
    }
    if (resumeId && this.lifecycle) {
      preflightTasks.push(this.lifecycle(host, resumeId, "check", provider, agyModelOpts));
    }
    if (preflightTasks.length) {
      await Promise.all(preflightTasks);
      if (agyResolveTask) {
        model = await agyResolveTask;
        config.model = model;
      }
    }
    // Model discovery is asynchronous. Recheck the session after it so two
    // sends cannot claim the same native conversation while discovery runs.
    session = body.key ? this.sessions.get(body.key) || session : session;
    if (session && ["launching", "running", "waiting_permission", "stopping", "finishing", "unknown"].includes(session.status)) throw new Error("上一轮尚未结束或状态待确认，请稍后重试");
    const displayPrompt = formatUserPromptPreview(rawPrompt, attachments);
    const effectivePrompt = renderInstructionWithAttachments(rawPrompt, attachments);
    const createdFresh = !session;
    const explicitSubagentOf =
      body.subagentOf && typeof body.subagentOf === "object"
        ? body.subagentOf
        : inferCrossModelSubagentOf({ cwd, prompt: rawPrompt });
    if (!session) {
      const key = existing?.key || `cli:${randomUUID()}`;
      session = {
        key,
        host,
        cwd,
        provider,
        sessionId: existing?.sessionId || null,
        ...(agyProfile ? { agyProfile } : {}),
        ...(explicitSubagentOf ? { subagentOf: explicitSubagentOf } : {}),
        title: (rawPrompt || attachments.map((a) => a.name).join(", ")).slice(0, 120),
        turns: [],
      };
      this.sessions.set(key, session);
    } else {
      if (agyProfile && !session.agyProfile) {
        session.agyProfile = agyProfile;
      }
      if (explicitSubagentOf && !session.subagentOf) {
        session.subagentOf = explicitSubagentOf;
      }
    }
    const activeAdapter = localAdapter || this.adapter;
    const task = {
      id: randomUUID(),
      host,
      cwd,
      provider,
      interactive: true,
      supportsControl: activeAdapter.supportsControl !== false,
      localDesktop: activeAdapter.localDesktop === true,
      prompt: effectivePrompt,
      permissionMode,
      effort,
      resumeSessionId: session.sessionId || null,
      ...(agyProfile ? { agyProfile } : {}),
      ...(Number.isFinite(Number(body.subagentDepth)) && Number(body.subagentDepth) > 0
        ? { subagentDepth: Math.floor(Number(body.subagentDepth)) }
        : {}),
    };
    session.effort = effort;
    session.permissionMode = permissionMode;
    session.model = model; session.status = "launching"; session.updatedAt = Date.now();
    if (requestId) session.lastRequestId = requestId;
    session.queue = [];
    session.subagents = [];
    session.steering = null;
    session.turns.push({ id: task.id, prompt: displayPrompt, text: "", status: "launching", createdAt: session.updatedAt });
    compactSessionTurns(session);
    session.job = task;
    const addedSessionLock = !this.launchingKeys.has(session.key);
    this.launchingKeys.add(session.key);
    try {
      await this.save();
      const launched = await activeAdapter.launch(task, { providers: { [provider]: config } });
      if (launched?.sessionId) {
        session.sessionId = launched.sessionId;
        task.conversationId = launched.conversationId || launched.sessionId;
        task.launchedAt = launched.launchedAt || Date.now();
      }
      session.status = "running";
      session.turns.at(-1).status = "running";
      session.turns.at(-1).error = null;
    } catch (error) {
      if (error?.beforeLaunch === true) {
        session.turns.pop();
        if (requestId && session.lastRequestId === requestId) {
          session.lastRequestId = null;
        }
        if (createdFresh && session.turns.length === 0) {
          this.sessions.delete(session.key);
        } else {
          session.status = session.turns.at(-1)?.status || "completed";
        }
        await this.save();
        throw error;
      }
      // A lost launch response may still mean the remote job started. Never retry automatically.
      session.status = "unknown";
      session.turns.at(-1).error = error.message;
    } finally {
      if (addedSessionLock) this.launchingKeys.delete(session.key);
    }
    await this.save();
    return this.view(session);
  }
  view(session) {
    const { job, ...value } = session;
    return {
      ...value,
      interactive: job?.interactive === true && job?.supportsControl !== false,
      ...(job?.localDesktop ? { localDesktop: true } : {}),
    };
  }
  async control(body) {
    const session = this.sessions.get(body.key);
    if (!session?.job?.interactive || session.job.supportsControl === false) throw new Error("此会话没有可用交互通道");
    if (!["running", "waiting_permission"].includes(session.status)) throw new Error("会话未在运行或正在结束，请刷新后重试");
    if (!this.hostAvailable(session.host, session.provider)) throw new Error("设备当前离线，未发送控制请求");
    const control = { id: String(body.id || randomUUID()), action: body.action };
    if (!/^[a-f0-9-]{36}$/.test(control.id)) throw new Error("请求标识无效");
    // If a client retried a /send that timed out after launch, its retry can
    // arrive via /control once status flips to running; deduplicate by id.
    if (
      session.lastRequestId &&
      control.id === session.lastRequestId &&
      (body.action === "message" || (body.action === "steer" && !body.queueId))
    ) {
      return { controlId: control.id, status: "deduplicated", deduplicated: true };
    }
    const controlCacheKey = `${session.key}:${control.id}`;
    this.#pruneRequestCache(this.controlRequests);
    const existingControl = this.controlRequests.get(controlCacheKey);
    if (existingControl) {
      return existingControl.promise;
    }
    const runControl = async () => {
    if (body.action === "message") {
      const mode = body.mode === undefined ? "steer" : String(body.mode);
      if (!["queue", "steer"].includes(mode)) throw new Error("不支持的消息发送模式");
      const rawPrompt = String(body.prompt || "").trim();
      const hasRawAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
      const attachments = hasRawAttachments
        ? (this.resolveAttachments
            ? this.resolveAttachments(body.attachments, session.host, { scope: session.key })
            : normalizeTurnAttachments(body.attachments))
        : [];
      if ((!rawPrompt && !attachments.length) || rawPrompt.length > 60000) throw new Error("请输入消息（不超过 60000 字符）");
      const liveCommands = Array.isArray(session.commands) && session.commands.length > 0 ? session.commands : undefined;
      if (rawPrompt) await this.commands?.validate(session.host, session.provider, session.cwd, rawPrompt, liveCommands);
      control.mode = mode;
      control.prompt = renderInstructionWithAttachments(rawPrompt, attachments);
      control.displayPrompt = formatUserPromptPreview(rawPrompt, attachments);
    } else if (body.action === "steer") {
      const queueId = body.queueId ? String(body.queueId).trim() : "";
      if (queueId) {
        if (!/^[a-f0-9-]{36}$/.test(queueId)) throw new Error("排队消息标识无效");
        control.queueId = queueId;
      } else {
        const rawPrompt = String(body.prompt || "").trim();
        const hasRawAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
        const attachments = hasRawAttachments
          ? (this.resolveAttachments
              ? this.resolveAttachments(body.attachments, session.host, { scope: session.key })
              : normalizeTurnAttachments(body.attachments))
          : [];
        if ((!rawPrompt && !attachments.length) || rawPrompt.length > 60000) throw new Error("请输入消息（不超过 60000 字符）");
        const liveCommands = Array.isArray(session.commands) && session.commands.length > 0 ? session.commands : undefined;
        if (rawPrompt) await this.commands?.validate(session.host, session.provider, session.cwd, rawPrompt, liveCommands);
        control.prompt = renderInstructionWithAttachments(rawPrompt, attachments);
        control.displayPrompt = formatUserPromptPreview(rawPrompt, attachments);
      }
    } else if (body.action === "cancel_queued") {
      const queueId = String(body.queueId || "").trim();
      if (!/^[a-f0-9-]{36}$/.test(queueId)) throw new Error("排队消息标识无效");
      control.queueId = queueId;
    } else if (body.action === "permission") {
      if (!["allow", "deny", ...(session.provider === "antigravity" ? ["cancel"] : [])].includes(body.decision)) throw new Error("无效审批结果");
      control.requestId = String(body.requestId || ""); control.decision = body.decision;
      if (body.optionId !== undefined) control.optionId = String(body.optionId);
      if (body.content !== undefined) {
        if (!body.content || typeof body.content !== "object" || Array.isArray(body.content) || JSON.stringify(body.content).length > 60000) throw new Error("表单内容无效");
        control.content = body.content;
      }
      if (body.answers) {
        if (typeof body.answers !== "object" || Array.isArray(body.answers) || Object.values(body.answers).some(v => typeof v !== "string" || v.length > 10000)) throw new Error("回答格式无效");
        control.answers = body.answers;
      }
    } else if (body.action !== "stop") throw new Error("不支持的控制操作");
    const activeAdapter = this.localAdapterFor(session.host, session.provider) || this.adapter;
    await activeAdapter.control(session.job, control);
    const isSteer = body.action === "steer" || (body.action === "message" && control.mode === "steer");
    return { controlId: control.id, status: isSteer ? "steering" : "queued" };
    };
    const cacheEntry = { promise: null, expiresAt: 0 };
    cacheEntry.promise = runControl().then(
      (result) => {
        cacheEntry.expiresAt = Date.now() + 5 * 60_000;
        return result;
      },
      (error) => {
        this.controlRequests.delete(controlCacheKey);
        throw error;
      },
    );
    this.controlRequests.set(controlCacheKey, cacheEntry);
    return cacheEntry.promise;
  }
  async changeState({ key, action }) {
    if (!["archive", "delete", "restore"].includes(action)) throw new Error("无效操作");
    const entry = this.sessions.get(key) || this.catalog.get(key);
    if (!entry || !["claude", "antigravity"].includes(entry.provider) || !entry.sessionId) throw new Error("仅支持已有 Claude / Antigravity 会话");
    if (["launching", "running", "waiting_permission", "stopping", "finishing", "unknown"].includes(entry.status)) throw new Error("会话仍在运行或状态待确认");
    if (!this.hostAvailable(entry.host, entry.provider)) throw new Error("主机离线，未修改归档状态");
    if (!this.lifecycle) throw new Error("远端归档服务不可用");
    const agyProfile = entry.provider === "antigravity" ? (entry.agyProfile || entry.profile || "") : "";
    const result = await this.lifecycle(entry.host, entry.sessionId, action, entry.provider, agyProfile ? { agyProfile } : undefined);
    for (const item of this.sessions.values()) if (item.host === entry.host && item.provider === entry.provider && item.sessionId === entry.sessionId) item.phase = result.phase;
    // Update the cached catalog immediately, then reconcile against remote state.
    for (const item of this.catalog.records?.values() || []) if (item.host === entry.host && item.provider === entry.provider && item.sessionId === entry.sessionId) item.phase = result.phase;
    await this.save();
    void this.catalog.refresh(true);
    return result;
  }
  async read(key) {
    const session = this.sessions.get(key);
    if (!session) return null;
    if (session.job && ["launching", "running", "waiting_permission", "stopping", "finishing", "unknown"].includes(session.status)) {
      if (!this.pending.has(key)) {
        this.pending.set(key, this.poll(session).finally(() => this.pending.delete(key)));
      }
      await this.pending.get(key);
    }
    return this.view(session);
  }
  async poll(session) {
    try {
      const activeAdapter = this.localAdapterFor(session.host, session.provider) || this.adapter;
      const result = await activeAdapter.poll(session.job);
      const turn = session.turns.at(-1);
      if (session.job.interactive) {
        session.sessionId = result.sessionId || session.sessionId;
        turn.events = result.events || turn.events || [];
        turn.partial = result.partial || "";
        turn.truncated = Boolean(result.truncated);
        session.permissions = result.permissions || [];
        session.controlResults = result.controlResults || [];
        session.queue = Array.isArray(result.queue) ? result.queue : [];
        session.steering = result.steering || null;
        turn.queue = session.queue;
        if (result.activity && typeof result.activity === "object") {
          session.activity = result.activity;
          turn.activity = result.activity;
        }
        if (Array.isArray(result.commands) && result.commands.length > 0) session.commands = result.commands;
        if (Array.isArray(result.subagents)) {
          session.subagents = result.subagents;
          turn.subagents = result.subagents;
        }
      }
      if (result.status === "not_found" || result.notFound === true) {
        if (this.launchingKeys.has(session.key)) {
          return;
        }
        session.status = "failed";
        session.queue = [];
        session.steering = null;
        turn.queue = [];
        turn.status = "failed";
        turn.notLaunched = true;
        const priorError =
          turn.error &&
          !/等待启动回执|读取进度失败|远端未收到启动请求/.test(turn.error)
            ? `${String(turn.error).trim()}；`
            : "";
        turn.error = `${priorError}${result.error || "远端未收到启动请求（任务未创建，可安全重试）"}`;
        turn.completedAt = Date.now();
        session.updatedAt = turn.completedAt;
        compactSessionTurns(session);
        await this.save();
        return;
      }
      if (["completed", "failed", "stopped"].includes(result.status)) {
        session.status = result.status;
        session.sessionId = result.sessionId || session.sessionId;
        session.queue = [];
        session.steering = null;
        turn.queue = [];
        turn.status = result.status;
        turn.text = (result.text || "").slice(-120_000);
        turn.error = result.error || null;
        turn.errorCode = result.errorCode || null;
        turn.errorDetail = result.errorDetail ? String(result.errorDetail).slice(0, 4000) : null;
        session.errorCode = turn.errorCode;
        session.errorDetail = turn.errorDetail;
        if (result.rateLimit) {
          turn.rateLimit = result.rateLimit;
          session.rateLimit = result.rateLimit;
        }
        if (["stopped", "failed"].includes(result.status) && Array.isArray(session.subagents)) {
          session.subagents = session.subagents.map((item) =>
            item?.status === "working" ? { ...item, status: result.status } : item,
          );
          turn.subagents = session.subagents;
        }
        const completedAtMs =
          Number.isFinite(result.endedAt) && result.endedAt > 0
            ? Math.round(result.endedAt * 1000)
            : Date.now();
        turn.completedAt = completedAtMs;
        session.updatedAt = completedAtMs;
        compactSessionTurns(session);
        await this.save();
        void this.catalog.refresh(true);
      } else {
        session.status = ["running", "waiting_permission", "stopping", "finishing"].includes(result.status) ? result.status : "unknown";
        turn.status = session.status;
        turn.error = result.error || null;
        turn.errorCode = result.errorCode || null;
        turn.errorDetail = result.errorDetail ? String(result.errorDetail).slice(0, 4000) : null;
        session.errorCode = turn.errorCode;
        session.errorDetail = turn.errorDetail;
        if (result.rateLimit) {
          turn.rateLimit = result.rateLimit;
          session.rateLimit = result.rateLimit;
        }
        compactSessionTurns(session);
      }
    } catch (error) { session.turns.at(-1).error = `读取进度失败：${error.message}`; }
  }
  async pruneFinished({
    keys = [],
    sessions = [],
    markerSessionSet = null,
    removeWorktreePaths = false,
  } = {}) {
    const keySet = new Set([...keys].filter(Boolean));
    const sidSet = new Set(
      [...sessions]
        .filter((item) => item?.provider && item?.sessionId)
        .map((item) => `${item.host || LOCAL_HOST}|${item.provider}|${item.sessionId}`),
    );
    const removedKeys = [];
    for (const [key, session] of this.sessions.entries()) {
      if (!session) continue;
      if (
        this.launchingKeys.has(key) ||
        ["launching", "running", "waiting_permission", "stopping", "finishing"].includes(session.status) ||
        (session.agyQueued && !session.agyQueued.error)
      ) {
        continue;
      }
      const sidKey =
        session.provider && session.sessionId
          ? `${session.host || LOCAL_HOST}|${session.provider}|${session.sessionId}`
          : "";
      const cwdNorm = String(session.cwd || "").replace(/\\/g, "/");
      const isWorktreeSession =
        removeWorktreePaths &&
        (cwdNorm.includes("/.local/state/scope/subagent-worktrees/") ||
          cwdNorm.endsWith("/.local/state/scope/subagent-worktrees"));
      const matched =
        keySet.has(key) ||
        (sidKey && sidSet.has(sidKey)) ||
        (sidKey && markerSessionSet instanceof Set && markerSessionSet.has(sidKey)) ||
        isWorktreeSession;
      if (!matched) continue;
      this.sessions.delete(key);
      removedKeys.push(key);
    }
    if (removedKeys.length > 0) {
      await this.save();
    }
    return { removed: removedKeys.length, removedKeys };
  }
}
