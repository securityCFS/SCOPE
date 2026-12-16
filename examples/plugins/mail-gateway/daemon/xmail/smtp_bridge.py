"""Loopback-only SMTP submission bridge forwarding RFC 822 mail through the Cloudflare Worker.

Supports standard AUTH PLAIN (1-step & 2-step) and AUTH LOGIN so both nodemailer (SCOPE)
and Python smtplib (chatbots / scripts) work natively without external SMTP credentials
or outbound port 25. Each SMTP account is strictly pinned to its own MAIL FROM address.
"""

from __future__ import annotations

import base64
import hmac
import logging
import re
import socketserver
from email.utils import formatdate, make_msgid

from .core import Mailer

log = logging.getLogger("xmail.smtp")

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
MAX_SMTP_BYTES = 5 * 1024 * 1024  # match Worker MAX_SEND_BYTES
MAX_LINE_BYTES = 65536
_ADDR_RE = re.compile(r"<([^<>\s]*)>|([^\s<>]+)")


def _extract_address(param: str) -> str:
    m = _ADDR_RE.search(param.strip())
    if not m:
        return ""
    addr = (m.group(1) if m.group(1) is not None else m.group(2)) or ""
    return addr.strip().lower()


def _ensure_rfc5322_headers(raw: bytes, *, domain: str) -> bytes:
    """Ensure Date and Message-ID headers exist without modifying MIME body bytes."""
    sep = b"\r\n\r\n" if b"\r\n\r\n" in raw else b"\n\n"
    if sep in raw:
        head, body = raw.split(sep, 1)
    else:
        head, body = raw, b""
    eol = b"\r\n" if sep == b"\r\n\r\n" else b"\n"
    lower_lines = [line.split(b":", 1)[0].strip().lower() for line in head.splitlines() if b":" in line]
    extra: list[bytes] = []
    if b"date" not in lower_lines:
        extra.append(f"Date: {formatdate(localtime=True)}".encode("ascii"))
    if b"message-id" not in lower_lines:
        extra.append(f"Message-ID: {make_msgid(domain=domain)}".encode("ascii"))
    if not extra:
        return raw if sep == b"\r\n\r\n" else raw.replace(b"\n", b"\r\n")
    new_raw = eol.join(extra) + eol + head + sep + body
    return new_raw if sep == b"\r\n\r\n" else new_raw.replace(b"\n", b"\r\n")


