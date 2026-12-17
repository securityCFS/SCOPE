<p align="center">
  <a href="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-hero-zh.png">
    <img src="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-hero-zh.png" alt="SCOPE：纯本地托管、多端部署的 Agent 协同平台" width="32%" />
  </a>
  <a href="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-arch-zh.png">
    <img src="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-arch-zh.png" alt="SCOPE 架构图：不访问敏感数据，一台部署全网协同" width="32%" />
  </a>
  <a href="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-quickstart-zh.png">
    <img src="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-quickstart-zh.png" alt="SCOPE 快速上手：三步部署，全网 Agent 多端协同" width="32%" />
  </a>
</p>

<h1 align="center">SCOPE</h1>

<p align="center">
  <strong>纯本地托管、多端部署的 Agent 协同平台</strong><br/>
  开源自托管、超轻量包体（仅约 8 MB，2 个运行时依赖）、不访问敏感数据。<br/>
  托管 <b>CC</b>、<b>Codex</b> 与 <b>Antigravity (<code>agy</code>)</b>，完全管理部署机可连接的远程 Agent，支持多端协同。
</p>

<p align="center">
  <a href="https://github.com/securityCFS/SCOPE/blob/main/README.md">English</a> | <b>简体中文</b> |
  <a href="https://securitycfs.github.io/SCOPE/">产品主页</a> |
  <a href="https://securitycfs.github.io/SCOPE/video-zh.html">观看中文宣传片</a> |
  <a href="https://github.com/securityCFS/SCOPE/blob/main/docs/remote-access.zh-CN.md">手机端与远程部署（Tailscale / Cloudflare）</a> |
  <a href="https://github.com/securityCFS/SCOPE/blob/main/docs/deployment.zh-CN.md">完备部署指南</a> |
  <a href="https://github.com/securityCFS/SCOPE/blob/main/docs/plugin-protocol.zh-CN.md">插件接入指南</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@godchaser/scope"><img src="https://img.shields.io/npm/v/%40godchaser%2Fscope.svg" alt="npm version" /></a>
  <a href="https://github.com/securityCFS/SCOPE/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg" alt="Node.js >= 22.13" /></a>
  <img src="https://img.shields.io/badge/telemetry-zero-10b981.svg" alt="零遥测" />
  <img src="https://img.shields.io/badge/agents-CC%20%7C%20Codex%20%7C%20Antigravity-6366f1.svg" alt="支持 Agent" />
  <img src="https://img.shields.io/badge/bind-127.0.0.1%20loopback-0ea5e9.svg" alt="本机回环监听" />
</p>

---

## 官方中文宣传视频（24 秒，1080p 实机演示）

<p align="center">
  <a href="https://securitycfs.github.io/SCOPE/video-zh.html">
    <img src="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-video-thumb-zh.png" alt="点击观看 SCOPE 官方中文宣传片（24 秒，1080p 实机演示）" width="100%" />
  </a>
</p>

<p align="center">
  <sub>点击上方视频封面即可在网页播放器直接观看 1080p 官方宣传片（<a href="https://securitycfs.github.io/SCOPE/video-zh.html">中文播放器</a> | <a href="https://securitycfs.github.io/SCOPE/video-en.html">English Video</a> | <a href="https://securitycfs.github.io/SCOPE/assets/scope-promo-zh.mp4">直链 MP4</a>）。</sub>
</p>

## 实机交互体验演示

<p align="center">
  <img src="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-demo-zh.gif" alt="SCOPE 实机交互演示（中文界面，全程脱敏虚拟数据）" width="100%" />
</p>

<p align="center">
  <sub>基于 <code>npm run preview:fixture</code> 隔离虚拟数据录制（零真实会话与隐私）：富媒体渲染（表格、KaTeX 公式、内嵌图片与可播放视频、<code>file://</code> 跳转）→ 后台子代理与审批卡片 → 三 Agent <code>/usage</code> 实时额度中心 → 4× A100 GPU 负载 → 深色模式。</sub>
</p>

