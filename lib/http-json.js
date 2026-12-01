export class HttpJsonError extends Error {
  constructor(
    message,
    { status = 0, code = "invalid_json", authRequired = false } = {},
  ) {
    super(message);
    this.name = "HttpJsonError";
    this.status = status;
    this.code = code;
    this.authRequired = authRequired;
  }
}

export function classifyNonJsonResponse(
  response,
  rawText = "",
  fallbackError = "",
) {
  const status = Number(response?.status || 0);
  const url = String(response?.url || "");
  const contentType = String(
    response?.headers?.get?.("content-type") || "",
  ).toLowerCase();
  const trimmed = String(rawText || "").trim();
  const snippet = trimmed.slice(0, 4096);
  const looksLikeHtml =
    contentType.includes("text/html") ||
    /^<(?:!doctype|html|head|body|title|meta|script|div)\b/i.test(trimmed);
  const isAuthRedirect =
    status === 401 ||
    response?.type === "opaqueredirect" ||
    (Boolean(response?.redirected) &&
      /cloudflareaccess\.com|\/cdn-cgi\/access\/login|\/scope-auth/i.test(
        url,
      )) ||
    (looksLikeHtml &&
      /cloudflare\s+access|cdn-cgi\/access\/login|scope\s*私有访问|访问密钥/i.test(
        snippet,
      ));

  if (isAuthRedirect) {
    return new HttpJsonError("登录认证已过期，请刷新页面重新验证访问密钥", {
      status: status || 401,
      code: "auth_required",
      authRequired: true,
    });
  }
  if (status >= 500 && status <= 599) {
    const prefix = fallbackError ? `${fallbackError}：` : "";
    return new HttpJsonError(
      `${prefix}网关或代理暂时不可用（HTTP ${status}），请稍候重试`,
      { status, code: "gateway_unavailable" },
    );
  }
  const prefix = fallbackError ? `${fallbackError}：` : "";
  const statusHint = status ? `（HTTP ${status}）` : "";
  return new HttpJsonError(
    `${prefix}服务端返回了非 JSON 响应${statusHint}，请刷新页面或稍后重试`,
    { status, code: "invalid_json" },
  );
}

export async function readJsonResponse(response, fallbackError = "") {
  if (response?.status === 204) return null;
  const text = await response.text();
  const trimmed = text.trim();
  const contentType = String(
    response?.headers?.get?.("content-type") || "",
  ).toLowerCase();
  const looksLikeHtml =
    contentType.includes("text/html") ||
    /^<(?:!doctype|html|head|body|title|meta|script|div)\b/i.test(trimmed);
  if (trimmed && !looksLikeHtml) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall through to structured error classification.
    }
  }
  throw classifyNonJsonResponse(response, text, fallbackError);
}

export async function readJsonResponseSafe(response, fallback = {}) {
  if (response?.status === 204) return fallback;
  const text = await response.text().catch(() => "");
  const trimmed = text.trim();
  const contentType = String(
    response?.headers?.get?.("content-type") || "",
  ).toLowerCase();
  const looksLikeHtml =
    contentType.includes("text/html") ||
    /^<(?:!doctype|html|head|body|title|meta|script|div)\b/i.test(trimmed);
  if (trimmed && !looksLikeHtml) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall through.
    }
  }
  if (!response?.ok) {
    const err = classifyNonJsonResponse(response, text);
    return {
      ...(fallback && typeof fallback === "object" ? fallback : {}),
      error: err.message,
      code: err.code,
    };
  }
  return fallback;
}
