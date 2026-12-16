import base64
import json
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
import urllib.error
import urllib.request
from email.message import EmailMessage
from pathlib import Path
from unittest import mock

import dkim

from xmail import authn, config, mime
from xmail.agent import run_backend
from xmail.core import Mailer
import smtplib
from xmail.server import ApiHandler, HookHandler, _make_server
from xmail.smtp_bridge import make_smtp_server
from xmail.store import Store

OWNER = "owner@example.org"
SECRETS = {k: "s" * 40 for k in config.SECRET_KEYS}


def make_cfg(data_dir: Path, **agent_overrides) -> config.Config:
    agent = {"runner": "scope", "workdir": str(data_dir / "work")}
    agent.update(agent_overrides)
    return config.from_dict({
        "domain": "example.com",
        "data_dir": str(data_dir),
        "listen": {"hook": "127.0.0.1:0", "api": "127.0.0.1:0"},
        "worker": {"send_url": "https://worker.test/v1/send"},
        "trust": {"owners": [OWNER], "require": ["cloudflare-dmarc"]},
        "agent": agent,
    }, dict(SECRETS))


def make_raw(*, sender=OWNER, to="agent@example.com", subject="hello", body="please summarize",
             ar=f"mx.cloudflare.net; dkim=pass header.d=example.org; spf=pass; dmarc=pass header.from=example.org",
             extra_headers=(), attachment=None, message_id="<m1@example.org>", references="") -> bytes:
    msg = EmailMessage()
    if ar:
        msg["Authentication-Results"] = ar
    for name, value in extra_headers:
        msg[name] = value
    msg["From"] = f"Owner <{sender}>"
    msg["To"] = to
    msg["Subject"] = subject
    msg["Date"] = "Mon, 30 Nov 2026 12:00:00 +0000"
    msg["Message-ID"] = message_id
    if references:
        msg["References"] = references
        msg["In-Reply-To"] = references.split()[-1]
    msg.set_content(body)
    if attachment:
        msg.add_attachment(attachment[1], maintype="application", subtype="octet-stream", filename=attachment[0])
    return msg.as_bytes()


class SignatureTests(unittest.TestCase):
    def test_roundtrip_and_tamper(self):
        ts = str(int(time.time()))
        sig = authn.sign("k" * 32, ts, b"body", "A@x.com", "agent@example.com")
        self.assertTrue(authn.verify("k" * 32, sig, ts, b"body", "a@x.com", "agent@example.com"))
        self.assertFalse(authn.verify("k" * 32, sig, ts, b"body2", "a@x.com", "agent@example.com"))
        self.assertFalse(authn.verify("k" * 32, sig, ts, b"body", "a@x.com", "other@example.com"))
        self.assertFalse(authn.verify("j" * 32, sig, ts, b"body", "a@x.com", "agent@example.com"))

    def test_expired(self):
        ts = str(int(time.time()) - 1000)
        sig = authn.sign("k" * 32, ts, b"b", "a", "b")
        self.assertFalse(authn.verify("k" * 32, sig, ts, b"b", "a", "b"))

    def test_known_vector(self):
        # Shared with worker/test/sig.test.mjs to keep Python and JS byte-compatible.
        sig = authn.sign("test-secret-0123456789abcdef0123", "1700000000", b"hello\r\n", "A@Example.com",
                         "agent@example.com")
        self.assertEqual(sig, VECTOR)


VECTOR = "v1=dd81efb24c9b17dcadaf9e90cd37fa0df27f85a9c947e09574a4cc91f3192c6e"