| 浅色模式（表格、公式、图片与视频内嵌预览） | 深色模式（后台子代理实时追踪与交互审批） |
| :---: | :---: |
| <img src="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-preview-light-zh.png" alt="SCOPE 浅色模式预览（中文界面）" width="100%" /> | <img src="https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/scope-preview-dark-zh.png" alt="SCOPE 深色模式预览（中文界面）" width="100%" /> |

---

## v0.3.0 核心新能力

- **跨模型 Subagent 编排（`scope-subagent` MCP）**：让 **Codex / GPT**、**Claude Code** 与 **Antigravity (`agy`)** 互相拉起并管理跨模型子代理——支持实时查询可用模型与推理强度（`subagent_models`）、仓外独立 Git Worktree 隔离（抽屉内直接查看 `Worktree Diff` 与一键合并/清理）、主代理委派审批（`subagent_approve`）与原生对话流进度条展示。
- **单向 Peer Federation 跨节点联邦（`scope peer`）**：无需交换 SSH 密钥，通过对方 Private Gateway 单向接管另一台 SCOPE 节点上的主机与联邦 Web 终端（`peer:<id>/<alias>`、`scope peer exec|shell`），内置主机/目录白名单与按键/载荷级密钥防泄漏拦截。
- **插件协议 v3 与完整生态插件包**：内置按需启用的 **Google Colab 算力额度**、**Git Worktree**、**Agent Collab**、**Aliyun DLC** 插件，并新增两套脱敏开源的配套插件模板（`examples/plugins/`）：**飞书会议与开发任务网关**（`feishu-gateway`，Protocol v3 实时顶栏面板 + 会议音频采集 + 并发 Session 限额）与 **Cloudflare 邮件代理网关**（`mail-gateway`，Protocol v2）。
- **Mermaid 流程图、全场景代码复制、自定义模块比例与移动端重构**：内置懒加载 Mermaid 流程图渲染与源码切换、全站代码块/工具输出/Diff/子代理一键复制、桌面/移动端拖拽分栏与自定义比例面板、重构移动端视口与滚动物理（`visualViewport` + 单行紧凑顶栏与主机胶囊）、内置 Web 文件预览/下载抽屉、同任务跨 Agent 交接（Task Handoff）、全局多 Agent 检索，以及 Linux/macOS `@local` Codex 多号与 Device Auth 登录。

---

## 核心特性

