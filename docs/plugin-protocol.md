# SCOPE Plugin Integration & Development Guide (Protocol v1 / v2 / v3)

[English](./plugin-protocol.md) | [简体中文](./plugin-protocol.zh-CN.md)

> **SCOPE — One monitor for all agent sessions.**  
> Extend SCOPE with opt-in Git Worktree isolation, cross-agent collaboration, real-time meeting copilots (e.g., Feishu), cluster monitors, experiment trackers, GPU job inspectors, or team workflows without bloating the core codebase. Protocol v3 is 100% backward-compatible with v1 and v2.

> **Security & Trust Boundary**: External plugins execute **in-process** inside the Bridge Node.js runtime with the same filesystem, network, and SSH privileges as SCOPE itself. `capabilities` and `permissions` in `scope-plugin.json` are declarative UI disclosures—**not a sandbox**. Only inspect, install, and enable plugin source code you trust.

---

## 1. Architecture & Plugin Lifecycle

```mermaid
flowchart LR
  Dev["Local Plugin Folder\nscope-plugin.json + index.mjs"]
  CLI["npm run plugin -- inspect / add"]
  Store[".scope/extensions/<id>/\ncopied files (0600) + receipt.json (SHA-256)"]
  Settings[".scope/plugin-data/<id>/settings.json\n(enabled, config, revision)"]
  Bridge["Bridge Startup\nloadExternalPlugins() -> digest verify -> import()"]
  Runtime["apply(ctx)\nctx.config · ctx.action() · ctx.onDispose()"]
  UI["Settings -> Plugins\nPluginCard (config form + action buttons + JSON result)"]

  Dev --> CLI --> Store --> Bridge --> Runtime
  Settings <--> Bridge
  Bridge <-->|/api/plugins/*| UI
```

### Runtime State Machine
Every external plugin moves cleanly through 5 states:
- `disabled`: Installed, not enabled in Settings (or Bridge stopped). No code is imported.
- `loading`: Re-verifying SHA-256 package integrity, importing ESM entry, running `apply(ctx)`.
- `idle`: Ready to execute actions declared in `manifest.actions`.
- `running`: Currently executing an action (concurrent invocations and config writes return `409 Conflict`).
- `error`: Integrity mismatch, missing action registration, or exception inside `apply(ctx)`.

Whenever you disable a plugin, save updated settings, or shut down the Bridge, SCOPE increments an internal mount generation and runs all registered `ctx.onDispose(fn)` callbacks in **reverse order** to clean up timers, sockets, or child processes.

---

## 2. Quickstart: Try the Bundled Example Plugin

From the repository root on the machine running SCOPE:

```sh
# 1. Validate manifest, file allowlist, size limits, and compute SHA-256 digest (executes zero code)
npm run plugin -- inspect ./examples/plugins/hello

# 2. Install into .scope/extensions/hello-scope/
npm run plugin -- add ./examples/plugins/hello

# 3. Verify installed packages and digests
npm run plugin -- list
```

Next:
1. Restart SCOPE (`npm run scope` or `node bridge/start.mjs --skip-build`).
2. Open **Settings → Plugins** and click **Refresh**.
3. Check **Enable plugin**, edit the **Greeting** field if desired, and click **Save plugin settings**.
4. Click **Test plugin** to run its action and view the returned JSON.

To uninstall later:
1. Uncheck **Enable plugin** and save in **Settings → Plugins**.
2. Run:
   ```sh
   npm run plugin -- remove hello-scope
   ```
   *(This archives the package into `.scope/extensions-removed/` and preserves `.scope/plugin-data/hello-scope/settings.json` in case you reinstall.)*
3. Restart SCOPE.

---

## 3. Complete `scope-plugin.json` Manifest Specification

Every external plugin directory must contain `scope-plugin.json` at its root plus the `.mjs` entry file and any listed helper files.

### Valid Minimal Example

