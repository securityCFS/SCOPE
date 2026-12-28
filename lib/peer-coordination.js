export const PEER_ACCESS_MODES = ["off", "peek", "ask"];
export const PEER_DELIVERY_MODES = ["queue", "steer"];
export const PEER_TIERS = ["same_cwd", "cross_cwd_running", "cross_host_running"];

export const DEFAULT_PEER_COORD_POLICY = Object.freeze({
  enabled: true,
  sameCwd: Object.freeze({
    mode: "ask",
    allowWake: true,
    recentActiveMinutes: 120,
  }),
  crossCwdRunning: Object.freeze({
    mode: "ask",
  }),
  crossHostRunning: Object.freeze({
    mode: "ask",
  }),
  defaultDelivery: "steer",
  maxBroadcastTargets: 5,
  maxHops: 2,
});

export function cloneDefaultPeerCoordPolicy() {
  return {
    enabled: DEFAULT_PEER_COORD_POLICY.enabled,
    sameCwd: { ...DEFAULT_PEER_COORD_POLICY.sameCwd },
    crossCwdRunning: { ...DEFAULT_PEER_COORD_POLICY.crossCwdRunning },
    crossHostRunning: { ...DEFAULT_PEER_COORD_POLICY.crossHostRunning },
    defaultDelivery: DEFAULT_PEER_COORD_POLICY.defaultDelivery,
    maxBroadcastTargets: DEFAULT_PEER_COORD_POLICY.maxBroadcastTargets,
    maxHops: DEFAULT_PEER_COORD_POLICY.maxHops,
  };
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function assertMode(value, fallback, strict, fieldName) {
  if (value === undefined) return fallback;
  if (typeof value === "string" && PEER_ACCESS_MODES.includes(value)) {
    return value;
  }
  if (strict) {
    throw new Error(`${fieldName} 无效，仅支持 off / peek / ask`);
  }
  return fallback;
}

export function normalizePeerCoordPolicy(raw, { strict = false } = {}) {
  const base = cloneDefaultPeerCoordPolicy();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    if (strict && raw !== undefined) {
      throw new Error("无效的跨会话协调权限配置");
    }
    return base;
  }

  const enabled =
    typeof raw.enabled === "boolean"
      ? raw.enabled
      : strict && raw.enabled !== undefined
        ? (() => {
            throw new Error("enabled 必须为布尔值");
          })()
        : base.enabled;

  const sameRaw = raw.sameCwd && typeof raw.sameCwd === "object" ? raw.sameCwd : {};
  const crossCwdRaw =
    raw.crossCwdRunning && typeof raw.crossCwdRunning === "object"
      ? raw.crossCwdRunning
      : {};
  const crossHostRaw =
    raw.crossHostRunning && typeof raw.crossHostRunning === "object"
      ? raw.crossHostRunning
      : {};

  const allowWake =
    typeof sameRaw.allowWake === "boolean"
      ? sameRaw.allowWake
      : strict && sameRaw.allowWake !== undefined
        ? (() => {
            throw new Error("sameCwd.allowWake 必须为布尔值");
          })()
        : base.sameCwd.allowWake;

  const defaultDelivery =
    raw.defaultDelivery === undefined
      ? base.defaultDelivery
      : PEER_DELIVERY_MODES.includes(raw.defaultDelivery)
        ? raw.defaultDelivery
        : strict
          ? (() => {
              throw new Error("defaultDelivery 无效，仅支持 queue / steer");
            })()
          : base.defaultDelivery;

  if (strict) {
    const mins = sameRaw.recentActiveMinutes;
    if (mins !== undefined && (!Number.isFinite(Number(mins)) || Number(mins) < 5 || Number(mins) > 1440)) {
      throw new Error("同路径近期活跃时间窗口需在 5–1440 分钟之间");
    }
    const maxB = raw.maxBroadcastTargets;
    if (maxB !== undefined && (!Number.isFinite(Number(maxB)) || Number(maxB) < 1 || Number(maxB) > 12)) {
      throw new Error("单次广播最大目标数需在 1–12 之间");
    }
    const maxH = raw.maxHops;
    if (maxH !== undefined && (!Number.isFinite(Number(maxH)) || Number(maxH) < 1 || Number(maxH) > 3)) {
      throw new Error("最大级联跳数需在 1–3 之间");
    }
  }

  return {
    enabled,
    sameCwd: {
      mode: assertMode(sameRaw.mode, base.sameCwd.mode, strict, "sameCwd.mode"),
      allowWake,
      recentActiveMinutes: clampInt(
        sameRaw.recentActiveMinutes,
        base.sameCwd.recentActiveMinutes,
        5,
        1440,
      ),
    },
    crossCwdRunning: {
      mode: assertMode(
        crossCwdRaw.mode,
        base.crossCwdRunning.mode,
        strict,
        "crossCwdRunning.mode",
      ),
    },
    crossHostRunning: {
      mode: assertMode(
        crossHostRaw.mode,
        base.crossHostRunning.mode,
        strict,
        "crossHostRunning.mode",
      ),
    },
    defaultDelivery,
    maxBroadcastTargets: clampInt(
      raw.maxBroadcastTargets,
      base.maxBroadcastTargets,
      1,
      12,
    ),
    maxHops: clampInt(raw.maxHops, base.maxHops, 1, 3),
  };
}

