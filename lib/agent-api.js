/**
 * Agent model API configuration validation, key masking, and provider schemas.
 *
 * Covers Claude Code, Codex, and Antigravity / Gemini custom API keys,
 * third-party relay base URLs, default models, and extra environment variables.
 */

export const API_PROVIDERS = ["claude", "codex", "antigravity"];
export const CODEX_WIRE_APIS = ["responses", "chat"];
export const CLAUDE_AUTH_STYLES = ["api_key", "bearer"];

const SAFE_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const SAFE_ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const FORBIDDEN_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PWD",
  "OLDPWD",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "BASH_ENV",
  "ENV",
  "IFS",
  "SSH_AUTH_SOCK",
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "SSH_TTY",
]);

export const DEFAULT_PROVIDER_ENDPOINTS = {
  claude: "https://api.anthropic.com",
  codex: "https://api.openai.com/v1",
  antigravity: "https://generativelanguage.googleapis.com",
};

/** Mask a secret API key so plaintext secrets never travel over HTTP GET responses. */
export function maskApiKey(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "••••";
  if (s.length <= 14) return `${s.slice(0, 3)}••••${s.slice(-3)}`;
  return `${s.slice(0, 6)}••••${s.slice(-4)}`;
}

/** Validate an optional HTTP(S) base URL cleanly without whitespace or control chars. */
export function normalizeBaseUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/[\s\r\n\0'"]/.test(s)) {
    throw new Error("Base URL 不能包含空格、引号或换行符");
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error("Base URL 格式无效，请填写合法的 http:// 或 https:// 地址");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Base URL 仅支持 http:// 或 https:// 协议");
  }
  return s.replace(/\/+$/, "");
}

/** Validate a Codex custom model_provider table identifier. */
export function normalizeModelProviderId(raw, fallback = "scope_custom") {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  if (!s) return fallback;
  if (!SAFE_PROVIDER_ID_RE.test(s)) {
    throw new Error(
      "Provider ID 仅允许小写字母、数字、连字符和下划线（1–48 字符）",
    );
  }
  return s;
}

/** Validate and sanitize extra environment variable overrides. */
export function normalizeExtraEnv(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const clean = {};
  const entries = Object.entries(raw);
  if (entries.length > 24) {
    throw new Error("自定义环境变量最多支持 24 项");
  }
  for (const [rawKey, rawVal] of entries) {
    const key = String(rawKey || "").trim().toUpperCase();
    if (!key) continue;
    if (!SAFE_ENV_KEY_RE.test(key)) {
      throw new Error(`环境变量名不合法：${rawKey}（仅允许大写字母、数字与下划线）`);
    }
    if (FORBIDDEN_ENV_KEYS.has(key)) {
      throw new Error(`禁止覆盖系统安全环境变量：${key}`);
    }
    const val = String(rawVal ?? "").replace(/[\r\n\0]/g, "").trim();
    if (!val) continue;
    if (val.length > 4096) {
      throw new Error(`环境变量 ${key} 的值超过 4096 字符限制`);
    }
    clean[key] = val;
  }
  return clean;
}

/** Validate and normalize a provider API config save payload. */
export function normalizeAgentApiSavePayload(body = {}) {
  const provider = String(body.provider || "").trim().toLowerCase();
  if (!API_PROVIDERS.includes(provider)) {
    throw new Error(`不支持的 Agent 类型：${body.provider || "(空)"}`);
  }
  const enabled = Boolean(body.enabled);
  const baseUrl = normalizeBaseUrl(body.baseUrl || "");
  const model = String(body.model || "")
    .replace(/[\r\n\0]/g, "")
    .trim()
    .slice(0, 160);
  const apiKey =
    typeof body.apiKey === "string"
      ? body.apiKey.replace(/[\r\n\0]/g, "").trim().slice(0, 4096)
      : undefined;
  const clearApiKey = Boolean(body.clearApiKey);
  const authStyle = CLAUDE_AUTH_STYLES.includes(String(body.authStyle || ""))
    ? String(body.authStyle)
    : "api_key";
  const modelProviderId =
    provider === "codex"
      ? normalizeModelProviderId(body.modelProviderId || "", "scope_custom")
      : "";
  const wireApi =
    provider === "codex"
      ? CODEX_WIRE_APIS.includes(String(body.wireApi || ""))
        ? String(body.wireApi)
        : "responses"
      : "";
  const extraEnv = normalizeExtraEnv(body.extraEnv);
  return {
    provider,
    enabled,
    baseUrl,
    model,
    ...(apiKey !== undefined ? { apiKey } : {}),
    clearApiKey,
    authStyle,
    modelProviderId,
    wireApi,
    extraEnv,
  };
}

/** Return whether an env key name is considered secret and should be masked in read responses. */
export function isSecretEnvKey(key) {
  return /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH)/i.test(String(key || ""));
}
