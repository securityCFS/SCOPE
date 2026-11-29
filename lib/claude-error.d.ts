export type ClaudeErrorCode =
  | "claude_risk_control"
  | "claude_account_restricted"
  | "claude_policy_refusal"
  | "claude_auth_error"
  | "claude_rate_limit"
  | "claude_billing_error"
  | "claude_classifier_blocked"
  | "claude_overloaded"
  | "claude_context_limit"
  | "permission_required"
  | "permission_mode_unavailable"
  | "claude_execution_error";

export type ClaudeErrorSeverity = "danger" | "warning";

export type ClaudeErrorClassification = {
  code: ClaudeErrorCode;
  severity: ClaudeErrorSeverity;
  category: string;
  fatalForQueue: boolean;
  httpStatus: number | null;
  retryable: boolean;
  stopCategory: string;
  resetAt: number | null;
  badgeZh: string;
  badgeEn: string;
  titleZh: string;
  titleEn: string;
  guidanceZh: string;
  guidanceEn: string;
  rawDetail: string;
};

export const CLAUDE_ERROR_CODES: Readonly<Record<string, ClaudeErrorCode>>;
export const FATAL_QUEUE_ERROR_CODES: Set<string>;

export function formatResetTime(
  epochSeconds: number | string | null | undefined,
  locale?: string,
): string;

export function describeClaudeErrorCode(code: string): {
  severity: ClaudeErrorSeverity;
  category: string;
  retryable: boolean;
  badgeZh: string;
  badgeEn: string;
  titleZh: string;
  titleEn: string;
  guidanceZh: string;
  guidanceEn: string;
} | null;

export function classifyClaudeError(input?: {
  message?: string | null;
  rawError?: string | null;
  errorCode?: string | null;
  apiError?: string | null;
  stopReason?: string | null;
  stopDetails?: Record<string, unknown> | null;
  subtype?: string | null;
  permissionDenials?: unknown[] | null;
  rateLimitInfo?: Record<string, unknown> | null;
  stderr?: string | null;
  stdout?: string | null;
}): ClaudeErrorClassification;

export function isDuplicateErrorText(
  turnText?: string | null,
  turnError?: string | null,
  errorDetail?: string | null,
): boolean;
