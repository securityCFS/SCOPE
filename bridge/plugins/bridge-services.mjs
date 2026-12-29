import { LOCAL_HOST } from "../../lib/execution-host.js";
import { activityTime } from "../../lib/session-activity.js";
import { catalogKey } from "../session-catalog/catalog.mjs";
import { resolveCodexLaunchProfile } from "../session-profiles.mjs";
import { createGitRunner } from "./git-runner.mjs";

function formatMessagesSummary(messages, maxChars = 4000) {
  if (!Array.isArray(messages) || !messages.length) return "";
  const relevant = messages.filter(
    (m) => m && ["user", "assistant", "error"].includes(m.role) && String(m.text || "").trim(),
  );
  const tail = relevant.slice(-8);
  const parts = tail.map((m) => {
    const label = m.role === "user" ? "User" : m.role === "error" ? "Error" : "Assistant";
    return `[${label}]\n${String(m.text).trim().slice(0, 1200)}`;
  });
  const joined = parts.join("\n\n");
  return joined.length > maxChars ? joined.slice(-maxChars) : joined;
}

function extractLastAssistantText(messages, maxChars = 4000) {
  if (!Array.isArray(messages) || !messages.length) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === "assistant" && String(m.text || "").trim()) {
      const text = String(m.text).trim();
      return text.length > maxChars ? text.slice(-maxChars) : text;
    }
  }
  return "";
}

function parseCatalogKey(raw) {
  if (typeof raw !== "string" || !raw.startsWith("[")) return null;
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr) && arr.length === 3 && arr.every((x) => typeof x === "string")) {
      return { host: arr[0], provider: arr[1], sessionId: arr[2] };
    }
  } catch {
    /* ignore malformed key */
  }
  return null;
}

/**
 * Connects SCOPE Bridge runtime services into the capability-gated Plugin Protocol v2 / v3 host context.
 */
