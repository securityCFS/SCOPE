import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { readJsonBody, jsonResponse } from "../bridge/http.mjs";
import {
  computeOccurrences,
  describeCron,
  nextCronTime,
  parseCronExpression,
  validateTimezone,
} from "../bridge/schedules/cron.mjs";
import { createScheduleService } from "../bridge/schedules/service.mjs";
import { scheduleRoutes } from "../bridge/schedules/routes.mjs";
import { createMcpHandler, MCP_TOOLS } from "../bridge/mcp/subagent-server.mjs";

const start = Date.parse("2026-01-01T00:00:00Z");
const minute = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const target = {
  host: "@local",
  cwd: "/workspace",
  provider: "codex",
  prompt: "Check status",
};
const interval = {
  title: "Monitor",
  target,
  scheduleType: "interval",
  intervalMinutes: 1,
  timezone: "UTC",
};
const cron = {
  title: "Report",
  target,
  scheduleType: "cron",
  cronExpr: "@daily",
  timezone: "UTC",
};
const single = {
  title: "Review",
  target,
  scheduleType: "once",
  runAt: iso(start + minute),
  timezone: "UTC",
};

async function setup(
  t,
  dispatchSchedule = async () => ({ sessionKey: "key", sessionId: "session" }),
) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "scope-schedules-"));
  let now = start;
  const options = { stateDir, dispatchSchedule, nowFn: () => now };
  const service = createScheduleService(options);
  await service.load();
  t.after(async () => {
    await service.stop();
    await rm(stateDir, { recursive: true, force: true });
  });
  return {
    service,
    options,
    set: (ms) => {
      now = ms;
    },
  };
}

test("cron lists, ranges, steps, names and Sunday aliases", () => {
  const { fields } = parseCronExpression(
    "0,20-30/5  */8  1,31 jan-mar mon-fri/2,7,0",
  );
  assert.deepEqual([...fields.minute], [0, 20, 25, 30]);
  assert.deepEqual([...fields.hour], [0, 8, 16]);
  assert.deepEqual([...fields.dom], [1, 31]);
  assert.deepEqual([...fields.month], [1, 2, 3]);
  assert.deepEqual([...fields.dow], [0, 1, 3, 5]);
  for (const [name, normalized] of Object.entries({
    hourly: "0 * * * *",
    daily: "0 9 * * *",
    midnight: "0 0 * * *",
    weekly: "0 9 * * 1",
    weekdays: "0 9 * * 1-5",
    monthly: "0 9 1 * *",
  }))
    assert.equal(parseCronExpression("@" + name).normalized, normalized);
});

test("invalid fields and invalid timezones are rejected", () => {
  for (const expr of [
    "",
    "@random",
    "1 2 3 4",
    "60 * * * *",
    "0 24 * * *",
    "0 0 0 * *",
    "* * * 13 *",
    "* * * * 8",
    "*/0 * * * *",
    "*/x * * * *",
    "1, * * * *",
    "* * * * FRI-MON",
    "1-2/2/2 * * * *",
    "* * * XYZ *",
    "0 0 * * MO",
  ])
    assert.throws(() => parseCronExpression(expr), /Cron/);
  assert.throws(() => validateTimezone("Bad/Zone"), /时区/);
  assert.equal(validateTimezone("Asia/Shanghai"), "Asia/Shanghai");
});

test("strict next minute, timezone, year rollover and Unix day OR semantics", () => {
  const fromMs = Date.parse("2025-12-31T23:59:59Z");
  assert.equal(nextCronTime("@daily", { fromMs }), start + 9 * 60 * minute);
  assert.equal(
    nextCronTime("@daily", { fromMs, timezone: "Asia/Shanghai" }),
    start + 60 * minute,
  );
  assert.equal(nextCronTime("0 0 1 JAN *", { fromMs }), start);
  assert.equal(nextCronTime("* * * * *", { fromMs: start }), start + minute);
  assert.equal(
    nextCronTime("0 0 31 * FRI", { fromMs: start }),
    start + 1440 * minute,
  );
  assert.equal(nextCronTime("0 0 31 FEB *", { fromMs: start }), null);
  assert.equal(
    nextCronTime("@weekly", { fromMs: start, maxLookaheadDays: 1 }),
    null,
  );
  assert.equal(
    nextCronTime("0 0 29 FEB *", { fromMs: start, maxLookaheadDays: 800 }),
    Date.parse("2028-02-29"),
  );
});

