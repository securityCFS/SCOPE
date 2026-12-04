"use client";
import { useCallback, useSyncExternalStore, type SetStateAction } from "react";

const MAX_STORED_DRAFTS = 200;
const drafts = new Map<string, string>();
const listeners = new Map<string, Set<() => void>>();

function draftKey(sessionId: string | null | undefined) {
  return sessionId || "new";
}

function notify(key: string) {
  const subs = listeners.get(key);
  if (!subs) return;
  for (const listener of subs) listener();
}

export function getSessionDraft(sessionId: string | null | undefined): string {
  return drafts.get(draftKey(sessionId)) || "";
}

export function setSessionDraft(
  sessionId: string | null | undefined,
  value: SetStateAction<string>,
) {
  const key = draftKey(sessionId);
  const current = drafts.get(key) || "";
  const next = typeof value === "function" ? value(current) : value;
  if (next === current) return;
  if (!next) {
    drafts.delete(key);
  } else {
    if (drafts.has(key)) drafts.delete(key);
    drafts.set(key, next);
    while (drafts.size > MAX_STORED_DRAFTS) {
      const oldest = drafts.keys().next().value;
      if (oldest === undefined) break;
      drafts.delete(oldest);
    }
  }
  notify(key);
}

/** Drafts belong to a chat, stored outside root React state so typing never re-renders HomeShell. */
export function useSessionDraft(sessionId: string | null) {
  const key = draftKey(sessionId);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      let subs = listeners.get(key);
      if (!subs) {
        subs = new Set();
        listeners.set(key, subs);
      }
      subs.add(onStoreChange);
      return () => {
        subs?.delete(onStoreChange);
        if (subs && subs.size === 0) listeners.delete(key);
      };
    },
    [key],
  );
  const value = useSyncExternalStore(
    subscribe,
    () => drafts.get(key) || "",
    () => "",
  );
  const setDraft = useCallback(
    (next: SetStateAction<string>) => {
      setSessionDraft(key, next);
    },
    [key],
  );
  return [value, setDraft] as const;
}
