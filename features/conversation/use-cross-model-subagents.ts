"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  SubagentDrawerItem,
  SubagentWorkflowStep,
} from "@/components/subagent-workflow-drawer";
import type { NativeSubagent } from "./use-native-history";
import { conversationRequest } from "./use-session-catalog";

export type CrossModelSubagentRecord = {
  id: string;
  host: string;
  provider: "codex" | "claude" | "antigravity";
  role: string;
  model?: string;
  effort?: string;
  agyProfile?: string;
  isolation: "readonly" | "worktree" | "shared";
  parentKey?: string;
  parentProvider?: string;
  parentSessionId?: string;
  parentCwd?: string;
  worktreePath?: string;
  branch?: string;
  worktreeCleaned?: boolean;
  cwd?: string;
  prompt?: string;
  childKey?: string;
  childSessionId?: string;
  status: string;
  health?: string;
  startupVerified?: boolean;
  lastAction?: string;
  resultSummary?: string;
  error?: string;
  errorCode?: string;
  errorDetail?: string;
  safetyBlocked?: boolean;
  recommendedAction?: string;
  waitingPermissions?: Array<{
    id: string;
    tool?: string;
    toolName?: string;
    description?: string;
    input?: unknown;
  }>;
  depth?: number;
  createdAt?: number;
  updatedAt?: number;
  completedAt?: number | null;
};

export type CrossModelDiffResult = {
  subagentId: string;
  isolation: string;
  hasWorktree: boolean;
  cleaned?: boolean;
  worktreePath?: string;
  branch?: string;
  changedFiles?: Array<{ code: string; file: string }>;
  stat?: string;
  patch?: string;
  truncated?: boolean;
};

export type CrossModelCleanupResult = {
  ok: boolean;
  dryRun: boolean;
  removedCount: number;
  removedIds: string[];
  removedCliConversations: number;
  cleanedWorktrees: Array<{
    id: string;
    role: string;
    host: string;
    worktreePath: string;
    branch: string;
    forced?: boolean;
  }>;
  prunedEmptyWorktreeGroups?: number;
  skippedActive: number;
  skippedRecent: number;
  skippedInUseWorktrees: Array<{
    id: string;
    role: string;
    host: string;
    worktreePath: string;
    branch: string;
    usedByIds: string[];
  }>;
  skippedDirtyWorktrees: Array<{
    id: string;
    role: string;
    host: string;
    worktreePath: string;
    branch: string;
    trackedModified: number;
    untracked: number;
    unmergedCommits: number;
    hasCodeChanges: boolean;
    ageHours?: number | null;
  }>;
  keptWithWorktreeCount: number;
  remainingCount: number;
};

type WorkflowData = {
  subagentId: string;
  provider: "codex" | "claude" | "antigravity";
  role: string;
  model?: string;
  status: string;
  isolation?: "readonly" | "worktree" | "shared";
  worktreePath?: string;
  branch?: string;
  worktreeCleaned?: boolean;
  spawnDepth?: number | null;
  waitingPermissions?: CrossModelSubagentRecord["waitingPermissions"];
  partial?: string;
  totalSteps?: number;
  truncated?: boolean;
  steps?: SubagentWorkflowStep[];
};

export function crossModelToolAction(
  toolName?: string,
): "spawn" | "message" | "wait" | null {
  const raw = String(toolName || "").trim();
  if (!raw) return null;
  const base = raw
    .replace(/^Run\s+/i, "")
    .replace(/^(?:mcp__)?scope[-_]subagent(?:__|[:./])/i, "")
    .trim()
    .toLowerCase();
  if (base === "subagent_spawn") return "spawn";
  if (base === "subagent_message") return "message";
  if (base === "subagent_wait") return "wait";
  return null;
}

export function extractCrossModelSubagentIdFromText(text?: string): string {
  if (!text) return "";
  const match = String(text).match(
    /"(?:id|subagentId)"\s*:\s*"(xsub-[a-zA-Z0-9_-]+)"|\b(xsub-[a-zA-Z0-9_-]{6,})\b/,
  );
  return match?.[1] || match?.[2] || "";
}