export function normalizeCwdPath(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  // Strip Windows extended path prefix `\\?\`
  if (s.startsWith("\\\\?\\")) s = s.slice(4);
  s = s.replace(/\\/g, "/");
  // Normalize Windows drive letter casing (C:/foo == c:/foo)
  if (/^[A-Za-z]:\//.test(s)) {
    s = s[0].toLowerCase() + s.slice(1);
  }
  while (s.length > 1 && s.endsWith("/") && !/^[a-z]:\/$/i.test(s)) {
    s = s.slice(0, -1);
  }
  return s;
}

export function isSameCwd(a, b) {
  const na = normalizeCwdPath(a);
  const nb = normalizeCwdPath(b);
  return Boolean(na && nb && na === nb);
}

export function isSameSessionIdentity(a, b) {
  if (!a || !b) return false;
  if (a.key && b.key && a.key === b.key) return true;
  if (
    a.sessionId &&
    b.sessionId &&
    a.host === b.host &&
    a.provider === b.provider &&
    a.sessionId === b.sessionId
  ) {
    return true;
  }
  return false;
}

/**
 * Evaluate whether `candidate` is visible/accessible to `caller` under `policy`,
 * returning tier classification and effective permissions (`canPeek`, `canAsk`, `canWake`).
 */
export function classifyPeerTier(caller, candidate, rawPolicy, nowMs = Date.now()) {
  const policy = normalizePeerCoordPolicy(rawPolicy);
  if (!policy.enabled) return null;
  if (!candidate || candidate.archived || candidate.isSubagent) return null;
  if (isSameSessionIdentity(caller, candidate)) return null;

  const callerHost = String(caller?.host || "@local").trim() || "@local";
  const candHost = String(candidate.host || "@local").trim() || "@local";
  const sameHost = callerHost === candHost;
  const sameDir = sameHost && isSameCwd(caller?.cwd, candidate.cwd);
  const isRunning = Boolean(candidate.running);
  const isResident = Boolean(candidate.resident);
  const isLockedExternally = Boolean(
    candidate.externalLocked || candidate.remoteScopeActive,
  );
  const isPeerFederated = candHost.startsWith("peer:");

  if (sameDir) {
    const mode = policy.sameCwd.mode;
    if (mode === "off") return null;
    const recentWindowMs = policy.sameCwd.recentActiveMinutes * 60_000;
    const updatedAt = Number(candidate.updatedAt) || 0;
    const isRecent = updatedAt > 0 && nowMs - updatedAt <= recentWindowMs;
    if (!isRunning && !isResident && !isRecent) return null;

    const canPeek = true;
    const canWake = Boolean(
      mode === "ask" &&
        policy.sameCwd.allowWake &&
        !isRunning &&
        !isLockedExternally &&
        !isPeerFederated,
    );
    const canAsk = Boolean(
      mode === "ask" &&
        !isLockedExternally &&
        !isPeerFederated &&
        (isRunning || canWake),
    );
    return {
      tier: "same_cwd",
      tierMode: mode,
      liveness: isRunning ? "running" : isResident ? "resident" : "recent_idle",
      canPeek,
      canAsk,
      canWake,
      askBlockedReason: canAsk
        ? ""
        : mode !== "ask"
          ? "policy_peek_only"
          : isLockedExternally
            ? candidate.externalLocked
              ? "locked_by_external_terminal"
              : "active_on_other_scope"
            : isPeerFederated
              ? "peer_federation_readonly"
              : !policy.sameCwd.allowWake
                ? "wake_disabled"
                : "not_askable",
    };
  }

  if (sameHost) {
    const mode = policy.crossCwdRunning.mode;
    if (mode === "off" || !isRunning) return null;
    const canAsk = Boolean(
      mode === "ask" && !isLockedExternally && !isPeerFederated,
    );
    return {
      tier: "cross_cwd_running",
      tierMode: mode,
      liveness: "running",
      canPeek: true,
      canAsk,
      canWake: false,
      askBlockedReason: canAsk
        ? ""
        : mode !== "ask"
          ? "policy_peek_only"
          : isLockedExternally
            ? candidate.externalLocked
              ? "locked_by_external_terminal"
              : "active_on_other_scope"
            : "peer_federation_readonly",
    };
  }

  // Different host: running/alive only
  const mode = policy.crossHostRunning.mode;
  if (mode === "off" || !isRunning) return null;
  const canAsk = Boolean(
    mode === "ask" && !isLockedExternally && !isPeerFederated,
  );
  return {
    tier: "cross_host_running",
    tierMode: mode,
    liveness: "running",
    canPeek: true,
    canAsk,
    canWake: false,
    askBlockedReason: canAsk
      ? ""
      : mode !== "ask"
        ? "policy_peek_only"
        : isLockedExternally
          ? candidate.externalLocked
            ? "locked_by_external_terminal"
            : "active_on_other_scope"
          : "peer_federation_readonly",
  };
}

