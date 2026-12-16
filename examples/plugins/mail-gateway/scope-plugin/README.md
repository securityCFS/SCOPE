# scope-mail SCOPE plugin

Protocol v2 plugin that connects SCOPE to the local `xmaild` daemon.

- `health` / `inbox` / `read` / `tasks`: read-only views through the loopback API (`127.0.0.1:8026`).
- `send`: proactively send an email from `agent@example.com` to a trusted owner address in `trust.owners`
  (`input: { to?, subject, text }`), enforced by `xmaild`, the Worker `REPLY_ALLOWLIST`, and Cloudflare `send_email`.
- Inbound agent auto-dispatch is disabled by default (`dispatch = false`, `agent.runner = "off"`).

Install (from the SCOPE checkout): `npm run plugin -- add <path-to-this-dir>`, restart SCOPE,
then enable it under Settings -> Plugins. To update: `npm run plugin -- remove scope-mail`,
then add again.
