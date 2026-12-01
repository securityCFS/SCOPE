# SCOPE 插件接入与开发指南（Protocol v1 / v2 / v3）

[English](./plugin-protocol.md) | [简体中文](./plugin-protocol.zh-CN.md)

> **SCOPE — One monitor for all agent sessions.**  
> 无需修改核心源码，即可通过 SCOPE 插件机制接入 Git Worktree 隔离、跨 Agent 协同、实时线上会议助手（如飞书会议）、集群调度器（Slurm / K8s / DLC）、实验看板或团队内部工作流。Protocol v3 完全向下兼容 v1 与 v2。

> **安全边界声明**：本地导入的外部插件运行在 **Bridge 同一个 Node.js 进程** 中，拥有与 SCOPE 相同的本机文件、网络和 SSH 访问权限。清单里的 `capabilities` 与 `permissions` 仅用于在设置页向用户明示用途，**不是沙箱隔离**。请仅导入和启用经过源码审计的插件。

---

## 1. 插件架构与生命周期

```mermaid
flowchart LR
  Dev["本地插件目录\nscope-plugin.json + index.mjs"]
  CLI["npm run plugin -- inspect / add"]
  Store[".scope/extensions/<id>/\n复制代码 (0600) + receipt.json (SHA-256)"]
  Settings[".scope/plugin-data/<id>/settings.json\n(enabled, config, revision)"]
  Bridge["Bridge 启动\nloadExternalPlugins() -> 哈希校验 -> import()"]
  Runtime["apply(ctx)\nctx.config · ctx.action() · ctx.onDispose()"]
  UI["设置 -> 插件扩展\nPluginCard（表单配置 + 操作按钮 + JSON 结果）"]

  Dev --> CLI --> Store --> Bridge --> Runtime
  Settings <--> Bridge
  Bridge <-->|/api/plugins/*| UI
```

### 运行状态流转
每个外部插件拥有 5 种明确状态：
- `disabled`：已安装但未启用（或 Bridge 已停止），**不会执行 `import()`**。
- `loading`：正在重新校验目录 SHA-256 完整性、加载 ESM 入口并执行 `apply(ctx)`。
- `idle`：已就绪，可响应 `manifest.actions` 中声明的操作。
- `running`：正在执行某个操作（期间并发触发操作或保存配置将返回 `409 Conflict`）。
- `error`：完整性校验失败、未注册全部声明操作，或 `apply(ctx)` 抛错。

每当用户停用插件、保存新配置或 Bridge 退出时，SCOPE 会递增挂载代数，并按 **逆序** 调用所有通过 `ctx.onDispose(fn)` 注册的清理函数，安全释放定时器、Socket 或子进程。

---

## 2. 快速上手：体验内置示例插件

在运行 SCOPE 的电脑上进入仓库根目录执行：

```sh
# 1. 只读检查清单、文件白名单、大小限制与 SHA-256 摘要（不执行任何插件代码）
npm run plugin -- inspect ./examples/plugins/hello

# 2. 安装到 .scope/extensions/hello-scope/
npm run plugin -- add ./examples/plugins/hello

# 3. 查看已安装插件与摘要状态
npm run plugin -- list
```

随后：
1. 重启 SCOPE（`npm run scope` 或 `node bridge/start.mjs --skip-build`）。
2. 打开 **设置 → 插件扩展**，点击 **刷新**。
3. 勾选 **启用插件**，按需修改 **问候语**，点击 **保存插件设置**。
4. 点击 **测试插件** 触发操作，页面下方会直接展示格式化后的 JSON 返回结果。

卸载流程：
1. 先在 **设置 → 插件扩展** 中取消勾选 **启用插件** 并保存。
2. 执行卸载命令：
   ```sh
   npm run plugin -- remove hello-scope
   ```
   *（卸载会将代码移入 `.scope/extensions-removed/` 归档，并保留 `.scope/plugin-data/hello-scope/settings.json`，便于后续重装恢复配置。）*
3. 重启 SCOPE。

---

## 3. `scope-plugin.json` 清单完整规范

外部插件包目录下必须包含根目录的 `scope-plugin.json`，以及在 `files` 中显式列出的 ESM `.mjs` 入口与辅助文件。

### 标准完整示例