- **极致轻量、零遥测、绝不读取 Claude 凭据**：100% 自托管运行在你自己的设备上（默认仅监听 `127.0.0.1`，下载包仅约 8 MB，运行时仅 2 个依赖 `ws` 与 `nodemailer`）。所有对话历史严格留在对应主机；Claude Code 配额完全通过未经修改的官方 `claude -p /usage` CLI 读取，绝不触碰 `~/.claude/.credentials.json` 或 macOS 钥匙串。
- **跨模型子代理协同（`scope-subagent` MCP）**：支持任意主代理按模型与推理强度跨模型派发子代理，自动创建仓外隔离 Git Worktree 不污染主工作区，在统一抽屉中查看执行步骤与代码 Diff，并支持由主代理直接审批子代理权限请求。
- **单向联邦控制（`scope peer`）**：跨 SCOPE 实例单向接管远端节点与 Web 终端，零 SSH 密钥共享，所有出站消息与终端击键均经防泄漏守卫实时扫描。
- **2–3 分钟手机端远程部署（Tailscale Serve / 自定义 Cloudflare 域名）**：内置 `scope start --gateway`、`scope expose tailscale`、`scope expose cloudflare --domain scope.yourdomain.com`、`scope devices` 以及一键启动脚本（`scripts/setup-remote-tailscale.sh`、`scripts/setup-remote-cloudflare.sh`、`scripts/enable-private-access.ps1`、`scripts/setup-remote-cloudflare.ps1`），自带一次性 `?scope_login=` 登录码、90 天可吊销受信任设备与白名单 `/scope-port/<port>/` 端口代理，服务器防火墙零开放端口。
- **One monitor for all agent sessions + 同任务上下文交接**：零侵入扫描终端、VS Code 或 `tmux` 启动的原生会话，切换会话与刷新页面自动保留各会话草稿和附件，支持一键在 Codex、Claude Code、Antigravity 之间交接任务上下文（`Task Handoff`）。
- **实时流式交互、全局检索、审批与后台子代理**：支持文件修改/命令审批、交互问答卡片、跨主机全局会话与聊天记录检索、总调度一键重置、安全中断且不误杀后台 bash 任务，以及 **原生 + 跨模型后台子代理实时追踪**。
- **多 Agent 账号中心与官方 `/usage` 额度**：统一查看 **Codex**（多 Profile 池 + 故障自动切换 + POSIX `@local` Device Auth 登录 + 5h/周额度）、**Claude Code**（纯官方 `claude -p /usage`，零凭据读取）和 **Antigravity**（官方 `agy -p /usage` 分组额度 + `~/.agy-profiles/*` 隔离账号一键切换），内置 Web SSH 终端登录。
- **GPU 归属与会话并发池**：实时采集各主机 `nvidia-smi` 显存/利用率和训练进程树，自动关联到对应 Agent 会话；提供按主机的常驻会话并发池（`residentSessionsPerHost`）与会话 **保留（Pin）** 机制。
- **富媒体、Mermaid、内置文件预览与自定义布局**：原生支持 **Mermaid 流程图**、KaTeX 公式、GFM 表格、全场景代码块一键复制、远端图片内嵌、HTML5 视频流式预览、内置 **Web 文件预览/目录浏览/下载抽屉**，以及桌面与移动端 **自定义比例与拖拽分栏**。一键 **同步 SCOPE 协议** 可同步排版与跨模型子代理说明到 `~/.codex/AGENTS.md`、`~/.claude/CLAUDE.md` 与 `~/.gemini/config/GEMINI.md`。
- **独立 CLI 更新代理与本机优先隐私**：支持每台主机独立配置对话运行代理（`preLaunchCommand`）与 CLI 更新代理（`updatePreCommand`）；所有主机、密钥（`0600`）、网关令牌与本地防泄漏词表全部留在 Git 忽略的 `.scope/` 目录中。

```mermaid
flowchart LR
  UI["浏览器工作台 (127.0.0.1:3000)\n浅/深色主题，中/英文切换"] <-->|HTTP / SSE / WS| Bridge["本机 Bridge (127.0.0.1:4815)\nSSH 调度、额度探测、插件、邮件中继"]
  Bridge -->|本机 app-server / 探测| Local["当前工作电脑"]
  Bridge -->|OpenSSH| Remote1["GPU 主机 A (Linux)\nCodex / Claude / AGY / GPUs"]
  Bridge -->|OpenSSH| Remote2["GPU 主机 B (Linux)\nCodex / Claude / AGY / GPUs"]
  Remote1 -.->|"回环 SSH -R 隧道\n(scope-notify MCP)"| Bridge
```

---

## Agent 能力矩阵

| 能力 | Codex | Claude Code | Antigravity (`agy`) | DSH |
| --- | --- | --- | --- | --- |
| 实时流式对话与原生续聊 | 支持（`app-server` 与本机） | 支持（`stream-json`） | 支持（`ACP`） | Headless 单次任务 |
| 网页审批与提问表单 | 支持 | 支持 | 支持 | — |
| 模型与推理强度切换 | 支持 | 支持 | 支持 | 由远端 profile 控制 |
| 订阅剩余额度实时查询（`/usage`） | 支持（5h/周 + 多账号） | 支持（官方 `claude -p /usage`，零凭据读取） | 支持（分组 5h/周实时额度） | — |
| 后台与跨模型子代理 | Rollout 子代理树 + `scope-subagent` MCP | 原生 `subagents/` + `scope-subagent` MCP | ACP 子会话 + `scope-subagent` MCP | — |
| 同任务上下文交接 | 支持 | 支持 | 支持（可选 Profile） | — |
| `/` 命令与项目技能 | 支持（`skills/list` + `/compact`） | 支持（实时命令 + `/context`） | 支持（ACP 会话命令） | — |
| 外部终端 / VS Code 会话观察 | 支持（只读观察） | 终端防抢占锁 + 历史扫描 | 终端防抢占锁 + 历史扫描 | — |
| 网页检查 / 安装 / 更新 CLI | 支持（热切换 + `@local` Device Auth） | 支持 | 版本检查 + 多账号切换 | 支持 |

