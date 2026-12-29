import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { LOCAL_HOST, workingDirectory } from "../../lib/execution-host.js";
import { inferCrossModelSubagentOf } from "../../lib/subagent-detect.js";
import { resolveGeminiCliRuntime } from "../local/cli-discovery.mjs";
import {
  formatUserPromptPreview,
  normalizeTurnAttachments,
  renderInstructionWithAttachments,
} from "../session-attachments.mjs";

import { normalizeAgyProfile } from "./native-models.mjs";
import { LOCAL_SNAPSHOT_VERSION, isPreLaunchSshFailure } from "./remote-cli.mjs";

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
  constructor({ filename, adapter, hosts, settings, catalog, models, commands, lifecycle, resolveAttachments = null, allowLocal = false, localAdapters = {}, defaultAgyProfile = null, providerAuth = null, lookupSubagent = null }) {
    Object.assign(this, { filename, adapter, hosts, settings, catalog, models, commands, lifecycle, resolveAttachments, allowLocal, localAdapters, defaultAgyProfile, providerAuth, lookupSubagent });
    this.sessions = new Map(); this.pending = new Map(); this.writes = Promise.resolve();
    this._saveLoop = null;
    this._saveDirty = false;
    this._nextSaveWaiters = [];
    this.snapshotVersions = new Map();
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
  localAdapterFor(host, provider, hints = null) {
    if (host !== LOCAL_HOST) return null;
    const candidate = this.localAdapters?.[provider];
    if (!this.allowLocal) {
      return candidate?.isAvailable?.() ? candidate : null;
    }
    if (provider === "antigravity") {
      const isDesktopHint = Boolean(
        hints?.desktop || hints?.job?.localDesktop || hints?.localDesktop,
      );
      if (isDesktopHint) {
        return candidate?.isAvailable?.() ? candidate : null;
      }
      const isExplicitCliHint = Boolean(
        hints?.geminiCli ||
          hints?.cliFlavor === "gemini" ||
          hints?.cliFlavor === "agy",
      );
      if (isExplicitCliHint) {
        return null;
      }
      if (!candidate?.isAvailable?.()) return null;
      const config = this.settings?.(provider, host) || {};
      const rt = resolveGeminiCliRuntime(process.env, process.platform, {
        configuredExecutable: config.executable,
      });
      if (!rt.nativeCli) return candidate;
    }
    return null;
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
    this._saveDirty = true;
    const waiter = new Promise((resolve, reject) => {
      this._nextSaveWaiters.push({ resolve, reject });
    });
    if (!this._saveLoop) {
      this._saveLoop = this.#drainSaves().finally(() => {
        this._saveLoop = null;
      });
    }
    this.writes = waiter;
    return waiter;
  }
  async #drainSaves() {
    while (this._saveDirty) {
      this._saveDirty = false;
      const batch = this._nextSaveWaiters;
      this._nextSaveWaiters = [];
      try {
        const data = JSON.stringify([...this.sessions.values()]);
        await mkdir(path.dirname(this.filename), { recursive: true });
        const temporary = `${this.filename}.tmp`;
        await writeFile(temporary, data, { mode: 0o600 });
        await rename(temporary, this.filename);
        for (const w of batch) w.resolve();
      } catch (error) {
        for (const w of batch) w.reject(error);
      }
      if (this._saveDirty) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  }
  entries() {
    return [...this.sessions.values()].map((session) => {
      const { key, host, provider, sessionId, cwd, projectCwdPinned, title, model, status, updatedAt, phase, subagents, agyProfile, agyHistoryProfile, desktop, geminiCli, cliFlavor } = session;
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
        ...(desktop ? { desktop: true } : {}),
        ...(geminiCli ? { geminiCli: true } : {}),
        ...(cliFlavor ? { cliFlavor } : {}),
        ...(projectCwdPinned ? { projectCwdPinned: true } : {}),
        ...(provider === "antigravity" ? { profile: agyHistoryProfile ?? agyProfile ?? "", agyProfile: agyProfile ?? "" } : {}),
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
      // Dispatch only an explicit cross-account follow-up after a clean finish.
      // This also handles a bridge restart between completion and dispatch.
      for (const session of this.sessions.values()) {
        if (session.agyQueued && !session.agyQueued.error && TERMINAL_TURN_STATUSES.has(session.status)) {
          await this.dispatchAgyFollowup(session);
        }
      }
    } finally { this.refreshing = false; }
  }
  // A scanned native session and its managed entry can have different keys.
  // Resolve both to the same record before locking a send or account change.
  #resolveEntry(key) {
    if (!key) return {};
    const direct = this.sessions.get(key);
    if (direct) return { session: direct };
    const existing = this.catalog.get(key);
    if (existing?.sessionId) {
      for (const session of this.sessions.values()) {
        if (session.host === existing.host && session.provider === existing.provider && session.sessionId === existing.sessionId) {
          return { session };
        }
      }
    }
    return { existing };
  }
  async #checkAgyAccount(host, target, defer = false, expectedEmail = "") {
    if (!this.providerAuth || !this.lifecycle) throw new Error("无法核实 AGY 账号和会话状态");
    const { antigravity } = await this.providerAuth(host, target);
    const account = target ? antigravity?.profiles?.find((item) => item.profile === target) : antigravity;
    if (!account?.installed || !account.loggedIn || account.error) throw new Error("目标 AGY 账号不存在或未登录");
    if (account.verificationRequired && !defer) throw new Error("请先在目标账号的 agy 终端完成 Google 账号验证，或切回原账号");
    const email = String(account.email || "").trim().toLowerCase();
    if (expectedEmail && email !== String(expectedEmail).trim().toLowerCase()) {
      throw new Error("此账号的登录身份已变化，请刷新并重新选择。消息未发送。");
    }
    return email;
  }
  async switchAgyProfile({ key, profile, expectedProfile, expectedEmail = "", defer = false }) {
    if (typeof key !== "string" || typeof profile !== "string" || typeof expectedProfile !== "string") {
      throw new Error("请指定会话、当前账号和目标账号");
    }
    const { session, existing } = this.#resolveEntry(key);
    const entry = session || existing;
    if (entry?.provider !== "antigravity" || !entry.sessionId || entry.job?.localDesktop || this.localAdapterFor(entry.host, entry.provider)) {
      throw new Error("仅支持已有的 AGY CLI 会话");
    }
    if (!this.hostAvailable(entry.host, entry.provider)) throw new Error("设备当前离线");
    if (entry.agyQueued) throw new Error("请先撤回已排队的换号消息");
    const active = session?.job?.interactive && ["running", "waiting_permission"].includes(session.status);
    const schedule = active && defer === true;
    const reserveNative = !session && defer === true;
    if (this.launchingKeys.has(entry.key) || (session && !schedule && !TERMINAL_TURN_STATUSES.has(session.status)) ||
        (!session && !reserveNative && ["running", "waiting_permission", "launching", "finishing", "stopping", "unknown"].includes(entry.status)) ||
        (!reserveNative && (entry.externalLock?.locked || entry.scopeRun?.active)) || entry.queue?.length || entry.steering ||
        (!schedule && (entry.permissions?.length || entry.subagents?.some((item) => item.status === "working")))) {
      throw new Error("会话正在使用或等待授权，请等待本轮结束后切换账号");
    }
    if (entry.phase && entry.phase !== "active") throw new Error("请先恢复会话");
    const current = normalizeAgyProfile(session?.agyProfile ?? existing?.profile);
    const selected = session?.agyNextProfile ?? current;
    const target = normalizeAgyProfile(profile);
    if (selected !== normalizeAgyProfile(expectedProfile)) throw new Error("会话账号已变更，请刷新后重试");
    if (target === selected) throw new Error("此账号已在使用中");
    const history = session?.agyHistoryProfile ?? current;
    this.launchingKeys.add(entry.key);
    try {
      const email = target === current ? "" : await this.#checkAgyAccount(entry.host, target, schedule, expectedEmail);
      if (schedule || target === current) {
        // Keep the live object, job, permissions and poller intact. No credential
        // changes or controls are sent to an already running ACP process.
        const previous = session.agyNextProfile;
        const previousEmail = session.agySelectedEmail;
        session.agySelectedEmail = email || undefined;
        if (target === current) delete session.agyNextProfile;
        else session.agyNextProfile = target;
        try {
          await this.save();
        } catch (error) {
          session.agySelectedEmail = previousEmail;
          if (previous === undefined) delete session.agyNextProfile;
          else session.agyNextProfile = previous;
          throw error;
        }
        return this.view(session);
      }
      // A terminal or another service may own a catalog-only conversation.
      // Record only a SCOPE preference. The first real send must check the
      // original native lock, database and selected account before launch.
      if (!reserveNative) {
        await this.lifecycle(entry.host, entry.sessionId, "check", entry.provider, {
          agyProfile: history, agyTargetProfile: target,
        });
      }
      const { host, cwd, provider, sessionId, title, model, updatedAt } = entry;
      const next = {
        ...(session || { key: entry.key, host, cwd, provider, sessionId, title, model, updatedAt, turns: [], status: "completed" }),
        agyHistoryProfile: history,
        agySelectedEmail: email || undefined,
        ...(reserveNative ? { agyProfile: current, agyNextProfile: target } : {
          agyProfile: target,
          agyFallbackProfile: session?.agyFallbackProfile ?? current,
        }),
      };
      if (!reserveNative) delete next.agyNextProfile;
      if (next.agyFallbackProfile === target) delete next.agyFallbackProfile;
      this.sessions.set(entry.key, next);
      try {
        await this.save();
      } catch (error) {
        if (session) this.sessions.set(entry.key, session);
        else this.sessions.delete(entry.key);
        throw error;
      }
      return this.view(next);
    } finally {
      this.launchingKeys.delete(entry.key);
    }
  }
  async queueAgyFollowup({ key, id, turnId, profile, prompt, cancel = false }) {
    const session = this.sessions.get(key);
    if (session?.provider !== "antigravity" || !session.sessionId || !session.job?.interactive ||
        !/^[a-z0-9_-]{8,100}$/i.test(String(id || ""))) throw new Error("无效的换号消息");
    if (this.launchingKeys.has(key)) throw new Error("正在发送，请稍后再试");
    const previous = session.agyQueued;
    if (cancel) {
      if (!previous || previous.id !== id) throw new Error("排队消息已变更，请刷新");
      delete session.agyQueued;
    } else {
      if (previous?.id === id) return this.view(session);
      if (previous || session.agyNextProfile === undefined || session.agyNextProfile !== profile ||
          session.job.id !== turnId || !["running", "waiting_permission"].includes(session.status) ||
          session.queue?.length || session.steering) throw new Error("本轮或账号已变更，请检查后重新发送");
      if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 60000) throw new Error("请输入消息（不超过 60000 字符）");
      session.agyQueued = { id, profile, turnId, prompt: prompt.trim(), createdAt: Date.now() };
    }
    this.launchingKeys.add(key);
    try {
      await this.save();
      return this.view(session);
    } catch (error) {
      session.agyQueued = previous;
      throw error;
    } finally {
      this.launchingKeys.delete(key);
    }
  }
  async dispatchAgyFollowup(session) {
    const item = session.agyQueued;
    if (!item || item.error || this.launchingKeys.has(session.key)) return;
    if (session.status !== "completed" || session.job?.id !== item.turnId ||
        session.agyNextProfile !== item.profile || session.permissions?.length || session.phase && session.phase !== "active") {
      item.error = "本轮未正常完成或会话已变更，排队内容未发送。";
      return this.save();
    }
    this.launchingKeys.add(session.key);
    try {
      await this.#sendUnlocked({ key: session.key, agyProfile: item.profile, prompt: item.prompt }, item.id, item);
    } catch (error) {
      if (session.agyQueued === item) {
        item.error = String(error.message).slice(0, 400);
        await this.save();
      }
    } finally {
      this.launchingKeys.delete(session.key);
    }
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
      const lockKey = typeof body.key === "string" ? (this.#resolveEntry(body.key).session?.key || body.key) : "";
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
  async #sendUnlocked(body, requestId = "", followup = null) {
    const rawPrompt = String(body.prompt || "").trim();
    if (rawPrompt.length > 60_000) throw new Error("请输入消息（不超过 60000 字符）");
    const resolved = this.#resolveEntry(body.key);
    let session = resolved.session;
    if (session?.agyQueued && session.agyQueued !== followup) throw new Error("请先处理排队的换号消息");
    const existing = resolved.existing;
    if (body.key && !session && !existing) throw new Error("找不到会话，请重新扫描");
    const provider = session?.provider || existing?.provider || body.provider;
    const hasRawAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
    if (!rawPrompt && !hasRawAttachments) throw new Error("请输入消息（不超过 60000 字符）");
    if (!["claude", "antigravity"].includes(provider)) throw new Error("不支持此 Agent");
    const host = session?.host || existing?.host || body.host;
    const isDesktopSession =
      host === LOCAL_HOST &&
      provider === "antigravity" &&
      Boolean(session?.desktop || session?.job?.localDesktop || existing?.desktop);
    const isGeminiCliSession =
      host === LOCAL_HOST &&
      provider === "antigravity" &&
      !isDesktopSession &&
      Boolean(
        session?.geminiCli ||
          existing?.geminiCli ||
          session?.cliFlavor === "gemini" ||
          existing?.cliFlavor === "gemini",
      );
    const isExistingAgyCliSession =
      host === LOCAL_HOST &&
      provider === "antigravity" &&
      !isDesktopSession &&
      !isGeminiCliSession &&
      Boolean(session?.sessionId || existing?.sessionId);
    const targetCliFlavor = isGeminiCliSession
      ? "gemini"
      : isExistingAgyCliSession
        ? "agy"
        : "";
    if (isDesktopSession && !this.localAdapters?.antigravity?.isAvailable?.()) {
      const err = new Error(
        "本机 Antigravity Desktop 当前未运行；请先启动 Antigravity 桌面客户端后再唤醒此桌面会话。",
      );
      err.beforeLaunch = true;
      throw err;
    }
    const localAdapter = this.localAdapterFor(host, provider, {
      desktop: isDesktopSession,
      geminiCli: isGeminiCliSession,
      cliFlavor: targetCliFlavor,
    });
    if (host === LOCAL_HOST && !this.allowLocal && !localAdapter) throw new Error("Claude / Antigravity 网页会话暂需选择远程设备；本机历史可浏览");
    if (!this.hostAvailable(host, provider)) throw new Error("设备当前离线");
    const defaultProfile =
      provider === "antigravity" && !session && !existing && typeof this.defaultAgyProfile === "function"
        ? this.defaultAgyProfile(host)
        : "";
    const deferred = provider === "antigravity" && session?.agyNextProfile !== undefined;
    const selectedProfile = session?.agyNextProfile ?? session?.agyProfile ?? existing?.profile ?? defaultProfile;
    const agyProfile = provider === "antigravity" ? normalizeAgyProfile(body.agyProfile ?? selectedProfile) : "";
    if (provider === "antigravity" && (session || existing) && agyProfile !== normalizeAgyProfile(selectedProfile)) {
      throw new Error("会话账号已变更，请刷新后使用会话内的账号切换菜单");
    }
    const historyProfile = session?.agyHistoryProfile ?? (deferred ? session.agyProfile ?? "" : agyProfile);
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
    let agyExpectedEmail = "";
    if (provider === "antigravity" && (deferred || session?.agyFallbackProfile !== undefined)) {
      if (!resumeId) throw new Error("未找到原会话 ID，无法换号续聊");
      try {
        agyExpectedEmail = await this.#checkAgyAccount(host, agyProfile, false, session.agySelectedEmail || body.expectedEmail);
      } catch (error) {
        if (!deferred) {
          session.agyProfile = session.agyFallbackProfile;
          delete session.agyFallbackProfile;
          delete session.agySelectedEmail;
          await this.save();
          throw new Error(`${error.message} 已恢复原账号，消息未发送。`);
        }
        throw error;
      }
    } else if (provider === "antigravity" && typeof body.expectedEmail === "string") {
      agyExpectedEmail = body.expectedEmail.trim().toLowerCase().slice(0, 320);
    }
    const agyNeedsProbe =
      !localAdapter &&
      provider === "antigravity" &&
      (Boolean(model) || Boolean(effort) || permissionMode === "auto" || permissionMode === "plan");
    const agyModelOpts = agyProfile ? { agyProfile } : undefined;
    const preflightTasks = [];
    if (!localAdapter && rawPrompt && this.commands?.validate) {
      preflightTasks.push(this.commands.validate(host, provider, cwd, rawPrompt));
    }
    let agyResolveTask = null;
    if (provider === "claude" && !localAdapter) {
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
    if (resumeId && this.lifecycle && !localAdapter) {
      const lockOptions = deferred
        ? { agyProfile: historyProfile, agyTargetProfile: agyProfile }
        : historyProfile ? { agyProfile: historyProfile } : undefined;
      preflightTasks.push(this.lifecycle(host, resumeId, "check", provider, lockOptions));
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
    const beforeFollowup = followup ? { ...session, turns: [...session.turns] } : null;
    if (followup) delete session.agyQueued;
    const explicitSubagentOf =
      body.subagentOf && typeof body.subagentOf === "object"
        ? body.subagentOf
        : inferCrossModelSubagentOf({ cwd, prompt: rawPrompt });
    const activeAdapter = localAdapter || this.adapter;
    if (!session) {
      const key = existing?.key || `cli:${randomUUID()}`;
      session = {
        key,
        host,
        cwd,
        provider,
        sessionId: existing?.sessionId || null,
        ...(isDesktopSession || activeAdapter.localDesktop === true ? { desktop: true } : {}),
        ...(isGeminiCliSession ? { geminiCli: true, cliFlavor: "gemini" } : {}),
        ...(targetCliFlavor && !isGeminiCliSession ? { cliFlavor: targetCliFlavor } : {}),
        ...(agyProfile ? { agyProfile } : {}),
        ...(explicitSubagentOf ? { subagentOf: explicitSubagentOf } : {}),
        title: (rawPrompt || attachments.map((a) => a.name).join(", ")).slice(0, 120),
        turns: [],
      };
      this.sessions.set(key, session);
    } else {
      if (isDesktopSession || activeAdapter.localDesktop === true) {
        session.desktop = true;
      }
      if (isGeminiCliSession) {
        session.geminiCli = true;
        session.cliFlavor = "gemini";
      } else if (targetCliFlavor && !session.cliFlavor) {
        session.cliFlavor = targetCliFlavor;
      }
      if (deferred) {
        session.agyHistoryProfile = historyProfile;
        session.agyFallbackProfile = session.agyProfile ?? "";
        session.agyProfile = agyProfile;
        delete session.agyNextProfile;
      }
      if (explicitSubagentOf && !session.subagentOf) {
        session.subagentOf = explicitSubagentOf;
      }
    }
    const task = {
      id: randomUUID(),
      host,
      cwd,
      provider,
      interactive: true,
      supportsControl: activeAdapter.supportsControl !== false,
      localDesktop: activeAdapter.localDesktop === true,
      ...(targetCliFlavor ? { cliFlavor: targetCliFlavor } : {}),
      prompt: effectivePrompt,
      permissionMode,
      effort,
      resumeSessionId: session.sessionId || null,
      ...(agyExpectedEmail ? { agyExpectedEmail } : {}),
      ...(provider === "antigravity" && (agyProfile || !session.sessionId || session.agyHistoryProfile !== undefined) ? { agyProfile } : {}),
      ...(historyProfile !== agyProfile ? { agyHistoryProfile: historyProfile } : {}),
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
    let launchStarted = false;
    try {
      await this.save();
      launchStarted = true;
      const launched = await activeAdapter.launch(task, { providers: { [provider]: config } });
      if (launched?.sessionId) {
        session.sessionId = launched.sessionId;
        task.conversationId = launched.conversationId || launched.sessionId;
        task.launchedAt = launched.launchedAt || Date.now();
      }
      if (launched?.kind === "local-antigravity") {
        task.remote = launched;
      }
      session.status = "running";
      session.turns.at(-1).status = "running";
      session.turns.at(-1).error = null;
    } catch (error) {
      if (error?.beforeLaunch === true || !launchStarted) {
        if (beforeFollowup) {
          for (const key of Object.keys(session)) {
            if (!Object.hasOwn(beforeFollowup, key)) delete session[key];
          }
          Object.assign(session, beforeFollowup);
          throw error;
        }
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
      ...(job?.agyExpectedEmail ? { agyRunEmail: job.agyExpectedEmail } : {}),
      interactive: job?.interactive === true && job?.supportsControl !== false,
      ...(job?.localDesktop ? { localDesktop: true } : {}),
    };
  }
  async control(body) {
    const session = this.sessions.get(body.key);
    if (!session?.job?.interactive || session.job.supportsControl === false) throw new Error("此会话没有可用交互通道");
    if (!["running", "waiting_permission"].includes(session.status)) throw new Error("会话未在运行或正在结束，请刷新后重试");
    if (session.agyNextProfile !== undefined && ["message", "steer"].includes(body.action)) {
      throw new Error("已选择下一轮账号，请先处理当前审批并等待本轮结束，或取消切换");
    }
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
    const activeAdapter =
      (session.job?.localDesktop ? this.localAdapters?.[session.provider] : null) ||
      this.localAdapterFor(session.host, session.provider, session) ||
      this.adapter;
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
    const { session, existing } = this.#resolveEntry(key);
    const entry = session || existing;
    if (!entry || !["claude", "antigravity"].includes(entry.provider) || !entry.sessionId) throw new Error("仅支持已有 Claude / Antigravity 会话");
    if (this.launchingKeys.has(entry.key) || ["launching", "running", "waiting_permission", "stopping", "finishing", "unknown"].includes(entry.status)) throw new Error("会话仍在运行或状态待确认");
    if (!this.hostAvailable(entry.host, entry.provider)) throw new Error("主机离线，未修改归档状态");
    if (!this.lifecycle) throw new Error("远端归档服务不可用");
    this.launchingKeys.add(entry.key);
    try {
      const desktopAdapter =
        entry.host === LOCAL_HOST &&
        (entry.desktop || session?.desktop || session?.job?.localDesktop)
          ? this.localAdapters?.[entry.provider]
          : null;
      const agyProfile = entry.provider === "antigravity" ? (entry.agyHistoryProfile ?? entry.agyProfile ?? entry.profile ?? "") : "";
      const result = desktopAdapter?.changeState
        ? await desktopAdapter.changeState(entry.sessionId, action)
        : await this.lifecycle(entry.host, entry.sessionId, action, entry.provider, agyProfile ? { agyProfile } : undefined);
      for (const item of this.sessions.values()) if (item.host === entry.host && item.provider === entry.provider && item.sessionId === entry.sessionId) item.phase = result.phase;
      // Update the cached catalog immediately, then reconcile against remote state.
      for (const item of this.catalog.records?.values() || []) if (item.host === entry.host && item.provider === entry.provider && item.sessionId === entry.sessionId) item.phase = result.phase;
      await this.save();
      void this.catalog.refresh(true);
      return result;
    } finally {
      this.launchingKeys.delete(entry.key);
    }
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
      const activeAdapter =
        (session.job?.localDesktop ? this.localAdapters?.[session.provider] : null) ||
        this.localAdapterFor(session.host, session.provider, session) ||
        this.adapter;
      const result = await activeAdapter.poll(session.job);
      const snapVersion = result?.[LOCAL_SNAPSHOT_VERSION];
      if (
        snapVersion &&
        this.snapshotVersions.get(session.key) === snapVersion &&
        session.status === result.status
      ) {
        return;
      }
      if (snapVersion) this.snapshotVersions.set(session.key, snapVersion);
      else this.snapshotVersions.delete(session.key);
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
        if (session.agyFallbackProfile !== undefined) {
          if (result.agyResumeFailed && result.status === "failed") {
            session.agyProfile = session.agyFallbackProfile;
            turn.notLaunched = true;
            turn.error = `换号续聊失败，已恢复原账号，消息未发送。\n${turn.error || ""}`;
          }
          delete session.agyFallbackProfile;
          delete session.agySelectedEmail;
        }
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
