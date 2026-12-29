"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridgeUrl } from "@/features/workspace/shared";
import type { WorkspaceController } from "@/features/workspace/use-workspace-controller";
import type { ProjectEntry } from "@/components/project-sidebar";
import type { Agent } from "@/features/workspace/types";
import { projectIdentity } from "@/lib/projects";
import { readJsonResponse } from "@/lib/http-json";
import { activityTime, recentProjects } from "@/lib/session-activity";
import { mergeCatalogEntries } from "@/lib/session-catalog-merge";
import { isCrossModelSubagentEntry } from "@/lib/subagent-detect";

import type { ExternalLockInfo, ScopeRunInfo } from "./use-native-history";

export type SubagentLineage = {
  subagentId?: string;
  parentKey?: string;
  parentProvider?: string;
  parentSessionId?: string;
  parentCwd?: string;
  role?: string;
  isolation?: string;
  worktreePath?: string;
  branch?: string;
  depth?: number;
};

export type CatalogEntry = { phase?: string; historyVersion?: string; key: string; host: string; provider: "codex" | "claude" | "antigravity"; sessionId: string | null; cwd: string; projectCwdPinned?: boolean; title: string; model: string; status?: string; updatedAt: string | number; managed?: boolean; desktop?: boolean; geminiCli?: boolean; cliFlavor?: string; profile?: string; agyProfile?: string; activeSubagents?: number; externalLock?: ExternalLockInfo | null; scopeRun?: ScopeRunInfo | null; subagentOf?: SubagentLineage | null };
type Scan = { host: string; count?: number; errors: string[]; stale?: boolean };

const TRANSIENT_FETCH_RE = /failed to fetch|load failed|networkerror|network request failed|fetch failed|err_network|err_http2|err_quic|err_connection/i;

export function isTransientNetworkError(cause: unknown): boolean {
  if (!cause) return false;
  if (typeof cause === "object" && "transientNetwork" in cause && (cause as { transientNetwork?: boolean }).transientNetwork) {
    return true;
  }
  const msg = cause instanceof Error ? cause.message : String(cause);
  return TRANSIENT_FETCH_RE.test(msg);
}

export function formatNetworkError(cause: unknown, fallback = "网络连接暂时中断，正在自动重试"): string {
  if (isTransientNetworkError(cause)) return fallback;
  const msg = cause instanceof Error ? cause.message : String(cause || "");
  return msg || fallback;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason || new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbortError(cause: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return cause instanceof Error && cause.name === "AbortError";
}

export async function conversationRequest<T>(
  url: string,
  body?: unknown,
  options?: { signal?: AbortSignal; retries?: number },
): Promise<T> {
  const isGet = body === undefined;
  const maxRetries = isGet ? (options?.retries ?? 1) : 0;
  let attempt = 0;
  while (true) {
    try {
      const response = await fetch(
        bridgeUrl(url),
        isGet
          ? { signal: options?.signal, cache: "no-store" }
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
              signal: options?.signal,
            },
      );
      if (isGet && [502, 503, 504].includes(response.status) && attempt < maxRetries) {
        attempt++;
        await waitAbortable(450 * attempt, options?.signal);
        continue;
      }
      const value = await readJsonResponse<T & { error?: string }>(response, "请求失败");
      if (!response.ok) {
        const err = new Error(value.error || "请求失败") as Error & { transientNetwork?: boolean };
        if ([502, 503, 504].includes(response.status)) err.transientNetwork = true;
        throw err;
      }
      return value;
    } catch (cause) {
      if (isAbortError(cause, options?.signal)) throw cause;
      if (isGet && isTransientNetworkError(cause) && attempt < maxRetries) {
        attempt++;
        await waitAbortable(450 * attempt, options?.signal);
        continue;
      }
      if (isTransientNetworkError(cause)) {
        const err = new Error("网络连接暂时中断，请稍候自动重试") as Error & { transientNetwork?: boolean };
        err.transientNetwork = true;
        throw err;
      }
      throw cause;
    }
  }
}

