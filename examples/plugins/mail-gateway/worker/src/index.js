// scope-mail Cloudflare Worker
//
// email(): Email Routing hands every message for the domain to this Worker. It
//   1. forwards a backup copy to BACKUP_FORWARD_TO (verified destination addresses),
//      except for agent addresses (AGENT_LOCALPARTS), and
//   2. pushes the raw RFC 822 bytes, HMAC-signed, to HOOK_URL (the VM, via Cloudflare Tunnel).
//   If the push fails and no backup copy was made, the handler throws so Cloudflare answers
//   with a temporary 4xx and the sending server retries later.
//
// fetch(): POST /v1/send lets the VM send agent replies through the send_email binding.
//   Requests are HMAC-signed with SEND_SECRET; senders are limited to MAIL_DOMAIN and
//   recipients to REPLY_ALLOWLIST (also enforced by the binding's allowed_destination_addresses).
//
// Secrets: HOOK_SECRET, SEND_SECRET (wrangler secret put).
// Vars: MAIL_DOMAIN, HOOK_URL, BACKUP_FORWARD_TO, INBOUND_ALLOWLIST, ALLOWED_SENDERS, EXTERNAL_SENDERS, REPLY_ALLOWLIST, AGENT_LOCALPARTS (comma-separated).

import { EmailMessage } from "cloudflare:email";
import { baseLocalPart, isInboundAllowed, list } from "./policy.js";
import { sign, verify } from "./sig.js";

const MAX_SEND_BYTES = 5 * 1024 * 1024;
const PUSH_ATTEMPTS = 3;

function json(status, payload) {
  return new Response(JSON.stringify(payload) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function pushToOrigin(raw, message, env) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = await sign(env.HOOK_SECRET, timestamp, raw, message.from, message.to);
  let lastError;
  for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(env.HOOK_URL, {
        method: "POST",
        body: raw,
        headers: {
          "content-type": "message/rfc822",
          "x-xmail-timestamp": timestamp,
          "x-xmail-signature": signature,
          "x-xmail-envelope-from": message.from,
          "x-xmail-envelope-to": message.to,
        },
      });
      if (response.ok) return await response.json();
      lastError = new Error(`origin HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
      if (response.status >= 400 && response.status < 500) break; // auth/size errors won't fix themselves
    } catch (error) {
      lastError = error;
    }
    if (attempt < PUSH_ATTEMPTS) await new Promise((r) => setTimeout(r, attempt * 1500));
  }
  throw lastError;
}

async function handleSend(request, env) {
  const length = Number(request.headers.get("content-length") || "0");
  if (!length || length > MAX_SEND_BYTES) return json(413, { error: "bad-length" });
  const body = new Uint8Array(await request.arrayBuffer());
  const from = (request.headers.get("x-xmail-from") || "").toLowerCase();
  const to = (request.headers.get("x-xmail-to") || "").toLowerCase();
  const ok = await verify(
    env.SEND_SECRET,
    request.headers.get("x-xmail-signature"),
    request.headers.get("x-xmail-timestamp"),
    body,
    from,
    to,
  );
  if (!ok) return json(401, { error: "bad-signature" });
  if (!from.endsWith("@" + String(env.MAIL_DOMAIN).toLowerCase())) return json(403, { error: "sender-not-allowed" });
  const allowedSenders = list(env.ALLOWED_SENDERS);
  if (allowedSenders.length > 0 && !allowedSenders.includes(from)) return json(403, { error: "sender-not-allowed" });
  const allowExternal = list(env.EXTERNAL_SENDERS).includes(from) && Boolean(env.MAILER_EXTERNAL);
  if (!allowExternal && !list(env.REPLY_ALLOWLIST).includes(to)) {
    return json(403, { error: "recipient-not-allowed" });
  }
  const binding = allowExternal ? env.MAILER_EXTERNAL : env.MAILER;
  try {
    await binding.send(new EmailMessage(from, to, new Response(body).body));
  } catch (error) {
    return json(502, { error: "send-failed", code: error?.code || "", detail: String(error?.message || error) });
  }
  return json(200, { sent: true, to });
}

export default {
  async email(message, env, ctx) {
    const localPart = baseLocalPart(message.to);
    if (!isInboundAllowed(message.to, env.INBOUND_ALLOWLIST)) {
      console.log(JSON.stringify({ event: "rejected", to: message.to, reason: "not-in-inbound-allowlist" }));
      message.setReject("550 5.1.1 Mailbox does not accept incoming mail");
      return;
    }

    const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());

    // Agent commands are not backed up: if the push fails we want a retry, not a silent copy.
    const isAgent = list(env.AGENT_LOCALPARTS).includes(localPart);

    let backedUp = false;
    for (const address of isAgent ? [] : list(env.BACKUP_FORWARD_TO)) {
      try {
        await message.forward(address);
        backedUp = true;
      } catch (error) {
        console.error(JSON.stringify({ event: "forward-failed", address, error: String(error) }));
      }
    }

    try {
      const result = await pushToOrigin(raw, message, env);
      console.log(JSON.stringify({ event: "pushed", to: message.to, size: raw.length, id: result?.id }));
    } catch (error) {
      console.error(JSON.stringify({ event: "push-failed", to: message.to, backedUp, error: String(error) }));
      // Without a backup copy, fail temporarily so the sending server retries later.
      if (!backedUp) throw error;
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json(200, { service: "scope-mail", domain: env.MAIL_DOMAIN });
    }
    if (request.method === "POST" && url.pathname === "/v1/send") return handleSend(request, env);
    return json(404, { error: "not-found" });
  },
};
