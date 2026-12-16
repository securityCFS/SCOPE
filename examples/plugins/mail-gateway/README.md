# scope-mail

Personal mail gateway for `*@example.com`: Cloudflare Email Routing receives mail, a Worker pushes it
through a dedicated Cloudflare Tunnel to a small daemon on this VM, which stores it (Maildir + SQLite)
and turns owner mail sent to `agent@example.com` into agent tasks — run by SCOPE (Claude / Antigravity /
Codex sessions) or by a local headless CLI. Replies go back out through the Worker's `send_email`
binding, so no SMTP port is needed (GCP blocks outbound 25).

```
sender ─SMTP─> Cloudflare Email Routing (MX) ─> Worker "scope-mail"
                 ├─ forward backup copy (non-agent mail) ─> owner mailbox
                 └─ HMAC-signed POST ─> mail-hook.example.com (tunnel "scope-mail", path ^/v1/inbound$)
                                          └─> xmaild 127.0.0.1:8025 ─> ~/mail/example.com/{Maildir,index.sqlite3}
                                                 └─ owner + DKIM/DMARC ok + to agent@ ─> task
                                                       ├─ runner=scope: SCOPE plugin spawns a session
                                                       └─ runner=local: xmaild runs `claude -p` / `codex exec`
reply: xmaild ─HMAC POST─> Worker /v1/send ─> send_email binding ─> owner mailbox (verified address)
```

## Layout

| Path | What |
| --- | --- |
| `daemon/` | `xmail` Python package: daemon (`xmail serve`) and CLI |
| `worker/` | Cloudflare Worker (`email` + `fetch` handlers); `wrangler.toml` is generated, git-ignored |
| `scope-plugin/` | SCOPE plugin, protocol v2 (`sessions:read`, `sessions:spawn`) |
| `deploy/` | config template, systemd user units, cloudflared template |

Runtime files: `~/.config/scope-mail/{config.toml,secrets.env,api-token}` (0600),
`~/.cloudflared/scope-mail.yml`, `~/.config/systemd/user/scope-{maild,mail-tunnel}.service`.

## Trust model

- Only addresses in `trust.owners` can trigger the agent, and replies can only go to them
  (enforced by xmaild, the Worker, and the binding's `allowed_destination_addresses`).
- An owner message is trusted only if **both** checks pass: the topmost `Authentication-Results`
  added by `mx.cloudflare.net` says `dmarc=pass` for the From domain, and a local dkimpy
  verification finds a valid DKIM signature aligned with the From domain.
- Worker → VM and VM → Worker requests are HMAC-SHA256 signed over
  `v1\n<ts>\n<sha256(body)>\n<from>\n<to>` with a 5-minute window; duplicates are dropped.
- The tunnel only exposes `/v1/inbound`; the API (8026) is loopback-only with a bearer token.
- Agent prompts mark quoted/forwarded/attached content as untrusted data. Local `claude` runs
  with `--tools`/`--allowedTools Read,Grep,Glob,WebSearch,WebFetch --permission-mode dontAsk`;
  `codex` with `--sandbox read-only`. SCOPE sessions use `default` permission mode, so anything
  beyond reading waits for approval in SCOPE. Codex via SCOPE follows the host's yolo setting
  and is disabled unless `allowCodex` is ticked.

## Setup

Server side (done once): `uv sync` in `daemon/`, `xmail init --owner you@example.com`,
install the two systemd user units, `cloudflared tunnel create scope-mail`, write
`~/.cloudflared/scope-mail.yml` from the template, then route DNS **with the mail config**
(otherwise cloudflared uses the tunnel from `~/.cloudflared/config.yml`):

```sh
cloudflared tunnel --config ~/.cloudflared/scope-mail.yml route dns --overwrite-dns \
  <tunnel-id> mail-hook.example.com
```

Cloudflare side:

1. Dashboard → example.com → Email → Email Routing → enable (adds MX + SPF). Add a DMARC TXT
   record, e.g. `_dmarc` → `v=DMARC1; p=none`.
2. Destination addresses: add every owner / backup mailbox and click the verification links.
3. Deploy the Worker (needs `CLOUDFLARE_API_TOKEN` with Workers Scripts:Edit, or `wrangler login`):
   ```sh
   cd daemon && .venv/bin/python -m xmail render-worker && cd ../worker
   npx -y wrangler@4 deploy
   set -a; . ~/.config/scope-mail/secrets.env; set +a
   printf %s "$XMAIL_HOOK_SECRET" | npx -y wrangler@4 secret put HOOK_SECRET
   printf %s "$XMAIL_SEND_SECRET" | npx -y wrangler@4 secret put SEND_SECRET
   ```
   Put the printed `https://scope-mail.<sub>.workers.dev/v1/send` into `worker.send_url`,
   then `systemctl --user restart scope-maild`.
4. Email Routing → Routing rules → Catch-all → action "Send to a Worker" → `scope-mail`.
5. `xmail doctor`, then `xmail send-test`, then mail `agent@example.com` from an owner mailbox.

SCOPE: `npm run plugin -- add ~/projects/scope-mail/scope-plugin` in the SCOPE checkout,
restart SCOPE, enable "example.com 邮件网关" under Settings → Plugins.

Adding an owner: edit `trust.owners` (and `worker.backup_forward` if wanted), verify the address in
Cloudflare, `xmail render-worker`, `npx wrangler deploy`, `systemctl --user restart scope-maild`.

## CLI

```sh
alias xmail='~/projects/scope-mail/daemon/.venv/bin/python -m xmail'
xmail list [-q text] [-n 50]     # inbox (T = trusted owner mail, OUT = sent replies)
xmail show <id> [--raw]
xmail tasks [--status pending,claimed]
xmail approve <task>              # run a held/failed task
xmail doctor                      # config, DNS, tunnel, worker checks
journalctl --user -u scope-maild -f
```

## Tests

```sh
cd daemon && .venv/bin/python -m unittest discover -s tests
node --test worker/test/*.test.mjs scope-plugin/plugin.test.mjs
```
