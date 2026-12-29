# SCOPE 功能模块与使用指南

> [!NOTE]
> 本文档面向团队研发与算法同学，系统介绍 **SCOPE（Multi-Host AI Agent Control Plane）** 的核心定位、全部功能模块、日常上手流程、Skills 与模型 API 配置接口以及安全使用规范，帮助你在 10 分钟内把多台 GPU 服务器与多套 AI 编程 Agent 统一纳管起来。

---

## 1. 一分钟看懂：SCOPE 是什么？

如果把单个 AI 编码客户端（Claude Code、Codex、Antigravity）比作一台台独立运转的终端助手，**SCOPE 就是把所有开发机、GPU 集群节点和多种 AI Agent 汇聚到同一个网页工作台的统一控制面**。

它不取代任何原生 CLI，而是直接接管并增强原生会话生态，重点解决 4 个日常痛点：

- **多机多 Agent 统一视图**：在一个界面里同时查看与操作本机和十余台远程 SSH / GPU 节点上的 Codex、Claude Code 与 Antigravity 会话，实时同步运行状态与历史记录。
- **跨模型编排与协同**：支持主 Agent 通过 MCP 按需拉起不同模型的子代理（例如 Claude 派发 Codex 做只读审查、Antigravity 派发 Claude 在独立 Git Worktree 改代码），并支持跨会话、跨设备的 Agent 互询协作。
- **凭证、API 与 Skills 集中治理**：统一查看多账号剩余配额与自动切号，提供独立的模型 API Key / 中转 Base URL 配置接口，以及跨 Claude / Codex / Antigravity 的 Skill 安装、格式互转与跨主机一键同步。
- **随时随地远程协作**：支持电脑端与手机端自适应访问、Web SSH 终端、远程文件与视频预览、端口转发、飞书与邮件通知，离开工位也不中断长程实验与训练任务。

---

## 2. 核心功能模块全景速查表

| 功能模块 | 适用场景 | 入口位置 | 核心能力 |
| :--- | :--- | :--- | :--- |
| 项目会话工作区 | 日常编码、实验调试与长程任务跟踪 | 左侧「项目会话」 | 统一管理 Codex / Claude / AGY 对话，支持引导、排队、审批与历史恢复 |
| 跨模型 Subagent 与 Peer 协调 | 复杂任务拆解、多模型交叉评审、多会话对齐 | 会话内 MCP / 设置「常规与总调度」 | 12 个 MCP 工具、独立 Worktree 隔离、分级跨会话/跨主机协调与唤醒 |
| 同任务换 Session 交接 | 上下文过长、需切换模型或拆分并行子任务 | 会话顶部「换 Session / 协作」 | 自动生成交接胶囊 Markdown，不污染 Git 工作区，支持兄弟会话消息互通 |
| 账号池与 API 配置 | OAuth 多账号切换或接入自定义中转 API | 顶栏「更多 -> 主机账号」/ 设置「API 配置」 | 多账号配额监控、Codex Device Auth、自定义 API Key/Base URL、连通测试与同步 |
| Skills 统一管理 | 在多台机器与多个 Agent 间沉淀团队工作流 | 设置「Skills 管理」/ `/api/skills/*` | Git/粘贴安装、Claude/Codex/AGY/Cursor `.mdc` 格式互转、`openai.yaml` 生成与同步 |
| 总调度与资源面板 | 跨项目全局统筹、查看多机 GPU 负载 | 左侧「总调度」/「资源与任务」 | 跨项目汇总分析、按主机维度实时展示多卡 GPU 显存与任务状态 |
| 工程效率工具 | 远程看图看视频、查日志、开端口与进终端 | 会话顶部「文件」「端口」/「SSH 终端」 | 远程目录浏览与流式视频播放、Mermaid/LaTeX 渲染、Web PTY 终端与端口转发 |
| 插件扩展与通知 | 飞书远程交互、邮件告警、Colab 算力监控 | 设置「插件扩展」/「邮件与通知」 | 飞书双向网关、邮件任务通知、Google Colab CU 监控、Git Worktree 与 Agent 协作 |

---

## 3. 核心功能详解与实操指南

### 3.1 多主机接入、远端环境与部署

SCOPE 通过本机 `~/.ssh/config`（含 `ProxyJump` 跳板机与 Cloudflare Access 隧道）自动发现所有远程服务器，同时在 Linux / macOS 上原生支持 `@local` 本机直接运行。

