"""HTTP listeners: the inbound hook (tunnel-facing) and the local API (CLI / SCOPE plugin)."""

from __future__ import annotations

import hmac
import json
import logging
import re
import signal
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from . import authn
from .agent import LocalRunner
from .config import Config
from .core import MAX_RAW_BYTES, Mailer, dumps
from .smtp_bridge import make_smtp_server
from .store import Store

log = logging.getLogger("xmail.server")
MAX_JSON_BYTES = 256 * 1024


class _Base(BaseHTTPRequestHandler):
    server_version = "xmaild/0.1"
    sys_version = ""
    mailer: Mailer

    def log_message(self, fmt, *args):  # route through logging, without client noise
        log.debug("%s %s", self.address_string(), fmt % args)

    def send_json(self, code: int, payload) -> None:
        body = dumps(payload)
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_body(self, limit: int) -> bytes | None:
        length = self.headers.get("Content-Length")
        if length is None or not length.isdigit():
            self.send_json(411, {"error": "length-required"})
            return None
        if int(length) > limit:
            self.send_json(413, {"error": "too-large"})
            return None
        return self.rfile.read(int(length))


class HookHandler(_Base):
    """Only POST /v1/inbound, HMAC-signed by the Cloudflare Worker."""

    def do_GET(self):
        self.send_json(404, {"error": "not-found"})

    def do_POST(self):
        if urlparse(self.path).path != "/v1/inbound":
            self.send_json(404, {"error": "not-found"})
            return
        body = self.read_body(MAX_RAW_BYTES)
        if body is None:
            return
        h = self.headers
        mail_from = h.get("X-Xmail-Envelope-From", "")
        rcpt_to = h.get("X-Xmail-Envelope-To", "")
        ok = authn.verify(self.mailer.cfg.secret("XMAIL_HOOK_SECRET"), h.get("X-Xmail-Signature", ""),
                          h.get("X-Xmail-Timestamp", ""), body, mail_from, rcpt_to)
        if not ok:
            log.warning("rejected unsigned/expired inbound request from %s", h.get("Cf-Connecting-Ip", "?"))
            self.send_json(401, {"error": "bad-signature"})
            return
        try:
            result = self.mailer.ingest(body, mail_from, rcpt_to)
        except Exception:
            log.exception("ingest failed")
            self.send_json(500, {"error": "ingest-failed"})
            return
        self.send_json(200, {"accepted": True, "id": result["id"], "duplicate": result["duplicate"]})
        if result.get("task"):
            self.server.wake.set()


def _belongs_to_mailbox(message: dict, mailbox: str) -> bool:
    addr = mailbox.strip().lower()
    local, _, domain = addr.partition("@")
    direction = message.get("direction", "")
    if direction == "in":
        env_to = str(message.get("envelope_to", "")).strip().lower()
        return env_to == addr or (bool(local and domain) and env_to.startswith(local + "+") and env_to.endswith("@" + domain))
    if direction == "out":
        return str(message.get("envelope_from", "")).strip().lower() == addr
    return False


