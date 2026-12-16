"""MIME helpers: header extraction, text rendering, attachments, reply building."""

from __future__ import annotations

import email
import html
import email.policy
import re
from dataclasses import dataclass, field
from email.message import EmailMessage
from email.utils import formataddr, formatdate, getaddresses, make_msgid
from html.parser import HTMLParser
from pathlib import Path

MSGID_RE = re.compile(r"<[^<>\s]+>")


def parse(raw: bytes) -> EmailMessage:
    return email.message_from_bytes(raw, policy=email.policy.default)


def _header(msg, name: str) -> str:
    try:
        value = msg.get(name)
        return str(value).strip() if value is not None else ""
    except Exception:  # undecodable header
        return ""


def message_ids(value: str) -> list[str]:
    return MSGID_RE.findall(value or "")


@dataclass
class Summary:
    msg_from: str
    msg_to: str
    cc: str
    subject: str
    date: str
    message_id: str
    in_reply_to: str
    references: list[str]
    auto_submitted: str
    precedence: str

    @property
    def thread_id(self) -> str:
        """Root message id: first References entry, else In-Reply-To, else own id."""
        if self.references:
            return self.references[0]
        parents = message_ids(self.in_reply_to)
        if parents:
            return parents[0]
        return self.message_id


def summarize(msg) -> Summary:
    ids = message_ids(_header(msg, "Message-ID"))
    return Summary(
        msg_from=_header(msg, "From"),
        msg_to=_header(msg, "To"),
        cc=_header(msg, "Cc"),
        subject=_header(msg, "Subject"),
        date=_header(msg, "Date"),
        message_id=ids[0] if ids else "",
        in_reply_to=_header(msg, "In-Reply-To"),
        references=message_ids(_header(msg, "References")),
        auto_submitted=_header(msg, "Auto-Submitted").lower(),
        precedence=_header(msg, "Precedence").lower(),
    )


class _HTMLText(HTMLParser):
    BLOCK = {"p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "table"}
    SKIP = {"script", "style", "head", "title"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skip += 1
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP and self.skip:
            self.skip -= 1
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self.skip:
            self.parts.append(data)


def html_to_text(html: str) -> str:
    parser = _HTMLText()
    try:
        parser.feed(html)
        parser.close()
    except Exception:
        return re.sub(r"<[^>]+>", " ", html)
    text = "".join(parser.parts)
    text = re.sub(r"[ \t\r\f\v]+", " ", text)
    return re.sub(r"\n\s*\n+", "\n\n", text).strip()


@dataclass
class Attachment:
    filename: str
    content_type: str
    size: int
    payload: bytes = field(repr=False, default=b"")


def body_text(msg) -> str:
    part = msg.get_body(preferencelist=("plain", "html"))
    if part is None:
        return ""
    try:
        content = part.get_content()
    except Exception:
        payload = part.get_payload(decode=True) or b""
        content = payload.decode("utf-8", "replace")
    if part.get_content_type() == "text/html":
        content = html_to_text(content)
    return content.replace("\r\n", "\n").strip()


def attachments(msg) -> list[Attachment]:
    out = []
    for part in msg.iter_attachments():
        payload = part.get_payload(decode=True) or b""
        out.append(Attachment(
            filename=part.get_filename() or "attachment",
            content_type=part.get_content_type(),
            size=len(payload),
            payload=payload,
        ))
    return out


def safe_filename(name: str, fallback: str = "attachment") -> str:
    name = Path(name.replace("\\", "/")).name
    name = re.sub(r"[^\w.\-+ ()一-鿿]", "_", name).strip(" .")
    return (name or fallback)[:120]


def build_message(*, domain: str, mail_from: str, from_name: str, to: str, subject: str,
                  text: str, in_reply_to: str = "", references: list[str] | None = None) -> EmailMessage:
    msg = EmailMessage(policy=email.policy.SMTP)
    msg["From"] = formataddr((from_name, mail_from))
    msg["To"] = to
    msg["Subject"] = (subject or "(no subject)").strip()
    msg["Date"] = formatdate(localtime=True)
    msg["Message-ID"] = make_msgid(domain=domain)
    if in_reply_to:
        refs = [r for r in (references or []) if r != in_reply_to]
        refs = (refs[:1] + refs[1:][-18:]) + [in_reply_to]
        msg["In-Reply-To"] = in_reply_to
        msg["References"] = " ".join(refs)
    msg["X-Mailer"] = "scope-mail"
    body = text or ""
    msg.set_content(body, subtype="plain", charset="utf-8", cte="quoted-printable")
    paragraphs = [p.strip() for p in re.split(r"\r?\n\r?\n+", body.strip()) if p.strip()] or [body.strip()]
    html_blocks = "".join(
        f'<p style="margin:0 0 12px 0">{html.escape(p).replace(chr(10), "<br>")}</p>'
        for p in paragraphs
    )
    html_body = (
        '<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'
        "'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;"
        'font-size:15px;line-height:1.6;color:#222222;margin:0;padding:16px">'
        f"{html_blocks}</body></html>"
    )
    msg.add_alternative(html_body, subtype="html", charset="utf-8", cte="quoted-printable")
    return msg


def build_reply(*, domain: str, reply_from: str, reply_name: str, to: str, subject: str,
                parent_message_id: str, parent_references: list[str], text: str) -> EmailMessage:
    reply = EmailMessage(policy=email.policy.SMTP)
    reply["From"] = formataddr((reply_name, reply_from))
    reply["To"] = to
    subject = subject or "(no subject)"
    reply["Subject"] = subject if re.match(r"(?i)^re:", subject) else f"Re: {subject}"
    reply["Date"] = formatdate(localtime=True)
    reply["Message-ID"] = make_msgid(domain=domain)
    if parent_message_id:
        refs = [r for r in parent_references if r != parent_message_id]
        # Keep the thread root plus the most recent entries (Cloudflare caps References at 100).
        refs = (refs[:1] + refs[1:][-18:]) + [parent_message_id]
        reply["In-Reply-To"] = parent_message_id
        reply["References"] = " ".join(refs)
    reply["Auto-Submitted"] = "auto-replied"
    reply["X-Mailer"] = "scope-mail"
    reply.set_content(text or "(empty reply)", subtype="plain", charset="utf-8", cte="quoted-printable")
    return reply


def first_address(value: str) -> str:
    addrs = [a for _, a in getaddresses([value or ""]) if a]
    return addrs[0].lower() if addrs else ""
