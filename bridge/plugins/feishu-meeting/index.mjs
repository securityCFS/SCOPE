import path from "node:path";
import { LOCAL_HOST } from "../../../lib/execution-host.js";
import { PluginConfigStore } from "../config-store.mjs";
import { createPluginHostContext } from "../host-services.mjs";
import { FeishuApiClient, FeishuWsClient } from "./feishu-client.mjs";
import {
  MeetingStateStore,
  buildImplementDispatchPrompt,
  buildMeetingDecisionPrompt,
  matchWakeTrigger,
  normalizeFeishuEvent,
  parseWakeKeywords,
} from "./meeting-state.mjs";
import { manifest } from "./manifest.mjs";

const VALID_DOMAINS = new Set(["feishu", "lark"]);
const VALID_PROVIDERS = ["claude", "codex", "antigravity"];
const VALID_TRIGGER_MODES = new Set(["chat-and-keyword", "chat-only", "manual"]);
const SAFE_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const PROVIDER_LABELS = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};

const WS_STATE_LABELS = {
  disconnected: "未连接",
  connecting: "连接中",
  connected: "WS 已连",
  reconnecting: "重连中",
  error: "WS 异常",
};

const WS_STATE_TONES = {
  disconnected: "neutral",
  connecting: "neutral",
  connected: "success",
  reconnecting: "warning",
  error: "danger",
};

function defaultConfig() {
  return Object.fromEntries(manifest.settings.map((f) => [f.key, f.default || ""]));
}

function validateConfig(value) {
  if (
    typeof value?.enabled !== "boolean" ||
    !value.config ||
    Array.isArray(value.config) ||
    typeof value.config !== "object"
  ) {
    throw new Error("无效的飞书会议插件设置");
  }
  const allowedKeys = new Set(manifest.settings.map((f) => f.key));
  if (Object.keys(value.config).some((k) => !allowedKeys.has(k))) {
    throw new Error("未知的飞书会议插件设置");
  }
  const config = {};
  for (const field of manifest.settings) {
    const raw = String(value.config[field.key] ?? field.default ?? "");
    if (raw.length > 4096) {
      throw new Error(`${field.label}长度超过上限`);
    }
    if (value.enabled && field.requiredWhenEnabled && !raw.trim()) {
      throw new Error(`启用飞书会议插件前请填写${field.label}`);
    }
    config[field.key] = raw;
  }
  if (!VALID_DOMAINS.has(config.domain)) {
    throw new Error("无效的飞书平台区域");
  }
  if (!VALID_PROVIDERS.includes(config.defaultProvider)) {
    throw new Error("无效的默认会议决策 Agent");
  }
  if (!VALID_TRIGGER_MODES.has(config.autoTriggerMode)) {
    throw new Error("无效的自动触发模式");
  }
  const defaultHost = config.defaultHost.trim();
  if (defaultHost && defaultHost !== LOCAL_HOST && !SAFE_HOST_RE.test(defaultHost)) {
    throw new Error("无效的默认主机别名");
  }
  config.defaultHost = defaultHost || LOCAL_HOST;
  for (const boolKey of ["autoJoinOnInvite", "autoPostDecision", "useWorktreeForImplement"]) {
    if (config[boolKey] !== "true" && config[boolKey] !== "false") {
      throw new Error(`无效的布尔设置：${boolKey}`);
    }
  }
  return { enabled: value.enabled, config };
}

export function buildFeishuTopbarBadge({ wsState, meeting, entriesCount = 0, pendingDecisions = 0 }) {
  if (meeting?.active) {
    if (pendingDecisions > 0) {
      return { text: `会议中 · 决策中`, tone: "accent" };
    }
    return {
      text: entriesCount > 0 ? `会议中 · ${entriesCount}条` : "会议中",
      tone: "accent",
    };
  }
  if (wsState?.state === "connected") {
    return { text: "WS 已连", tone: "success" };
  }
  if (wsState?.state === "connecting") {
    return { text: "连接中", tone: "neutral" };
  }
  if (wsState?.state === "reconnecting") {
    return { text: "重连中", tone: "warning" };
  }
  if (wsState?.state === "error" || wsState?.lastError) {
    return { text: "WS 异常", tone: "danger" };
  }
  return { text: "待连接", tone: "neutral" };
}

function formatDecisionForFeishu(decision) {
  const header = `[SCOPE 会议建议 · ${PROVIDER_LABELS[decision.provider] || decision.provider}]`;
  const topicLine = decision.question ? `议题：${decision.question.slice(0, 120)}` : "";
  const body = String(decision.reply || "").trim();
  const text = [header, topicLine, "", body].filter(Boolean).join("\n");
  return text.length > 1800 ? `${text.slice(0, 1790)}…` : text;
}

