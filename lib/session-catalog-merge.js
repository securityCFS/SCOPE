import { activityTime } from "./session-activity.js";

const LIVE_MANAGED_STATUSES = new Set([
  "launching",
  "running",
  "waiting_permission",
  "stopping",
  "finishing",
]);
const FALLBACK_PREFIX_RE = /^(codex|claude|antigravity|agy)\s*[·:\-]\s*/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FRESH_COMPLETION_WINDOW_MS = 60_000;

export function isFallbackSessionTitle(title, sessionId = "") {
  const trimmed = String(title || "").trim();
  if (!trimmed) return true;
  if (sessionId && trimmed === String(sessionId).trim()) return true;
  if (UUID_RE.test(trimmed)) return true;
  if (FALLBACK_PREFIX_RE.test(trimmed)) return true;
  return false;
}

/**
 * Reconcile per-instance managed CLI spool entries with live disk-scanned
 * catalog entries from the target host.
 *
 * Disk metadata on the target host is the shared source of truth across
 * independent SCOPE instances (e.g. local desktop SCOPE + remote web SCOPE):
 * - Canonical `title`, `cwd`, `phase`, `profile` come from `native` when valid.
 * - For non-running sessions, `updatedAt` prefers `native.updatedAt` unless
 *   a local turn just finished within the last 60s before the next catalog scan.
 * - For actively running sessions on this instance, keep live status/subagents
 *   and the newer timestamp.
 */
export function mergeCatalogEntries(entries, managed, now = Date.now()) {
  const nativeList = Array.isArray(entries) ? entries : [];
  const managedList = Array.isArray(managed) ? managed : [];
  const entriesByNative = new Map();
  for (const entry of nativeList) {
    if (entry?.sessionId) {
      entriesByNative.set(
        `${entry.host}\0${entry.provider}\0${entry.sessionId}`,
        entry,
      );
    }
  }
  const ids = new Set();
  const managedKeys = new Set();
  const enriched = managedList.map((item) => {
    managedKeys.add(item.key);
    if (item.sessionId) {
      ids.add(JSON.stringify([item.host, item.provider, item.sessionId]));
    }
    const native = item.sessionId
      ? entriesByNative.get(`${item.host}\0${item.provider}\0${item.sessionId}`)
      : undefined;
    const isLiveManaged = LIVE_MANAGED_STATUSES.has(item.status || "");
    const activeSubagents = Math.max(
      isLiveManaged ? item.activeSubagents || 0 : 0,
      native?.activeSubagents || 0,
    );
    if (!native) {
      return {
        ...item,
        activeSubagents,
        externalLock: item.externalLock || null,
      };
    }
    const nativeAt = activityTime(native.updatedAt);
    const itemAt = activityTime(item.updatedAt);
    let updatedAt = item.updatedAt;
    if (isLiveManaged) {
      updatedAt = nativeAt > itemAt ? native.updatedAt : item.updatedAt;
    } else if (nativeAt > 0) {
      const freshlyFinishedLocally =
        itemAt > nativeAt && now - itemAt >= 0 && now - itemAt < FRESH_COMPLETION_WINDOW_MS;
      updatedAt = freshlyFinishedLocally ? item.updatedAt : native.updatedAt;
    }
    const useNativeTitle = !isFallbackSessionTitle(
      native.title,
      native.sessionId || item.sessionId || "",
    );
    return {
      ...item,
      cwd: native.cwd || item.cwd,
      title: useNativeTitle ? native.title : item.title || native.title,
      updatedAt,
      historyVersion: native.historyVersion,
      phase: native.phase || item.phase,
      profile: native.profile || item.profile,
      activeSubagents,
      externalLock: native.externalLock || null,
    };
  });
  return [
    ...enriched,
    ...nativeList.filter(
      (entry) => !ids.has(entry.key) && !managedKeys.has(entry.key),
    ),
  ];
}
