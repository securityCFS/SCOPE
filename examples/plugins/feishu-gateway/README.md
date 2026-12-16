# scope-feishu

独立部署在 `your-scope-host` 上的飞书会议与开发任务网关（`daemon/` + 零依赖 Protocol v3 `scope-plugin/`），不污染 SCOPE 主仓。

## 架构概览

1. **`daemon/` (`scope-feishud`, Python 3.12 + `lark-oapi` + SQLite)**
   - 通过飞书 **WebSocket 长连接** 接收会议事件、机器人消息与卡片按钮回调（无需公网 Webhook/Tunnel）。
   - 在 SQLite 中持久化会议记录、任务队列与托管 Session，并原子化强制执行 **`max_active_sessions` 最大并发 Session 数量上限**（追问已有 Session 走 `sessions:send`，不占新配额；配额满时自动排队，释放后自动唤醒）。
   - 仅在回环地址 `127.0.0.1:8028` 暴露 Bearer Token API（令牌在 `~/.config/scope-feishu/api-token`，密钥在 `~/.config/scope-feishu/secrets.env`，均 `chmod 600`）。
2. **`scope-plugin/` (SCOPE Protocol v3 外部插件，零 npm 依赖)**
   - 认领待执行任务，调用 `ctx.host.sessions.spawn` / `sessions.send` / `sessions.read`（含 `lastAssistantText`），并通过 `slots.topbarPanel`（`live: true` SSE）提供全局实时顶栏面板。

## 快速启用步骤

1. 在 `your-scope-host` 写入飞书 `AppSecret`（不入库、权限 `0600`）：
   ```bash
   chmod 600 ~/.config/scope-feishu/secrets.env
   # 编辑 ~/.config/scope-feishu/secrets.env 填入 FEISHU_APP_SECRET=你的密钥
   ```
2. （可选）编辑 `~/.config/scope-feishu/config.toml`：
   - 配置 `[trust].allowed_open_ids`（或设 `allow_all_tenant_users = true`）
   - 按需调整 `[sessions].max_active_sessions`（默认 `3`）及 `[sessions.repos.*]` 仓库预设
3. 启动用户态 systemd 服务：
   ```bash
   systemctl --user daemon-reload
   systemctl --user enable --now scope-feishud.service
   systemctl --user status scope-feishud.service
   ```
4. 在飞书开放平台补充 v`1.0.1` 并发布（详见对话报告）：
   - 事件配置添加：`im.message.receive_v1`
   - 回调配置添加：`card.action.trigger`
   - （可选同步飞书任务中心）权限管理添加：`task:task:write`、`task:task:read`、`contact:user.base:readonly`，并在 `config.toml` 将 `create_feishu_task = true`
