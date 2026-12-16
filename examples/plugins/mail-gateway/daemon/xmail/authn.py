"""Request signing (daemon <-> Worker) and sender authentication."""

from __future__ import annotations

import email
import email.policy
import hashlib
import hmac
import re
import time
from dataclasses import dataclass, field
from email.utils import getaddresses

SIG_VERSION = "v1"
MAX_SKEW_SECONDS = 300
CLOUDFLARE_AUTHSERV_ID = "mx.cloudflare.net"


def canonical(timestamp: str, body: bytes, mail_from: str, rcpt_to: str) -> bytes:
    """String covered by the HMAC. Must match worker/src/sig.js exactly."""
    digest = hashlib.sha256(body).hexdigest()
    return "\n".join([SIG_VERSION, timestamp, digest, mail_from.lower(), rcpt_to.lower()]).encode()


def sign(secret: str, timestamp: str, body: bytes, mail_from: str, rcpt_to: str) -> str:
    mac = hmac.new(secret.encode(), canonical(timestamp, body, mail_from, rcpt_to), hashlib.sha256)
    return f"{SIG_VERSION}={mac.hexdigest()}"


def verify(secret: str, signature: str, timestamp: str, body: bytes, mail_from: str, rcpt_to: str,
           now: float | None = None) -> bool:
    if not timestamp.isdigit():
        return False
    if abs((now if now is not None else time.time()) - int(timestamp)) > MAX_SKEW_SECONDS:
        return False
    expected = sign(secret, timestamp, body, mail_from, rcpt_to)
    return hmac.compare_digest(expected.encode(), (signature or "").encode())


# --- sender authentication -------------------------------------------------

@dataclass
class AuthResult:
    from_addr: str = ""
    from_domain: str = ""
    cloudflare: dict = field(default_factory=dict)  # parsed first Authentication-Results
    dkim_domain: str = ""  # d= of the aligned, locally verified signature
    checks: dict = field(default_factory=dict)  # check name -> bool
    owner: bool = False
    trusted: bool = False
    reason: str = ""

    def to_dict(self) -> dict:
        return {
            "from": self.from_addr,
            "cloudflare": self.cloudflare,
            "dkim_domain": self.dkim_domain,
            "checks": self.checks,
            "owner": self.owner,
            "trusted": self.trusted,
            "reason": self.reason,
        }


def single_from(msg) -> str:
    """Return the lone From address, or "" if missing or multi-valued."""
    values = msg.get_all("From") or []
    if len(values) != 1:
        return ""
    addrs = [a for _, a in getaddresses([str(values[0])]) if a]
    return addrs[0].lower() if len(addrs) == 1 else ""


def aligned(signing_domain: str, from_domain: str) -> bool:
    d = signing_domain.lower().strip(".")
    f = from_domain.lower().strip(".")
    if "." not in d:  # refuse bare TLD-like domains
        return False
    return f == d or f.endswith("." + d)


def parse_cloudflare_ar(msg) -> dict:
    """Parse the topmost Authentication-Results header (added by Cloudflare).

    Only the first field is considered: Cloudflare prepends its own, anything below
    it may have been supplied by the sender.
    """
    values = msg.get_all("Authentication-Results") or []
    if not values:
        return {}
    first = re.sub(r"\s+", " ", str(values[0]))
    authserv = first.split(";", 1)[0].strip().lower()
    if authserv != CLOUDFLARE_AUTHSERV_ID:
        return {"authserv_id": authserv}
    result = {"authserv_id": authserv}
    for method in ("dkim", "spf", "dmarc", "arc"):
        m = re.search(rf"(?:^|[;\s]){method}=([a-z]+)", first, re.I)
        if m:
            result[method] = m.group(1).lower()
    m = re.search(r"header\.from=([^\s;]+)", first, re.I)
    if m:
        result["header_from"] = m.group(1).lower().strip(".")
    return result


def _dkim_tags(value: str) -> dict:
    tags = {}
    for part in re.sub(r"\s+", "", value).split(";"):
        if "=" in part:
            k, _, v = part.partition("=")
            tags[k.lower()] = v
    return tags


def verify_dkim_aligned(raw: bytes, msg, from_domain: str, dnsfunc=None) -> str:
    """Return d= of the first DKIM signature that verifies and aligns with From, else ""."""
    try:
        import dkim  # dkimpy
    except ImportError:  # pragma: no cover - dependency is declared
        return ""
    for idx, value in enumerate(msg.get_all("DKIM-Signature") or []):
        d = _dkim_tags(str(value)).get("d", "")
        if not d or not aligned(d, from_domain):
            continue
        try:
            kwargs = {"dnsfunc": dnsfunc} if dnsfunc else {}
            if dkim.DKIM(raw).verify(idx=idx, **kwargs):
                return d.lower()
        except Exception:  # malformed signature, DNS failure, ...
            continue
    return ""


def authenticate(raw: bytes, owners: list[str], require: list[str], *, dkim_verifier=None) -> AuthResult:
    msg = email.message_from_bytes(raw, policy=email.policy.compat32)
    res = AuthResult()
    res.from_addr = single_from(msg)
    res.from_domain = res.from_addr.rpartition("@")[2]
    res.cloudflare = parse_cloudflare_ar(msg)
    res.owner = bool(res.from_addr) and res.from_addr in owners
    if not res.from_addr:
        res.reason = "missing or multiple From addresses"
        return res
    if not res.owner:
        res.reason = "sender is not an owner"
        return res

    if "cloudflare-dmarc" in require:
        cf = res.cloudflare
        res.checks["cloudflare-dmarc"] = (
            cf.get("authserv_id") == CLOUDFLARE_AUTHSERV_ID
            and cf.get("dmarc") == "pass"
            and cf.get("header_from") == res.from_domain
        )
    if "dkim" in require:
        res.dkim_domain = (dkim_verifier or verify_dkim_aligned)(raw, msg, res.from_domain)
        res.checks["dkim"] = bool(res.dkim_domain)

    failed = [name for name in require if not res.checks.get(name)]
    res.trusted = not failed
    res.reason = "" if res.trusted else "failed checks: " + ", ".join(failed)
    return res