const PROVIDER_DISPLAY = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};

const PEER_INQUIRY_HEADER_RE =
  /^\[SCOPE 跨会话协调询问\s*·\s*inquiryId=([a-zA-Z0-9_-]+)(?:\s*·\s*hop=(\d+)\/(\d+))?\]\r?\n/;

/** Build the structured prompt delivered into a target peer session. */
export function formatPeerInquiryEnvelope({
  inquiryId,
  hop = 1,
  maxHops = 2,
  callerProvider = "",
  callerHost = "@local",
  callerCwd = "",
  callerTitle = "",
  question = "",
}) {
  const provLabel = PROVIDER_DISPLAY[callerProvider] || callerProvider || "Agent";
  const fromParts = [callerTitle || provLabel, callerHost, callerCwd].filter(Boolean);
  return [
    `[SCOPE 跨会话协调询问 · inquiryId=${inquiryId} · hop=${hop}/${maxHops}]`,
    `发起方：${provLabel}（${fromParts.join(" · ")}）`,
    `协调说明：这是来自同工作台其他活体 Agent 的内部信息核对，请仅基于你的当前上下文简短、准确回答以下问题（勿修改代码或执行无关操作）。如已加载 \`peer_reply\` 工具，请优先调用 \`peer_reply(inquiryId="${inquiryId}", answer="...")\` 即时回传；也可直接用简短文本作答。`,
    "",
    "问题：",
    String(question || "").trim(),
  ].join("\n");
}

/** Parse a peer inquiry envelope so conversation UIs render it as a compact interaction card. */
export function parsePeerInquiryEnvelope(rawText) {
  if (typeof rawText !== "string") return null;
  const trimmed = rawText.trim();
  const headerMatch = PEER_INQUIRY_HEADER_RE.exec(trimmed);
  if (!headerMatch) return null;
  const inquiryId = headerMatch[1];
  const hop = headerMatch[2] ? Number(headerMatch[2]) : 1;
  const maxHops = headerMatch[3] ? Number(headerMatch[3]) : 2;
  const rest = trimmed.slice(headerMatch[0].length);
  const fromMatch = /^发起方：([^\r\n]+)/m.exec(rest);
  const fromLabel = fromMatch ? fromMatch[1].trim() : "Peer Agent";
  const qMarker = "\n问题：\n";
  const qIdx = rest.indexOf(qMarker);
  const question =
    qIdx >= 0
      ? rest.slice(qIdx + qMarker.length).trim()
      : rest.replace(/^发起方：[^\r\n]*\r?\n?/, "").replace(/^协调说明：[^\r\n]*\r?\n?/, "").trim();
  const preview =
    question
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) || "";
  return {
    inquiryId,
    hop,
    maxHops,
    fromLabel,
    question,
    preview: preview.slice(0, 140),
  };
}

/** Recognize MCP tool names belonging to peer coordination. */
export function peerCoordToolAction(toolName) {
  const raw = String(toolName || "").trim();
  if (!raw) return null;
  const norm = raw
    .replace(/^Run\s+/i, "")
    .replace(/^(?:mcp__)?scope[-_]subagent(?:__|[:./])/i, "")
    .toLowerCase();
  if (norm === "peer_list") return "list";
  if (norm === "peer_peek") return "peek";
  if (norm === "peer_ask") return "ask";
  if (norm === "peer_reply") return "reply";
  return null;
}
