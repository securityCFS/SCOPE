/**
 * Unified Claude Code / Anthropic error & risk-control classifier.
 * Shared across Node bridge (cli-command, native-models, conversations)
 * and React conversation UI (NativeErrorCard, NativeHistoryView, NativeLiveEvents).
 */

export const CLAUDE_ERROR_CODES = Object.freeze({
  RISK_CONTROL: "claude_risk_control",
  ACCOUNT_RESTRICTED: "claude_account_restricted",
  POLICY_REFUSAL: "claude_policy_refusal",
  AUTH_ERROR: "claude_auth_error",
  RATE_LIMIT: "claude_rate_limit",
  BILLING_ERROR: "claude_billing_error",
  CLASSIFIER_BLOCKED: "claude_classifier_blocked",
  OVERLOADED: "claude_overloaded",
  CONTEXT_LIMIT: "claude_context_limit",
  PERMISSION_REQUIRED: "permission_required",
  PERMISSION_MODE_UNAVAILABLE: "permission_mode_unavailable",
  EXECUTION_ERROR: "claude_execution_error",
});

export const FATAL_QUEUE_ERROR_CODES = new Set([
  CLAUDE_ERROR_CODES.RISK_CONTROL,
  CLAUDE_ERROR_CODES.ACCOUNT_RESTRICTED,
  CLAUDE_ERROR_CODES.POLICY_REFUSAL,
  CLAUDE_ERROR_CODES.AUTH_ERROR,
  CLAUDE_ERROR_CODES.RATE_LIMIT,
  CLAUDE_ERROR_CODES.BILLING_ERROR,
  CLAUDE_ERROR_CODES.OVERLOADED,
]);

function cleanString(value) {
  if (typeof value === "string") return value.trim();
  if (value == null) return "";
  if (typeof value === "object") {
    if (typeof value.message === "string") return value.message.trim();
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value).trim();
}

function normalizeResetEpoch(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const asNum = Number(value.trim());
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum > 1e12 ? Math.floor(asNum / 1000) : Math.floor(asNum);
    }
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed / 1000);
    }
  }
  return null;
}

