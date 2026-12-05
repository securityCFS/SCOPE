export const SESSION_DRAFTS_STORAGE_KEY = "scope:session-drafts:v1";
export const MAX_STORED_DRAFTS = 200;
export const MAX_PERSISTED_DRAFT_CHARS = 262_144;
export const MAX_STORED_ATTACHMENT_SCOPES = 50;

const EMPTY_ATTACHMENTS = Object.freeze([]);

export function draftKey(sessionId) {
  return sessionId || "new";
}

/**
 * Stable draft/attachment key for Codex sessions across lifecycle transitions
 * (historical -> app-server -> tmux -> restarted process).
 */
export function codexDraftKey(agent) {
  if (!agent) return null;
  if (agent.host && agent.rollout?.id) {
    return `codex:${agent.host}:${agent.rollout.id}`;
  }
  if (agent.host && agent.pid) {
    return `codex:${agent.host}:pid-${agent.pid}`;
  }
  return agent.id ? `codex:${agent.id}` : null;
}

function resolveStorage(storage) {
  if (!storage) return null;
  if (typeof storage === "function") {
    try {
      return storage() || null;
    } catch {
      return null;
    }
  }
  return storage;
}

function defaultBrowserSessionStorage() {
  return typeof globalThis !== "undefined" && "sessionStorage" in globalThis
    ? globalThis.sessionStorage
    : null;
}

function defaultRevokePreviewUrl(url) {
  if (!url) return;
  try {
    globalThis.URL?.revokeObjectURL?.(url);
  } catch {
    // Ignore invalid/non-browser URL cleanup.
  }
}

export function createSessionDraftStore({
  storage = defaultBrowserSessionStorage,
  storageKey = SESSION_DRAFTS_STORAGE_KEY,
  maxEntries = MAX_STORED_DRAFTS,
  maxPersistedChars = MAX_PERSISTED_DRAFT_CHARS,
  persistDelayMs = 200,
} = {}) {
  const drafts = new Map();
  const listeners = new Map();
  const touchedKeys = new Set();
  let hydrated = false;
  let persistTimer = null;

  function notify(key) {
    const subs = listeners.get(key);
    if (!subs) return;
    for (const listener of subs) listener();
  }

  function flush() {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (!hydrated) hydrate();
    const target = resolveStorage(storage);
    if (!target) return;
    try {
      if (drafts.size === 0) {
        target.removeItem(storageKey);
        return;
      }
      const allEntries = [...drafts.entries()];
      const keptReversed = [];
      let totalChars = 2;
      for (let i = allEntries.length - 1; i >= 0; i -= 1) {
        const [k, v] = allEntries[i];
        const entryCost = k.length + v.length + 12;
        if (keptReversed.length > 0 && totalChars + entryCost > maxPersistedChars) {
          break;
        }
        keptReversed.push([k, v]);
        totalChars += entryCost;
      }
      keptReversed.reverse();
      target.setItem(storageKey, JSON.stringify(keptReversed));
    } catch {
      // Storage may be disabled or over quota; in-memory drafts remain intact.
    }
  }

  function schedulePersist() {
    if (persistDelayMs <= 0) {
      flush();
      return;
    }
    if (persistTimer !== null) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      flush();
    }, persistDelayMs);
  }

  function hydrate() {
    if (hydrated) return;
    hydrated = true;
    const target = resolveStorage(storage);
    if (!target) return;
    let parsed = null;
    try {
      const raw = target.getItem(storageKey);
      if (!raw) return;
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(parsed)) return;
    const changedKeys = [];
    for (const item of parsed) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [k, v] = item;
      if (typeof k !== "string" || typeof v !== "string" || !k || !v) continue;
      if (touchedKeys.has(k) || drafts.has(k)) continue;
      drafts.set(k, v);
      changedKeys.push(k);
    }
    while (drafts.size > maxEntries) {
      const oldest = drafts.keys().next().value;
      if (oldest === undefined) break;
      drafts.delete(oldest);
    }
    for (const key of changedKeys) {
      if (drafts.has(key)) notify(key);
    }
  }

  function get(sessionId) {
    return drafts.get(draftKey(sessionId)) || "";
  }

  function set(sessionId, value) {
    const key = draftKey(sessionId);
    const current = drafts.get(key) || "";
    const next = typeof value === "function" ? value(current) : value;
    touchedKeys.add(key);
    if (next === current) return;
    if (!next) {
      drafts.delete(key);
    } else {
      if (drafts.has(key)) drafts.delete(key);
      drafts.set(key, next);
      while (drafts.size > maxEntries) {
        const oldest = drafts.keys().next().value;
        if (oldest === undefined) break;
        drafts.delete(oldest);
      }
    }
    notify(key);
    schedulePersist();
  }

  function subscribe(sessionId, listener) {
    const key = draftKey(sessionId);
    let subs = listeners.get(key);
    if (!subs) {
      subs = new Set();
      listeners.set(key, subs);
    }
    subs.add(listener);
    return () => {
      subs?.delete(listener);
      if (subs && subs.size === 0) listeners.delete(key);
    };
  }

  function reset() {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    const keys = [...drafts.keys()];
    drafts.clear();
    touchedKeys.clear();
    hydrated = false;
    for (const key of keys) notify(key);
  }

  return {
    get,
    set,
    subscribe,
    hydrate,
    flush,
    reset,
    size: () => drafts.size,
  };
}

