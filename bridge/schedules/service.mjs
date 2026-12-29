import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { LOCAL_HOST, workingDirectory } from "../../lib/execution-host.js";
import {
  computeOccurrences,
  describeCron,
  nextCronTime,
  parseCronExpression,
  validateTimezone,
} from "./cron.mjs";

const categories = ["scheduled", "autonomous", "maintenance"];
const providers = ["codex", "claude", "antigravity"];
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const idFor = (prefix) => prefix + "-" + randomBytes(4).toString("hex");
const iso = (ms) => new Date(ms).toISOString();
const dateFormats = new Map();

function today(ms, timezone) {
  if (!dateFormats.has(timezone)) {
    if (dateFormats.size >= 128) dateFormats.clear();
    dateFormats.set(
      timezone,
      new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }),
    );
  }
  return dateFormats.get(timezone).format(ms);
}

function check(value, name) {
  if (!value) throw new Error(`${name} 格式无效`);
}
function object(value, name) {
  check(value && typeof value === "object" && !Array.isArray(value), name);
  return value;
}
function text(value, name, max = 500, required = false) {
  check(
    typeof value === "string" &&
      value.length <= max &&
      !value.includes("\0") &&
      (!required || value.trim()),
    name,
  );
  return value.trim();
}
function choice(value, name, options) {
  check(options.includes(value), name);
  return value;
}
function integer(value, name, min, max = Number.MAX_SAFE_INTEGER) {
  check(Number.isSafeInteger(value) && value >= min && value <= max, name);
  return value;
}

function configuration(input, previous) {
  object(input, "schedule");
  const value = { ...previous, ...input };
  const target = {
    ...previous?.target,
    ...object(input.target === undefined ? {} : input.target, "target"),
  };
  const origin = {
    ...previous?.origin,
    ...object(input.origin === undefined ? {} : input.origin, "origin"),
  };
  const limits = {
    ...previous?.guardrails,
    ...object(
      input.guardrails === undefined ? {} : input.guardrails,
      "guardrails",
    ),
  };
  const host = text(target.host ?? LOCAL_HOST, "host", 200, true);
  check(
    host === LOCAL_HOST || /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(host),
    "host",
  );
  const source = choice(origin.source ?? "user", "source", ["user", "agent"]);
  const scheduleType = choice(value.scheduleType, "scheduleType", [
    "once",
    "interval",
    "cron",
  ]);
  let runAt = null,
    intervalMinutes = null,
    cronExpr = null;
  if (scheduleType === "once") {
    check(
      typeof value.runAt === "string" &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i.test(
          value.runAt,
        ) &&
        Number.isFinite(Date.parse(value.runAt)) &&
        iso(Date.parse(value.runAt.slice(0, 10))).startsWith(
          value.runAt.slice(0, 10),
        ),
      "runAt",
    );
    runAt = iso(Date.parse(value.runAt));
  } else if (scheduleType === "interval") {
    intervalMinutes = integer(
      value.intervalMinutes,
      "intervalMinutes",
      1,
      43200,
    );
  } else {
    cronExpr = parseCronExpression(value.cronExpr).normalized;
  }
  const enabled = value.enabled === undefined ? true : value.enabled;
  check(typeof enabled === "boolean", "enabled");
  return {
    title: text(value.title, "title", 120, true),
    description: text(value.description ?? "", "description"),
    category: choice(
      value.category || (source === "agent" ? "autonomous" : "scheduled"),
      "category",
      categories,
    ),
    scheduleType,
    runAt,
    intervalMinutes,
    cronExpr,
    timezone: validateTimezone(value.timezone ?? localZone),
    enabled,
    target: {
      host,
      cwd: workingDirectory(host, target.cwd),
      provider: choice(target.provider ?? "codex", "provider", providers),
      model: text(target.model ?? "", "model"),
      effort: text(target.effort ?? "", "effort"),
      permissionMode: text(target.permissionMode ?? "", "permissionMode"),
      agyProfile: text(target.agyProfile ?? "", "agyProfile"),
      codexProfile: text(target.codexProfile ?? "", "codexProfile"),
      prompt: text(target.prompt, "prompt", 16000, true),
    },
    origin: {
      source,
      parentKey: text(origin.parentKey ?? "", "parentKey", 4096),
      parentSessionId: text(origin.parentSessionId ?? "", "parentSessionId"),
      parentProvider: text(origin.parentProvider ?? "", "parentProvider"),
    },
    guardrails: {
      maxRunsPerDay: integer(
        limits.maxRunsPerDay ?? 24,
        "maxRunsPerDay",
        0,
        200,
      ),
      maxTotalRuns: integer(limits.maxTotalRuns ?? 0, "maxTotalRuns", 0),
      overlapPolicy: choice(limits.overlapPolicy ?? "skip", "overlapPolicy", [
        "skip",
        "allow",
      ]),
    },
  };
}