export function formatResetTime(epochSeconds, locale = "zh-CN") {
  const normalized = normalizeResetEpoch(epochSeconds);
  if (!normalized) return "";
  const date = new Date(normalized * 1000);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(locale.startsWith("en") ? "en-US" : "zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
}

function extractHttpStatus(text) {
  if (!text) return null;
  const patterns = [
    /\bAPI\s+Error:\s*(\d{3})\b/i,
    /\bstatus(?:\s+code)?[\s:=]+(\d{3})\b/i,
    /\bHTTP(?:\/[\d.]+)?\s+(\d{3})\b/i,
    /(?:^|[\s{("'])(400|401|402|403|429|500|502|503|504|529)(?:\s+\{|\s+Forbidden\b|\s+Unauthorized\b|\s+Too Many Requests\b|\s+Overloaded\b)/i,
  ];
  for (const re of patterns) {
    const match = text.match(re);
    if (match) {
      const code = Number(match[1]);
      if (code >= 400 && code <= 599) return code;
    }
  }
  return null;
}

function extractStopCategory(stopDetails) {
  if (!stopDetails || typeof stopDetails !== "object") return "";
  const raw =
    stopDetails.category ||
    stopDetails.reason ||
    stopDetails.policy ||
    stopDetails.type ||
    "";
  return typeof raw === "string" && raw !== "refusal" ? raw.trim() : "";
}

function isClassifierDenial(denials, text) {
  if (Array.isArray(denials) && denials.length > 0) {
    const serialized = denials
      .map((item) => (typeof item === "string" ? item : JSON.stringify(item || {})))
      .join("\n");
    if (
      /classifier|auto[\s_-]*mode|judged\s+this\s+action\s+dangerous|safety\s+classifier|risk\s+classifier|built-in\s+claude\s+code\s+safety\s+check|safety\s+check/i.test(
        serialized,
      )
    ) {
      return true;
    }
  }
  return /blocked\s+by\s+(?:auto[\s_-]*mode\s+)?(?:safety\s+|risk\s+)?classifier|auto[\s_-]*mode\s+classifier|judged\s+this\s+action\s+dangerous|denied\s+by\s+(?:a\s+)?built-in\s+claude\s+code\s+safety\s+check|pretooluse(?::\w+)?\s+hook\s+error[^\n]*blocked/i.test(
    text,
  );
}

const CATALOG = {
  [CLAUDE_ERROR_CODES.ACCOUNT_RESTRICTED]: {
    severity: "danger",
    category: "account_restricted",
    retryable: false,
    badgeZh: "账号风控受限",
    badgeEn: "Account Restricted",
    titleZh: "Claude 账号或组织已被风控限制",
    titleEn: "Claude account or organization is restricted",
    guidanceZh:
      "Anthropic 已暂停或限制当前账号/组织的回复权限。请立即停止自动重试，前往 claude.ai 或 Anthropic Console 查看封禁、申诉或身份验证通知，再在「账号管理」核对登录状态。",
    guidanceEn:
      "Anthropic has restricted or suspended replies for this account or organization. Stop retrying automatically, check claude.ai or Anthropic Console for verification/appeal notices, and verify login status in Accounts.",
  },
  [CLAUDE_ERROR_CODES.RISK_CONTROL]: {
    severity: "danger",
    category: "risk_control",
    retryable: false,
    badgeZh: "风控拦截",
    badgeEn: "Risk Control",
    titleZh: "触发 Claude 风控或访问拦截",
    titleEn: "Blocked by Claude risk control or access guard",
    guidanceZh:
      "当前出口 IP、代理节点、所在地区或客户端请求被 Anthropic / WAF 拦截（常见于 403 Request not allowed 或质询页）。请勿高频重试，先检查对应主机的代理出口与地区配置，并确认网页端 claude.ai 访问正常。",
    guidanceEn:
      "The outbound IP, proxy node, region, or client session was blocked by Anthropic or a WAF (such as 403 Request not allowed or a challenge page). Avoid rapid retries; inspect the host proxy/egress region and confirm claude.ai works in a browser.",
  },
  [CLAUDE_ERROR_CODES.POLICY_REFUSAL]: {
    severity: "warning",
    category: "policy_refusal",
    retryable: false,
    badgeZh: "合规拒答",
    badgeEn: "Policy Refusal",
    titleZh: "触发 Claude 使用政策或安全分类器拒答",
    titleEn: "Refused by Claude Usage Policy or safety classifier",
    guidanceZh:
      "模型安全策略中止了本轮生成（包含 HTTP 200 的 stop_reason: refusal 或 Usage Policy 拦截，与账号余额无关）。请调整提示词表述、移出敏感上下文，或开启新会话重试。",
    guidanceEn:
      "The safety classifier halted this response (including HTTP 200 stop_reason: refusal or Usage Policy blocks; unrelated to billing). Rephrase the prompt, trim sensitive context, or start a fresh session.",
  },
  [CLAUDE_ERROR_CODES.AUTH_ERROR]: {
    severity: "danger",
    category: "auth",
    retryable: false,
    badgeZh: "认证失效",
    badgeEn: "Auth Failed",
    titleZh: "Claude 登录态失效或认证被拒",
    titleEn: "Claude authentication failed or expired",
    guidanceZh:
      "OAuth 登录已过期、凭据被撤销，或环境变量 ANTHROPIC_API_KEY 与订阅登录冲突。请在对应主机终端执行 claude auth login，或检查是否残留无效 API Key 环境变量。",
    guidanceEn:
      "The OAuth session expired, credentials were revoked, or an ANTHROPIC_API_KEY env var conflicts with subscription login. Run claude auth login on the host or clear stale API key env vars.",
  },
  [CLAUDE_ERROR_CODES.RATE_LIMIT]: {
    severity: "warning",
    category: "rate_limit",
    retryable: true,
    badgeZh: "配额/限流",
    badgeEn: "Rate Limited",
    titleZh: "触发 Claude 额度上限或频率限制",
    titleEn: "Claude usage cap or rate limit reached",
    guidanceZh:
      "当前 5 小时/周订阅窗口已用尽、未开启 Extra Usage，或短时并发请求过多。请在「账号管理」核对 /usage 重置时间，稍后再试或切换其他 Agent。",
    guidanceEn:
      "The 5h/weekly subscription window is exhausted, Extra Usage is disabled, or concurrency is too high. Check /usage reset time in Accounts, wait for reset, or switch agents.",
  },
  [CLAUDE_ERROR_CODES.BILLING_ERROR]: {
    severity: "danger",
    category: "billing",
    retryable: false,
    badgeZh: "订阅/余额",
    badgeEn: "Billing Error",
    titleZh: "Claude 订阅权限不足或余额耗尽",
    titleEn: "Claude subscription entitlement or balance issue",
    guidanceZh:
      "当前账号缺少有效 Claude Pro/Max 订阅、组织额度被禁用或 API 余额不足。请前往 claude.ai 或 Anthropic Console 账单页确认后再继续。",
    guidanceEn:
      "This account lacks an active Pro/Max subscription, org allocation is disabled, or API credits are depleted. Verify billing in claude.ai or Anthropic Console before retrying.",
  },
  [CLAUDE_ERROR_CODES.CLASSIFIER_BLOCKED]: {
    severity: "warning",
    category: "classifier",
    retryable: true,
    badgeZh: "安全分类器拦截",
    badgeEn: "Classifier Blocked",
    titleZh: "Claude Auto 模式安全分类器拦截了部分操作",
    titleEn: "Claude Auto mode safety classifier blocked an action",
    guidanceZh:
      "自动权限分类器判定某项工具调用存在风险并拒绝执行。可在下方将权限模式切为「默认审批」手动逐项批准，或改为「工作区编辑」后继续。",
    guidanceEn:
      "The Auto mode safety classifier deemed a tool call risky and blocked it. Switch permission mode to Default for manual approval or Workspace edits below, then continue.",
  },
  [CLAUDE_ERROR_CODES.OVERLOADED]: {
    severity: "warning",
    category: "overloaded",
    retryable: true,
    badgeZh: "服务过载",
    badgeEn: "Overloaded",
    titleZh: "Anthropic 服务端过载或临时不可用",
    titleEn: "Anthropic API is temporarily overloaded",
    guidanceZh:
      "这是 Anthropic 官方侧负载高峰（如 529 Overloaded / 503），并非本地风控封禁。请稍候片刻重试，或临时切换其他模型。",
    guidanceEn:
      "This is an upstream Anthropic capacity spike (such as 529 Overloaded / 503), not a local account restriction. Retry shortly or switch models temporarily.",
  },
  [CLAUDE_ERROR_CODES.CONTEXT_LIMIT]: {
    severity: "warning",
    category: "context_limit",
    retryable: false,
    badgeZh: "上下文超限",
    badgeEn: "Context Limit",
    titleZh: "输入上下文或单轮输出超出模型上限",
    titleEn: "Prompt or output exceeded model context window",
    guidanceZh:
      "当前会话历史或单轮工具输出过长。建议先发送 /compact 压缩历史上下文，或新建会话继续后续工作。",
    guidanceEn:
      "The conversation history or tool output exceeded the model context limit. Run /compact to summarize history or start a new session.",
  },
  [CLAUDE_ERROR_CODES.PERMISSION_REQUIRED]: {
    severity: "warning",
    category: "permission",
    retryable: true,
    badgeZh: "需要权限",
    badgeEn: "Permission Required",
    titleZh: "部分操作需要权限，尚未执行",
    titleEn: "Some actions require permission and did not run",
    guidanceZh:
      "上轮已结束。可在下方调整下一轮权限模式，再发送继续请求，不会自动重跑上一轮。",
    guidanceEn:
      "The turn ended without running blocked tools. Adjust the permission mode below and send a follow-up to continue.",
  },
  [CLAUDE_ERROR_CODES.PERMISSION_MODE_UNAVAILABLE]: {
    severity: "warning",
    category: "permission",
    retryable: true,
    badgeZh: "权限模式不可用",
    badgeEn: "Mode Unavailable",
    titleZh: "当前账号或 CLI 不支持所选权限模式",
    titleEn: "Selected permission mode is unavailable",
    guidanceZh:
      "请核对上一轮是否已执行部分操作，在下方切换为可用权限模式后再继续。",
    guidanceEn:
      "Verify whether partial edits occurred, then select a supported permission mode below before continuing.",
  },
  [CLAUDE_ERROR_CODES.EXECUTION_ERROR]: {
    severity: "danger",
    category: "execution",
    retryable: true,
    badgeZh: "执行异常",
    badgeEn: "Execution Error",
    titleZh: "Claude 本轮执行异常中断",
    titleEn: "Claude execution failed",
    guidanceZh:
      "请展开下方原始诊断查看详情；若为网络/TLS/代理错误，请检查对应主机的网络与启动代理配置。",
    guidanceEn:
      "Expand raw diagnostics below for details. For network, TLS, or proxy errors, inspect the host network and pre-launch proxy command.",
  },
};

export function describeClaudeErrorCode(code) {
  return CATALOG[code] || null;
}

/**
 * Classify a Claude Code / Anthropic error across stream-json, CLI stdout/stderr,
 * JSONL history, and /usage quota outputs.
 */
export function classifyClaudeError({
  message = "",
  rawError = "",
  errorCode = "",
  apiError = "",
  stopReason = "",
  stopDetails = null,
  subtype = "",
  permissionDenials = null,
  rateLimitInfo = null,
  stderr = "",
  stdout = "",
} = {}) {
  const parts = [
    cleanString(message),
    cleanString(rawError),
    cleanString(stderr),
    cleanString(stdout),
  ].filter(Boolean);
  const combined = parts.join("\n");
  const apiErr = cleanString(apiError).toLowerCase();
  const stop = cleanString(stopReason).toLowerCase();
  const sub = cleanString(subtype).toLowerCase();
  const explicitCode = cleanString(errorCode);
  const httpStatus = extractHttpStatus(combined);
  const stopCategory = extractStopCategory(stopDetails);
  const stopExplanation =
    stopDetails && typeof stopDetails === "object" && typeof stopDetails.explanation === "string"
      ? stopDetails.explanation.trim()
      : "";
  const resetAt =
    normalizeResetEpoch(rateLimitInfo?.resetsAt) ||
    normalizeResetEpoch(rateLimitInfo?.resets_at) ||
    null;

  let code = "";

  // 1. Honor explicit known errorCode when already classified upstream
  if (explicitCode && CATALOG[explicitCode]) {
    code = explicitCode;
  }

  // 2. Account / Organization Restriction (highest-priority risk control)
  if (
    !code &&
    /(?:your\s+account\s+(?:has\s+been\s+)?(?:disabled|suspended|banned|restricted|locked|terminated)|organization\s+(?:has\s+been\s+)?(?:disabled|suspended|banned)|account_on_hold|oauth_org_not_allowed|can'?t\s+receive\s+replies\s+from\s+claude|violated\s+our\s+(?:terms|acceptable\s+use)|verify\s+your\s+identity|identity\s+verification\s+required|account\s+is\s+(?:disabled|suspended|under\s+review))/i.test(
      combined,
    )
  ) {
    code = CLAUDE_ERROR_CODES.ACCOUNT_RESTRICTED;
  }

  // 3. Usage Policy / Safety Classifier Refusal (including HTTP 200 stop_reason: "refusal")
  if (
    !code &&
    (stop === "refusal" ||
      (stopDetails && typeof stopDetails === "object" && stopDetails.type === "refusal") ||
      /(?:violat(?:e|es|ing)\s+our\s+usage\s+policy|output\s+blocked\s+by\s+content\s+filtering|content\s+filtering\s+policy|unable\s+to\s+respond\s+to\s+this\s+request|usage_policy|stop_reason["':=\s]+refusal|blocked\s+by\s+(?:anthropic'?s?\s+)?(?:safety|safeguard|content\s+filter)|safety\s+filter\s+(?:blocked|triggered))/i.test(
        combined,
      ))
  ) {
    code = CLAUDE_ERROR_CODES.POLICY_REFUSAL;
  }

  // 4. Auto-mode safety classifier block
  if (!code && isClassifierDenial(permissionDenials, combined)) {
    code = CLAUDE_ERROR_CODES.CLASSIFIER_BLOCKED;
  }

  // 5. Billing / subscription entitlement errors (check before generic 403/400)
  if (
    !code &&
    (apiErr === "billing_error" ||
      httpStatus === 402 ||
      /(?:credit\s+balance\s+is\s+too\s+low|insufficient[_\s]+(?:quota|credits|balance)|billing[_\s]+error|active\s+(?:claude\s+)?(?:pro|max)\s+subscription\s+required|does\s+not\s+have\s+an\s+active\s+subscription|spend\s+limit\s+(?:reached|exceeded)|purchase\s+credits)/i.test(
        combined,
      ))
  ) {
    code = CLAUDE_ERROR_CODES.BILLING_ERROR;
  }

  // 6. Authentication / OAuth failure (401)
  if (
    !code &&
    (apiErr === "authentication_failed" ||
      httpStatus === 401 ||
      /(?:authentication_failed|authentication_error|invalid\s+bearer\s+token|oauth\s+token\s+(?:has\s+)?expired|invalid\s+x-api-key|not\s+logged\s+in|please\s+run\s+(?:`?\/login`?|`?claude\s+auth\s+login`?)|token\s+expired|unauthorized|failed\s+to\s+refresh\s+(?:oauth\s+)?token)/i.test(
        combined,
      ))
  ) {
    code = CLAUDE_ERROR_CODES.AUTH_ERROR;
  }

  // 7. Rate limit / Extra Usage / Quota cap (429 or primary rate_limit_event rejection without active overage)
  const primaryRateLimitRejected =
    rateLimitInfo?.status === "rejected" && !rateLimitInfo?.isUsingOverage;
  if (
    !code &&
    (apiErr === "rate_limit" ||
      httpStatus === 429 ||
      primaryRateLimitRejected ||
      /(?:rate_limit_error|rate[_\s]+limit(?:ed)?|too\s+many\s+requests|you'?ve\s+hit\s+your\s+limit|usage\s+limit\s+reached|extra\s+usage\s+(?:is\s+)?(?:required|not\s+enabled|disabled|limit)|overage\s+disabled|session\s+limit\s+reached|weekly\s+limit\s+reached)/i.test(
        combined,
      ))
  ) {
    code = CLAUDE_ERROR_CODES.RATE_LIMIT;
  }

  // 8. Risk control / IP / Region / WAF / 403 Forbidden / Request not allowed
  if (
    !code &&
    (httpStatus === 403 ||
      /(?:request\s+not\s+allowed|"type"\s*:\s*"forbidden"|permission_error|cf-mitigated|attention\s+required!\s*\|\s*cloudflare|just\s+a\s+moment\.\.\.|verify\s+you\s+are\s+human|unsupported\s+(?:country|region|location)|not\s+available\s+in\s+your\s+(?:country|region)|third[- ]party\s+(?:client|app|harness).*?(?:blocked|not\s+allowed)|security\s+verification|access\s+denied\s+by\s+(?:waf|policy|risk)|failed\s+to\s+fetch\s+user\s+roles.*403)/i.test(
        combined,
      ))
  ) {
    code = CLAUDE_ERROR_CODES.RISK_CONTROL;
  }

  // 9. Upstream Overloaded / 529 / 503
  if (
    !code &&
    (apiErr === "server_error" ||
      httpStatus === 529 ||
      httpStatus === 503 ||
      /(?:overloaded_error|repeated\s+529|api\s+error:\s*529|experiencing\s+high\s+load|service\s+unavailable|temporarily\s+overloaded)/i.test(
        combined,
      ))
  ) {
    code = CLAUDE_ERROR_CODES.OVERLOADED;
  }

  // 10. Context / max output tokens limit
  if (
    !code &&
    (apiErr === "max_output_tokens" ||
      stop === "model_context_window_exceeded" ||
      /(?:prompt\s+is\s+too\s+long|model_context_window_exceeded|maximum\s+context\s+length|context\s+window\s+exceeded|too\s+many\s+tokens)/i.test(
        combined,
      ))
  ) {
    code = CLAUDE_ERROR_CODES.CONTEXT_LIMIT;
  }

  // 11. Standard permission denials
  if (!code && Array.isArray(permissionDenials) && permissionDenials.length > 0) {
    code = CLAUDE_ERROR_CODES.PERMISSION_REQUIRED;
  }
  if (!code && /操作需要权限/.test(combined)) {
    code = CLAUDE_ERROR_CODES.PERMISSION_REQUIRED;
  }

  // 12. Fallback execution error
  if (!code) {
    code = CLAUDE_ERROR_CODES.EXECUTION_ERROR;
  }

  const meta = CATALOG[code] || CATALOG[CLAUDE_ERROR_CODES.EXECUTION_ERROR];
  let summaryZh = meta.titleZh;
  let summaryEn = meta.titleEn;

  if (code === CLAUDE_ERROR_CODES.RISK_CONTROL && httpStatus) {
    summaryZh = `${meta.titleZh} (HTTP ${httpStatus})`;
    summaryEn = `${meta.titleEn} (HTTP ${httpStatus})`;
  } else if (code === CLAUDE_ERROR_CODES.POLICY_REFUSAL && stopCategory) {
    summaryZh = `${meta.titleZh}（分类：${stopCategory}）`;
    summaryEn = `${meta.titleEn} (category: ${stopCategory})`;
  } else if (code === CLAUDE_ERROR_CODES.RATE_LIMIT && resetAt) {
    summaryZh = `${meta.titleZh}（预计重置：${formatResetTime(resetAt, "zh-CN")}）`;
    summaryEn = `${meta.titleEn} (resets ${formatResetTime(resetAt, "en-US")})`;
  } else if (code === CLAUDE_ERROR_CODES.EXECUTION_ERROR) {
    if (sub === "error_max_turns") {
      summaryZh = "Claude 达到单轮最大步数上限（error_max_turns）";
      summaryEn = "Claude reached max turns limit (error_max_turns)";
    } else if (sub === "error_max_budget_usd") {
      summaryZh = "Claude 达到单轮预算上限（error_max_budget_usd）";
      summaryEn = "Claude reached max budget limit (error_max_budget_usd)";
    } else if (/ERR_TLS_|UNABLE_TO_VERIFY|CERT_|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|proxy/i.test(combined)) {
      summaryZh = "Claude 连接 Anthropic 接口失败（网络/TLS/代理异常）";
      summaryEn = "Claude failed to reach Anthropic API (network/TLS/proxy error)";
    } else if (/\[ede_diagnostic\]/i.test(combined)) {
      summaryZh = "Claude 执行过程中断（error_during_execution）";
      summaryEn = "Claude interrupted during execution (error_during_execution)";
    }
  }

  const rawDetailParts = [];
  if (stopExplanation) rawDetailParts.push(`Refusal detail: ${stopExplanation}`);
  if (combined) rawDetailParts.push(combined);
  else if (sub) rawDetailParts.push(`subtype=${sub}`);
  else if (apiErr) rawDetailParts.push(`api_error=${apiErr}`);
  const rawDetail = rawDetailParts.join("\n").slice(0, 4000);

  return {
    code,
    severity: meta.severity,
    category: meta.category,
    fatalForQueue: FATAL_QUEUE_ERROR_CODES.has(code),
    httpStatus,
    retryable: meta.retryable,
    stopCategory,
    resetAt,
    badgeZh: meta.badgeZh,
    badgeEn: meta.badgeEn,
    titleZh: summaryZh,
    titleEn: summaryEn,
    guidanceZh: meta.guidanceZh,
    guidanceEn: meta.guidanceEn,
    rawDetail,
  };
}

/**
 * Returns true if the turn's assistant `text` is just duplicating the error message
 * so the UI can avoid rendering the same error twice.
 */
export function isDuplicateErrorText(turnText, turnError, errorDetail = "") {
  const txt = cleanString(turnText);
  if (!txt) return false;
  const err = cleanString(turnError);
  const detail = cleanString(errorDetail);
  if (err && (txt === err || err.includes(txt))) return true;
  if (detail && (txt === detail || detail.includes(txt))) return true;
  if (
    /^API\s+Error:\s*\d{3}\b/i.test(txt) ||
    /^(?:Request\s+not\s+allowed|Invalid\s+bearer\s+token|OAuth\s+token\s+has\s+expired|You'?ve\s+hit\s+your\s+limit)/i.test(
      txt,
    )
  ) {
    return Boolean(err || detail);
  }
  return false;
}