export function createAttachmentStore({
  maxScopes = MAX_STORED_ATTACHMENT_SCOPES,
  revokePreviewUrl = defaultRevokePreviewUrl,
} = {}) {
  const entries = new Map();
  const listeners = new Map();

  function notify(scopeKey) {
    const subs = listeners.get(scopeKey);
    if (!subs) return;
    for (const listener of subs) listener();
  }

  function get(scopeKey) {
    if (!scopeKey) return EMPTY_ATTACHMENTS;
    return entries.get(scopeKey) || EMPTY_ATTACHMENTS;
  }

  function set(scopeKey, value) {
    if (!scopeKey) return EMPTY_ATTACHMENTS;
    const current = entries.get(scopeKey) || EMPTY_ATTACHMENTS;
    const next = typeof value === "function" ? value(current) : value;
    if (next === current) return next;
    if (!Array.isArray(next) || next.length === 0) {
      entries.delete(scopeKey);
    } else {
      if (entries.has(scopeKey)) entries.delete(scopeKey);
      entries.set(scopeKey, next);
      while (entries.size > maxScopes) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        const evicted = entries.get(oldestKey) || EMPTY_ATTACHMENTS;
        entries.delete(oldestKey);
        for (const item of evicted) {
          if (item?.previewUrl) revokePreviewUrl(item.previewUrl);
        }
        notify(oldestKey);
      }
    }
    notify(scopeKey);
    return entries.get(scopeKey) || EMPTY_ATTACHMENTS;
  }

  function remove(scopeKey, localId) {
    if (!scopeKey) return;
    set(scopeKey, (current) => {
      const target = current.find((item) => item.localId === localId);
      if (!target) return current;
      if (target.previewUrl) revokePreviewUrl(target.previewUrl);
      return current.filter((item) => item.localId !== localId);
    });
  }

  function clear(scopeKey) {
    if (!scopeKey) return;
    const current = entries.get(scopeKey);
    if (!current || current.length === 0) return;
    for (const item of current) {
      if (item?.previewUrl) revokePreviewUrl(item.previewUrl);
    }
    entries.delete(scopeKey);
    notify(scopeKey);
  }

  function subscribe(scopeKey, listener) {
    if (!scopeKey) return () => {};
    let subs = listeners.get(scopeKey);
    if (!subs) {
      subs = new Set();
      listeners.set(scopeKey, subs);
    }
    subs.add(listener);
    return () => {
      subs?.delete(listener);
      if (subs && subs.size === 0) listeners.delete(scopeKey);
    };
  }

  function reset() {
    const keys = [...entries.keys()];
    for (const list of entries.values()) {
      for (const item of list) {
        if (item?.previewUrl) revokePreviewUrl(item.previewUrl);
      }
    }
    entries.clear();
    for (const key of keys) notify(key);
  }

  return {
    get,
    set,
    remove,
    clear,
    subscribe,
    reset,
    size: () => entries.size,
  };
}

export const sessionDraftStore = createSessionDraftStore();
export const composerAttachmentStore = createAttachmentStore();
export const codexAttachmentStore = createAttachmentStore();

if (typeof globalThis !== "undefined" && typeof globalThis.addEventListener === "function") {
  globalThis.addEventListener("pagehide", () => {
    sessionDraftStore.flush();
  });
}
