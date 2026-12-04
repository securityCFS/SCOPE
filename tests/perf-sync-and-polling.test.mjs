import assert from "node:assert/strict";
import test from "node:test";

import {
  applySnapshotSync,
  createIncrementalSnapshotStore,
} from "../lib/incremental-snapshot.js";
import { workbenchRoutes } from "../bridge/workbench/routes.mjs";
import { cliConversationRoutes } from "../bridge/providers/conversation-routes.mjs";

function makeSnapshot(sessionCount = 200) {
  const sessionsA = Array.from({ length: sessionCount }, (_, idx) => ({
    id: `sess-a-${idx}`,
    cwd: "/workspace/a",
    startedAt: "2026-12-01T00:00:00.000Z",
    mtimeMs: 1_000 + idx,
    lastEventAt: "2026-12-01T00:00:01.000Z",
    lastUser: `prompt-${idx}`,
    lastAssistant: `reply-${idx} ` + "x".repeat(400),
    lastAction: "idle",
    userMessages: [],
    assistantMessages: [],
    launches: [],
    turnState: "idle",
  }));
  const sessionsB = Array.from({ length: 100 }, (_, idx) => ({
    id: `sess-b-${idx}`,
    cwd: "/workspace/b",
    startedAt: "2026-12-01T00:00:00.000Z",
    mtimeMs: 2_000 + idx,
    lastEventAt: "2026-12-01T00:00:02.000Z",
    lastUser: `b-prompt-${idx}`,
    lastAssistant: `b-reply-${idx} ` + "y".repeat(400),
    lastAction: "idle",
    userMessages: [],
    assistantMessages: [],
    launches: [],
    turnState: "idle",
  }));
  return {
    generatedAt: "2026-12-04T00:00:00.000Z",
    scanning: false,
    sshConfig: "config",
    hosts: [
      {
        alias: "host-a",
        hostname: "host-a",
        reachable: true,
        inventoryUpdatedAt: "2026-12-04T00:00:00.000Z",
        processes: [],
        sessions: sessionsA,
        agents: [],
        panes: [],
        gpus: [],
      },
      {
        alias: "host-b",
        hostname: "host-b",
        reachable: false,
        inventoryUpdatedAt: "2026-12-04T00:00:00.000Z",
        processes: [],
        sessions: sessionsB,
        agents: [],
        panes: [],
        gpus: [],
      },
    ],
    summary: { hosts: 2, online: 1, codex: 0, tmux: 0, attention: 0 },
    management: { sessions: {}, resourcePolicy: {} },
    appServer: { sessions: [] },
    gpuUsage: { updatedAt: null, retentionHours: 168, episodes: [] },
    submissionTracker: {
      scannedAt: null,
      scanning: false,
      items: [],
      calls: [],
      launches: [],
      alerts: [],
      hosts: [],
      error: null,
    },
  };
}

test("per-session overviewDelta emits only changed sessions and keeps untouched host references", () => {
  const store = createIncrementalSnapshotStore({ epoch: "perf-1" });
  const first = makeSnapshot(200);
  store.publish(first);
  const cached = applySnapshotSync(null, store.read());

  const second = structuredClone(first);
  second.generatedAt = "2026-12-04T00:00:15.000Z";
  second.hosts[0].sessions[42].lastAction = "running pytest";
  second.hosts[0].sessions[42].lastEventAt = "2026-12-04T00:00:15.000Z";
  store.publish(second);

  const delta = store.read({ clientEpoch: "perf-1", since: 1, fieldDeltas: true });
  assert.equal(delta.reset, false);
  const deltaJson = JSON.stringify(delta);
  assert.ok(
    deltaJson.length < 3_000,
    `expected compact per-session delta (<3KB), got ${deltaJson.length} bytes`,
  );
  assert.equal(delta.overviewPatches[0].hosts.changes.length, 1);
  assert.equal(
    delta.overviewPatches[0].hosts.changes[0].sessionChanges.upserts.length,
    1,
  );

  const merged = applySnapshotSync(cached, delta);
  assert.deepEqual(merged, applySnapshotSync(null, store.read()));
  // Unchanged host-b must retain exact object identity (no cloning of offline caches).
  assert.equal(merged.hosts[1], cached.hosts[1]);
});