---

## 内置与生态插件（Protocol v3）

无需修改核心源码，即可通过声明式 `scope-plugin.json`（支持 Protocol v1 / v2 / v3、SHA-256 完整性校验、加密密钥、SSE 实时顶栏面板与能力分级宿主服务）按需扩展工作台：

| 插件 | 类型 | 协议版本 | 核心能力 |
| --- | --- | --- | --- |
| **`google-colab`** | 内置（按需启用） | v3 | 顶栏实时展示 Colab Pro/Pro+ 算力单元（CU）余量、订阅档位与活跃 GPU/TPU 运行时 |
| **`git-worktree`** | 内置（按需启用） | v3 | 一键创建/隔离/清理 Git Worktree 分支工作区 |
| **`agent-collab`** | 内置（按需启用） | v3 | 跨会话 Agent 协作、状态检索与消息路由 |
| **`aliyun-dlc`** | 内置（按需启用） | v1 | 阿里云 DLC 集群 GPU 任务监控 |
| **`feishu-gateway`**（`examples/plugins/feishu-gateway`） | 配套生态插件 | v3 | 飞书 WebSocket 机器人 + 实时会议音频采集（`client/meeting_capture.py`）+ SSE 顶栏面板 + 原子化最大并发 Session 上限控制 |
| **`mail-gateway`**（`examples/plugins/mail-gateway`） | 配套生态插件 | v2 | 自托管 Cloudflare Email Routing + Worker + HMAC 签名本地守护进程（`xmaild`），支持收件箱只读查看与受信任发件人 Agent 邮件任务派发 |
| **`hello-scope`**（`examples/plugins/hello`） | 入门示例 | v1 | 最小插件模板，用于快速体验 `scope plugin inspect / add / list / remove` |

### 插件实机演示视频（100% 脱敏虚拟数据）

点击下方任意封面即可在 **[插件演示视频合集页](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=zh)** 播放高清实机操作（全部基于 `npx @godchaser/scope preview` 隔离脱敏数据录制，零真实账号、零第三方组织信息与密钥）：

