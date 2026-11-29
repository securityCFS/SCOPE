export const manifest = Object.freeze({
  protocolVersion: 2,
  id: "agent-collab",
  name: "多 Agent 协同与摘要交接",
  version: "1.0.0",
  description:
    "连接已授权的 Claude Code、Codex 与 Antigravity：记录跨 Agent 派发谱系，支持一键带摘要交接、并行多 Agent 派发与结论回收；开启 Git Worktree 插件时可自动按分支隔离。",
  capabilities: [
    "hosts:read",
    "sessions:read",
    "sessions:spawn",
    "plugins:call",
    "ui:conversation-drawer",
  ],
  permissions: [
    "读取三端会话目录与指定会话的最新进展摘要",
    "按用户或 Agent 指令在目标主机拉起原生 Claude / Codex / Antigravity 会话",
    "可选调用 git-worktree 插件自动为协同会话创建独立工作树",
  ],
  settings: [
    {
      key: "defaultUseWorktree",
      type: "boolean",
      label: "协同派发/交接默认创建独立 Worktree（需同时启用 Git Worktree 插件）",
      default: "false",
    },
    {
      key: "handoffMaxChars",
      type: "text",
      label: "交接摘要最大字符数",
      placeholder: "4000",
      default: "4000",
    },
  ],
  actions: [
    { id: "inspect", label: "打开协同面板", result: "panel/v1", concurrency: "parallel" },
    { id: "list-peers", label: "列出协同会话 (JSON)", result: "json/v1", concurrency: "parallel" },
    { id: "read-peer", label: "读取目标会话摘要", result: "panel/v1", concurrency: "parallel" },
    { id: "spawn-peer", label: "派发单个协同会话", result: "panel/v1", concurrency: "serial" },
    { id: "handoff", label: "带摘要交接给另一 Agent", result: "panel/v1", concurrency: "serial" },
    { id: "fanout", label: "并行派发给多个 Agent", result: "panel/v1", concurrency: "serial" },
  ],
  slots: {
    conversationPanel: {
      id: "agent-collab-panel",
      label: "协同",
      icon: "users",
      action: "inspect",
      description: "跨 Claude / Codex / Antigravity 协同派发、并行对比与带摘要交接",
    },
  },
});