export async function conversationPollRequest<T>(
  url: string,
  options?: { signal?: AbortSignal; etag?: string; retries?: number },
): Promise<{ notModified: true; etag: string } | { notModified: false; data: T; etag: string }> {
  const maxRetries = options?.retries ?? 1;
  let attempt = 0;
  while (true) {
    try {
      const headers: Record<string, string> = {};
      if (options?.etag) headers["If-None-Match"] = options.etag;
      const response = await fetch(bridgeUrl(url), {
        signal: options?.signal,
        cache: "no-store",
        headers,
      });
      if (response.status === 304) {
        return { notModified: true, etag: response.headers.get("etag") || options?.etag || "" };
      }
      if ([502, 503, 504].includes(response.status) && attempt < maxRetries) {
        attempt++;
        await waitAbortable(450 * attempt, options?.signal);
        continue;
      }
      const value = await readJsonResponse<T & { error?: string }>(response, "请求失败");
      if (!response.ok) {
        const err = new Error(value.error || "请求失败") as Error & { transientNetwork?: boolean };
        if ([502, 503, 504].includes(response.status)) err.transientNetwork = true;
        throw err;
      }
      return {
        notModified: false,
        data: value,
        etag: response.headers.get("etag") || "",
      };
    } catch (cause) {
      if (isAbortError(cause, options?.signal)) throw cause;
      if (isTransientNetworkError(cause) && attempt < maxRetries) {
        attempt++;
        await waitAbortable(450 * attempt, options?.signal);
        continue;
      }
      if (isTransientNetworkError(cause)) {
        const err = new Error("网络连接暂时中断，正在自动重连…") as Error & { transientNetwork?: boolean };
        err.transientNetwork = true;
        throw err;
      }
      throw cause;
    }
  }
}

function isSameCatalogSession(
  a: CatalogEntry | null,
  b: CatalogEntry | null,
): boolean {
  if (!a || !b) return false;
  if (a.key === b.key) return true;
  return Boolean(
    a.sessionId &&
      b.sessionId &&
      a.host === b.host &&
      a.provider === b.provider &&
      a.sessionId === b.sessionId,
  );
}