test("DST gaps skip nonexistent minutes and folds include both instants", () => {
  const timezone = "America/New_York";
  assert.equal(
    nextCronTime("30 2 * * *", {
      fromMs: Date.parse("2026-03-08T05:00Z"),
      timezone,
    }),
    Date.parse("2026-03-09T06:30Z"),
  );
  assert.deepEqual(
    computeOccurrences(
      { ...cron, cronExpr: "30 1 * * *", timezone },
      {
        startMs: Date.parse("2026-11-01T05:00Z"),
        endMs: Date.parse("2026-11-01T07:00Z"),
      },
    ),
    [Date.parse("2026-11-01T05:30Z"), Date.parse("2026-11-01T06:30Z")],
  );
});

test("inclusive window, interval alignment, result limits, and localized descriptions", () => {
  const window = { startMs: start + minute, endMs: start + 3 * minute };
  assert.deepEqual(computeOccurrences(single, window), [window.startMs]);
  assert.deepEqual(
    computeOccurrences({ ...interval, createdAt: iso(start + 123) }, window),
    [start + minute + 123, start + 2 * minute + 123],
  );
  assert.deepEqual(
    computeOccurrences(
      { ...cron, cronExpr: "* * * * *" },
      { ...window, limit: 2 },
    ),
    [window.startMs, start + 2 * minute],
  );
  assert.equal(describeCron("@daily"), "每天 09:00");
  assert.equal(describeCron("@weekdays"), "每个工作日 09:00");
  assert.equal(describeCron("*/30 * * * *"), "每 30 分钟");
  assert.equal(describeCron("0 10 * * MON"), "每周一 10:00");
  assert.equal(describeCron("@daily", "en"), "Daily at 09:00");
  assert.equal(describeCron("10,30 * * * *"), "10,30 * * * *");
});

test("create, tick, pause, manual run, partial patch, resume and remove", async (t) => {
  const { service, set } = await setup(t);
  const [one, daily, repeat] = await Promise.all([
    service.create(single),
    service.create({ ...cron, origin: { source: "agent" } }),
    service.create({ ...interval, category: "maintenance" }),
  ]);
  assert.match(one.id, /^sched-[0-9a-f]{8}$/);
  assert.equal(daily.category, "autonomous");
  assert.deepEqual(service.list().summary.byCategory, {
    scheduled: 1,
    autonomous: 1,
    maintenance: 1,
  });
  assert.equal(service.list({ host: "other" }).summary.total, 0);
  assert.deepEqual(await service.tick(), []);
  set(start + minute);
  await Promise.all([service.tick(), service.tick()]);
  assert.equal(service.listRuns().length, 2);
  const { schedule, runs } = service.get(one.id);
  assert.equal(schedule.enabled, false);
  assert.equal(schedule.status, "completed");
  assert.equal(schedule.stats.nextRunAt, null);
  assert.equal(schedule.stats.lastSessionId, "session");
  assert.equal(schedule.stats.successRuns, 1);
  assert.match(runs[0].id, /^srun-[0-9a-f]{8}$/);
  assert.equal(runs[0].status, "launched");
  assert.equal(
    service.get(repeat.id).schedule.stats.nextRunAt,
    iso(start + 2 * minute),
  );
  await service.pause(repeat.id);
  assert.equal(service.list({ includeDisabled: false }).summary.total, 1);
  set(start + 9 * 60 * minute);
  await service.tick();
  assert.equal(
    service.get(daily.id).schedule.stats.nextRunAt,
    iso(start + 33 * 60 * minute),
  );
  const manual = await service.runNow(repeat.id, { trigger: "mcp" });
  assert.equal(manual.trigger, "mcp");
  const updated = await service.update(repeat.id, {
    target: { model: "new" },
    intervalMinutes: 5,
  });
  assert.equal(updated.target.prompt, target.prompt);
  assert.equal(updated.stats.nextRunAt, null);
  assert.equal(updated.status, "paused");
  const resumed = await service.resume(repeat.id);
  assert.equal(resumed.stats.nextRunAt, iso(start + 545 * minute));
  await service.remove(repeat.id);
  assert.throws(() => service.get(repeat.id), { statusCode: 404 });
  assert.equal(service.listRuns({ scheduleId: repeat.id }).length, 0);
});

