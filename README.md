<p align="center">
  <a href="https://securitycfs.github.io/SCOPE/">
    <img src="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-hero-en.png" alt="SCOPE: Local-hosted, multi-device Agent collaboration platform for Codex, CC (Claude Code), and Antigravity" width="100%" />
  </a>
</p>

<h1 align="center">SCOPE</h1>

<p align="center">
  <strong>Local-hosted, multi-device Agent collaboration platform.</strong><br/>
  Open-source self-hosted, ~8 MB ultra-lightweight package (only 2 runtime deps), zero sensitive data access.<br/>
  Unify <b>Codex</b>, <b>CC (Claude Code)</b>, and <b>Antigravity (<code>agy</code>)</b> across every remote host reachable from your deploy machine, with seamless multi-device collaboration.
</p>

<p align="center">
  <b>English</b> | <a href="https://github.com/securityCFS/SCOPE/blob/main/README.zh-CN.md">简体中文</a> |
  <a href="https://securitycfs.github.io/SCOPE/">Official Site</a> |
  <a href="https://securitycfs.github.io/SCOPE/video-en.html">Watch 30s Video</a> |
  <a href="https://github.com/securityCFS/SCOPE/blob/main/docs/remote-access.md">Phone &amp; Remote Access (Tailscale / Cloudflare)</a> |
  <a href="https://github.com/securityCFS/SCOPE/blob/main/docs/deployment.md">Deployment Guide</a> |
  <a href="https://github.com/securityCFS/SCOPE/blob/main/docs/plugin-protocol.md">Plugin Guide</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@godchaser/scope"><img src="https://img.shields.io/npm/v/%40godchaser%2Fscope.svg" alt="npm version" /></a>
  <a href="https://github.com/securityCFS/SCOPE/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg" alt="Node.js >= 22.13" /></a>
  <img src="https://img.shields.io/badge/telemetry-zero-10b981.svg" alt="Zero Telemetry" />
  <img src="https://img.shields.io/badge/agents-Codex%20%7C%20CC%20%7C%20Antigravity-6366f1.svg" alt="Supported Agents" />
  <img src="https://img.shields.io/badge/bind-127.0.0.1%20loopback-0ea5e9.svg" alt="Local-first Loopback" />
</p>

---

## Official Walkthrough Video (30s, 1080p)

<p align="center">
  <a href="https://securitycfs.github.io/SCOPE/video-en.html">
    <img src="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-video-thumb-en.png" alt="Watch the official 30-second 1080p SCOPE walkthrough video" width="100%" />
  </a>
</p>

<p align="center">
  <sub>Click the video card to watch the 1080p walkthrough in the web player (<a href="https://securitycfs.github.io/SCOPE/video-en.html">EN Player</a> | <a href="https://securitycfs.github.io/SCOPE/video-zh.html">中文宣传片</a> | <a href="https://securitycfs.github.io/SCOPE/assets/scope-promo-en.mp4">Direct MP4</a>).</sub>
</p>

## Live Interactive Walkthrough

<p align="center">
  <img src="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-demo-en.gif" alt="SCOPE interactive demo walkthrough (English UI, synthetic fixture data)" width="100%" />
</p>

