"use client";
import { useState } from "react";
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  KeyRound,
  ShieldAlert,
  ShieldBan,
  Zap,
} from "lucide-react";
import {
  classifyClaudeError,
  CLAUDE_ERROR_CODES,
} from "@/lib/claude-error";
import { useLocale } from "@/lib/i18n";

async function copyText(value: string) {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      /* fallback below */
    }
  }
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(textarea);
  return ok;
}

export function NativeErrorCard({
  provider,
  error,
  errorCode,
  errorDetail,
  stopReason,
  stopDetails,
  rateLimit,
  canContinue = false,
  onContinue,
  onAccounts,
}: {
  provider: string;
  error?: string | null;
  errorCode?: string | null;
  errorDetail?: string | null;
  stopReason?: string | null;
  stopDetails?: Record<string, unknown> | null;
  rateLimit?: Record<string, unknown> | null;
  canContinue?: boolean;
  onContinue?: (prompt: string) => void;
  onAccounts?: () => void;
}) {
  const { locale, tr } = useLocale();
  const [copied, setCopied] = useState(false);

  const isClaudeScoped =
    provider === "claude" || Boolean(errorCode?.startsWith("claude_"));

  if (!error && !errorCode && !errorDetail) return null;

  const isPermissionRequired =
    errorCode === CLAUDE_ERROR_CODES.PERMISSION_REQUIRED ||
    Boolean(error?.includes("操作需要权限"));

  if (!isClaudeScoped) {
    return (
      <div className="form-error native-error" role="alert">
        {error || errorDetail}
        {isPermissionRequired && onContinue && (
          <div className="native-permission-help">
            <p>
              {tr(
                "上轮已结束。可在下方调整下一轮权限，再发送继续请求，不会自动重跑上一轮。",
                "The previous turn ended. Adjust permission mode below and send a follow-up to continue.",
              )}
            </p>
            <button
              type="button"
              disabled={!canContinue}
              onClick={() =>
                onContinue(
                  "请继续上一轮未完成的工作，先确认已完成的步骤，避免重复操作。",
                )
              }
            >
              {tr("填入继续请求", "Insert continue prompt")}
            </button>
          </div>
        )}
      </div>
    );
  }

  const effectiveRateLimit =
    rateLimit &&
    rateLimit.status === "rejected" &&
    !rateLimit.isUsingOverage
      ? rateLimit
      : null;

  const info = classifyClaudeError({
    message: error || "",
    rawError: errorDetail || "",
    errorCode: errorCode || "",
    stopReason: stopReason || "",
    stopDetails: stopDetails || null,
    rateLimitInfo: effectiveRateLimit,
  });

  const isEn = locale.startsWith("en");
  const badge = isEn ? info.badgeEn : info.badgeZh;
  const title = isEn ? info.titleEn : info.titleZh;
  const guidance = isEn ? info.guidanceEn : info.guidanceZh;
  const rawDiagnostic = (errorDetail || error || info.rawDetail || "").trim();
  const showRawDetail = Boolean(
    rawDiagnostic &&
      rawDiagnostic !== title &&
      rawDiagnostic.length > 0,
  );
  const showAccountsAction =
    Boolean(onAccounts) &&
    [
      CLAUDE_ERROR_CODES.AUTH_ERROR,
      CLAUDE_ERROR_CODES.RATE_LIMIT,
      CLAUDE_ERROR_CODES.BILLING_ERROR,
      CLAUDE_ERROR_CODES.ACCOUNT_RESTRICTED,
      CLAUDE_ERROR_CODES.RISK_CONTROL,
    ].includes(info.code);
  const showContinueAction =
    Boolean(onContinue) &&
    (info.code === CLAUDE_ERROR_CODES.PERMISSION_REQUIRED ||
      info.code === CLAUDE_ERROR_CODES.CLASSIFIER_BLOCKED);

  const Icon =
    info.code === CLAUDE_ERROR_CODES.ACCOUNT_RESTRICTED ||
    info.code === CLAUDE_ERROR_CODES.RISK_CONTROL
      ? ShieldBan
      : info.code === CLAUDE_ERROR_CODES.POLICY_REFUSAL ||
          info.code === CLAUDE_ERROR_CODES.CLASSIFIER_BLOCKED
        ? ShieldAlert
        : info.code === CLAUDE_ERROR_CODES.RATE_LIMIT
          ? Clock
          : info.code === CLAUDE_ERROR_CODES.OVERLOADED
            ? Zap
            : AlertTriangle;

  return (
    <div
      className={`native-error-card is-${info.severity}`}
      data-error-code={info.code}
      role="alert"
    >
      <div className="native-error-head">
        <span className="native-error-badge">
          <Icon size={12} />
          {badge}
        </span>
        <strong className="native-error-title">{title}</strong>
      </div>
      <p className="native-error-guidance">{guidance}</p>
      {(showAccountsAction || showContinueAction || showRawDetail) && (
        <div className="native-error-actions">
          {showAccountsAction && onAccounts && (
            <button
              type="button"
              className="native-error-btn"
              onClick={onAccounts}
            >
              <KeyRound size={12} />
              {tr("查看账号与额度", "Accounts & Quota")}
            </button>
          )}
          {showContinueAction && onContinue && (
            <button
              type="button"
              className="native-error-btn"
              disabled={!canContinue}
              onClick={() =>
                onContinue(
                  "请继续上一轮未完成的工作，先确认已完成的步骤，避免重复操作。",
                )
              }
            >
              {tr("填入继续请求", "Insert continue prompt")}
            </button>
          )}
          {showRawDetail && (
            <button
              type="button"
              className="native-error-btn is-subtle"
              onClick={() => {
                const payload = `[${info.code}] ${title}\n${rawDiagnostic}`;
                void copyText(payload).then((ok) => {
                  if (!ok) return;
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1800);
                });
              }}
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied
                ? tr("已复制诊断", "Copied")
                : tr("复制诊断信息", "Copy diagnostics")}
            </button>
          )}
        </div>
      )}
      {showRawDetail && (
        <details className="native-error-raw">
          <summary>
            {tr("查看原始错误详情", "Raw diagnostic detail")}
            <code>{info.code}</code>
          </summary>
          <pre>{rawDiagnostic}</pre>
        </details>
      )}
    </div>
  );
}
