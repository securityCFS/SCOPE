"""`xmail` command line: init, serve, inbox access, worker config rendering, diagnostics."""

from __future__ import annotations

import argparse
import json
import logging
import os
import secrets
import sys
import time
import urllib.error
import urllib.request
from email.message import EmailMessage
from email.utils import formataddr, formatdate, make_msgid
from pathlib import Path

from . import authn
from . import config as config_mod
from .core import Mailer
from .store import Store

PROJECT_ROOT = Path(__file__).resolve().parents[2]
EXAMPLE_CONFIG = PROJECT_ROOT / "deploy" / "config.example.toml"
DEFAULT_WRANGLER = PROJECT_ROOT / "worker" / "wrangler.toml"


def _write_private(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        fh.write(text)
    os.chmod(path, 0o600)


def _toml_list(values: list[str]) -> str:
    return "[" + ", ".join(json.dumps(v) for v in values) + "]"


def cmd_init(args) -> int:
    cfg_dir = config_mod.CONFIG_DIR
    cfg_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(cfg_dir, 0o700)
    if config_mod.CONFIG_PATH.exists():
        print(f"keep existing {config_mod.CONFIG_PATH}")
    else:
        text = EXAMPLE_CONFIG.read_text()
        owners = [o.strip().lower() for o in args.owner]
        backups = [b.strip().lower() for b in (args.backup if args.backup is not None else owners[:1])]
        text = text.replace("owners = []", f"owners = {_toml_list(owners)}", 1)
        text = text.replace("backup_forward = []", f"backup_forward = {_toml_list(backups)}", 1)
        _write_private(config_mod.CONFIG_PATH, text)
        print(f"wrote {config_mod.CONFIG_PATH}")

    current = config_mod.read_secrets()
    lines = []
    if config_mod.SECRETS_PATH.exists():
        lines = config_mod.SECRETS_PATH.read_text().rstrip("\n").splitlines()
    added = []
    for key in config_mod.SECRET_KEYS:
        if len(current.get(key, "")) < 32:
            current[key] = secrets.token_urlsafe(32)
            lines.append(f"{key}={current[key]}")
            added.append(key)
    if added or not config_mod.SECRETS_PATH.exists():
        header = [] if lines and lines[0].startswith("#") else [
            "# scope-mail secrets (0600). XMAIL_HOOK_SECRET / XMAIL_SEND_SECRET must match the",
            "# Worker secrets HOOK_SECRET / SEND_SECRET (`wrangler secret put`).",
        ]
        _write_private(config_mod.SECRETS_PATH, "\n".join(header + lines) + "\n")
        print(f"generated {', '.join(added) or 'nothing'} in {config_mod.SECRETS_PATH}")
    _write_private(config_mod.API_TOKEN_PATH, current["XMAIL_API_TOKEN"] + "\n")
    print(f"wrote {config_mod.API_TOKEN_PATH} (read by the SCOPE plugin)")
    return 0


def cmd_serve(args) -> int:
    from .server import serve
    serve(config_mod.load())
    return 0


def _mailer() -> Mailer:
    cfg = config_mod.load()
    store = Store(cfg.data_dir)
    store.init()
    return Mailer(cfg, store)


def cmd_list(args) -> int:
    mailer = _mailer()
    rows = mailer.store.list_messages(args.limit, args.query or "", args.direction or "")
    if args.json:
        print(json.dumps(rows, ensure_ascii=False, indent=2, default=str))
        return 0
    for m in rows:
        flag = "OUT" if m["direction"] == "out" else ("T" if m["trusted"] else " ")
        who = m["envelope_to"] if m["direction"] == "out" else m["msg_from"]
        print(f"{m['id']}  {flag:3} {m['received_at'][:16]}  {who[:38]:38}  {m['subject'][:60]}")
    return 0


def cmd_show(args) -> int:
    mailer = _mailer()
    if args.raw:
        m = mailer.store.get_message(args.id)
        if not m:
            print("not found", file=sys.stderr)
            return 1
        sys.stdout.buffer.write(mailer.read_raw(m))
        return 0
    m = mailer.message_detail(args.id)
    if not m:
        print("not found", file=sys.stderr)
        return 1
    if args.json:
        m.pop("path", None)
        print(json.dumps(m, ensure_ascii=False, indent=2, default=str))
        return 0
    print(f"From:    {m['msg_from']}\nTo:      {m['msg_to']}\nEnvelope:{m['envelope_from']} -> {m['envelope_to']}")
    print(f"Date:    {m['date']}\nSubject: {m['subject']}\nTrusted: {m['trusted']}  {m['auth'].get('reason', '')}")
    for a in m["attachments"]:
        print(f"Attach:  {a['filename']} ({a['content_type']}, {a['size']} B)")
    print("\n" + m["text"])
    return 0


def cmd_tasks(args) -> int:
    mailer = _mailer()
    for t in mailer.store.list_tasks(args.status or "", args.limit):
        print(f"{t['id']}  {t['status']:8} {t['created_at'][:16]}  {t['provider'] or '-':10} "
              f"{t['subject'][:50]}  {t['error'][:60]}")
    return 0


def cmd_approve(args) -> int:
    mailer = _mailer()
    if not mailer.store.transition(args.task, ("held", "failed"), "pending", error=""):
        print("only held or failed tasks can be approved", file=sys.stderr)
        return 1
    print(f"{args.task} -> pending (picked up by runner={mailer.cfg.runner})")
    return 0


def cmd_render_worker(args) -> int:
    cfg = config_mod.load()
    if not cfg.owners:
        print("trust.owners is empty; add your mailboxes first", file=sys.stderr)
        return 1
    out = Path(args.out)
    text = f"""# Generated by `xmail render-worker` from {config_mod.CONFIG_PATH}.
# Contains personal addresses: git-ignored, do not commit.
name = "{args.name}"
main = "src/index.js"
compatibility_date = "2026-11-01"
workers_dev = true

[observability]
enabled = true

[vars]
MAIL_DOMAIN = "{cfg.domain}"
HOOK_URL = "{cfg.hook_public_url}"
BACKUP_FORWARD_TO = "{','.join(cfg.backup_forward)}"
INBOUND_ALLOWLIST = "{','.join(cfg.inbound_allowlist)}"
ALLOWED_SENDERS = "{','.join(sorted({cfg.reply_from, *cfg.smtp_accounts.keys()}))}"
EXTERNAL_SENDERS = "{','.join(cfg.smtp_external_senders)}"
REPLY_ALLOWLIST = "{','.join(cfg.owners)}"
AGENT_LOCALPARTS = "{','.join(cfg.agent_addresses)}"

# Replies from agent@ may only go to owner mailboxes.
[[send_email]]
name = "MAILER"
allowed_destination_addresses = {_toml_list(cfg.owners)}
"""
    if cfg.smtp_external_senders:
        text += f"""
# External senders (Workers Paid arbitrary recipient mode), sender-pinned at platform layer.
[[send_email]]
name = "MAILER_EXTERNAL"
allowed_sender_addresses = {_toml_list(cfg.smtp_external_senders)}
"""
    out.write_text(text)
    print(f"wrote {out}")
    return 0


def _http(url: str, *, method: str = "GET", data: bytes | None = None, headers: dict | None = None,
          timeout: int = 10) -> tuple[int, str]:
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"User-Agent": "scope-mail-doctor/0.1", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read(2000).decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(2000).decode("utf-8", "replace")
    except Exception as exc:
        return 0, str(exc)


def _doh(name: str, rtype: str) -> list[str]:
    code, body = _http(f"https://cloudflare-dns.com/dns-query?name={name}&type={rtype}",
                       headers={"accept": "application/dns-json"})
    if code != 200:
        return [f"<lookup failed: {code}>"]
    return [a.get("data", "") for a in json.loads(body).get("Answer", [])]


def cmd_doctor(args) -> int:
    ok = True

    def report(good: bool, label: str, detail: str = "") -> None:
        nonlocal ok
        ok &= good
        print(f"[{'ok' if good else '!!'}] {label}{'  ' + detail if detail else ''}")

    try:
        cfg = config_mod.load()
        report(True, "config", str(config_mod.CONFIG_PATH))
    except Exception as exc:
        report(False, "config", str(exc))
        return 1
    for key in config_mod.SECRET_KEYS:
        report(len(cfg.secrets.get(key, "")) >= 32, f"secret {key}")
    report(bool(cfg.owners), "trust.owners", ", ".join(cfg.owners) or "empty")
    report(bool(cfg.send_url) and "CHANGE-ME" not in cfg.send_url, "worker.send_url", cfg.send_url)

    token = cfg.secrets.get("XMAIL_API_TOKEN", "")
    code, body = _http(f"http://{cfg.api_listen[0]}:{cfg.api_listen[1]}/v1/health",
                       headers={"Authorization": f"Bearer {token}"})
    report(code == 200, "local API", body.strip()[:200] if code == 200 else f"{code} {body[:120]}")

    mx = _doh(cfg.domain, "MX")
    report(any("mx.cloudflare.net" in r for r in mx), "MX -> Cloudflare Email Routing", ", ".join(mx) or "none")
    spf = [t for t in _doh(cfg.domain, "TXT") if "v=spf1" in t]
    report(any("_spf.mx.cloudflare.net" in t for t in spf), "SPF", ", ".join(spf) or "none")
    dmarc = _doh(f"_dmarc.{cfg.domain}", "TXT")
    report(any("v=DMARC1" in t for t in dmarc), "DMARC", ", ".join(dmarc) or "none (recommended)")

    if cfg.hook_public_url:
        # Unsigned POST must be rejected by the daemon itself -> proves tunnel + daemon path.
        code, body = _http(cfg.hook_public_url, method="POST", data=b"x",
                           headers={"Content-Type": "message/rfc822"})
        report(code == 401 and "bad-signature" in body, "tunnel -> hook", f"{code} {body.strip()[:100]}")
    if cfg.send_url and "CHANGE-ME" not in cfg.send_url:
        code, body = _http(cfg.send_url.rsplit("/v1/", 1)[0] + "/health")
        report(code == 200, "worker /health", f"{code} {body.strip()[:100]}")
    return 0 if ok else 1


def cmd_send(args) -> int:
    mailer = _mailer()
    text = args.text if args.text is not None else sys.stdin.read()
    try:
        res = mailer.send_mail(to=args.to, subject=args.subject, text=text)
    except (PermissionError, ValueError, RuntimeError) as exc:
        print(f"send error: {exc}", file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps({"sent": True, **res}, ensure_ascii=False))
    else:
        print(f"sent {res['id']} from {res['from']} to {res['to']}")
    return 0


def cmd_send_test(args) -> int:
    mailer = _mailer()
    cfg = mailer.cfg
    to = (args.to or (cfg.owners[0] if cfg.owners else "")).lower()
    if to not in cfg.owners:
        print("recipient must be one of trust.owners", file=sys.stderr)
        return 1
    msg = EmailMessage()
    msg["From"] = formataddr((cfg.reply_name, cfg.reply_from))
    msg["To"] = to
    msg["Subject"] = f"scope-mail test {time.strftime('%Y-%m-%d %H:%M:%S')}"
    msg["Date"] = formatdate(localtime=True)
    msg["Message-ID"] = make_msgid(domain=cfg.domain)
    msg.set_content("Outbound path works: VM -> Cloudflare Worker -> send_email binding.\n")
    mailer._post_to_worker(msg.as_bytes(), cfg.reply_from, to)
    print(f"sent to {to}")
    return 0


def cmd_sign(args) -> int:
    """Debug helper: sign a raw file and POST it to the local hook, as the Worker would."""
    cfg = config_mod.load()
    raw = Path(args.file).read_bytes()
    ts = str(int(time.time()))
    sig = authn.sign(cfg.secret("XMAIL_HOOK_SECRET"), ts, raw, args.mail_from, args.rcpt_to)
    url = args.url or f"http://{cfg.hook_listen[0]}:{cfg.hook_listen[1]}/v1/inbound"
    code, body = _http(url, method="POST", data=raw, headers={
        "Content-Type": "message/rfc822", "X-Xmail-Timestamp": ts, "X-Xmail-Signature": sig,
        "X-Xmail-Envelope-From": args.mail_from, "X-Xmail-Envelope-To": args.rcpt_to})
    print(code, body.strip())
    return 0 if code == 200 else 1


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="xmail", description="example.com personal mail gateway")
    parser.add_argument("-v", "--verbose", action="store_true")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("init", help="create config and secrets (idempotent)")
    p.add_argument("--owner", action="append", default=[], help="owner mailbox (repeatable)")
    p.add_argument("--backup", action="append", help="backup forward mailbox (default: first owner)")
    p.set_defaults(func=cmd_init)

    sub.add_parser("serve", help="run the daemon").set_defaults(func=cmd_serve)

    p = sub.add_parser("list", help="list messages")
    p.add_argument("-n", "--limit", type=int, default=20)
    p.add_argument("-q", "--query")
    p.add_argument("--direction", choices=["in", "out"])
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_list)

    p = sub.add_parser("show", help="show a message")
    p.add_argument("id")
    p.add_argument("--raw", action="store_true")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_show)

    p = sub.add_parser("tasks", help="list agent tasks")
    p.add_argument("--status", help="comma-separated: held,pending,claimed,running,done,failed")
    p.add_argument("-n", "--limit", type=int, default=50)
    p.set_defaults(func=cmd_tasks)

    p = sub.add_parser("approve", help="queue a held/failed task for execution")
    p.add_argument("task")
    p.set_defaults(func=cmd_approve)

    p = sub.add_parser("render-worker", help="write worker/wrangler.toml from config")
    p.add_argument("--out", default=str(DEFAULT_WRANGLER))
    p.add_argument("--name", default="scope-mail")
    p.set_defaults(func=cmd_render_worker)

    sub.add_parser("doctor", help="check config, DNS, tunnel and worker").set_defaults(func=cmd_doctor)

    p = sub.add_parser("send", help="send an email from agent@ to a trusted owner")
    p.add_argument("--to", help="recipient (must be in trust.owners; default: first owner)")
    p.add_argument("--subject", required=True, help="email subject")
    p.add_argument("--text", help="email body (reads stdin if omitted)")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_send)

    p = sub.add_parser("send-test", help="send a test mail to an owner through the Worker")
    p.add_argument("--to")
    p.set_defaults(func=cmd_send_test)

    p = sub.add_parser("sign-post", help="debug: sign a .eml and POST it to the hook")
    p.add_argument("file")
    p.add_argument("--mail-from", default="tester@example.com")
    p.add_argument("--rcpt-to", default="agent@example.com")
    p.add_argument("--url")
    p.set_defaults(func=cmd_sign)

    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    try:
        return args.func(args)
    except config_mod.ConfigError as exc:
        print(f"config error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