<p align="center">
  <sub>Recorded from <code>SCOPE_PREVIEW_LOCALE=en npm run preview:fixture</code> (100% synthetic data): Rich media (GFM tables, KaTeX, inline image &amp; playable video, <code>file://</code> links) → live background subagents &amp; approvals → 3-agent <code>/usage</code> quota hub → 4× A100 GPU telemetry → Dark Mode.</sub>
</p>

| Light Mode (Tables, KaTeX, Inline Image & Video) | Dark Mode (Live Background Subagents & Approvals) |
| :---: | :---: |
| <img src="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-preview-light-en.png" alt="SCOPE Light Mode preview (English UI)" width="100%" /> | <img src="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-preview-dark-en.png" alt="SCOPE Dark Mode preview (English UI)" width="100%" /> |

---

## What's New in v0.3.0

- **Cross-Model Subagent Orchestration (`scope-subagent` MCP)**: Let **Codex / GPT**, **Claude Code**, and **Antigravity (`agy`)** spawn and supervise each other as subagents with live model/effort discovery (`subagent_models`), off-repo git worktree isolation (`Worktree Diff` drawer + apply/cleanup), delegated parent-agent approvals (`subagent_approve`), and native inline progress bars.
- **Outbound-Only Peer Federation (`scope peer`)**: Drive another SCOPE instance's remote hosts and web terminals (`peer:<id>/<alias>`, `scope peer exec|shell`) over its Private Gateway with zero SSH key exchange, strict host/path allowlists, and keystroke/payload egress leak guards.
- **Plugin Protocol v3 & Companion Plugin Ecosystem**: Built-in opt-in plugins (**Google Colab CU & GPU**, **Git Worktree**, **Agent Collab**, **Aliyun DLC**) plus sanitized full-stack companion packages in `examples/plugins/`: **Feishu / Lark Meeting & Task Gateway** (`feishu-gateway`, Protocol v3 live SSE topbar panel) and **Cloudflare Email Agent Gateway** (`mail-gateway`, Protocol v2).
- **Mermaid Diagrams, Universal Copy, Customizable Layout Proportions & Mobile UX Overhaul**: Lazy-loaded Mermaid SVG rendering, one-click copy on every code/tool/diff/subagent block, draggable desktop/mobile splitters & layout presets, `visualViewport`-aware mobile scroll physics, built-in Web File Preview & Download drawer, Same-Task Session Handoff, Global Multi-Agent Search, and POSIX `@local` Codex Device Auth.

---

## Why SCOPE?

- **Zero telemetry, zero cloud relay, zero Claude credential reads**: 100% self-hosted on your own machine (`127.0.0.1` loopback by default, ~8 MB package, only 2 runtime dependencies `ws` and `nodemailer`). Session transcripts stay strictly on your own hosts; Claude Code quotas are read exclusively via the unmodified official `claude -p /usage` CLI (never reads `~/.claude/.credentials.json` or macOS Keychain).
- **Cross-model subagent orchestration (`scope-subagent` MCP)**: Empower Codex, Claude Code, and Antigravity to delegate specialized subtasks across different models and providers in isolated off-repo git worktrees, inspect unified step-by-step workflows and diffs in the slide-over drawer, and delegate approvals directly to the parent agent.
- **Outbound-only Peer Federation (`scope peer`)**: Link multiple SCOPE nodes over HTTPS Private Gateways without sharing SSH keys, complete with `allowedHosts`/`allowedCwdPrefixes` enforcement, federated Peer Terminals, and real-time egress scanning for secrets and local identifiers.
- **3-minute phone & remote access (Tailscale Serve or Cloudflare Custom Domain)**: Built-in `scope start --gateway`, `scope expose tailscale`, `scope expose cloudflare --domain scope.yourdomain.com`, `scope devices`, and one-click scripts (`scripts/setup-remote-tailscale.sh`, `scripts/setup-remote-cloudflare.sh`, `scripts/enable-private-access.ps1`, `scripts/setup-remote-cloudflare.ps1`) deliver mobile-ready PWA control, single-use `?scope_login=` links, 90-day revocable Trusted Devices, and authenticated `/scope-port/<port>/` proxying with zero open inbound ports.
- **One monitor for all agent sessions + Same-Task Handoff**: Automatically discovers native sessions started in VS Code, terminals, or `tmux` (`~/.codex/sessions`, `~/.claude/projects`, `~/.gemini/antigravity-cli`), resumes them by native session ID, preserves drafts/attachments across switches, and hands off full task context seamlessly between Codex, Claude Code, and Antigravity (`Task Handoff`).
- **Live streaming, approvals, global search & background subagents**: Approve file edits and shell commands, answer interactive forms (`requestUserInput`, `AskUserQuestion`, ACP forms), search across all sessions & chat logs globally, queue follow-up messages, switch models/reasoning effort, interrupt turns safely without killing background bash jobs, and watch live **background & cross-model subagents** in real time.
- **Multi-agent account hub & live `/usage` quotas**: Inspect login state and live remaining subscription quotas across **Codex** (`app-server` rate limits, multi-profile failover, and POSIX `@local` Device Auth), **Claude Code** (official `claude -p /usage --output-format json --no-session-persistence --strict-mcp-config`, zero credentials read), and **Antigravity** (grouped 5h / weekly quota via `agy -p /usage --output-format json` + isolated `~/.agy-profiles/*` switching), plus one-click built-in Web SSH Terminal login.
- **GPU ownership & session concurrency pool**: Live `nvidia-smi` telemetry and training/evaluation process trees are matched to the sessions owning each GPU. Manage long-running Codex sessions with per-host resident pools and explicit session pinning (**Reserve**).
- **Rich media, Mermaid, Web File Preview & customizable workspace**: Renders **Mermaid** diagrams, KaTeX math, GFM tables, universal one-click code/tool copy, inline remote images, range-streamed HTML5 videos, built-in **Web File Preview & Download Drawer**, and customizable panel proportions & draggable splitters on both desktop and mobile. One-click **Sync SCOPE Protocol** injects formatting & subagent rules cleanly into `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`, and `~/.gemini/config/GEMINI.md`.
- **Independent CLI update proxy & local-first privacy**: Configure separate shell pre-commands per host for agent API traffic (`preLaunchCommand`) vs. CLI version checks and updates (`updatePreCommand`). Every SSH host, secret (`0600`), gateway token, and local leak denylist stays strictly inside your git-ignored `.scope/` directory.

```mermaid
flowchart LR
  UI["Browser UI (127.0.0.1:3000)\nLight / Dark, EN / 中文"] <-->|HTTP / SSE / WS| Bridge["Local Bridge (127.0.0.1:4815)\nAuth, Quota, Scheduler, Plugins, Relay"]
  Bridge -->|Local app-server / probes| Local["This Workstation"]
  Bridge -->|OpenSSH| Remote1["GPU Host A (Linux)\nCodex / Claude / AGY / GPUs"]
  Bridge -->|OpenSSH| Remote2["GPU Host B (Linux)\nCodex / Claude / AGY / GPUs"]
  Remote1 -.->|"Loopback SSH -R tunnel\n(scope-notify MCP)"| Bridge
```

---

## Multi-Agent Support Matrix

| Capability | Codex | Claude Code | Antigravity (`agy`) | DSH |
| --- | --- | --- | --- | --- |
| Live streaming & native session resume | Yes (`app-server` & local) | Yes (`stream-json`) | Yes (`ACP`) | Headless single-turn |
| Interactive approvals & question forms | Yes | Yes | Yes | — |
| Model & reasoning effort switching | Yes | Yes | Yes | Profile-based |
| Live subscription remaining quota (`/usage`) | Yes (5h / 7d + multi-profile) | Yes (official `claude -p /usage` CLI, zero tokens) | Yes (grouped 5h / weekly) | — |
| Background & cross-model subagents | Rollout tree + `scope-subagent` MCP | Native `subagents/` + `scope-subagent` MCP | ACP children + `scope-subagent` MCP | — |
| Same-task session handoff | Yes | Yes | Yes (with profile selection) | — |
| Slash commands & project skills | Yes (`skills/list` + `/compact`) | Yes (live CLI commands + `/context`) | Yes (ACP session commands) | — |
| External terminal / VS Code observation | Yes (read-only watch) | TTY lock + history scan | TTY lock + history scan | — |
| Remote CLI check / install / upgrade | Yes (safe hot-switch + `@local` Device Auth) | Yes | Version check + profile switch | Yes |

---

## Built-In & Companion Plugins (Protocol v3)

Extend SCOPE without modifying core code via declarative `scope-plugin.json` manifests (Protocol v1 / v2 / v3 with SHA-256 receipts, encrypted secrets, SSE live topbar panels, and capability-gated host services):

| Plugin | Type | Protocol | Highlights |
| --- | --- | --- | --- |
| **`google-colab`** | Built-in (opt-in) | v3 | Live Colab Pro/Pro+ compute unit (CU) balances, subscription tier, and active GPU/TPU runtime status in the topbar |
| **`git-worktree`** | Built-in (opt-in) | v3 | One-click Git worktree creation, branch isolation, status inspection, and safe cleanup |
| **`agent-collab`** | Built-in (opt-in) | v3 | Cross-agent task collaboration, session discovery, and direct message routing |
| **`aliyun-dlc`** | Built-in (opt-in) | v1 | Aliyun DLC GPU job monitoring and status inspection |
| **`feishu-gateway`** (`examples/plugins/feishu-gateway`) | Companion | v3 | Feishu / Lark WebSocket bot + meeting audio capture (`client/meeting_capture.py`) + live SSE topbar panel + atomic concurrent session quota |
| **`mail-gateway`** (`examples/plugins/mail-gateway`) | Companion | v2 | Self-hosted Cloudflare Email Routing + Worker + HMAC-signed loopback daemon (`xmaild`) for inbox viewing and trusted owner-only agent email dispatch |
| **`hello-scope`** (`examples/plugins/hello`) | Starter | v1 | Minimal reference plugin for testing `scope plugin inspect / add / list / remove` |

### Plugin Video Demos (100% Synthetic Sanitized Data)

Click any thumbnail below to play the HD real-UI walkthrough in the **[Plugin Video Gallery](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=en)** (all recorded from `npx @godchaser/scope preview` with 100% synthetic data—zero real accounts, third-party tenant IDs, or secrets):

| Google Colab (`google-colab`, v3) | Feishu Gateway — Feishu ⇄ SCOPE Sync (`feishu-gateway`, v3) |
| :---: | :---: |
| [![Watch Google Colab plugin demo](https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/plugin-colab-thumb.png)](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=en#colab)<br/><sub>[▶ Watch Video](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=en#colab) · [Direct MP4](https://securitycfs.github.io/SCOPE/assets/plugin-colab-demo.mp4)</sub> | [![Watch Feishu Gateway plugin demo](https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/plugin-feishu-thumb.png)](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=en#feishu)<br/><sub>[▶ Watch Video](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=en#feishu) · [Direct MP4](https://securitycfs.github.io/SCOPE/assets/plugin-feishu-demo.mp4)</sub> |

| Git Worktree & Diff (`git-worktree`, v2) | Multi-Agent Collab (`agent-collab`, v2) | Cloudflare Mail Gateway (`mail-gateway`, v2) |
| :---: | :---: | :---: |
| [![Watch Git Worktree plugin demo](https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/plugin-worktree-thumb.png)](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=en#worktree)<br/><sub>[▶ Watch Video](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=en#worktree) · [MP4](https://securitycfs.github.io/SCOPE/assets/plugin-worktree-demo.mp4)</sub> | [![Watch Agent Collab plugin demo](https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/plugin-collab-thumb.png)](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=en#collab)<br/><sub>[▶ Watch Video](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=en#collab) · [MP4](https://securitycfs.github.io/SCOPE/assets/plugin-collab-demo.mp4)</sub> | [![Watch Mail Gateway plugin demo](https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/plugin-mail-thumb.png)](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=en#mail)<br/><sub>[▶ Watch Video](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=en#mail) · [MP4](https://securitycfs.github.io/SCOPE/assets/plugin-mail-demo.mp4)</sub> |

---

## Quickstart

### Requirements

- **Control machine (running SCOPE)**: Windows, macOS, or Linux with **Node.js `>= 22.13`**, **Python 3**, and **OpenSSH (`ssh`)**
- **Remote servers**: Linux with **Python 3**, key-based non-interactive SSH (`BatchMode=yes`), and `tmux` (for durable Codex sessions)
- **Agent CLIs**: Installed on the target machines where you run them (`codex`, `claude`, `agy`, or optional `dsh`)

### Option A: Run via npm Package (`@godchaser/scope`)

```sh
# Install globally
npm install -g @godchaser/scope
scope

# Or try zero-SSH interactive preview immediately:
npx @godchaser/scope preview --en
```

### Option B: Remote & Phone Access (Tailscale Serve or Custom Cloudflare Domain)

```sh
# Track 1: Private Tailnet HTTPS (no domain needed, ~2 min)
scope start --gateway
scope expose tailscale
scope token --show

# Track 2: Custom Domain + Cloudflare Tunnel + Zero Trust Access (~3 min, zero open ports)
cloudflared tunnel login
scope expose cloudflare --domain scope.yourdomain.com
scope service install --with-gateway --with-cloudflared --tunnel scope-hub
scope token --url https://scope.yourdomain.com
```

> Full step-by-step instructions (including Cloudflare Access double-auth policy rules and `/scope-port/<port>/` remote dev-server proxying): **[Remote & Mobile Access Guide](https://github.com/securityCFS/SCOPE/blob/main/docs/remote-access.md)**.

### Option C: Clone & Run from Source

```sh
git clone https://github.com/securityCFS/SCOPE.git scope
cd scope
npm ci
npm run scope
```

Open **http://localhost:3000/**. Both the Web UI (`3000`) and Bridge (`4815`) bind strictly to `127.0.0.1`.

> Want to preview the full UI locally without connecting any SSH hosts? Run `SCOPE_PREVIEW_LOCALE=en npm run preview:fixture` (or `scope preview --en`) and open `http://127.0.0.1:3001/`.

---

## Optional Local Configuration

All runtime state—host pre-launch commands, SMTP secrets (`0600`), remote tunnels, gateway tokens, and installed plugins—lives inside the git-ignored `.scope/` directory:

- Copy `examples/deployment.example.json` to `.scope/deployment.json` only if you want to opt into optional integrations (`taskQueue`, `dlcHostname`, `proxyBootstrapHosts`, or legacy `emailTunnelHost`).
- Copy `examples/leak-denylist.example.json` to `.scope/leak-denylist.json` to block organization-specific hostnames, IPs, or codenames during `npm run export:opensource -- --check`.

---

## Documentation

- **[Remote & Mobile Access Guide (Tailscale Serve & Cloudflare Custom Domain)](https://github.com/securityCFS/SCOPE/blob/main/docs/remote-access.md)** — Zero-telemetry privacy model, 2-minute Tailscale Serve, 3-minute Cloudflare Tunnel + Zero Trust Access double auth, `systemd --user` persistence, and `/scope-port/<port>/` proxying
- **[Outbound-Only Peer Federation Guide](https://github.com/securityCFS/SCOPE/blob/main/docs/peer-federation.md)** — Connect multiple SCOPE bridges (`peer:<id>/<alias>`) with zero SSH key sharing, allowlists, egress leak guard, and federated Peer Terminals (`scope peer`)
- **[Complete Deployment Guide](https://github.com/securityCFS/SCOPE/blob/main/docs/deployment.md)** — Workstation mode, persistent Linux `systemd --user` server deployment, Tailscale / Cloudflare / LAN HTTPS gateways, SSH/proxy setup, concurrency pools, multi-agent quotas, operations, and troubleshooting
- **[Plugin Integration & Development Guide (Protocol v1 / v2 / v3)](https://github.com/securityCFS/SCOPE/blob/main/docs/plugin-protocol.md)** — End-to-end guide to authoring, inspecting, installing, calling, and securing SCOPE plugins (including encrypted secrets, SSE topbar panels, and companion gateways)
- [Quickstart & SSH Setup](https://github.com/securityCFS/SCOPE/blob/main/docs/getting-started.md) — Short setup reference
- [Agents, Sessions & Approvals](https://github.com/securityCFS/SCOPE/blob/main/docs/agents-and-sessions.md) — Codex multi-account failover, Claude/AGY streaming, attachments, and reversible archiving
- [Email Notifications & Remote Bootstrap](https://github.com/securityCFS/SCOPE/blob/main/docs/notifications-and-remote.md) — Web SMTP presets and non-root `scope-notify` MCP deployment
- [Architecture Overview](https://github.com/securityCFS/SCOPE/blob/main/docs/architecture.md) — Module layout for contributors
- [Contributing](https://github.com/securityCFS/SCOPE/blob/main/CONTRIBUTING.md) / [Security Model](https://github.com/securityCFS/SCOPE/blob/main/SECURITY.md)

---

## Roadmap

- [x] **Self-hosted Remote Access & Mobile Control**: Built-in Private Gateway (`scope start --gateway`), one-command Tailscale Serve (`scope expose tailscale`), Cloudflare Custom Domain Tunnel + Zero Trust Access (`scope expose cloudflare`), responsive mobile viewport/scroll physics, and authenticated `/scope-port/<port>/` dev-server proxy.
- [x] **Cross-Model Subagent Orchestration & Peer Federation**: `scope-subagent` MCP (Codex ↔ Claude Code ↔ Antigravity with selectable models/effort, off-repo worktrees, delegated parent approvals) and outbound-only `scope peer` federation with keystroke egress guards.
- [x] **Customizable Workspace & Rich Reading Craft**: Customizable layout proportions modal + draggable desktop/mobile splitters, Mermaid diagram visualization, universal one-click code copy, and built-in Web File Preview & Download drawer.
- [x] **Plugin Protocol v3 & Companion Gateways**: Built-in `google-colab`, `git-worktree`, `agent-collab`, `aliyun-dlc`, plus open-source `feishu-gateway` (Lark/Feishu WebSocket + meeting copilot) and `mail-gateway` (Cloudflare Email Routing) companion plugins.
- [ ] **Broader IDE & Editor Integrations**: Native jump-to-line and session handoff beyond VS Code Remote SSH—including Cursor, Windsurf, JetBrains Gateway, Zed, and Neovim.
- [ ] **More Cluster Schedulers & Messaging Channels**: Slurm / Kubernetes / Ray cluster plugins and additional bot connectors (Slack, Discord, Telegram, DingTalk).

---

## Contributing

Issues, feature proposals, plugins, and pull requests are warmly welcome! Whether you are reporting a bug, improving documentation, adding an IDE/agent adapter, or shaping the roadmap:

- Open an [Issue](https://github.com/securityCFS/SCOPE/issues) for bugs, ideas, or workflow requests.
- Submit a [Pull Request](https://github.com/securityCFS/SCOPE/pulls) following [CONTRIBUTING.md](https://github.com/securityCFS/SCOPE/blob/main/CONTRIBUTING.md).
- Star the repo if SCOPE helps keep your agent sessions under control.

---

## Development & Verification

```sh
npm run typecheck
npm run build
npm run test:unit
npm run lint
npm run export:opensource -- --check
```

## License

[MIT](https://github.com/securityCFS/SCOPE/blob/main/LICENSE)
