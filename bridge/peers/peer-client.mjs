/**
 * Minimal HTTP client for a peer SCOPE private gateway.
 *
 * Authentication is the gateway's own session cookie, obtained once from a
 * single-use login link and stored by the peer store. The bridge only ever
 * talks to `/scope-api/*` on the configured origin and never follows
 * redirects, so a compromised peer cannot bounce requests elsewhere.
 */

const GATEWAY_COOKIE = "scope_private";
const LOGIN_CODE_PARAM = "scope_login";
const API_PREFIX = "/scope-api";
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

export class PeerRequestError extends Error {
  constructor(message, { statusCode = 502, peerStatus = 0, authRequired = false } = {}) {
    super(message);
    this.name = "PeerRequestError";
    this.statusCode = statusCode;
    this.peerStatus = peerStatus;
    this.authRequired = authRequired;
  }
}

/** Extracts the gateway cookie value from Set-Cookie header lines. */
export function gatewayCookieFrom(setCookieLines) {
  for (const line of setCookieLines || []) {
    const first = String(line).split(";")[0];
    const eq = first.indexOf("=");
    if (eq > 0 && first.slice(0, eq).trim() === GATEWAY_COOKIE) {
      const value = first.slice(eq + 1).trim();
      if (value) return value;
    }
  }
  return "";
}

/**
 * Validates a single-use login link against the peer origin and returns the
 * request URL to consume it with (never logged or persisted).
 */
export function loginUrlFor(peer, link) {
  let url;
  try {
    url = new URL(String(link || ""));
  } catch {
    throw new PeerRequestError("登录链接无效", { statusCode: 400 });
  }
  if (url.origin !== peer.baseUrl) {
    throw new PeerRequestError(`登录链接必须属于 ${peer.baseUrl}`, { statusCode: 400 });
  }
  if (!url.searchParams.get(LOGIN_CODE_PARAM)) {
    throw new PeerRequestError("登录链接缺少一次性登录码", { statusCode: 400 });
  }
  return url;
}

async function readLimited(response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new PeerRequestError("对端响应超过大小限制");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

export function createPeerClient({ fetchImpl = globalThis.fetch } = {}) {
  async function login(peer, link, { timeoutMs = 20_000, headers: extraHeaders = {} } = {}) {
    const url = loginUrlFor(peer, link);
    let response;
    try {
      const hasExtra = extraHeaders && Object.keys(extraHeaders).length > 0;
      response = await fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        ...(hasExtra ? { headers: { ...extraHeaders } } : {}),
      });
    } catch (error) {
      throw new PeerRequestError(`无法连接 peer ${peer.id}：${error.message}`);
    }
    const cookie = gatewayCookieFrom(response.headers.getSetCookie?.() || []);
    await response.body?.cancel().catch(() => {});
    if (!cookie) {
      throw new PeerRequestError("登录失败：链接已使用、已过期，或对端不是 SCOPE 网关", {
        statusCode: 401,
        peerStatus: response.status,
      });
    }
    return cookie;
  }

  async function request(peer, cookie, method, apiPath, { query, body, headers: extraHeaders = {}, timeoutMs = 30_000 } = {}) {
    if (!apiPath.startsWith("/api/")) throw new Error(`非法 peer 路径：${apiPath}`);
    if (!cookie) {
      throw new PeerRequestError(`peer ${peer.id} 尚未登录`, { statusCode: 401, authRequired: true });
    }
    const url = new URL(`${API_PREFIX}${apiPath}`, peer.baseUrl);
    for (const [key, value] of Object.entries(query || {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          ...(extraHeaders || {}),
          Cookie: `${GATEWAY_COOKIE}=${cookie}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
      throw new PeerRequestError(
        timedOut ? `peer ${peer.id} 响应超时` : `无法连接 peer ${peer.id}：${error.message}`,
        { statusCode: 504 },
      );
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new PeerRequestError(`peer ${peer.id} 返回了重定向，已拒绝跟随`, {
        peerStatus: response.status,
      });
    }
    const text = await readLimited(response);
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { error: text.slice(0, 300) };
    }
    if (response.status === 401) {
      throw new PeerRequestError(`peer ${peer.id} 登录已失效，请用新的一次性链接重新登录`, {
        statusCode: 401,
        peerStatus: 401,
        authRequired: true,
      });
    }
    return { status: response.status, payload };
  }

  return { login, request };
}
