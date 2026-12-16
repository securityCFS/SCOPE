import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { apply, extractReply, countLiveHostSessions } from "./index.mjs";

test("extractReply prefers Protocol v3 lastAssistantText and falls back to summary", () => {
  assert.deepEqual(extractReply({ lastAssistantText: "Full v3 answer", summary: "[Assistant]\nShort" }), {
    text: "Full v3 answer",
    source: "lastAssistantText",
  });
  assert.deepEqual(extractReply({ summary: "[User]\nhi\n\n[Latest Assistant]\nhello" }), {
    text: "hello",
    source: "summary",
  });
});

test("countLiveHostSessions counts only active sessions on matching host", () => {
  const count = countLiveHostSessions(
    [
      { host: "@local", status: "working" },
      { host: "@local", status: "running" },
      { host: "@local", status: "idle" },
      { host: "gpu-1", status: "working" },
    ],
    "@local",
  );
  assert.equal(count, 2);
});

test("plugin enforces maxActiveSessions and uses sessions.send for followups", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "scope-feishu-plugin-"));
  const tokenFile = path.join(tmpDir, "api-token");
  await writeFile(tokenFile, "unit-test-token\n", "utf8");

  const claimedBodies = [];
  const boundSessions = [];
  const tasks = [
    { id: "t_1", kind: "dev_task", status: "pending", prompt: "do work", host: "@local", provider: "codex", cwd: "~/repo", target_session_key: "" },
    { id: "t_2", kind: "followup", status: "pending", prompt: "follow up", host: "@local", provider: "codex", cwd: "~/repo", target_session_key: "codex:@local:s1" },
  ];

  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer unit-test-token");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    res.setHeader("content-type", "application/json");
    if (req.url.startsWith("/v1/tasks?status=claimed")) {
      res.end(JSON.stringify({ tasks: [] }));
      return;
    }
    if (req.url.startsWith("/v1/tasks?status=pending")) {
      res.end(JSON.stringify({ tasks }));
      return;
    }
    if (req.url.endsWith("/claim")) {
      claimedBodies.push(body);
      const id = req.url.split("/")[3];
      const task = tasks.find((t) => t.id === id);
      res.end(JSON.stringify({ claimed: true, task }));
      return;
    }
    if (req.url.endsWith("/session")) {
      boundSessions.push(body);
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/v1/health") {
      res.end(JSON.stringify({ ok: true, app_id: "cli_test", feishu_secret_configured: true, ws: { connected: true }, counts: { pending_tasks: 0 } }));
      return;
    }
    res.end(JSON.stringify({ sessions: [], quota: { active: 1, max: 2, remaining: 1 }, tasks: [], meetings: [] }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  const actions = new Map();
  const spawned = [];
  const sent = [];
  let disposedFn = null;
  const ctx = {
    config: {
      apiUrl: `http://127.0.0.1:${port}`,
      tokenFile,
      dispatch: "false",
      maxActiveSessions: "2",
      countAllHostSessions: "true",
      allowCodex: "true",
    },
    host: {
      sessions: {
        list: async () => [{ host: "@local", status: "working" }],
        read: async () => ({ status: "idle", lastAssistantText: "old reply" }),
        spawn: async (req) => {
          spawned.push(req);
          return { key: "codex:@local:s_new" };
        },
        send: async (req) => {
          sent.push(req);
          return { ok: true };
        },
      },
      events: { publishPanel: () => {} },
    },
    action: (id, fn) => actions.set(id, fn),
    onDispose: (fn) => {
      disposedFn = fn;
    },
  };

  try {
    apply(ctx);
    const out = await actions.get("dispatch-now")();
    // dispatch is false in config so tick() only collects; verify panel-state & health work
    assert.deepEqual(out.dispatched, []);
    const panel = await actions.get("panel-state")();
    assert.ok(panel.badges.some((b) => b.label.includes("Session 配额")));

    // Re-apply with dispatch enabled and run dispatch-now
    disposedFn?.();
    actions.clear();
    ctx.config.dispatch = "true";
    apply(ctx);
    const out2 = await actions.get("dispatch-now")();
    assert.equal(out2.dispatched.length, 2);
    assert.equal(spawned.length, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].key, "codex:@local:s1");
    assert.equal(claimedBodies[0].max_active_sessions, 2);
    assert.equal(claimedBodies[0].external_active_count, 1);
    assert.equal(boundSessions[0].session_key, "codex:@local:s_new");
  } finally {
    disposedFn?.();
    server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