- **一键主机环境配置**：进入「设置 -> 远程主机与部署」，为每台服务器独立配置启动前命令（如加载 Conda、导出 `HTTP_PROXY` / `HTTPS_PROXY` 与 `NO_PROXY`）、常驻会话池上限以及全自动权限开关。
- **远端协议与通知部署**：在同一页面点击「注入三端显示协议」，自动将 LaTeX 公式、GFM 表格、图片/视频内联显示与 `file://` 链接规范同步到远端 `AGENTS.md`、`CLAUDE.md` 与 `GEMINI.md`。
- **公网安全访问**：可将 SCOPE Bridge 与 Web UI 部署在中心开发机，通过 `systemd --user` 守护进程托管，并配合 Cloudflare Tunnel + Access 身份认证在手机或外出设备上安全访问。

```bash
# 1. 全局安装或源码启动 SCOPE
npm install -g @godchaser/scope
scope

# 2. 源码开发/部署模式（默认 UI 端口 3000，Bridge 端口 4815）
npm install
npm run build
node bridge/start.mjs --skip-build
```

---

### 3.2 三大 Agent 会话管理（Codex / Claude Code / Antigravity）

- **Codex（App Server 持久会话）**：支持长连接流式输出、实时权限审批、单会话切换独立账号 Profile、以及将外部终端或历史 rollout 一键「恢复到 App Server」继续对话。
- **Claude Code（Stream-JSON 实时会话）**：完整呈现思考过程、工具调用、子代理抽屉与交互式权限/问答卡片；内置风控拦截与静默卡死快速检测。
- **Antigravity（ACP 实时会话）**：支持多账号选择与额度用尽自动切换下一轮备用账号、模型与推理强度切换、以及工作流子代理嵌套展示。
- **运行中实时交互**：任务执行期间可直接发送「加入队列（Enter）」消息等待本轮结束自动续跑，或按 `Ctrl+Enter` / `Alt+M` 发送「实时引导（Steer）」即时纠偏；若同一会话正被外部终端或另一台 SCOPE 实例占用，界面会自动进入只读同步锁防止并发写坏上下文。
- **无抖动历史阅读**：在底部持续流式输出期间向上翻看历史内容，视口阅读锚点会自动锁定当前段落，已加载的历史与长轮次事件不会被滑窗挤掉，底部浮标提示新消息数量。

---

### 3.3 多 Agent 协作体系

#### 跨模型 Subagent MCP

SCOPE 内置 `scope-subagent` MCP 服务，一次性赋能 Codex、Claude Code 和 Antigravity 互相调用不同模型作为子代理，并把所有工作树统一隔离在 `~/.local/state/scope/subagent-worktrees/`，不污染主项目目录。

- **核心能力**：支持 `readonly`（只读分析）、`worktree`（独立 Git 分支改代码并在右侧抽屉一键 Diff 预览/合入/丢弃）和 `shared` 三种隔离级别。
- **精细控制**：支持通过 `subagent_models` 查询各端实时模型与推理强度列表，支持主 Agent 通过 `subagent_approve` 代理审批子代理权限，且在会话内以原生折叠卡片 + 右侧工作流抽屉统一展示。

#### 跨会话 / 跨设备 Peer 协调

允许运行中的 Agent 主动询问其他活跃会话（例如确认某个模块是否由另一会话正在修改、请求跨机器节点协助排查），权限在「设置 -> 常规与总调度 -> 跨会话与跨主机 Agent 协调」中分三级精细控制：

- **Tier 1（同机同目录会话）**：可配置只读查看、允许询问协作，以及是否允许自动唤醒休眠/近期活跃会话。
- **Tier 2（同机跨目录运行中会话）**：默认允许询问协作，按需降级为仅只读或关闭。
- **Tier 3（跨设备 / 联邦主机运行中会话）**：支持跨服务器发现并向远程主机上的活跃 Agent 发起协调询问。

#### 同任务换 Session 交接

点击会话顶栏「换 Session / 协作」，SCOPE 会自动提取最近多轮关键上下文、Git 分支与变更状态，生成结构化交接胶囊 Markdown（保存在 `~/.local/state/scope/handoffs/`），可一键切换到同模型新会话或其他 Agent 继续推进，也可把多个并行会话绑定到同一任务组互相传话。

---

### 3.4 账号池、配额与 Agent API 配置接口