export function createBridgePluginServices({
  registry,
  getSnapshot,
  getWorkbenchState,
  runHostCommand,
  runSshCommand,
  cliConversations,
  sessionCatalog,
  appServerManager,
  bindLaunchedSessionProfile,
  checkedProfileSlug,
  ensureAppServerConnected,
  listAuthProfiles,
  localNativeCliSupported = false,
  recoverHostAppServerSessions,
  hostCodexExecutable,
  hostRuntimeConfig,
  newSessionConnectionKey,
  localDirectory,
  persistAppServerSessions,
  notifyClients,
}) {
  const runGit = createGitRunner({ runSshCommand });

  return {
    registry,
    listHosts() {
      const hosts = getSnapshot?.()?.hosts || [];
      return hosts.map((h) => ({
        alias: h.alias,
        reachable: Boolean(h.reachable),
        defaultCwd: h.defaultCwd || "",
        nativeCliSupported: Boolean(h.nativeCliSupported),
        localProviders: h.localProviders || null,
      }));
    },
    runCommand(host, command, options = {}) {
      return runHostCommand(
        host,
        command,
        options.input || "",
        options.timeoutMs || 20_000,
        options.maxStdout || 1_000_000,
      );
    },
    runGit,
    async listSessions({ host = "", provider = "", limit = 30 } = {}) {
      const byKey = new Map();
      for (const entry of cliConversations?.entries?.() || []) {
        if (host && entry.host !== host) continue;
        if (provider && entry.provider !== provider) continue;
        byKey.set(entry.key, {
          key: entry.key,
          host: entry.host,
          provider: entry.provider,
          sessionId: entry.sessionId || "",
          cwd: entry.cwd || "",
          title: entry.title || "",
          status: entry.status || "idle",
          updatedAt: activityTime(entry.updatedAt),
        });
      }
      for (const entry of sessionCatalog?.state?.()?.state?.entries || []) {
        if (host && entry.host !== host) continue;
        if (provider && entry.provider !== provider) continue;
        if (entry.phase === "archived" || entry.phase === "deleted") continue;
        if (!byKey.has(entry.key)) {
          byKey.set(entry.key, {
            key: entry.key,
            host: entry.host,
            provider: entry.provider,
            sessionId: entry.sessionId || "",
            cwd: entry.cwd || "",
            title: entry.title || "",
            status: "idle",
            updatedAt: activityTime(entry.updatedAt),
          });
        }
      }
      for (const hostObj of getSnapshot?.()?.hosts || []) {
        if (host && hostObj.alias !== host) continue;
        if (provider && provider !== "codex") continue;
        for (const agent of hostObj.agents || []) {
          const sid = agent.rollout?.id;
          if (!sid || agent.rollout?.isSubagent) continue;
          const key = catalogKey(hostObj.alias, "codex", sid);
          byKey.set(key, {
            key,
            host: hostObj.alias,
            provider: "codex",
            sessionId: sid,
            cwd: agent.cwd || agent.rollout?.cwd || "",
            title: agent.rollout?.firstUser || agent.title || sid,
            status: agent.status || "running",
            updatedAt: activityTime(agent.rollout?.mtimeMs || Date.now()),
          });
        }
      }
      return [...byKey.values()]
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .slice(0, Math.max(1, Math.min(100, Number(limit) || 30)));
    },
    async readSession({ key = "", host = "", provider = "", sessionId = "" } = {}) {
      // 1. Check active/managed CLI conversation first
      let cliSession = key ? cliConversations?.sessions?.get(key) : null;
      if (!cliSession && sessionId) {
        for (const candidate of cliConversations?.sessions?.values?.() || []) {
          if (
            candidate.sessionId === sessionId &&
            (!host || candidate.host === host) &&
            (!provider || candidate.provider === provider)
          ) {
            cliSession = candidate;
            break;
          }
        }
      }
      if (cliSession) {
        const turns = cliSession.turns || [];
        const tailMsgs = [];
        for (const t of turns.slice(-4)) {
          if (t.prompt) tailMsgs.push({ role: "user", text: t.prompt });
          if (t.text) tailMsgs.push({ role: "assistant", text: t.text });
          else if (t.partial) tailMsgs.push({ role: "assistant", text: t.partial });
          if (t.error) tailMsgs.push({ role: "error", text: t.error });
        }
        let summary = formatMessagesSummary(tailMsgs);
        let lastAssistantText = extractLastAssistantText(tailMsgs);
        if ((!summary || !lastAssistantText) && cliSession.sessionId) {
          const catKey = catalogKey(cliSession.host, cliSession.provider, cliSession.sessionId);
          try {
            const dlg = await sessionCatalog.dialogue(catKey);
            if (!summary) summary = formatMessagesSummary(dlg?.messages) || dlg?.summary || "";
            if (!lastAssistantText) lastAssistantText = extractLastAssistantText(dlg?.messages);
          } catch {
            /* ignore fallback miss */
          }
        }
        return {
          key: cliSession.key,
          host: cliSession.host,
          provider: cliSession.provider,
          sessionId: cliSession.sessionId || "",
          cwd: cliSession.cwd || "",
          title: cliSession.title || "",
          status: cliSession.status || "idle",
          summary,
          lastAssistantText,
        };
      }

      // 2. Check live Codex snapshot agent
      const resolvedKey =
        key && key.startsWith("[")
          ? key
          : host && provider && sessionId
            ? catalogKey(host, provider, sessionId)
            : key;

      if (provider === "codex" || (resolvedKey && resolvedKey.includes('"codex"'))) {
        const snapshotHosts = getSnapshot?.()?.hosts || [];
        for (const h of snapshotHosts) {
          if (host && h.alias !== host) continue;
          const matched = (h.agents || []).find(
            (a) =>
              (sessionId && a.rollout?.id === sessionId) ||
              (resolvedKey && a.rollout?.id && catalogKey(h.alias, "codex", a.rollout.id) === resolvedKey),
          );
          if (matched) {
            const lines = [];
            if (matched.rollout?.firstUser) lines.push(`[User]\n${matched.rollout.firstUser}`);
            if (matched.rollout?.lastUser && matched.rollout.lastUser !== matched.rollout.firstUser) {
              lines.push(`[Latest User]\n${matched.rollout.lastUser}`);
            }
            if (matched.rollout?.lastAssistant) {
              lines.push(`[Latest Assistant]\n${matched.rollout.lastAssistant}`);
            }
            return {
              key: catalogKey(h.alias, "codex", matched.rollout.id),
              host: h.alias,
              provider: "codex",
              sessionId: matched.rollout.id,
              cwd: matched.cwd || matched.rollout?.cwd || "",
              title: matched.rollout?.firstUser || matched.rollout.id,
              status: matched.status || "running",
              summary: lines.join("\n\n").slice(0, 4000),
              lastAssistantText: String(matched.rollout?.lastAssistant || "").trim().slice(0, 4000),
            };
          }
        }
      }

      // 3. Fallback to SessionCatalog native dialogue reader
      if (resolvedKey && sessionCatalog) {
        const entry = sessionCatalog.get(resolvedKey);
        try {
          const dlg = await sessionCatalog.dialogue(resolvedKey);
          return {
            key: resolvedKey,
            host: entry?.host || host,
            provider: entry?.provider || provider,
            sessionId: entry?.sessionId || sessionId,
            cwd: entry?.cwd || "",
            title: entry?.title || sessionId || resolvedKey,
            status: "idle",
            summary: formatMessagesSummary(dlg?.messages) || dlg?.summary || entry?.preview || "",
            lastAssistantText: extractLastAssistantText(dlg?.messages),
          };
        } catch {
          if (entry) {
            return {
              key: resolvedKey,
              host: entry.host,
              provider: entry.provider,
              sessionId: entry.sessionId,
              cwd: entry.cwd || "",
              title: entry.title || entry.sessionId,
              status: "idle",
              summary: entry.preview || "",
              lastAssistantText: "",
            };
          }
        }
      }
      return null;
    },
    async sendSession({
      key = "",
      host = "",
      provider = "",
      sessionId = "",
      cwd = "",
      prompt = "",
      deliveryMode = "auto",
      model = "",
      effort = "",
      permissionMode = "",
      agyProfile = "",
    } = {}) {
      const text = String(prompt || "").trim();
      if (!text || text.length > 60_000) {
        throw new Error("请输入有效的会话消息（1–60000 字符）");
      }
      if (!["auto", "queue", "steer"].includes(deliveryMode)) {
        throw new Error("无效的投递模式（仅支持 auto / queue / steer）");
      }

      const parsedKey = parseCatalogKey(key);
      let cliSession = key ? cliConversations?.sessions?.get(key) : null;
      const catalogEntry =
        !cliSession && key && sessionCatalog ? sessionCatalog.get(key) : null;

      const resolvedHost = String(
        host || cliSession?.host || catalogEntry?.host || parsedKey?.host || "",
      ).trim();
      const resolvedProvider = String(
        provider || cliSession?.provider || catalogEntry?.provider || parsedKey?.provider || "",
      ).trim();
      const resolvedSessionId = String(
        sessionId || cliSession?.sessionId || catalogEntry?.sessionId || parsedKey?.sessionId || "",
      ).trim();

      if (!cliSession && resolvedSessionId && ["claude", "antigravity"].includes(resolvedProvider)) {
        for (const candidate of cliConversations?.sessions?.values?.() || []) {
          if (
            candidate.sessionId === resolvedSessionId &&
            (!resolvedHost || candidate.host === resolvedHost) &&
            candidate.provider === resolvedProvider
          ) {
            cliSession = candidate;
            break;
          }
        }
      }

      if (resolvedProvider === "claude" || resolvedProvider === "antigravity") {
        const targetKey =
          cliSession?.key ||
          key ||
          (resolvedHost && resolvedSessionId
            ? catalogKey(resolvedHost, resolvedProvider, resolvedSessionId)
            : "");
        if (!targetKey) {
          throw new Error("请提供目标会话的 key 或 sessionId");
        }
        if (
          cliSession &&
          ["running", "waiting_permission"].includes(cliSession.status) &&
          cliSession.job?.interactive &&
          cliSession.job?.supportsControl !== false &&
          typeof cliConversations?.control === "function"
        ) {
          const mode = deliveryMode === "queue" ? "queue" : "steer";
          await cliConversations.control({
            key: cliSession.key,
            action: "message",
            mode,
            prompt: text,
          });
          notifyClients?.();
          return {
            ok: true,
            key: cliSession.key,
            sessionId: cliSession.sessionId || resolvedSessionId,
            host: cliSession.host,
            provider: cliSession.provider,
            deliveryMode: mode,
            status: cliSession.status,
          };
        }
        const sent = await cliConversations.send({
          key: targetKey,
          host: resolvedHost || undefined,
          provider: resolvedProvider,
          cwd: cwd || cliSession?.cwd || catalogEntry?.cwd || undefined,
          prompt: text,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...(resolvedProvider === "antigravity" && agyProfile ? { agyProfile } : {}),
        });
        notifyClients?.();
        return {
          ok: true,
          key: sent.key,
          sessionId: sent.sessionId || resolvedSessionId,
          host: sent.host,
          provider: sent.provider,
          deliveryMode: "turn",
          status: sent.status,
        };
      }

      if (resolvedProvider === "codex") {
        if (!resolvedHost || !resolvedSessionId) {
          throw new Error("向 Codex 会话发送消息需要有效的 host 与 sessionId");
        }
        if (!appServerManager?.isConnected?.(resolvedHost, resolvedSessionId)) {
          if (typeof recoverHostAppServerSessions === "function") {
            await recoverHostAppServerSessions(resolvedHost);
          }
        }
        if (
          !appServerManager?.isConnected?.(resolvedHost, resolvedSessionId) &&
          typeof ensureAppServerConnected === "function"
        ) {
          await ensureAppServerConnected({
            host: resolvedHost,
            sessionId: resolvedSessionId,
            cwd: cwd || catalogEntry?.cwd || undefined,
            model: model || undefined,
            effort: effort || undefined,
            ...(permissionMode
              ? {
                  yolo:
                    permissionMode === "bypassPermissions" ||
                    permissionMode === "yolo",
                }
              : {}),
          });
        }
        if (!appServerManager?.isConnected?.(resolvedHost, resolvedSessionId)) {
          throw new Error("目标 Codex 会话尚未连接 app-server");
        }
        const managedSession = appServerManager
          .sessionRecords?.()
          ?.find(
            (s) => s.host === resolvedHost && s.sessionId === resolvedSessionId,
          );
        const effectiveMode =
          managedSession?.status === "working"
            ? deliveryMode === "queue"
              ? "queue"
              : "steer"
            : "turn";
        if (effectiveMode === "queue") {
          appServerManager.enqueueTurn(resolvedHost, resolvedSessionId, text, { attachments: [] });
        } else if (effectiveMode === "steer") {
          await appServerManager.steerTurn(resolvedHost, resolvedSessionId, text, { attachments: [] });
        } else {
          await appServerManager.startTurn(resolvedHost, resolvedSessionId, text, { attachments: [] });
        }
        notifyClients?.();
        return {
          ok: true,
          key: catalogKey(resolvedHost, "codex", resolvedSessionId),
          sessionId: resolvedSessionId,
          host: resolvedHost,
          provider: "codex",
          deliveryMode: effectiveMode,
          status: "running",
        };
      }

      throw new Error(`不支持的目标 Agent：${resolvedProvider || "unknown"}`);
    },
    readCoordinatorSnapshot() {
      const snap = getSnapshot?.() || {};
      const wb = getWorkbenchState?.() || null;
      const projects = (snap.management?.projects || []).slice(0, 40).map((p) => ({
        host: p.host,
        cwd: p.cwd,
        name: p.name || "",
      }));
      const hosts = (snap.hosts || []).slice(0, 30).map((h) => ({
        alias: h.alias,
        reachable: Boolean(h.reachable),
        stale: Boolean(h.stale || h.inventoryError),
        ...(h.cpu ? { cpu: h.cpu } : {}),
        gpus: Array.isArray(h.gpus)
          ? h.gpus.slice(0, 16).map((g) => ({
              index: g.index,
              name: g.name,
              utilizationGpu: g.utilizationGpu ?? g.utilization,
              ...(g.memoryUtilization !== undefined ? { utilizationMemory: g.memoryUtilization } : {}),
              memoryUsedMiB: g.memoryUsedMiB ?? g.memoryUsed,
              memoryTotalMiB: g.memoryTotalMiB ?? g.memoryTotal,
            }))
          : [],
        activeSessions: (h.agents || [])
          .filter((a) => a.rollout?.id && !a.rollout?.isSubagent)
          .slice(0, 15)
          .map((a) => ({
            id: a.rollout.id,
            cwd: a.cwd || a.rollout?.cwd || "",
            status: a.status || "running",
            title: String(a.title || a.rollout?.firstUser || "").slice(0, 160),
            progress: String(a.suggestedSummary?.progress || "").slice(0, 240),
          })),
      }));
      const recentTasks = Array.isArray(wb?.tasks)
        ? wb.tasks.slice(-15).map((t) => ({
            id: t.id,
            host: t.host,
            cwd: t.cwd,
            provider: t.provider,
            status: t.status,
            prompt: String(t.prompt || "").slice(0, 240),
          }))
        : [];
      return {
        generatedAt: snap.generatedAt || new Date().toISOString(),
        projects,
        hosts,
        recentTasks,
      };
    },
    async spawnSession({
      host,
      provider,
      cwd,
      prompt,
      model = "",
      effort = "",
      permissionMode = "",
      agyProfile = undefined,
      codexProfile = "",
      profile = "",
      subagentDepth = 0,
      subagentOf = null,
    }) {
      if (provider === "claude" || provider === "antigravity") {
        const created = await cliConversations.send({
          host,
          provider,
          cwd,
          prompt,
          model,
          effort,
          permissionMode: permissionMode || (provider === "claude" ? "auto" : "default"),
          ...(provider === "antigravity" && agyProfile !== undefined ? { agyProfile } : {}),
          ...(subagentDepth > 0 ? { subagentDepth } : {}),
          ...(subagentOf ? { subagentOf } : {}),
        });
        notifyClients?.();
        return {
          key: created.key,
          sessionId: created.sessionId || "",
          host: created.host,
          provider: created.provider,
          cwd: created.cwd,
          status: created.status,
        };
      }
      if (provider === "codex") {
        const hostEntry = (getSnapshot?.()?.hosts || []).find((h) => h.alias === host);
        if (!hostEntry?.reachable) {
          throw new Error(`主机 ${host || "（未选择）"} 当前不可连接`);
        }
        const resolvedCwd =
          host === LOCAL_HOST && typeof localDirectory === "function"
            ? await localDirectory(cwd)
            : cwd;
        const runtime = hostRuntimeConfig?.(host) || { yolo: true };
        const executable = hostCodexExecutable?.(hostEntry) || "codex";
        const requestedCodexProfile = String(codexProfile || profile || "").trim();
        const launchProfile = await resolveCodexLaunchProfile(
          host,
          requestedCodexProfile,
          {
            transport: "app-server",
            localNativeCliSupported,
            listAuthProfiles,
            checkedProfileSlug,
            newSessionConnectionKey,
          },
        );
        const yoloValue =
          permissionMode === "default" || permissionMode === "workspace"
            ? false
            : permissionMode === "bypassPermissions" || permissionMode === "yolo"
              ? true
              : runtime.yolo !== false;
        const session = await appServerManager.createSession({
          host,
          cwd: resolvedCwd,
          model: model || null,
          effort: effort || null,
          yolo: yoloValue,
          executable,
          connectionKey: launchProfile.connectionKey,
          prompt,
        });
        if (
          launchProfile.boundProfile &&
          typeof bindLaunchedSessionProfile === "function"
        ) {
          await bindLaunchedSessionProfile(
            host,
            session.sessionId,
            launchProfile.boundProfile,
          );
        }
        await persistAppServerSessions?.();
        notifyClients?.();
        return {
          key: catalogKey(host, "codex", session.sessionId),
          sessionId: session.sessionId,
          host,
          provider: "codex",
          cwd: session.cwd || resolvedCwd,
          status: "running",
        };
      }
      throw new Error(`不支持的目标 Agent：${provider}`);
    },
  };
}
