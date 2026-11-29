export const manifest = Object.freeze({
  protocolVersion: 2,
  id: "git-worktree",
  name: "Git Worktree 隔离与 Diff",
  version: "1.0.0",
  description:
    "按需为新会话或协同 Agent 创建独立 Git Worktree 分支目录，并在会话顶栏查看工作树列表、变更状态与按需 Diff。默认关闭，不改变原生会话存储。",
  capabilities: ["hosts:read", "ssh:exec", "ui:new-session-option", "ui:conversation-drawer"],
  permissions: [
    "在所选主机（含本机）的 Git 仓库中执行 git worktree / status / diff",
    "仅在显式触发时创建或安全移除工作树（默认拒绝强制删除未提交目录）",
  ],
  settings: [
    {
      key: "baseDir",
      type: "text",
      label: "工作树根目录（可选）",
      placeholder: "留空则在仓库同级目录创建 .scope-worktrees/",
      default: "",
    },
    {
      key: "branchPrefix",
      type: "text",
      label: "默认分支前缀",
      placeholder: "scope/",
      default: "scope/",
    },
    {
      key: "autoPrune",
      type: "boolean",
      label: "移除后自动清理过期工作树引用（git worktree prune）",
      default: "true",
    },
  ],
  actions: [
    { id: "inspect", label: "查看工作树与变更", result: "panel/v1", concurrency: "parallel" },
    { id: "diff", label: "查看 Git Diff", result: "panel/v1", concurrency: "parallel" },
    { id: "list", label: "列出工作树 (JSON)", result: "json/v1", concurrency: "parallel" },
    { id: "prepare-session", label: "为新会话创建隔离 Worktree", result: "json/v1", concurrency: "serial" },
    { id: "create", label: "创建 Worktree", result: "panel/v1", concurrency: "serial" },
    { id: "remove", label: "安全移除 Worktree", result: "panel/v1", concurrency: "serial" },
  ],
  slots: {
    newSession: {
      id: "git-worktree-isolate",
      label: "在新建 Git Worktree 中隔离运行",
      description: "自动创建独立分支与工作目录，避免多个 Agent 并发修改同一工作区",
      action: "prepare-session",
      fields: [
        {
          key: "branch",
          type: "text",
          label: "分支名（可选）",
          placeholder: "留空自动生成 scope/<时间戳>",
        },
        {
          key: "baseRef",
          type: "text",
          label: "基准分支/提交（可选）",
          placeholder: "默认当前 HEAD",
        },
      ],
    },
    conversationPanel: {
      id: "git-worktree-panel",
      label: "Worktree",
      icon: "git-branch",
      action: "inspect",
      description: "查看与管理仓库 Git Worktree 及按需 Diff",
    },
  },
});
