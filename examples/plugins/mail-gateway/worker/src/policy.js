// Pure inbound/recipient policy helpers shared by the Worker and Node unit tests.

export function list(value) {
  return String(value || "")
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
}

export function baseLocalPart(address) {
  return String(address || "").trim().toLowerCase().split("@")[0].split("+")[0];
}

export function isInboundAllowed(to, allowlistValue) {
  const allowlist = list(allowlistValue);
  if (allowlist.length === 0) return true;
  return allowlist.includes(baseLocalPart(to));
}
