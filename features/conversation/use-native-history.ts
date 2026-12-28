"use client";
import type { SubagentWorkflowStep } from "@/components/subagent-workflow-drawer";
import { mergeNativeHistory } from "@/lib/native-history";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  conversationRequest,
  formatNetworkError,
  isTransientNetworkError,
  type CatalogEntry,
} from "./use-session-catalog";

export type ExternalLockInfo = {
  locked: boolean;
  pid?: number | null;
  tty?: string;
  inTmux?: boolean;
  entrypoint?: string;
  status?: string;
  name?: string;
  reason?: string;
};

export type ScopeRunInfo = {
  active: boolean;
  runId?: string;
  status?: string;
  pid?: number | null;
  startedAt?: number | null;
  updatedAt?: number | null;
  waitingPermissions?: number;
  activeSubagents?: number;
};

export type NativeHistoryToolCall = {
  name: string;
  summary?: string;
  command?: string;
  argsText?: string;
};

export type NativeHistoryMessage = {
  id?: string;
  role: string;
  text: string;
  thinking?: string;
  activity?: string;
  toolCalls?: NativeHistoryToolCall[];
  title?: string;
  createdAt?: string;
  truncated?: boolean;
  taskTitle?: string;
  turnIndex?: number;
  subagents?: NativeSubagent[];
  direction?: "inbound" | "outbound";
  interactionKind?: "handback" | "message" | "notification" | "spawn";
  peerId?: string;
  peerName?: string;
  subagentId?: string;
  status?: string;
  summary?: string;
  errorCode?: string;
  errorDetail?: string;
  stopReason?: string;
  stopDetails?: Record<string, unknown> | null;
};
export type NativeSubagent = {
  id: string;
  agentId?: string;
  childId?: string;
  toolUseId?: string;
  taskId?: string;
  role: string;
  provider?: "codex" | "claude" | "antigravity";
  crossModel?: boolean;
  isolation?: "readonly" | "worktree" | "shared";
  waitingPermissionsCount?: number;
  typeName?: string;
  model?: string;
  spawnDepth?: number | null;
  background?: boolean;
  status: string;
  lastAction?: string;
  promptPreview?: string;
  updatedAt?: number | null;
  spawnedAt?: string | null;
  taskTitle?: string;
  turnIndex?: number;
  sizeBytes?: number;
  hasWorkflow?: boolean;
  steps?: SubagentWorkflowStep[];
  partial?: string;
};

export type NativeHistory = {
  messages: NativeHistoryMessage[];
  subagents?: NativeSubagent[];
  totalSubagents?: number;
  externalLock?: ExternalLockInfo | null;
  scopeRun?: ScopeRunInfo | null;
  summary?: string;
  summaryOnly?: boolean;
  reason?: string;
  limited?: boolean;
  nextBefore?: number | null;
  version?: string;
  reset?: boolean;
};
function historyMessagesUnchanged(
  prev: NativeHistoryMessage[],
  next: NativeHistoryMessage[],
): boolean {
  if (prev.length !== next.length) return false;
  if (prev.length === 0) return true;
  const checkIndices = [0, prev.length - 1];
  if (prev.length > 2) checkIndices.push(prev.length - 2);
  for (const idx of checkIndices) {
    const a = prev[idx];
    const b = next[idx];
    if (
      a.id !== b.id ||
      a.role !== b.role ||
      a.createdAt !== b.createdAt ||
      a.text !== b.text ||
      a.thinking !== b.thinking ||
      a.activity !== b.activity ||
      a.errorCode !== b.errorCode
    ) {
      return false;
    }
  }
  return true;
}

