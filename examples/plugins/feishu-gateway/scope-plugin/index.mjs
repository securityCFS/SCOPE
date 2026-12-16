// Zero-dependency SCOPE Protocol v3 external plugin bridging scope-feishud (127.0.0.1:8028).
//
// Features:
// - Strict session quantity cap (`maxActiveSessions`) enforced jointly with scope-feishud.
// - Reuses bound sessions via Protocol v3 `ctx.host.sessions.send` for follow-ups (no extra slot).
// - Uses Protocol v3 `lastAssistantText` for full non-truncated assistant replies.
// - Live topbarPanel (`live: true`) updated over Protocol v3 SSE (`ctx.host.events.publishPanel`).

import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const ACTIVE_SESSION_STATUSES = new Set([
  "launching",
  "running",
  "working",
  "waiting_permission",
  "stopping",
  "finishing",
]);
const TERMINAL_SESSION_STATUSES = new Set([
  "completed",
  "failed",
  "stopped",
  "error",
  "cancelled",
]);
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function expandHome(p) {
  const s = String(p || "").trim();
  return s === "~" ? os.homedir() : s.startsWith("~/") ? path.join(os.homedir(), s.slice(2)) : s;
}

export function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
}

export function extractReply(session) {
  if (!session) return null;
  if (typeof session.lastAssistantText === "string" && session.lastAssistantText.trim()) {
    return { text: session.lastAssistantText.trim(), source: "lastAssistantText" };
  }
  const blocks = String(session.summary || "")
    .split(/\n\n(?=\[(?:User|Assistant|Error|Latest User|Latest Assistant)\]\n)/)
    .map((block) => {
      const m = /^\[(User|Assistant|Error|Latest User|Latest Assistant)\]\n([\s\S]*)$/.exec(block.trim());
      return m ? { role: m[1].replace("Latest ", "").toLowerCase(), text: m[2].trim() } : null;
    })
    .filter(Boolean);
  const last = blocks.at(-1);
  if (!last) return null;
  if (last.role === "error") return { error: last.text };
  if (last.role !== "assistant" || !last.text) return null;
  return { text: last.text, source: "summary" };
}

export function countLiveHostSessions(sessionsList, hostFilter = "") {
  if (!Array.isArray(sessionsList)) return 0;
  return sessionsList.filter((s) => {
    if (!s) return false;
    if (hostFilter && s.host && s.host !== hostFilter) return false;
    return ACTIVE_SESSION_STATUSES.has(String(s.status || "").toLowerCase());
  }).length;
}

function statusTone(status) {
  if (status === "completed" || status === "active") return "success";
  if (status === "failed") return "danger";
  if (status === "queued_limit" || status === "awaiting_approval") return "warning";
  if (status === "running" || status === "claimed") return "accent";
  return "neutral";
}