- **OAuth 订阅账号管理**：点击顶栏「更多 -> 主机账号」查看各主机 Codex、Claude Code 与 Antigravity 的登录状态与剩余配额；支持 Codex Device Auth 网页扫码登录、多 Profile 切换、一键切回主机默认登录（`~/.codex/auth.json`）以及按会话单独绑定 Profile。
- **自定义模型 API 配置（全新）**：进入「设置 -> API 配置」，按主机为 Claude Code、Codex 与 Antigravity / Gemini 独立配置自定义 API Key、第三方中转 Base URL、默认模型与额外环境变量：
  - **Claude Code**：自动写入 `~/.claude/settings.json` 的 `env` 字段（保留原有 `hooks`/`theme`/`modelSettings`），支持 `ANTHROPIC_API_KEY`（`x-api-key`）与 `ANTHROPIC_AUTH_TOKEN`（`Bearer` 中转常用）两种鉴权头。
  - **Codex**：自动在 `~/.codex/config.toml` 中维护带边界标记的 `[model_providers.<id>]` 区块（支持 `responses` 与 `chat` 协议），并将密钥写入 `0600` 权限环境文件，绝不破坏原有 ChatGPT OAuth 凭据。
  - **Antigravity / Gemini**：写入 `~/.config/scope/agent-api.env`（`0600`），SCOPE 启动会话时自动加载。
  - **安全与验证**：读取接口全程脱敏（仅返回 `sk-ant-••••9f2a` 形式掩码）；支持在目标主机直接发起连通性测试（复用该主机代理环境，返回 HTTP 状态、延迟与样例模型）；支持经由 Bridge 内存安全跨主机同步；关闭「启用 API 模式」开关即可一键无损恢复原 OAuth 登录。

---

### 3.5 Skills 统一安装、格式转换与同步管理

各 AI Agent 默认把 Skill 散落存放在不同路径（`~/.claude/skills`、`~/.codex/skills`、`~/.gemini/config/skills`、`~/.agents/skills`），且不同工具的 Frontmatter 字段和附属文件规范存在差异。SCOPE 提供完整的「设置 -> Skills 管理」面板与独立 REST 接口：

- **全景矩阵扫描**：按主机自动扫描 4 个标准目录（并自动识别旧路径 `~/.gemini/skills` 与 Claude 旧斜杠命令 `~/.claude/commands/*.md`），清晰标注「已全端同步 / 部分安装 / 版本不一致 / 旧路径待迁移」状态与兼容性诊断。
- **多格式智能互转**：内置解析、Lint 与转换引擎，支持以下格式间双向规范转换：
  - **Open Agent Skill 标准格式**（`~/.agents/skills/<slug>/SKILL.md`）
  - **Claude Code Skill / 旧版斜杠命令**（自动处理 `allowed-tools`、`argument-hint`、`context`、`disable-model-invocation` 等专属字段）
  - **Codex Skill**（自动生成符合规范的 `agents/openai.yaml`，包含 `display_name`、`short_description`、`default_prompt` 与 `allow_implicit_invocation`）
  - **Antigravity Skill**（规范写入 `~/.gemini/config/skills/<slug>/SKILL.md`，自动剥离不兼容字段并保留正文兼容说明）
  - **Cursor `.mdc` 规则与纯 Markdown 文档**（自动提取 `globs` / `alwaysApply` 或标题段落补齐标准 YAML Frontmatter）
- **多来源安装与一键整理**：支持从 GitHub / Git 仓库（`owner/repo` 或 `/tree/<branch>/<subpath>`，支持先 Dry-run 扫描勾选）安装，支持粘贴文本实时预览转换后安装，支持单主机一键全端同步及跨多台服务器批量分发（连同 `references/`、`scripts/` 附件一并同步）。
- **轻量技能树分组与一键导出分享**：支持将沉淀的 Skill 归类到语义分支（工作流 / 领域技能 / 规范与上下文 / 安全红线 / 自定义分支），一键勾选单个或多个 Skill 或整个分支打包导出（自动执行 API Key / Token / 私钥 / 代理密码防泄密扫描），生成无状态 `scope-st1:` 分享码或 `.scope-skills.json`；同事粘贴分享码、JSON 或 GitHub Gist 链接后可先 Dry-run 预览同名冲突与 `scripts/` 脚本隔离提醒，一键导入并自动转换同步到全部已选 Agent。

---

### 3.6 工程效率工具与插件生态

