export const manifest = Object.freeze({
  protocolVersion: 3,
  id: "google-colab",
  name: "Google Colab 算力与额度",
  version: "1.0.0",
  description:
    "通过已配置的 colab CLI 查询 Google Colab Compute Units (Credit) 剩余额度、实时消耗速率与活跃 GPU/TPU 实例，并在工作台顶栏展示实时余额与状态面板。",
  capabilities: ["hosts:read", "ssh:exec", "events:publish"],
  permissions: [
    "在所选主机（本机或 SSH 主机）以只读方式执行 colab version / usage / sessions / status",
    "仅在用户显式点击并二次确认后执行 colab stop 释放指定实例",
  ],
  settings: [
    {
      key: "host",
      type: "ssh-host",
      label: "Colab CLI 所在主机",
      placeholder: "留空默认 @local，或填写已配置 colab CLI 的 SSH 主机别名",
      default: "@local",
    },
    {
      key: "binaryPath",
      type: "text",
      label: "colab 命令路径（可选）",
      placeholder: "colab（自动附加 ~/.local/bin 到 PATH）",
      default: "colab",
    },
    {
      key: "refreshIntervalSec",
      type: "text",
      label: "后台自动刷新间隔（秒，0 为仅手动刷新）",
      placeholder: "120",
      default: "120",
    },
  ],
  actions: [
    { id: "inspect", label: "查看 Colab 额度与实例", result: "panel/v1", concurrency: "parallel" },
    { id: "refresh", label: "立即刷新额度与实例", result: "panel/v1", concurrency: "serial" },
    { id: "usage", label: "获取额度与实例 JSON", result: "json/v1", concurrency: "parallel" },
    { id: "stop-session", label: "停止指定 Colab 实例", result: "panel/v1", concurrency: "serial" },
  ],
  slots: {
    topbarPanel: {
      id: "google-colab-panel",
      label: "Colab",
      icon: "zap",
      action: "inspect",
      description: "查看 Google Colab Compute Units 余额、消耗速率与活跃 GPU/TPU 实例",
      live: true,
    },
  },
});
