import os from "node:os";

/**
 * Outbound guard for federated peer requests.
 *
 * Everything this bridge forwards to a peer SCOPE (prompts, cwd, query
 * strings) is scanned before it leaves the machine. A hit blocks the request;
 * there is no per-request override. Operators widen or narrow the policy only
 * through the peer config file.
 */

const SECRET_PATTERNS = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["ssh public key", /\b(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-\S+)\s+AAAA/],
  ["github token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/],
  ["api key", /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/],
  ["aws key", /\bAKIA[0-9A-Z]{16}\b/],
  ["slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ["huggingface token", /\bhf_[A-Za-z0-9]{30,}/],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./],
  ["google api key", /\bAIza[0-9A-Za-z_-]{30,}/],
  ["tailscale key", /\btskey-[A-Za-z0-9-]+/],
  [
    "credential assignment",
    /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*[=:]\s*\S{6,}/i,
  ],
  ["email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
  ["ssh host key fingerprint", /SHA256:[A-Za-z0-9+/]{43}/],
];

const IPV4 = /(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3})(?![\d.])/g;
const ALWAYS_ALLOWED_IPS = new Set(["127.0.0.1", "0.0.0.0"]);

function isIpv4(value) {
  return value.split(".").every((part) => Number(part) <= 255);
}

/** Identifiers of this machine and account that must never reach a peer. */
export function localIdentifiers({
  hostname = os.hostname(),
  username = safeUsername(),
  homedir = os.homedir(),
  interfaces = os.networkInterfaces(),
} = {}) {
  const ids = new Set([hostname, username, homedir]);
  for (const list of Object.values(interfaces || {})) {
    for (const item of list || []) {
      if (!item?.internal && item?.address) ids.add(item.address);
    }
  }
  return [...ids].filter((value) => typeof value === "string" && value.length >= 3);
}

function safeUsername() {
  try {
    return os.userInfo().username;
  } catch {
    return "";
  }
}

function mask(value) {
  return `${String(value).slice(0, 3)}***`;
}

/**
 * Returns the list of reasons `text` must not be sent. Reasons never echo the
 * matched value in full so they are safe to log and show in the UI.
 */
export function scanOutbound(text, { denylist = [], allowIps = [], identifiers } = {}) {
  const source = String(text ?? "");
  if (!source) return [];
  const lower = source.toLowerCase();
  const hits = new Set();
  for (const ident of [...(identifiers ?? localIdentifiers()), ...denylist]) {
    const value = String(ident || "").trim();
    if (value.length >= 3 && lower.includes(value.toLowerCase())) {
      hits.add(`local identifier ${mask(value)}`);
    }
  }
  for (const [name, pattern] of SECRET_PATTERNS) {
    if (pattern.test(source)) hits.add(name);
  }
  const allowed = new Set([...ALWAYS_ALLOWED_IPS, ...allowIps]);
  for (const [, ip] of source.matchAll(IPV4)) {
    if (isIpv4(ip) && !allowed.has(ip)) hits.add(`ip address ${ip.split(".")[0]}.*.*.*`);
  }
  return [...hits].sort();
}

export class EgressBlockedError extends Error {
  constructor(reasons) {
    super(`出站内容包含敏感信息，已拦截：${reasons.join("；")}`);
    this.name = "EgressBlockedError";
    this.statusCode = 422;
    this.reasons = reasons;
  }
}

/** Throws EgressBlockedError when any string in `value` (deep) is sensitive. */
export function assertOutboundSafe(value, options = {}) {
  const reasons = scanOutbound(
    typeof value === "string" ? value : JSON.stringify(value ?? ""),
    options,
  );
  if (reasons.length) throw new EgressBlockedError(reasons);
}