test("invalid input never changes stored schedule or dispatch target", async (t) => {
  const { service } = await setup(t);
  const s = await service.create(interval);
  for (const patch of [
    { title: " " },
    { description: "x".repeat(501) },
    { intervalMinutes: 0 },
    { intervalMinutes: 43201 },
    { enabled: 1 },
    { timezone: "invalid" },
    { category: "x" },
    { origin: { source: "x" } },
    { guardrails: { maxRunsPerDay: 201 } },
    { target: { cwd: "relative" } },
    { target: { host: "-option" } },
    { target: { prompt: "" } },
    { target: { provider: "other" } },
    { scheduleType: "once", runAt: "2026-02-30T00:00Z" },
    { scheduleType: "cron", cronExpr: "0 0 31 FEB *" },
  ])
    await assert.rejects(service.update(s.id, patch));
  assert.deepEqual(service.get(s.id).schedule, s);
});

test("daily budget uses local midnight, total budget persists across dates", async (t) => {
  const { service, set } = await setup(t);
  const s = await service.create({
    ...interval,
    timezone: "Asia/Shanghai",
    guardrails: { maxRunsPerDay: 1, maxTotalRuns: 2 },
  });
  for (const minutes of [1, 2, 960, 2400]) {
    set(start + minutes * minute);
    await service.tick();
  }
  const { schedule, runs } = service.get(s.id);
  assert.deepEqual(
    runs.map((r) => r.error),
    ["达到总执行次数上限", null, "达到每日预算上限", null],
  );
  assert.equal(schedule.stats.totalRuns, 2);
  assert.equal(schedule.stats.runsToday, 0);
  assert.equal(schedule.stats.runsTodayDate, "2026-01-03");
});

test("slow dispatch reserves durable next occurrence before launch and skips overlaps", async (t) => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { service, set, options } = await setup(t, () => {
    started.resolve();
    return finish.promise;
  });
  const s = await service.create(interval);
  set(start + minute);
  const pending = service.tick();
  await started.promise;
  const reloaded = createScheduleService(options);
  await reloaded.load();
  assert.equal(
    reloaded.get(s.id).schedule.stats.nextRunAt,
    iso(start + 2 * minute),
  );
  assert.equal(reloaded.listRuns()[0].status, "running");
  assert.deepEqual(await service.tick(), []);
  set(start + 2 * minute);
  await service.tick();
  assert.equal(
    service.listRuns()[0].error,
    "上一轮仍在执行中，按防重叠策略跳过",
  );
  finish.resolve({ completed: true, summary: "ok" });
  await pending;
  assert.equal(service.get(s.id).schedule.stats.lastStatus, "completed");
  assert.equal(service.get(s.id).schedule.stats.totalRuns, 1);
});

test("dispatch failure, atomic mode and reload", async (t) => {
  const { service, options } = await setup(t, async () => {
    throw new Error("offline");
  });
  const s = await service.create(interval);
  const run = await service.runNow(s.id);
  assert.equal(run.status, "failed");
  const file = path.join(options.stateDir, "schedules.json");
  assert.deepEqual(await readdir(options.stateDir), ["schedules.json"]);
  if (process.platform !== "win32")
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).runs, [run]);
  const restored = createScheduleService(options);
  await restored.load();
  assert.deepEqual(restored.get(s.id), service.get(s.id));
  const { stats } = restored.get(s.id).schedule;
  assert.equal(stats.failedRuns, 1);
  assert.equal(stats.lastError, "offline");
});

test("calendar merges history with future occurrences, filters, and preview", async (t) => {
  const { service, set } = await setup(t);
  const s = await service.create(interval);
  await service.create({ ...single, enabled: false });
  set(start + minute);
  await service.tick();
  const window = { startMs: start, endMs: start + 3 * minute };
  const { events, runs } = service.calendarWindow(window);
  assert.deepEqual(
    events.map((e) => e.at),
    [iso(start + 2 * minute), iso(window.endMs)],
  );
  assert.equal(events[0].scheduleId, s.id);
  assert.equal(runs.length, 1);
  assert.equal(
    service.calendarWindow({ ...window, host: "other" }).events.length,
    0,
  );
  assert.equal(
    service.calendarWindow({ ...window, category: "maintenance" }).runs.length,
    0,
  );
  assert.deepEqual(
    service.previewCron({ cronExpr: "@hourly", count: 2 }).nextRuns,
    [iso(start + 60 * minute), iso(start + 120 * minute)],
  );
});

