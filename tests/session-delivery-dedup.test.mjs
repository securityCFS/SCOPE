import assert from "node:assert/strict";
import test from "node:test";
import { sessionDeliveryRoutes } from "../bridge/routes/session-delivery.mjs";

function makeRequest(body) {
  return { method: "POST", _body: body };
}

function makeResponse() {
  return { status: 0, payload: null };
}

test("POST /api/session/instruct deduplicates concurrent and repeated app-server deliveryId requests", async () => {
  let startCalls = 0;
  let steerCalls = 0;
  let enqueueCalls = 0;
  let sessionStatus = "idle";

  const appServerManager = {
    sessionRecords: () => [
      { host: "gpu-a", sessionId: "sess-1", status: sessionStatus },
    ],
    isConnected: (host, sessionId) => host === "gpu-a" && sessionId === "sess-1",
    async startTurn() {
      startCalls += 1;
      sessionStatus = "working";
      await new Promise((r) => setTimeout(r, 25));
      return { ok: true };
    },
    async steerTurn() {
      steerCalls += 1;
      return { ok: true };
    },
    enqueueTurn() {
      enqueueCalls += 1;
      return { id: "q-1" };
    },
  };

  const handler = sessionDeliveryRoutes(() => ({
    ATTACHMENT_TTL_MS: 60_000,
    appServerManager,
    auditLifecycle: () => {},
    cancelTmuxCapacityRecovery: () => {},
    findAgent: () => ({ host: "gpu-a", rollout: { id: "sess-1" }, pane: null }),
    getManagementState: () => ({ sessions: {} }),
    getSnapshot: () => ({ hosts: [] }),
    jsonResponse: (res, status, payload) => {
      res.status = status;
      res.payload = payload;
    },
    localCodex: { host: () => null },
    notifyClients: () => {},
    persistManagementState: async () => {},
    readJsonBody: async (req) => req._body,
    recoverHostAppServerSessions: async () => ({ ok: true }),
    renderResourcePrompt: () => "",
    resolveUploadedAttachments: () => [],
    sendTmuxText: async () => ({}),
    sessionKey: (h, id) => `${h}:${id}`,
    setManagementState: () => {},
    shellQuote: (s) => s,
    storeUploadedAttachment: () => {},
    streamAttachmentToHost: async () => ({}),
  }));

  const url = new URL("http://127.0.0.1:4815/api/session/instruct");
  const deliveryId = "12345678-1234-4123-8123-123456789abc";
  const r1 = makeResponse();
  const r2 = makeResponse();
  await Promise.all([
    handler(
      makeRequest({
        host: "gpu-a",
        sessionId: "sess-1",
        prompt: "run eval",
        deliveryId,
      }),
      r1,
      url,
    ),
    handler(
      makeRequest({
        host: "gpu-a",
        sessionId: "sess-1",
        prompt: "run eval",
        deliveryId,
      }),
      r2,
      url,
    ),
  ]);

  assert.equal(startCalls, 1);
  assert.equal(steerCalls, 0);
  assert.equal(enqueueCalls, 0);
  assert.equal(r1.status, 202);
  assert.equal(r2.status, 202);
  assert.equal(r2.payload.deduplicated, true);

  // Subsequent retry after completion with same deliveryId also deduplicates instead of steering/queueing!
  const r3 = makeResponse();
  await handler(
    makeRequest({
      host: "gpu-a",
      sessionId: "sess-1",
      prompt: "run eval",
      deliveryId,
      deliveryMode: "queue",
    }),
    r3,
    url,
  );
  assert.equal(startCalls, 1);
  assert.equal(steerCalls, 0);
  assert.equal(enqueueCalls, 0);
  assert.equal(r3.status, 202);
  assert.equal(r3.payload.deduplicated, true);
});
