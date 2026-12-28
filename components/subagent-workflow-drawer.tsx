"use client";
import { useEffect, useMemo, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Bot,
  Brain,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  GitBranch,
  LoaderCircle,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { AgentLogo } from "@/components/agent-logo";
import { CopyablePre } from "@/components/copyable-pre";
import { useLocale } from "@/lib/i18n";
import { DEFAULT_LAYOUT_PREFS, useLayoutPrefs } from "@/lib/layout-prefs";
import { SubagentDisplayToggles } from "@/components/subagent-display-toggles";
import { MarkdownBody } from "@/features/workspace/shared";
import "./subagent-workflow-drawer.css";

export type SubagentWorkflowStep = {
  id: string;
  kind:
    | "prompt"
    | "thinking"
    | "tool"
    | "command"
    | "assistant"
    | "error"
    | "note";
  title?: string;
  toolName?: string;
  summary?: string;
  text?: string;
  command?: string;
  inputPreview?: string;
  inputTruncated?: boolean;
  output?: string;
  outputTruncated?: boolean;
  isError?: boolean;
  status?: string;
  durationMs?: number | null;
  truncated?: boolean;
  timestamp?: string | number | null;
};

export type SubagentDrawerItem = {
  id: string;
  label: string;
  role?: string;
  typeName?: string;
  model?: string;
  provider?: "codex" | "claude" | "antigravity";
  crossModel?: boolean;
  isolation?: "readonly" | "worktree" | "shared";
  branch?: string;
  worktreePath?: string;
  worktreeCleaned?: boolean;
  waitingPermissionsCount?: number;
  spawnDepth?: number | null;
  status: string;
  lastAction?: string;
  taskTitle?: string;
  updatedAt?: number | null;
};

export type CrossModelDrawerActions = {
  provider: "codex" | "claude" | "antigravity";
  isolation: "readonly" | "worktree" | "shared";
  branch?: string;
  worktreePath?: string;
  worktreeCleaned?: boolean;
  waitingPermissions?: Array<{
    id: string;
    tool?: string;
    toolName?: string;
    description?: string;
  }>;
  diff: {
    data: {
      hasWorktree: boolean;
      cleaned?: boolean;
      branch?: string;
      worktreePath?: string;
      changedFiles?: Array<{ code: string; file: string }>;
      stat?: string;
      patch?: string;
      truncated?: boolean;
    } | null;
    loading: boolean;
    error: string;
    load: () => void;
  };
  actionBusy: boolean;
  actionNotice: { kind: "ok" | "error"; text: string } | null;
  onSendMessage: (message: string, mode: "queue" | "steer") => Promise<void> | void;
  onApprovePermission: (requestId: string, decision: "allow" | "deny") => Promise<void> | void;
  onApplyDiff: (cleanupWorktree: boolean) => Promise<void> | void;
  onDiscardWorktree: () => Promise<void> | void;
  onCancel: (cleanupWorktree: boolean) => Promise<void> | void;
};

export type SubagentHistoryCleanupActions = {
  finishedCount: number;
  uncleanedWorktreeCount: number;
  busy: boolean;
  notice: { kind: "ok" | "error"; text: string } | null;
  onCleanup: (opts: {
    cleanupWorktrees: boolean;
    forceDirtyWorktrees: boolean;
  }) => Promise<unknown> | void;
  onRemoveOne: (id: string) => Promise<{ removedCount?: number } | null | void> | void;
};

type StepFilter = "all" | "dialogue" | "tools" | "thinking" | "errors";

function formatTime(ts?: string | number | null): string {
  if (ts == null || ts === "") return "";
  const date = typeof ts === "number" ? new Date(ts) : new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatDateTime(ts?: string | number | null): string {
  if (ts == null || ts === "") return "";
  const date = typeof ts === "number" ? new Date(ts) : new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString([], {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDuration(ms?: number | null): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function extractHandbackMarkdown(step: SubagentWorkflowStep): string | null {
  if (
    (step.toolName !== "SubagentHandback" && step.toolName !== "send_message") ||
    !step.inputPreview
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(step.inputPreview) as Record<string, unknown>;
    for (const key of ["Message", "result", "report", "summary", "message", "output"]) {
      const value = parsed[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  } catch {
    return null;
  }
  return null;
}

export function SubagentWorkflowDrawer({
  open,
  providerLabel,
  items,
  totalSubagents,
  selectedId,
  onSelect,
  onClose,
  onRefresh,
  onLoadMore,
  loading,
  error,
  steps,
  partial,
  totalSteps,
  truncated,
  hasMore,
  host,
  cwd,
  activeStatus,
  activeModel,
  activeTypeName,
  activeSpawnDepth,
  activeRole,
  crossModel,
  historyCleanup,
}: {
  open: boolean;
  providerLabel: string;
  items: SubagentDrawerItem[];
  totalSubagents?: number;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onClose: () => void;
  onRefresh: () => void;
  onLoadMore?: () => void;
  loading: boolean;
  error: string;
  steps: SubagentWorkflowStep[];
  partial?: string;
  totalSteps?: number;
  truncated?: boolean;
  hasMore?: boolean;
  host?: string;
  cwd?: string;
  activeStatus?: string;
  activeModel?: string;
  activeTypeName?: string;
  activeSpawnDepth?: number | null;
  activeRole?: string;
  crossModel?: CrossModelDrawerActions | null;
  historyCleanup?: SubagentHistoryCleanupActions | null;
}) {
  const { tr } = useLocale();
  const { prefs: layoutPrefs, update: updateLayoutPrefs } = useLayoutPrefs();
  const [stepFilter, setStepFilter] = useState<StepFilter>("all");
  const startDrawerResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = layoutPrefs.drawerWidth;
    const onMove = (moveEvent: PointerEvent) => {
      updateLayoutPrefs({ drawerWidth: startWidth + (startX - moveEvent.clientX) });
    };
    const onEnd = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  };
  const [expandAll, setExpandAll] = useState(false);
  const [dirQuery, setDirQuery] = useState("");
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [cleanupWorktrees, setCleanupWorktrees] = useState(true);
  const [forceDirtyWorktrees, setForceDirtyWorktrees] = useState(false);
  const [detailTab, setDetailTab] = useState<"workflow" | "diff">("workflow");
  const [steerInput, setSteerInput] = useState("");

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  const counts = useMemo(() => {
    let dialogue = 0;
    let tools = 0;
    let thinking = 0;
    let errors = 0;
    for (const step of steps) {
      if (step.kind === "prompt" || step.kind === "assistant" || extractHandbackMarkdown(step)) {
        dialogue += 1;
      }
      if (step.kind === "tool" || step.kind === "command") tools += 1;
      if (step.kind === "thinking") thinking += 1;
      if (step.kind === "error" || step.isError) errors += 1;
    }
    return { dialogue, tools, thinking, errors };
  }, [steps]);

  const filteredSteps = useMemo(() => {
    if (stepFilter === "all") return steps;
    if (stepFilter === "dialogue") {
      return steps.filter(
        (s) =>
          s.kind === "prompt" ||
          s.kind === "assistant" ||
          Boolean(extractHandbackMarkdown(s)),
      );
    }
    if (stepFilter === "tools") {
      return steps.filter((s) => s.kind === "tool" || s.kind === "command");
    }
    if (stepFilter === "thinking") {
      return steps.filter((s) => s.kind === "thinking");
    }
    return steps.filter((s) => s.kind === "error" || s.isError);
  }, [steps, stepFilter]);

  const groupedDirectory = useMemo(() => {
    const q = dirQuery.trim().toLowerCase();
    const list = q
      ? items.filter(
          (item) =>
            (item.role || item.label).toLowerCase().includes(q) ||
            (item.typeName || "").toLowerCase().includes(q) ||
            (item.model || "").toLowerCase().includes(q) ||
            (item.taskTitle || "").toLowerCase().includes(q) ||
            item.id.toLowerCase().includes(q),
        )
      : items;
    const groups: { key: string; title: string; items: SubagentDrawerItem[] }[] = [];
    const byKey = new Map<string, { key: string; title: string; items: SubagentDrawerItem[] }>();
    for (const item of list) {
      const taskKey = item.taskTitle ? `task:${item.taskTitle}` : "other";
      let group = byKey.get(taskKey);
      if (!group) {
        group = {
          key: taskKey,
          title: item.taskTitle || "",
          items: [],
        };
        byKey.set(taskKey, group);
        groups.push(group);
      }
      group.items.push(item);
    }
    return groups;
  }, [items, dirQuery]);

  if (!open) return null;

  const statusText: Record<string, string> = {
    working: tr("工作中", "Working"),
    running: tr("运行中", "Running"),
    completed: tr("已完成", "Completed"),
    idle: tr("已结束", "Idle"),
    failed: tr("失败", "Failed"),
    stopped: tr("已停止", "Stopped"),
  };

  const totalCount = Math.max(totalSubagents || 0, items.length);
  const workingCount = items.filter(
    (item) => item.status === "working" || item.status === "running",
  ).length;
  const selectedIndex = selectedId
    ? items.findIndex((item) => item.id === selectedId)
    : -1;
  const selectedItem = selectedIndex >= 0 ? items[selectedIndex] : null;
  const status = activeStatus || selectedItem?.status || "completed";
  const isWorking = status === "working" || status === "running";
  const model = activeModel || selectedItem?.model || "";
  const typeName = activeTypeName || selectedItem?.typeName || "";
  const spawnDepth = activeSpawnDepth ?? selectedItem?.spawnDepth ?? null;
  const title =
    activeRole || selectedItem?.role || selectedItem?.label || selectedId || "";

  const selectSubagent = (nextId: string | null) => {
    setStepFilter("all");
    setExpandAll(false);
    setDetailTab("workflow");
    setSteerInput("");
    onSelect(nextId);
  };
  const showDiffTab = Boolean(crossModel && crossModel.isolation === "worktree");
  const effectiveTab = showDiffTab ? detailTab : "workflow";
  const effectiveProviderLabel = crossModel
    ? crossModel.provider === "codex"
      ? "Codex · GPT"
      : crossModel.provider === "claude"
        ? "Claude Code"
        : "Antigravity"
    : providerLabel;

  const prefsToggleButton = (
    <button
      type="button"
      className={`subagent-drawer-icon-btn${prefsOpen ? " is-active" : ""}`}
      onClick={() => setPrefsOpen((value) => !value)}
      aria-expanded={prefsOpen}
      title={tr("子代理显示开关", "Subagent display toggles")}
    >
      <SlidersHorizontal size={13} />
      {tr("显示开关", "Display")}
    </button>
  );

  const prefsPanel = prefsOpen ? <SubagentDisplayToggles variant="drawer" /> : null;

  return (
    <div
      className="subagent-drawer-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside
        className="subagent-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={tr("子代理工作流详情", "Subagent workflow inspector")}
      >
        <div
          className="drawer-edge-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label={tr("拖动调整抽屉宽度（双击重置）", "Resize drawer width (double-click to reset)")}
          title={tr("左右拖动调整抽屉宽度（双击重置）", "Drag to resize drawer width")}
          onPointerDown={startDrawerResize}
          onDoubleClick={() =>
            updateLayoutPrefs({ drawerWidth: DEFAULT_LAYOUT_PREFS.drawerWidth })
          }
        />
        {!selectedId ? (
          <>
            <header className="subagent-drawer-header">
              <div className="subagent-drawer-title">
                <div className="subagent-drawer-title-row">
                  <span className="subagent-drawer-pill">{providerLabel}</span>
                  {workingCount > 0 && (
                    <span className="subagent-drawer-pill is-working">
                      <LoaderCircle size={11} className="is-spinning" />
                      {tr(`${workingCount} 个工作中`, `${workingCount} working`)}
                    </span>
                  )}
                  <span className="subagent-drawer-pill is-completed">
                    <Bot size={11} />
                    {tr(`共 ${totalCount} 个子代理`, `${totalCount} subagents`)}
                  </span>
                </div>
                <h3>{tr("会话子代理总览", "Session Subagents")}</h3>
                <div className="subagent-drawer-meta">
                  <span>
                    {tr(
                      "点击任意子代理查看其完整思考、工具调用与输出工作流",
                      "Select any subagent to inspect its full step-by-step workflow",
                    )}
                  </span>
                </div>
              </div>
              <div className="subagent-drawer-actions">
                {historyCleanup && historyCleanup.finishedCount > 0 && (
                  <button
                    type="button"
                    data-testid="subagent-drawer-cleanup-btn"
                    className={`subagent-drawer-icon-btn${cleanupOpen ? " is-active" : ""}`}
                    disabled={historyCleanup.busy}
                    onClick={() => setCleanupOpen((v) => !v)}
                    title={tr(
                      "清理本会话已结束的跨模型历史子代理",
                      "Clean up finished cross-model subagents in this session",
                    )}
                  >
                    <Trash2 size={13} />
                    {tr(
                      `清理历史 (${historyCleanup.finishedCount})`,
                      `Clean history (${historyCleanup.finishedCount})`,
                    )}
                  </button>
                )}
                {prefsToggleButton}
                <button
                  type="button"
                  className="subagent-drawer-icon-btn"
                  onClick={onClose}
                  aria-label={tr("关闭子代理面板", "Close subagents panel")}
                >
                  <X size={14} />
                </button>
              </div>
            </header>
            {prefsPanel}
            {cleanupOpen && historyCleanup && historyCleanup.finishedCount > 0 && (
              <div className="subagent-cleanup-bar" data-testid="subagent-drawer-cleanup-bar">
                <div className="subagent-cleanup-copy">
                  <strong>
                    {tr(
                      `将清理当前会话中 ${historyCleanup.finishedCount} 条已结束的跨模型子代理记录`,
                      `Clean ${historyCleanup.finishedCount} finished cross-model subagent record(s) in this session`,
                    )}
                  </strong>
                  <span>
                    {tr(
                      "运行中/等待审批的子代理不受影响；底层会话标记保留，不会回流到侧边栏。",
                      "Active subagents stay untouched; native transcripts remain hidden from the main sidebar.",
                    )}
                  </span>
                </div>
                {historyCleanup.uncleanedWorktreeCount > 0 && (
                  <div className="subagent-cleanup-options">
                    <label className="subagent-cleanup-check">
                      <input
                        type="checkbox"
                        checked={cleanupWorktrees}
                        onChange={(e) => {
                          setCleanupWorktrees(e.target.checked);
                          if (!e.target.checked) setForceDirtyWorktrees(false);
                        }}
                      />
                      <span>
                        {tr(
                          `同时清理空闲 Worktree（共 ${historyCleanup.uncleanedWorktreeCount} 个，默认保护含未合并改动或被活跃子代理占用的目录）`,
                          `Also remove clean worktrees (${historyCleanup.uncleanedWorktreeCount} total; dirty/in-use worktrees protected by default)`,
                        )}
                      </span>
                    </label>
                    {cleanupWorktrees && (
                      <label className="subagent-cleanup-check is-warn">
                        <input
                          type="checkbox"
                          checked={forceDirtyWorktrees}
                          onChange={(e) => setForceDirtyWorktrees(e.target.checked)}
                        />
                        <span>
                          {tr(
                            "强制清理含未合并/未跟踪文件的 Worktree（仍会保护被活跃子代理占用的目录）",
                            "Force-remove dirty/unmerged worktrees (in-use worktrees remain protected)",
                          )}
                        </span>
                      </label>
                    )}
                  </div>
                )}
                <div className="subagent-cleanup-actions">
                  <button
                    type="button"
                    className="subagent-drawer-icon-btn is-danger"
                    disabled={historyCleanup.busy}
                    onClick={async () => {
                      await historyCleanup.onCleanup({
                        cleanupWorktrees,
                        forceDirtyWorktrees,
                      });
                      setCleanupOpen(false);
                      setForceDirtyWorktrees(false);
                    }}
                  >
                    {historyCleanup.busy ? (
                      <LoaderCircle size={12} className="is-spinning" />
                    ) : (
                      <Trash2 size={12} />
                    )}
                    {tr("确认清理", "Confirm cleanup")}
                  </button>
                  <button
                    type="button"
                    className="subagent-drawer-icon-btn"
                    disabled={historyCleanup.busy}
                    onClick={() => setCleanupOpen(false)}
                  >
                    {tr("取消", "Cancel")}
                  </button>
                </div>
              </div>
            )}

            <div className="subagent-drawer-body">
              {historyCleanup?.notice && (
                <div
                  className={`subagent-drawer-banner${historyCleanup.notice.kind === "error" ? " is-error" : ""}`}
                  style={{ marginBottom: 12 }}
                >
                  <span>{historyCleanup.notice.text}</span>
                </div>
              )}
              {items.length >= 6 && (
                <label className="subagent-dir-search">
                  <Search size={14} />
                  <input
                    value={dirQuery}
                    onChange={(event) => setDirQuery(event.target.value)}
                    placeholder={tr(
                      "按名称、任务、类型或模型筛选子代理…",
                      "Filter subagents by name, task, type, or model…",
                    )}
                  />
                </label>
              )}
              {totalCount > items.length && (
                <div className="subagent-drawer-banner" style={{ marginBottom: 12 }}>
                  <span>
                    {tr(
                      `该会话共创建过 ${totalCount} 个子代理，当前展示最近 ${items.length} 个。`,
                      `Showing latest ${items.length} of ${totalCount} subagents in this session.`,
                    )}
                  </span>
                </div>
              )}
              {groupedDirectory.length === 0 ? (
                <div className="subagent-drawer-empty">
                  <Bot size={20} />
                  <span>
                    {tr("未匹配到符合条件的子代理", "No matching subagents")}
                  </span>
                </div>
              ) : (
                groupedDirectory.map((group) => (
                  <div className="subagent-dir-group" key={group.key}>
                    {(group.title || groupedDirectory.length > 1) && (
                      <div className="subagent-dir-group-head">
                        <span
                          className="subagent-dir-group-title"
                          title={group.title || tr("更早创建的子代理", "Earlier subagents")}
                        >
                          {group.title
                            ? tr(`任务：${group.title}`, `Task: ${group.title}`)
                            : tr("更早创建的子代理", "Earlier subagents")}
                        </span>
                        <span>
                          {tr(`${group.items.length} 个`, `${group.items.length}`)}
                        </span>
                      </div>
                    )}
                    {group.items.map((item) => {
                      const itemWorking =
                        item.status === "working" || item.status === "running";
                      const canRemove = Boolean(
                        item.crossModel && !itemWorking && historyCleanup?.onRemoveOne,
                      );
                      const card = (
                        <button
                          key={canRemove ? undefined : item.id}
                          type="button"
                          className={`subagent-dir-card${itemWorking ? " is-working" : ""}`}
                          onClick={() => selectSubagent(item.id)}
                        >
                          <div className="subagent-dir-card-main">
                            <div className="subagent-dir-card-top">
                              <span
                                className={`subagent-drawer-pill is-${item.status}`}
                              >
                                {itemWorking ? (
                                  <LoaderCircle size={10} className="is-spinning" />
                                ) : (
                                  <Bot size={10} />
                                )}
                                {statusText[item.status] || item.status}
                              </span>
                              {item.crossModel && item.provider && (
                                <span className="subagent-drawer-pill is-cross-model">
                                  <AgentLogo provider={item.provider} size={11} />
                                  {item.provider === "codex"
                                    ? "Codex"
                                    : item.provider === "claude"
                                      ? "Claude"
                                      : "AGY"}
                                </span>
                              )}
                              {item.isolation === "worktree" && (
                                <span className="subagent-drawer-pill">
                                  <GitBranch size={10} />
                                  {item.worktreeCleaned
                                    ? tr("Worktree 已清理", "Worktree cleaned")
                                    : item.branch || "Worktree"}
                                </span>
                              )}
                              {item.isolation === "readonly" && item.crossModel && (
                                <span className="subagent-drawer-pill">
                                  <ShieldCheck size={10} />
                                  {tr("只读", "Read-only")}
                                </span>
                              )}
                              {(item.waitingPermissionsCount || 0) > 0 && (
                                <span className="subagent-drawer-pill is-failed">
                                  {tr(`待审批 (${item.waitingPermissionsCount})`, `Needs approval (${item.waitingPermissionsCount})`)}
                                </span>
                              )}
                              {item.typeName && !item.crossModel && (
                                <span className="subagent-drawer-pill">
                                  {item.typeName}
                                </span>
                              )}
                              {item.model && (
                                <span className="subagent-drawer-pill">
                                  {item.model}
                                </span>
                              )}
                              {item.updatedAt && (
                                <span className="subagent-drawer-meta">
                                  {formatDateTime(item.updatedAt)}
                                </span>
                              )}
                            </div>
                            <span className="subagent-dir-card-name">
                              {item.role || item.label}
                            </span>
                            {item.lastAction && (
                              <span
                                className="subagent-dir-card-sub"
                                title={item.lastAction}
                              >
                                {item.lastAction}
                              </span>
                            )}
                          </div>
                          <ChevronRight size={15} />
                        </button>
                      );
                      if (!canRemove) return card;
                      return (
                        <div key={item.id} className="subagent-dir-card-row">
                          {card}
                          <button
                            type="button"
                            className="subagent-dir-card-delete"
                            disabled={historyCleanup?.busy}
                            title={tr("移除此历史子代理记录", "Remove historical subagent record")}
                            aria-label={tr(
                              `移除历史子代理 ${item.role || item.label}`,
                              `Remove subagent ${item.role || item.label}`,
                            )}
                            onClick={() => void historyCleanup?.onRemoveOne(item.id)}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          </>
        ) : (
          <>
            <header className="subagent-drawer-header">
              <div className="subagent-drawer-title">
                <div className="subagent-drawer-title-row">
                  <span className={`subagent-drawer-pill is-${status}`}>
                    {isWorking ? (
                      <LoaderCircle size={11} className="is-spinning" />
                    ) : status === "failed" ? (
                      <AlertCircle size={11} />
                    ) : (
                      <Bot size={11} />
                    )}
                    {statusText[status] || status}
                  </span>
                  <span className={`subagent-drawer-pill${crossModel ? " is-cross-model" : ""}`}>
                    {crossModel && <AgentLogo provider={crossModel.provider} size={11} />}
                    {effectiveProviderLabel}
                  </span>
                  {crossModel?.isolation === "worktree" && (
                    <span className="subagent-drawer-pill">
                      <GitBranch size={11} />
                      {crossModel.worktreeCleaned
                        ? tr("Worktree 已清理", "Worktree cleaned")
                        : crossModel.branch || "Worktree"}
                    </span>
                  )}
                  {crossModel?.isolation === "readonly" && (
                    <span className="subagent-drawer-pill">
                      <ShieldCheck size={11} />
                      {tr("只读隔离", "Read-only")}
                    </span>
                  )}
                  {typeName && !crossModel && (
                    <span className="subagent-drawer-pill">{typeName}</span>
                  )}
                  {model && <span className="subagent-drawer-pill">{model}</span>}
                  {typeof spawnDepth === "number" && spawnDepth > 0 && (
                    <span className="subagent-drawer-pill">
                      {tr(`层级 ${spawnDepth}`, `Depth ${spawnDepth}`)}
                    </span>
                  )}
                </div>
                <h3 title={title}>{title}</h3>
                <div className="subagent-drawer-meta">
                  <span>ID: {selectedId}</span>
                  <span>
                    ·{" "}
                    {tr(
                      `共 ${totalSteps ?? steps.length} 步`,
                      `${totalSteps ?? steps.length} steps`,
                    )}
                  </span>
                  {isWorking && (
                    <span>· {tr("实时自动同步", "Auto-syncing live")}</span>
                  )}
                </div>
              </div>
              <div className="subagent-drawer-actions">
                {crossModel && !isWorking && selectedId && historyCleanup?.onRemoveOne && (
                  <button
                    type="button"
                    className="subagent-drawer-icon-btn"
                    disabled={historyCleanup.busy}
                    onClick={async () => {
                      const res = await historyCleanup.onRemoveOne(selectedId);
                      if (!res || (typeof res.removedCount === "number" && res.removedCount > 0)) {
                        selectSubagent(null);
                      }
                    }}
                    title={tr("移除此历史子代理记录", "Remove this historical subagent record")}
                  >
                    <Trash2 size={13} />
                    {tr("移除", "Remove")}
                  </button>
                )}
                {prefsToggleButton}
                <button
                  type="button"
                  className="subagent-drawer-icon-btn"
                  onClick={onRefresh}
                  disabled={loading}
                  title={tr("刷新工作流", "Refresh workflow")}
                >
                  <RefreshCw size={13} className={loading ? "is-spinning" : ""} />
                  {tr("刷新", "Refresh")}
                </button>
                <button
                  type="button"
                  className="subagent-drawer-icon-btn"
                  onClick={onClose}
                  aria-label={tr("关闭子代理工作流", "Close subagent workflow")}
                >
                  <X size={14} />
                </button>
              </div>
            </header>
            {prefsPanel}

            {items.length > 1 && (
              <div className="subagent-drawer-nav">
                <button
                  type="button"
                  className="subagent-drawer-icon-btn"
                  onClick={() => selectSubagent(null)}
                  title={tr("返回全部子代理列表", "Back to all subagents")}
                >
                  <ArrowLeft size={13} />
                  {tr(`子代理列表 (${totalCount})`, `All subagents (${totalCount})`)}
                </button>
                <select
                  className="subagent-switcher-select"
                  aria-label={tr("切换子代理", "Switch subagent")}
                  value={selectedId}
                  onChange={(event) => selectSubagent(event.target.value)}
                >
                  {items.map((item, idx) => (
                    <option key={item.id} value={item.id}>
                      {`${item.status === "working" ? "● " : "✓ "}${idx + 1}/${items.length} · ${item.role || item.label}${item.typeName ? ` (${item.typeName})` : ""}`}
                    </option>
                  ))}
                </select>
                <div className="subagent-drawer-nav-arrows">
                  <button
                    type="button"
                    className="subagent-drawer-icon-btn"
                    disabled={selectedIndex <= 0}
                    onClick={() =>
                      selectedIndex > 0 &&
                      selectSubagent(items[selectedIndex - 1].id)
                    }
                    aria-label={tr("上一个子代理", "Previous subagent")}
                  >
                    <ChevronLeft size={14} />
                  </button>
                  <button
                    type="button"
                    className="subagent-drawer-icon-btn"
                    disabled={
                      selectedIndex < 0 || selectedIndex >= items.length - 1
                    }
                    onClick={() =>
                      selectedIndex >= 0 &&
                      selectedIndex < items.length - 1 &&
                      selectSubagent(items[selectedIndex + 1].id)
                    }
                    aria-label={tr("下一个子代理", "Next subagent")}
                  >
                    <ChevronRight size={14} />
                  </button>
                </div>
              </div>
            )}

            {showDiffTab && (
              <div className="subagent-xtab-bar" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveTab === "workflow"}
                  className={`subagent-xtab-btn${effectiveTab === "workflow" ? " is-active" : ""}`}
                  onClick={() => setDetailTab("workflow")}
                >
                  <Terminal size={12} />
                  {tr("执行流", "Workflow")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveTab === "diff"}
                  className={`subagent-xtab-btn${effectiveTab === "diff" ? " is-active" : ""}`}
                  onClick={() => {
                    setDetailTab("diff");
                    crossModel?.diff.load();
                  }}
                >
                  <GitBranch size={12} />
                  {tr("代码变更 (Worktree Diff)", "Changes (Worktree Diff)")}
                </button>
              </div>
            )}

            {crossModel?.actionNotice && (
              <div
                className={`subagent-drawer-banner${crossModel.actionNotice.kind === "error" ? " is-error" : ""}`}
                style={{ margin: "8px 18px 0" }}
              >
                <span>{crossModel.actionNotice.text}</span>
              </div>
            )}

            {crossModel && (crossModel.waitingPermissions?.length || 0) > 0 && (
              <div className="subagent-xperm-list">
                {crossModel.waitingPermissions!.map((perm) => (
                  <div key={perm.id} className="subagent-xperm-card">
                    <div className="subagent-xperm-text">
                      <strong>{perm.tool || perm.toolName || tr("权限审批", "Permission")}</strong>
                      {perm.description && <span>{perm.description}</span>}
                    </div>
                    <div className="subagent-xperm-actions">
                      <button
                        type="button"
                        className="subagent-drawer-icon-btn is-active"
                        disabled={crossModel.actionBusy}
                        onClick={() => void crossModel.onApprovePermission(perm.id, "allow")}
                      >
                        {tr("允许", "Allow")}
                      </button>
                      <button
                        type="button"
                        className="subagent-drawer-icon-btn"
                        disabled={crossModel.actionBusy}
                        onClick={() => void crossModel.onApprovePermission(perm.id, "deny")}
                      >
                        {tr("拒绝", "Deny")}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {effectiveTab === "workflow" && steps.length > 0 && (
              <div className="subagent-drawer-filters">
                <div className="subagent-filter-pills" role="tablist">
                  <button
                    type="button"
                    className={`subagent-filter-pill${stepFilter === "all" ? " is-active" : ""}`}
                    onClick={() => setStepFilter("all")}
                  >
                    {tr(`全部 (${steps.length})`, `All (${steps.length})`)}
                  </button>
                  {counts.dialogue > 0 && (
                    <button
                      type="button"
                      className={`subagent-filter-pill${stepFilter === "dialogue" ? " is-active" : ""}`}
                      onClick={() => setStepFilter("dialogue")}
                    >
                      {tr(
                        `对话 & 结论 (${counts.dialogue})`,
                        `Messages (${counts.dialogue})`,
                      )}
                    </button>
                  )}
                  {counts.tools > 0 && (
                    <button
                      type="button"
                      className={`subagent-filter-pill${stepFilter === "tools" ? " is-active" : ""}`}
                      onClick={() => setStepFilter("tools")}
                    >
                      {tr(
                        `工具 & 命令 (${counts.tools})`,
                        `Tools (${counts.tools})`,
                      )}
                    </button>
                  )}
                  {counts.thinking > 0 && (
                    <button
                      type="button"
                      className={`subagent-filter-pill${stepFilter === "thinking" ? " is-active" : ""}`}
                      onClick={() => setStepFilter("thinking")}
                    >
                      {tr(`思考 (${counts.thinking})`, `Thinking (${counts.thinking})`)}
                    </button>
                  )}
                  {counts.errors > 0 && (
                    <button
                      type="button"
                      className={`subagent-filter-pill${stepFilter === "errors" ? " is-active" : ""}`}
                      onClick={() => setStepFilter("errors")}
                    >
                      {tr(`错误 (${counts.errors})`, `Errors (${counts.errors})`)}
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className="subagent-drawer-icon-btn"
                  onClick={() => setExpandAll((value) => !value)}
                  title={
                    expandAll
                      ? tr("折叠所有步骤", "Collapse all steps")
                      : tr("展开所有步骤", "Expand all steps")
                  }
                >
                  {expandAll ? (
                    <ChevronsDownUp size={13} />
                  ) : (
                    <ChevronsUpDown size={13} />
                  )}
                  {expandAll
                    ? tr("全部折叠", "Collapse all")
                    : tr("全部展开", "Expand all")}
                </button>
              </div>
            )}

            {effectiveTab === "diff" && crossModel ? (
              <div className="subagent-drawer-body">
                <div className="subagent-xdiff-toolbar">
                  <div className="subagent-drawer-meta">
                    {crossModel.worktreePath && (
                      <span title={crossModel.worktreePath}>
                        {tr("隔离路径：", "Worktree: ")}
                        <code>{crossModel.worktreePath}</code>
                      </span>
                    )}
                  </div>
                  <div className="subagent-xdiff-btns">
                    <button
                      type="button"
                      className="subagent-drawer-icon-btn"
                      disabled={crossModel.diff.loading}
                      onClick={() => crossModel.diff.load()}
                    >
                      <RefreshCw size={12} className={crossModel.diff.loading ? "is-spinning" : ""} />
                      {tr("刷新 Diff", "Refresh Diff")}
                    </button>
                    {!crossModel.worktreeCleaned && (
                      <>
                        <button
                          type="button"
                          className="subagent-drawer-icon-btn is-active"
                          disabled={crossModel.actionBusy}
                          onClick={() => void crossModel.onApplyDiff(true)}
                        >
                          <GitBranch size={12} />
                          {tr("合并到主工作区并清理", "Merge & Clean")}
                        </button>
                        <button
                          type="button"
                          className="subagent-drawer-icon-btn"
                          disabled={crossModel.actionBusy}
                          onClick={() => void crossModel.onDiscardWorktree()}
                        >
                          <Trash2 size={12} />
                          {tr("丢弃并清理", "Discard")}
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {crossModel.diff.loading ? (
                  <div className="subagent-drawer-empty">
                    <LoaderCircle size={18} className="is-spinning" />
                    <span>{tr("正在读取 Worktree 变更…", "Loading worktree diff…")}</span>
                  </div>
                ) : crossModel.diff.error ? (
                  <div className="subagent-drawer-banner is-error">
                    <span>{crossModel.diff.error}</span>
                  </div>
                ) : crossModel.diff.data?.cleaned || crossModel.worktreeCleaned ? (
                  <div className="subagent-drawer-empty">
                    <CheckCircle2 size={18} />
                    <span>{tr("该隔离 Worktree 已清理，主工作区保持干净。", "Worktree cleaned.")}</span>
                  </div>
                ) : !crossModel.diff.data?.patch && !(crossModel.diff.data?.changedFiles?.length) ? (
                  <div className="subagent-drawer-empty">
                    <GitBranch size={18} />
                    <span>{tr("该隔离 Worktree 暂无代码改动。", "No code changes in worktree yet.")}</span>
                  </div>
                ) : (
                  <div className="subagent-xdiff-content">
                    {crossModel.diff.data?.stat && (
                      <CopyablePre className="subagent-step-pre" text={crossModel.diff.data.stat} label="Diff Stat" />
                    )}
                    {crossModel.diff.data?.patch && (
                      <CopyablePre className="subagent-step-pre" text={crossModel.diff.data.patch} label="Patch" />
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="subagent-drawer-body">
              <div className="subagent-steps-list">
                {error && (
                  <div className="subagent-drawer-banner is-error" role="alert">
                    <span>{error}</span>
                  </div>
                )}
                {truncated && (
                  <div className="subagent-drawer-banner">
                    <span>
                      {tr(
                        `工作流步骤较多（共 ${totalSteps ?? steps.length} 步），当前保留初始任务与最新 ${steps.length} 步。`,
                        `Showing initial task + latest ${steps.length} of ${totalSteps ?? steps.length} workflow steps.`,
                      )}
                    </span>
                  </div>
                )}
                {hasMore && onLoadMore && (
                  <button
                    type="button"
                    className="subagent-drawer-load-more"
                    disabled={loading}
                    onClick={onLoadMore}
                  >
                    {loading
                      ? tr("加载中…", "Loading…")
                      : tr("加载更早的工作流步骤", "Load earlier workflow steps")}
                  </button>
                )}

                {loading && steps.length === 0 && !partial ? (
                  <div className="subagent-drawer-empty">
                    <LoaderCircle size={20} className="is-spinning" />
                    <span>
                      {tr("正在同步子代理工作流…", "Loading subagent workflow…")}
                    </span>
                  </div>
                ) : filteredSteps.length === 0 && !partial ? (
                  <div className="subagent-drawer-empty">
                    <Bot size={20} />
                    <span>
                      {steps.length > 0
                        ? tr("当前筛选条件下没有步骤", "No steps match this filter")
                        : isWorking
                          ? tr(
                              "子代理已启动，等待写入第一步工具调用或回复…",
                              "Subagent started; waiting for first tool call or reply…",
                            )
                          : tr(
                              "暂无可展示的子代理工作流记录。",
                              "No workflow steps recorded for this subagent.",
                            )}
                    </span>
                    {steps.length === 0 && items.length > 0 && !selectedItem && (
                      <button
                        type="button"
                        className="subagent-drawer-icon-btn"
                        onClick={() => selectSubagent(null)}
                      >
                        <ArrowLeft size={13} />
                        {tr("返回子代理列表", "Back to subagents list")}
                      </button>
                    )}
                  </div>
                ) : (
                  filteredSteps.map((step) => {
                    const timeStr = formatTime(step.timestamp);
                    const expandKey = `${step.id}:${expandAll ? "1" : "0"}`;

                    if (step.kind === "prompt") {
                      return (
                        <details
                          key={expandKey}
                          className="subagent-step is-prompt"
                          open={expandAll || (step.text || "").length < 600}
                        >
                          <summary>
                            <span className="subagent-step-summary-left">
                              <Bot size={13} />
                              <strong>{tr("初始任务 Prompt", "Task prompt")}</strong>
                              <span className="subagent-step-summary-preview">
                                {(step.text || "").split(/\r?\n/)[0]}
                              </span>
                            </span>
                            <span className="subagent-step-summary-right">
                              {timeStr && <span>{timeStr}</span>}
                              <ChevronRight
                                size={13}
                                className="subagent-step-chevron"
                              />
                            </span>
                          </summary>
                          <div className="subagent-step-body">
                            <MarkdownBody
                              value={step.text || ""}
                              remoteHost={host}
                              remoteCwd={cwd}
                            />
                          </div>
                        </details>
                      );
                    }

                    if (step.kind === "thinking") {
                      const dur = formatDuration(step.durationMs);
                      return (
                        <details
                          key={expandKey}
                          className="subagent-step"
                          open={expandAll}
                        >
                          <summary>
                            <span className="subagent-step-summary-left">
                              <Brain size={13} />
                              <strong>{tr("思考过程", "Thinking")}</strong>
                              {dur && (
                                <span className="subagent-drawer-pill">{dur}</span>
                              )}
                              <span className="subagent-step-summary-preview">
                                {(step.text || "").split(/\r?\n/)[0]}
                              </span>
                            </span>
                            <span className="subagent-step-summary-right">
                              {timeStr && <span>{timeStr}</span>}
                              <ChevronRight
                                size={13}
                                className="subagent-step-chevron"
                              />
                            </span>
                          </summary>
                          <div className="subagent-step-body">
                            <CopyablePre className="subagent-step-pre" text={step.text || ""} />
                          </div>
                        </details>
                      );
                    }

                    if (step.kind === "tool" || step.kind === "command") {
                      const isCommand = step.kind === "command";
                      const stepStatus = step.isError
                        ? "failed"
                        : step.status || "completed";
                      const handbackMd = extractHandbackMarkdown(step);
                      const previewLine =
                        step.summary ||
                        step.command?.split(/\r?\n/)[0] ||
                        step.title ||
                        "";
                      return (
                        <details
                          key={expandKey}
                          className="subagent-step"
                          open={expandAll || Boolean(handbackMd)}
                        >
                          <summary>
                            <span className="subagent-step-summary-left">
                              {stepStatus === "running" ? (
                                <LoaderCircle size={13} className="is-spinning" />
                              ) : stepStatus === "failed" ? (
                                <AlertCircle size={13} />
                              ) : isCommand ? (
                                <Terminal size={13} />
                              ) : (
                                <Wrench size={13} />
                              )}
                              <strong>
                                {step.toolName ||
                                  step.title ||
                                  (isCommand
                                    ? tr("命令", "Command")
                                    : tr("工具调用", "Tool"))}
                              </strong>
                              {previewLine && (
                                <span
                                  className="subagent-step-summary-preview"
                                  title={previewLine}
                                >
                                  {previewLine}
                                </span>
                              )}
                            </span>
                            <span className="subagent-step-summary-right">
                              {stepStatus === "completed" && (
                                <CheckCircle2 size={12} />
                              )}
                              {timeStr && <span>{timeStr}</span>}
                              <ChevronRight
                                size={13}
                                className="subagent-step-chevron"
                              />
                            </span>
                          </summary>
                          <div className="subagent-step-body">
                            {handbackMd && (
                              <div>
                                <div className="subagent-step-section-label">
                                  {tr("子代理回传结果", "Handback Summary")}
                                </div>
                                <MarkdownBody
                                  value={handbackMd}
                                  remoteHost={host}
                                  remoteCwd={cwd}
                                />
                              </div>
                            )}
                            {step.command && (
                              <div>
                                <div className="subagent-step-section-label">
                                  {tr("命令", "Command")}
                                </div>
                                <CopyablePre className="subagent-step-pre" text={step.command} />
                              </div>
                            )}
                            {step.inputPreview && !handbackMd && (
                              <div>
                                <div className="subagent-step-section-label">
                                  {tr("参数 / 输入", "Input")}
                                </div>
                                <CopyablePre className="subagent-step-pre" text={step.inputPreview} />
                              </div>
                            )}
                            {step.output && (
                              <div>
                                <div className="subagent-step-section-label">
                                  {step.isError
                                    ? tr("错误输出", "Error Output")
                                    : tr("执行输出", "Output")}
                                </div>
                                <CopyablePre
                                  className={`subagent-step-pre${step.isError ? " is-error" : ""}`}
                                  text={step.output}
                                />
                              </div>
                            )}
                          </div>
                        </details>
                      );
                    }

                    if (step.kind === "error") {
                      return (
                        <div key={step.id} className="subagent-step is-error">
                          <div className="subagent-step-head">
                            <strong>
                              <AlertCircle size={13} />
                              {step.title || tr("执行错误", "Error")}
                            </strong>
                            {timeStr && <span>{timeStr}</span>}
                          </div>
                          <CopyablePre className="subagent-step-pre is-error" text={step.text || ""} />
                        </div>
                      );
                    }

                    if (step.kind === "note") {
                      return (
                        <div key={step.id} className="subagent-step is-note">
                          <span className="subagent-note-text">
                            {step.text || step.title}
                          </span>
                          {timeStr && (
                            <span className="subagent-note-time">{timeStr}</span>
                          )}
                        </div>
                      );
                    }

                    return (
                      <div key={step.id} className="subagent-step is-assistant">
                        <div className="subagent-step-head">
                          <strong>
                            <Bot size={13} />
                            {step.title || tr("子代理输出", "Assistant")}
                          </strong>
                          {timeStr && <span>{timeStr}</span>}
                        </div>
                        <MarkdownBody
                          value={step.text || ""}
                          remoteHost={host}
                          remoteCwd={cwd}
                        />
                      </div>
                    );
                  })
                )}

                {partial && (
                  <div className="subagent-step is-assistant is-assistant-partial">
                    <div className="subagent-step-head">
                      <strong>
                        <LoaderCircle size={12} className="is-spinning" />
                        {tr("实时生成中…", "Streaming…")}
                      </strong>
                    </div>
                    <MarkdownBody
                      value={partial}
                      remoteHost={host}
                      remoteCwd={cwd}
                    />
                  </div>
                )}
              </div>
            </div>
            )}

            {crossModel && effectiveTab === "workflow" && (
              <form
                className="subagent-xcontrol-bar"
                onSubmit={(event) => {
                  event.preventDefault();
                  const msg = steerInput.trim();
                  if (!msg || crossModel.actionBusy) return;
                  setSteerInput("");
                  void crossModel.onSendMessage(msg, isWorking ? "steer" : "queue");
                }}
              >
                <input
                  value={steerInput}
                  onChange={(event) => setSteerInput(event.target.value)}
                  disabled={crossModel.actionBusy}
                  placeholder={
                    isWorking
                      ? tr("向此子代理发送实时引导（Steer）…", "Steer this running subagent…")
                      : tr("向此子代理继续追问…", "Send follow-up to this subagent…")
                  }
                />
                <button
                  type="submit"
                  className="subagent-drawer-icon-btn is-active"
                  disabled={crossModel.actionBusy || !steerInput.trim()}
                >
                  <Send size={12} />
                  {isWorking ? tr("引导", "Steer") : tr("发送", "Send")}
                </button>
                {isWorking && (
                  <button
                    type="button"
                    className="subagent-drawer-icon-btn"
                    disabled={crossModel.actionBusy}
                    onClick={() => void crossModel.onCancel(false)}
                    title={tr("停止此子代理", "Stop this subagent")}
                  >
                    <Square size={12} />
                    {tr("停止", "Stop")}
                  </button>
                )}
              </form>
            )}
          </>
        )}
      </aside>
    </div>
  );
}