function rollover(s, now) {
  const date = today(now, s.timezone);
  if (s.stats.runsTodayDate !== date) {
    s.stats.runsTodayDate = date;
    s.stats.runsToday = 0;
  }
}

function advance(s, now, fired = false) {
  let next = null;
  if (s.enabled) {
    if (s.scheduleType === "once") {
      if (!fired && Date.parse(s.runAt) >= now) next = Date.parse(s.runAt);
    } else if (s.scheduleType === "interval") {
      const step = s.intervalMinutes * 60_000;
      const base = fired ? Date.parse(s.stats.nextRunAt) : now;
      next = base + (Math.floor((now - base) / step) + 1) * step;
    } else {
      // A leap-day schedule can have an eight-year gap across a century.
      next = nextCronTime(s.cronExpr, {
        fromMs: now,
        timezone: s.timezone,
        maxLookaheadDays: 366 * 8,
      });
      check(next !== null, "Cron 日期");
    }
  }
  s.stats.nextRunAt = next === null ? null : iso(next);
  s.status = !s.enabled ? "paused" : next === null ? "completed" : "active";
  s.enabled = s.status === "active";
  s.updatedAt = iso(now);
}

function find(state, id) {
  const result = state.schedules.find((s) => s.id === id);
  if (!result)
    throw Object.assign(new Error("计划不存在"), { statusCode: 404 });
  return result;
}

function due(s, now) {
  return (
    s.enabled &&
    s.status === "active" &&
    s.stats.nextRunAt &&
    Date.parse(s.stats.nextRunAt) <= now
  );
}