```json
{
  "protocolVersion": 1,
  "id": "slurm-inspector",
  "name": "Slurm 队列巡检",
  "version": "1.0.0",
  "description": "通过 SSH 只读查看指定登录节点上的 Slurm GPU 作业队列。",
  "entry": "index.mjs",
  "files": ["index.mjs"],
  "capabilities": ["ssh:read", "jobs:read"],
  "permissions": [
    "在 SCOPE Bridge Node.js 进程内运行",
    "在所选 SSH 主机上执行只读 squeue 查询"
  ],
  "settings": [
    {
      "key": "host",
      "type": "ssh-host",
      "label": "Slurm 登录主机",
      "placeholder": "gpu-login",
      "requiredWhenEnabled": true
    },
    {
      "key": "partition",
      "type": "text",
      "label": "分区过滤（可选）",
      "default": ""
    }
  ],
  "actions": [
    {
      "id": "list-jobs",
      "label": "查询 Slurm 队列",
      "result": "json/v1"
    }
  ]
}
```

### 校验规则明细（与 `bridge/plugins/package.mjs` 一一对应）

| 字段 | 必填 | 校验规则 |
| --- | --- | --- |
| `protocolVersion` | 是 | 整数 `1`、`2` 或 `3` |
| `id` | 是 | 匹配 `/^[a-z][a-z0-9-]{1,63}$/`（2–64 字符），不能与内置插件 ID（`aliyun-dlc`、`git-worktree`、`agent-collab`）冲突 |
| `name`、`version`、`description` | 是 | 非空字符串，单项不超过 `1000` 字符 |
| `entry` | 是 | 必须以 `.mjs` 结尾，且必须包含在 `files` 列表中 |
| `files` | 是 | 显式列出 `1–100` 个相对 POSIX 路径（`/` 分隔），仅允许 `.mjs`、`.js`、`.json`、`.md`、`.css`、`.svg`；**不要**把 `scope-plugin.json` 或 `receipt.json` 列入 `files` |
| `capabilities` | 是 | 字符串数组（每项 `<= 500` 字符），可为空数组 `[]` |
| `permissions` | 是 | 权限说明字符串数组（每项 `<= 500` 字符），会直接展示在设置页插件卡片中 |
| `settings` | 是 | 配置项数组（可为 `[]`），`key` 唯一且匹配 `/^[a-z][a-zA-Z0-9-]{0,63}$/` |
| `settings[].type` | 是 | v1 支持 `"text"`、`"ssh-host"`；v2 新增 `"boolean"`、`"select"`；v3 新增 `"secret"`（只写密文字段，禁止在清单里硬编码非空 `default`） |
| `settings[].label` | 是 | 设置页表单显示名称 |
| `settings[].default` | 否 | 可选默认字符串（运行时配置值最长 `4096` 字符） |
| `settings[].placeholder` | 否 | 输入框占位提示文本 |
| `settings[].requiredWhenEnabled` | 否 | 布尔值；为 `true` 时未填写则禁止启用保存 |
| `actions` | 是 | 操作数组 `{ id, label, result }`，`id` 唯一且匹配 `/^[a-z][a-z0-9-]{1,63}$/`，`result` 一般填 `"json/v1"` |
| `view` | **外部插件禁止填写** | 外部插件必须**省略** `view` 字段（自定义页面视图仅限内置插件如 `submission-tracker/v1`）；外部插件操作结果自动在卡片内以格式化 JSON 展示 |

### 包安全与打包约束
- **体积与数量限制**：最多 `100` 个文件、单文件 `<= 2 MB`、整包 `<= 10 MB`。
- **禁止符号链接**：安装与校验过程逐层使用 `lstatSync` 检查，拒绝软链接与目录联接（Junction）。
- **路径黑名单**：拒绝 `node_modules`、`.git`、`.scope`、Windows 保留设备名（`con`/`prn`/`aux`/`nul`/`com1–9`/`lpt1–9`）、大小写冲突路径，以及常见凭据文件名（`auth.json`、`credentials.json`、`secret(s).json`、`token(s).json`、`config.json`）。
- **导入时不执行 `npm install`**：若需要第三方依赖，请先通过 `esbuild` / `rolldown` 等工具打包进 `.mjs` 文件，或直接使用 Node.js 22 内置模块（`node:child_process`、`node:fs/promises`、`fetch` 等）。
- **防篡改校验**：安装时生成 SHA-256 `digest` 写入 `receipt.json`，每次挂载前重新比对；若事后直接修改 `.scope/extensions/<id>/` 内文件，插件会拒绝加载并提示重新导入。

---

## 4. 入口模块开发指南（`apply(ctx)`）

入口 `.mjs` 文件必须导出 `apply(ctx)` 函数（支持同步或 `async`）：