export function createFeishuMeetingPlugin({
  stateDirectory,
  hostServices,
  notify,
  fetchImpl,
  WebSocketImpl,
  replyPollMs = 3_000,
  autoTriggerCooldownMs = 20_000,
}) {
  const store = new PluginConfigStore({
    filename: path.join(stateDirectory, "plugins", `${manifest.id}.json`),
    migrate: () => ({ enabled: false, config: defaultConfig() }),
    validate: validateConfig,
  });

  const meetingStore = new MeetingStateStore(
    path.join(stateDirectory, "plugin-data", manifest.id, "state.json"),
  );

  let started = false;
  let alive = false;
  let activeCount = 0;
  let serialRunning = 0;
  let lastError = null;
  let lastAutoTriggerAt = 0;
  let apiClient = null;
  let wsClient = null;
  let lastContext = { host: "", cwd: "", provider: "", key: "", sessionId: "" };
  const replyWatchers = new Map();

  const hostCtx = createPluginHostContext(manifest, hostServices, {
    isAlive: () => started && alive,
  });

  function clearReplyWatchers() {
    for (const timer of replyWatchers.values()) {
      clearInterval(timer);
    }
    replyWatchers.clear();
  }

  function currentWsState() {
    return (
      wsClient?.getState?.() || {
        state: "disconnected",
        lastError: null,
        lastConnectedAt: null,
        lastEventAt: null,
        eventCount: 0,
      }
    );
  }

  function worktreeEnabled() {
    return Boolean(hostCtx.plugins?.isEnabled("git-worktree"));
  }

  function resolveEffectiveTarget(input = {}) {
    const cfg = store.read().config;
    const saved = meetingStore.state.target || {};
    const host = String(
      input.targetHost || input.host || saved.host || lastContext.host || cfg.defaultHost || LOCAL_HOST,
    ).trim() || LOCAL_HOST;
    const cwd = String(
      input.targetCwd || input.cwd || saved.cwd || lastContext.cwd || cfg.defaultCwd || "",
    ).trim();
    const provider = VALID_PROVIDERS.includes(input.targetProvider)
      ? input.targetProvider
      : VALID_PROVIDERS.includes(saved.provider)
        ? saved.provider
        : VALID_PROVIDERS.includes(input.provider)
          ? input.provider
          : cfg.defaultProvider || "claude";
    const sessionKey = String(input.sessionKey ?? saved.sessionKey ?? "").trim();
    const sessionId = String(input.sessionId ?? saved.sessionId ?? "").trim();
    return { host, cwd, provider, sessionKey, sessionId };
  }

  function computeBadge() {
    const { meeting, entries, decisions } = meetingStore.state;
    const pendingDecisions = decisions.filter((d) => d.status === "running").length;
    return buildFeishuTopbarBadge({
      wsState: currentWsState(),
      meeting,
      entriesCount: entries.length,
      pendingDecisions,
    });
  }

  function renderPanel(context = {}, extra = {}) {
    const cfg = store.read().config;
    const ws = currentWsState();
    const { meeting, entries, decisions } = meetingStore.state;
    const target = resolveEffectiveTarget(context);
    const hasActiveMeeting = Boolean(meeting?.active && meeting?.meetingId);
    const wtReady = worktreeEnabled();

    const badges = [
      {
        label: `飞书 ${WS_STATE_LABELS[ws.state] || ws.state}`,
        tone: WS_STATE_TONES[ws.state] || "neutral",
      },
      hasActiveMeeting
        ? {
            label: `会议中 · ${meeting.topic || meeting.meetingNo || meeting.meetingId}`,
            tone: "accent",
          }
        : { label: "未加入会议", tone: "neutral" },
      {
        label: `默认 ${PROVIDER_LABELS[target.provider] || target.provider} · ${target.host}`,
        tone: target.sessionKey ? "success" : "neutral",
      },
      {
        label: `已记录 ${entries.length} 条讨论 · ${decisions.length} 条决策`,
        tone: "neutral",
      },
    ];

    const sections = [];

    // Section 1: Connection, meeting lifecycle & current target binding
    const controlItems = [
      {
        id: "feishu-connection",
        title: hasActiveMeeting
          ? `当前会议：${meeting.topic || meeting.meetingNo || meeting.meetingId}`
          : "飞书会议长连接就绪（未入会）",
        subtitle: hasActiveMeeting
          ? `会议号 ${meeting.meetingNo || "-"} · meeting_id ${meeting.meetingId}`
          : ws.lastError
            ? `最近错误：${ws.lastError}`
            : `区域 ${cfg.domain === "lark" ? "Lark 国际" : "飞书国内"} · 已收事件 ${ws.eventCount}`,
        badge: hasActiveMeeting ? "进行中" : WS_STATE_LABELS[ws.state] || ws.state,
        badgeTone: hasActiveMeeting ? "accent" : WS_STATE_TONES[ws.state] || "neutral",
        actions: [
          ...(hasActiveMeeting
            ? [
                { id: "sync-events", label: "补拉活动" },
                {
                  id: "leave-meeting",
                  label: "退出会议",
                  tone: "danger",
                  confirm: "确认让飞书机器人退出当前会议？",
                },
              ]
            : []),
          { id: "reconnect-ws", label: "重连 WS" },
          ...(entries.length || decisions.length
            ? [
                {
                  id: "clear-meeting",
                  label: "清空记录",
                  confirm: "确认清空本次会议的本地转写与决策缓存？",
                },
              ]
            : []),
        ],
      },
      {
        id: "feishu-target-binding",
        title: target.sessionKey
          ? `已绑定会话 · ${PROVIDER_LABELS[target.provider] || target.provider}`
          : `仓库绑定 · ${target.host}${target.cwd ? ` · ${target.cwd}` : "（未指定目录，请先绑定）"}`,
        subtitle: target.sessionKey
          ? `${target.host} · ${target.cwd || "(默认目录)"} · ${target.sessionKey}`
          : "首次提问会自动拉起所选 Agent 会话并持续复用；也可在任意会话内点击顶栏「飞书会议」一键绑定该会话",
        badge: target.sessionKey ? "多轮复用" : "待绑定会话",
        badgeTone: target.sessionKey ? "success" : "neutral",
        actions:
          context.key && context.key !== target.sessionKey
            ? [
                {
                  id: "bind-target",
                  label: "绑定当前会话",
                  tone: "accent",
                  input: {
                    targetHost: context.host || target.host,
                    targetCwd: context.cwd || target.cwd,
                    targetProvider: context.provider || target.provider,
                    sessionKey: context.key,
                    sessionId: context.sessionId || "",
                  },
                },
              ]
            : target.sessionKey
              ? [
                  {
                    id: "bind-target",
                    label: "解绑会话",
                    input: {
                      targetHost: target.host,
                      targetCwd: target.cwd,
                      targetProvider: target.provider,
                      sessionKey: "",
                      sessionId: "",
                    },
                  },
                ]
              : [],
      },
    ];
    sections.push({
      title: "会议连接与代码仓库绑定",
      items: controlItems,
    });

    // Section 2: Agent Decision Cards (newest first)
    const recentDecisions = [...decisions].reverse().slice(0, 8);
    sections.push({
      title: `实时决策与实现建议（${decisions.length}）`,
      emptyText: "尚未触发 Agent 决策；可通过下方表单一键分析当前讨论，或在飞书会议中喊出唤醒词。",
      items: recentDecisions.map((d) => ({
        id: d.id,
        title: d.question || "会议实时讨论决策分析",
        subtitle: `${PROVIDER_LABELS[d.provider] || d.provider} · ${d.host}${d.cwd ? ` · ${d.cwd}` : ""}${d.dispatchedBranch ? ` · 分支 ${d.dispatchedBranch}` : ""}`,
        badge:
          d.status === "running"
            ? "分析中"
            : d.dispatchedKey
              ? "已派发实现"
              : d.postedToMeeting
                ? "已发回飞书"
                : d.mode === "implement"
                  ? "实现模式"
                  : "顾问建议",
        badgeTone:
          d.status === "running"
            ? "accent"
            : d.dispatchedKey || d.postedToMeeting
              ? "success"
              : "neutral",
        meta: d.createdAt ? d.createdAt.slice(11, 19) : "",
        body:
          d.reply ||
          (d.status === "running"
            ? "Agent 正在结合代码仓库与会议讨论进行分析，稍后自动推送结果（也可点击「同步回复」立即拉取）…"
            : "（尚未读取到 Agent 文本回复）"),
        actions: [
          ...(d.sessionKey
            ? [
                {
                  id: "sync-reply",
                  label: "同步回复",
                  input: { decisionId: d.id },
                },
              ]
            : []),
          ...(hasActiveMeeting && d.reply
            ? [
                {
                  id: "send-meeting-message",
                  label: d.postedToMeeting ? "再次发到飞书" : "发回飞书会议",
                  input: { decisionId: d.id },
                },
              ]
            : []),
          ...(d.reply
            ? [
                {
                  id: "dispatch-implement",
                  label: wtReady ? "拍板并开分支实现" : "拍板并派发实现",
                  tone: "accent",
                  confirm: `确认按该决策结论派发给 ${PROVIDER_LABELS[d.provider] || d.provider} 动手实现？`,
                  input: {
                    decisionId: d.id,
                    targetHost: d.host || target.host,
                    targetCwd: d.cwd || target.cwd,
                    targetProvider: d.provider || target.provider,
                  },
                },
              ]
            : []),
        ],
      })),
    });

    // Section 3: Recent live transcript & chat feed (newest first)
    const recentEntries = [...entries].reverse().slice(0, 15);
    sections.push({
      title: `实时会议讨论流（最近 ${recentEntries.length} / 共 ${entries.length} 条）`,
      emptyText: hasActiveMeeting
        ? "机器人已入会，等待飞书推送实时字幕或会中聊天（请确认会议已开启字幕/AI 摘要）…"
        : "加入飞书会议后，实时字幕与会中聊天会通过 WebSocket 秒级推送到此处。",
      items: recentEntries.map((e) => ({
        id: e.id,
        title: e.speaker || "参会人",
        badge: e.kind === "chat" ? "聊天" : "字幕",
        badgeTone: e.kind === "chat" ? "accent" : "neutral",
        meta: e.timestamp ? e.timestamp.slice(11, 19) : "",
        body: e.text,
      })),
    });

    // Forms
    const forms = [];
    if (!hasActiveMeeting) {
      forms.push({
        id: "feishu-join-form",
        title: "拉飞书机器人加入会议",
        action: "join-meeting",
        submitLabel: "立即入会",
        fields: [
          {
            key: "meetingNo",
            label: "9 位飞书会议号",
            type: "text",
            required: true,
            placeholder: "例如 123 456 789",
          },
          {
            key: "password",
            label: "会议密码（可选）",
            type: "text",
            placeholder: "无密码留空",
          },
        ],
      });
    }

    forms.push({
      id: "feishu-ask-form",
      title: "触发 Agent 基于实时讨论出决策 / 讨论实现",
      action: "ask-agent",
      submitLabel: "发送给 Agent 分析",
      fields: [
        {
          key: "mode",
          label: "工作模式",
          type: "select",
          default: "advice",
          options: [
            { value: "advice", label: "只读顾问模式（查仓库代码与实验现状，给出决策建议）" },
            { value: "implement", label: "直接讨论实现模式（可结合代码进一步敲定并修改实现）" },
          ],
        },
        {
          key: "question",
          label: "聚焦问题或指令（可选，留空自动评估最新讨论）",
          type: "textarea",
          placeholder: "例如：结合当前仓库代码评估刚才讨论的两个缓存方案，给出推荐与改动清单",
        },
      ],
    });

    forms.push({
      id: "feishu-bind-form",
      title: "绑定 / 切换代码仓库与默认 Agent",
      action: "bind-target",
      submitLabel: "保存绑定",
      fields: [
        {
          key: "targetHost",
          label: "目标主机（@local 或 SSH 主机别名）",
          type: "text",
          default: target.host,
          placeholder: "@local",
          required: true,
        },
        {
          key: "targetCwd",
          label: "代码仓库路径",
          type: "text",
          default: target.cwd,
          placeholder: "例如 D:\\codespace\\my-repo 或 /home/user/repo",
          required: true,
        },
        {
          key: "targetProvider",
          label: "决策 Agent",
          type: "select",
          default: target.provider,
          options: VALID_PROVIDERS.map((p) => ({ value: p, label: PROVIDER_LABELS[p] })),
        },
      ],
    });

    if (hasActiveMeeting) {
      forms.push({
        id: "feishu-msg-form",
        title: "向飞书会议聊天窗发送消息",
        action: "send-meeting-message",
        submitLabel: "发送到会议聊天",
        fields: [
          {
            key: "text",
            label: "消息内容",
            type: "textarea",
            required: true,
            placeholder: "输入要通过机器人发到飞书会议聊天区的文本…",
          },
        ],
      });
    }

    return {
      resultType: "panel/v1",
      summary: hasActiveMeeting
        ? `已接入飞书会议「${meeting.topic || meeting.meetingNo}」 · 结合 ${target.host}${target.cwd ? ` (${path.basename(target.cwd)})` : ""} 实时决策`
        : "通过飞书长连接实时监听会议字幕与聊天，结合代码库让 Agent 辅助决策与派发实现",
      badges,
      ...(extra.notice ? { notice: extra.notice } : {}),
      sections,
      forms,
      data: {
        ws,
        meeting,
        target,
        entriesCount: entries.length,
        decisionsCount: decisions.length,
        ...(extra.data || {}),
      },
    };
  }

  function emitLiveUpdates(notice = null) {
    if (!started || !alive || !hostCtx.events) return;
    try {
      hostCtx.events.publish("badge", computeBadge());
      hostCtx.events.publishPanel(renderPanel(lastContext, notice ? { notice } : {}));
    } catch {
      /* ignore if plugin disposed during shutdown */
    }
  }

  async function syncDecisionReply(decisionId, { autoPost = false } = {}) {
    const decision = meetingStore.state.decisions.find((d) => d.id === decisionId);
    if (!decision || !decision.sessionKey) return decision || null;
    const read = await hostCtx.sessions?.read?.({
      key: decision.sessionKey,
      host: decision.host,
      provider: decision.provider,
      sessionId: decision.sessionId,
    });
    if (!read) return decision;
    const replyText = String(read.lastAssistantText || read.summary || "").trim();
    const isRunning = ["launching", "running", "working", "waiting_permission"].includes(
      read.status,
    );
    const nextStatus = isRunning ? "running" : "completed";
    const changed =
      replyText !== decision.reply ||
      nextStatus !== decision.status ||
      (read.sessionId && read.sessionId !== decision.sessionId);
    if (changed) {
      meetingStore.updateDecision(decision.id, {
        reply: replyText || decision.reply,
        status: nextStatus,
        ...(read.sessionId ? { sessionId: read.sessionId } : {}),
      });
    }
    if (
      autoPost &&
      !isRunning &&
      replyText &&
      !decision.postedToMeeting &&
      store.read().config.autoPostDecision === "true" &&
      meetingStore.state.meeting?.active &&
      meetingStore.state.meeting?.meetingId &&
      apiClient
    ) {
      try {
        const messageText = formatDecisionForFeishu({ ...decision, reply: replyText });
        meetingStore.recordSelfSentText(messageText);
        await apiClient.sendMeetingMessage({
          meetingId: meetingStore.state.meeting.meetingId,
          text: messageText,
        });
        meetingStore.updateDecision(decision.id, { postedToMeeting: true });
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    if (changed) {
      emitLiveUpdates();
    }
    return meetingStore.state.decisions.find((d) => d.id === decisionId) || decision;
  }

  function watchDecisionReply(decisionId) {
    if (replyWatchers.has(decisionId)) {
      clearInterval(replyWatchers.get(decisionId));
    }
    let polls = 0;
    const maxPolls = 60;
    const timer = setInterval(() => {
      polls++;
      if (!started || !alive || polls > maxPolls) {
        clearInterval(timer);
        replyWatchers.delete(decisionId);
        return;
      }
      void syncDecisionReply(decisionId, { autoPost: true })
        .then((updated) => {
          if (!updated || updated.status !== "running") {
            clearInterval(timer);
            replyWatchers.delete(decisionId);
          }
        })
        .catch(() => {});
    }, replyPollMs);
    timer.unref?.();
    replyWatchers.set(decisionId, timer);
  }

  async function triggerAgentDecision({
    question = "",
    mode = "advice",
    trigger = "manual",
    context = {},
  }) {
    const target = resolveEffectiveTarget(context);
    if (!target.cwd && !target.sessionKey) {
      throw new Error("请先绑定目标代码仓库路径（或在某个具体会话中打开「飞书会议」一键绑定）");
    }
    const coordSnap = hostCtx.coordinator?.snapshot?.() || null;
    const prompt = buildMeetingDecisionPrompt({
      meeting: meetingStore.state.meeting,
      entries: meetingStore.state.entries,
      question,
      mode: mode === "implement" ? "implement" : "advice",
      host: target.host,
      cwd: target.cwd,
      coordinatorSnapshot: coordSnap,
    });

    let boundKey = target.sessionKey;
    let boundSessionId = target.sessionId;
    let deliveryMode = "spawn";

    if (boundKey && hostCtx.sessions?.send) {
      try {
        const sent = await hostCtx.sessions.send({
          key: boundKey,
          host: target.host,
          provider: target.provider,
          sessionId: boundSessionId,
          cwd: target.cwd,
          prompt,
          deliveryMode: "steer",
          ...(mode === "advice" && target.provider === "claude" ? { permissionMode: "plan" } : {}),
        });
        boundKey = sent.key || boundKey;
        boundSessionId = sent.sessionId || boundSessionId;
        deliveryMode = sent.deliveryMode || "turn";
      } catch {
        // Fallback to spawning a new dedicated session if previous session cannot accept messages
        boundKey = "";
        boundSessionId = "";
      }
    }

    if (!boundKey) {
      if (!target.cwd) {
        throw new Error("当前绑定会话不可用，请指定代码仓库目录以创建新的会议决策会话");
      }
      const created = await hostCtx.sessions.spawn({
        host: target.host,
        provider: target.provider,
        cwd: target.cwd,
        prompt,
        permissionMode:
          mode === "advice"
            ? target.provider === "claude"
              ? "plan"
              : "default"
            : target.provider === "claude"
              ? "auto"
              : "default",
      });
      boundKey = created.key;
      boundSessionId = created.sessionId || "";
      deliveryMode = "spawn";
    }

    meetingStore.setTarget({
      host: target.host,
      cwd: target.cwd,
      provider: target.provider,
      sessionKey: boundKey,
      sessionId: boundSessionId,
    });

    const decision = meetingStore.addDecision({
      mode: mode === "implement" ? "implement" : "advice",
      trigger,
      question:
        String(question || "").trim() ||
        (mode === "implement" ? "结合实时讨论推进方案实现" : "评估当前实时讨论并给出决策建议"),
      host: target.host,
      cwd: target.cwd,
      provider: target.provider,
      sessionKey: boundKey,
      sessionId: boundSessionId,
      status: "running",
    });

    watchDecisionReply(decision.id);
    emitLiveUpdates({
      tone: "info",
      text: `已将实时讨论发送给 ${PROVIDER_LABELS[target.provider]}（${deliveryMode === "spawn" ? "新建会话" : `续接 ${deliveryMode}`}），分析完成后将自动刷新决策卡。`,
    });
    notify?.();
    return { decision, deliveryMode };
  }

  async function handleIncomingFeishuEvent(envelope) {
    if (!started || !alive) return;
    const normalized = normalizeFeishuEvent(envelope);
    const cfg = store.read().config;

    // 1. Auto-join when invited
    if (normalized.invite && cfg.autoJoinOnInvite === "true" && normalized.invite.meetingNo) {
      try {
        const joined = await apiClient.joinMeeting({
          meetingNo: normalized.invite.meetingNo,
          password: normalized.invite.password,
        });
        meetingStore.setMeeting({
          meetingId: joined.meetingId || normalized.invite.meetingId,
          meetingNo: joined.meetingNo,
          topic: joined.topic || normalized.invite.topic,
          active: true,
        });
        emitLiveUpdates({
          tone: "success",
          text: `收到会议邀请，飞书机器人已自动加入「${joined.topic || joined.meetingNo}」。`,
        });
        notify?.();
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        emitLiveUpdates({ tone: "warning", text: `自动入会失败：${lastError}` });
      }
      return;
    }

    // 2. Meeting ended
    if (normalized.endedMeetingId) {
      const cur = meetingStore.state.meeting;
      if (cur && (!cur.meetingId || cur.meetingId === normalized.endedMeetingId)) {
        meetingStore.setMeeting({ ...cur, active: false });
        emitLiveUpdates({ tone: "info", text: "飞书会议已结束，本地转写与决策记录已保留。" });
        notify?.();
      }
      return;
    }

    // 3. In-meeting subtitles & chat messages
    const added = meetingStore.appendEntries(normalized.items);
    if (!added.length) return;

    emitLiveUpdates();
    notify?.();

    // 4. Optional auto-trigger on wake keywords
    const mode = cfg.autoTriggerMode || "manual";
    if (mode === "manual") return;
    const keywords = parseWakeKeywords(cfg.wakeKeywords);
    const triggerItem = added.find(
      (entry) =>
        !meetingStore.isSelfSentText(entry.text) &&
        matchWakeTrigger(entry, { mode, keywords }),
    );
    if (!triggerItem) return;

    const now = Date.now();
    if (now - lastAutoTriggerAt < autoTriggerCooldownMs) return;
    const target = resolveEffectiveTarget(lastContext);
    if (!target.cwd && !target.sessionKey) return;

    lastAutoTriggerAt = now;
    try {
      await triggerAgentDecision({
        question: `${triggerItem.speaker}：${triggerItem.text}`,
        mode: "advice",
        trigger: triggerItem.kind === "chat" ? "feishu-chat" : "voice-keyword",
        context: lastContext,
      });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      emitLiveUpdates({ tone: "warning", text: `自动触发决策失败：${lastError}` });
    }
  }

  function stopClients() {
    clearReplyWatchers();
    wsClient?.stop?.();
    wsClient = null;
    apiClient = null;
  }

  function startClients() {
    stopClients();
    const stored = store.read();
    if (!started || !stored.enabled) return;
    const cfg = stored.config;
    apiClient = new FeishuApiClient({
      appId: cfg.appId,
      appSecret: cfg.appSecret,
      domain: cfg.domain,
      fetchImpl,
    });
    wsClient = new FeishuWsClient({
      apiClient,
      WebSocketImpl,
      onEvent: (evt) => handleIncomingFeishuEvent(evt),
      onStatusChange: (wsStatus) => {
        if (wsStatus.lastError) lastError = wsStatus.lastError;
        else if (wsStatus.state === "connected") lastError = null;
        emitLiveUpdates();
        notify?.();
      },
    });
    wsClient.start();
  }

  async function handleAction(action, input = {}) {
    if (input.host || input.cwd || input.key || input.provider) {
      lastContext = {
        host: String(input.host || lastContext.host || "").trim(),
        cwd: String(input.cwd || lastContext.cwd || "").trim(),
        provider: String(input.provider || lastContext.provider || "").trim(),
        key: String(input.key || lastContext.key || "").trim(),
        sessionId: String(input.sessionId || lastContext.sessionId || "").trim(),
      };
    }

    if (action === "status") {
      return {
        resultType: "json/v1",
        ws: currentWsState(),
        meeting: meetingStore.state.meeting,
        target: resolveEffectiveTarget(input),
        entriesCount: meetingStore.state.entries.length,
        decisionsCount: meetingStore.state.decisions.length,
        recentEntries: meetingStore.state.entries.slice(-10),
        recentDecisions: meetingStore.state.decisions.slice(-5),
      };
    }

    if (action === "inspect") {
      return renderPanel(input);
    }

    if (action === "reconnect-ws") {
      if (!wsClient) startClients();
      else wsClient.reconnect();
      return renderPanel(input, {
        notice: { tone: "info", text: "已发起飞书 WebSocket 长连接重连。" },
      });
    }

    if (action === "join-meeting") {
      if (!apiClient) throw new Error("飞书客户端尚未初始化，请确认插件已启用");
      const joined = await apiClient.joinMeeting({
        meetingNo: input.meetingNo,
        password: input.password || "",
      });
      meetingStore.setMeeting({
        meetingId: joined.meetingId,
        meetingNo: joined.meetingNo,
        topic: joined.topic,
        active: true,
      });
      const notice = {
        tone: "success",
        text: `飞书机器人已加入会议 ${joined.meetingNo}${joined.meetingId ? `（ID: ${joined.meetingId}）` : ""}。`,
      };
      emitLiveUpdates(notice);
      notify?.();
      return renderPanel(input, { notice, data: { joined } });
    }

    if (action === "leave-meeting") {
      const meetingId = String(input.meetingId || meetingStore.state.meeting?.meetingId || "").trim();
      if (!meetingId) throw new Error("当前没有已加入的飞书会议");
      await apiClient.leaveMeeting({ meetingId });
      meetingStore.setMeeting({
        ...(meetingStore.state.meeting || { meetingId }),
        active: false,
      });
      const notice = { tone: "info", text: "飞书机器人已退出会议。" };
      emitLiveUpdates(notice);
      notify?.();
      return renderPanel(input, { notice });
    }

    if (action === "sync-events") {
      const meetingId = String(input.meetingId || meetingStore.state.meeting?.meetingId || "").trim();
      if (!meetingId) throw new Error("当前没有已加入的飞书会议");
      const data = await apiClient.listMeetingEvents({
        meetingId,
        startTime: input.startTime || "",
        endTime: input.endTime || "",
        pageToken: input.pageToken || "",
        pageSize: input.pageSize || 50,
      });
      const normalized = normalizeFeishuEvent({ event: data });
      const added = meetingStore.appendEntries(normalized.items);
      const notice = {
        tone: "success",
        text: added.length ? `补拉成功，新增 ${added.length} 条会议活动记录。` : "已是最新，无新增会议记录。",
      };
      emitLiveUpdates(notice);
      return renderPanel(input, { notice, data: { addedCount: added.length } });
    }

    if (action === "bind-target") {
      const nextHost = String(input.targetHost || input.host || LOCAL_HOST).trim() || LOCAL_HOST;
      if (nextHost !== LOCAL_HOST && !SAFE_HOST_RE.test(nextHost)) {
        throw new Error("无效的目标主机别名");
      }
      const nextCwd = String(input.targetCwd ?? input.cwd ?? "").trim();
      const nextProvider = VALID_PROVIDERS.includes(input.targetProvider)
        ? input.targetProvider
        : resolveEffectiveTarget(input).provider;
      const nextKey = input.sessionKey !== undefined ? String(input.sessionKey).trim() : "";
      const nextSessionId = input.sessionId !== undefined ? String(input.sessionId).trim() : "";
      meetingStore.setTarget({
        host: nextHost,
        cwd: nextCwd,
        provider: nextProvider,
        sessionKey: nextKey,
        sessionId: nextSessionId,
      });
      const notice = {
        tone: "success",
        text: nextKey
          ? `已绑定会话 ${nextKey}（${PROVIDER_LABELS[nextProvider]} · ${nextHost}）。`
          : `已绑定仓库 ${nextHost}${nextCwd ? ` · ${nextCwd}` : ""}（默认 ${PROVIDER_LABELS[nextProvider]}）。`,
      };
      emitLiveUpdates(notice);
      return renderPanel(input, { notice });
    }

    if (action === "ask-agent") {
      const { decision, deliveryMode } = await triggerAgentDecision({
        question: input.question || "",
        mode: input.mode || "advice",
        trigger: "manual",
        context: input,
      });
      return renderPanel(input, {
        notice: {
          tone: "success",
          text: `已提交给 ${PROVIDER_LABELS[decision.provider]}（${deliveryMode === "spawn" ? "新建会话" : `续接 ${deliveryMode}`}），结果将自动推送到此面板。`,
        },
        data: { decision, deliveryMode },
      });
    }

    if (action === "sync-reply") {
      const id =
        String(input.decisionId || "").trim() ||
        meetingStore.state.decisions.at(-1)?.id ||
        "";
      if (!id) throw new Error("暂无可同步的决策记录");
      const updated = await syncDecisionReply(id, { autoPost: false });
      return renderPanel(input, {
        notice: {
          tone: updated?.reply ? "success" : "info",
          text: updated?.reply ? "已同步 Agent 最新回复。" : "Agent 仍在思考中，暂无新文本输出。",
        },
        data: { decision: updated },
      });
    }

    if (action === "dispatch-implement") {
      const decision = input.decisionId
        ? meetingStore.state.decisions.find((d) => d.id === input.decisionId) || null
        : meetingStore.state.decisions.at(-1) || null;
      const target = resolveEffectiveTarget({
        ...input,
        targetHost: input.targetHost || decision?.host,
        targetCwd: input.targetCwd || decision?.cwd,
        targetProvider: input.targetProvider || decision?.provider,
      });
      if (!target.cwd) {
        throw new Error("请先绑定目标代码仓库路径再派发实现任务");
      }

      let effectiveCwd = target.cwd;
      let branch = "";
      const wantsWorktree =
        input.useWorktree === true ||
        input.useWorktree === "true" ||
        (input.useWorktree === undefined &&
          store.read().config.useWorktreeForImplement === "true");
      if (wantsWorktree && worktreeEnabled()) {
        const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(4, 12);
        const prepared = await hostCtx.plugins.invoke("git-worktree", "prepare-session", {
          host: target.host,
          cwd: target.cwd,
          branch: `scope/meeting-${target.provider}-${stamp}`,
        });
        effectiveCwd = prepared.cwd || prepared.worktreePath || target.cwd;
        branch = prepared.branch || "";
      }

      const prompt = buildImplementDispatchPrompt({
        decision,
        meeting: meetingStore.state.meeting,
        entries: meetingStore.state.entries,
        extraNote: input.note || "",
      });
      const spawned = await hostCtx.sessions.spawn({
        host: target.host,
        provider: target.provider,
        cwd: effectiveCwd,
        prompt,
        permissionMode: target.provider === "claude" ? "auto" : "default",
      });
      if (decision) {
        meetingStore.updateDecision(decision.id, {
          dispatchedKey: spawned.key,
          dispatchedBranch: branch,
        });
      }
      const notice = {
        tone: "success",
        text: `已拍板派发给 ${PROVIDER_LABELS[target.provider]}（会话 ${spawned.key}）${branch ? `，独立分支 ${branch}` : ""}。`,
      };
      emitLiveUpdates(notice);
      notify?.();
      return renderPanel(input, { notice, data: { spawned, branch } });
    }

    if (action === "send-meeting-message") {
      const meetingId = String(input.meetingId || meetingStore.state.meeting?.meetingId || "").trim();
      if (!meetingId) throw new Error("当前没有已加入的飞书会议");
      let text = String(input.text || "").trim();
      let decision = null;
      if (!text && input.decisionId) {
        decision = meetingStore.state.decisions.find((d) => d.id === input.decisionId) || null;
        if (!decision?.reply) throw new Error("该决策暂无可发送的 Agent 回复内容");
        text = formatDecisionForFeishu(decision);
      }
      if (!text) throw new Error("请输入要发送到飞书会议的消息内容");
      meetingStore.recordSelfSentText(text);
      await apiClient.sendMeetingMessage({ meetingId, text });
      if (decision) {
        meetingStore.updateDecision(decision.id, { postedToMeeting: true });
      }
      const notice = { tone: "success", text: "已将内容发送到飞书会议聊天窗。" };
      emitLiveUpdates(notice);
      return renderPanel(input, { notice });
    }

    if (action === "clear-meeting") {
      clearReplyWatchers();
      meetingStore.clearMeetingData();
      const notice = { tone: "info", text: "已清空当前会议的本地转写与决策缓存。" };
      emitLiveUpdates(notice);
      return renderPanel(input, { notice });
    }

    throw new Error(`未知的飞书会议插件操作：${action}`);
  }

  const actionMeta = new Map(manifest.actions.map((a) => [a.id, a]));

  return {
    manifest,
    store,
    source: "builtin",
    busy: () => activeCount > 0,
    topbarBadge: () => (store.read().enabled ? computeBadge() : null),
    status: () => ({
      state: !store.read().enabled
        ? "disabled"
        : activeCount > 0
          ? "running"
          : lastError && currentWsState().state === "error"
            ? "error"
            : "idle",
      resultType: "panel/v1",
      result: {
        scannedAt: currentWsState().lastEventAt || currentWsState().lastConnectedAt || null,
        error: lastError || currentWsState().lastError || null,
      },
    }),
    configure() {
      lastError = null;
      alive = store.read().enabled;
      if (started && alive) {
        startClients();
      } else {
        stopClients();
      }
      notify?.();
    },
    start() {
      if (started) return;
      started = true;
      alive = store.read().enabled;
      if (alive) {
        startClients();
      }
    },
    stop() {
      started = false;
      alive = false;
      stopClients();
    },
    async invoke(action, input = {}) {
      if (!started) {
        throw Object.assign(new Error("插件服务尚未启动"), { statusCode: 409 });
      }
      const meta = actionMeta.get(action);
      const isParallel = meta?.concurrency === "parallel";
      if (!isParallel && serialRunning > 0) {
        throw Object.assign(new Error("正在执行飞书会议操作，请稍候"), { statusCode: 409 });
      }
      activeCount++;
      if (!isParallel) serialRunning++;
      try {
        const res = await handleAction(action, input);
        return res;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        activeCount--;
        if (!isParallel) serialRunning--;
      }
    },
  };
}