export function toCrossModelNativeSubagents(
  records: CrossModelSubagentRecord[],
): NativeSubagent[] {
  return records.map((rec) => {
    const providerLabel =
      rec.provider === "codex"
        ? "Codex · GPT"
        : rec.provider === "claude"
          ? "Claude Code"
          : "Antigravity";
    const isoTag =
      rec.isolation === "worktree"
        ? "Worktree"
        : rec.isolation === "shared"
          ? "Shared"
          : "只读";
    const waitingCount = (rec.waitingPermissions || []).length;
    const isWorking = ["working", "running", "launching", "waiting_permission"].includes(
      rec.status,
    );
    return {
      id: rec.id,
      agentId: rec.id,
      childId: rec.id,
      role: rec.role || `${providerLabel} subagent`,
      provider: rec.provider,
      crossModel: true,
      isolation: rec.isolation,
      waitingPermissionsCount: waitingCount,
      typeName: `${providerLabel} · ${isoTag}`,
      model: rec.model || "",
      spawnDepth: rec.depth ?? 1,
      background: true,
      status: waitingCount > 0 ? "waiting_permission" : isWorking ? "working" : rec.status,
      lastAction:
        waitingCount > 0
          ? `等待审批 (${waitingCount})`
          : rec.lastAction || "",
      promptPreview: rec.prompt || "",
      updatedAt: rec.updatedAt || rec.createdAt || null,
      spawnedAt: rec.createdAt ? new Date(rec.createdAt).toISOString() : null,
      hasWorkflow: true,
    };
  });
}

export function toCrossModelDrawerItems(
  records: CrossModelSubagentRecord[],
): SubagentDrawerItem[] {
  return records.map((rec) => ({
    id: rec.id,
    label: rec.role || `${rec.provider} subagent`,
    role: rec.role || `${rec.provider} subagent`,
    provider: rec.provider,
    crossModel: true,
    isolation: rec.isolation,
    branch: rec.branch || "",
    worktreePath: rec.worktreePath || "",
    worktreeCleaned: Boolean(rec.worktreeCleaned),
    waitingPermissionsCount: (rec.waitingPermissions || []).length,
    typeName:
      rec.provider === "codex"
        ? "Codex · GPT"
        : rec.provider === "claude"
          ? "Claude Code"
          : "Antigravity",
    model: rec.model || "",
    spawnDepth: rec.depth ?? 1,
    status: rec.status === "waiting_permission" ? "working" : rec.status,
    lastAction: rec.lastAction || "",
    taskTitle: rec.isolation === "worktree" ? `跨模型子代理 · Worktree` : "跨模型子代理",
    updatedAt: rec.updatedAt || rec.createdAt || null,
  }));
}