export function useNativeHistory(
  entry: CatalogEntry,
  sessionId?: string | null,
  turnStatus?: string,
) {
  const nativeId = sessionId || entry.sessionId;
  const key =
    (entry.provider === "antigravity" || entry.provider === "claude") && nativeId
      ? JSON.stringify([entry.host, entry.provider, nativeId])
      : entry.key.startsWith("cli:")
        ? ""
        : entry.key;
  const [history, setHistory] = useState<NativeHistory | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const historyRef = useRef<NativeHistory | null>(null);
  const requestState = useRef<{
    generation: number;
    controller: AbortController | null;
    failures: number;
  }>({ generation: 0, controller: null, failures: 0 });
  const read = useCallback(
    (before?: number, version?: string) => {
      if (!key) return Promise.resolve();
      const state = requestState.current;
      state.controller?.abort();
      const controller = new AbortController();
      state.controller = controller;
      const request = ++state.generation;
      const url = `/api/session-catalog/dialogue?key=${encodeURIComponent(key)}${before === undefined ? "" : `&before=${before}&version=${encodeURIComponent(version || "")}`}`;
      return conversationRequest<NativeHistory>(url, undefined, {
        signal: controller.signal,
        retries: 1,
      })
        .then((value) => {
          if (request !== state.generation || controller.signal.aborted) return;
          state.failures = 0;
          setHistory((previous) => {
            const candidate =
              before !== undefined &&
              previous &&
              !value.reset &&
              previous.version === value.version
                ? {
                    ...value,
                    limited: previous.limited || value.limited,
                    messages: [...value.messages, ...previous.messages],
                  }
                : before === undefined
                  ? mergeNativeHistory(previous, value)
                  : value;
            const sameVersionOrMessages =
              candidate.version && previous?.version
                ? previous.version === candidate.version
                : Boolean(previous) &&
                  historyMessagesUnchanged(previous!.messages, candidate.messages);
            if (
              before === undefined &&
              previous &&
              sameVersionOrMessages &&
              !candidate.reset &&
              previous.messages.length === candidate.messages.length &&
              (previous.totalSubagents || 0) === (candidate.totalSubagents || 0) &&
              previous.nextBefore === candidate.nextBefore &&
              previous.summaryOnly === candidate.summaryOnly &&
              JSON.stringify(previous.subagents || []) ===
                JSON.stringify(candidate.subagents || []) &&
              JSON.stringify(previous.externalLock || null) ===
                JSON.stringify(candidate.externalLock || null) &&
              JSON.stringify(previous.scopeRun || null) ===
                JSON.stringify(candidate.scopeRun || null)
            ) {
              return previous;
            }
            historyRef.current = candidate;
            return candidate;
          });
          setError("");
        })
        .catch((cause) => {
          if (request !== state.generation || controller.signal.aborted) return;
          state.failures += 1;
          const isBackgroundRefresh = Boolean(historyRef.current) && before === undefined;
          if (!isBackgroundRefresh || state.failures >= 3 || !isTransientNetworkError(cause)) {
            setError(formatNetworkError(cause, "读取历史会话暂时失败，正在自动重试…"));
          }
        })
        .finally(() => {
          if (request === state.generation) {
            if (state.controller === controller) state.controller = null;
            setBusy(false);
          }
        });
    },
    [key],
  );
  useEffect(() => {
    const state = requestState.current;
    void read();
    return () => {
      state.generation++;
      state.controller?.abort();
      state.controller = null;
    };
  }, [read, entry.historyVersion, entry.updatedAt, turnStatus]);
  const refresh = useCallback(() => {
    if (!key) return Promise.resolve();
    setBusy(true);
    return read();
  }, [key, read]);
  const nextBeforeCursor = history?.nextBefore;
  const historyVersion = history?.version;
  const earlier = useCallback(() => {
    if (nextBeforeCursor == null) return Promise.resolve();
    setBusy(true);
    return read(nextBeforeCursor, historyVersion);
  }, [nextBeforeCursor, historyVersion, read]);
  return {
    available: Boolean(key),
    history,
    error,
    busy: busy || (!!key && !history && !error),
    refresh,
    earlier,
  };
}