| Google Colab 算力与额度（`google-colab`，v3） | 飞书会议与任务网关 · 飞书侧 ⇄ SCOPE 双栏联动（`feishu-gateway`，v3） |
| :---: | :---: |
| [![观看 Google Colab 插件演示](https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/plugin-colab-thumb.png)](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=zh#colab)<br/><sub>[▶ 播放演示视频](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=zh#colab) · [直链 MP4](https://securitycfs.github.io/SCOPE/assets/plugin-colab-demo.mp4)</sub> | [![观看飞书会议与任务网关插件演示](https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/plugin-feishu-thumb.png)](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=zh#feishu)<br/><sub>[▶ 播放演示视频](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=zh#feishu) · [直链 MP4](https://securitycfs.github.io/SCOPE/assets/plugin-feishu-demo.mp4)</sub> |

| Git Worktree 隔离与 Diff（`git-worktree`，v2） | 多 Agent 协同交接（`agent-collab`，v2） | Cloudflare 邮件网关（`mail-gateway`，v2） |
| :---: | :---: | :---: |
| [![观看 Git Worktree 插件演示](https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/plugin-worktree-thumb.png)](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=zh#worktree)<br/><sub>[▶ 播放演示视频](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=zh#worktree) · [MP4](https://securitycfs.github.io/SCOPE/assets/plugin-worktree-demo.mp4)</sub> | [![观看多 Agent 协同插件演示](https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/plugin-collab-thumb.png)](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=zh#collab)<br/><sub>[▶ 播放演示视频](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=zh#collab) · [MP4](https://securitycfs.github.io/SCOPE/assets/plugin-collab-demo.mp4)</sub> | [![观看邮件网关插件演示](https://raw.githubusercontent.com/securityCFS/SCOPE/main/docs/assets/plugin-mail-thumb.png)](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=zh#mail)<br/><sub>[▶ 播放演示视频](https://securitycfs.github.io/SCOPE/video-plugins.html?lang=zh#mail) · [MP4](https://securitycfs.github.io/SCOPE/assets/plugin-mail-demo.mp4)</sub> |

---

## 快速开始

### 环境要求

- **控制端电脑**：Windows / macOS / Linux，已安装 **Node.js `>= 22.13`**、**Python 3** 和 **OpenSSH 客户端（`ssh`）**
- **远端主机**：Linux，已安装 **Python 3**、配置免密 SSH 登录（`BatchMode=yes` 可直连），Codex 托管会话建议安装 `tmux`
- **Agent CLI**：在目标机器上预先安装并登录对应工具（`codex`、`claude`、`agy` 或可选 `dsh`）

### 方式 A：通过 npm 包直接安装运行（推荐）

```sh
# 全局安装
npm install -g @godchaser/scope
scope

# 免配 SSH 立即体验完整交互预览：
npx @godchaser/scope preview
```

### 方式 B：手机端与远程安全访问（Tailscale Serve 或自定义 Cloudflare 域名）

```sh
# 路线 1：Tailscale Serve 私网 HTTPS（免域名，约 2 分钟）
scope start --gateway
scope expose tailscale
scope token --show

# 路线 2：自定义域名 + Cloudflare 命名隧道 + Zero Trust Access（零开放端口，约 3 分钟）
cloudflared tunnel login
scope expose cloudflare --domain scope.yourdomain.com
scope service install --with-gateway --with-cloudflared --tunnel scope-hub
scope token --url https://scope.yourdomain.com
```

> 完整配置步骤、Cloudflare Access 双重认证避坑说明与 `/scope-port/<port>/` 远程服务代理请见 **[手机端与远程部署教程](https://github.com/securityCFS/SCOPE/blob/main/docs/remote-access.zh-CN.md)**。

### 方式 C：克隆源码启动

```sh
git clone https://github.com/securityCFS/SCOPE.git scope
cd scope
npm ci
npm run scope
```

打开 **http://localhost:3000/**。前端（`3000`）与 Bridge（`4815`）默认只监听 `127.0.0.1`。

> 想先免配 SSH 体验完整界面？直接运行 `npm run preview:fixture`（或 `scope preview`），然后访问 `http://127.0.0.1:3001/`。

---

## 可选本地配置

所有运行态数据——主机启动前命令、SMTP 凭据（`0600`）、远程隧道、网关密钥与已导入插件——全部存放在 Git 忽略的 `.scope/` 目录中：

- 如需开启实验任务队列（`taskQueue`）或预配置内置集群主机，可复制 `examples/deployment.example.json` 为 `.scope/deployment.json`。
- 如需在执行 `npm run export:opensource -- --check` 时拦截团队内网 IP、主机名或代号，可复制 `examples/leak-denylist.example.json` 为 `.scope/leak-denylist.json`。

---

## 完整文档导航

- **[手机端与远程部署教程（Tailscale Serve / 自定义 Cloudflare 域名）](https://github.com/securityCFS/SCOPE/blob/main/docs/remote-access.zh-CN.md)** — 零遥测隐私边界、2 分钟 Tailscale Serve、3 分钟 Cloudflare Tunnel + Zero Trust Access 双重认证、`systemd --user` 常驻与 `/scope-port/<port>/` 端口代理
- **[单向 Peer Federation 联邦指南](https://github.com/securityCFS/SCOPE/blob/main/docs/peer-federation.zh-CN.md)** — 零 SSH 密钥跨 SCOPE 实例单向接管主机与联邦 Web 终端（`scope peer`）、目录白名单与出站防泄漏守卫
- **[完备部署指南](https://github.com/securityCFS/SCOPE/blob/main/docs/deployment.zh-CN.md)** — 本机模式、Linux `systemd --user` 常驻部署、Tailscale / Cloudflare / 局域网 HTTPS 私有网关、代理与环境配置、并发池、多 Agent 额度、运维排障与安全清单
- **[插件接入与开发指南 (Protocol v1 / v2 / v3)](https://github.com/securityCFS/SCOPE/blob/main/docs/plugin-protocol.zh-CN.md)** — 从零编写、校验、安装、调用与卸载 SCOPE 插件的完整手册（含加密密钥、SSE 实时顶栏面板与飞书/邮件配套插件）
- [快速上手速查](https://github.com/securityCFS/SCOPE/blob/main/docs/getting-started.zh-CN.md) — 精简版启动与 SSH 配置说明
- [多 Agent 会话、审批与账号管理](https://github.com/securityCFS/SCOPE/blob/main/docs/agents-and-sessions.zh-CN.md) — Codex 多账号故障切换、Claude/AGY 实时交互、附件上传与可逆归档
- [邮件通知与远端一键初始化](https://github.com/securityCFS/SCOPE/blob/main/docs/notifications-and-remote.zh-CN.md) — Web SMTP 预设、本地 `0600` 凭据与非 root 的 `scope-notify` 部署
- [架构说明](https://github.com/securityCFS/SCOPE/blob/main/docs/architecture.zh-CN.md) — 前后端目录与模块职责
- [贡献指南](https://github.com/securityCFS/SCOPE/blob/main/CONTRIBUTING.md) / [安全说明](https://github.com/securityCFS/SCOPE/blob/main/SECURITY.md)

---

## 路线图（Roadmap）

- [x] **自建远程访问与手机端多端控制**：已内置私有网关（`scope start --gateway`）、一键 Tailscale Serve（`scope expose tailscale`）、自定义 Cloudflare 域名隧道 + Zero Trust Access 双重防护（`scope expose cloudflare`）、移动端视口与滚动体验重构、以及认证 `/scope-port/<port>/` 服务代理。
- [x] **跨模型子代理编排与单向 Peer Federation**：内置 `scope-subagent` MCP（Codex / Claude Code / Antigravity 互调子代理、模型与推理强度选择、仓外 Worktree 与委派审批）以及零 SSH 密钥的 `scope peer` 联邦与出站防泄漏守卫。
- [x] **可定制工作台布局与科研富媒体体验**：支持自定义模块比例与桌面/移动端拖拽分栏、Mermaid 流程图渲染、全场景代码块一键复制、以及内置 Web 文件预览/目录浏览/下载抽屉。
- [x] **Protocol v3 插件与配套生态**：内置 `google-colab`、`git-worktree`、`agent-collab`、`aliyun-dlc`，并开源 `feishu-gateway`（飞书长连接会议与任务网关）和 `mail-gateway`（Cloudflare 邮件网关）配套插件。
- [ ] **更多 IDE 与编辑器深度联动**：在现有 VS Code Remote SSH 跳转之外，扩展支持 Cursor、Windsurf、JetBrains Gateway、Zed、Neovim 等主流 IDE/编辑器的双向联动。
- [ ] **更多集群调度器与消息渠道**：持续扩展 Slurm / Kubernetes / Ray 集群插件，以及 Slack、Discord、Telegram、钉钉等机器人接入。

---

## 欢迎参与贡献（Contributing）

非常欢迎大家提 **Issue**、提交 **PR** 和参与社区共建！无论是反馈 Bug、提出新场景需求、贡献插件/新 IDE 适配，还是完善文档：

- 提交 Bug 或功能建议：[GitHub Issues](https://github.com/securityCFS/SCOPE/issues)
- 参与代码或文档贡献：[Pull Requests](https://github.com/securityCFS/SCOPE/pulls)（请参考 [CONTRIBUTING.md](https://github.com/securityCFS/SCOPE/blob/main/CONTRIBUTING.md)）
- 如果 SCOPE 帮到了你，欢迎点个 Star 支持项目持续演进！

---

## 本地校验

```sh
npm run typecheck
npm run build
npm run test:unit
npm run lint
npm run export:opensource -- --check
```

## 开源协议

[MIT](https://github.com/securityCFS/SCOPE/blob/main/LICENSE)