export function useSessionCatalog(workspace: WorkspaceController) {
  const [entries, setEntries] = useState<CatalogEntry[]>([]);
  const [managed, setManaged] = useState<CatalogEntry[]>([]);
  const [scans, setScans] = useState<Scan[]>([]);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [selected, setSelected] = useState<CatalogEntry | null>(null);
  const [selectionKey, setSelectionKey] = useState("");
  const selectionSeq = useRef(0);
  const selectedRef = useRef<CatalogEntry | null>(null);
  const selectNativeEntry = useCallback((next: CatalogEntry | null) => {
    if (!next) {
      selectedRef.current = null;
      setSelected(null);
      setSelectionKey("");
      return;
    }
    if (!isSameCatalogSession(selectedRef.current, next)) {
      selectionSeq.current += 1;
      setSelectionKey(`native-sel-${selectionSeq.current}`);
    }
    selectedRef.current = next;
    setSelected(next);
  }, []);
  const etag = useRef("");
  const managedEtag = useRef("");
  const lastManagedJson = useRef("");
  const loadedRef = useRef(false);
  const failureCount = useRef(0);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const [response, jobs] = await Promise.all([
        fetch(bridgeUrl("/api/session-catalog"), { signal, headers: etag.current ? { "If-None-Match": etag.current } : {} }),
        fetch(bridgeUrl("/api/cli-conversations"), { signal, headers: managedEtag.current ? { "If-None-Match": managedEtag.current } : {} }),
      ]);
      if (response.status !== 304) {
        const value = await readJsonResponse(response, "无法扫描会话");
        if (!response.ok) throw new Error(value.error || "无法扫描会话");
        etag.current = response.headers.get("etag") || "";
        setEntries(value.entries); setScans(value.scans); setScanning(value.scanning);
      }
      if (jobs.status !== 304) {
        const jobsValue = await readJsonResponse<{ entries: CatalogEntry[]; error?: string }>(jobs, "无法读取网页会话");
        if (!jobs.ok) throw new Error(jobsValue.error || "无法读取网页会话");
        managedEtag.current = jobs.headers.get("etag") || "";
        const serialized = JSON.stringify(jobsValue.entries);
        if (serialized !== lastManagedJson.current) {
          lastManagedJson.current = serialized;
          setManaged(jobsValue.entries);
        }
      }
      failureCount.current = 0;
      loadedRef.current = true;
      setError((prev) => (prev ? "" : prev));
      setLoaded((prev) => (prev ? prev : true));
    } catch (cause) {
      if (signal?.aborted) return;
      failureCount.current += 1;
      if (!loadedRef.current || failureCount.current >= 3 || !isTransientNetworkError(cause)) {
        setError(formatNetworkError(cause, "与服务端连接暂时中断，正在自动重连…"));
      }
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const timer = setInterval(() => { if (!document.hidden) void refresh(controller.signal); }, scanning ? 2500 : 10_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [refresh, scanning]);
  const combined = useMemo(
    () => mergeCatalogEntries(entries, managed),
    [entries, managed],
  );
  const selectedHistory = workspace.selectedAgent?.historical ? workspace.selectedAgent : null;
  const historyUpdate = selectedHistory && entries.find(entry => entry.provider === "codex" && entry.host === selectedHistory.host && entry.sessionId === selectedHistory.rollout?.id);
  const historyActivity = historyUpdate ? activityTime(historyUpdate.updatedAt) : 0;
  const historyId = selectedHistory?.id;
  const setHistoryState = workspace.setHistoryState;
  useEffect(() => {
    if (!historyId || !historyActivity) return;
    setHistoryState(state => {
      const session = state.sessions.find(item => item.id === historyId);
      if (!session?.rollout || (session.rollout.mtimeMs || 0) >= historyActivity) return state;
      return { ...state, sessions: state.sessions.map(item => item.id === historyId ? {
        ...item, lastActivityAt: historyActivity,
        rollout: { ...item.rollout!, mtimeMs: historyActivity, lastEventAt: "" },
      } : item) };
    });
  }, [historyId, historyActivity, setHistoryState]);
  const projects = useMemo(() => {
    const result: ProjectEntry[] = workspace.projects.map((project) => ({ ...project, sessions: project.sessions.map(session => ({ ...session })) }));
    const projectByKey = new Map<string, ProjectEntry>(result.map((project) => [project.key, project]));
    const codexSessions = new Map(result.flatMap(project => project.sessions.filter(session => session.sessionId).map(session => [JSON.stringify([project.host, session.sessionId]), session] as const)));
    const crossSubCountByParentKey = new Map<string, number>();
    const crossSubCountByParentSid = new Map<string, number>();
    const isSubagentEntry = (item: CatalogEntry) => isCrossModelSubagentEntry(item);
    for (const entry of combined) {
      if (!isSubagentEntry(entry)) continue;
      const isLive =
        ["running", "launching", "waiting_permission", "stopping", "finishing"].includes(entry.status || "") ||
        Boolean(entry.scopeRun?.active);
      if (!isLive) continue;
      const pk = entry.subagentOf?.parentKey;
      const psid = entry.subagentOf?.parentSessionId;
      if (pk) crossSubCountByParentKey.set(pk, (crossSubCountByParentKey.get(pk) || 0) + 1);
      if (psid) crossSubCountByParentSid.set(`${entry.host}\0${psid}`, (crossSubCountByParentSid.get(`${entry.host}\0${psid}`) || 0) + 1);
    }
    for (const entry of combined) {
      if (isSubagentEntry(entry)) continue;
      if (["archived", "deleted"].includes(entry.phase || "")) continue;
      if (entry.provider === "codex" && workspace.snapshot.management.sessions[`${entry.host}:${entry.sessionId}`]?.archive) continue;
      const matched = entry.provider === "codex" ? codexSessions.get(JSON.stringify([entry.host, entry.sessionId])) : undefined;
      if (matched) {
        matched.lastActivityAt = Math.max(matched.lastActivityAt || 0, activityTime(entry.updatedAt));
        const extraSubs =
          crossSubCountByParentKey.get(entry.key) ||
          (entry.sessionId ? crossSubCountByParentSid.get(`${entry.host}\0${entry.sessionId}`) || 0 : 0);
        if (extraSubs > 0) {
          matched.activeSubagents = (matched.activeSubagents || 0) + extraSubs;
        }
        continue;
      }
      const key = projectIdentity(entry.host, entry.cwd)?.key || JSON.stringify([entry.host, entry.cwd]);
      let project = projectByKey.get(key);
      if (!project) { project = { key, host: entry.host, cwd: entry.cwd, name: entry.cwd ? entry.cwd.split(/[\\/]/).filter(Boolean).at(-1) || entry.cwd : "未记录目录", pinned: false, sessions: [] }; result.push(project); projectByKey.set(key, project); }
      const management = workspace.snapshot.management.sessions[`${entry.host}:${entry.sessionId}`];
      const extraCrossSubs =
        crossSubCountByParentKey.get(entry.key) ||
        (entry.sessionId ? crossSubCountByParentSid.get(`${entry.host}\0${entry.sessionId}`) || 0 : 0);
      const activeSubagents = (entry.activeSubagents || 0) + extraCrossSubs;
      const isLocallyLive = ["running", "launching", "waiting_permission", "stopping", "finishing"].includes(entry.status || "");
      const remoteScopeActive = Boolean(entry.scopeRun?.active) && !isLocallyLive;
      const effectiveStatus = isLocallyLive
        ? entry.status || ""
        : remoteScopeActive
          ? entry.scopeRun?.status || "running"
          : entry.status || "";
      const externalTerminal = Boolean(entry.externalLock?.locked && !isLocallyLive && !remoteScopeActive);
      const baseStatus = ["running", "launching", "stopping", "finishing"].includes(effectiveStatus) ? "working" : ["failed", "unknown", "needs_permission", "waiting_permission"].includes(effectiveStatus) ? "attention" : "idle";
      const externalWorking = externalTerminal && ["running", "working", "shell", "tool"].includes(entry.externalLock?.status || "");
      project.sessions.push({ id: entry.key, sessionId: entry.sessionId || "", title: entry.title, category: management?.summary?.category || "other", status: (activeSubagents > 0 || externalWorking) && baseStatus === "idle" ? "working" : baseStatus, historical: !entry.managed && !externalTerminal && !remoteScopeActive, externalTerminal, remoteScopeActive, provider: entry.provider, catalog: true, lastActivityAt: activityTime(entry.updatedAt), reserved: Boolean(management?.reserved), activeSubagents });
    }
    return recentProjects(result);
  }, [workspace.projects, workspace.snapshot.management.sessions, combined]);
  function findEntryByKeyOrIdentity(key: string) {
    const exact = combined.find((item) => item.key === key);
    if (exact) return exact;
    try {
      const parsed = JSON.parse(key);
      if (
        Array.isArray(parsed) &&
        parsed.length === 3 &&
        typeof parsed[0] === "string" &&
        typeof parsed[1] === "string" &&
        typeof parsed[2] === "string"
      ) {
        return combined.find(
          (item) =>
            item.host === parsed[0] &&
            item.provider === parsed[1] &&
            item.sessionId === parsed[2],
        );
      }
    } catch {
      /* ignore non-JSON keys */
    }
    return undefined;
  }
  async function select(key: string, isCurrent = () => true) {
    let entry = findEntryByKeyOrIdentity(key);
    if (!entry) { selectNativeEntry(null); return false; }
    if (isCrossModelSubagentEntry(entry)) {
      const parentKey = entry.subagentOf?.parentKey || "";
      const parentSid = entry.subagentOf?.parentSessionId || "";
      const parentProvider = entry.subagentOf?.parentProvider || "";
      const parentEntry =
        (parentKey ? findEntryByKeyOrIdentity(parentKey) : undefined) ||
        (parentSid
          ? combined.find(
              (item) =>
                !isCrossModelSubagentEntry(item) &&
                item.host === entry!.host &&
                item.sessionId === parentSid &&
                (!parentProvider || item.provider === parentProvider),
            )
          : undefined);
      if (!parentEntry) {
        selectNativeEntry(null);
        return false;
      }
      entry = parentEntry;
    }
    if (entry.provider !== "codex") { workspace.setHostFilter(entry.host); workspace.setCwdFilter(entry.cwd || "all"); selectNativeEntry(entry); workspace.setSelectedAgentId(null); return true; }
    try {
      const { agent } = await conversationRequest<{ agent: Agent }>("/api/session-catalog/select", { key: entry.key });
      if (!isCurrent()) return false;
      workspace.setHistoryState((value) => ({ ...value, sessions: [...value.sessions.filter((item) => item.id !== agent.id), agent] }));
      workspace.setHostFilter(entry.host); workspace.setCwdFilter(entry.cwd || "all"); workspace.setViewMode(agent.historical ? "history" : "agents");
      workspace.setQuery(""); workspace.setStatusFilter("all"); workspace.setCategoryFilter("all"); workspace.setSelectedAgentId(agent.id); selectNativeEntry(null);
    } catch (cause) { if (isCurrent()) workspace.setActionNotice({ kind: "error", text: (cause as Error).message }); return false; }
    return true;
  }
  async function scan() { await conversationRequest("/api/session-catalog/scan", {}); await refresh(); }
  function created(entry: CatalogEntry) { workspace.setHostFilter(entry.host); workspace.setCwdFilter(entry.cwd || "all"); managedEtag.current = ""; lastManagedJson.current = ""; setManaged((value) => [...value.filter((item) => item.key !== entry.key), { ...entry, managed: true }]); selectNativeEntry({ ...entry, managed: true }); workspace.setSelectedAgentId(null); void refresh(); }
  function openEntry(entry: CatalogEntry) {
    if (isCrossModelSubagentEntry(entry)) return;
    workspace.setHostFilter(entry.host); workspace.setCwdFilter(entry.cwd || "all"); selectNativeEntry(entry); workspace.setSelectedAgentId(null);
  }
  const currentSelection = useMemo(() => {
    if (!selected) return null;
    let resolved: CatalogEntry = selected;
    const direct = combined.find((entry) => entry.key === selected.key);
    if (direct) {
      resolved = direct;
    } else if (selected.sessionId) {
      const bySid = combined.find(
        (entry) =>
          entry.host === selected.host &&
          entry.provider === selected.provider &&
          entry.sessionId === selected.sessionId,
      );
      if (bySid) resolved = bySid;
    }
    if (isCrossModelSubagentEntry(resolved)) {
      const parentKey = resolved.subagentOf?.parentKey || "";
      const parentSid = resolved.subagentOf?.parentSessionId || "";
      const parentProvider = resolved.subagentOf?.parentProvider || "";
      const parentEntry =
        (parentKey
          ? combined.find(
              (item) => item.key === parentKey && !isCrossModelSubagentEntry(item),
            )
          : undefined) ||
        (parentSid
          ? combined.find(
              (item) =>
                !isCrossModelSubagentEntry(item) &&
                item.host === resolved.host &&
                item.sessionId === parentSid &&
                (!parentProvider || item.provider === parentProvider),
            )
          : undefined);
      return parentEntry && parentEntry.provider !== "codex" ? parentEntry : null;
    }
    return resolved;
  }, [selected, combined]);
  useEffect(() => {
    selectedRef.current = currentSelection;
  }, [currentSelection]);
  async function archiveNative(key: string, action: string) {
    setArchiveBusy(true);
    try {
      await conversationRequest("/api/cli-conversations/state", { key, action });
      if (selected?.key === key || currentSelection?.key === key) selectNativeEntry(null);
      etag.current = "";
      managedEtag.current = "";
      await refresh();
    } catch (cause) { workspace.setActionNotice({ kind: "error", text: (cause as Error).message }); }
    finally { setArchiveBusy(false); }
  }
  const nativeArchives = useMemo(
    () =>
      combined.filter(
        (entry) =>
          !isCrossModelSubagentEntry(entry) &&
          ["claude", "antigravity"].includes(entry.provider) &&
          ["archived", "deleted"].includes(entry.phase || ""),
      ),
    [combined],
  );
  const clear = useCallback(() => selectNativeEntry(null), [selectNativeEntry]);
  return { projects, loaded, selected: currentSelection, selectionKey: selectionKey || currentSelection?.key || "", select, clear, created, openEntry, scans, scanning, error, scan, refresh, archiveNative, archiveBusy, nativeArchives };
}