export function useCrossModelSubagents({
  host,
  parentKey,
  parentProvider,
  parentSessionId,
  activeSubagentId,
  enabled = true,
}: {
  host: string;
  parentKey: string;
  parentProvider: "codex" | "claude" | "antigravity";
  parentSessionId?: string | null;
  activeSubagentId: string | null;
  enabled?: boolean;
}) {
  const [records, setRecords] = useState<CrossModelSubagentRecord[]>([]);
  const [workflow, setWorkflow] = useState<{
    id: string;
    data: WorkflowData | null;
    loading: boolean;
    error: string;
  }>({ id: "", data: null, loading: false, error: "" });
  const [diff, setDiff] = useState<{
    id: string;
    data: CrossModelDiffResult | null;
    loading: boolean;
    error: string;
  }>({ id: "", data: null, loading: false, error: "" });
  const [actionBusy, setActionBusy] = useState(false);
  const [actionNotice, setActionNotice] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);
  const reqIdRef = useRef(0);

  const canQuery = Boolean(enabled && host && (parentKey || parentSessionId));

  const fetchList = useCallback(async () => {
    if (!canQuery) return;
    try {
      const params = new URLSearchParams({ host, parentProvider });
      if (parentKey) params.set("parentKey", parentKey);
      if (parentSessionId) params.set("parentSessionId", parentSessionId);
      const res = await conversationRequest<{ subagents?: CrossModelSubagentRecord[] }>(
        `/api/subagents?${params.toString()}`,
      );
      setRecords(Array.isArray(res.subagents) ? res.subagents : []);
    } catch {
      /* keep prior records on transient poll errors */
    }
  }, [canQuery, host, parentKey, parentProvider, parentSessionId]);

  const hasActive = useMemo(
    () =>
      records.some((r) =>
        ["working", "running", "launching", "waiting_permission"].includes(r.status),
      ),
    [records],
  );

  useEffect(() => {
    if (!canQuery) return;
    const initial = setTimeout(() => void fetchList(), 0);
    const timer = setInterval(
      () => {
        if (!document.hidden) void fetchList();
      },
      hasActive ? 3_000 : 12_000,
    );
    return () => {
      clearTimeout(initial);
      clearInterval(timer);
    };
  }, [canQuery, fetchList, hasActive]);

  const activeRecord = useMemo(
    () => (activeSubagentId ? records.find((r) => r.id === activeSubagentId) || null : null),
    [records, activeSubagentId],
  );
  const isCrossModelActive = Boolean(activeRecord);

  const fetchWorkflow = useCallback(
    async (subId: string, showSpinner = false) => {
      const reqId = ++reqIdRef.current;
      if (showSpinner) {
        setWorkflow((prev) =>
          prev.id === subId
            ? { ...prev, loading: true, error: "" }
            : { id: subId, data: null, loading: true, error: "" },
        );
      }
      try {
        const data = await conversationRequest<WorkflowData>(
          `/api/subagents/${encodeURIComponent(subId)}/workflow`,
        );
        if (reqId !== reqIdRef.current) return;
        setWorkflow({ id: subId, data, loading: false, error: "" });
      } catch (cause) {
        if (reqId !== reqIdRef.current) return;
        setWorkflow((prev) => ({
          id: subId,
          data: prev.id === subId ? prev.data : null,
          loading: false,
          error: (cause as Error).message || "加载异构子代理工作流失败",
        }));
      }
    },
    [],
  );

  const fetchDiff = useCallback(async (subId: string) => {
    setDiff((prev) => ({
      id: subId,
      data: prev.id === subId ? prev.data : null,
      loading: true,
      error: "",
    }));
    try {
      const data = await conversationRequest<CrossModelDiffResult>(
        `/api/subagents/${encodeURIComponent(subId)}/diff?action=patch`,
      );
      setDiff({ id: subId, data, loading: false, error: "" });
    } catch (cause) {
      setDiff((prev) => ({
        id: subId,
        data: prev.id === subId ? prev.data : null,
        loading: false,
        error: (cause as Error).message || "加载 Worktree Diff 失败",
      }));
    }
  }, []);

  useEffect(() => {
    if (!activeRecord) return;
    const subId = activeRecord.id;
    const initial = setTimeout(() => void fetchWorkflow(subId, true), 0);
    const active = ["working", "running", "launching", "waiting_permission"].includes(
      activeRecord.status,
    );
    if (!active) return () => clearTimeout(initial);
    const timer = setInterval(() => {
      if (!document.hidden) void fetchWorkflow(subId, false);
    }, 2_500);
    return () => {
      clearTimeout(initial);
      clearInterval(timer);
    };
  }, [activeRecord, fetchWorkflow]);

  const sendMessage = useCallback(
    async (subId: string, message: string, mode: "queue" | "steer" = "steer") => {
      setActionBusy(true);
      setActionNotice(null);
      try {
        await conversationRequest(`/api/subagents/${encodeURIComponent(subId)}/message`, {
          message,
          mode,
        });
        setActionNotice({
          kind: "ok",
          text: mode === "steer" ? "已发送引导消息给子代理" : "已将消息加入子代理队列",
        });
        await Promise.all([fetchList(), fetchWorkflow(subId, false)]);
      } catch (cause) {
        setActionNotice({ kind: "error", text: (cause as Error).message });
      } finally {
        setActionBusy(false);
      }
    },
    [fetchList, fetchWorkflow],
  );

  const approvePermission = useCallback(
    async (subId: string, requestId: string, decision: "allow" | "deny") => {
      setActionBusy(true);
      setActionNotice(null);
      try {
        await conversationRequest(`/api/subagents/${encodeURIComponent(subId)}/permission`, {
          requestId,
          decision,
        });
        setActionNotice({
          kind: "ok",
          text: decision === "allow" ? "已批准子代理权限请求" : "已拒绝子代理权限请求",
        });
        await Promise.all([fetchList(), fetchWorkflow(subId, false)]);
      } catch (cause) {
        setActionNotice({ kind: "error", text: (cause as Error).message });
      } finally {
        setActionBusy(false);
      }
    },
    [fetchList, fetchWorkflow],
  );

  const applyDiff = useCallback(
    async (subId: string, cleanupWorktree = true) => {
      setActionBusy(true);
      setActionNotice(null);
      try {
        await conversationRequest(`/api/subagents/${encodeURIComponent(subId)}/diff`, {
          action: "apply",
          cleanupWorktree,
        });
        setActionNotice({
          kind: "ok",
          text: cleanupWorktree ? "已合并到主工作区并清理隔离 Worktree" : "已合并到主工作区",
        });
        await Promise.all([fetchList(), fetchDiff(subId)]);
      } catch (cause) {
        setActionNotice({ kind: "error", text: (cause as Error).message });
      } finally {
        setActionBusy(false);
      }
    },
    [fetchDiff, fetchList],
  );

  const discardWorktree = useCallback(
    async (subId: string) => {
      setActionBusy(true);
      setActionNotice(null);
      try {
        await conversationRequest(`/api/subagents/${encodeURIComponent(subId)}/diff`, {
          action: "discard",
        });
        setActionNotice({ kind: "ok", text: "已丢弃并清理隔离 Worktree" });
        await Promise.all([fetchList(), fetchDiff(subId)]);
      } catch (cause) {
        setActionNotice({ kind: "error", text: (cause as Error).message });
      } finally {
        setActionBusy(false);
      }
    },
    [fetchDiff, fetchList],
  );

  const cancel = useCallback(
    async (subId: string, cleanupWorktree = false) => {
      setActionBusy(true);
      setActionNotice(null);
      try {
        await conversationRequest(`/api/subagents/${encodeURIComponent(subId)}/cancel`, {
          cleanupWorktree,
        });
        setActionNotice({ kind: "ok", text: "已停止子代理" });
        await Promise.all([fetchList(), fetchWorkflow(subId, false)]);
      } catch (cause) {
        setActionNotice({ kind: "error", text: (cause as Error).message });
      } finally {
        setActionBusy(false);
      }
    },
    [fetchList, fetchWorkflow],
  );

  const cleanupHistory = useCallback(
    async ({
      cleanupWorktrees = true,
      forceDirtyWorktrees = false,
      olderThanHours = 0,
    }: {
      cleanupWorktrees?: boolean;
      forceDirtyWorktrees?: boolean;
      olderThanHours?: number;
    } = {}) => {
      setActionBusy(true);
      setActionNotice(null);
      try {
        const res = await conversationRequest<CrossModelCleanupResult>("/api/subagents/cleanup", {
          host,
          parentProvider,
          ...(parentKey ? { parentKey } : {}),
          ...(parentSessionId ? { parentSessionId } : {}),
          cleanupWorktrees,
          forceDirtyWorktrees,
          olderThanHours,
        });
        const parts = [`已清理 ${res.removedCount} 条历史子代理记录`];
        if (res.cleanedWorktrees.length > 0) {
          parts.push(`清理 ${res.cleanedWorktrees.length} 个 Worktree`);
        }
        if (res.skippedDirtyWorktrees.length > 0) {
          parts.push(`保留 ${res.skippedDirtyWorktrees.length} 个含未合并/未跟踪改动的 Worktree`);
        }
        if (res.skippedInUseWorktrees.length > 0) {
          parts.push(`跳过 ${res.skippedInUseWorktrees.length} 个活跃占用中的 Worktree`);
        }
        setActionNotice({
          kind: "ok",
          text: parts.join("，"),
        });
        await fetchList();
        return res;
      } catch (cause) {
        setActionNotice({ kind: "error", text: (cause as Error).message });
        return null;
      } finally {
        setActionBusy(false);
      }
    },
    [fetchList, host, parentKey, parentProvider, parentSessionId],
  );

  const removeSubagent = useCallback(
    async (
      subId: string,
      {
        cleanupWorktrees = true,
        forceDirtyWorktrees = false,
      }: { cleanupWorktrees?: boolean; forceDirtyWorktrees?: boolean } = {},
    ) => {
      setActionBusy(true);
      setActionNotice(null);
      try {
        const res = await conversationRequest<CrossModelCleanupResult>("/api/subagents/cleanup", {
          subagentId: subId,
          cleanupWorktrees,
          forceDirtyWorktrees,
        });
        if (res.removedCount === 0 && res.skippedInUseWorktrees.length > 0) {
          setActionNotice({
            kind: "error",
            text: "该子代理的 Worktree 正被活跃子代理使用，暂不可清理",
          });
        } else if (res.removedCount === 0 && res.skippedDirtyWorktrees.length > 0) {
          setActionNotice({
            kind: "error",
            text: "该子代理的 Worktree 存在未合并或未跟踪改动；请先在「代码变更」中合并/丢弃，或在批量清理中勾选强制清理",
          });
        } else {
          setActionNotice({
            kind: "ok",
            text:
              res.cleanedWorktrees.length > 0
                ? "已移除该历史子代理记录并清理 Worktree"
                : "已移除该历史子代理记录",
          });
        }
        await fetchList();
        return res;
      } catch (cause) {
        setActionNotice({ kind: "error", text: (cause as Error).message });
        return null;
      } finally {
        setActionBusy(false);
      }
    },
    [fetchList],
  );

  const finishedCount = useMemo(
    () =>
      records.filter((r) => ["completed", "stopped", "failed"].includes(r.status)).length,
    [records],
  );
  const uncleanedWorktreeCount = useMemo(
    () =>
      records.filter(
        (r) =>
          ["completed", "stopped", "failed"].includes(r.status) &&
          r.isolation === "worktree" &&
          Boolean(r.worktreePath) &&
          !r.worktreeCleaned,
      ).length,
    [records],
  );

  const drawerItems = useMemo(() => toCrossModelDrawerItems(records), [records]);
  const activeWorkflow = activeRecord && workflow.id === activeRecord.id ? workflow : null;
  const activeDiff = activeRecord && diff.id === activeRecord.id ? diff : null;

  return {
    records,
    drawerItems,
    finishedCount,
    uncleanedWorktreeCount,
    activeRecord,
    isCrossModelActive,
    workflow: {
      steps: activeWorkflow?.data?.steps || [],
      partial: activeWorkflow?.data?.partial || "",
      loading: activeWorkflow?.loading ?? Boolean(activeRecord),
      error: activeWorkflow?.error || "",
      status: activeWorkflow?.data?.status || activeRecord?.status || "completed",
      model: activeWorkflow?.data?.model || activeRecord?.model || "",
      role: activeWorkflow?.data?.role || activeRecord?.role || "",
      spawnDepth: activeWorkflow?.data?.spawnDepth ?? activeRecord?.depth ?? 1,
      totalSteps: activeWorkflow?.data?.totalSteps ?? (activeWorkflow?.data?.steps?.length || 0),
      truncated: Boolean(activeWorkflow?.data?.truncated),
      waitingPermissions:
        activeWorkflow?.data?.waitingPermissions || activeRecord?.waitingPermissions || [],
    },
    diff: {
      data: activeDiff?.data || null,
      loading: activeDiff?.loading ?? false,
      error: activeDiff?.error || "",
      load: () => (activeRecord ? void fetchDiff(activeRecord.id) : undefined),
    },
    actionBusy,
    actionNotice,
    clearNotice: () => setActionNotice(null),
    sendMessage,
    approvePermission,
    applyDiff,
    discardWorktree,
    cancel,
    cleanupHistory,
    removeSubagent,
    refresh: () => {
      void fetchList();
      if (activeRecord) void fetchWorkflow(activeRecord.id, true);
    },
  };
}
