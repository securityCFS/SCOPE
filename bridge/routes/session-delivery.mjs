import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { LOCAL_HOST } from "../../lib/execution-host.js";
import { attachmentHttpError } from "../attachment-store.mjs";
import {
  attachmentKind,
  renderInstructionWithAttachments,
  safeAttachmentFilename,
  streamAttachmentToLocal,
} from "../session-attachments.mjs";

/** Attachment upload, turn delivery, compact, and resource prompt sync routes. */
export function sessionDeliveryRoutes(context) {
  const appServerDeliveries = new Map();
  const DELIVERY_DEDUP_TTL_MS = 5 * 60_000;
  function pruneDeliveries() {
    const now = Date.now();
    for (const [key, entry] of appServerDeliveries) {
      if (entry.expiresAt && entry.expiresAt <= now) {
        appServerDeliveries.delete(key);
      }
    }
  }

  return async (request, response, url) => {
    const {
      ATTACHMENT_TTL_MS,
      appServerManager,
      auditLifecycle,
      cancelTmuxCapacityRecovery,
      ensureAppServerConnected,
      findAgent,
      findLiveAgent,
      getManagementState,
      getSnapshot,
      historicalSessions,
      jsonResponse,
      localCodex,
      notifyClients,
      persistManagementState,
      readJsonBody,
      recoverHostAppServerSessions,
      renderResourcePrompt,
      resolveCatalogCodex,
      resolveUploadedAttachments,
      sendTmuxText,
      sessionKey,
      setManagementState,
      shellQuote,
      storeUploadedAttachment,
      streamAttachmentToHost,
    } = context();

    function resolveTargetCodexSession(host, sessionId) {
      const liveAgent = findLiveAgent?.(host, sessionId) || null;
      const key = sessionKey(host, sessionId);
      const closedRecord =
        getManagementState?.()?.sessions?.[key]?.closedSession || null;
      const agent =
        liveAgent ||
        findAgent(host, sessionId) ||
        historicalSessions?.get?.(key) ||
        resolveCatalogCodex?.(host, sessionId) ||
        (closedRecord && {
          host: closedRecord.host,
          cwd: closedRecord.cwd,
          executable: closedRecord.executable,
          appServerManaged: true,
          historical: true,
          pane: null,
          rollout: {
            id: closedRecord.sessionId,
            path: closedRecord.path,
            model: closedRecord.model,
            reasoningEffort: closedRecord.effort,
          },
        }) ||
        null;
      return { liveAgent, closedRecord, agent };
    }

    if (url.pathname === "/api/session/attachment" && request.method === "POST") {
      try {
        const snapshot = getSnapshot();
        const host = (url.searchParams.get("host") || "").trim();
        const sessionId = (url.searchParams.get("sessionId") || "").trim();
        const scope = (url.searchParams.get("scope") || "").trim().slice(0, 160);
        const originalName = (url.searchParams.get("name") || "attachment")
          .replace(/[\u0000-\u001f\u007f]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 240) || "attachment";
        const mimeType = (url.searchParams.get("mimeType") || "application/octet-stream")
          .trim()
          .toLowerCase()
          .slice(0, 200) || "application/octet-stream";
        const hostEntry =
          snapshot.hosts.find((candidate) => candidate.alias === host) ||
          (host === LOCAL_HOST ? localCodex.host() : null);
        if (scope && !sessionId) {
          if (!hostEntry?.reachable) {
            throw attachmentHttpError("主机当前不可连接", 404);
          }
        } else {
          const { liveAgent, agent } = resolveTargetCodexSession(host, sessionId);
          if (!agent?.rollout) {
            throw attachmentHttpError("未找到对应的 Session", 404);
          }
          if (
            liveAgent &&
            !liveAgent.appServerManaged &&
            !liveAgent.pane
          ) {
            throw attachmentHttpError(
              liveAgent.remoteAppServer
                ? "该 Codex 会话正由另一台 SCOPE 实例运行中"
                : "该会话正在外部终端运行，无法从网页上传附件",
              409,
            );
          }
          if (
            !appServerManager.isConnected(host, sessionId) &&
            !agent.pane &&
            hostEntry &&
            !hostEntry.reachable
          ) {
            throw attachmentHttpError("主机当前不可连接", 404);
          }
        }
        const sessionSegment = (sessionId || scope)
          .replace(/[^a-zA-Z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 80);
        if (!sessionSegment) throw attachmentHttpError("Session ID 无效");
        const uploadId = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
        const filename = safeAttachmentFilename(originalName, randomUUID().slice(0, 8));
        const relativeDirectory = `.codex/scope-attachments/${sessionSegment}/${uploadId}`;
        const command = [
          "umask 077;",
          `scope_root="$HOME"/${shellQuote(".codex/scope-attachments")};`,
          'if [ -d "$scope_root" ]; then find "$scope_root" -type f -mtime +7 -delete 2>/dev/null || true; fi;',
          `scope_dir="$HOME"/${shellQuote(relativeDirectory)};`,
          'mkdir -p "$scope_dir" || exit $?;',
          `scope_file="$scope_dir"/${shellQuote(filename)};`,
          'cat > "$scope_file" || exit $?;',
          "printf 'SCOPE_UPLOAD_PATH=%s\\n' \"$scope_file\"",
        ].join(" ");
        const uploaded =
          host === LOCAL_HOST
            ? await streamAttachmentToLocal(request, {
                baseDir: path.join(os.homedir(), ".codex", "scope-attachments"),
                scopeSegment: sessionSegment,
                uploadId,
                filename,
              })
            : await streamAttachmentToHost(host, request, command);
        const token = randomUUID();
        const record = {
          token,
          host,
          sessionId,
          scope,
          name: originalName,
          mimeType,
          kind: attachmentKind(mimeType),
          size: uploaded.size,
          sha256: uploaded.sha256,
          remotePath: uploaded.remotePath,
          createdAt: Date.now(),
        };
        storeUploadedAttachment(record);
        auditLifecycle("session-attachment-uploaded", {
          host,
          sessionId,
          name: originalName,
          mimeType,
          kind: record.kind,
          size: record.size,
          sha256: record.sha256,
          remotePath: record.remotePath,
        });
        jsonResponse(response, 201, {
          ok: true,
          attachment: {
            token,
            name: record.name,
            mimeType: record.mimeType,
            kind: record.kind,
            size: record.size,
            sha256: record.sha256,
            remotePath: record.remotePath,
            expiresAt: new Date(record.createdAt + ATTACHMENT_TTL_MS).toISOString(),
          },
        });
      } catch (error) {
        jsonResponse(response, error.statusCode || 502, {
          error: `附件上传失败：${error.message}`,
        });
      }
      return true;
    }

    if (url.pathname === "/api/session/instruct" && request.method === "POST") {
      try {
        const body = await readJsonBody(request);
        const prompt =
          typeof body.prompt === "string"
            ? body.prompt.trim().slice(0, 20_000)
            : "";
        const attachments = resolveUploadedAttachments(
          body.attachments,
          body.host,
          body.sessionId,
        );
        if (!prompt && !attachments.length) {
          jsonResponse(response, 400, { error: "instruction 和附件不能同时为空" });
          return true;
        }
        const { liveAgent, agent } = resolveTargetCodexSession(
          body.host,
          body.sessionId,
        );
        if (!agent?.rollout) {
          jsonResponse(response, 404, { error: "未找到对应的 Session" });
          return true;
        }
        const deliveryId =
          typeof body.deliveryId === "string" &&
          /^[a-zA-Z0-9_-]{8,100}$/.test(body.deliveryId.trim())
            ? body.deliveryId.trim()
            : "";
        const dedupKey = deliveryId
          ? `${body.host}:${body.sessionId}:${deliveryId}`
          : "";
        if (dedupKey) {
          pruneDeliveries();
          const existingDelivery = appServerDeliveries.get(dedupKey);
          if (existingDelivery) {
            const cachedPayload = await existingDelivery.promise;
            jsonResponse(response, 202, {
              ...cachedPayload,
              deduplicated: true,
            });
            return true;
          }
        }
        const managedRecord = appServerManager
          .sessionRecords()
          .find(
            (session) =>
              session.host === body.host && session.sessionId === body.sessionId,
          );
        const shouldAutoWakeAppServer =
          !managedRecord &&
          !appServerManager.isConnected(body.host, body.sessionId) &&
          !agent.pane;
        if (
          shouldAutoWakeAppServer &&
          liveAgent &&
          !liveAgent.appServerManaged
        ) {
          jsonResponse(response, 409, {
            error: liveAgent.remoteAppServer
              ? "该 Codex 会话正由另一台 SCOPE 实例运行中；请等待本轮结束后再发送消息"
              : "安全策略禁止终止或接管活动 CLI/VS Code Session；请先让原 Session 正常退出，再从网页发送消息",
          });
          return true;
        }
        const executeAppServerDelivery = async () => {
          let woken = false;
          if (
            !managedRecord &&
            !appServerManager.isConnected(body.host, body.sessionId) &&
            typeof ensureAppServerConnected === "function"
          ) {
            const wakeResult = await ensureAppServerConnected({
              host: body.host,
              sessionId: body.sessionId,
              cwd: body.cwd,
              model: body.model,
              effort: body.effort,
              yolo: body.yolo,
            });
            woken = Boolean(wakeResult?.woken);
          }
          // An idle SSH/WebSocket proxy can be collected by the route between UI
          // actions. Recover every SCOPE-owned Session on that host first, then
          // deliver the original instruction through the newly established stream.
          if (managedRecord && !appServerManager.isConnected(body.host, body.sessionId)) {
            const recovered = await recoverHostAppServerSessions(body.host);
            if (!recovered.ok || !appServerManager.isConnected(body.host, body.sessionId)) {
              throw new Error(
                `app-server 自动重连失败：${recovered.results
                  ?.find((result) => result.sessionId === body.sessionId)?.error || "远端流尚未恢复"}`,
              );
            }
          }
          if (!appServerManager.isConnected(body.host, body.sessionId)) {
            return null;
          }
          const managedSession = appServerManager
            .sessionRecords()
            .find(
              (session) =>
                session.host === body.host && session.sessionId === body.sessionId,
            );
          const requestedMode =
            body.deliveryMode === "queue" || body.deliveryMode === "steer"
              ? body.deliveryMode
              : "auto";
          const deliveryMode =
            managedSession?.status === "working"
              ? requestedMode === "queue"
                ? "queue"
                : "steer"
              : "turn";
          try {
            if (deliveryMode === "queue") {
              const queueItem = appServerManager.enqueueTurn(
                body.host,
                body.sessionId,
                prompt,
                { attachments },
              );
              return {
                ok: true,
                transport: "app-server",
                deliveryMode: "queue",
                queueItem,
                ...(woken ? { woken: true } : {}),
                sessionId: body.sessionId,
                attachments: attachments.length,
                ...(deliveryId ? { deliveryId } : {}),
              };
            }
            if (deliveryMode === "steer") {
              await appServerManager.steerTurn(body.host, body.sessionId, prompt, {
                attachments,
              });
            } else {
              await appServerManager.startTurn(body.host, body.sessionId, prompt, {
                attachments,
              });
            }
          } catch (deliveryError) {
            const message =
              deliveryError instanceof Error ? deliveryError.message : String(deliveryError);
            // Older Bridge children reported a dropped SSH tunnel as a remote
            // app-server exit (usually code 255 / client_loop Connection reset).
            // Treat both wordings as the same recoverable transport failure.
            if (!/SSH\/WebSocket 代理已断开|app-server transport 已关闭|该 Session 尚未连接 app-server|远端 app-server 已退出[\s\S]*(?:code 255|connection reset)|client_loop:\s*send disconnect:\s*connection reset/i.test(message)) {
              throw deliveryError;
            }
            const recovered = await recoverHostAppServerSessions(body.host);
            if (!recovered.ok || !appServerManager.isConnected(body.host, body.sessionId)) {
              throw deliveryError;
            }
            // The first RPC may have reached Codex before the proxy vanished.
            // Continue is safe; replaying the original instruction could submit
            // duplicate commands or jobs.
            await appServerManager.startTurn(body.host, body.sessionId, "继续", {
              automaticRecovery: true,
              attachments: [],
            });
            return {
              ok: true,
              transport: "app-server",
              deliveryMode: "recovered-continue",
              ...(woken ? { woken: true } : {}),
              sessionId: body.sessionId,
              attachments: attachments.length,
              ...(deliveryId ? { deliveryId } : {}),
            };
          }
          return {
            ok: true,
            transport: "app-server",
            deliveryMode,
            ...(woken ? { woken: true } : {}),
            sessionId: body.sessionId,
            attachments: attachments.length,
            ...(deliveryId ? { deliveryId } : {}),
          };
        };

        if (
          managedRecord ||
          appServerManager.isConnected(body.host, body.sessionId) ||
          (shouldAutoWakeAppServer && typeof ensureAppServerConnected === "function")
        ) {
          let payload;
          if (dedupKey) {
            const entry = { promise: null, expiresAt: 0 };
            entry.promise = executeAppServerDelivery().then(
              (result) => {
                if (result) {
                  entry.expiresAt = Date.now() + DELIVERY_DEDUP_TTL_MS;
                } else {
                  appServerDeliveries.delete(dedupKey);
                }
                return result;
              },
              (err) => {
                appServerDeliveries.delete(dedupKey);
                throw err;
              },
            );
            appServerDeliveries.set(dedupKey, entry);
            payload = await entry.promise;
          } else {
            payload = await executeAppServerDelivery();
          }
          if (payload) {
            jsonResponse(response, 202, payload);
            return true;
          }
        }
        cancelTmuxCapacityRecovery(body.host, body.sessionId);
        const delivery = await sendTmuxText(
          agent,
          renderInstructionWithAttachments(prompt, attachments),
          body.deliveryId,
        );
        jsonResponse(response, 202, {
          ok: true,
          transport: "tmux",
          ...delivery,
          sessionId: body.sessionId,
          attachments: attachments.length,
        });
      } catch (error) {
        jsonResponse(response, error.statusCode || 502, {
          error: `发送 instruction 失败：${error.message}`,
        });
      }
      return true;
    }

    if (
      (url.pathname === "/api/session/queue/steer" ||
        url.pathname === "/api/session/queue/cancel") &&
      request.method === "POST"
    ) {
      try {
        const body = await readJsonBody(request);
        const host = String(body.host || "").trim();
        const sessionId = String(body.sessionId || "").trim();
        const queueId = String(body.queueId || "").trim();
        if (!host || !sessionId || !queueId) {
          jsonResponse(response, 400, { error: "缺少必要参数" });
          return true;
        }
        if (url.pathname === "/api/session/queue/steer") {
          const result = await appServerManager.promoteQueuedTurn(
            host,
            sessionId,
            queueId,
          );
          jsonResponse(response, 202, { ok: true, ...result });
        } else {
          const result = appServerManager.cancelQueuedTurn(
            host,
            sessionId,
            queueId,
          );
          jsonResponse(response, 200, { ok: true, ...result });
        }
      } catch (error) {
        jsonResponse(response, 400, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return true;
    }

    if (url.pathname === "/api/session/compact" && request.method === "POST") {
      try {
        const body = await readJsonBody(request);
        const agent = findAgent(body.host, body.sessionId);
        if (!agent?.rollout) {
          jsonResponse(response, 404, { error: "未找到对应的活动 Session" });
          return true;
        }
        if (appServerManager.isConnected(body.host, body.sessionId)) {
          await appServerManager.compactSession(body.host, body.sessionId);
          jsonResponse(response, 202, {
            ok: true,
            transport: "app-server",
            sessionId: body.sessionId,
          });
          return true;
        }
        const delivery = await sendTmuxText(agent, "/compact");
        jsonResponse(response, 202, {
          ok: true,
          transport: "tmux",
          ...delivery,
          sessionId: body.sessionId,
        });
      } catch (error) {
        jsonResponse(response, 502, {
          error: `压缩上下文失败：${error.message}`,
        });
      }
      return true;
    }

    if (url.pathname === "/api/prompt/sync" && request.method === "POST") {
      try {
        const body = await readJsonBody(request);
        const agent = findAgent(body.host, body.sessionId);
        if (!agent?.rollout || !agent.pane) {
          jsonResponse(response, 409, {
            error: "该会话未精确匹配 tmux，不能安全注入 prompt",
          });
          return true;
        }
        const prompt = renderResourcePrompt(agent);
        const delivery = await sendTmuxText(agent, prompt);
        const managementState = getManagementState();
        const key = sessionKey(body.host, body.sessionId);
        const current = managementState.sessions[key] || {};
        setManagementState({
          ...managementState,
          sessions: {
            ...managementState.sessions,
            [key]: {
              ...current,
              lastPromptSyncedAt: new Date().toISOString(),
            },
          },
        });
        await persistManagementState();
        notifyClients();
        jsonResponse(response, 200, { ok: true, prompt, ...delivery });
      } catch (error) {
        jsonResponse(response, 502, { error: `同步失败：${error.message}` });
      }
      return true;
    }

    return false;
  };
}