test("non-session delta skips session cloning across all hosts", () => {
  const store = createIncrementalSnapshotStore({ epoch: "perf-2" });
  const first = makeSnapshot(50);
  store.publish(first);
  const cached = applySnapshotSync(null, store.read());

  const second = structuredClone(first);
  second.generatedAt = "2026-12-04T00:00:30.000Z";
  second.hosts[0].inventoryUpdatedAt = "2026-12-04T00:00:30.000Z";
  store.publish(second);

  const delta = store.read({ clientEpoch: "perf-2", since: 1, fieldDeltas: true });
  const merged = applySnapshotSync(cached, delta);
  assert.equal(merged.hosts[0].sessions, cached.hosts[0].sessions);
  assert.equal(merged.hosts[1], cached.hosts[1]);
});

test("per-session delta still guards against remote history regression", () => {
  const store = createIncrementalSnapshotStore({ epoch: "perf-3" });
  const first = makeSnapshot(5);
  first.hosts[0].sessions[0].lastEventAt = "2026-12-04T12:00:00.000Z";
  first.hosts[0].sessions[0].lastAssistant = "newer content";
  store.publish(first);
  const cached = applySnapshotSync(null, store.read());

  const regressed = structuredClone(first);
  regressed.generatedAt = "2026-12-04T12:01:00.000Z";
  regressed.hosts[0].sessions[0].lastEventAt = "2026-12-03T00:00:00.000Z";
  regressed.hosts[0].sessions[0].lastAssistant = "older content";
  store.publish(regressed);

  const delta = store.read({ clientEpoch: "perf-3", since: 1, fieldDeltas: true });
  const merged = applySnapshotSync(cached, delta);
  assert.equal(merged.hosts[0].sessions[0].lastAssistant, "newer content");
  assert.equal(merged.hosts[0].sessions[0].cacheRecovery, "remote-history-regressed");
});

function createMockResponse() {
  const headers = new Map();
  return {
    status: 0,
    body: null,
    headers,
    setHeader(k, v) {
      headers.set(k.toLowerCase(), v);
    },
    writeHead(status) {
      this.status = status;
    },
    end(payload) {
      this.body = payload ?? null;
    },
  };
}

test("GET /api/workbench and GET /api/cli-conversations support ETag 304", async () => {
  let wbVersion = 1;
  const wbHandler = workbenchRoutes(
    { state: () => ({ tasks: [], version: wbVersion }) },
    {
      readJsonBody: async () => ({}),
      jsonResponse: (res, status, data) => {
        res.status = status;
        res.body = data;
      },
    },
  );
  const wbUrl = new URL("http://127.0.0.1:4815/api/workbench");
  const res1 = createMockResponse();
  await wbHandler({ method: "GET", headers: {} }, res1, wbUrl);
  assert.equal(res1.status, 200);
  const etag1 = res1.headers.get("etag");
  assert.ok(etag1);

  const res2 = createMockResponse();
  await wbHandler(
    { method: "GET", headers: { "if-none-match": etag1 } },
    res2,
    wbUrl,
  );
  assert.equal(res2.status, 304);

  wbVersion = 2;
  const res3 = createMockResponse();
  await wbHandler(
    { method: "GET", headers: { "if-none-match": etag1 } },
    res3,
    wbUrl,
  );
  assert.equal(res3.status, 200);
  assert.notEqual(res3.headers.get("etag"), etag1);

  let entries = [{ key: "k1", status: "completed" }];
  const cliHandler = cliConversationRoutes(
    { entries: () => entries, read: async () => null },
    {
      readJsonBody: async () => ({}),
      jsonResponse: (res, status, data) => {
        res.status = status;
        res.body = data;
      },
    },
  );
  const cliUrl = new URL("http://127.0.0.1:4815/api/cli-conversations");
  const c1 = createMockResponse();
  await cliHandler({ method: "GET", headers: {} }, c1, cliUrl);
  assert.equal(c1.status, 200);
  const cliEtag = c1.headers.get("etag");
  assert.ok(cliEtag);

  const c2 = createMockResponse();
  await cliHandler(
    { method: "GET", headers: { "if-none-match": cliEtag } },
    c2,
    cliUrl,
  );
  assert.equal(c2.status, 304);

  entries = [{ key: "k1", status: "running" }];
  const c3 = createMockResponse();
  await cliHandler(
    { method: "GET", headers: { "if-none-match": cliEtag } },
    c3,
    cliUrl,
  );
  assert.equal(c3.status, 200);
});