test("REST API over loopback checks origins, tokens, response codes and change notifications", async (t) => {
  const { service } = await setup(t);
  let changes = 0;
  const origin = "http://localhost:5173";
  const handle = scheduleRoutes(service, {
    readJsonBody,
    jsonResponse,
    trustedOrigins: new Set([origin]),
    verifyToken: (token) => token === "valid",
    onChanged: () => changes++,
  });
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (!(await handle(request, response, url)))
      jsonResponse(response, 404, {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/schedules`;
  async function call(method, suffix, expected, body, headers = {}) {
    const res = await fetch(base + suffix, {
      method,
      headers,
      body: JSON.stringify(body),
    });
    const data = method === "HEAD" ? {} : await res.json();
    assert.equal(res.status, expected, JSON.stringify(data));
    return data;
  }
  const token = { "X-Scope-Subagent-Token": "valid" };
  await call("GET", "", 403, undefined, {
    ...token,
    origin: "https://untrusted.example",
  });
  await call("POST", "", 403, interval, {
    origin,
    "X-Scope-Subagent-Token": "bad",
  });
  await call("HEAD", "", 200);
  await call("POST", "/preview-cron", 400, { cronExpr: "bad" });
  const preview = await call(
    "POST",
    "/preview-cron",
    200,
    { cronExpr: "@daily" },
    token,
  );
  assert.equal(preview.nextRuns.length, 5);
  assert.equal(preview.valid, true);
  await call("POST", "", 400, { ...interval, intervalMinutes: 0 });
  const created = await call("POST", "", 201, interval, { origin });
  assert.equal(created.ok, true);
  const id = "/" + created.schedule.id;
  assert.equal(
    (await call("GET", "?category=scheduled", 200)).summary.active,
    1,
  );
  assert.deepEqual((await call("GET", id, 200)).schedule, created.schedule);
  assert.equal(
    (await call("PATCH", id, 200, { title: "Patched" }, { origin })).schedule
      .title,
    "Patched",
  );
  assert.equal(
    (await call("POST", id + "/pause", 200)).schedule.status,
    "paused",
  );
  assert.equal(
    (await call("GET", "?includeDisabled=0", 200)).schedules.length,
    0,
  );
  const launched = await call(
    "POST",
    id + "/run",
    202,
    { trigger: "mcp" },
    token,
  );
  assert.equal(launched.run.trigger, "mcp");
  assert.equal(launched.schedule.enabled, false);
  assert.equal(
    (await call("POST", id + "/resume", 200)).schedule.enabled,
    true,
  );
  const history = await call(
    "GET",
    "/runs?scheduleId=" + created.schedule.id + "&limit=1",
    200,
  );
  assert.deepEqual(history.runs, [launched.run]);
  const calendar = await call(
    "GET",
    "/calendar?start=" + iso(start) + "&end=" + (start + minute),
    200,
  );
  assert.equal(calendar.events.length, 1);
  assert.deepEqual(calendar.runs, history.runs);
  await call("GET", "/calendar?start=bad", 400);
  assert.deepEqual(await call("DELETE", id, 200), {
    ok: true,
    deleted: created.schedule.id,
  });
  await call("GET", id, 404);
  assert.equal(changes, 6);
});

test("overlap allow preserves newest session after out-of-order completion", async (t) => {
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers();
  let count = 0;
  const { service } = await setup(t, () => {
    if (++count === 1) {
      started.resolve();
      return finish.promise;
    }
    return { sessionId: "new" };
  });
  const s = await service.create({
    ...interval,
    guardrails: { overlapPolicy: "allow" },
  });
  const first = service.runNow(s.id);
  await started.promise;
  await service.runNow(s.id);
  finish.resolve({ sessionId: "old" });
  await first;
  const { stats } = service.get(s.id).schedule;
  assert.equal(stats.successRuns, 2);
  assert.equal(stats.lastSessionId, "new");
});

test("history retention caps skipped and launched records at 500 after reload", async (t) => {
  const { service, options } = await setup(t);
  const s = await service.create({
    ...interval,
    guardrails: { maxTotalRuns: 1 },
  });
  await service.runNow(s.id);
  await Promise.all(Array.from({ length: 500 }, () => service.runNow(s.id)));
  const restored = createScheduleService(options);
  await restored.load();
  assert.equal(restored.listRuns().length, 50);
  const { runs } = restored.get(s.id);
  assert.equal(runs.length, 500);
  assert.ok(runs.every((r) => r.status === "skipped"));
});

test("start is idempotent and stop clears the background timer", async (t) => {
  const { options } = await setup(t);
  const service = createScheduleService({ ...options, tickIntervalMs: 15000 });
  await service.load();
  let handle,
    starts = 0;
  t.mock.method(globalThis, "setInterval", (fn, ms) => {
    starts++;
    assert.equal(ms, 15000);
    handle = { unref: () => handle };
    return handle;
  });
  const clear = t.mock.method(globalThis, "clearInterval", () => {});
  service.start();
  service.start();
  assert.equal(starts, 1);
  await service.stop();
  assert.equal(clear.mock.calls[0].arguments[0], handle);
});

test("calendarWindow preserves historical runs when filtering by schedule status", async (t) => {
  const { service, set } = await setup(t);
  const active = await service.create(interval);
  const paused = await service.create({ ...interval, title: "Paused job" });
  set(start + minute);
  await service.tick();
  await service.pause(paused.id);

  const activeWindow = service.calendarWindow({
    startMs: start,
    endMs: start + 3 * minute,
    status: "active",
  });
  assert.equal(activeWindow.runs.length, 1);
  assert.equal(activeWindow.runs[0].scheduleId, active.id);

  const pausedWindow = service.calendarWindow({
    startMs: start,
    endMs: start + 3 * minute,
    status: "paused",
  });
  assert.equal(pausedWindow.runs.length, 1);
  assert.equal(pausedWindow.runs[0].scheduleId, paused.id);
});

test("MCP schedule tools expose schemas and round-trip CRUD + execution over HTTP", async (t) => {
  const toolNames = new Set(MCP_TOOLS.map((tool) => tool.name));
  for (const required of [
    "schedule_list",
    "schedule_create",
    "schedule_update",
    "schedule_pause",
    "schedule_resume",
    "schedule_run",
    "schedule_delete",
  ]) {
    assert.ok(toolNames.has(required), `missing MCP tool ${required}`);
  }

  const { service } = await setup(t);
  const token = "mcp-secret-token-123456";
  const handle = scheduleRoutes(service, {
    readJsonBody,
    jsonResponse,
    trustedOrigins: new Set(),
    verifyToken: (candidate) => candidate === token,
  });
  const server = createServer((req, res) => {
    void handle(req, res, new URL(req.url, "http://127.0.0.1")).then((done) => {
      if (!done) jsonResponse(res, 404, { error: "not found" });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const { port } = server.address();
  const mcp = createMcpHandler({
    bridgeUrl: `http://127.0.0.1:${port}`,
    env: {
      SCOPE_PARENT_HOST: "@local",
      SCOPE_PARENT_PROVIDER: "claude",
      SCOPE_PARENT_SESSION_ID: "parent-sess-42",
      SCOPE_PARENT_CWD: "/workspace",
    },
    tokenLoader: () => token,
  });

  async function callTool(name, args = {}) {
    const reply = await mcp({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    assert.notEqual(reply.result.isError, true, reply.result.content[0].text);
    return JSON.parse(reply.result.content[0].text);
  }

  const created = await callTool("schedule_create", {
    title: "Autonomous nightly check",
    scheduleType: "cron",
    cronExpr: "0 2 * * *",
    timezone: "UTC",
    prompt: "Audit build health",
    maxRunsPerDay: 4,
  });
  assert.equal(created.schedule.category, "autonomous");
  assert.equal(created.schedule.origin.source, "agent");
  assert.equal(created.schedule.origin.parentProvider, "claude");
  assert.equal(created.schedule.origin.parentSessionId, "parent-sess-42");
  assert.equal(created.schedule.target.provider, "claude");
  assert.equal(created.schedule.target.cwd, "/workspace");

  const id = created.schedule.id;
  const listed = await callTool("schedule_list", { category: "autonomous" });
  assert.equal(listed.schedules.length, 1);

  const updated = await callTool("schedule_update", {
    scheduleId: id,
    title: "Updated nightly check",
    maxRunsPerDay: 8,
  });
  assert.equal(updated.schedule.title, "Updated nightly check");
  assert.equal(updated.schedule.guardrails.maxRunsPerDay, 8);

  const paused = await callTool("schedule_pause", { scheduleId: id });
  assert.equal(paused.schedule.status, "paused");

  const resumed = await callTool("schedule_resume", { scheduleId: id });
  assert.equal(resumed.schedule.status, "active");

  const triggered = await callTool("schedule_run", { scheduleId: id });
  assert.equal(triggered.run.trigger, "mcp");
  assert.equal(triggered.run.status, "launched");

  const deleted = await callTool("schedule_delete", { scheduleId: id });
  assert.equal(deleted.deleted, id);

  const afterDelete = await callTool("schedule_list");
  assert.equal(afterDelete.schedules.length, 0);
});