```js
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function apply(ctx) {
  const host = ctx.config.host;
  const partition = ctx.config.partition?.trim() || "";

  // 如需后台轮询，务必 unref() 并在 onDispose 中释放：
  let lastCheckedAt = null;
  const heartbeat = setInterval(() => {
    lastCheckedAt = new Date().toISOString();
  }, 60_000);
  heartbeat.unref?.();
  ctx.onDispose(() => clearInterval(heartbeat));

  // 必须注册 scope-plugin.json -> actions 中声明的全部操作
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

### `ctx` 运行时接口说明

| 成员 | 说明 |
| --- | --- |
| `ctx.config` | 经清单校验后的配置对象（`Record<string, string>`）；运行时可读取 `"secret"` 字段的真实密钥，而对外 HTTP 接口始终脱敏。用户保存配置后会重新挂载并传入最新配置 |
| `ctx.dataDir` | Protocol v3+：插件专属持久化目录（`.scope/plugin-data/<id>/`），用于保存会议记录、会话绑定等本地状态 |
| `ctx.host` | Protocol v2+：按 `manifest.capabilities` 门控注入的 Bridge 宿主能力 |
| `ctx.action(id, handler)` | 绑定清单中声明的 `actions[].id`，返回可 JSON 序列化的值。`apply(ctx)` 结束前必须把声明的所有操作全部注册完毕，否则进入 `error` 状态 |
| `ctx.onDispose(fn)` | 注册清理回调（支持同步/异步），在停用、重载配置或 Bridge 退出时按逆序调用 |

**插件编写最佳实践**：
- 调用 `ssh` 或 HTTP 请求时务必加 `BatchMode=yes` 与显式超时，避免阻塞卡死。
- 所有 `setInterval` / 连接句柄必须注册 `ctx.onDispose` 清理并尽量调用 `.unref()`。
- **不要**在操作返回值中输出任何 API Key、OAuth Token 或私钥内容——返回值会直接展示在设置页卡片里。
- 将 `ctx.config` 中的用户配置拼接进远端 Shell 命令前，必须做好单引号转义或参数校验。

---

## 5. CLI 命令与 HTTP API 参考

### 插件管理 CLI（`npm run plugin -- ...`）

| 命令 | 作用 |
| --- | --- |
| `npm run plugin -- inspect <目录>` | 只读校验清单、文件列表、体积并计算 SHA-256 摘要（不执行插件代码） |
| `npm run plugin -- add <目录>` | 原子复制到 `.scope/extensions/<id>/`（权限 `0600`）并写入 `receipt.json`（已存在时拒绝覆盖，需先卸载旧版） |
| `npm run plugin -- list` | 列出所有已安装外部插件、清单、摘要及完整性错误 |
| `npm run plugin -- remove <ID>` | 将代码移至 `.scope/extensions-removed/` 归档，同时保留 `.scope/plugin-data/<id>/settings.json` 配置 |

### Bridge 插件 HTTP 接口（`127.0.0.1:4815`）

所有接口均返回 `Cache-Control: no-store`。

| 接口 | 请求体 | 成功响应 | 常见错误码 |
| --- | --- | --- | --- |
| `GET /api/plugins` | — | `200 { protocolVersion: 3, supportedProtocolVersions: [1, 2, 3], plugins: [...], loadErrors: [...] }` | — |
| `GET /api/plugins/slots` | — | `200 { protocolVersion: 3, newSession: [...], conversationPanels: [...], topbarPanels: [...] }` | — |
| `GET /api/plugins/:id/config` | — | `200 { manifest, source, enabled, config, configuredSecrets?, revision, status }`（`secret` 字段始终脱敏为空串） | `404` 插件不存在 |
| `POST /api/plugins/:id/config` | `{ enabled: boolean, config: {...}, revision: number, clearSecrets?: string[] }` | `200` 保存后的脱敏描述（`revision` 自增） | `400` 校验失败；`409` `revision` 过旧或正在执行操作 |
| `GET /api/plugins/:id/status` | — | `200 { state, result }` | `404` 插件不存在 |
| `GET /api/plugins/:id/events` | 查询参数 `?since=<seq>&replay=1`；请求头 `Last-Event-ID` | `200 text/event-stream`（SSE 实时事件流 + 25 秒心跳） | `403` 未声明 `events:publish`；`404` 插件不存在；`409` 未启用或未就绪；`429` 订阅数超限 |
| `POST /api/plugins/:id/actions/:action` | JSON 对象（默认 `{}`） | `200`（外部插件或 v2+ 插件）/ `202`（v1 内置异步扫描） | `404` 插件或操作不存在；`409` 未启用、加载中或执行中 |

---

## 6. 进阶：接入新 Agent 或扩展内置视图

围绕 **SCOPE — One monitor for all agent sessions.** 的定位，提供两层扩展方式：

1. **外部插件（`scope-plugin.json` + `apply(ctx)`）**：适合接入 Slurm / K8s / WandB / MLflow / 自定义主机诊断工具，与主仓解耦、易分发、易回滚。
2. **核心贡献（接入新 Agent Provider 或内置自定义视图）**：
   - **接入新编程 Agent（如 Aider、OpenCode、Goose 或团队自研 Agent）**：
     - 在 `bridge/session-catalog/probe.py` 添加原生会话目录发现，并按需新增有界历史读取器（参考 `bridge/session-catalog/agy-history.py`）。
     - 在 `bridge/providers/` 实现流式交互或单次执行适配器（流式 NDJSON 参考 `claude-interactive.py`，ACP JSON-RPC 参考 `antigravity-interactive.py`）。
     - 在 `bridge/account-quotas.mjs` 补充无密钥的登录态与剩余额度探测。
   - **带自定义页面的内置插件**：可参考 `bridge/plugins/aliyun-dlc/`（`manifest.mjs`、`index.mjs`、`monitor.mjs`、`probe.mjs`）注册到 `PluginRegistry`。

### Protocol v2 新增能力（向下兼容 v1）

Protocol v2 在保持零第三方前端代码注入、默认关闭零开销的前提下，新增 4 项轻量扩展原语：

1. **按 `capabilities` 门控注入 `ctx.host`**：
   - `hosts:read`：`ctx.host.hosts.list()` / `get(alias)`
   - `ssh:exec`：`ctx.host.ssh.run(host, cmd, opts)` 与无 Shell 注入的 `ctx.host.ssh.runGit(host, cwd, gitArgs, opts)`（同时支持 SSH 远端与本机 `@local`）
   - `sessions:read`：`ctx.host.sessions.list(filter)` / `read(query)`
   - `sessions:spawn`：`ctx.host.sessions.spawn(req)`（直接拉起原生 Claude Code / Codex / Antigravity 会话）
   - `plugins:call`：`ctx.host.plugins.isEnabled(id)` / `invoke(id, action, input)`（插件间低耦合组合）
2. **声明式 UI 插槽（`manifest.slots`）与 `panel/v1`**：
   - `slots.newSession`：在「新建会话」弹窗挂载可选勾选项与输入字段，提交前调用指定动作准备环境（如返回新的 `cwd`）。
   - `slots.conversationPanel`：在会话顶栏挂载轻量按钮，点击后调用动作并以声明式 `panel/v1`（摘要、徽章、分组列表、代码/Diff 块、行内按钮、提交表单）渲染。
3. **动作级并发与更丰富的配置字段**：
   - `actions[].concurrency` 支持 `"parallel"`（只读面板查询可并发）与 `"serial"`（默认串行写锁）。
   - `settings[].type` 在 `"text"` / `"ssh-host"` 之外新增 `"boolean"` 与 `"select"`。
4. **供 Agent 直接调用的 CLI（`scope plugin call`）**：
   - 终端或已授权的 Agent 可直接运行：
     ```sh
     scope plugin status
     scope plugin call git-worktree prepare-session --host=@local --cwd=. --branch=scope/exp-1
     scope plugin call agent-collab spawn-peer --host=@local --cwd=. --provider=codex --prompt="独立审查改动" --useWorktree=true
     scope plugin call agent-collab list-peers --host=@local
     ```

### Protocol v3 新增能力（向下兼容 v1 / v2）

Protocol v3 面向实时事件流、带凭据接入（例如基于飞书 WebSocket 长连接的会议机器人）与持续多轮 Agent 决策编排，继续保持零第三方前端代码注入与默认关闭零开销：

1. **只写密文配置字段（`settings[].type = "secret"`）**：
   - 本地以 `0600` 权限落盘至 `.scope/plugin-data/<id>/settings.json`（或 `.scope/plugins/<id>.json`），插件运行时可通过 `ctx.config` 读取真实密钥；对外 HTTP 接口（`GET /api/plugins`、`GET/POST /api/plugins/:id/config`）**始终将密文字段脱敏为 `""`**，并通过 `configuredSecrets: string[]` 告知前端哪些密钥已配置。
   - 修改其他设置时密文字段留空会自动保留已有密钥；显式清空时传入 `clearSecrets: string[]`。
   - 校验层禁止在清单中为 `secret` 字段硬编码非空 `default`。
2. **插件实时事件总线与 SSE 流（`events:publish` + `GET /api/plugins/:id/events`）**：
   - 声明 `"events:publish"` 后注入 `ctx.host.events`：
     - `publish(eventName, data)`（每插件有界 100 条环形缓冲，单事件上限 64 KB）
     - `publishPanel(panelPayload)`（直接向已打开的声明式 UI 面板推送最新 `panel/v1` 快照）
     - `invalidate(detail)`（通知已打开的 `live: true` 面板按当前上下文重新拉取 `slot.action`）
     - `clear()`（清空事件缓冲）
   - 前端通过 `GET /api/plugins/:id/events` 订阅实时流，支持 `Last-Event-ID` / `?since=<seq>` 断线补放与 25 秒心跳（无订阅时零定时器）。插件停用、重载或 Bridge 退出时自动重置缓冲、断开 SSE 连接并阻止旧挂载代继续发事件。
3. **持续会话投递与跨项目只读上下文**：
   - `sessions:send`：`ctx.host.sessions.send({ key?, host?, provider?, sessionId?, prompt, deliveryMode? })` 可向已有 Claude Code、Codex（`app-server`）或 Antigravity 会话持续追加消息（支持 `turn` / `steer` / `queue`），无需每次新开会话。
   - `sessions:read` 在 `summary` 之外补充 `lastAssistantText`，便于会议机器人直接回传最新一轮 Agent 回复。
   - `coordinator:read`：`ctx.host.coordinator.snapshot()` 提供跨主机、GPU、活跃会话与近期任务的有界只读快照。
4. **全局工作台顶栏插槽（`slots.topbarPanel`）、实时声明式面板与 `ctx.dataDir`**：
   - `slots.topbarPanel`：在工作台顶栏挂载全局按钮（打开时携带当前选中项目的 `host` 与 `cwd`），适合飞书会议助手等不局限于单一会话的场景。
   - 在 `slots.conversationPanel` 或 `slots.topbarPanel` 声明 `live: true`（需 `protocolVersion: 3` 且声明 `"events:publish"`）后，声明式面板会自动订阅 `/api/plugins/:id/events` 并展示 `LIVE` 状态指示。
   - `panel/v1` 列表项新增可选 `body` 字段，用于自然换行的长文本展示（实时转写、决策依据），与等宽 `code` 块区分。
   - 外部 v3 插件额外获得 `ctx.dataDir`（指向 `.scope/plugin-data/<id>/`）。

### 内置可选插件（默认关闭，在「设置 → 插件」按需启用）

| 插件 ID | 协议版本 | 核心作用 |
| :--- | :--- | :--- |
| `feishu-meeting` | v3 | 飞书实时会议助手：基于 WebSocket 长连接（`pbbp2`）零公网端口接收实时字幕与会中聊天，绑定代码仓库或会话实时辅助决策、一键回发飞书聊天窗，并支持拍板后联动 `git-worktree` 开分支派发实现 |
| `google-colab` | v3 | 在顶栏实时展示 Google Colab Compute Units 余额、消耗速率与活跃 GPU/TPU 实例 |
| `git-worktree` | v2 | 新建会话可选隔离 Git Worktree + 会话顶栏工作树管理、按需 Diff 与安全移除 |
| `agent-collab` | v2 | 跨 CC / Codex / AGY 会话谱系追踪、带摘要一键交接、多 Agent 并行派发与结论回收（自动联动 `git-worktree`） |
| `aliyun-dlc` | v1 | 关联提交记录、实验归属与运行状态（只读） |

#### 飞书实时会议助手（`feishu-meeting`）企业后台配置步骤

1. 登录 [飞书开放平台](https://open.feishu.cn/)（或 Lark 国际版），创建 **企业自建应用** 并开启 **机器人（Bot）** 能力。
2. 在 **权限管理** 中申请视频会议权限：`vc:meeting.bot.join:write`、`vc:meeting.message:write`（以及对应可见范围）。
3. 在 **事件与回调** 中将订阅方式选为 **使用长连接接收事件（WebSocket）**（无需公网 IP、域名或内网穿透），并订阅以下事件：
   - `vc.bot.meeting_activity_v1`（会中实时字幕与聊天消息）
   - `vc.bot.meeting_invited_v1`（可选：被邀请时自动入会）
   - `vc.bot.meeting_ended_v1`（可选：会议结束自动更新状态）
4. 创建并发布应用版本后，在 SCOPE **设置 → 插件** 中填入 `App ID` 与 `App Secret`（密文仅以 `0600` 存本地，接口永不回传明文）并勾选启用；开会时确保会议已开启「AI 摘要」并允许「AI 代理/机器人加入会议」。