export function apply(ctx) {
  const cfg = ctx.config || {};
  const apiUrl = String(cfg.apiUrl || "http://127.0.0.1:8028").replace(/\/+$/, "");
  if (!LOOPBACK.has(new URL(apiUrl).hostname)) {
    throw new Error("apiUrl 必须是回环地址（127.0.0.1 / localhost / ::1）");
  }
  const tokenFile = expandHome(cfg.tokenFile || "~/.config/scope-feishu/api-token");
  const dispatchEnabled = cfg.dispatch !== "false";
  const maxActiveSessions = clampNumber(cfg.maxActiveSessions, 3, 1, 50);
  const countAllHostSessions = cfg.countAllHostSessions === "true";
  const defaultProvider = ["codex", "claude", "antigravity"].includes(cfg.defaultProvider)
    ? cfg.defaultProvider
    : "antigravity";
  const defaultHost = String(cfg.defaultHost || "@local").trim() || "@local";
  const defaultCwd = String(cfg.defaultCwd || "~/projects/SCOPE").trim() || "~/projects/SCOPE";
  const permissionMode = ["workspace", "plan", "default", "full"].includes(cfg.permissionMode)
    ? cfg.permissionMode
    : "workspace";
  const defaultModel = String(cfg.model || "gemini-4-hydrogen-medium").trim();
  const defaultEffort = String(cfg.effort || "medium").trim();
  const allowCodex = cfg.allowCodex !== "false";

  function effectivePermissionMode(provider) {
    if (provider === "codex") return "";
    if (provider === "antigravity" && permissionMode === "default") return "workspace";
    if (provider === "claude" && permissionMode === "workspace") return "default";
    return permissionMode;
  }
  const pollMs = clampNumber(cfg.pollSeconds, 10, 5, 300) * 1000;
  const timeoutMs = clampNumber(cfg.timeoutMinutes, 60, 1, 1440) * 60_000;

  if (dispatchEnabled && typeof ctx.host?.sessions?.spawn !== "function") {
    throw new Error("派发任务需要 SCOPE 协议 v2/v3 的 sessions:spawn 能力");
  }

  let token = "";
  let disposed = false;
  let ticking = false;
  let lastPanelFingerprint = "";
  const state = { lastTickAt: null, lastError: "", dispatched: 0, completed: 0 };
  const startedAt = new Map();
  const previousReplySnapshot = new Map();

  async function api(method, pathname, body) {
    if (!token) {
      token = (await readFile(tokenFile, "utf8")).trim();
    }
    const response = await fetch(apiUrl + pathname, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) token = "";
    if (!response.ok) {
      throw Object.assign(new Error(data.error || `scope-feishud HTTP ${response.status}`), {
        status: response.status,
        data,
      });
    }
    return data;
  }

  async function resolveExternalActiveCount(host) {
    if (!countAllHostSessions || typeof ctx.host?.sessions?.list !== "function") return 0;
    try {
      const list = await ctx.host.sessions.list({ host });
      return countLiveHostSessions(list, host);
    } catch {
      return 0;
    }
  }

  async function buildPanelPayload(notice = null) {
    let health;
    try {
      health = await api("GET", "/v1/health");
    } catch (error) {
      return {
        summary: "无法连接本机 scope-feishud 守护进程",
        badges: [{ label: "守护进程离线", tone: "danger" }],
        notice: {
          tone: "error",
          text: `连接 ${apiUrl} 失败：${error.message}。请确认 your-scope-host 上 scope-feishud.service 已启动且令牌文件存在。`,
        },
        sections: [],
      };
    }

    const [{ sessions, quota }, { tasks }, { meetings }] = await Promise.all([
      api("GET", "/v1/sessions?limit=20"),
      api("GET", "/v1/tasks?limit=25"),
      api("GET", "/v1/meetings?limit=10"),
    ]);

    const latestMeeting = (meetings || []).find((m) => m.status === "active") || (meetings || [])[0] || null;
    let recentMeetingEvents = [];
    if (latestMeeting?.meeting_id) {
      const evRes = await api("GET", `/v1/meetings/${encodeURIComponent(latestMeeting.meeting_id)}/events?limit=12`).catch(() => ({ events: [] }));
      recentMeetingEvents = evRes.events || [];
    }

    const effectiveMax = Math.min(Number(quota?.max || maxActiveSessions), maxActiveSessions);
    const activeCount = Number(quota?.active || 0);
    const wsConnected = Boolean(health?.ws?.connected);
    const secretConfigured = Boolean(health?.feishu_secret_configured);

    const badges = [
      {
        label: secretConfigured
          ? wsConnected
            ? "飞书长连接在线"
            : "飞书长连接重连中"
          : "待配置 AppSecret",
        tone: secretConfigured ? (wsConnected ? "success" : "warning") : "danger",
      },
      {
        label: `Session 配额 ${activeCount}/${effectiveMax}`,
        tone: activeCount >= effectiveMax ? "warning" : "accent",
      },
      {
        label: `待处理 ${health?.counts?.pending_tasks ?? 0}`,
        tone: (health?.counts?.pending_tasks ?? 0) > 0 ? "warning" : "neutral",
      },
    ];

    const autoNotice =
      notice ||
      (!secretConfigured
        ? {
            tone: "warning",
            text: "尚未在 your-scope-host 写入 FEISHU_APP_SECRET（~/.config/scope-feishu/secrets.env），WebSocket 处于待机状态。",
          }
        : health?.ws?.last_error
          ? { tone: "warning", text: `飞书 WebSocket 提示：${health.ws.last_error}` }
          : null);

    const activeSessions = (sessions || []).filter((s) => s.status === "active" || s.status === "spawning");

    return {
      summary: `App ${health.app_id} · 活跃 Session ${activeCount}/${effectiveMax}（插件上限 ${maxActiveSessions}，守护进程上限 ${quota?.max ?? maxActiveSessions}）· 已派发 ${state.dispatched} / 已完成 ${state.completed}`,
      badges,
      ...(autoNotice ? { notice: autoNotice } : {}),
      forms: [
        {
          id: "join-meeting-form",
          title: "加入飞书线上会议",
          action: "join-meeting",
          submitLabel: "让机器人入会",
          fields: [
            { key: "meeting_no", type: "text", label: "9 位会议号", placeholder: "例如 123456789", required: true },
            { key: "password", type: "text", label: "入会密码（可选）", placeholder: "无密码留空" },
            { key: "repo", type: "text", label: "绑定仓库预设（可选）", placeholder: "如 scope / feishu" },
          ],
        },
        {
          id: "quota-limit-form",
          title: "动态调整允许的并发 Session 上限",
          action: "set-limit",
          submitLabel: "更新守护进程上限",
          fields: [
            {
              key: "max_active_sessions",
              type: "text",
              label: "最大并发 Session 数（1–50）",
              default: String(quota?.max ?? maxActiveSessions),
              required: true,
            },
          ],
        },
      ],
      sections: [
        {
          title: `活跃托管 Session（${activeSessions.length}/${effectiveMax}）`,
          emptyText: "当前无活跃的飞书托管 Session。",
          items: activeSessions.map((s) => ({
            id: s.session_key,
            title: s.title || s.session_key,
            subtitle: `${s.provider} @ ${s.host} · ${s.cwd || "~"}`,
            badge: s.status,
            badgeTone: statusTone(s.status),
            meta: `任务 ${s.task_id || "-"} · 更新于 ${s.last_active_at || ""}`,
            actions: [
              {
                id: "close-session",
                label: "释放配额",
                tone: "danger",
                input: { id: s.session_key },
              },
            ],
          })),
        },
        {
          title: "任务队列与最近执行",
          emptyText: "暂无飞书创建的任务。",
          items: (tasks || []).slice(0, 15).map((t) => {
            const rowActions = [];
            if (["awaiting_approval", "failed", "queued_limit"].includes(t.status)) {
              rowActions.push({ id: "approve-task", label: t.status === "failed" ? "重试" : "批准派发", tone: "accent", input: { task_id: t.id } });
            }
            if (["awaiting_approval", "pending", "queued_limit"].includes(t.status)) {
              rowActions.push({ id: "cancel-task", label: "取消", tone: "danger", input: { task_id: t.id } });
            }
            return {
              id: t.id,
              title: `${t.id} · ${t.title || "(无标题)"}`,
              subtitle: `${t.kind} · ${t.provider} @ ${t.host} (${t.cwd || "~"})`,
              badge: t.status,
              badgeTone: statusTone(t.status),
              body: t.reply_text ? t.reply_text.slice(0, 600) : t.error || t.note || "",
              meta: t.session_key ? `Session: ${t.session_key}` : `创建于 ${t.created_at || ""}`,
              actions: rowActions,
            };
          }),
        },
        {
          title: "最近飞书/音频会议",
          emptyText: "暂无会议记录（可用 client/meeting_capture.py --ssh your-scope-host 采集飞书/腾讯会议实时音频）。",
          items: (meetings || []).map((m) => {
            const mActions = [
              { id: "meeting-decide", label: "基于讨论出决策", tone: "accent", input: { meeting_id: m.meeting_id } },
              { id: "meeting-create-task", label: "提炼开发任务", tone: "default", input: { meeting_id: m.meeting_id } },
              { id: "export-minutes", label: "导出云文档纪要", tone: "default", input: { meeting_id: m.meeting_id } },
            ];
            if (m.status === "active") {
              mActions.push({ id: "end-meeting", label: "结束会议", tone: "danger", input: { meeting_id: m.meeting_id } });
            }
            return {
              id: m.meeting_id,
              title: m.topic || m.meeting_no || m.meeting_id,
              subtitle: `会议 ${m.meeting_no || m.meeting_id}${m.bound_repo ? ` · @${m.bound_repo}` : ""}`,
              badge: m.status,
              badgeTone: statusTone(m.status),
              body: m.doc_url ? `纪要云文档：${m.doc_url}` : m.recording_url ? `录制：${m.recording_url}` : "",
              meta: `开始于 ${m.started_at || ""}`,
              actions: mActions,
            };
          }),
        },
        ...(recentMeetingEvents.length
          ? [
              {
                title: `实时会议转写与决策（${latestMeeting?.topic || latestMeeting?.meeting_id || ""}）`,
                emptyText: "暂无转写内容。",
                items: recentMeetingEvents.slice(-8).reverse().map((ev) => ({
                  id: String(ev.id || ev.event_id),
                  title: `${ev.sender_name || ev.event_type}`,
                  badge: ev.event_type === "audio.decision" ? "决策" : ev.event_type === "audio.action_item" ? "行动项" : "转写",
                  badgeTone: ev.event_type === "audio.decision" ? "success" : ev.event_type === "audio.action_item" ? "warning" : "neutral",
                  body: ev.content || "",
                  meta: ev.created_at || "",
                })),
              },
            ]
          : []),
      ],
    };
  }

  async function publishLivePanel(notice = null) {
    if (!ctx.host?.events || disposed) return;
    try {
      const panel = await buildPanelPayload(notice);
      ctx.host.events.publishPanel?.(panel);
    } catch {
      /* non-fatal SSE push */
    }
  }

  async function dispatchPending() {
    const { tasks } = await api("GET", "/v1/tasks?status=pending,queued_limit&limit=10");
    const results = [];
    for (const task of tasks || []) {
      if (disposed) break;
      const provider = task.provider || defaultProvider;
      const host = task.host || defaultHost;
      const rawCwd = task.cwd || defaultCwd;
      const cwd = host === "@local" ? expandHome(rawCwd) : rawCwd;

      if (provider === "codex" && !allowCodex) {
        await api("POST", `/v1/tasks/${task.id}/complete`, {
          ok: false,
          reply_text: "",
          note: "插件设置中未开启「允许派发给 Codex」，请开启或改用 Claude / Antigravity",
        }).catch(() => {});
        results.push({ task: task.id, error: "codex_disabled" });
        continue;
      }

      const externalActive = await resolveExternalActiveCount(host);
      let claim;
      try {
        claim = await api("POST", `/v1/tasks/${task.id}/claim`, {
          claimant: "scope",
          max_active_sessions: maxActiveSessions,
          external_active_count: externalActive,
        });
      } catch (error) {
        if (error.status === 429) {
          results.push({ task: task.id, blocked: true, reason: error.data?.reason || error.message });
          continue;
        }
        if (error.status === 409) continue;
        throw error;
      }

      const claimedTask = claim.task || task;
      try {
        if (claimedTask.target_session_key) {
          if (typeof ctx.host?.sessions?.send !== "function") {
            throw new Error("追问已有会话需要 SCOPE 协议 v3 的 sessions:send 能力");
          }
          // Snapshot previous reply so we detect when the new turn produces a fresh reply
          const before = await ctx.host.sessions.read({ key: claimedTask.target_session_key }).catch(() => null);
          const beforeReply = extractReply(before)?.text || "";
          previousReplySnapshot.set(task.id, beforeReply);

          await ctx.host.sessions.send({
            key: claimedTask.target_session_key,
            host,
            provider,
            cwd,
            prompt: claimedTask.prompt,
            deliveryMode: "auto",
            model: claimedTask.model || (provider === defaultProvider ? defaultModel : ""),
            effort: claimedTask.effort || defaultEffort,
            permissionMode: effectivePermissionMode(provider),
          });
          await api("POST", `/v1/tasks/${task.id}/session`, {
            session_key: claimedTask.target_session_key,
            provider,
            host,
            cwd: rawCwd,
          });
          startedAt.set(task.id, Date.now());
          state.dispatched++;
          results.push({ task: task.id, session: claimedTask.target_session_key, mode: "send" });
        } else {
          const created = await ctx.host.sessions.spawn({
            host,
            provider,
            cwd,
            prompt: claimedTask.prompt,
            model: claimedTask.model || (provider === defaultProvider ? defaultModel : ""),
            effort: claimedTask.effort || defaultEffort,
            permissionMode: effectivePermissionMode(provider),
          });
          await api("POST", `/v1/tasks/${task.id}/session`, {
            session_key: created.key,
            provider,
            host,
            cwd: rawCwd,
          });
          startedAt.set(task.id, Date.now());
          state.dispatched++;
          results.push({ task: task.id, session: created.key, mode: "spawn" });
        }
      } catch (error) {
        await api("POST", `/v1/tasks/${task.id}/complete`, {
          ok: false,
          reply_text: "",
          note: `SCOPE 未能派发会话：${error.message}`,
          release_session: !claimedTask.target_session_key,
        }).catch(() => {});
        results.push({ task: task.id, error: error.message });
      }
    }
    return results;
  }

  async function collectFinished() {
    const { tasks } = await api("GET", "/v1/tasks?status=claimed,running&limit=50");
    const results = [];
    for (const task of tasks || []) {
      if (disposed) break;
      if (task.claimant && task.claimant !== "scope") continue;
      const since = startedAt.get(task.id) ?? (Date.parse(task.updated_at) || Date.now());
      const age = Date.now() - since;

      if (!task.session_key) {
        if (age > 5 * 60_000) {
          await api("POST", `/v1/tasks/${task.id}/complete`, {
            ok: false,
            reply_text: "",
            note: "SCOPE 会话未能启动（可能 Bridge 在派发中途重启）",
          });
          results.push({ task: task.id, status: "failed", reason: "no_session" });
        }
        continue;
      }

      const session = await ctx.host.sessions.read({ key: task.session_key }).catch(() => null);
      const status = String(session?.status || "").toLowerCase();
      const reply = extractReply(session);
      const prevText = previousReplySnapshot.get(task.id);
      const isFreshReply = Boolean(reply?.text) && (prevText === undefined || reply.text !== prevText);
      const isActive = ACTIVE_SESSION_STATUSES.has(status);
      const isTerminal = TERMINAL_SESSION_STATUSES.has(status);

      // Give follow-ups a short grace window before considering idle with unchanged text as settled
      const settled =
        isTerminal ||
        (!isActive && isFreshReply) ||
        (!isActive && age > 20_000 && Boolean(reply?.text) && prevText === undefined);

      if (!settled) {
        if (age > timeoutMs) {
          await api("POST", `/v1/tasks/${task.id}/complete`, {
            ok: false,
            reply_text: reply?.text || "",
            note: `等待超过 ${Math.round(timeoutMs / 60_000)} 分钟（当前状态：${status || "未知"}），已释放配额。`,
            release_session: true,
          });
          startedAt.delete(task.id);
          previousReplySnapshot.delete(task.id);
          results.push({ task: task.id, status: "timeout" });
        }
        continue;
      }

      // Release session slot once task finishes unless it's a live meeting advisory session
      const keepAdvisoryForMeeting = Boolean(task.meeting_id) && task.kind === "advisory";
      if (reply?.text && status !== "failed" && status !== "error") {
        await api("POST", `/v1/tasks/${task.id}/complete`, {
          ok: true,
          reply_text: reply.text,
          note: keepAdvisoryForMeeting ? "会议上下文会话已保留供后续追问" : "",
          release_session: !keepAdvisoryForMeeting,
        });
        state.completed++;
        results.push({ task: task.id, status: "completed" });
      } else {
        await api("POST", `/v1/tasks/${task.id}/complete`, {
          ok: false,
          reply_text: "",
          note: reply?.error || `会话结束但没有可用回复（状态：${status || "未知"}）`,
          release_session: true,
        });
        results.push({ task: task.id, status: "failed" });
      }
      startedAt.delete(task.id);
      previousReplySnapshot.delete(task.id);
    }
    return results;
  }

  async function tick() {
    if (ticking || disposed) return { busy: true };
    ticking = true;
    try {
      const collected = await collectFinished();
      const dispatched = dispatchEnabled ? await dispatchPending() : [];
      state.lastTickAt = new Date().toISOString();
      state.lastError = "";
      if (ctx.host?.events && !disposed) {
        const panel = await buildPanelPayload();
        const fp = JSON.stringify({
          summary: panel.summary,
          badges: panel.badges,
          sections: panel.sections,
        });
        if (collected.length || dispatched.length || fp !== lastPanelFingerprint) {
          lastPanelFingerprint = fp;
          ctx.host.events.publishPanel?.(panel);
        }
      }
      return { collected, dispatched };
    } catch (error) {
      state.lastError = error.message;
      throw error;
    } finally {
      ticking = false;
    }
  }

  if (dispatchEnabled) {
    const timer = setInterval(() => void tick().catch(() => {}), pollMs);
    timer.unref?.();
    ctx.onDispose(() => {
      disposed = true;
      clearInterval(timer);
    });
  } else {
    ctx.onDispose(() => {
      disposed = true;
    });
  }

  ctx.action("panel-state", async () => buildPanelPayload());

  ctx.action("health", async () => ({
    plugin: {
      dispatch: dispatchEnabled,
      maxActiveSessions,
      countAllHostSessions,
      defaultProvider,
      defaultHost,
      defaultCwd,
      pollSeconds: pollMs / 1000,
      ...state,
    },
    daemon: await api("GET", "/v1/health"),
  }));

  ctx.action("dispatch-now", async () => tick());

  ctx.action("join-meeting", async (input) => {
    const meetingNo = String(input?.meeting_no || "").trim();
    if (!meetingNo) throw new Error("请填写 9 位飞书会议号");
    const res = await api("POST", "/v1/meetings/join", {
      meeting_no: meetingNo,
      password: String(input?.password || "").trim(),
      repo: String(input?.repo || "").trim(),
    });
    const panel = await buildPanelPayload({
      tone: "success",
      text: `已请求机器人加入会议 ${meetingNo}（meeting_id: ${res.meeting?.meeting_id || "-"}）`,
    });
    ctx.host.events?.publishPanel?.(panel);
    return panel;
  });

  ctx.action("set-limit", async (input) => {
    const limit = clampNumber(input?.max_active_sessions, maxActiveSessions, 1, 50);
    const res = await api("POST", "/v1/quota", { max_active_sessions: limit });
    await tick().catch(() => {});
    const panel = await buildPanelPayload({
      tone: "success",
      text: `守护进程最大并发 Session 上限已更新为 ${res.max_active_sessions}（实际生效值取守护进程与插件上限的较小值：${Math.min(res.max_active_sessions, maxActiveSessions)}）`,
    });
    ctx.host.events?.publishPanel?.(panel);
    return panel;
  });

  ctx.action("approve-task", async (input) => {
    const taskId = String(input?.task_id || input?.task || "").trim();
    if (!taskId) throw new Error("缺少 task_id");
    await api("POST", `/v1/tasks/${encodeURIComponent(taskId)}/approve`, {});
    await tick().catch(() => {});
    const panel = await buildPanelPayload({ tone: "success", text: `已批准任务 ${taskId} 并触发派发。` });
    ctx.host.events?.publishPanel?.(panel);
    return panel;
  });

  ctx.action("cancel-task", async (input) => {
    const taskId = String(input?.task_id || input?.task || "").trim();
    if (!taskId) throw new Error("缺少 task_id");
    await api("POST", `/v1/tasks/${encodeURIComponent(taskId)}/cancel`, { reason: "在 SCOPE 面板取消" });
    const panel = await buildPanelPayload({ tone: "info", text: `已取消任务 ${taskId}。` });
    ctx.host.events?.publishPanel?.(panel);
    return panel;
  });

  ctx.action("close-session", async (input) => {
    const id = String(input?.id || input?.session_key || input?.task_id || "").trim();
    if (!id) throw new Error("缺少会话 ID");
    await api("POST", "/v1/sessions/close", { id });
    await tick().catch(() => {});
    const panel = await buildPanelPayload({ tone: "success", text: `已释放会话 ${id} 的配额并唤醒排队任务。` });
    ctx.host.events?.publishPanel?.(panel);
    return panel;
  });

  ctx.action("export-minutes", async (input) => {
    const mid = String(input?.meeting_id || "latest").trim() || "latest";
    const res = await api("POST", `/v1/meetings/${encodeURIComponent(mid)}/minutes`, {});
    const url = res.document?.url || res.document?.document_id || "";
    const panel = await buildPanelPayload({ tone: "success", text: `已生成飞书云文档纪要：${url}` });
    ctx.host.events?.publishPanel?.(panel);
    return panel;
  });

  ctx.action("meeting-decide", async (input) => {
    const mid = String(input?.meeting_id || "latest").trim() || "latest";
    const res = await api("POST", `/v1/meetings/${encodeURIComponent(mid)}/decide`, {
      kind: "advisory",
      prompt: String(input?.prompt || ""),
      repo: String(input?.repo || ""),
    });
    await tick().catch(() => {});
    const panel = await buildPanelPayload({
      tone: "success",
      text: `已基于会议讨论创建决策会话 ${res.task?.id || ""}（配额 ${res.quota?.active ?? 0}/${res.quota?.max ?? maxActiveSessions}）。`,
    });
    ctx.host.events?.publishPanel?.(panel);
    return panel;
  });

  ctx.action("meeting-create-task", async (input) => {
    const mid = String(input?.meeting_id || "latest").trim() || "latest";
    const res = await api("POST", `/v1/meetings/${encodeURIComponent(mid)}/decide`, {
      kind: "dev_task",
      prompt: String(input?.prompt || ""),
      repo: String(input?.repo || ""),
    });
    await tick().catch(() => {});
    const panel = await buildPanelPayload({
      tone: "success",
      text: `已基于会议讨论创建开发任务 ${res.task?.id || ""}（配额 ${res.quota?.active ?? 0}/${res.quota?.max ?? maxActiveSessions}）。`,
    });
    ctx.host.events?.publishPanel?.(panel);
    return panel;
  });

  ctx.action("end-meeting", async (input) => {
    const mid = String(input?.meeting_id || "").trim();
    if (!mid) throw new Error("缺少 meeting_id");
    await api("POST", `/v1/meetings/${encodeURIComponent(mid)}/end`, {});
    const panel = await buildPanelPayload({ tone: "info", text: `已结束会议 ${mid}（可点击“导出云文档纪要”归档）。` });
    ctx.host.events?.publishPanel?.(panel);
    return panel;
  });
}