class ApiHandler(_Base):
    """Local API, bearer-token protected. Bound to loopback only."""

    routes = [
        ("GET", r"/v1/health", "health"),
        ("POST", r"/v1/send", "send_mail"),
        ("GET", r"/v1/messages", "list_messages"),
        ("GET", r"/v1/messages/(?P<id>[\w-]+)", "get_message"),
        ("GET", r"/v1/tasks", "list_tasks"),
        ("POST", r"/v1/tasks/(?P<id>t[\w-]+)/claim", "claim"),
        ("POST", r"/v1/tasks/(?P<id>t[\w-]+)/session", "session"),
        ("POST", r"/v1/tasks/(?P<id>t[\w-]+)/complete", "complete"),
        ("POST", r"/v1/tasks/(?P<id>t[\w-]+)/approve", "approve"),
    ]

    scoped_routes = [
        ("GET", r"/v1/mailbox/messages", "mailbox_list_messages"),
        ("GET", r"/v1/mailbox/messages/(?P<id>[\w-]+)", "mailbox_get_message"),
    ]

    def _resolve_mailbox_token(self, token: str) -> str | None:
        if not token:
            return None
        for addr, secret_key in self.mailer.cfg.mailbox_tokens.items():
            expected = self.mailer.cfg.secrets.get(secret_key, "")
            if len(expected) >= 16 and hmac.compare_digest(token.encode(), expected.encode()):
                return addr
        return None

    def _dispatch(self, method: str):
        token = self.headers.get("Authorization", "").removeprefix("Bearer ").strip()
        url = urlparse(self.path)

        # Scoped read-only mailbox tokens: strictly restricted to scoped_routes for their own address.
        scoped_mailbox = self._resolve_mailbox_token(token)
        if scoped_mailbox:
            for m, pattern, name in self.scoped_routes:
                match = re.fullmatch(pattern, url.path)
                if m == method and match:
                    query = {k: v[-1] for k, v in parse_qs(url.query).items()}
                    try:
                        code, result = getattr(self, name)(mailbox=scoped_mailbox, query=query, **match.groupdict())
                    except Exception as exc:
                        log.exception("scoped api %s failed", name)
                        code, result = 500, {"error": str(exc)[:500]}
                    self.send_json(code, result)
                    return
            self.send_json(401, {"error": "unauthorized"})
            return

        if not hmac.compare_digest(token.encode(), self.mailer.cfg.secret("XMAIL_API_TOKEN").encode()):
            self.send_json(401, {"error": "unauthorized"})
            return
        for m, pattern, name in self.routes:
            match = re.fullmatch(pattern, url.path)
            if m == method and match:
                query = {k: v[-1] for k, v in parse_qs(url.query).items()}
                payload = {}
                if method == "POST":
                    body = self.read_body(MAX_JSON_BYTES)
                    if body is None:
                        return
                    try:
                        payload = json.loads(body or b"{}")
                    except json.JSONDecodeError:
                        self.send_json(400, {"error": "invalid-json"})
                        return
                try:
                    code, result = getattr(self, name)(query=query, body=payload, **match.groupdict())
                except Exception as exc:
                    log.exception("api %s failed", name)
                    code, result = 500, {"error": str(exc)[:500]}
                self.send_json(code, result)
                return
        self.send_json(404, {"error": "not-found"})

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    # --- handlers ----------------------------------------------------------

    @property
    def store(self) -> Store:
        return self.mailer.store

    def health(self, **_):
        cfg = self.mailer.cfg
        return 200, {"service": "xmaild", "domain": cfg.domain, "runner": cfg.runner,
                     "backend": cfg.backend, "owners": len(cfg.owners), **self.store.counts()}

    def send_mail(self, body, **_):
        try:
            result = self.mailer.send_mail(
                to=body.get("to") or None,
                subject=str(body.get("subject") or ""),
                text=str(body.get("text") or ""),
                in_reply_to=str(body.get("in_reply_to") or ""),
            )
        except PermissionError as exc:
            return 403, {"error": str(exc)}
        except ValueError as exc:
            return 400, {"error": str(exc)}
        except RuntimeError as exc:
            return 502, {"error": str(exc)}
        return 200, {"sent": True, **result}

    def list_messages(self, query, **_):
        items = self.store.list_messages(int(query.get("limit", 20)), query.get("q", ""),
                                         query.get("direction", ""))
        for m in items:
            m.pop("path", None)
        return 200, {"messages": items}

    def get_message(self, id, **_):
        m = self.mailer.message_detail(id)
        if not m:
            return 404, {"error": "not-found"}
        m.pop("path", None)
        return 200, m

    def mailbox_list_messages(self, *, mailbox: str, query, **_):
        direction = str(query.get("direction", "in")).strip().lower()
        if direction not in ("in", "out", "all", ""):
            return 400, {"error": "invalid-direction"}
        if direction == "all":
            direction = ""
        try:
            limit = max(1, min(20, int(query.get("limit", 10))))
        except ValueError:
            return 400, {"error": "invalid-limit"}
        q = str(query.get("q", ""))[:200]
        items = self.store.list_messages(limit=limit, query=q, direction=direction, mailbox=mailbox)
        sanitized = [{
            "id": m["id"],
            "direction": m["direction"],
            "received_at": m["received_at"],
            "from": m["msg_from"] or m["envelope_from"],
            "to": m["msg_to"] or m["envelope_to"],
            "envelope_to": m["envelope_to"],
            "subject": m["subject"],
            "date": m["date"],
            "snippet": m["snippet"],
        } for m in items]
        return 200, {"mailbox": mailbox, "messages": sanitized}

    def mailbox_get_message(self, *, mailbox: str, id: str, **_):
        m = self.mailer.message_detail(id, max_chars=4000)
        if not m or not _belongs_to_mailbox(m, mailbox):
            return 404, {"error": "not-found"}
        return 200, {
            "mailbox": mailbox,
            "id": m["id"],
            "direction": m["direction"],
            "received_at": m["received_at"],
            "from": m["msg_from"] or m["envelope_from"],
            "to": m["msg_to"] or m["envelope_to"],
            "envelope_to": m["envelope_to"],
            "subject": m["subject"],
            "date": m["date"],
            "text": m["text"],
            "text_truncated": m["text_truncated"],
            "attachments": m["attachments"],
        }

    def list_tasks(self, query, **_):
        return 200, {"runner": self.mailer.cfg.runner,
                     "tasks": self.store.list_tasks(query.get("status", ""), int(query.get("limit", 50)))}

    def claim(self, id, body, **_):
        if self.mailer.cfg.runner != "scope":
            return 409, {"error": f"runner is {self.mailer.cfg.runner!r}, not 'scope'"}
        claimant = str(body.get("claimant") or "scope")[:80]
        if not self.store.transition(id, ("pending",), "claimed", claimant=claimant):
            return 409, {"error": "task is not pending"}
        task = self.store.get_task(id)
        try:
            prompt = self.mailer.build_prompt(task, for_scope=True)
        except Exception as exc:
            self.store.transition(id, ("claimed",), "failed", error=f"prompt build failed: {exc}")
            raise
        return 200, {"task": task, "prompt": prompt, "workdir": str(self.mailer.cfg.workdir)}

    def session(self, id, body, **_):
        task = self.store.get_task(id)
        if not task or task["status"] != "claimed":
            return 409, {"error": "task is not claimed"}
        self.store.update_task(id, session_ref=str(body.get("session_ref", ""))[:1000],
                               provider=str(body.get("provider", ""))[:40])
        return 200, {"ok": True}

    def complete(self, id, body, **_):
        try:
            result = self.mailer.complete_task(
                id, ok=bool(body.get("ok", True)), reply_text=str(body.get("reply_text", "")),
                note=str(body.get("note", ""))[:2000], from_statuses=("claimed",))
        except KeyError:
            return 404, {"error": "not-found"}
        except ValueError as exc:
            return 409, {"error": str(exc)}
        return 200, result

    def approve(self, id, **_):
        if not self.store.transition(id, ("held", "failed"), "pending", error=""):
            return 409, {"error": "only held or failed tasks can be approved"}
        self.server.wake.set()
        return 200, {"ok": True, "status": "pending"}