```json
{
  "protocolVersion": 1,
  "id": "slurm-inspector",
  "name": "Slurm Queue Inspector",
  "version": "1.0.0",
  "description": "Inspect running and pending Slurm GPU jobs on a configured SSH host.",
  "entry": "index.mjs",
  "files": ["index.mjs"],
  "capabilities": ["ssh:read", "jobs:read"],
  "permissions": [
    "Runs inside the SCOPE Bridge Node.js process",
    "Executes read-only squeue over SSH on the selected host"
  ],
  "settings": [
    {
      "key": "host",
      "type": "ssh-host",
      "label": "Slurm Login Host",
      "placeholder": "gpu-login",
      "requiredWhenEnabled": true
    },
    {
      "key": "partition",
      "type": "text",
      "label": "Partition Filter (optional)",
      "default": ""
    }
  ],
  "actions": [
    {
      "id": "list-jobs",
      "label": "Inspect Slurm Queue",
      "result": "json/v1"
    }
  ]
}
```

### Exact Validation Rules (`bridge/plugins/package.mjs`)

| Field | Required | Validation Rule |
| --- | --- | --- |
| `protocolVersion` | Yes | Integer `1`, `2`, or `3` |
| `id` | Yes | Matches `/^[a-z][a-z0-9-]{1,63}$/` (2–64 chars). Cannot collide with built-in IDs (`aliyun-dlc`, `git-worktree`, `agent-collab`) |
| `name`, `version`, `description` | Yes | Non-empty strings, max `1000` chars each |
| `entry` | Yes | Must end with `.mjs` and appear in `files` |
| `files` | Yes | Explicit list of `1–100` relative POSIX paths (`/`). Allowed extensions: `.mjs`, `.js`, `.json`, `.md`, `.css`, `.svg`. Must **not** include `scope-plugin.json` or `receipt.json` |
| `capabilities` | Yes | Array of strings (each `<= 500` chars); may be `[]` |
| `permissions` | Yes | Array of human-readable permission disclosure strings (each `<= 500` chars) shown in the UI card |
| `settings` | Yes | Array of field descriptors (may be `[]`); unique `key` matching `/^[a-z][a-zA-Z0-9-]{0,63}$/` |
| `settings[].type` | Yes | v1: `"text"`, `"ssh-host"`; v2 adds `"boolean"`, `"select"`; v3 adds `"secret"` (write-only masked credential; hardcoded non-empty `default` is rejected) |
| `settings[].label` | Yes | String label displayed in the UI form |
| `settings[].default` | No | Optional default string value (max runtime value length: `4096`) |
| `settings[].placeholder` | No | Optional input placeholder string |
| `settings[].requiredWhenEnabled` | No | Boolean; prevents enabling/saving without a non-empty value |
| `actions` | Yes | Array of `{ id, label, result }` (unique `id` matching `/^[a-z][a-z0-9-]{1,63}$/`, string `label`, string `result` such as `"json/v1"`) |
| `view` | **Forbidden for external** | Must be **omitted** in external plugins (`m.view` is reserved for built-in views like `submission-tracker/v1`); external action output renders as formatted JSON in `PluginCard` |

### Packaging & Security Constraints
- **File size limits**: Max `2 MB` per individual file, `10 MB` total package size, max `100` files.
- **No symlinks or junctions**: Every directory segment and file is checked via `lstatSync`; symlinks are rejected.
- **Blocked paths**: Paths containing `node_modules`, `.git`, `.scope`, Windows reserved device names (`con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`), case-insensitive duplicates, or common secret filenames (`auth.json`, `credentials.json`, `secret(s).json`, `token(s).json`, `config.json`) are rejected.
- **Zero `npm install` on import**: Bundle any third-party packages into your `.mjs` entry beforehand (e.g., via `esbuild` or `rolldown`), or use Node.js 22 built-in modules (`node:child_process`, `node:fs/promises`, `fetch`, etc.).
- **Tamper detection**: Modifying files inside `.scope/extensions/<id>/` invalidates `receipt.json`'s SHA-256 `digest` and causes the plugin to refuse loading until re-imported.

---

## 4. Runtime Entry API (`apply(ctx)`)

Your `entry` `.mjs` file must export a function `apply(ctx)` (sync or `async`):

