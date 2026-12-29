const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const presets = new Map(
  Object.entries({
    "@hourly": "0 * * * *",
    "@daily": "0 9 * * *",
    "@midnight": "0 0 * * *",
    "@weekly": "0 9 * * 1",
    "@weekdays": "0 9 * * 1-5",
    "@monthly": "0 9 1 * *",
  }),
);
const months = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");
const weekdays = "SUN MON TUE WED THU FRI SAT".split(" ");
const formats = new Map();

export function validateTimezone(tz) {
  if (typeof tz !== "string" || !tz.trim() || /^[+-]/.test(tz))
    throw new Error("无效的 IANA 时区");
  if (!formats.has(tz)) {
    try {
      const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        timeZoneName: "longOffset",
      });
      if (formats.size >= 128) formats.clear();
      formats.set(tz, formatter);
    } catch {
      throw new Error(`无效的 IANA 时区: ${tz}`);
    }
  }
  return tz;
}

function field(source, name, min, max, names = []) {
  const values = new Set();
  function invalid() {
    throw new Error(`无效的 Cron ${name} (${min}-${max}): ${source}`);
  }
  function number(raw) {
    if (names.includes(raw)) return names.indexOf(raw) + min;
    if (!/^\d+$/.test(raw) || +raw < min || +raw > max) invalid();
    return +raw;
  }
  for (const item of source.split(",")) {
    const [range, step = "1", extra] = item.split("/");
    if (
      extra !== undefined ||
      !/^\d+$/.test(step) ||
      !Number.isSafeInteger(+step) ||
      +step < 1
    )
      invalid();
    let lo = min,
      hi = max;
    if (range !== "*") {
      const parts = range.split("-");
      if (parts.length > 2 || (parts.length === 1 && item.includes("/")))
        invalid();
      lo = number(parts[0]);
      hi = number(parts[1] ?? parts[0]);
      if (lo > hi) invalid();
    }
    for (let i = lo; i <= hi; i += +step)
      values.add(name === "dow" && i === 7 ? 0 : i);
  }
  return new Set([...values].sort((a, b) => a - b));
}

export function parseCronExpression(expr) {
  if (typeof expr !== "string" || expr.length > 1024)
    throw new Error("无效的 Cron 表达式");
  const trimmed = expr.trim();
  const normalized =
    presets.get(trimmed.toLowerCase()) ??
    trimmed.toUpperCase().replace(/\s+/g, " ");
  const parts = normalized.split(" ");
  if (parts.length !== 5) throw new Error("Cron 表达式必须包含 5 个字段");
  return {
    normalized,
    fields: {
      minute: field(parts[0], "minute", 0, 59),
      hour: field(parts[1], "hour", 0, 23),
      dom: field(parts[2], "dom", 1, 31),
      month: field(parts[3], "month", 1, 12, months),
      dow: field(parts[4], "dow", 0, 7, weekdays),
    },
  };
}

function offsetAt(ms, tz) {
  if (tz === "UTC") return 0;
  const zone = formats
    .get(tz)
    .formatToParts(ms)
    .find((p) => p.type === "timeZoneName").value;
  if (zone === "GMT") return 0;
  const [hours, minutes] = zone.slice(4).split(":").map(Number);
  return (zone[3] === "+" ? 1 : -1) * (hours * 60 + minutes) * MINUTE;
}

function atLeast(values, lower) {
  for (const value of values) if (value >= lower) return value;
}

// Treat local wall time as UTC here so host timezone and DST never affect field arithmetic.
function wallCandidate({ fields: f, normalized }, start, end) {
  const parts = normalized.split(" ");
  const eitherDay = !parts[2].startsWith("*") && !parts[4].startsWith("*");
  const date = new Date(start);
  while (date.getTime() <= end) {
    const month = date.getUTCMonth() + 1;
    if (!f.month.has(month)) {
      date.setUTCMonth((atLeast(f.month, month) ?? 13) - 1, 1);
      date.setUTCHours(0, 0);
      continue;
    }
    const dom = f.dom.has(date.getUTCDate()),
      dow = f.dow.has(date.getUTCDay());
    if (!(eitherDay ? dom || dow : dom && dow)) {
      date.setUTCHours(24, 0);
      continue;
    }
    const hour = date.getUTCHours();
    if (!f.hour.has(hour)) {
      date.setUTCHours(atLeast(f.hour, hour) ?? 24, 0);
      continue;
    }
    const minute = atLeast(f.minute, date.getUTCMinutes());
    if (minute !== undefined) {
      date.setUTCMinutes(minute);
      return date.getTime();
    }
    date.setUTCMinutes(60);
  }
  return null;
}

