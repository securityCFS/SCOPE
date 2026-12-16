import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { apply, lastAssistantReply } from "./index.mjs";

test("takes the final assistant block", () => {
  const s = "[User]\nq1\n\n[Assistant]\na1\n\n[User]\nq2\n\n[Assistant]\nline1\n\nline2";
  assert.deepEqual(lastAssistantReply(s), { text: "line1\n\nline2", truncated: false });
});

test("no reply yet when the last block is the user prompt", () => {
  assert.equal(lastAssistantReply("[User]\nq1"), null);
  assert.equal(lastAssistantReply(""), null);
});

test("errors and codex labels", () => {
  assert.deepEqual(lastAssistantReply("[User]\nq\n\n[Error]\nboom"), { error: "boom" });
  assert.equal(lastAssistantReply("[User]\nq\n\n[Latest Assistant]\nok").text, "ok");
  assert.equal(lastAssistantReply("[Assistant]\n" + "x".repeat(1200)).truncated, true);
});

test("send action validates input and posts to /v1/send", async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(raw || "{}") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sent: true, id: "m1", from: "agent@example.com", to: "owner@example.org" }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const tmp = await mkdtemp(path.join(os.tmpdir(), "xmail-plugin-test-"));
  const tokenFile = path.join(tmp, "api-token");
  await writeFile(tokenFile, "tok-secret\n");
  const actions = new Map();
  let dispose = () => {};
  try {
    apply({
      config: { apiUrl: `http://127.0.0.1:${port}`, tokenFile, dispatch: "false" },
      host: {},
      action: (name, fn) => actions.set(name, fn),
      onDispose: (fn) => (dispose = fn),
    });
    const send = actions.get("send");
    assert.ok(send);
    await assert.rejects(() => send({ subject: "", text: "hi" }), /subject/);
    await assert.rejects(() => send({ subject: "hi", text: "" }), /text/);
    const out = await send({ subject: "Status", text: "All good" });
    assert.equal(out.sent, true);
    assert.equal(received.length, 1);
    assert.equal(received[0].url, "/v1/send");
    assert.equal(received[0].auth, "Bearer tok-secret");
    assert.deepEqual(received[0].body, { subject: "Status", text: "All good" });
  } finally {
    dispose();
    server.close();
    await rm(tmp, { recursive: true, force: true });
  }
});