- **远程文件与富媒体**：点击会话顶栏「文件」即可浏览远端目录、预览代码/Markdown/图片并流式播放实验视频；对话内容原生渲染 LaTeX 数学公式、Mermaid 流程图（支持放大与导出 SVG）与代码块一键复制。
- **Web SSH 终端与端口转发**：支持直接对 `@local`（Linux/macOS）或任意远程服务器开启交互式 Web 终端，并在会话顶部一键管理 SSH 端口转发。
- **布局自定义与移动端体验**：支持拖拽调整侧边栏、主机栏、聊天区宽度与右侧抽屉比例；手机端自动启用单行紧凑导航与可折叠主机列表。
- **插件扩展体系（Protocol v2 / v3）**：内置 Git Worktree、Agent Collab、Google Colab（实时 CU 额度监控）插件，并提供开源伴生插件 `feishu-gateway`（飞书双向对话与审批）与 `mail-gateway`（任务完成与异常邮件告警）。

---

## 4. 开发者 REST API 速查（Skills 与 Agent API）

默认 Bridge 监听 `http://127.0.0.1:4815`（远程部署经由 `/scope-api` 反向代理），全部写操作均采用 `POST + JSON` 以确保跨域与代理兼容。

### 4.1 Skills 整理与管理接口

| 接口 | 方法 | 说明 |
| :--- | :--- | :--- |
| `/api/skills?host=<alias>` | GET | 扫描主机全部 Agent Skill 目录并返回同步矩阵与诊断信息 |
| `/api/skills/read?host=<alias>&slug=<slug>&target=<t>` | GET | 读取指定 Skill 的 `SKILL.md`、附属文件及格式解析结果 |
| `/api/skills/convert` | POST | 纯格式转换与兼容性检查预览（不写盘） |
| `/api/skills/install` | POST | 从粘贴文本（`source: "content"`）或 Git 仓库（`source: "git"`）转换并安装 |
| `/api/skills/sync` | POST | 单主机多端对齐同步，或跨多台主机分发（支持迁移旧 Gemini 路径） |
| `/api/skills/remove` | POST | 从指定主机的选中 Agent 目录安全卸载 Skill |
| `/api/skills/tree` | GET / POST | 读取或维护轻量技能树分支与 Skill 归类（`upsert_branch` / `delete_branch` / `assign`） |
| `/api/skills/bundle/export` | POST | 将选定 Skill 或分支安全扫描后打包为 `scope.skill_tree.v1` JSON 与 `scope-st1:` 分享码 |
| `/api/skills/bundle/import` | POST | 解析 `scope-st1:` 分享码 / JSON / GitHub Gist，支持 `dryRun` 冲突与脚本检查后一键导入并四端同步 |

```bash
# 1. 扫描 yifei-google 上所有 Agent 的 Skill 分布矩阵
curl -s "http://127.0.0.1:4815/api/skills?host=yifei-google"

# 2. 将一段 Cursor .mdc 或 Claude Skill 预览转换为 Codex 格式（含 agents/openai.yaml）
curl -s -X POST "http://127.0.0.1:4815/api/skills/convert" \
  -H "Content-Type: application/json" \
  -d '{
    "targetFormat": "codex",
    "filename": "code-review.mdc",
    "content": "---\ndescription: Strict PR review checklist\nglobs: \"**/*.ts\"\n---\n\nAlways verify edge cases."
  }'

# 3. 从 GitHub 仓库安装 Skill 到全部 4 个目标目录（支持先传 dryRun: true 预览）
curl -s -X POST "http://127.0.0.1:4815/api/skills/install" \
  -H "Content-Type: application/json" \
  -d '{
    "host": "yifei-google",
    "source": "git",
    "repoUrl": "owner/skills-repo",
    "subpath": "skills/my-skill",
    "targets": ["agents", "claude", "codex", "antigravity"],
    "autoConvert": true,
    "includeOpenAiYaml": true
  }'

# 4. 将源主机的全部 Skill 一键整理并跨主机同步到计算节点
curl -s -X POST "http://127.0.0.1:4815/api/skills/sync" \
  -H "Content-Type: application/json" \
  -d '{
    "sourceHost": "yifei-google",
    "targetHosts": ["yifei-google", "sim_eval8"],
    "targets": ["agents", "claude", "codex", "antigravity"],
    "autoConvert": true,
    "migrateLegacyGemini": true
  }'
```

### 4.2 Agent 模型 API 配置接口

| 接口 | 方法 | 说明 |
| :--- | :--- | :--- |
| `/api/agent-api?host=<alias>` | GET | 读取主机三端 API 配置与原生检测状态（密钥全程脱敏） |
| `/api/agent-api/save` | POST | 保存单端 API 配置、写入原生配置文件与 `0600` 环境文件 |
| `/api/agent-api/test` | POST | 在目标主机发起模型端点连通性测试，返回状态码与延迟 |
| `/api/agent-api/sync` | POST | 经由 Bridge 内存跨主机安全同步指定 Agent 的 API 配置 |