```js
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function apply(ctx) {
  const host = ctx.config.host;
  const partition = ctx.config.partition?.trim() || "";

  // Optional background polling with guaranteed cleanup:
  let lastCheckedAt = null;
  const heartbeat = setInterval(() => {
    lastCheckedAt = new Date().toISOString();
  }, 60_000);
  heartbeat.unref?.();
  ctx.onDispose(() => clearInterval(heartbeat));

  // Register every action declared in scope-plugin.json -> manifest.actions
  ctx.action("list-jobs", async () => {
    const sshBin = process.platform === "win32" ? "ssh.exe" : "ssh";
    const remoteCmd = partition
      ? `squeue -p '${partition.replace(/'/g, "'\\''")}' --format="%i|%j|%T|%M|%R" --noheader`
      : `squeue --me --format="%i|%j|%T|%M|%R" --noheader`;

    const { stdout } = await execFileAsync(
      sshBin,
      ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", host, remoteCmd],
      { timeout: 15_000, windowsHide: true },
    );

    const jobs = stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [jobId, name, state, elapsed, reason] = line.split("|");
        return { jobId, name, state, elapsed, reason };
      });

    return {
      host,
      partition: partition || "all",
      checkedAt: new Date().toISOString(),
      heartbeat: lastCheckedAt,
      count: jobs.length,
      jobs,
    };
  });
}
```

### `ctx` Reference

| Member | Behavior |
| --- | --- |
| `ctx.config` | Validated settings object (`Record<string, string>`) matching `manifest.settings` (includes stored plaintext values for `"secret"` fields at runtime while API responses stay redacted). Re-created whenever the user saves new settings. |
| `ctx.dataDir` | Protocol v3+: plugin-scoped persistent state directory (`.scope/plugin-data/<id>/`) for storing local state such as meeting logs or bindings. |
| `ctx.host` | Protocol v2+: capability-gated Bridge services mounted strictly according to `manifest.capabilities`. |
| `ctx.action(id, handler)` | Registers `async (input) => jsonValue` for a declared `manifest.actions[].id`. **All** declared actions must be registered before `apply(ctx)` resolves, otherwise the plugin enters `error` state. |
| `ctx.onDispose(fn)` | Registers a cleanup function (sync or async) called in reverse order on disable, settings reload, or Bridge shutdown. |

**Best practices for plugin authors**:
- Always pass `BatchMode=yes` and explicit timeouts when invoking `ssh` or HTTP endpoints; never hang waiting for interactive stdin.
- Call `.unref()` on background timers and always clear them in `ctx.onDispose(...)`.
- Never return raw API keys, OAuth tokens, or private key material from action handlers—the UI displays action return values verbatim in `<pre>`.
- Validate and shell-quote any user-supplied `ctx.config` values before passing them to remote shell commands.

---

## 5. CLI & HTTP API Reference

### Plugin Management CLI (`npm run plugin -- ...`)

| Command | Effect |
| --- | --- |
| `npm run plugin -- inspect <dir>` | Reads manifest & files only (executes zero code); prints manifest, SHA-256 digest, byte size, and trust warning |
| `npm run plugin -- add <dir>` | Atomically copies validated files (`0600`) and `receipt.json` into `.scope/extensions/<id>/` (refuses overwrite—remove old version first) |
| `npm run plugin -- list` | Lists all installed external packages, manifests, digests, and integrity errors |
| `npm run plugin -- remove <id>` | Archives `.scope/extensions/<id>/` to `.scope/extensions-removed/` while keeping `.scope/plugin-data/<id>/settings.json` |

### Bridge HTTP Endpoints (`127.0.0.1:4815`)

All plugin endpoints return `Cache-Control: no-store`.

| Endpoint | Request Body | Success | Common Error Codes |
| --- | --- | --- | --- |
| `GET /api/plugins` | — | `200 { protocolVersion: 3, supportedProtocolVersions: [1, 2, 3], plugins: [...], loadErrors: [...] }` | — |
| `GET /api/plugins/slots` | — | `200 { protocolVersion: 3, newSession: [...], conversationPanels: [...], topbarPanels: [...] }` | — |
| `GET /api/plugins/:id/config` | — | `200 { manifest, source, enabled, config, configuredSecrets?, revision, status }` (`secret` fields redacted to `""`) | `404` unknown plugin |
| `POST /api/plugins/:id/config` | `{ enabled: boolean, config: {...}, revision: number, clearSecrets?: string[] }` | `200` updated redacted descriptor with incremented `revision` | `400` validation error; `409` stale `revision` or action running |
| `GET /api/plugins/:id/status` | — | `200 { state, result }` | `404` unknown plugin |
| `GET /api/plugins/:id/events` | Query: `?since=<seq>&replay=1`; Header: `Last-Event-ID` | `200 text/event-stream` (SSE live events + 25s heartbeat) | `403` missing `events:publish`; `404` unknown plugin; `409` disabled/not ready; `429` too many subscribers |
| `POST /api/plugins/:id/actions/:action` | JSON object (`{}` default) | `200` (external or Protocol v2+ plugin) / `202` (v1 built-in async scan) | `404` unknown plugin/action; `409` plugin disabled, loading, or busy |

---

## 6. Going Further: Built-in Views & Integrating New Agent Providers

Because SCOPE's core positioning is **One monitor for all agent sessions**, there are two extension tiers:

1. **External Plugins (`scope-plugin.json` + `apply(ctx)`)** — Best for cluster/job trackers, WandB/MLflow/Slurm inspectors, custom host diagnostics, and team utilities without modifying SCOPE's source.
2. **Core Contributions (New Agent Providers or Custom Views)**:
   - **Adding a new Agent CLI** (e.g., Aider, OpenCode, Goose, or custom enterprise agents):
     - Add session discovery & transcript parsing in `bridge/session-catalog/probe.py` (and a bounded history reader like `bridge/session-catalog/agy-history.py`).
     - Add an interactive or headless provider adapter in `bridge/providers/` (see `claude-interactive.py` for NDJSON `stream-json` and `antigravity-interactive.py` for ACP JSON-RPC).
     - Add optional auth & quota probing in `bridge/account-quotas.mjs`.
   - **Built-in Plugin with Custom UI View**: See `bridge/plugins/aliyun-dlc/` (`manifest.mjs`, `index.mjs`, `monitor.mjs`, `probe.mjs`) as a reference for built-in plugins registered directly on `PluginRegistry`.

### Protocol v2 Capabilities (Backward-Compatible with v1)

Protocol v2 keeps zero third-party frontend JS execution and zero overhead when disabled, while adding four lightweight primitives:

1. **Capability-gated `ctx.host` injection**:
   - `hosts:read`: `ctx.host.hosts.list()` / `get(alias)`
   - `ssh:exec`: `ctx.host.ssh.run(host, cmd, opts)` and shell-free `ctx.host.ssh.runGit(host, cwd, gitArgs, opts)` (works across remote SSH hosts and `@local`)
   - `sessions:read`: `ctx.host.sessions.list(filter)` / `read(query)`
   - `sessions:spawn`: `ctx.host.sessions.spawn(req)` (launches native Claude Code / Codex / Antigravity sessions)
   - `plugins:call`: `ctx.host.plugins.isEnabled(id)` / `invoke(id, action, input)` (loose plugin-to-plugin composition)
2. **Declarative UI Slots (`manifest.slots`) & `panel/v1`**:
   - `slots.newSession`: opt-in toggle and input fields in the New Conversation dialog, invoking a pre-launch action (e.g., returning an isolated `cwd`).
   - `slots.conversationPanel`: header trigger button rendering declarative `panel/v1` responses (summary, badges, grouped items, code/diff blocks, row actions, and forms).
3. **Per-action concurrency & richer setting fields**:
   - `actions[].concurrency`: `"parallel"` for concurrent read-only queries or `"serial"` (default).
   - `settings[].type`: `"boolean"` and `"select"` alongside `"text"` and `"ssh-host"`.
4. **Agent-callable CLI (`scope plugin call`)**:
   ```sh
   scope plugin status
   scope plugin call git-worktree prepare-session --host=@local --cwd=. --branch=scope/exp-1
   scope plugin call agent-collab spawn-peer --host=@local --cwd=. --provider=codex --prompt="Independent review" --useWorktree=true
   scope plugin call agent-collab list-peers --host=@local
   ```

### Protocol v3 Capabilities (Backward-Compatible with v1 / v2)

Protocol v3 extends v2 for real-time streaming, credentialed integrations (such as Feishu Meeting Bots over WebSocket long connections), and continuous multi-turn agent orchestration while preserving zero third-party frontend JS execution and zero idle overhead:

1. **Write-only secret settings (`settings[].type = "secret"`)**:
   - Stored locally with `0600` permissions in `.scope/plugin-data/<id>/settings.json` (or `.scope/plugins/<id>.json`), exposed to plugin code via `ctx.config`, and **always redacted to `""`** in `GET /api/plugins` and `GET / POST /api/plugins/:id/config` responses (with `configuredSecrets: string[]` indicating which keys are set).
   - Saving other fields with blank secret inputs preserves existing stored secrets; explicit removal uses `clearSecrets: string[]`.
   - Manifests are forbidden from hardcoding non-empty `default` values on `secret` fields.
2. **Real-time plugin event hub & SSE (`events:publish` + `GET /api/plugins/:id/events`)**:
   - Declaring `"events:publish"` mounts `ctx.host.events`:
     - `publish(eventName, data)` (bounded 100-event ring buffer, max 64 KB per event)
     - `publishPanel(panelPayload)` (pushes a live `panel/v1` snapshot directly to open UI panels)
     - `invalidate(detail)` (notifies open `live: true` UI panels to refresh via their declared `action`)
     - `clear()` (clears buffered events)
   - Subscribers connect to `GET /api/plugins/:id/events` with automatic `Last-Event-ID` / `?since=<seq>` replay and 25s heartbeats (zero timers when idle). Disabling, reconfiguring, or stopping a plugin resets its event buffer, closes active SSE streams, and blocks stale mount generations from publishing.
3. **Continuous session delivery & cross-project context**:
   - `sessions:send`: `ctx.host.sessions.send({ key?, host?, provider?, sessionId?, prompt, deliveryMode? })` sends follow-up turns (`turn`, `steer`, or `queue`) to existing Claude Code, Codex (`app-server`), or Antigravity sessions instead of spawning a fresh conversation each time.
   - `sessions:read` also includes `lastAssistantText` alongside `summary` for clean reply extraction.
   - `coordinator:read`: `ctx.host.coordinator.snapshot()` returns a bounded read-only cross-host snapshot (`generatedAt`, `projects`, `hosts`, GPUs, active sessions, and recent workbench tasks).
4. **Global topbar slot (`slots.topbarPanel`), live declarative panels, and `ctx.dataDir`**:
   - `slots.topbarPanel`: mounts a topbar trigger button visible workspace-wide (passing the active project's `host` and `cwd`), ideal for meeting copilots or global monitors not tied to a single conversation.
   - Setting `live: true` on `slots.conversationPanel` or `slots.topbarPanel` (requires `protocolVersion: 3` and `"events:publish"`) automatically subscribes the declarative `panel/v1` modal to `/api/plugins/:id/events` and renders a live status indicator.
   - `panel/v1` items now accept an optional `body` field for wrapped multi-line prose (transcripts, decision rationale) alongside monospace `code`.
   - External v3 plugins receive `ctx.dataDir` pointing to `.scope/plugin-data/<id>/`.

### Bundled Opt-In Plugins (Disabled by Default in Settings → Plugins)

| Plugin ID | Protocol | Purpose |
| :--- | :--- | :--- |
| `feishu-meeting` | v3 | Live Feishu / Lark Meeting Copilot over WebSocket long connection (`pbbp2`): joins meetings, streams subtitles & chat, binds repos/sessions for real-time decisions, posts summaries back to meeting chat, and dispatches implementations (composes with `git-worktree`) |
| `google-colab` | v3 | Live Google Colab Compute Units balance, burn rate, and active GPU/TPU session inspector in the topbar |
| `git-worktree` | v2 | Opt-in isolated Git Worktree creation on new sessions, worktree manager, on-demand diff, and safe cleanup |
| `agent-collab` | v2 | Cross-agent lineage across CC / Codex / AGY, summary handoff, parallel fanout, and peer summary retrieval (composes with `git-worktree`) |
| `aliyun-dlc` | v1 | Read-only submission tracking and job status |

#### Feishu Meeting Copilot (`feishu-meeting`) Setup Checklist

1. Create a **Custom App** in the [Feishu Open Platform](https://open.feishu.cn/) (or Lark Open Platform) and enable **Bot** capability.
2. Grant VC permissions: `vc:meeting.bot.join:write`, `vc:meeting.message:write` (and event visibility for target users).
3. Under **Events & Callbacks**, select **Persistent Connection (WebSocket)** — no public domain or port forwarding required — and subscribe to:
   - `vc.bot.meeting_activity_v1` (live subtitles & in-meeting chat)
   - `vc.bot.meeting_invited_v1` (optional auto-join when invited)
   - `vc.bot.meeting_ended_v1` (optional meeting end detection)
4. Publish a new app version, then enable **Feishu Meeting Copilot** in SCOPE **Settings → Plugins** with your `App ID` and `App Secret` (stored locally with `0600` permissions and redacted on read). Ensure target meetings allow AI summary and AI bots to join.
