"use client";
import {
  useCallback,
  useEffect,
  useSyncExternalStore,
  type SetStateAction,
} from "react";
import {
  codexAttachmentStore,
  codexDraftKey,
  draftKey,
  sessionDraftStore,
} from "@/lib/session-draft-store";
import type { InstructionAttachment } from "@/features/workspace/types";

export { codexDraftKey };

const EMPTY_CODEX_ATTACHMENTS: readonly InstructionAttachment[] = [];

export function getSessionDraft(sessionId: string | null | undefined): string {
  return sessionDraftStore.get(sessionId);
}

export function setSessionDraft(
  sessionId: string | null | undefined,
  value: SetStateAction<string>,
) {
  sessionDraftStore.set(sessionId, value);
}

/** Drafts belong to a chat, stored outside root React state and synced to sessionStorage. */
export function useSessionDraft(sessionId: string | null) {
  const key = draftKey(sessionId);
  useEffect(() => {
    sessionDraftStore.hydrate();
  }, []);
  const subscribe = useCallback(
    (onStoreChange: () => void) => sessionDraftStore.subscribe(key, onStoreChange),
    [key],
  );
  const getSnapshot = useCallback(() => sessionDraftStore.get(key), [key]);
  const value = useSyncExternalStore(subscribe, getSnapshot, () => "");
  const setDraft = useCallback(
    (next: SetStateAction<string>) => {
      sessionDraftStore.set(key, next);
    },
    [key],
  );
  return [value, setDraft] as const;
}

export function getCodexAttachments(
  scopeKey: string | null | undefined,
): InstructionAttachment[] {
  if (!scopeKey) return [];
  return codexAttachmentStore.get(scopeKey) as InstructionAttachment[];
}

export function setCodexAttachments(
  scopeKey: string | null | undefined,
  value: SetStateAction<InstructionAttachment[]>,
) {
  if (!scopeKey) return;
  codexAttachmentStore.set(scopeKey, value);
}

export function removeCodexAttachment(
  scopeKey: string | null | undefined,
  localId: string,
) {
  if (!scopeKey) return;
  codexAttachmentStore.remove(scopeKey, localId);
}

export function clearCodexAttachments(scopeKey: string | null | undefined) {
  if (!scopeKey) return;
  codexAttachmentStore.clear(scopeKey);
}

export function useCodexAttachments(
  scopeKey: string | null | undefined,
): readonly InstructionAttachment[] {
  const key = scopeKey || "";
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      key ? codexAttachmentStore.subscribe(key, onStoreChange) : () => {},
    [key],
  );
  const getSnapshot = useCallback(
    () =>
      (key
        ? codexAttachmentStore.get(key)
        : EMPTY_CODEX_ATTACHMENTS) as readonly InstructionAttachment[],
    [key],
  );
  return useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => EMPTY_CODEX_ATTACHMENTS,
  );
}