export function createScheduleService({
  stateDir,
  dispatchSchedule,
  verifyToken,
  tickIntervalMs = 15_000,
  nowFn = Date.now,
}) {
  const file = path.join(stateDir, "schedules.json");
  let state = { schedules: [], runs: [] };
  let timer, loading;
  let tail = Promise.resolve();
  let pending = [];

  function load() {
    return (loading ??= (async () => {
      try {
        const data = JSON.parse(await readFile(file, "utf8"));
        check(
          Array.isArray(data.schedules) && Array.isArray(data.runs),
          "schedules.json",
        );
        state = { schedules: data.schedules, runs: data.runs.slice(0, 500) };
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    })());
  }

  // Batch concurrent changes in order. Publish and dispatch only after atomic commit.
  async function flush() {
    const batch = pending;
    pending = [];
    try {
      await load();
      const draft = structuredClone(state);
      const results = [];
      for (const job of batch) {
        try {
          results.push([job, structuredClone(job.change(draft))]);
        } catch (error) {
          job.reject(error);
        }
      }
      if (!results.length) return;
      await mkdir(stateDir, { recursive: true });
      const temp = file + "." + randomBytes(8).toString("hex") + ".tmp";
      try {
        await writeFile(temp, JSON.stringify(draft), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(temp, file);
      } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
      }
      state = draft;
      for (const [job, result] of results) job.resolve(result);
    } catch (error) {
      for (const job of batch) job.reject(error);
    }
  }

  function change(fn) {
    return new Promise((resolve, reject) => {
      pending.push({ change: fn, resolve, reject });
      if (pending.length === 1) tail = tail.then(flush);
    });
  }

  function create(input) {
    return change((draft) => {
      const now = nowFn();
      const config = configuration(input);
      const s = {
        id: idFor("sched"),
        ...config,
        stats: {
          totalRuns: 0,
          successRuns: 0,
          failedRuns: 0,
          runsToday: 0,
          runsTodayDate: today(now, config.timezone),
          lastRunAt: null,
          lastStatus: null,
          lastSessionKey: null,
          lastSessionId: null,
          lastError: null,
          nextRunAt: null,
        },
        createdAt: iso(now),
      };
      advance(s, now);
      draft.schedules.push(s);
      return s;
    });
  }

  function update(id, patch) {
    return change((draft) => {
      const previous = find(draft, id);
      const s = {
        ...structuredClone(previous),
        ...configuration(patch, previous),
      };
      const now = nowFn();
      rollover(s, now);
      advance(s, now);
      draft.schedules[draft.schedules.indexOf(previous)] = s;
      return s;
    });
  }

  function remove(id) {
    return change((draft) => {
      find(draft, id);
      draft.schedules = draft.schedules.filter((s) => s.id !== id);
      draft.runs = draft.runs.filter((r) => r.scheduleId !== id);
      return id;
    });
  }

  function list({ category, status, host, includeDisabled = true } = {}) {
    const schedules = structuredClone(
      state.schedules.filter(
        (s) =>
          (!category || s.category === category) &&
          (!status || s.status === status) &&
          (!host || s.target.host === host) &&
          (includeDisabled || s.enabled),
      ),
    );
    const summary = {
      total: schedules.length,
      active: 0,
      paused: 0,
      completed: 0,
      error: 0,
      byCategory: { scheduled: 0, autonomous: 0, maintenance: 0 },
      runsToday: 0,
    };
    const now = nowFn();
    for (const s of schedules) {
      rollover(s, now);
      summary[s.status]++;
      summary.byCategory[s.category]++;
      summary.runsToday += s.stats.runsToday;
    }
    return { schedules, summary };
  }

  function get(id) {
    const schedule = structuredClone(find(state, id));
    rollover(schedule, nowFn());
    return { schedule, runs: listRuns({ scheduleId: id, limit: 500 }) };
  }

  function listRuns({ scheduleId, category, limit = 50 } = {}) {
    integer(limit, "limit", 0);
    return structuredClone(
      state.runs
        .filter(
          (r) =>
            (!scheduleId || r.scheduleId === scheduleId) &&
            (!category || r.category === category),
        )
        .slice(0, limit),
    );
  }

  // Keep long dispatches visible to the overlap guard even if history rotates.
  const inFlight = new Set();
  function reserve(draft, id, trigger, force) {
    const now = nowFn();
    const s = find(draft, id);
    if (trigger === "timer") {
      if (!due(s, now)) return null;
      advance(s, now, true);
    }
    rollover(s, now);
    const { stats, guardrails: limits, target } = s;
    const overlaps = (r) =>
      r.scheduleId === id &&
      r.status === "running" &&
      now - Date.parse(r.startedAt) < 6 * 3600_000;
    let error = null;
    if (limits.maxRunsPerDay && stats.runsToday >= limits.maxRunsPerDay)
      error = "达到每日预算上限";
    else if (limits.maxTotalRuns && stats.totalRuns >= limits.maxTotalRuns)
      error = "达到总执行次数上限";
    else if (
      !force &&
      limits.overlapPolicy === "skip" &&
      (draft.runs.some(overlaps) || [...inFlight].some(overlaps))
    )
      error = "上一轮仍在执行中，按防重叠策略跳过";

    const run = {
      id: idFor("srun"),
      scheduleId: id,
      scheduleTitle: s.title,
      category: s.category,
      trigger,
      startedAt: iso(now),
      finishedAt: error ? iso(now) : null,
      status: error ? "skipped" : "running",
      host: target.host,
      cwd: target.cwd,
      provider: target.provider,
      sessionKey: null,
      sessionId: null,
      error,
      summary: null,
    };
    draft.runs.unshift(run);
    if (draft.runs.length > 500) draft.runs.length = 500;
    if (!error) {
      stats.totalRuns++;
      stats.runsToday++;
      stats.lastRunAt = run.startedAt;
      stats.lastStatus = "running";
      stats.lastError = stats.lastSessionKey = stats.lastSessionId = null;
    }
    s.updatedAt = run.startedAt;
    return { schedule: s, run };
  }

  async function execute(id, trigger, force = false) {
    const reserved = await change((draft) =>
      reserve(draft, id, trigger, force),
    );
    if (!reserved || reserved.run.status === "skipped") return reserved?.run;
    const { schedule, run } = reserved;
    inFlight.add(run);
    try {
      const result = await dispatchSchedule(schedule, structuredClone(run));
      run.status = result?.completed === true ? "completed" : "launched";
      run.sessionKey = result?.sessionKey ?? null;
      run.sessionId = result?.sessionId ?? null;
      run.summary = result?.summary ?? null;
    } catch (error) {
      run.status = "failed";
      run.error = error?.message ?? String(error);
    } finally {
      inFlight.delete(run);
    }
    run.finishedAt = iso(nowFn());
    return change((draft) => {
      const s = draft.schedules.find((item) => item.id === id);
      if (!s) return run;
      const record = draft.runs.find((r) => r.id === run.id);
      if (record) Object.assign(record, run);
      const { stats } = s;
      if (run.status === "failed") stats.failedRuns++;
      else stats.successRuns++;
      // Overlapping launches can settle in reverse order.
      const latest = draft.runs.find(
        (r) => r.scheduleId === id && r.status !== "skipped",
      );
      if (
        latest?.id === run.id ||
        (!latest && stats.lastRunAt === run.startedAt)
      ) {
        stats.lastStatus = run.status;
        stats.lastError = run.error;
        stats.lastSessionKey = run.sessionKey;
        stats.lastSessionId = run.sessionId;
      }
      s.updatedAt = run.finishedAt;
      return run;
    });
  }

  async function runNow(id, { trigger = "manual", force = false } = {}) {
    choice(trigger, "trigger", ["manual", "mcp"]);
    return execute(id, trigger, force === true);
  }

  async function tick() {
    await load();
    const now = nowFn();
    return Promise.all(
      state.schedules
        .filter((s) => due(s, now))
        .map((s) => execute(s.id, "timer")),
    );
  }

  function start() {
    timer ??= setInterval(() => {
      void tick().catch((error) =>
        console.error("Schedule tick failed", error),
      );
    }, tickIntervalMs).unref();
  }
  function stop() {
    clearInterval(timer);
    timer = undefined;
    return tail;
  }

  function calendarWindow({ startMs, endMs, category, status, host }) {
    check(
      Number.isFinite(startMs) && Number.isFinite(endMs) && startMs <= endMs,
      "时间范围",
    );
    const start = iso(startMs),
      end = iso(endMs);
    const { schedules, summary } = list({ category, status, host });
    const now = nowFn();
    const events = [];
    for (const s of schedules) {
      if (!s.enabled || s.status !== "active") continue;
      const from = Math.max(startMs, now, Date.parse(s.stats.nextRunAt));
      for (const at of computeOccurrences(s, { startMs: from, endMs })) {
        events.push({
          kind: "upcoming",
          scheduleId: s.id,
          title: s.title,
          category: s.category,
          status: s.status,
          at: iso(at),
          host: s.target.host,
          cwd: s.target.cwd,
          provider: s.target.provider,
          cronExpr: s.cronExpr,
          scheduleType: s.scheduleType,
          timezone: s.timezone,
        });
      }
    }
    events.sort((a, b) => a.at.localeCompare(b.at));
    const matchingScheduleIds = status
      ? new Set(schedules.map((s) => s.id))
      : null;
    const runs = listRuns({ category, limit: 500 }).filter(
      (r) =>
        r.startedAt >= start &&
        r.startedAt <= end &&
        (!host || host === r.host) &&
        (!status ||
          status === r.status ||
          matchingScheduleIds.has(r.scheduleId)),
    );
    return { start, end, events, runs, summary };
  }

  function previewCron({
    cronExpr,
    timezone = "UTC",
    count = 5,
    locale = "zh-CN",
  }) {
    integer(count, "count", 1, 200);
    const { normalized } = parseCronExpression(cronExpr);
    const now = nowFn();
    const nextRuns = computeOccurrences(
      { scheduleType: "cron", cronExpr: normalized, timezone },
      {
        startMs: now + 1,
        endMs: now + count * 8 * 366 * 86400_000,
        limit: count,
      },
    );
    check(nextRuns.length, "Cron 日期");
    return {
      valid: true,
      normalized,
      description: describeCron(normalized, locale),
      nextRuns: nextRuns.map(iso),
    };
  }

  return {
    load,
    start,
    stop,
    list,
    get,
    create,
    update,
    remove,
    pause: (id) => update(id, { enabled: false }),
    resume: (id) => update(id, { enabled: true }),
    runNow,
    tick,
    calendarWindow,
    listRuns,
    previewCron,
    verifyToken,
  };
}