class _SmtpSessionHandler(socketserver.StreamRequestHandler):
    mailer: Mailer

    def _send(self, line: str) -> None:
        self.wfile.write((line + "\r\n").encode("ascii", "replace"))
        self.wfile.flush()

    def _readline(self) -> str | None:
        raw = self.rfile.readline(MAX_LINE_BYTES + 1)
        if not raw:
            return None
        if len(raw) > MAX_LINE_BYTES:
            raise ValueError("line too long")
        return raw.decode("utf-8", "replace").rstrip("\r\n")

    def _verify_credentials(self, user: str, password: str) -> str | None:
        norm = user.strip().lower()
        secret_key = self.mailer.cfg.smtp_accounts.get(norm)
        if not secret_key:
            return None
        expected = self.mailer.cfg.secrets.get(secret_key, "")
        if len(expected) < 16:
            return None
        if hmac.compare_digest(password.encode("utf-8"), expected.encode("utf-8")):
            return norm
        return None

    def _handle_auth(self, arg: str) -> str | None:
        parts = arg.strip().split(None, 1)
        if not parts:
            self._send("501 5.5.4 Missing AUTH mechanism")
            return None
        mech = parts[0].upper()
        rest = parts[1].strip() if len(parts) > 1 else ""

        if mech == "PLAIN":
            if not rest:
                self._send("334 ")
                rest = self._readline()
                if rest is None:
                    return None
                rest = rest.strip()
            try:
                decoded = base64.b64decode(rest.encode("ascii"), validate=True).decode("utf-8")
                fields = decoded.split("\x00")
                if len(fields) != 3:
                    raise ValueError("bad PLAIN payload")
                _, user, password = fields
            except Exception:
                self._send("501 5.5.4 Invalid AUTH PLAIN encoding")
                return None
            authed = self._verify_credentials(user, password)
            if not authed:
                log.warning("SMTP AUTH PLAIN failed for %r", user)
                self._send("535 5.7.8 Authentication credentials invalid")
                return None
            self._send("235 2.7.0 Authentication successful")
            return authed

        if mech == "LOGIN":
            if rest:
                user_b64 = rest
            else:
                self._send("334 VXNlcm5hbWU6")
                user_b64 = self._readline()
                if user_b64 is None:
                    return None
            self._send("334 UGFzc3dvcmQ6")
            pass_b64 = self._readline()
            if pass_b64 is None:
                return None
            try:
                user = base64.b64decode(user_b64.strip().encode("ascii"), validate=True).decode("utf-8")
                password = base64.b64decode(pass_b64.strip().encode("ascii"), validate=True).decode("utf-8")
            except Exception:
                self._send("501 5.5.4 Invalid AUTH LOGIN encoding")
                return None
            authed = self._verify_credentials(user, password)
            if not authed:
                log.warning("SMTP AUTH LOGIN failed for %r", user)
                self._send("535 5.7.8 Authentication credentials invalid")
                return None
            self._send("235 2.7.0 Authentication successful")
            return authed

        self._send("504 5.5.4 Unrecognized authentication type")
        return None

    def _read_data(self) -> bytes | None:
        chunks: list[bytes] = []
        total = 0
        while True:
            raw = self.rfile.readline(MAX_LINE_BYTES + 1)
            if not raw:
                return None
            if raw in (b".\r\n", b".\n"):
                break
            if raw.startswith(b".."):
                raw = raw[1:]
            if not raw.endswith(b"\r\n"):
                raw = raw.rstrip(b"\r\n") + b"\r\n"
            total += len(raw)
            if total > MAX_SMTP_BYTES:
                while True:
                    drain = self.rfile.readline(MAX_LINE_BYTES + 1)
                    if not drain or drain in (b".\r\n", b".\n"):
                        break
                raise OverflowError("message exceeds size limit")
            chunks.append(raw)
        return b"".join(chunks)

    def handle(self) -> None:
        self.connection.settimeout(30)
        self._send("220 scope-mail ESMTP ready")
        authed_user: str | None = None
        mail_from: str | None = None
        rcpt_to: list[str] = []

        while True:
            try:
                line = self._readline()
            except (TimeoutError, OSError, ValueError):
                break
            if line is None:
                break
            stripped = line.strip()
            if not stripped:
                self._send("500 5.5.2 Empty command")
                continue

            parts = stripped.split(None, 1)
            cmd = parts[0].upper()
            arg = parts[1] if len(parts) > 1 else ""

            if cmd == "EHLO":
                self._send("250-scope-mail")
                self._send(f"250-SIZE {MAX_SMTP_BYTES}")
                self._send("250-8BITMIME")
                self._send("250 AUTH PLAIN LOGIN")
            elif cmd == "HELO":
                self._send("250 scope-mail")
            elif cmd == "NOOP":
                self._send("250 2.0.0 Ok")
            elif cmd == "RSET":
                mail_from = None
                rcpt_to = []
                self._send("250 2.0.0 Ok")
            elif cmd == "QUIT":
                self._send("221 2.0.0 Bye")
                break
            elif cmd == "AUTH":
                res = self._handle_auth(arg)
                if res:
                    authed_user = res
            elif cmd == "MAIL":
                if not authed_user:
                    self._send("530 5.7.0 Authentication required")
                    continue
                if not arg.upper().startswith("FROM:"):
                    self._send("501 5.5.4 Syntax: MAIL FROM:<address>")
                    continue
                sender = _extract_address(arg[5:])
                if sender != authed_user:
                    log.warning("SMTP sender mismatch: authed=%s mail_from=%s", authed_user, sender)
                    self._send("553 5.7.1 Sender address rejected: not owned by authenticated user")
                    continue
                mail_from = sender
                rcpt_to = []
                self._send("250 2.1.0 Ok")
            elif cmd == "RCPT":
                if not authed_user:
                    self._send("530 5.7.0 Authentication required")
                    continue
                if not mail_from:
                    self._send("503 5.5.1 Need MAIL command first")
                    continue
                if not arg.upper().startswith("TO:"):
                    self._send("501 5.5.4 Syntax: RCPT TO:<address>")
                    continue
                rcpt = _extract_address(arg[3:])
                try:
                    self.mailer.resolve_outbound_recipient(rcpt, mail_from=mail_from)
                except PermissionError:
                    log.warning("SMTP recipient rejected: %r", rcpt)
                    self._send("550 5.7.1 Recipient address rejected: not in allowed destinations")
                    continue
                if rcpt not in rcpt_to:
                    rcpt_to.append(rcpt)
                self._send("250 2.1.5 Ok")
            elif cmd == "DATA":
                if not authed_user:
                    self._send("530 5.7.0 Authentication required")
                    continue
                if not mail_from or not rcpt_to:
                    self._send("503 5.5.1 Need MAIL and RCPT commands first")
                    continue
                self._send("354 End data with <CR><LF>.<CR><LF>")
                try:
                    raw = self._read_data()
                except OverflowError:
                    self._send("552 5.3.4 Message size exceeds fixed maximum")
                    mail_from = None
                    rcpt_to = []
                    continue
                except (TimeoutError, OSError):
                    break
                if raw is None:
                    break
                raw = _ensure_rfc5322_headers(raw, domain=self.mailer.cfg.domain)
                try:
                    ids = []
                    for recipient in rcpt_to:
                        res = self.mailer.send_raw(raw, mail_from=mail_from, rcpt_to=recipient)
                        ids.append(res["id"])
                    self._send(f"250 2.0.0 Ok: queued as {','.join(ids)}")
                except PermissionError as exc:
                    self._send(f"550 5.7.1 {str(exc)[:180]}")
                except Exception as exc:
                    log.exception("SMTP delivery failed from=%s to=%s", mail_from, rcpt_to)
                    self._send(f"451 4.3.0 Temporary delivery error: {str(exc)[:180]}")
                mail_from = None
                rcpt_to = []
            else:
                self._send("502 5.5.2 Command not implemented")


class ThreadingSMTPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


def make_smtp_server(addr: tuple[str, int], mailer: Mailer) -> ThreadingSMTPServer:
    host, _port = addr
    if host not in LOOPBACK_HOSTS:
        raise ValueError(f"SMTP bridge must bind to loopback only, got {host!r}")
    handler = type("_BoundSmtpHandler", (_SmtpSessionHandler,), {"mailer": mailer})
    return ThreadingSMTPServer(addr, handler)