```bash
# 1. 查看指定主机当前的脱敏 API 配置状态
curl -s "http://127.0.0.1:4815/api/agent-api?host=yifei-google"

# 2. 为 Codex 配置自定义中转 Base URL 与 API Key（不影响原 OAuth 登录文件）
curl -s -X POST "http://127.0.0.1:4815/api/agent-api/save" \
  -H "Content-Type: application/json" \
  -d '{
    "host": "yifei-google",
    "provider": "codex",
    "enabled": true,
    "apiKey": "sk-your-key-here",
    "baseUrl": "https://your-relay.example.com/v1",
    "modelProviderId": "scope_custom",
    "wireApi": "responses"
  }'

# 3. 在目标主机上实测连通性（自动复用该主机的代理设置）
curl -s -X POST "http://127.0.0.1:4815/api/agent-api/test" \
  -H "Content-Type: application/json" \
  -d '{"host": "yifei-google", "provider": "codex"}'

# 4. 关闭自定义 API 模式，无损切回原 OAuth 订阅登录
curl -s -X POST "http://127.0.0.1:4815/api/agent-api/save" \
  -H "Content-Type: application/json" \
  -d '{"host": "yifei-google", "provider": "codex", "enabled": false}'
```

---

## 5. 团队新人上手路径（从易到难）

1. **第一天（10 分钟跑通基础链路）**：在 `~/.ssh/config` 配好主力开发机，启动 SCOPE 并打开 Web UI；在「设置 -> 远程主机与部署」检查环境与代理命令，在「主机账号」确认 Codex / Claude / Antigravity 登录与配额正常，新建第一个远程会话。
2. **第一周（统一 Skills 与提效工具）**：打开「设置 -> Skills 管理」，把个人和团队常用 Skill 一键同步到所有 Agent 目录；熟悉 `Ctrl+K` 全局会话检索、远程文件预览、端口转发、以及运行中「排队 / 实时引导」交互。
3. **进阶实战（多机多模型协同）**：为无 OAuth 的计算节点通过「设置 -> API 配置」配好中转 API 并测通；在复杂任务中使用跨模型 Subagent MCP（主模型统筹 + 独立 Worktree 子代理改码）与「同任务换 Session 交接」，开启飞书或邮件通知实现离桌值守。

---

## 6. 安全红线与常见问题排障

> [!WARNING]
> **团队安全使用须知**
> - **敏感凭据不出机**：所有 API Key、OAuth 令牌与代理密码仅保存在目标主机 `0600` 权限文件中，切勿写入仓库代码、Git 提交历史或对外文档。
> - **陌生设备隔离风控账号**：不要把个人 Claude OAuth 登录态同步到不熟悉的公共算力节点或频繁变更出口 IP 的机器，以免触发账号风控；临时算力节点优先使用独立 API Key。
> - **审慎开启高权限模式**：生产目录或共享存储路径（如共享数据挂载盘）下操作时，优先保持审批模式或使用 Worktree 隔离，避免无确认批量删除或覆写。
> - **外部暴露必须加鉴权**：通过公网域名访问 SCOPE 时，务必启用 Cloudflare Access 或内网 VPN 鉴权，严禁把 `4815` Bridge 端口直接裸露到公网。

### 常见问题速查

| 现象 | 常见原因 | 推荐排查方式 |
| :--- | :--- | :--- |
| 远端主机显示离线或超时 | SSH 密钥权限过宽、跳板机断开或代理环境变量缺失 | 先在本机终端执行 `ssh <host> true` 验证连通，再在「主机与部署」检查启动前命令 |
| Git 安装 Skill 报网络超时 | 算力节点直连 GitHub 被阻断 | 在「设置 -> 远程主机与部署」为该主机填好 `export HTTPS_PROXY=...` 启动前命令 |
| Antigravity 未加载某个 Skill | 旧脚本把 Skill 写到了 `~/.gemini/skills/` | 在「设置 -> Skills 管理」勾选「迁移旧 Gemini 路径」后点「一键整理并同步全部 Skill」 |
| 配置自定义 API 后想恢复订阅登录 | 启用了 API 模式开关覆盖了环境变量 | 在「设置 -> API 配置」取消勾选该 Agent 的「已启用 API 模式」并保存即可无损恢复 |
| 飞书文档同步脚本提示缺少权限 | 当前飞书应用仅开通消息权限，尚未授予文档权限 | 运行 `node scripts/sync-feishu-doc.mjs --check-perms` 按提示链接一键开通 `docx`/`drive`/`wiki` 权限 |
