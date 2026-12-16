// HMAC request signing shared by the Worker and the VM daemon.
// Must stay byte-compatible with daemon/xmail/authn.py:canonical().

const enc = new TextEncoder();
export const SIG_VERSION = "v1";
export const MAX_SKEW_SECONDS = 300;

function hex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(bytes) {
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

export async function canonical(timestamp, body, mailFrom, rcptTo) {
  const digest = await sha256Hex(body);
  return [SIG_VERSION, timestamp, digest, mailFrom.toLowerCase(), rcptTo.toLowerCase()].join("\n");
}

async function hmacKey(secret) {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

export async function sign(secret, timestamp, body, mailFrom, rcptTo) {
  const key = await hmacKey(secret);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(await canonical(timestamp, body, mailFrom, rcptTo)));
  return `${SIG_VERSION}=${hex(mac)}`;
}

export async function verify(secret, signature, timestamp, body, mailFrom, rcptTo, nowSeconds = Date.now() / 1000) {
  if (!/^\d+$/.test(timestamp || "")) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_SKEW_SECONDS) return false;
  const match = /^v1=([0-9a-f]{64})$/.exec(signature || "");
  if (!match) return false;
  const mac = new Uint8Array(match[1].match(/../g).map((h) => parseInt(h, 16)));
  const key = await hmacKey(secret);
  // crypto.subtle.verify compares in constant time.
  return crypto.subtle.verify("HMAC", key, mac, enc.encode(await canonical(timestamp, body, mailFrom, rcptTo)));
}
