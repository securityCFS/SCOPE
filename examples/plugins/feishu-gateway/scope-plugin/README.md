# scope-feishu SCOPE 外部插件（Protocol v3）

零外部 npm 依赖，连接本机回环守护进程 `scope-feishud`（默认 `http://127.0.0.1:8028`）。

## 安装与更新

```bash
node ~/scope/bin/scope.mjs plugin add ~/projects/scope-feishu/scope-plugin
```

安装后在 SCOPE Web UI → **设置 → 插件** 中启用 `scope-feishu`，可按需调整：
- `maxActiveSessions`：允许的最大并发 Session 数量上限（与守护进程 `config.toml` 中 `max_active_sessions` 取较小值严格生效）
- `countAllHostSessions`：是否把目标主机上所有活跃 Session（含非飞书创建的）都计入配额
- `defaultProvider` / `defaultHost` / `defaultCwd`：默认派发目标
