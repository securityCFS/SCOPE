import { LOCAL_HOST } from "../../lib/execution-host.js";
import { activityTime } from "../../lib/session-activity.js";
import { catalogKey } from "../session-catalog/catalog.mjs";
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

/**
 * Connects SCOPE Bridge runtime services into the capability-gated Plugin Protocol v2 host context.
 */
export function createBridgePluginServices({
  registry,
  getSnapshot,
  runHostCommand,
  runSshCommand,
  cliConversations,
  sessionCatalog,
  appServerManager,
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
        if (!summary && cliSession.sessionId) {
          const catKey = catalogKey(cliSession.host, cliSession.provider, cliSession.sessionId);
          try {
            const dlg = await sessionCatalog.dialogue(catKey);
            summary = formatMessagesSummary(dlg?.messages) || dlg?.summary || "";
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
            };
          }
        }
      }
      return null;
    },
    async spawnSession({
      host,
      provider,
      cwd,
      prompt,
      model = "",
      effort = "",
      permissionMode = "",
      agyProfile = "",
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
          ...(provider === "antigravity" && agyProfile ? { agyProfile } : {}),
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
        const connectionKey = await newSessionConnectionKey(host);
        const session = await appServerManager.createSession({
          host,
          cwd: resolvedCwd,
          model: model || null,
          effort: effort || null,
          yolo: runtime.yolo !== false,
          executable,
          connectionKey,
          prompt,
        });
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
