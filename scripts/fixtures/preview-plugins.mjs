/** Synthetic, zero-PII interactive plugin fixtures for `scope preview` and demo recordings. */
import { readFileSync } from "node:fs";
import { manifest as colabManifest } from "../../bridge/plugins/google-colab/manifest.mjs";
import { manifest as worktreeManifest } from "../../bridge/plugins/git-worktree/manifest.mjs";
import { manifest as collabManifest } from "../../bridge/plugins/agent-collab/manifest.mjs";

const feishuManifest = JSON.parse(
  readFileSync(
    new URL("../../examples/plugins/feishu-gateway/scope-plugin/scope-plugin.json", import.meta.url),
    "utf8",
  ),
);
const mailManifest = JSON.parse(
  readFileSync(
    new URL("../../examples/plugins/mail-gateway/scope-plugin/scope-plugin.json", import.meta.url),
    "utf8",
  ),
);

function memoryStore(initialConfig, enabled = true) {
  let state = {
    enabled,
    config: { ...initialConfig },
    revision: 1,
    updatedAt: new Date().toISOString(),
  };
  return {
    read: () => ({ ...state, config: { ...state.config } }),
    save(next, revision) {
      if (revision !== undefined && revision !== state.revision) {
        throw Object.assign(new Error("配置版本冲突"), { statusCode: 409 });
      }
      state = {
        enabled: next?.enabled !== undefined ? Boolean(next.enabled) : state.enabled,
        config: { ...state.config, ...(next?.config || {}) },
        revision: state.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      return this.read();
    },
  };
}

function makeFixturePlugin({ manifest, source = "builtin", initialConfig = {}, enabled = true, topbarBadge, invoke }) {
  const store = memoryStore(initialConfig, enabled);
  return {
    manifest,
    source,
    store,
    busy: () => false,
    status: () => ({
      state: store.read().enabled ? "idle" : "disabled",
      result: { scannedAt: new Date().toISOString(), error: null },
    }),
    start() {},
    stop() {},
    configure() {},
    ...(topbarBadge ? { topbarBadge: () => topbarBadge(store) } : {}),
    invoke: (action, input) => invoke(action, input, store),
  };
}

export function registerPreviewPlugins(registry, { isEn = false } = {}) {
  // 1. Google Colab (Protocol v3 Topbar Live Panel)
  let colabCu = 482.5;
  let colabSessions = [
    {
      name: "ablation-a100",
      endpoint: "gpu-a100-s-demo-01",
      hardware: "A100-SXM4-40GB",
      rate: "1.42 CU/h",
      uptime: "2h 18m",
      status: "Running",
    },
    {
      name: "eval-l4-bench",
      endpoint: "gpu-l4-s-demo-02",
      hardware: "NVIDIA L4 24GB",
      rate: "0.54 CU/h",
      uptime: "41m",
      status: "Running",
    },
  ];
  const colabPanel = (notice) => ({
    resultType: "panel/v1",
    summary: isEn
      ? `Colab Pro+ · ${colabCu.toFixed(1)} CU remaining · ${colabSessions.length} active GPU runtimes`
      : `Colab Pro+ · 剩余 ${colabCu.toFixed(1)} CU · ${colabSessions.length} 个活跃 GPU 实例`,
    badges: [
      { label: `${colabCu.toFixed(1)} CU`, tone: "success" },
      { label: `${colabSessions.length} ${isEn ? "Active" : "活跃"}`, tone: "accent" },
      { label: "1.96 CU/h", tone: "neutral" },
    ],
    ...(notice ? { notice } : {}),
    sections: [
      {
        title: isEn ? "Compute Units & Plan" : "算力单元与订阅",
        items: [
          {
            id: "colab-balance",
            title: isEn ? `Current Balance: ${colabCu.toFixed(1)} Compute Units` : `当前余额：${colabCu.toFixed(1)} Compute Units`,
            subtitle: "Colab Pro+ · @local (colab CLI 0.4.2)",
            body: isEn
              ? "Estimated runway ~246 hours at current burn rate (1.96 CU/h). Topbar pill refreshes automatically via Protocol v3 SSE."
              : "按当前消耗速率（1.96 CU/h）预计可运行约 246 小时；顶栏余额通过 Protocol v3 SSE 自动实时同步。",
            badge: "Pro+",
            badgeTone: "success",
            actions: [{ id: "refresh", label: isEn ? "Refresh Now" : "立即刷新额度", tone: "accent" }],
          },
        ],
      },
      {
        title: isEn ? "Active GPU / TPU Runtimes" : "活跃 GPU / TPU 实例",
        emptyText: isEn ? "No active Colab runtimes." : "当前无运行中的 Colab 实例。",
        items: colabSessions.map((s) => ({
          id: s.name,
          title: s.name,
          subtitle: `${s.hardware} · ${s.endpoint}`,
          body: `${isEn ? "Burn rate" : "消耗速率"}: ${s.rate} · ${isEn ? "Uptime" : "已运行"}: ${s.uptime}`,
          badge: s.status,
          badgeTone: "success",
          actions: [
            {
              id: "stop-session",
              label: isEn ? "Release Runtime" : "释放实例",
              tone: "danger",
              input: { session: s.name },
            },
          ],
        })),
      },
    ],
  });

  registry.register(
    makeFixturePlugin({
      manifest: colabManifest,
      source: "builtin",
      initialConfig: { host: "@local", binaryPath: "colab", refreshIntervalSec: "120" },
      topbarBadge: () => ({
        text: `${colabCu.toFixed(1)} CU · ${colabSessions.length} ${isEn ? "active" : "活跃"}`,
        tone: "success",
      }),
      invoke: async (action, input) => {
        if (action === "refresh") {
          colabCu = Math.max(0, Number((colabCu - 0.2).toFixed(1)));
          return colabPanel({
            tone: "success",
            text: isEn
              ? `Refreshed live Colab usage: ${colabCu.toFixed(1)} CU (${colabSessions.length} active runtimes).`
              : `已刷新 Colab 实时额度：剩余 ${colabCu.toFixed(1)} CU（${colabSessions.length} 个活跃实例）。`,
          });
        }
        if (action === "stop-session") {
          const target = String(input?.session || "");
          colabSessions = colabSessions.filter((s) => s.name !== target);
          return colabPanel({
            tone: "info",
            text: isEn ? `Released Colab runtime ${target}.` : `已安全释放 Colab 实例 ${target}。`,
          });
        }
        if (action === "usage") {
          return { balance: colabCu, rateHourly: 1.96, sessions: colabSessions };
        }
        return colabPanel();
      },
    }),
  );

  // 2. Feishu Meeting & Dev Task Gateway (Protocol v3 Live SSE Topbar Panel)
  let feishuMaxSessions = 3;
  let feishuMinutesExported = false;
  let feishuTasks = [
    {
      id: "T-204",
      title: isEn ? "Verify v2 reward ablation across 5 seeds" : "复核 v2 奖励函数 5 组随机种子消融指标",
      provider: "antigravity · lab-gpu",
      status: isEn ? "Running" : "执行中",
      tone: "accent",
      meta: "Session #1/3 · /workspace/vision",
    },
    {
      id: "T-205",
      title: isEn ? "Add unit tests for peer terminal egress guard" : "补充联邦终端出站防泄漏守卫回归测试",
      provider: "codex · build-node",
      status: isEn ? "Running" : "执行中",
      tone: "accent",
      meta: "Session #2/3 · /workspace/scope",
    },
    {
      id: "T-206",
      title: isEn ? "Summarize weekly benchmark table to Feishu doc" : "整理本周评测汇总表并回写飞书卡片",
      provider: "claude · @local",
      status: isEn ? "Queued (cap 2/3)" : "等待认领",
      tone: "warning",
      meta: "/workspace/research",
    },
  ];
  const feishuPanel = (notice) => {
    const activeCount = feishuTasks.filter((t) => t.tone === "accent").length;
    return {
      resultType: "panel/v1",
      summary: isEn
        ? `Feishu WS Connected · Active Sessions ${activeCount}/${feishuMaxSessions} · 1 Live Meeting`
        : `飞书 WebSocket 长连接正常 · 并发配额 ${activeCount}/${feishuMaxSessions} · 1 场进行中会议`,
      badges: [
        { label: isEn ? "WS Connected" : "长连接在线", tone: "success" },
        { label: `${isEn ? "Quota" : "并发"} ${activeCount}/${feishuMaxSessions}`, tone: "accent" },
        { label: isEn ? "Audio Copilot ON" : "会中伴侣在线", tone: "success" },
      ],
      ...(notice ? { notice } : {}),
      sections: [
        {
          title: isEn ? "Active Meeting & Live Transcript" : "当前活跃会议与实时纪要",
          items: [
            {
              id: "mtg-demo-01",
              title: isEn ? "Weekly Embodied Eval Alignment (Meeting #882-910)" : "周度具身评测对齐会（会议号 882-910）",
              subtitle: isEn
                ? "Audio companion streaming · 18 transcript segments"
                : "音频伴侣采集在线 · 已转写 18 条发言",
              body: feishuMinutesExported
                ? isEn
                  ? "Minutes exported: https://docs.example.com/minutes/demo-01 — 3 action items synced."
                  : "纪要云文档已导出：https://docs.example.com/minutes/demo-01（含 3 项待办决策）"
                : isEn
                  ? "Alice: Let's verify the 5-seed delta on lab-gpu before tagging v0.3.0, and dispatch a Feishu task to track completion."
                  : "Alice：先在 lab-gpu 跑完 5 组种子的消融复核，再由飞书机器人把结论卡片回传到项目群。",
              badge: isEn ? "Live" : "采集中",
              badgeTone: "success",
              actions: [
                {
                  id: "export-minutes",
                  label: isEn ? "Export Minutes Doc" : "导出纪要云文档",
                  tone: "accent",
                  input: { meeting_id: "mtg-demo-01" },
                },
                {
                  id: "meeting-create-task",
                  label: isEn ? "Create Dev Task" : "转为开发任务",
                  input: { meeting_id: "mtg-demo-01" },
                },
              ],
            },
          ],
        },
        {
          title: isEn ? "Feishu Dev Task Queue & Session Cap" : "飞书开发任务队列与并发限额",
          items: feishuTasks.map((t) => ({
            id: t.id,
            title: `${t.id} · ${t.title}`,
            subtitle: `${t.provider} · ${t.meta}`,
            badge: t.status,
            badgeTone: t.tone,
            actions:
              t.tone === "warning"
                ? [{ id: "approve-task", label: isEn ? "Dispatch Now" : "立即派发", tone: "accent", input: { task_id: t.id } }]
                : [],
          })),
        },
      ],
      forms: [
        {
          id: "feishu-cap-form",
          title: isEn ? "Adjust Max Concurrent Sessions" : "动态调整最大并发 Session 上限",
          action: "set-limit",
          submitLabel: isEn ? "Apply Limit" : "更新并发上限",
          fields: [
            {
              key: "maxActiveSessions",
              type: "text",
              label: isEn ? "Max Active Sessions (1–50)" : "允许的最大并发 Session 数（1–50）",
              default: String(feishuMaxSessions),
            },
          ],
        },
      ],
    };
  };

  registry.register(
    makeFixturePlugin({
      manifest: feishuManifest,
      source: "local",
      initialConfig: {
        apiUrl: "http://127.0.0.1:8028",
        tokenFile: "~/.config/scope-feishu/api-token",
        dispatch: "true",
        maxActiveSessions: "3",
        defaultProvider: "antigravity",
        defaultHost: "@local",
        defaultCwd: "~/projects/SCOPE",
      },
      topbarBadge: () => {
        const activeCount = feishuTasks.filter((t) => t.tone === "accent").length;
        return { text: `${activeCount}/${feishuMaxSessions}`, tone: "accent" };
      },
      invoke: async (action, input) => {
        const pushLive = (panel) => {
          const activeCount = feishuTasks.filter((t) => t.tone === "accent").length;
          try {
            registry.eventHub?.publish("scope-feishu", "panel", panel);
            registry.eventHub?.publish("scope-feishu", "badge", {
              text: `${activeCount}/${feishuMaxSessions}`,
              tone: activeCount >= feishuMaxSessions ? "warning" : "accent",
            });
          } catch {
            /* ignore if hub has no listeners */
          }
          return panel;
        };
        if (action === "export-minutes") {
          feishuMinutesExported = true;
          return pushLive(
            feishuPanel({
              tone: "success",
              text: isEn
                ? "Meeting minutes exported to Feishu Doc (https://docs.example.com/minutes/demo-01)."
                : "已生成结构化会议纪要并写入飞书云文档（https://docs.example.com/minutes/demo-01）。",
            }),
          );
        }
        if (action === "approve-task") {
          const tid = String(input?.task_id || "");
          const existing = feishuTasks.find((t) => t.id === tid);
          if (existing) {
            const activeCount = feishuTasks.filter((t) => t.tone === "accent").length;
            existing.status = isEn ? "Running" : "执行中";
            existing.tone = "accent";
            existing.meta = `Session #${Math.min(feishuMaxSessions, activeCount + 1)}/${feishuMaxSessions} · ${existing.meta}`;
          } else if (tid) {
            const activeCount = feishuTasks.filter((t) => t.tone === "accent").length;
            feishuTasks = [
              {
                id: tid,
                title: String(input?.title || (isEn ? "Verify v2 reward ablation across 5 seeds" : "复核 v2 奖励函数 5 种子消融指标")),
                provider: String(input?.provider || "antigravity · lab-gpu"),
                status: isEn ? "Running" : "执行中",
                tone: "accent",
                meta: `Session #${Math.min(feishuMaxSessions, activeCount + 1)}/${feishuMaxSessions} · ${String(input?.cwd || "/workspace/vision")}`,
              },
              ...feishuTasks,
            ];
          }
          return pushLive(
            feishuPanel({
              tone: "success",
              text: isEn
                ? `Approved ${tid || "task"} via Feishu card callback and claimed an active SCOPE session.`
                : `收到飞书互动卡片批准回调（card.action.trigger），${tid || "任务"} 已认领并启动 SCOPE 会话。`,
            }),
          );
        }
        if (action === "dispatch-now") {
          const tid = String(input?.task_id || "");
          const target = tid ? feishuTasks.find((t) => t.id === tid) : feishuTasks.find((t) => t.tone === "accent");
          if (target) {
            target.status = isEn ? "Completed" : "已完成";
            target.tone = "success";
          }
          const panel = pushLive(
            feishuPanel({
              tone: "success",
              text: isEn
                ? `Task ${target?.id || tid} finished; structured Agent reply synced back to the Feishu card.`
                : `任务 ${target?.id || tid} 已执行完成，结构化 Agent 结论已实时回传至飞书卡片。`,
            }),
          );
          return { ok: true, completed: target?.id || null, panel };
        }
        if (action === "meeting-decide") {
          const tid = String(input?.task_id || "T-207");
          return pushLive(
            feishuPanel({
              tone: "info",
              text: isEn
                ? `Received Feishu /send ${tid} follow-up — reused existing session (0 extra quota consumed).`
                : `收到飞书 /send ${tid} 追问：复用原 SCOPE Session 继续执行，不占用新配额。`,
            }),
          );
        }
        if (action === "close-session") {
          const tid = String(input?.task_id || "");
          const target = feishuTasks.find((t) => t.id === tid);
          if (target) {
            target.status = isEn ? "Closed" : "已释放";
            target.tone = "neutral";
          }
          return pushLive(
            feishuPanel({
              tone: "info",
              text: isEn ? `Released session slot for ${tid}.` : `已释放 ${tid} 占用的并发 Session 配额。`,
            }),
          );
        }
        if (action === "meeting-create-task") {
          feishuTasks = [
            {
              id: `T-${207 + feishuTasks.length - 3}`,
              title: isEn ? "Run 5-seed robustness check from meeting action item" : "根据会议待办自动派发 5 种子鲁棒性评测",
              provider: "antigravity · lab-gpu",
              status: isEn ? "Running" : "执行中",
              tone: "accent",
              meta: `Session #${feishuTasks.filter((t) => t.tone === "accent").length + 1}/${feishuMaxSessions} · /workspace/vision`,
            },
            ...feishuTasks,
          ];
          return pushLive(
            feishuPanel({
              tone: "success",
              text: isEn
                ? "Created dev task from live meeting context and claimed an active SCOPE session slot."
                : "已从当前会议讨论一键创建开发任务并自动拉起 SCOPE 会话。",
            }),
          );
        }
        if (action === "set-limit") {
          const next = Math.max(1, Math.min(50, Number(input?.maxActiveSessions || feishuMaxSessions) || 3));
          feishuMaxSessions = next;
          return pushLive(
            feishuPanel({
              tone: "success",
              text: isEn ? `Updated concurrent session cap to ${next}.` : `最大并发 Session 上限已更新为 ${next}。`,
            }),
          );
        }
        if (action === "health") {
          return { ok: true, ws: { connected: true }, active_sessions: 2, max_active_sessions: feishuMaxSessions };
        }
        return feishuPanel();
      },
    }),
  );

  // 3. Git Worktree Isolation & Diff (Protocol v2 Conversation Drawer + New Session Slot)
  let showWorktreeDiff = false;
  let worktrees = [
    {
      branch: "main",
      path: "/workspace/vision",
      status: isEn ? "Clean" : "干净",
      tone: "neutral",
      detail: "HEAD a14c8f2 · Primary checkout",
    },
    {
      branch: "scope/ablation-v2",
      path: "/workspace/.scope-worktrees/ablation-v2",
      status: isEn ? "3 files modified (+42 / -11)" : "3 个文件变更（+42 / -11）",
      tone: "warning",
      detail: "eval_runner.py, reward_cfg.yaml, test_eval.py",
    },
    {
      branch: "scope/eval-metrics",
      path: "/workspace/.scope-worktrees/eval-metrics",
      status: isEn ? "1 file modified (+18 / -4)" : "1 个文件变更（+18 / -4）",
      tone: "accent",
      detail: "metrics_table.py",
    },
  ];
  const sampleDiff = `diff --git a/eval_runner.py b/eval_runner.py
index 9f4a21c..c81d904 100644
--- a/eval_runner.py
+++ b/eval_runner.py
@@ -84,7 +84,11 @@ def evaluate_seeds(policy, seeds=(0, 1, 2, 3, 4)):
-    scores = [run_episode(policy, s) for s in seeds]
-    return {"mean": sum(scores) / len(scores)}
+    scores = [run_episode(policy, s, deterministic=True) for s in seeds]
+    mean = sum(scores) / len(scores)
+    variance = sum((x - mean) ** 2 for x in scores) / len(scores)
+    return {"mean": round(mean, 4), "std": round(variance ** 0.5, 4), "seeds": len(scores)}`;

  const worktreePanel = (notice) => ({
    resultType: "panel/v1",
    summary: isEn
      ? `lab-gpu · /workspace/vision · ${worktrees.length} worktrees isolated`
      : `lab-gpu · /workspace/vision · 共 ${worktrees.length} 个隔离工作树`,
    badges: [
      { label: `${worktrees.length} Worktrees`, tone: "accent" },
      { label: isEn ? "Main Clean" : "主分支干净", tone: "success" },
    ],
    ...(notice ? { notice } : {}),
    sections: [
      {
        title: isEn ? "Repository Worktrees" : "当前仓库 Worktree 列表",
        items: worktrees.map((w) => ({
          id: w.branch,
          title: w.branch,
          subtitle: w.path,
          body: w.detail,
          badge: w.status,
          badgeTone: w.tone,
          ...(showWorktreeDiff && w.branch === "scope/ablation-v2" ? { code: sampleDiff } : {}),
          actions:
            w.branch !== "main"
              ? [
                  {
                    id: "diff",
                    label: isEn ? "Inspect Git Diff" : "查看 Git Diff",
                    tone: "accent",
                    input: { branch: w.branch },
                  },
                ]
              : [],
        })),
      },
    ],
    forms: [
      {
        id: "create-wt-form",
        title: isEn ? "Create Isolated Worktree" : "新建隔离 Worktree 分支",
        action: "create",
        submitLabel: isEn ? "Create Worktree" : "创建 Worktree",
        fields: [
          {
            key: "branch",
            type: "text",
            label: isEn ? "Branch Name" : "新分支名",
            default: "scope/reward-sweep",
          },
        ],
      },
    ],
  });

  registry.register(
    makeFixturePlugin({
      manifest: worktreeManifest,
      source: "builtin",
      initialConfig: { baseDir: "", branchPrefix: "scope/", autoPrune: "true" },
      invoke: async (action, input) => {
        if (action === "diff") {
          showWorktreeDiff = true;
          return worktreePanel({
            tone: "info",
            text: isEn
              ? "Loaded unified Git diff for scope/ablation-v2 (+42 / -11 across 3 files)."
              : "已加载 scope/ablation-v2 分支 Git Diff（3 个文件，+42 / -11）。",
          });
        }
        if (action === "create") {
          const branch = String(input?.branch || "scope/reward-sweep").trim() || "scope/reward-sweep";
          if (!worktrees.some((w) => w.branch === branch)) {
            worktrees = [
              ...worktrees,
              {
                branch,
                path: `/workspace/.scope-worktrees/${branch.replace(/^scope\//, "")}`,
                status: isEn ? "Clean (new)" : "新建就绪",
                tone: "success",
                detail: "Branched from HEAD a14c8f2",
              },
            ];
          }
          return worktreePanel({
            tone: "success",
            text: isEn
              ? `Created isolated worktree ${branch} without touching main.`
              : `已创建独立隔离工作树 ${branch}，主目录零污染。`,
          });
        }
        return worktreePanel();
      },
    }),
  );

  // 4. Multi-Agent Collab & Handoff (Protocol v2 Conversation Drawer)
  let collabSummaryExpanded = false;
  let collabPeers = [
    {
      id: "peer-claude-01",
      title: isEn ? "Claude Code · Audit reward regression" : "Claude Code · 排查奖励指标回归",
      subtitle: "lab-gpu · /workspace/.scope-worktrees/ablation-v2",
      badge: isEn ? "Completed" : "已完成",
      tone: "success",
      summary: isEn
        ? "Identified non-deterministic seed reset in eval_runner.py; verified +4.2% gain across all 5 seeds."
        : "已定位 eval_runner.py 随机种子未重置问题，5 组种子均值提升 +4.2%，全部回归测试通过。",
    },
    {
      id: "peer-agy-02",
      title: isEn ? "Antigravity · Render convergence plots" : "Antigravity · 生成消融曲线与对比表",
      subtitle: "lab-gpu · /workspace/vision",
      badge: isEn ? "Running" : "工作中",
      tone: "accent",
      summary: isEn
        ? "Generating side-by-side training curves and LaTeX summary table."
        : "正在汇总多轮实验数据并渲染对比曲线与 LaTeX 表格。",
    },
  ];
  const collabPanel = (notice) => ({
    resultType: "panel/v1",
    summary: isEn
      ? `Linked ${collabPeers.length} sibling sessions across Codex · Claude Code · Antigravity`
      : `已关联 ${collabPeers.length} 个跨端协同会话（Codex · Claude Code · Antigravity）`,
    badges: [
      { label: `${collabPeers.length} ${isEn ? "Siblings" : "协同会话"}`, tone: "accent" },
      { label: "Worktree Auto-Isolation", tone: "success" },
    ],
    ...(notice ? { notice } : {}),
    sections: [
      {
        title: isEn ? "Cross-Agent Lineage & Summaries" : "跨 Agent 派发谱系与进展摘要",
        items: collabPeers.map((p) => ({
          id: p.id,
          title: p.title,
          subtitle: p.subtitle,
          body: collabSummaryExpanded || p.id === "peer-claude-01" ? p.summary : p.summary.slice(0, 48) + "…",
          badge: p.badge,
          badgeTone: p.tone,
          actions: [
            {
              id: "read-peer",
              label: isEn ? "Read Full Summary" : "读取完整摘要",
              tone: "accent",
              input: { peerId: p.id },
            },
          ],
        })),
      },
    ],
    forms: [
      {
        id: "collab-handoff-form",
        title: isEn ? "Handoff Context to Another Agent" : "一键带摘要交接给另一 Agent",
        action: "handoff",
        submitLabel: isEn ? "Dispatch Handoff" : "派发交接会话",
        fields: [
          {
            key: "provider",
            type: "select",
            label: isEn ? "Target Agent" : "目标 Agent",
            default: "antigravity",
            options: [
              { value: "antigravity", label: "Antigravity (Gemini)" },
              { value: "claude", label: "Claude Code" },
              { value: "codex", label: "Codex (GPT)" },
            ],
          },
          {
            key: "instruction",
            type: "text",
            label: isEn ? "Follow-up Goal" : "交接任务指令",
            default: isEn
              ? "Review the ablation diff and prepare release checklist"
              : "复核消融 Diff 并整理发布验证清单",
          },
          {
            key: "useWorktree",
            type: "checkbox",
            label: isEn ? "Auto-isolate in dedicated Git Worktree" : "自动创建独立 Git Worktree 隔离",
            default: "true",
          },
        ],
      },
    ],
  });

  registry.register(
    makeFixturePlugin({
      manifest: collabManifest,
      source: "builtin",
      initialConfig: { defaultUseWorktree: "true", handoffMaxChars: "4000" },
      invoke: async (action, input) => {
        if (action === "read-peer") {
          collabSummaryExpanded = true;
          return collabPanel({
            tone: "info",
            text: isEn
              ? "Loaded verified handback summary and diff metrics from sibling session."
              : "已拉取协同子会话完整摘要与实验指标回传。",
          });
        }
        if (action === "handoff") {
          const prov = String(input?.provider || "antigravity");
          const inst = String(input?.instruction || "Review ablation diff").trim();
          collabPeers = [
            {
              id: `peer-handoff-${collabPeers.length + 1}`,
              title: `${prov === "antigravity" ? "Antigravity" : prov === "claude" ? "Claude Code" : "Codex"} · ${inst}`,
              subtitle: "lab-gpu · /workspace/.scope-worktrees/handoff-review",
              badge: isEn ? "Spawned" : "已派发",
              tone: "accent",
              summary: isEn
                ? "Received full workspace Git ground truth + recent 12-turn summary capsule."
                : "已接收完整 Git 基线与近 12 轮摘要胶囊，正在独立 Worktree 中执行。",
            },
            ...collabPeers,
          ];
          return collabPanel({
            tone: "success",
            text: isEn
              ? `Dispatched handoff session to ${prov} with isolated Git worktree.`
              : `已成功带摘要交接给 ${prov}，并自动分配独立 Worktree 分支。`,
          });
        }
        return collabPanel();
      },
    }),
  );

  // 5. Self-Hosted Cloudflare Email Agent Gateway (Protocol v2 Settings Card & Actions)
  registry.register(
    makeFixturePlugin({
      manifest: mailManifest,
      source: "local",
      initialConfig: {
        apiUrl: "http://127.0.0.1:8026",
        tokenFile: "~/.config/scope-mail/api-token",
        dispatch: "true",
        provider: "claude",
        host: "@local",
        cwd: "~/mail-agent/workspace",
        permissionMode: "default",
        allowCodex: "false",
        pollSeconds: "20",
        timeoutMinutes: "60",
      },
      invoke: async (action) => {
        if (action === "health") {
          return {
            ok: true,
            service: "xmaild",
            domain: "example.com",
            runner: "scope",
            dmarc_dkim_strict: true,
            hmac_verified: true,
          };
        }
        if (action === "inbox") {
          return {
            domain: "example.com",
            count: 2,
            messages: [
              {
                id: "msg-901",
                from: "owner@example.org",
                to: "agent@example.com",
                subject: "[SCOPE] Nightly 5-seed benchmark summary",
                dmarc: "pass",
                dkim: "pass",
                receivedAt: new Date(Date.now() - 420_000).toISOString(),
              },
              {
                id: "msg-902",
                from: "ci-alerts@example.org",
                to: "owner@example.com",
                subject: "Release v0.3.0 provenance verified",
                dmarc: "pass",
                dkim: "pass",
                receivedAt: new Date(Date.now() - 1800_000).toISOString(),
              },
            ],
          };
        }
        if (action === "tasks") {
          return {
            runner: "scope",
            tasks: [
              {
                id: "mail-task-12",
                from: "owner@example.org",
                subject: "Summarize nightly 5-seed benchmark",
                status: "completed",
                provider: "claude",
                replySent: true,
              },
            ],
          };
        }
        if (action === "send") {
          return {
            sent: true,
            from: "agent@example.com",
            to: "owner@example.org",
            subject: "SCOPE Plugin Demo Notification",
            transport: "cloudflare-worker-send_email",
          };
        }
        return { ok: true, action };
      },
    }),
  );
}