def _make_server(addr, handler_cls, mailer: Mailer, wake: threading.Event) -> ThreadingHTTPServer:
    handler = type(handler_cls.__name__, (handler_cls,), {"mailer": mailer})
    srv = ThreadingHTTPServer(addr, handler)
    srv.daemon_threads = True
    srv.wake = wake
    return srv


def serve(cfg: Config) -> None:
    for key in ("XMAIL_HOOK_SECRET", "XMAIL_SEND_SECRET", "XMAIL_API_TOKEN"):
        cfg.secret(key)  # fail fast on missing secrets
    if not cfg.owners:
        log.warning("trust.owners is empty: nobody can command the agent")
    store = Store(cfg.data_dir)
    store.init()
    cfg.workdir.mkdir(parents=True, exist_ok=True)
    mailer = Mailer(cfg, store)
    stop, wake = threading.Event(), threading.Event()

    servers = [
        _make_server(cfg.hook_listen, HookHandler, mailer, wake),
        _make_server(cfg.api_listen, ApiHandler, mailer, wake),
    ]
    for addr, secret_key in cfg.mailbox_tokens.items():
        cfg.secret(secret_key)  # fail fast on missing scoped mailbox token
    if cfg.smtp_listen:
        for addr, secret_key in cfg.smtp_accounts.items():
            cfg.secret(secret_key)  # fail fast on missing SMTP secret
        servers.append(make_smtp_server(cfg.smtp_listen, mailer))
    threads = [threading.Thread(target=s.serve_forever, name=f"srv-{s.server_address[1]}", daemon=True)
               for s in servers]
    for t in threads:
        t.start()
    if cfg.runner == "local":
        LocalRunner(cfg, mailer, stop, wake).start()
    smtp_desc = f"{cfg.smtp_listen[0]}:{cfg.smtp_listen[1]}" if cfg.smtp_listen else "off"
    log.info("xmaild up: hook=%s:%s api=%s:%s smtp=%s runner=%s backend=%s owners=%d",
             *cfg.hook_listen, *cfg.api_listen, smtp_desc, cfg.runner, cfg.backend, len(cfg.owners))

    def _shutdown(signum, _frame):
        log.info("signal %s, shutting down", signum)
        stop.set()
        wake.set()

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)
    stop.wait()
    for s in servers:
        s.shutdown()