function next(parsed, from, tz, end) {
  let cursor = (Math.floor(from / MINUTE) + 1) * MINUTE;
  while (cursor <= end) {
    const offset = offsetAt(cursor, tz);
    const wall = wallCandidate(parsed, cursor + offset, end + 2 * DAY);
    if (wall === null) return null;
    const candidate = wall - offset;
    if (candidate === cursor) return cursor;
    // Jump over long gaps, leaving room for even a date-line change.
    if (candidate - cursor > 3 * DAY) {
      cursor = candidate - 2 * DAY;
      continue;
    }
    if (offsetAt(candidate, tz) === offset)
      return candidate <= end ? candidate : null;
    // Restart at the transition minute to include both sides of a fold and skip gaps.
    let high = candidate;
    while (high - cursor > MINUTE) {
      const mid = cursor + Math.floor((high - cursor) / (2 * MINUTE)) * MINUTE;
      if (offsetAt(mid, tz) === offset) cursor = mid;
      else high = mid;
    }
    cursor = high;
  }
  return null;
}

export function nextCronTime(
  expr,
  { fromMs = Date.now(), timezone = "UTC", maxLookaheadDays = 366 } = {},
) {
  if (
    !Number.isFinite(fromMs) ||
    !Number.isFinite(maxLookaheadDays) ||
    maxLookaheadDays < 0
  )
    throw new Error("无效的 Cron 时间范围");
  return next(
    parseCronExpression(expr),
    fromMs,
    validateTimezone(timezone),
    fromMs + maxLookaheadDays * DAY,
  );
}

export function computeOccurrences(
  schedule,
  { startMs, endMs, limit = 200 } = {},
) {
  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    !Number.isSafeInteger(limit)
  )
    throw new Error("无效的时间范围或条数");
  if (limit <= 0 || endMs < startMs) return [];
  if (schedule.scheduleType === "once") {
    const at = Date.parse(schedule.runAt);
    return at >= startMs && at <= endMs ? [at] : [];
  }
  const result = [];
  if (schedule.scheduleType === "interval") {
    const step = schedule.intervalMinutes * MINUTE;
    if (!Number.isSafeInteger(step) || step < MINUTE)
      throw new Error("无效的执行间隔");
    const anchor = schedule.stats?.nextRunAt
      ? Date.parse(schedule.stats.nextRunAt)
      : schedule.createdAt
        ? Date.parse(schedule.createdAt) + step
        : startMs;
    const first =
      anchor + Math.max(0, Math.ceil((startMs - anchor) / step)) * step;
    for (let at = first; at <= endMs && result.length < limit; at += step)
      result.push(at);
  } else if (schedule.scheduleType === "cron") {
    const parsed = parseCronExpression(schedule.cronExpr);
    const tz = validateTimezone(schedule.timezone ?? "UTC");
    let at = startMs - 1;
    while (result.length < limit) {
      at = next(parsed, at, tz, endMs);
      if (at === null) break;
      result.push(at);
    }
  } else throw new Error("无效的计划类型");
  return result;
}

export function describeCron(expr, locale = "zh-CN") {
  const { normalized, fields } = parseCronExpression(expr);
  const zh = locale.startsWith("zh");
  const [minute, hour, dom, month, dow] = normalized.split(" ");
  if (normalized === "0 * * * *") return zh ? "每小时" : "Hourly";
  if (/^\*\/\d+ \* \* \* \*$/.test(normalized))
    return zh
      ? `每 ${minute.slice(2)} 分钟`
      : `Every ${minute.slice(2)} minutes`;
  if (!/^\d+$/.test(hour) || !/^\d+$/.test(minute) || month !== "*")
    return normalized;
  const time = [hour, minute].map((v) => String(+v).padStart(2, "0")).join(":");
  if (dom === "1" && dow === "*")
    return zh ? `每月1日 ${time}` : `Monthly on day 1 at ${time}`;
  if (dom !== "*") return normalized;
  if (dow === "*") return zh ? `每天 ${time}` : `Daily at ${time}`;
  if (["1-5", "MON-FRI"].includes(dow))
    return zh ? `每个工作日 ${time}` : `Weekdays at ${time}`;
  if (fields.dow.size === 1) {
    const [day] = fields.dow;
    return zh
      ? `每周${"日一二三四五六"[day]} ${time}`
      : `Every ${weekdays[day]} at ${time}`;
  }
  return normalized;
}
