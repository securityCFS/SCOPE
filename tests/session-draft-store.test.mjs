import assert from "node:assert/strict";
import test from "node:test";
import {
  SESSION_DRAFTS_STORAGE_KEY,
  codexDraftKey,
  createAttachmentStore,
  createSessionDraftStore,
} from "../lib/session-draft-store.js";

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      map.set(key, String(value));
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

test("session drafts isolate per session, survive switching, and persist across sessionStorage hydration", () => {
  const storage = createMemoryStorage();
  const storeA = createSessionDraftStore({ storage, persistDelayMs: 0 });

  const hitsA = [];
  const hitsB = [];
  const unsubA = storeA.subscribe("session-a", () => hitsA.push(storeA.get("session-a")));
  const unsubB = storeA.subscribe("session-b", () => hitsB.push(storeA.get("session-b")));

  storeA.set("session-a", "hello from A");
  storeA.set("session-b", "hello from B");

  assert.equal(storeA.get("session-a"), "hello from A");
  assert.equal(storeA.get("session-b"), "hello from B");
  assert.deepEqual(hitsA, ["hello from A"]);
  assert.deepEqual(hitsB, ["hello from B"]);

  // Unsubscribe simulates component unmount on session switch; drafts remain intact.
  unsubA();
  unsubB();
  assert.equal(storeA.get("session-a"), "hello from A");
  assert.equal(storeA.get("session-b"), "hello from B");

  // New store instance simulates page reload with sessionStorage hydration.
  const storeB = createSessionDraftStore({ storage, persistDelayMs: 0 });
  assert.equal(storeB.get("session-a"), "");
  const hydratedNotifications = [];
  storeB.subscribe("session-a", () => hydratedNotifications.push(storeB.get("session-a")));
  storeB.hydrate();
  assert.equal(storeB.get("session-a"), "hello from A");
  assert.equal(storeB.get("session-b"), "hello from B");
  assert.deepEqual(hydratedNotifications, ["hello from A"]);

  // Clearing a draft removes it from storage when all drafts are cleared.
  storeB.set("session-a", "");
  storeB.set("session-b", "");
  assert.equal(storage.getItem(SESSION_DRAFTS_STORAGE_KEY), null);
});

test("hydration never clobbers text typed before hydrate() runs", () => {
  const storage = createMemoryStorage();
  storage.setItem(
    SESSION_DRAFTS_STORAGE_KEY,
    JSON.stringify([
      ["session-a", "stale draft"],
      ["session-b", "saved draft b"],
    ]),
  );

  const store = createSessionDraftStore({ storage, persistDelayMs: 0 });
  store.set("session-a", "freshly typed");
  store.hydrate();

  assert.equal(store.get("session-a"), "freshly typed");
  assert.equal(store.get("session-b"), "saved draft b");
});

test("codexDraftKey stays stable across historical, app-server, and tmux lifecycle states", () => {
  const historical = {
    id: "history:devbox:019d-session",
    host: "devbox",
    pid: 0,
    rollout: { id: "019d-session" },
  };
  const appServer = {
    id: "app-server:devbox:019d-session",
    host: "devbox",
    pid: 12345,
    rollout: { id: "019d-session" },
  };
  const tmuxRestarted = {
    id: "devbox:99999",
    host: "devbox",
    pid: 99999,
    rollout: { id: "019d-session" },
  };

  assert.equal(codexDraftKey(historical), "codex:devbox:019d-session");
  assert.equal(codexDraftKey(appServer), "codex:devbox:019d-session");
  assert.equal(codexDraftKey(tmuxRestarted), "codex:devbox:019d-session");
  assert.equal(codexDraftKey(null), null);
});

test("attachment store preserves per-session attachments across switches and revokes on remove/clear/evict", () => {
  const revoked = [];
  const store = createAttachmentStore({
    maxScopes: 2,
    revokePreviewUrl: (url) => revoked.push(url),
  });

  store.set("host::s1", [{ localId: "a1", previewUrl: "blob:a1", status: "ready" }]);
  store.set("host::s2", [{ localId: "b1", previewUrl: "blob:b1", status: "uploading" }]);

  // Switching away and back retains both scopes without revoking preview URLs.
  assert.equal(store.get("host::s1").length, 1);
  assert.equal(store.get("host::s2").length, 1);
  assert.deepEqual(revoked, []);

  // Adding a third scope evicts the oldest scope (s1) and revokes its previewUrl.
  store.set("host::s3", [{ localId: "c1", previewUrl: "blob:c1", status: "ready" }]);
  assert.equal(store.get("host::s1").length, 0);
  assert.deepEqual(revoked, ["blob:a1"]);

  // Removing or clearing revokes previewUrl explicitly.
  store.remove("host::s2", "b1");
  assert.deepEqual(revoked, ["blob:a1", "blob:b1"]);
  store.clear("host::s3");
  assert.deepEqual(revoked, ["blob:a1", "blob:b1", "blob:c1"]);
});
