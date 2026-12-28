import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { LOCAL_HOST } from "../../lib/execution-host.js";
import {
  classifyPeerTier,
  cloneDefaultPeerCoordPolicy,
  formatPeerInquiryEnvelope,
  isSameSessionIdentity,
  normalizeCwdPath,
  normalizePeerCoordPolicy,
} from "../../lib/peer-coordination.js";
import { activityTime } from "../../lib/session-activity.js";
import { catalogKey } from "../session-catalog/catalog.mjs";
import { isSubagentWorktreePath } from "../subagents/service.mjs";

const RUNNING_STATUSES = new Set([
  "launching",
  "running",
  "working",
  "waiting_permission",
  "stopping",
  "finishing",
]);
const MAX_STORED_INQUIRIES = 100;
const WAIT_POLL_MS = 1_200;

function clip(value, maxLen) {
  const s = String(value || "").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen)}…`;
}

function makePeerId({ host, provider, sessionId, key }) {
  const basis = sessionId
    ? `${host}\0${provider}\0${sessionId}`
    : String(key || `${host}\0${provider}`);
  const shortHash = createHash("sha256").update(basis).digest("hex").slice(0, 10);
  const provShort = provider === "antigravity" ? "agy" : provider || "agent";
  return `peer-${provShort}-${shortHash}`;
}

function identityToken(item) {
  if (!item) return "";
  if (item.sessionId && item.provider) {
    return `${item.host || LOCAL_HOST}\0${item.provider}\0${item.sessionId}`;
  }
  return String(item.key || "");
}

export class PeerCoordinationService {
  constructor({
    stateDirectory,
    getSnapshot,
    cliConversations,
    sessionCatalog,
    appServerManager,
    readSession,
    sendSession,
    wakeCodexSession = null,
    loadCodexDialogue = null,
    notifyClients = null,
    now = () => Date.now(),
  }) {
    this.stateDirectory = stateDirectory;
    this.configFile = path.join(stateDirectory, "peer-coordination.json");
    this.getSnapshot = getSnapshot;
    this.cliConversations = cliConversations;
    this.sessionCatalog = sessionCatalog;
    this.appServerManager = appServerManager;
    this.readSession = readSession;
    this.sendSession = sendSession;
    this.wakeCodexSession = wakeCodexSession;
    this.loadCodexDialogue = loadCodexDialogue;
    this.notifyClients = notifyClients;
    this.now = now;

    this.policy = cloneDefaultPeerCoordPolicy();
    this.inquiries = [];
    this.activeWaiters = new Map(); // inquiryId -> { inquiry, resolveTarget(targetPeerId, answer, meta), ... }
    this.activeIncomingByTarget = new Map(); // identityToken -> Set<inquiry>
    this.writes = Promise.resolve();
  }

  async load() {
    try {
      const raw = JSON.parse(await readFile(this.configFile, "utf8"));
      this.policy = normalizePeerCoordPolicy(raw?.policy ?? raw, { strict: false });
    } catch (error) {
      if (error?.code !== "ENOENT") {
        this.policy = cloneDefaultPeerCoordPolicy();
      }
    }
    return this;
  }

  getPolicy() {
    return normalizePeerCoordPolicy(this.policy, { strict: false });
  }

  async updatePolicy(nextRaw) {
    const next = normalizePeerCoordPolicy(nextRaw, { strict: true });
    this.policy = next;
    await this.#persistPolicy();
    this.notifyClients?.();
    return this.getPolicy();
  }

  async resetPolicy() {
    this.policy = cloneDefaultPeerCoordPolicy();
    await this.#persistPolicy();
    this.notifyClients?.();
    return this.getPolicy();
  }

  #persistPolicy() {
    const payload = JSON.stringify(
      { version: 1, updatedAt: new Date(this.now()).toISOString(), policy: this.policy },
      null,
      2,
    ) + "\n";
    this.writes = this.writes.catch(() => {}).then(async () => {
      await mkdir(path.dirname(this.configFile), { recursive: true });
      const tmp = `${this.configFile}.tmp`;
      await writeFile(tmp, payload, { mode: 0o600 });
      await rename(tmp, this.configFile);
    });
    return this.writes;
  }

  #recordInquiry(record) {
    this.inquiries.unshift(record);
    if (this.inquiries.length > MAX_STORED_INQUIRIES) {
      this.inquiries.length = MAX_STORED_INQUIRIES;
    }
  }

  recentInquiries(limit = 20) {
    const cap = Math.max(1, Math.min(MAX_STORED_INQUIRIES, Number(limit) || 20));
    return this.inquiries.slice(0, cap).map((item) => ({
      inquiryId: item.inquiryId,
      createdAt: item.createdAt,
      hop: item.hop,
      question: clip(item.question, 240),
      caller: item.caller,
      status: item.status,
      targets: item.targets.map((t) => ({
        peerId: t.peerId,
        provider: t.provider,
        host: t.host,
        cwd: t.cwd,
        title: t.title,
        tier: t.tier,
        status: t.status,
        deliveryMode: t.deliveryMode || "",
        woke: Boolean(t.woke),
        answerPreview: t.answer ? clip(t.answer, 240) : "",
        reason: t.reason || "",
      })),
    }));
  }

  /**
   * Collect all discoverable sessions across Claude Code, Antigravity, and Codex
   * across all hosts, merging live runtime state over catalog records.
   */
  discoverAllCandidates() {
    const byIdentity = new Map();
    const snapshot = this.getSnapshot?.() || {};
    const hostsList = Array.isArray(snapshot.hosts) ? snapshot.hosts : [];
    const reachableHosts = new Set(
      hostsList
        .filter((h) => h && (h.reachable || h.alias === LOCAL_HOST))
        .map((h) => h.alias),
    );
    reachableHosts.add(LOCAL_HOST);

    const upsert = (cand) => {
      const idTok = identityToken(cand);
      if (!idTok) return;
      const prev = byIdentity.get(idTok);
      if (!prev) {
        byIdentity.set(idTok, cand);
        return;
      }
      // Prefer richer live/managed metadata while preserving disk flags & newer timestamps.
      byIdentity.set(idTok, {
        ...prev,
        ...cand,
        key: cand.managed ? cand.key : prev.managed ? prev.key : cand.key || prev.key,
        cwd: cand.cwd || prev.cwd,
        title: cand.title || prev.title,
        model: cand.model || prev.model,
        running: Boolean(prev.running || cand.running),
        resident: Boolean(prev.resident || cand.resident),
        managed: Boolean(prev.managed || cand.managed),
        externalLocked: Boolean(prev.externalLocked || cand.externalLocked),
        remoteScopeActive: Boolean(
          (prev.remoteScopeActive || cand.remoteScopeActive) && !(prev.locallyRunning || cand.locallyRunning),
        ),
        locallyRunning: Boolean(prev.locallyRunning || cand.locallyRunning),
        archived: Boolean(prev.archived || cand.archived),
        isSubagent: Boolean(prev.isSubagent || cand.isSubagent),
        status: cand.locallyRunning
          ? cand.status
          : prev.locallyRunning
            ? prev.status
            : cand.running
              ? cand.status
              : prev.running
                ? prev.status
                : cand.status || prev.status,
        lastAction: cand.lastAction || prev.lastAction || "",
        updatedAt: Math.max(Number(prev.updatedAt) || 0, Number(cand.updatedAt) || 0),
        agyProfile: cand.agyProfile || prev.agyProfile || "",
        rolloutPath: cand.rolloutPath || prev.rolloutPath || "",
      });
    };

    // 1. Catalog entries (Claude, Antigravity, Codex on disk)
    const catalogEntries = this.sessionCatalog?.state?.()?.state?.entries || [];
    for (const entry of catalogEntries) {
      if (!entry || !entry.host || !entry.provider) continue;
      if (!reachableHosts.has(entry.host)) continue;
      const remoteScopeActive = Boolean(entry.scopeRun?.active);
      const externalLocked = Boolean(entry.externalLock?.locked);
      const archived = ["archived", "deleted"].includes(entry.phase || "");
      const isSubagent = Boolean(entry.subagentOf) || isSubagentWorktreePath(entry.cwd);
      upsert({
        key: entry.key,
        host: entry.host,
        provider: entry.provider,
        sessionId: entry.sessionId || "",
        cwd: entry.cwd || "",
        title: clip(entry.title || entry.sessionId || entry.key, 140),
        model: entry.model || "",
        status: remoteScopeActive
          ? entry.scopeRun?.status || "running"
          : externalLocked
            ? entry.externalLock?.status || "running"
            : "idle",
        running: remoteScopeActive || (externalLocked && ["running", "working", "shell", "tool"].includes(entry.externalLock?.status || "")),
        locallyRunning: false,
        resident: false,
        managed: false,
        externalLocked,
        remoteScopeActive,
        archived,
        isSubagent,
        updatedAt: Math.max(
          activityTime(entry.updatedAt),
          remoteScopeActive ? activityTime(entry.scopeRun?.updatedAt) : 0,
        ),
        agyProfile: entry.profile || "",
        rolloutPath: "",
        lastAction: "",
      });
    }

    // 2. Managed CLI conversations (Claude & Antigravity owned by this Bridge)
    for (const entry of this.cliConversations?.entries?.() || []) {
      if (!entry || !entry.host || !entry.provider) continue;
      if (!reachableHosts.has(entry.host)) continue;
      const locallyRunning = RUNNING_STATUSES.has(entry.status || "");
      const session = this.cliConversations?.sessions?.get?.(entry.key);
      const lastTurn = session?.turns?.at?.(-1);
      const lastEv = lastTurn?.events?.at?.(-1);
      const lastAction =
        lastEv?.kind === "tool"
          ? `${lastEv.name || "tool"}`
          : lastTurn?.partial
            ? "生成回复中"
            : "";
      const archived = ["archived", "deleted"].includes(entry.phase || "");
      const isSubagent = Boolean(entry.subagentOf) || isSubagentWorktreePath(entry.cwd);
      const isCliResident = Boolean(locallyRunning || session?.job?.resident);
      upsert({
        key: entry.key,
        host: entry.host,
        provider: entry.provider,
        sessionId: entry.sessionId || "",
        cwd: entry.cwd || "",
        title: clip(entry.title || entry.sessionId || entry.key, 140),
        model: entry.model || "",
        status: entry.status || "idle",
        running: locallyRunning,
        locallyRunning,
        resident: isCliResident,
        managed: true,
        externalLocked: false,
        remoteScopeActive: false,
        archived,
        isSubagent,
        updatedAt: activityTime(entry.updatedAt),
        agyProfile: entry.agyProfile || entry.profile || "",
        rolloutPath: "",
        lastAction: clip(lastAction, 100),
      });
    }

    // 3. Live / Resident Codex sessions from Snapshot + AppServerManager
    const managedCodexByKey = new Map();
    for (const rec of this.appServerManager?.sessionRecords?.() || []) {
      if (!rec?.host || !rec?.sessionId) continue;
      managedCodexByKey.set(`${rec.host}\0${rec.sessionId}`, rec);
    }

    for (const hostObj of hostsList) {
      if (!hostObj || (!hostObj.reachable && hostObj.alias !== LOCAL_HOST)) continue;
      for (const agent of hostObj.agents || []) {
        const sid = agent.rollout?.id;
        if (!sid) continue;
        const isSubagent = Boolean(agent.rollout?.isSubagent) || isSubagentWorktreePath(agent.cwd || agent.rollout?.cwd);
        const rec = managedCodexByKey.get(`${hostObj.alias}\0${sid}`);
        const connected = Boolean(
          rec || this.appServerManager?.isConnected?.(hostObj.alias, sid),
        );
        const isWorking =
          agent.status === "working" || rec?.status === "working";
        const remoteAppServer = Boolean(agent.remoteAppServer && !connected);
        const externalLocked = Boolean(
          !connected && !remoteAppServer && agent.pane && !agent.appServer,
        );
        const key = catalogKey(hostObj.alias, "codex", sid);
        upsert({
          key,
          host: hostObj.alias,
          provider: "codex",
          sessionId: sid,
          cwd: agent.cwd || agent.rollout?.cwd || rec?.cwd || "",
          title: clip(
            agent.title || agent.rollout?.firstUser || sid,
            140,
          ),
          model: agent.rollout?.model || rec?.model || "",
          status: isWorking ? "running" : "idle",
          running: isWorking,
          locallyRunning: Boolean(isWorking && connected),
          resident: connected,
          managed: connected,
          externalLocked,
          remoteScopeActive: remoteAppServer,
          archived: Boolean(agent.archived),
          isSubagent,
          updatedAt: Math.max(
            activityTime(agent.rollout?.lastEventAt),
            activityTime(agent.rollout?.mtimeMs),
            activityTime(rec?.updatedAt),
          ),
          agyProfile: "",
          rolloutPath: agent.rollout?.path || rec?.path || "",
          lastAction: clip(agent.rollout?.lastAction || "", 100),
        });
      }
    }

    // Also include connected app-server records not yet in snapshot
    for (const rec of managedCodexByKey.values()) {
      if (!reachableHosts.has(rec.host)) continue;
      const key = catalogKey(rec.host, "codex", rec.sessionId);
      const isWorking = rec.status === "working";
      upsert({
        key,
        host: rec.host,
        provider: "codex",
        sessionId: rec.sessionId,
        cwd: rec.cwd || "",
        title: clip(rec.title || rec.sessionId, 140),
        model: rec.model || "",
        status: isWorking ? "running" : "idle",
        running: isWorking,
        locallyRunning: isWorking,
        resident: true,
        managed: true,
        externalLocked: false,
        remoteScopeActive: false,
        archived: false,
        isSubagent: isSubagentWorktreePath(rec.cwd),
        updatedAt: activityTime(rec.updatedAt || rec.connectedAt || this.now()),
        agyProfile: "",
        rolloutPath: rec.path || "",
        lastAction: "",
      });
    }

    return [...byIdentity.values()].map((cand) => ({
      ...cand,
      peerId: makePeerId(cand),
    }));
  }

  /** Summary counts for the Settings page (ignoring caller-specific exclusion). */
  liveOverviewCounts() {
    const candidates = this.discoverAllCandidates().filter(
      (c) => !c.archived && !c.isSubagent,
    );
    const nowMs = this.now();
    const recentWindowMs = this.policy.sameCwd.recentActiveMinutes * 60_000;
    let runningTotal = 0;
    let residentTotal = 0;
    let recentIdleTotal = 0;
    const hosts = new Set();
    for (const c of candidates) {
      if (c.running) {
        runningTotal += 1;
        hosts.add(c.host);
      } else if (c.resident) {
        residentTotal += 1;
      } else if (c.updatedAt && nowMs - c.updatedAt <= recentWindowMs) {
        recentIdleTotal += 1;
      }
    }
    return {
      runningTotal,
      residentTotal,
      recentIdleTotal,
      activeHostCount: hosts.size,
      totalCandidates: candidates.length,
    };
  }

  #normalizeCaller(caller = {}) {
    return {
      host: String(caller.host || caller.parentHost || LOCAL_HOST).trim() || LOCAL_HOST,
      provider: String(caller.provider || caller.parentProvider || "").trim(),
      sessionId: String(caller.sessionId || caller.parentSessionId || "").trim(),
      key: String(caller.key || caller.parentKey || "").trim(),
      cwd: String(caller.cwd || caller.parentCwd || "").trim(),
      title: String(caller.title || "").trim(),
    };
  }

  #resolveCallerTitle(caller) {
    if (caller.title) return caller.title;
    const all = this.discoverAllCandidates();
    const self = all.find((c) => isSameSessionIdentity(caller, c));
    return self?.title || "";
  }

  /**
   * List peer sessions accessible to `caller` under the current tiered policy.
   */
  listPeers({
    caller = {},
    tier = "",
    host = "",
    provider = "",
    cwd = "",
    limit = 30,
  } = {}) {
    const normCaller = this.#normalizeCaller(caller);
    const policy = this.getPolicy();
    const nowMs = this.now();
    const counts = {
      same_cwd: 0,
      cross_cwd_running: 0,
      cross_host_running: 0,
      total: 0,
    };
    if (!policy.enabled) {
      return {
        enabled: false,
        policy,
        caller: normCaller,
        counts,
        peers: [],
      };
    }

    const candidates = this.discoverAllCandidates();
    const classified = [];
    for (const cand of candidates) {
      const access = classifyPeerTier(normCaller, cand, policy, nowMs);
      if (!access) continue;
      counts[access.tier] += 1;
      counts.total += 1;
      if (tier && access.tier !== tier) continue;
      if (host && cand.host !== host) continue;
      if (provider && cand.provider !== provider) continue;
      if (cwd && !normalizeCwdPath(cand.cwd).includes(normalizeCwdPath(cwd))) continue;
      classified.push({
        peerId: cand.peerId,
        key: cand.key,
        host: cand.host,
        provider: cand.provider,
        sessionId: cand.sessionId,
        cwd: cand.cwd,
        title: cand.title,
        model: cand.model,
        status: cand.status,
        tier: access.tier,
        liveness: access.liveness,
        canPeek: access.canPeek,
        canAsk: access.canAsk,
        canWake: access.canWake,
        ...(access.askBlockedReason ? { askBlockedReason: access.askBlockedReason } : {}),
        lastAction: cand.lastAction,
        updatedAt: cand.updatedAt,
        _cand: cand,
      });
    }

    const tierRank = { same_cwd: 0, cross_cwd_running: 1, cross_host_running: 2 };
    const liveRank = { running: 0, resident: 1, recent_idle: 2 };
    classified.sort((a, b) => {
      if (tierRank[a.tier] !== tierRank[b.tier]) return tierRank[a.tier] - tierRank[b.tier];
      if (liveRank[a.liveness] !== liveRank[b.liveness]) return liveRank[a.liveness] - liveRank[b.liveness];
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

    const maxItems = Math.max(1, Math.min(60, Number(limit) || 30));
    return {
      enabled: true,
      policy,
      caller: normCaller,
      counts,
      peers: classified.slice(0, maxItems).map((item) => {
        const rest = { ...item };
        delete rest._cand;
        return rest;
      }),
    };
  }

  #resolveEligibleTargets(caller, peerIds) {
    const normCaller = this.#normalizeCaller(caller);
    const policy = this.getPolicy();
    if (!policy.enabled) {
      throw Object.assign(new Error("活体 Agent 跨会话协调已在设置页关闭"), { statusCode: 403 });
    }
    const nowMs = this.now();
    const candidates = this.discoverAllCandidates();
    const byPeerId = new Map();
    const byKey = new Map();
    const bySid = new Map();
    for (const cand of candidates) {
      byPeerId.set(cand.peerId, cand);
      byKey.set(cand.key, cand);
      if (cand.sessionId) bySid.set(cand.sessionId, cand);
    }

    const results = [];
    for (const rawId of peerIds) {
      const id = String(rawId || "").trim();
      if (!id) continue;
      const cand = byPeerId.get(id) || byKey.get(id) || bySid.get(id) || null;
      if (!cand) {
        results.push({ requestedId: id, found: false, reason: "peer_not_found" });
        continue;
      }
      const access = classifyPeerTier(normCaller, cand, policy, nowMs);
      if (!access) {
        results.push({
          requestedId: id,
          found: true,
          candidate: cand,
          access: null,
          reason: "forbidden_by_tier_policy",
        });
        continue;
      }
      results.push({
        requestedId: id,
        found: true,
        candidate: cand,
        access,
      });
    }
    return { normCaller, policy, resolved: results };
  }

  async #readPeerSnapshot(cand) {
    let info = null;
    if (typeof this.readSession === "function") {
      try {
        info = await this.readSession({
          key: cand.key,
          host: cand.host,
          provider: cand.provider,
          sessionId: cand.sessionId,
        });
      } catch {
        info = null;
      }
    }
    if (
      cand.provider === "codex" &&
      cand.sessionId &&
      (!info?.lastAssistantText || !info?.summary) &&
      typeof this.loadCodexDialogue === "function"
    ) {
      try {
        const dlg = await this.loadCodexDialogue(cand.host, cand.sessionId);
        const events = Array.isArray(dlg?.events) ? dlg.events : [];
        const tail = events
          .filter((e) => e && ["user", "assistant", "error"].includes(e.kind) && String(e.text || "").trim())
          .slice(-6);
        const summary = tail
          .map((e) => `[${e.kind === "user" ? "User" : e.kind === "error" ? "Error" : "Assistant"}]\n${clip(e.text, 900)}`)
          .join("\n\n");
        const lastAsst = [...tail].reverse().find((e) => e.kind === "assistant")?.text || "";
        info = {
          ...(info || {}),
          summary: info?.summary || clip(summary, 3200),
          lastAssistantText: info?.lastAssistantText || clip(lastAsst, 2400),
        };
      } catch {
        /* ignore dialogue fallback */
      }
    }
    return {
      summary: clip(info?.summary || "", 3200),
      lastAssistantText: clip(info?.lastAssistantText || "", 2400),
    };
  }

  /**
   * Zero-disturbance read-only peek into one or more peers.
   * Never wakes an idle peer, never interrupts a running peer, consumes 0 tokens.
   */
  async peekPeers({ caller = {}, peerIds = [], query = "" } = {}) {
    if (!Array.isArray(peerIds) || peerIds.length === 0) {
      throw new Error("请提供至少一个目标 peerId");
    }
    const { normCaller, resolved } = this.#resolveEligibleTargets(
      caller,
      peerIds.slice(0, 10),
    );
    const results = await Promise.all(
      resolved.map(async (item) => {
        if (!item.found) {
          return {
            peerId: item.requestedId,
            ok: false,
            error: "未找到该会话（可能已关闭或离线）",
            reason: item.reason,
          };
        }
        if (!item.access?.canPeek) {
          return {
            peerId: item.candidate.peerId,
            ok: false,
            host: item.candidate.host,
            provider: item.candidate.provider,
            cwd: item.candidate.cwd,
            error: "当前跨会话协调权限策略不允许查看该层级的会话",
            reason: item.reason || "forbidden_by_tier_policy",
          };
        }
        const snap = await this.#readPeerSnapshot(item.candidate);
        return {
          peerId: item.candidate.peerId,
          ok: true,
          tier: item.access.tier,
          liveness: item.access.liveness,
          host: item.candidate.host,
          provider: item.candidate.provider,
          sessionId: item.candidate.sessionId,
          cwd: item.candidate.cwd,
          title: item.candidate.title,
          status: item.candidate.status,
          lastAction: item.candidate.lastAction,
          updatedAt: item.candidate.updatedAt,
          canAsk: item.access.canAsk,
          canWake: item.access.canWake,
          recentSummary: snap.summary,
          lastAssistantText: snap.lastAssistantText,
        };
      }),
    );

    return {
      caller: normCaller,
      query: clip(query, 200),
      results,
    };
  }

  #activeChainForCaller(caller) {
    const idTok = identityToken(caller);
    if (!idTok) return { hop: 1, chain: [] };
    const incoming = this.activeIncomingByTarget.get(idTok);
    if (!incoming || incoming.size === 0) {
      return { hop: 1, chain: [idTok] };
    }
    let deepest = null;
    for (const inq of incoming) {
      if (!deepest || inq.hop > deepest.hop) deepest = inq;
    }
    return {
      hop: (deepest?.hop || 0) + 1,
      chain: [...(deepest?.chain || []), idTok],
    };
  }

  async #deliverInquiryToPeer(cand, access, envelopePrompt, deliveryMode) {
    const woke = Boolean(!cand.running && access.canWake);
    if (cand.provider === "codex" && woke) {
      if (
        !this.appServerManager?.isConnected?.(cand.host, cand.sessionId) &&
        typeof this.wakeCodexSession === "function"
      ) {
        await this.wakeCodexSession({
          host: cand.host,
          sessionId: cand.sessionId,
          cwd: cand.cwd,
          path: cand.rolloutPath || "",
        });
      }
    }
    const res = await this.sendSession({
      key: cand.key,
      host: cand.host,
      provider: cand.provider,
      sessionId: cand.sessionId,
      cwd: cand.cwd,
      prompt: envelopePrompt,
      deliveryMode: cand.running ? deliveryMode : "auto",
      ...(cand.provider === "antigravity" && cand.agyProfile
        ? { agyProfile: cand.agyProfile }
        : {}),
    });
    return {
      deliveryMode: res?.deliveryMode || (cand.running ? deliveryMode : "turn"),
      woke,
    };
  }

  async #baselineForTarget(cand) {
    if (cand.provider === "claude" || cand.provider === "antigravity") {
      const cliSession =
        this.cliConversations?.sessions?.get?.(cand.key) ||
        [...(this.cliConversations?.sessions?.values?.() || [])].find(
          (s) =>
            s.sessionId &&
            s.sessionId === cand.sessionId &&
            s.host === cand.host &&
            s.provider === cand.provider,
        );
      const lastTurn = cliSession?.turns?.at?.(-1);
      const asstCount = (lastTurn?.events || []).filter(
        (e) => e?.kind === "assistant" && String(e.text || "").trim(),
      ).length;
      return {
        turnCount: cliSession?.turns?.length || 0,
        lastTurnId: lastTurn?.id || "",
        lastTurnText: String(lastTurn?.text || "").trim(),
        asstEventCount: asstCount,
      };
    }
    const snap = await this.#readPeerSnapshot(cand);
    return {
      lastAssistantText: snap.lastAssistantText,
    };
  }

  async #detectImplicitReply(cand, baseline, startedAtMs, inquiryId = "") {
    if (cand.provider === "claude" || cand.provider === "antigravity") {
      const cliSession =
        this.cliConversations?.sessions?.get?.(cand.key) ||
        [...(this.cliConversations?.sessions?.values?.() || [])].find(
          (s) =>
            s.sessionId &&
            s.sessionId === cand.sessionId &&
            s.host === cand.host &&
            s.provider === cand.provider,
        );
      if (!cliSession) return "";
      if (typeof this.cliConversations?.read === "function" && RUNNING_STATUSES.has(cliSession.status)) {
        try {
          await this.cliConversations.read(cliSession.key);
        } catch {
          /* ignore transient poll error */
        }
      }
      const turns = cliSession.turns || [];
      const lastTurn = turns.at(-1);
      if (!lastTurn) return "";
      // Case A: A woken idle session started a new turn and completed (or emitted assistant text)
      if (lastTurn.id !== baseline.lastTurnId && turns.length >= baseline.turnCount) {
        if (!RUNNING_STATUSES.has(lastTurn.status) && String(lastTurn.text || "").trim()) {
          return String(lastTurn.text).trim();
        }
        const postEv = [...(lastTurn.events || [])]
          .reverse()
          .find((e) => e?.kind === "assistant" && String(e.text || "").trim() && (Number(e.at) || 0) >= startedAtMs - 1_000);
        if (postEv && !RUNNING_STATUSES.has(cliSession.status)) {
          return String(postEv.text).trim();
        }
      }
      // Case B: Steered/queued follow-up inside an already running turn.
      // Only match assistant events appearing strictly AFTER the inquiry user event so a
      // pre-steer interrupted chunk is never misread as the answer.
      if (lastTurn.id === baseline.lastTurnId) {
        const events = lastTurn.events || [];
        let inquiryUserIdx = -1;
        for (let i = events.length - 1; i >= 0; i -= 1) {
          const ev = events[i];
          if (ev?.kind !== "user") continue;
          const evText = String(ev.text || "");
          if (
            (inquiryId && evText.includes(`inquiryId=${inquiryId}`)) ||
            (Number(ev.at) || 0) >= startedAtMs - 2_000
          ) {
            inquiryUserIdx = i;
            break;
          }
        }
        if (inquiryUserIdx >= 0) {
          const postAsst = events
            .slice(inquiryUserIdx + 1)
            .filter((e) => e?.kind === "assistant" && String(e.text || "").trim());
          if (postAsst.length > 0) {
            return String(postAsst.at(-1).text).trim();
          }
        }
        if (!RUNNING_STATUSES.has(cliSession.status) && String(lastTurn.text || "").trim() && String(lastTurn.text).trim() !== baseline.lastTurnText) {
          return String(lastTurn.text).trim();
        }
      }
      return "";
    }

    // Codex: check if a new assistant message appeared after startedAtMs
    if (cand.provider === "codex") {
      const snap = await this.#readPeerSnapshot(cand);
      const rec = this.appServerManager
        ?.sessionRecords?.()
        ?.find((r) => r.host === cand.host && r.sessionId === cand.sessionId);
      const settled = !rec || rec.status !== "working";
      if (
        settled &&
        snap.lastAssistantText &&
        snap.lastAssistantText !== baseline.lastAssistantText
      ) {
        return snap.lastAssistantText;
      }
    }
    return "";
  }

  /**
   * Ask one, several, or broadcast across eligible peer sessions.
   */
  async askPeers({
    caller = {},
    peerIds = [],
    broadcast = "",
    question = "",
    delivery = "",
    waitSec = 45,
    hop = undefined,
  } = {}) {
    const cleanQuestion = String(question || "").trim();
    if (!cleanQuestion || cleanQuestion.length > 8_000) {
      throw new Error("请提供清晰简短的协调问题（1–8000 字符）");
    }
    const policy = this.getPolicy();
    if (!policy.enabled) {
      throw Object.assign(new Error("活体 Agent 跨会话协调已在设置页关闭"), { statusCode: 403 });
    }
    const normCaller = this.#normalizeCaller(caller);
    normCaller.title = this.#resolveCallerTitle(normCaller);

    // Cycle & hop guard
    const inherited = this.#activeChainForCaller(normCaller);
    const effectiveHop = Math.max(
      inherited.hop,
      Number.isFinite(Number(hop)) && Number(hop) > 0 ? Math.floor(Number(hop)) : 1,
    );
    if (effectiveHop > policy.maxHops) {
      throw Object.assign(
        new Error(
          `跨会话协调已达到最大级联跳数上限（${policy.maxHops}），已阻止继续级联询问`,
        ),
        { statusCode: 409 },
      );
    }

    const effectiveDelivery =
      delivery && ["queue", "steer"].includes(delivery)
        ? delivery
        : policy.defaultDelivery;

    let targetEntries = [];
    if (broadcast) {
      const validBroadcast = ["same_cwd", "alive", "all_allowed"];
      if (!validBroadcast.includes(broadcast)) {
        throw new Error("broadcast 仅支持 same_cwd / alive / all_allowed");
      }
      const listed = this.listPeers({
        caller: normCaller,
        tier: broadcast === "same_cwd" ? "same_cwd" : "",
        limit: 40,
      });
      const eligible = listed.peers.filter((p) => {
        if (!p.canAsk) return false;
        if (broadcast === "alive") return p.liveness === "running" || p.liveness === "resident";
        return true;
      });
      const capped = eligible.slice(0, policy.maxBroadcastTargets);
      const { resolved } = this.#resolveEligibleTargets(
        normCaller,
        capped.map((p) => p.peerId),
      );
      targetEntries = resolved;
    } else {
      if (!Array.isArray(peerIds) || peerIds.length === 0) {
        throw new Error("请指定 peerIds，或使用 broadcast='same_cwd' | 'alive' | 'all_allowed'");
      }
      if (peerIds.length > policy.maxBroadcastTargets) {
        throw new Error(
          `单次最多同时询问 ${policy.maxBroadcastTargets} 个会话（可在设置页调整）`,
        );
      }
      const { resolved } = this.#resolveEligibleTargets(normCaller, peerIds);
      targetEntries = resolved;
    }

    const inquiryId = `inq-${randomUUID().slice(0, 12)}`;
    const createdAtMs = this.now();
    const inquiryRecord = {
      inquiryId,
      createdAt: new Date(createdAtMs).toISOString(),
      hop: effectiveHop,
      chain: inherited.chain,
      caller: normCaller,
      question: cleanQuestion,
      status: "running",
      targets: [],
    };
    this.#recordInquiry(inquiryRecord);

    if (targetEntries.length === 0) {
      inquiryRecord.status = "completed";
      return {
        inquiryId,
        hop: effectiveHop,
        maxHops: policy.maxHops,
        status: "no_eligible_peers",
        results: [],
      };
    }

    const envelopePrompt = formatPeerInquiryEnvelope({
      inquiryId,
      hop: effectiveHop,
      maxHops: policy.maxHops,
      callerProvider: normCaller.provider,
      callerHost: normCaller.host,
      callerCwd: normCaller.cwd,
      callerTitle: normCaller.title,
      question: cleanQuestion,
    });

    const pendingTargets = [];
    const targetRecordsByPeerId = new Map();
    const targetTrackTokens = [];

    for (const item of targetEntries) {
      if (!item.found) {
        inquiryRecord.targets.push({
          peerId: item.requestedId,
          status: "skipped",
          reason: "peer_not_found",
          answer: "",
        });
        continue;
      }
      const cand = item.candidate;
      const access = item.access;
      if (!access) {
        inquiryRecord.targets.push({
          peerId: cand.peerId,
          provider: cand.provider,
          host: cand.host,
          cwd: cand.cwd,
          title: cand.title,
          tier: "",
          status: "denied",
          reason: "forbidden_by_tier_policy",
          answer: "",
        });
        continue;
      }
      if (!access.canAsk) {
        inquiryRecord.targets.push({
          peerId: cand.peerId,
          provider: cand.provider,
          host: cand.host,
          cwd: cand.cwd,
          title: cand.title,
          tier: access.tier,
          status: "denied",
          reason: access.askBlockedReason || "not_askable",
          answer: "",
        });
        continue;
      }
      const targetTok = identityToken(cand);
      if (targetTok && inherited.chain.includes(targetTok)) {
        inquiryRecord.targets.push({
          peerId: cand.peerId,
          provider: cand.provider,
          host: cand.host,
          cwd: cand.cwd,
          title: cand.title,
          tier: access.tier,
          status: "denied",
          reason: "cycle_detected",
          answer: "",
        });
        continue;
      }

      const tRec = {
        peerId: cand.peerId,
        key: cand.key,
        sessionId: cand.sessionId,
        provider: cand.provider,
        host: cand.host,
        cwd: cand.cwd,
        title: cand.title,
        tier: access.tier,
        liveness: access.liveness,
        status: "dispatching",
        deliveryMode: "",
        woke: false,
        answer: "",
        repliedVia: "",
        reason: "",
      };
      inquiryRecord.targets.push(tRec);
      targetRecordsByPeerId.set(cand.peerId, { cand, access, tRec, targetTok });
      pendingTargets.push({ cand, access, tRec, targetTok });
    }

    // Track active incoming inquiry per target for automatic cycle/hop detection
    for (const { targetTok } of pendingTargets) {
      if (!targetTok) continue;
      let set = this.activeIncomingByTarget.get(targetTok);
      if (!set) {
        set = new Set();
        this.activeIncomingByTarget.set(targetTok, set);
      }
      set.add(inquiryRecord);
      targetTrackTokens.push(targetTok);
    }

    let notifyWaiter = null;
    const waiterObj = {
      inquiry: inquiryRecord,
      resolveExplicitReply: (callerInfo, answer) => {
        const cleanAnswer = clip(answer, 6_000);
        let matched = null;
        for (const entry of pendingTargets) {
          if (isSameSessionIdentity(callerInfo, entry.cand)) {
            matched = entry;
            break;
          }
        }
        if (!matched && pendingTargets.length === 1) {
          matched = pendingTargets[0];
        }
        if (!matched) {
          matched = pendingTargets.find((e) => e.tRec.status === "waiting") || pendingTargets[0];
        }
        if (!matched) return null;
        matched.tRec.status = "answered";
        matched.tRec.answer = cleanAnswer;
        matched.tRec.repliedVia = "peer_reply";
        matched.tRec.answeredAt = new Date(this.now()).toISOString();
        notifyWaiter?.();
        return matched.tRec;
      },
    };
    this.activeWaiters.set(inquiryId, waiterObj);

    // Dispatch all eligible targets in parallel
    const baselines = new Map();
    await Promise.all(
      pendingTargets.map(async ({ cand, access, tRec }) => {
        try {
          const baseline = await this.#baselineForTarget(cand);
          baselines.set(cand.peerId, baseline);
          const delivered = await this.#deliverInquiryToPeer(
            cand,
            access,
            envelopePrompt,
            effectiveDelivery,
          );
          tRec.deliveryMode = delivered.deliveryMode;
          tRec.woke = delivered.woke;
          if (tRec.status === "dispatching") {
            tRec.status = "waiting";
          }
        } catch (error) {
          tRec.status = "error";
          tRec.reason = error instanceof Error ? error.message : String(error);
        }
      }),
    );

    const safeWaitSec = Math.max(0, Math.min(110, Math.round(Number(waitSec ?? 45) || 0)));
    const deadline = this.now() + safeWaitSec * 1_000;

    try {
      while (safeWaitSec > 0 && this.now() < deadline) {
        const stillWaiting = pendingTargets.filter((p) => p.tRec.status === "waiting");
        if (stillWaiting.length === 0) break;

        for (const { cand, tRec } of stillWaiting) {
          const baseline = baselines.get(cand.peerId);
          if (!baseline) continue;
          const implicit = await this.#detectImplicitReply(
            cand,
            baseline,
            createdAtMs,
            inquiryId,
          );
          if (implicit) {
            tRec.status = "answered";
            tRec.answer = clip(implicit, 6_000);
            tRec.repliedVia = "turn_output";
            tRec.answeredAt = new Date(this.now()).toISOString();
          }
        }

        if (pendingTargets.every((p) => p.tRec.status !== "waiting")) break;
        const remainingMs = Math.max(50, Math.min(WAIT_POLL_MS, deadline - this.now()));
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            notifyWaiter = null;
            resolve();
          }, remainingMs);
          notifyWaiter = () => {
            clearTimeout(timer);
            notifyWaiter = null;
            resolve();
          };
        });
      }
    } finally {
      for (const { tRec } of pendingTargets) {
        if (tRec.status === "waiting") {
          tRec.status = "pending";
          tRec.reason =
            tRec.deliveryMode === "queue"
              ? "已投递到目标队列，对方仍在处理当前任务（可在目标会话或稍后 peer_peek 查看回复）"
              : "等待超时，目标尚未完成回复（可稍后 peer_peek 查看）";
        }
      }
      inquiryRecord.status = inquiryRecord.targets.every(
        (t) => t.status === "answered" || t.status === "denied" || t.status === "skipped",
      )
        ? "completed"
        : "partial";
      // Keep activeWaiters briefly (5 min) for late explicit peer_reply calls,
      // but clear activeIncomingByTarget immediately so the target is no longer cycle-locked.
      for (const tok of targetTrackTokens) {
        const set = this.activeIncomingByTarget.get(tok);
        if (set) {
          set.delete(inquiryRecord);
          if (set.size === 0) this.activeIncomingByTarget.delete(tok);
        }
      }
      const cleanupTimer = setTimeout(() => {
        this.activeWaiters.delete(inquiryId);
      }, 5 * 60_000);
      cleanupTimer.unref?.();
      this.notifyClients?.();
    }

    return {
      inquiryId,
      hop: effectiveHop,
      maxHops: policy.maxHops,
      status: inquiryRecord.status,
      results: inquiryRecord.targets.map((t) => ({
        peerId: t.peerId,
        provider: t.provider || "",
        host: t.host || "",
        cwd: t.cwd || "",
        title: t.title || "",
        tier: t.tier || "",
        status: t.status,
        deliveryMode: t.deliveryMode || "",
        woke: Boolean(t.woke),
        ...(t.answer ? { answer: t.answer, repliedVia: t.repliedVia } : {}),
        ...(t.reason ? { reason: t.reason } : {}),
      })),
    };
  }

  /**
   * Explicit fast-path reply called by a target peer via `peer_reply`.
   */
  replyInquiry({ caller = {}, inquiryId = "", answer = "" } = {}) {
    const cleanId = String(inquiryId || "").trim();
    const cleanAnswer = String(answer || "").trim();
    if (!cleanId) throw new Error("inquiryId is required");
    if (!cleanAnswer || cleanAnswer.length > 8_000) {
      throw new Error("请提供有效的答复内容（1–8000 字符）");
    }
    const waiter = this.activeWaiters.get(cleanId);
    if (!waiter) {
      const archived = this.inquiries.find((i) => i.inquiryId === cleanId);
      if (archived) {
        return {
          ok: true,
          inquiryId: cleanId,
          late: true,
          note: "该询问已结束等待窗口，但答复已记录在协调日志中",
        };
      }
      throw Object.assign(new Error(`未找到对应的协调询问：${cleanId}`), {
        statusCode: 404,
      });
    }
    const normCaller = this.#normalizeCaller(caller);
    const updated = waiter.resolveExplicitReply(normCaller, cleanAnswer);
    this.notifyClients?.();
    return {
      ok: true,
      inquiryId: cleanId,
      deliveredTo: waiter.inquiry.caller?.title || waiter.inquiry.caller?.provider || "caller",
      peerId: updated?.peerId || "",
      status: "answered",
    };
  }
}