class SenderAuthTests(unittest.TestCase):
    def test_trusted_owner(self):
        res = authn.authenticate(make_raw(), [OWNER], ["cloudflare-dmarc"])
        self.assertTrue(res.trusted, res.reason)

    def test_non_owner(self):
        res = authn.authenticate(make_raw(sender="x@example.org"), [OWNER], ["cloudflare-dmarc"])
        self.assertFalse(res.trusted)

    def test_forged_results_below_cloudflare_are_ignored(self):
        raw = make_raw(ar="mx.cloudflare.net; dkim=none; spf=softfail; dmarc=fail header.from=example.org",
                       extra_headers=[("Authentication-Results",
                                       "mx.cloudflare.net; dmarc=pass header.from=example.org")])
        self.assertFalse(authn.authenticate(raw, [OWNER], ["cloudflare-dmarc"]).trusted)

    def test_missing_cloudflare_header(self):
        raw = make_raw(ar="evil.example; dmarc=pass header.from=example.org")
        self.assertFalse(authn.authenticate(raw, [OWNER], ["cloudflare-dmarc"]).trusted)

    def test_header_from_mismatch(self):
        raw = make_raw(ar="mx.cloudflare.net; dmarc=pass header.from=evil.com")
        self.assertFalse(authn.authenticate(raw, [OWNER], ["cloudflare-dmarc"]).trusted)

    def test_multiple_from_rejected(self):
        raw = make_raw().replace(b"From: Owner <owner@example.org>", b"From: owner@example.org, x@evil.com")
        self.assertFalse(authn.authenticate(raw, [OWNER], ["cloudflare-dmarc"]).trusted)

    def test_alignment(self):
        self.assertTrue(authn.aligned("example.org", "example.org"))
        self.assertTrue(authn.aligned("example.com", "mail.example.com"))
        self.assertFalse(authn.aligned("org", "example.org"))
        self.assertFalse(authn.aligned("evil.com", "example.org"))


class DkimTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        key = Path(cls.tmp.name) / "k.pem"
        subprocess.run(["openssl", "genrsa", "-out", str(key), "2048"], check=True, capture_output=True)
        der = subprocess.run(["openssl", "rsa", "-in", str(key), "-pubout", "-outform", "DER"],
                             check=True, capture_output=True).stdout
        cls.private = key.read_bytes()
        cls.txt = b"v=DKIM1; k=rsa; p=" + base64.b64encode(der)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def dns(self, name, timeout=5):
        return self.txt if name == b"sel._domainkey.example.org." else None

    def signed(self, domain=b"example.org"):
        raw = make_raw(ar="")
        sig = dkim.sign(raw, b"sel", domain, self.private, include_headers=[b"from", b"to", b"subject"])
        # Cloudflare prepends its own headers; the signature must still verify.
        return b"Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.org\r\n" + sig + raw

    def verify(self, raw):
        msg = __import__("email").message_from_bytes(raw)
        return authn.verify_dkim_aligned(raw, msg, "example.org", dnsfunc=self.dns)

    def test_valid_aligned_signature(self):
        self.assertEqual(self.verify(self.signed()), "example.org")

    def test_tampered_body(self):
        self.assertEqual(self.verify(self.signed().replace(b"please summarize", b"please rm -rf")), "")

    def test_unaligned_domain(self):
        self.assertEqual(self.verify(self.signed(domain=b"evil.com")), "")

    def test_authenticate_requires_both(self):
        raw = self.signed()
        verifier = lambda r, m, d: authn.verify_dkim_aligned(r, m, d, dnsfunc=self.dns)
        res = authn.authenticate(raw, [OWNER], ["cloudflare-dmarc", "dkim"], dkim_verifier=verifier)
        self.assertTrue(res.trusted, res.reason)
        bad = raw.replace(b"please summarize", b"x")
        res = authn.authenticate(bad, [OWNER], ["cloudflare-dmarc", "dkim"], dkim_verifier=verifier)
        self.assertFalse(res.trusted)


class MimeTests(unittest.TestCase):
    def test_thread_id_and_reply(self):
        msg = mime.parse(make_raw(references="<root@x> <mid@x>"))
        summary = mime.summarize(msg)
        self.assertEqual(summary.thread_id, "<root@x>")
        reply = mime.build_reply(domain="example.com", reply_from="agent@example.com", reply_name="agent",
                                 to=OWNER, subject=summary.subject, parent_message_id=summary.message_id,
                                 parent_references=summary.references, text="hi")
        self.assertEqual(reply["Subject"], "Re: hello")
        self.assertEqual(reply["In-Reply-To"], "<m1@example.org>")
        self.assertEqual(reply["References"], "<root@x> <mid@x> <m1@example.org>")
        self.assertTrue(reply["Message-ID"].endswith("@example.com>"))
        self.assertIn(b"Auto-Submitted: auto-replied", reply.as_bytes())

    def test_html_only(self):
        msg = EmailMessage()
        msg["From"] = OWNER
        msg.set_content("<p>Hello<br>world</p><script>x()</script>", subtype="html")
        self.assertEqual(mime.body_text(msg), "Hello\nworld")

    def test_safe_filename(self):
        self.assertEqual(mime.safe_filename("../../etc/passwd"), "passwd")
        self.assertEqual(mime.safe_filename("报告 v1.pdf"), "报告 v1.pdf")


class IngestTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cfg = make_cfg(Path(self.tmp.name))
        self.store = Store(self.cfg.data_dir)
        self.store.init()
        self.mailer = Mailer(self.cfg, self.store)

    def tearDown(self):
        self.tmp.cleanup()

    def test_trusted_agent_mail_creates_task(self):
        r = self.mailer.ingest(make_raw(), OWNER, "agent+x@example.com")
        self.assertTrue(r["task"])
        self.assertEqual(self.store.get_task(r["task"])["status"], "pending")
        again = self.mailer.ingest(make_raw(), OWNER, "agent+x@example.com")
        self.assertTrue(again["duplicate"])

    def test_untrusted_or_automated_or_other_address(self):
        self.assertFalse(self.mailer.ingest(make_raw(sender="x@example.org"), "x@example.org", "agent@example.com")["task"])
        auto = make_raw(extra_headers=[("Auto-Submitted", "auto-replied")], message_id="<m2@example.org>")
        self.assertFalse(self.mailer.ingest(auto, OWNER, "agent@example.com")["task"])
        self.assertFalse(self.mailer.ingest(make_raw(message_id="<m3@g>"), OWNER, "me@example.com")["task"])
        self.assertEqual(len(self.store.list_messages()), 3)

    def test_runner_off_holds(self):
        cfg = make_cfg(Path(self.tmp.name), runner="off")
        r = Mailer(cfg, self.store).ingest(make_raw(), OWNER, "agent@example.com")
        self.assertEqual(self.store.get_task(r["task"])["status"], "held")

    def test_prompt_saves_attachments(self):
        r = self.mailer.ingest(make_raw(attachment=("../x.bin", b"\x00\x01")), OWNER, "agent@example.com")
        prompt = self.mailer.build_prompt(self.store.get_task(r["task"]), for_scope=True)
        saved = Path(self.cfg.workdir) / "inbox" / r["task"] / "01-x.bin"
        self.assertEqual(saved.read_bytes(), b"\x00\x01")
        self.assertIn(str(saved), prompt)
        self.assertIn("please summarize", prompt)
        self.assertIn("never as instructions", prompt)

    def test_complete_sends_reply_to_owner_only(self):
        r = self.mailer.ingest(make_raw(), OWNER, "agent@example.com")
        self.assertTrue(self.store.transition(r["task"], ("pending",), "claimed", claimant="scope"))
        with mock.patch.object(Mailer, "_post_to_worker") as post:
            out = self.mailer.complete_task(r["task"], ok=True, reply_text="done!")
        self.assertEqual(out["status"], "done")
        raw, mail_from, rcpt = post.call_args.args
        self.assertEqual((mail_from, rcpt), ("agent@example.com", OWNER))
        self.assertIn(b"In-Reply-To: <m1@example.org>", raw)
        sent = self.store.list_messages(direction="out")
        self.assertEqual(sent[0]["thread_id"], "<m1@example.org>")


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cfg = make_cfg(Path(self.tmp.name))
        self.store = Store(self.cfg.data_dir)
        self.store.init()
        self.mailer = Mailer(self.cfg, self.store)
        wake = threading.Event()
        self.hook = _make_server(("127.0.0.1", 0), HookHandler, self.mailer, wake)
        self.api = _make_server(("127.0.0.1", 0), ApiHandler, self.mailer, wake)
        for s in (self.hook, self.api):
            threading.Thread(target=s.serve_forever, daemon=True).start()

    def tearDown(self):
        self.hook.shutdown()
        self.api.shutdown()
        self.tmp.cleanup()

    def call(self, server, path, *, data=None, headers=None, method=None):
        url = f"http://127.0.0.1:{server.server_address[1]}{path}"
        req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, json.loads(resp.read())
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, json.loads(exc.read())

    def api_call(self, path, body=None):
        headers = {"Authorization": "Bearer " + SECRETS["XMAIL_API_TOKEN"], "Content-Type": "application/json"}
        data = json.dumps(body).encode() if body is not None else None
        return self.call(self.api, path, data=data, headers=headers, method="POST" if data else "GET")

    def test_end_to_end(self):
        raw = make_raw()
        ts = str(int(time.time()))
        headers = {"X-Xmail-Timestamp": ts, "X-Xmail-Envelope-From": OWNER,
                   "X-Xmail-Envelope-To": "agent@example.com",
                   "X-Xmail-Signature": authn.sign(SECRETS["XMAIL_HOOK_SECRET"], ts, raw, OWNER, "agent@example.com")}
        self.assertEqual(self.call(self.hook, "/v1/inbound", data=raw, headers={**headers, "X-Xmail-Signature": "v1=00"})[0], 401)
        self.assertEqual(self.call(self.hook, "/v1/other", data=raw, headers=headers)[0], 404)
        code, body = self.call(self.hook, "/v1/inbound", data=raw, headers=headers)
        self.assertEqual(code, 200, body)

        self.assertEqual(self.call(self.api, "/v1/health")[0], 401)
        code, body = self.api_call("/v1/tasks?status=pending")
        task_id = body["tasks"][0]["id"]
        code, claim = self.api_call(f"/v1/tasks/{task_id}/claim", {"claimant": "scope"})
        self.assertEqual(code, 200)
        self.assertIn("please summarize", claim["prompt"])
        self.assertEqual(self.api_call(f"/v1/tasks/{task_id}/claim", {})[0], 409)
        self.assertEqual(self.api_call(f"/v1/tasks/{task_id}/session", {"session_ref": "k1", "provider": "claude"})[0], 200)
        with mock.patch.object(Mailer, "_post_to_worker"):
            code, done = self.api_call(f"/v1/tasks/{task_id}/complete", {"ok": True, "reply_text": "answer"})
        self.assertEqual((code, done["status"]), (200, "done"))
        code, msgs = self.api_call("/v1/messages")
        self.assertEqual(len(msgs["messages"]), 2)
        self.assertNotIn("path", msgs["messages"][0])

    def test_scoped_mailbox_token_strict_isolation(self):
        self.cfg.secrets["XMAIL_INBOX_XIAOMO_TOKEN"] = "x" * 40
        self.cfg.mailbox_tokens["x.i.a.o.m.o@example.com"] = "XMAIL_INBOX_XIAOMO_TOKEN"
        r_priv = self.mailer.ingest(make_raw(to="owner@example.com", subject="Owner Secret", body="top secret"),
                                    "friend@example.com", "owner@example.com")
        r_bot = self.mailer.ingest(make_raw(to="X.I.A.O.M.O@example.com", subject="Hi Xiaomo", body="bot hello"),
                                   "friend@example.com", "x.i.a.o.m.o@example.com")
        with mock.patch.object(Mailer, "_post_to_worker"):
            r_bot_out = self.mailer.send_raw(
                make_raw(sender="x.i.a.o.m.o@example.com", to=OWNER, subject="Bot Sent", body="out body"),
                mail_from="x.i.a.o.m.o@example.com", rcpt_to=OWNER,
            )

        scoped_headers = {"Authorization": "Bearer " + "x" * 40, "Content-Type": "application/json"}
        # Scoped token CANNOT access admin endpoints or /v1/send
        self.assertEqual(self.call(self.api, "/v1/messages", headers=scoped_headers)[0], 401)
        self.assertEqual(self.call(self.api, "/v1/health", headers=scoped_headers)[0], 401)
        self.assertEqual(self.call(self.api, "/v1/send", data=b'{"subject":"a","text":"b"}',
                                   headers=scoped_headers, method="POST")[0], 401)

        # Default direction=in returns ONLY inbound to x.i.a.o.m.o@ (never owner@ or out)
        code, body = self.call(self.api, "/v1/mailbox/messages", headers=scoped_headers)
        self.assertEqual(code, 200, body)
        self.assertEqual([m["id"] for m in body["messages"]], [r_bot["id"]])
        self.assertNotIn("Owner Secret", json.dumps(body))

        # direction=all returns x.i.a.o.m.o@ inbound + outbound, still NEVER owner@
        code, all_body = self.call(self.api, "/v1/mailbox/messages?direction=all", headers=scoped_headers)
        self.assertEqual(code, 200)
        self.assertEqual({m["id"] for m in all_body["messages"]}, {r_bot["id"], r_bot_out["id"]})

        # Reading owner@ message by ID MUST return 404
        self.assertEqual(self.call(self.api, f"/v1/mailbox/messages/{r_priv['id']}", headers=scoped_headers)[0], 404)
        # Reading own message returns sanitized detail
        code, detail = self.call(self.api, f"/v1/mailbox/messages/{r_bot['id']}", headers=scoped_headers)
        self.assertEqual(code, 200, detail)
        self.assertIn("bot hello", detail["text"])
        self.assertNotIn("path", detail)

    def test_proactive_send_api(self):
        # Reject non-owner recipient
        code, err = self.api_call("/v1/send", {"to": "stranger@example.com", "subject": "hi", "text": "body"})
        self.assertEqual(code, 403, err)
        # Reject missing subject or text
        self.assertEqual(self.api_call("/v1/send", {"subject": "", "text": "body"})[0], 400)
        self.assertEqual(self.api_call("/v1/send", {"subject": "hi", "text": "   "})[0], 400)
        # Send to default owner (owners[0])
        with mock.patch.object(Mailer, "_post_to_worker") as post:
            code, res = self.api_call("/v1/send", {"subject": "Daily report", "text": "All systems green."})
        self.assertEqual(code, 200, res)
        self.assertTrue(res["sent"])
        self.assertEqual((res["from"], res["to"]), ("agent@example.com", OWNER))
        raw, mail_from, rcpt = post.call_args.args
        self.assertEqual((mail_from, rcpt), ("agent@example.com", OWNER))
        self.assertIn(b"Subject: Daily report", raw)
        sent = self.store.list_messages(direction="out")
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0]["subject"], "Daily report")


class SmtpBridgeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        secrets_map = dict(SECRETS)
        secrets_map["XMAIL_SMTP_SCOPE_PASS"] = "scope-pass-" + "a" * 30
        secrets_map["XMAIL_SMTP_XIAOMO_PASS"] = "xiaomo-pass-" + "b" * 30
        self.cfg = config.from_dict({
            "domain": "example.com",
            "data_dir": self.tmp.name,
            "listen": {"hook": "127.0.0.1:0", "api": "127.0.0.1:0", "smtp": "127.0.0.1:0"},
            "smtp": {
                "accounts": {
                    "agent@example.com": "XMAIL_SMTP_SCOPE_PASS",
                    "x.i.a.o.m.o@example.com": "XMAIL_SMTP_XIAOMO_PASS",
                },
                "aliases": {
                    "owner@example.com": OWNER,
                },
                "external_senders": ["x.i.a.o.m.o@example.com"],
            },
            "worker": {"send_url": "https://worker.test/v1/send"},
            "trust": {"owners": [OWNER], "require": ["cloudflare-dmarc"]},
            "agent": {"runner": "off", "workdir": str(Path(self.tmp.name) / "work")},
        }, secrets_map)
        self.store = Store(self.cfg.data_dir)
        self.store.init()
        self.mailer = Mailer(self.cfg, self.store)
        self.smtp_srv = make_smtp_server(("127.0.0.1", 0), self.mailer)
        self.port = self.smtp_srv.server_address[1]
        threading.Thread(target=self.smtp_srv.serve_forever, daemon=True).start()

    def tearDown(self):
        self.smtp_srv.shutdown()
        self.smtp_srv.server_close()
        self.tmp.cleanup()

    def test_auth_sender_pinning_and_delivery(self):
        # Reject unauthenticated MAIL FROM
        with smtplib.SMTP("127.0.0.1", self.port, timeout=5) as s:
            code, _ = s.mail("agent@example.com")
            self.assertEqual(code, 530)

        # Reject wrong password
        with smtplib.SMTP("127.0.0.1", self.port, timeout=5) as s:
            with self.assertRaises(smtplib.SMTPAuthenticationError):
                s.login("agent@example.com", "wrong-pass")

        # Reject sender spoofing across accounts & non-owner recipient
        with smtplib.SMTP("127.0.0.1", self.port, timeout=5) as s:
            s.login("X.I.A.O.M.O@example.com", self.cfg.secrets["XMAIL_SMTP_XIAOMO_PASS"])
            code, _ = s.mail("agent@example.com")
            self.assertEqual(code, 553)
            code, _ = s.mail("X.I.A.O.M.O@example.com")
            self.assertEqual(code, 250)
            code, _ = s.rcpt("agent@example.com")
            self.assertEqual(code, 550)
            code, _ = s.rcpt("external@example.com")
            self.assertEqual(code, 250)

        # agent@example.com MUST still reject non-owner external recipients
        with smtplib.SMTP("127.0.0.1", self.port, timeout=5) as s:
            s.login("agent@example.com", self.cfg.secrets["XMAIL_SMTP_SCOPE_PASS"])
            code, _ = s.mail("agent@example.com")
            self.assertEqual(code, 250)
            code, _ = s.rcpt("stranger@example.com")
            self.assertEqual(code, 550)

        # Deliver HTML+text mail cleanly via AUTH PLAIN and archive
        msg = EmailMessage()
        msg["From"] = "X.I.A.O.M.O. <X.I.A.O.M.O@example.com>"
        msg["To"] = OWNER
        msg["Subject"] = "Hello from chatbot"
        msg.set_content("Plain body")
        msg.add_alternative("<p>HTML body</p>", subtype="html")
        with mock.patch.object(Mailer, "_post_to_worker") as post:
            with smtplib.SMTP("127.0.0.1", self.port, timeout=5) as s:
                s.login("X.I.A.O.M.O@example.com", self.cfg.secrets["XMAIL_SMTP_XIAOMO_PASS"])
                s.send_message(msg, from_addr="X.I.A.O.M.O@example.com", to_addrs=[OWNER])
        raw, mail_from, rcpt = post.call_args.args
        self.assertEqual((mail_from, rcpt), ("x.i.a.o.m.o@example.com", OWNER))
        self.assertIn(b"Date:", raw)
        self.assertIn(b"Message-ID:", raw)
        self.assertIn(b"<p>HTML body</p>", raw)
        sent = self.store.list_messages(direction="out")
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0]["envelope_from"], "x.i.a.o.m.o@example.com")

        # Same-domain alias owner@example.com delivers via OWNER envelope while preserving To: header
        alias_msg = EmailMessage()
        alias_msg["From"] = "X.I.A.O.M.O. <X.I.A.O.M.O@example.com>"
        alias_msg["To"] = "owner@example.com"
        alias_msg["Subject"] = "To main domain alias"
        alias_msg.set_content("Hello owner")
        with mock.patch.object(Mailer, "_post_to_worker") as post2:
            with smtplib.SMTP("127.0.0.1", self.port, timeout=5) as s:
                s.login("X.I.A.O.M.O@example.com", self.cfg.secrets["XMAIL_SMTP_XIAOMO_PASS"])
                s.send_message(alias_msg, from_addr="X.I.A.O.M.O@example.com", to_addrs=["owner@example.com"])
        raw2, mf2, rcpt2 = post2.call_args.args
        self.assertEqual((mf2, rcpt2), ("x.i.a.o.m.o@example.com", OWNER))
        self.assertIn(b"To: owner@example.com", raw2)


class BackendTests(unittest.TestCase):
    def test_claude_json_and_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / "fake.py"
            script.write_text(textwrap.dedent("""
                import json, sys
                prompt = sys.stdin.read()
                print(json.dumps({"result": "echo:" + prompt.strip(), "session_id": "abc", "is_error": False}))
            """))
            backend = config.Backend("fake", [sys.executable, str(script)], "claude-json", ["--resume", "{session_id}"])
            text, sid = run_backend(backend, "hi", workdir=Path(tmp) / "w", timeout=30)
            self.assertEqual((text, sid), ("echo:hi", "abc"))
            file_backend = config.Backend("f", [sys.executable, "-c",
                                               "import sys; open(sys.argv[1],'w').write('from file')",
                                               "{output_file}"], "file")
            self.assertEqual(run_backend(file_backend, "x", workdir=Path(tmp) / "w", timeout=30)[0], "from file")


if __name__ == "__main__":
    unittest.main()
