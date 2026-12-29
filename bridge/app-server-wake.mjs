import { LOCAL_HOST } from "../lib/execution-host.js";
import { APP_SERVER_HANDOFF_PROBE } from "./probes/app-server-handoff-probe.mjs";
import { boundConnectionKey } from "./session-profiles.mjs";

function isTemporaryRemoteCwd(value) {
  return /^\/(?:tmp|var\/tmp)(?:\/|$)/.test(String(value || ""));
}

function wakeHttpError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

/**
 * Shared wake/connect controller for Codex app-server sessions.
 * Coalesces concurrent wake requests per (host, sessionId) and enforces
 * read-only protection for external CLI/VS Code sessions and remote SCOPE owners.
 */
export function createAppServerWakeController(context) {
  const inFlightWakes = new Map();

  function resolveWakeTarget(host, sessionId) {
    const {
      findLiveAgent,
      getManagementState,
      historicalSessions,
      resolveCatalogCodex,
      sessionKey,
    } = context();
    const key = sessionKey(host, sessionId);
    const activeAgent = findLiveAgent?.(host, sessionId) || null;
    const historicalAgentRecord =
      historicalSessions?.get?.(key) ||
      resolveCatalogCodex?.(host, sessionId) ||
      null;
    const managementState = getManagementState?.() || { sessions: {} };
    const closedRecord = managementState.sessions?.[key]?.closedSession || null;
    const agent =
      activeAgent ||
      historicalAgentRecord ||
      (closedRecord && {
        host: closedRecord.host,
        cwd: closedRecord.cwd,
        executable: closedRecord.executable,
        appServerManaged: true,
        rollout: {
          id: closedRecord.sessionId,
          path: closedRecord.path,
          model: closedRecord.model,
          reasoningEffort: closedRecord.effort,
        },
      }) ||
      null;
    return {
      key,
      activeAgent,
      historicalAgentRecord,
      closedRecord,
      agent,
    };
  }

  async function ensureConnected({
    host,
    sessionId,
    cwd,
    model,
    effort,
    yolo,
  } = {}) {
    const {
      TAKEOVER_TIMEOUT_MS = 25_000,
      appServerManager,
      appServerRestoreFailures,
      cleanSshError,
      codexExecutable,
      detectRemoteSessionWriter,
      hostRuntimeConfig,
      localCodex,
      localNativeCliSupported,
      newSessionConnectionKey,
      notifyClients,
      recoveryAgent,
      resumeManagedAppServerSession,
      runHostCommand,
      runSshCommand,
      scanAll,
      sessionYolo,
      shellQuote,
    } = context();

    const normalizedHost = typeof host === "string" ? host.trim() : "";
    const normalizedSessionId =
      typeof sessionId === "string" ? sessionId.trim() : "";
    if (!normalizedHost || !normalizedSessionId) {
      throw wakeHttpError("缺少有效的 host 或 sessionId", 400);
    }

    const { key, activeAgent, closedRecord, agent } = resolveWakeTarget(
      normalizedHost,
      normalizedSessionId,
    );
    if (!agent?.rollout?.id || !agent.rollout.path) {
      throw wakeHttpError("未找到可接入 app-server 的活动或历史 Session", 404);
    }
    if (activeAgent && !activeAgent.appServerManaged) {
      if (activeAgent.remoteAppServer) {
        throw wakeHttpError(
          "该 Codex 会话正由另一台 SCOPE 实例运行中；请等待本轮结束后再发送消息",
          409,
        );
      }
      throw wakeHttpError(
        "安全策略禁止终止或接管活动 CLI/VS Code Session；请先让原 Session 正常退出，再从 Inactive 恢复",
        409,
      );
    }
    if (appServerManager.isConnected(agent.host, agent.rollout.id)) {
      return {
        ok: true,
        alreadyConnected: true,
        woken: false,
        host: agent.host,
        sessionId: agent.rollout.id,
      };
    }

    const existingPromise = inFlightWakes.get(key);
    if (existingPromise) {
      return await existingPromise;
    }

    const wakePromise = (async () => {
      if (appServerManager.isConnected(agent.host, agent.rollout.id)) {
        return {
          ok: true,
          alreadyConnected: true,
          woken: false,
          host: agent.host,
          sessionId: agent.rollout.id,
        };
      }
      const fallbackPersistentCwd =
        !activeAgent &&
        !isTemporaryRemoteCwd(closedRecord?.cwd || agent.cwd || agent.rollout?.cwd)
          ? closedRecord?.cwd || agent.cwd || agent.rollout?.cwd || ""
          : "";
      const effectiveCwd =
        typeof cwd === "string" && cwd.trim()
          ? cwd.trim()
          : fallbackPersistentCwd;
      const resumedAgent = await recoveryAgent(
        agent,
        activeAgent,
        effectiveCwd,
      );
      const requestedYolo =
        typeof yolo === "boolean"
          ? yolo
          : typeof closedRecord?.yolo === "boolean"
            ? closedRecord.yolo
            : sessionYolo(
                agent.rollout,
                hostRuntimeConfig(agent.host).yolo,
              );
      const requestedModel =
        (typeof model === "string" && model.trim().slice(0, 200)) ||
        closedRecord?.model ||
        resumedAgent.rollout.model ||
        null;
      const requestedEffort =
        (typeof effort === "string" && effort.trim().slice(0, 40)) ||
        closedRecord?.effort ||
        resumedAgent.rollout.reasoningEffort ||
        null;

      const managementState = context().getManagementState?.() || { sessions: {} };
      const profileAssignment =
        context().sessionProfileAssignment?.(agent.host, agent.rollout.id) ||
        managementState.sessions?.[key]?.profileAssignment ||
        null;
      const boundKey = boundConnectionKey(profileAssignment, "");
      const originalWriter = boundKey
        ? { connectionKey: boundKey }
        : closedRecord?.connectionKey
          ? { connectionKey: closedRecord.connectionKey }
          : await detectRemoteSessionWriter(agent.host, agent.rollout.id);
      const recoveryConnectionKey =
        originalWriter?.connectionKey ||
        (await newSessionConnectionKey(agent.host));
      await appServerManager.prepareHost(
        resumedAgent.host,
        codexExecutable(resumedAgent.executable),
        recoveryConnectionKey,
      );

      let handoff = { killedPid: null, forced: false };
      if (!agent.appServerManaged && !originalWriter) {
        if (agent.host === LOCAL_HOST && !localNativeCliSupported) {
          handoff = {
            killedPid: null,
            forced: false,
            cwd: resumedAgent.cwd,
          };
        } else {
          const pid = 0;
          const localPids =
            agent.host === LOCAL_HOST
              ? (await localCodex?.activePids?.()) || []
              : [];
          const commandParts = [
            "python3 -",
            shellQuote(String(pid)),
            shellQuote(resumedAgent.rollout.path),
            shellQuote(resumedAgent.cwd || "."),
          ];
          if (localPids.length) {
            commandParts.push(shellQuote(localPids.join(",")));
          }
          const command = commandParts.join(" ");
          const runProbe =
            agent.host === LOCAL_HOST && runHostCommand
              ? runHostCommand
              : runSshCommand;
          const result = await runProbe(
            agent.host,
            command,
            APP_SERVER_HANDOFF_PROBE,
            TAKEOVER_TIMEOUT_MS,
            1_000_000,
          );
          if (result.code !== 0) {
            throw new Error(cleanSshError(result.stderr || result.stdout));
          }
          try {
            handoff = JSON.parse(result.stdout.trim());
          } catch {
            throw new Error("远端 app-server 接管校验结果无法解析");
          }
        }
      }

      let session;
      try {
        session = await resumeManagedAppServerSession({
          host: resumedAgent.host,
          connectionKey: recoveryConnectionKey,
          sessionId: resumedAgent.rollout.id,
          path: resumedAgent.rollout.path,
          cwd: resumedAgent.cwd,
          model: requestedModel,
          effort: requestedEffort,
          yolo: requestedYolo,
          executable: codexExecutable(resumedAgent.executable),
        });
      } catch (resumeError) {
        if (/already has an active writer/i.test(String(resumeError?.message || ""))) {
          throw wakeHttpError(
            "该 Codex 会话当前正在本机 Codex Desktop 或外部终端中独占打开；请先在桌面端关闭或切走此对话，再从 SCOPE 唤醒接管",
            409,
          );
        }
        throw resumeError;
      }
      appServerRestoreFailures?.delete?.(key);
      if (typeof scanAll === "function") {
        setTimeout(() => scanAll({ hosts: [agent.host] }).catch(() => {}), 700);
      }
      notifyClients?.();
      return {
        ok: true,
        alreadyConnected: false,
        woken: true,
        ...handoff,
        session,
        mode: activeAgent ? "active" : "history",
        cwd: resumedAgent.cwd,
      };
    })();

    inFlightWakes.set(key, wakePromise);
    try {
      return await wakePromise;
    } finally {
      if (inFlightWakes.get(key) === wakePromise) {
        inFlightWakes.delete(key);
      }
    }
  }

  return {
    resolveWakeTarget,
    ensureConnected,
  };
}
