const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export const RESOURCE_STATS_RETENTION_HOURS = 24;
export const RESOURCE_STATS_FINE_HOURS = 6;
export const RESOURCE_STATS_MAX_BUCKETS_PER_HOST = 640;

export const RESOURCE_WINDOWS = {
  "15m": 15 * MINUTE_MS,
  "1h": 1 * HOUR_MS,
  "6h": 6 * HOUR_MS,
  "24h": 24 * HOUR_MS,
};

function finiteNum(value, fallback = null) {
  if (value === null || value === undefined || value === "") return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function clampPercent(value) {
  const num = finiteNum(value, null);
  if (num === null) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function round1(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Math.round(value * 10) / 10;
}

function cleanText(value, limit = 180) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
}

export function emptyResourceStatsHistory() {
  return {
    version: 1,
    updatedAt: null,
    retentionHours: RESOURCE_STATS_RETENTION_HOURS,
    hosts: {},
  };
}

function normalizeGpuTuple(tuple) {
  if (!Array.isArray(tuple) || tuple.length < 10) return null;
  const n = Math.max(1, Math.round(finiteNum(tuple[0], 1)));
  return [
    n,
    Math.max(0, finiteNum(tuple[1], 0)), // vramPctSum
    clampPercent(tuple[2]) ?? 0,         // vramPctMax
    Math.max(0, finiteNum(tuple[3], 0)), // gpuUtilSum
    clampPercent(tuple[4]) ?? 0,         // gpuUtilMax
    Math.max(0, finiteNum(tuple[5], 0)), // memUtilSum
    Math.max(0, Math.round(finiteNum(tuple[6], 0))), // memUtilCount
    clampPercent(tuple[7]) ?? 0,         // memUtilMax
    Math.max(0, Math.round(finiteNum(tuple[8], 0))), // lastUsedMiB
    Math.max(0, Math.round(finiteNum(tuple[9], 0))), // totalMiB
  ];
}

function normalizeBucket(raw) {
  if (!raw || typeof raw !== "object") return null;
  const ts = finiteNum(raw.ts, null);
  if (ts === null || ts <= 0) return null;
  const n = Math.max(1, Math.round(finiteNum(raw.n, 1)));
  const bucket = {
    ts: Math.floor(ts),
    n,
    cpuS: Math.max(0, finiteNum(raw.cpuS, 0)),
    cpuN: Math.max(0, Math.round(finiteNum(raw.cpuN, 0))),
    cpuMax: clampPercent(raw.cpuMax) ?? 0,
    cpuMin: clampPercent(raw.cpuMin) ?? 100,
    ramS: Math.max(0, finiteNum(raw.ramS, 0)),
    ramN: Math.max(0, Math.round(finiteNum(raw.ramN, 0))),
    ramMax: clampPercent(raw.ramMax) ?? 0,
    vramS: Math.max(0, finiteNum(raw.vramS, 0)),
    vramN: Math.max(0, Math.round(finiteNum(raw.vramN, 0))),
    vramMax: clampPercent(raw.vramMax) ?? 0,
    gUtilS: Math.max(0, finiteNum(raw.gUtilS, 0)),
    gUtilN: Math.max(0, Math.round(finiteNum(raw.gUtilN, 0))),
    gUtilMax: clampPercent(raw.gUtilMax) ?? 0,
    gMemS: Math.max(0, finiteNum(raw.gMemS, 0)),
    gMemN: Math.max(0, Math.round(finiteNum(raw.gMemN, 0))),
    gMemMax: clampPercent(raw.gMemMax) ?? 0,
    vramUsed: Math.max(0, Math.round(finiteNum(raw.vramUsed, 0))),
    vramTotal: Math.max(0, Math.round(finiteNum(raw.vramTotal, 0))),
    gpuCount: Math.max(0, Math.round(finiteNum(raw.gpuCount, 0))),
  };
  if (raw.gpus && typeof raw.gpus === "object") {
    const gpus = {};
    for (const [k, tuple] of Object.entries(raw.gpus)) {
      const normalized = normalizeGpuTuple(tuple);
      if (normalized) gpus[k] = normalized;
    }
    if (Object.keys(gpus).length > 0) bucket.gpus = gpus;
  }
  return bucket;
}

export function normalizeResourceStatsHistory(value) {
  const empty = emptyResourceStatsHistory();
  if (!value || typeof value !== "object") return empty;
  const hosts = {};
  if (value.hosts && typeof value.hosts === "object") {
    for (const [alias, entry] of Object.entries(value.hosts)) {
      const cleanAlias = cleanText(alias, 180);
      if (!cleanAlias || !entry || typeof entry !== "object") continue;
      const buckets = Array.isArray(entry.buckets)
        ? entry.buckets.map(normalizeBucket).filter(Boolean).sort((a, b) => a.ts - b.ts)
        : [];
      hosts[cleanAlias] = {
        alias: cleanAlias,
        hostname: cleanText(entry.hostname, 180) || cleanAlias,
        gpuNames: entry.gpuNames && typeof entry.gpuNames === "object" ? { ...entry.gpuNames } : {},
        buckets,
      };
    }
  }
  return {
    version: 1,
    updatedAt: Number.isFinite(Date.parse(value.updatedAt || "")) ? value.updatedAt : null,
    retentionHours: Math.max(1, finiteNum(value.retentionHours, RESOURCE_STATS_RETENTION_HOURS)),
    hosts,
  };
}

function mergeTwoBuckets(target, source) {
  target.n += source.n;
  target.cpuS += source.cpuS;
  target.cpuN += source.cpuN;
  if (source.cpuN > 0) {
    target.cpuMax = Math.max(target.cpuMax, source.cpuMax);
    target.cpuMin = Math.min(target.cpuMin, source.cpuMin);
  }
  target.ramS += source.ramS;
  target.ramN += source.ramN;
  if (source.ramN > 0) target.ramMax = Math.max(target.ramMax, source.ramMax);
  target.vramS += source.vramS;
  target.vramN += source.vramN;
  if (source.vramN > 0) target.vramMax = Math.max(target.vramMax, source.vramMax);
  target.gUtilS += source.gUtilS;
  target.gUtilN += source.gUtilN;
  if (source.gUtilN > 0) target.gUtilMax = Math.max(target.gUtilMax, source.gUtilMax);
  target.gMemS += source.gMemS;
  target.gMemN += source.gMemN;
  if (source.gMemN > 0) target.gMemMax = Math.max(target.gMemMax, source.gMemMax);
  if (source.ts >= target.ts) {
    target.vramUsed = source.vramUsed;
    target.vramTotal = source.vramTotal;
    target.gpuCount = source.gpuCount;
  }
  if (source.gpus) {
    if (!target.gpus) target.gpus = {};
    for (const [idx, s] of Object.entries(source.gpus)) {
      const t = target.gpus[idx];
      if (!t) {
        target.gpus[idx] = [...s];
      } else {
        t[0] += s[0];
        t[1] += s[1];
        t[2] = Math.max(t[2], s[2]);
        t[3] += s[3];
        t[4] = Math.max(t[4], s[4]);
        t[5] += s[5];
        t[6] += s[6];
        t[7] = Math.max(t[7], s[7]);
        if (source.ts >= target.ts) {
          t[8] = s[8];
          t[9] = s[9];
        }
      }
    }
  }
}

function compactHostBuckets(buckets, now, retentionHours) {
  const cutoff = now - Math.max(1, retentionHours) * HOUR_MS;
  const fineCutoff = now - RESOURCE_STATS_FINE_HOURS * HOUR_MS;
  const kept = buckets.filter((b) => b.ts >= cutoff);
  const coarseMap = new Map();
  const fine = [];

  for (const bucket of kept) {
    if (bucket.ts >= fineCutoff) {
      fine.push(bucket);
    } else {
      const slot = Math.floor(bucket.ts / (5 * MINUTE_MS)) * (5 * MINUTE_MS);
      const existing = coarseMap.get(slot);
      if (!existing) {
        coarseMap.set(slot, {
          ...bucket,
          ts: slot,
          gpus: bucket.gpus
            ? Object.fromEntries(
                Object.entries(bucket.gpus).map(([k, v]) => [k, [...v]]),
              )
            : undefined,
        });
      } else {
        mergeTwoBuckets(existing, bucket);
      }
    }
  }

  return [...coarseMap.values(), ...fine]
    .sort((a, b) => a.ts - b.ts)
    .slice(-RESOURCE_STATS_MAX_BUCKETS_PER_HOST);
}

function hostSampleMetrics(host) {
  const cpuPct = clampPercent(host?.cpu?.utilization);
  const ramPct = clampPercent(host?.cpu?.memoryPercent);
  const gpus = Array.isArray(host?.gpus) ? host.gpus : [];
  let vramUsed = 0;
  let vramTotal = 0;
  let gpuUtilSum = 0;
  let gpuUtilCount = 0;
  let gpuMemUtilSum = 0;
  let gpuMemUtilCount = 0;

  const perGpu = [];
  for (const gpu of gpus) {
    const idx = finiteNum(gpu?.index, -1);
    if (idx < 0) continue;
    const used = Math.max(0, Math.round(finiteNum(gpu.memoryUsed, 0)));
    const total = Math.max(0, Math.round(finiteNum(gpu.memoryTotal, 0)));
    const vramPct = total > 0 ? clampPercent((used / total) * 100) : 0;
    const gUtil = clampPercent(gpu.utilization) ?? 0;
    const mUtil = clampPercent(gpu.memoryUtilization);
    vramUsed += used;
    vramTotal += total;
    gpuUtilSum += gUtil;
    gpuUtilCount += 1;
    if (mUtil !== null) {
      gpuMemUtilSum += mUtil;
      gpuMemUtilCount += 1;
    }
    perGpu.push({
      index: idx,
      name: cleanText(gpu.name, 160) || "GPU",
      used,
      total,
      vramPct,
      gUtil,
      mUtil,
    });
  }

  return {
    cpuPct,
    ramPct,
    gpuCount: perGpu.length,
    vramUsed,
    vramTotal,
    vramPct: vramTotal > 0 ? clampPercent((vramUsed / vramTotal) * 100) : null,
    gpuUtilAvg: gpuUtilCount > 0 ? Math.round(gpuUtilSum / gpuUtilCount) : null,
    gpuMemUtilAvg:
      gpuMemUtilCount > 0 ? Math.round(gpuMemUtilSum / gpuMemUtilCount) : null,
    perGpu,
  };
}

export function updateResourceStatsHistory(
  input,
  hosts,
  now = Date.now(),
  { retentionHours = RESOURCE_STATS_RETENTION_HOURS } = {},
) {
  const history = normalizeResourceStatsHistory(input);
  const bucketTs = Math.floor(now / MINUTE_MS) * MINUTE_MS;

  for (const host of hosts || []) {
    if (!host?.reachable || !host.alias) continue;
    const sample = hostSampleMetrics(host);
    if (sample.cpuPct === null && sample.gpuCount === 0) continue;

    const alias = cleanText(host.alias, 180);
    let record = history.hosts[alias];
    if (!record) {
      record = {
        alias,
        hostname: cleanText(host.hostname, 180) || alias,
        gpuNames: {},
        buckets: [],
      };
      history.hosts[alias] = record;
    }
    if (host.hostname) record.hostname = cleanText(host.hostname, 180);

    let bucket =
      record.buckets.length > 0 && record.buckets[record.buckets.length - 1].ts === bucketTs
        ? record.buckets[record.buckets.length - 1]
        : null;
    if (!bucket) {
      bucket = {
        ts: bucketTs,
        n: 0,
        cpuS: 0,
        cpuN: 0,
        cpuMax: 0,
        cpuMin: 100,
        ramS: 0,
        ramN: 0,
        ramMax: 0,
        vramS: 0,
        vramN: 0,
        vramMax: 0,
        gUtilS: 0,
        gUtilN: 0,
        gUtilMax: 0,
        gMemS: 0,
        gMemN: 0,
        gMemMax: 0,
        vramUsed: sample.vramUsed,
        vramTotal: sample.vramTotal,
        gpuCount: sample.gpuCount,
      };
      record.buckets.push(bucket);
    }

    bucket.n += 1;
    if (sample.cpuPct !== null) {
      bucket.cpuS += sample.cpuPct;
      bucket.cpuN += 1;
      bucket.cpuMax = Math.max(bucket.cpuMax, sample.cpuPct);
      bucket.cpuMin = Math.min(bucket.cpuMin, sample.cpuPct);
    }
    if (sample.ramPct !== null) {
      bucket.ramS += sample.ramPct;
      bucket.ramN += 1;
      bucket.ramMax = Math.max(bucket.ramMax, sample.ramPct);
    }
    if (sample.vramPct !== null) {
      bucket.vramS += sample.vramPct;
      bucket.vramN += 1;
      bucket.vramMax = Math.max(bucket.vramMax, sample.vramPct);
    }
    if (sample.gpuUtilAvg !== null) {
      bucket.gUtilS += sample.gpuUtilAvg;
      bucket.gUtilN += 1;
      bucket.gUtilMax = Math.max(bucket.gUtilMax, sample.gpuUtilAvg);
    }
    if (sample.gpuMemUtilAvg !== null) {
      bucket.gMemS += sample.gpuMemUtilAvg;
      bucket.gMemN += 1;
      bucket.gMemMax = Math.max(bucket.gMemMax, sample.gpuMemUtilAvg);
    }
    bucket.vramUsed = sample.vramUsed;
    bucket.vramTotal = sample.vramTotal;
    bucket.gpuCount = sample.gpuCount;

    if (sample.perGpu.length > 0) {
      if (!bucket.gpus) bucket.gpus = {};
      for (const gpu of sample.perGpu) {
        const key = String(gpu.index);
        record.gpuNames[key] = gpu.name;
        const tuple = bucket.gpus[key];
        if (!tuple) {
          bucket.gpus[key] = [
            1,
            gpu.vramPct,
            gpu.vramPct,
            gpu.gUtil,
            gpu.gUtil,
            gpu.mUtil ?? 0,
            gpu.mUtil !== null ? 1 : 0,
            gpu.mUtil ?? 0,
            gpu.used,
            gpu.total,
          ];
        } else {
          tuple[0] += 1;
          tuple[1] += gpu.vramPct;
          tuple[2] = Math.max(tuple[2], gpu.vramPct);
          tuple[3] += gpu.gUtil;
          tuple[4] = Math.max(tuple[4], gpu.gUtil);
          if (gpu.mUtil !== null) {
            tuple[5] += gpu.mUtil;
            tuple[6] += 1;
            tuple[7] = Math.max(tuple[7], gpu.mUtil);
          }
          tuple[8] = gpu.used;
          tuple[9] = gpu.total;
        }
      }
    }
  }

  for (const alias of Object.keys(history.hosts)) {
    const record = history.hosts[alias];
    record.buckets = compactHostBuckets(record.buckets, now, retentionHours);
    if (record.buckets.length === 0) {
      delete history.hosts[alias];
    }
  }

  history.updatedAt = new Date(now).toISOString();
  history.retentionHours = retentionHours;
  return history;
}

function downsampleSeries(points, maxPoints) {
  if (points.length <= maxPoints) return points;
  const stride = Math.ceil(points.length / maxPoints);
  const out = [];
  for (let i = 0; i < points.length; i += stride) {
    const slice = points.slice(i, i + stride);
    const avg = (key) => {
      const vals = slice.map((p) => p[key]).filter((v) => v !== null && Number.isFinite(v));
      if (!vals.length) return null;
      return round1(vals.reduce((a, b) => a + b, 0) / vals.length);
    };
    out.push({
      ts: slice[slice.length - 1].ts,
      cpu: avg("cpu"),
      ramPct: avg("ramPct"),
      vramPct: avg("vramPct"),
      gpuUtil: avg("gpuUtil"),
      gpuMemUtil: avg("gpuMemUtil"),
    });
  }
  return out;
}

export function summarizeResourceStats(
  input,
  liveHosts = [],
  { window = "1h", now = Date.now(), maxPoints = 48 } = {},
) {
  const history = normalizeResourceStatsHistory(input);
  const windowKey = Object.hasOwn(RESOURCE_WINDOWS, window) ? window : "1h";
  const windowMs = RESOURCE_WINDOWS[windowKey];
  const cutoff = now - windowMs;

  const liveByAlias = new Map((liveHosts || []).map((h) => [h.alias, h]));
  const allAliases = new Set([
    ...liveByAlias.keys(),
    ...Object.keys(history.hosts),
  ]);

  const hostsSummary = {};
  const timelineSlots = new Map();

  let onlineHosts = 0;
  let cpuMeasuredHosts = 0;
  let gpuHosts = 0;
  let totalCores = 0;
  let totalGpus = 0;
  let activeGpus = 0;
  let liveCpuSum = 0;
  let liveCpuCount = 0;
  let liveRamUsed = 0;
  let liveRamTotal = 0;
  let liveVramUsed = 0;
  let liveVramTotal = 0;
  let liveGpuUtilSum = 0;
  let liveGpuUtilCount = 0;
  let liveGpuMemUtilSum = 0;
  let liveGpuMemUtilCount = 0;

  for (const alias of allAliases) {
    const live = liveByAlias.get(alias) || null;
    const record = history.hosts[alias] || null;
    const buckets = (record?.buckets || []).filter((b) => b.ts >= cutoff);

    const liveSample = live?.reachable ? hostSampleMetrics(live) : null;
    if (live?.reachable) {
      onlineHosts += 1;
      if (live.cpu && Number.isFinite(live.cpu.cores)) {
        totalCores += live.cpu.cores;
      }
      if (liveSample?.cpuPct !== null && liveSample?.cpuPct !== undefined) {
        cpuMeasuredHosts += 1;
        liveCpuSum += liveSample.cpuPct;
        liveCpuCount += 1;
      }
      if (
        live.cpu &&
        Number.isFinite(live.cpu.memoryTotalMiB) &&
        live.cpu.memoryTotalMiB > 0
      ) {
        liveRamTotal += live.cpu.memoryTotalMiB;
        liveRamUsed += Math.max(0, live.cpu.memoryUsedMiB || 0);
      }
      if (liveSample && liveSample.gpuCount > 0) {
        gpuHosts += 1;
        totalGpus += liveSample.gpuCount;
        liveVramUsed += liveSample.vramUsed;
        liveVramTotal += liveSample.vramTotal;
        for (const gpu of liveSample.perGpu) {
          if (gpu.vramPct >= 5 || gpu.gUtil >= 5) activeGpus += 1;
          liveGpuUtilSum += gpu.gUtil;
          liveGpuUtilCount += 1;
          if (gpu.mUtil !== null) {
            liveGpuMemUtilSum += gpu.mUtil;
            liveGpuMemUtilCount += 1;
          }
        }
      }
    }

    let cpuSum = 0, cpuN = 0, cpuPeak = null, cpuMin = null;
    let ramSum = 0, ramN = 0, ramPeak = null;
    let vramSum = 0, vramN = 0, vramPeak = null;
    let gUtilSum = 0, gUtilN = 0, gUtilPeak = null;
    let gMemSum = 0, gMemN = 0, gMemPeak = null;
    let samples = 0;
    const perGpuAgg = new Map();
    const rawSeries = [];

    for (const b of buckets) {
      samples += b.n;
      if (b.cpuN > 0) {
        cpuSum += b.cpuS;
        cpuN += b.cpuN;
        cpuPeak = cpuPeak === null ? b.cpuMax : Math.max(cpuPeak, b.cpuMax);
        cpuMin = cpuMin === null ? b.cpuMin : Math.min(cpuMin, b.cpuMin);
      }
      if (b.ramN > 0) {
        ramSum += b.ramS;
        ramN += b.ramN;
        ramPeak = ramPeak === null ? b.ramMax : Math.max(ramPeak, b.ramMax);
      }
      if (b.vramN > 0) {
        vramSum += b.vramS;
        vramN += b.vramN;
        vramPeak = vramPeak === null ? b.vramMax : Math.max(vramPeak, b.vramMax);
      }
      if (b.gUtilN > 0) {
        gUtilSum += b.gUtilS;
        gUtilN += b.gUtilN;
        gUtilPeak = gUtilPeak === null ? b.gUtilMax : Math.max(gUtilPeak, b.gUtilMax);
      }
      if (b.gMemN > 0) {
        gMemSum += b.gMemS;
        gMemN += b.gMemN;
        gMemPeak = gMemPeak === null ? b.gMemMax : Math.max(gMemPeak, b.gMemMax);
      }
      if (b.gpus) {
        for (const [idxStr, tuple] of Object.entries(b.gpus)) {
          const idx = Number(idxStr);
          const cur = perGpuAgg.get(idx) || {
            n: 0,
            vramS: 0,
            vramMax: 0,
            gUtilS: 0,
            gUtilMax: 0,
            gMemS: 0,
            gMemN: 0,
            gMemMax: 0,
            used: tuple[8],
            total: tuple[9],
          };
          cur.n += tuple[0];
          cur.vramS += tuple[1];
          cur.vramMax = Math.max(cur.vramMax, tuple[2]);
          cur.gUtilS += tuple[3];
          cur.gUtilMax = Math.max(cur.gUtilMax, tuple[4]);
          cur.gMemS += tuple[5];
          cur.gMemN += tuple[6];
          cur.gMemMax = Math.max(cur.gMemMax, tuple[7]);
          cur.used = tuple[8];
          cur.total = tuple[9];
          perGpuAgg.set(idx, cur);
        }
      }

      const ptCpu = b.cpuN > 0 ? round1(b.cpuS / b.cpuN) : null;
      const ptRam = b.ramN > 0 ? round1(b.ramS / b.ramN) : null;
      const ptVram = b.vramN > 0 ? round1(b.vramS / b.vramN) : null;
      const ptGUtil = b.gUtilN > 0 ? round1(b.gUtilS / b.gUtilN) : null;
      const ptGMem = b.gMemN > 0 ? round1(b.gMemS / b.gMemN) : null;

      rawSeries.push({
        ts: b.ts,
        cpu: ptCpu,
        ramPct: ptRam,
        vramPct: ptVram,
        gpuUtil: ptGUtil,
        gpuMemUtil: ptGMem,
      });

      const slot = timelineSlots.get(b.ts) || {
        ts: b.ts,
        cpuS: 0,
        cpuN: 0,
        vramUsed: 0,
        vramTotal: 0,
        vramPctS: 0,
        vramPctN: 0,
        gUtilS: 0,
        gUtilN: 0,
        gMemS: 0,
        gMemN: 0,
        ramS: 0,
        ramN: 0,
      };
      if (ptCpu !== null) {
        slot.cpuS += ptCpu;
        slot.cpuN += 1;
      }
      if (ptRam !== null) {
        slot.ramS += ptRam;
        slot.ramN += 1;
      }
      if (b.vramTotal > 0) {
        slot.vramUsed += b.vramUsed;
        slot.vramTotal += b.vramTotal;
      } else if (ptVram !== null) {
        slot.vramPctS += ptVram;
        slot.vramPctN += 1;
      }
      if (ptGUtil !== null) {
        slot.gUtilS += ptGUtil * Math.max(1, b.gpuCount);
        slot.gUtilN += Math.max(1, b.gpuCount);
      }
      if (ptGMem !== null) {
        slot.gMemS += ptGMem * Math.max(1, b.gpuCount);
        slot.gMemN += Math.max(1, b.gpuCount);
      }
      timelineSlots.set(b.ts, slot);
    }

    const gpuIndices = new Set([
      ...(liveSample?.perGpu || []).map((g) => g.index),
      ...perGpuAgg.keys(),
    ]);
    const gpusOut = [...gpuIndices]
      .sort((a, b) => a - b)
      .map((idx) => {
        const liveGpu = liveSample?.perGpu.find((g) => g.index === idx) || null;
        const agg = perGpuAgg.get(idx) || null;
        return {
          index: idx,
          name: liveGpu?.name || record?.gpuNames?.[String(idx)] || "GPU",
          memoryUsed: liveGpu ? liveGpu.used : agg?.used ?? 0,
          memoryTotal: liveGpu ? liveGpu.total : agg?.total ?? 0,
          vramPercent: liveGpu
            ? liveGpu.vramPct
            : agg && agg.total > 0
              ? clampPercent((agg.used / agg.total) * 100)
              : 0,
          vramAvg: agg && agg.n > 0 ? round1(agg.vramS / agg.n) : liveGpu?.vramPct ?? null,
          vramPeak: agg && agg.n > 0 ? agg.vramMax : liveGpu?.vramPct ?? null,
          utilization: liveGpu ? liveGpu.gUtil : agg && agg.n > 0 ? Math.round(agg.gUtilS / agg.n) : 0,
          gpuUtilAvg: agg && agg.n > 0 ? round1(agg.gUtilS / agg.n) : liveGpu?.gUtil ?? null,
          gpuUtilPeak: agg && agg.n > 0 ? agg.gUtilMax : liveGpu?.gUtil ?? null,
          memoryUtilization: liveGpu ? liveGpu.mUtil : agg && agg.gMemN > 0 ? Math.round(agg.gMemS / agg.gMemN) : null,
          memUtilAvg: agg && agg.gMemN > 0 ? round1(agg.gMemS / agg.gMemN) : liveGpu?.mUtil ?? null,
          memUtilPeak: agg && agg.gMemN > 0 ? agg.gMemMax : liveGpu?.mUtil ?? null,
          samples: agg?.n || (liveGpu ? 1 : 0),
        };
      });

    hostsSummary[alias] = {
      alias,
      hostname: live?.hostname || record?.hostname || alias,
      reachable: Boolean(live?.reachable),
      samples: samples || (liveSample ? 1 : 0),
      cpu: {
        current: liveSample?.cpuPct ?? null,
        avg: cpuN > 0 ? round1(cpuSum / cpuN) : liveSample?.cpuPct ?? null,
        peak: cpuPeak ?? liveSample?.cpuPct ?? null,
        min: cpuMin ?? liveSample?.cpuPct ?? null,
        cores: live?.cpu?.cores ?? null,
        load1: live?.cpu?.load1 ?? null,
        load5: live?.cpu?.load5 ?? null,
        load15: live?.cpu?.load15 ?? null,
      },
      ram: {
        usedMiB: live?.cpu?.memoryUsedMiB ?? null,
        totalMiB: live?.cpu?.memoryTotalMiB ?? null,
        currentPercent: liveSample?.ramPct ?? null,
        avgPercent: ramN > 0 ? round1(ramSum / ramN) : liveSample?.ramPct ?? null,
        peakPercent: ramPeak ?? liveSample?.ramPct ?? null,
      },
      vram: {
        usedMiB: liveSample ? liveSample.vramUsed : null,
        totalMiB: liveSample ? liveSample.vramTotal : null,
        currentPercent: liveSample?.vramPct ?? null,
        avgPercent: vramN > 0 ? round1(vramSum / vramN) : liveSample?.vramPct ?? null,
        peakPercent: vramPeak ?? liveSample?.vramPct ?? null,
      },
      gpuCompute: {
        current: liveSample?.gpuUtilAvg ?? null,
        avg: gUtilN > 0 ? round1(gUtilSum / gUtilN) : liveSample?.gpuUtilAvg ?? null,
        peak: gUtilPeak ?? liveSample?.gpuUtilAvg ?? null,
      },
      gpuMemUtil: {
        current: liveSample?.gpuMemUtilAvg ?? null,
        avg: gMemN > 0 ? round1(gMemSum / gMemN) : liveSample?.gpuMemUtilAvg ?? null,
        peak: gMemPeak ?? liveSample?.gpuMemUtilAvg ?? null,
      },
      series: downsampleSeries(rawSeries, maxPoints),
      gpus: gpusOut,
    };
  }

  const clusterRawSeries = [...timelineSlots.values()]
    .sort((a, b) => a.ts - b.ts)
    .map((slot) => ({
      ts: slot.ts,
      cpu: slot.cpuN > 0 ? round1(slot.cpuS / slot.cpuN) : null,
      ramPct: slot.ramN > 0 ? round1(slot.ramS / slot.ramN) : null,
      vramPct:
        slot.vramTotal > 0
          ? round1((slot.vramUsed / slot.vramTotal) * 100)
          : slot.vramPctN > 0
            ? round1(slot.vramPctS / slot.vramPctN)
            : null,
      gpuUtil: slot.gUtilN > 0 ? round1(slot.gUtilS / slot.gUtilN) : null,
      gpuMemUtil: slot.gMemN > 0 ? round1(slot.gMemS / slot.gMemN) : null,
    }));

  const clusterSeries = downsampleSeries(clusterRawSeries, maxPoints);

  function metricStats(series, key, liveFallback) {
    const vals = series.map((p) => p[key]).filter((v) => v !== null && Number.isFinite(v));
    if (!vals.length) {
      return {
        avg: liveFallback,
        peak: liveFallback,
        min: liveFallback,
        samples: liveFallback !== null ? 1 : 0,
      };
    }
    return {
      avg: round1(vals.reduce((a, b) => a + b, 0) / vals.length),
      peak: round1(Math.max(...vals)),
      min: round1(Math.min(...vals)),
      samples: vals.length,
    };
  }

  const liveCpuAvg = liveCpuCount > 0 ? round1(liveCpuSum / liveCpuCount) : null;
  const liveRamPct = liveRamTotal > 0 ? round1((liveRamUsed / liveRamTotal) * 100) : null;
  const liveVramPct = liveVramTotal > 0 ? round1((liveVramUsed / liveVramTotal) * 100) : null;
  const liveGpuUtilAvg = liveGpuUtilCount > 0 ? round1(liveGpuUtilSum / liveGpuUtilCount) : null;
  const liveGpuMemUtilAvg = liveGpuMemUtilCount > 0 ? round1(liveGpuMemUtilSum / liveGpuMemUtilCount) : null;

  const cpuStats = metricStats(clusterRawSeries, "cpu", liveCpuAvg);
  const ramStats = metricStats(clusterRawSeries, "ramPct", liveRamPct);
  const vramStats = metricStats(clusterRawSeries, "vramPct", liveVramPct);
  const gpuComputeStats = metricStats(clusterRawSeries, "gpuUtil", liveGpuUtilAvg);
  const gpuMemUtilStats = metricStats(clusterRawSeries, "gpuMemUtil", liveGpuMemUtilAvg);

  return {
    ok: true,
    window: windowKey,
    retentionHours: history.retentionHours,
    updatedAt: history.updatedAt || new Date(now).toISOString(),
    cluster: {
      onlineHosts,
      cpuMeasuredHosts,
      gpuHosts,
      totalCores,
      totalGpus,
      activeGpus,
      cpu: {
        currentAvg: liveCpuAvg,
        ...cpuStats,
      },
      ram: {
        usedMiB: liveRamUsed,
        totalMiB: liveRamTotal,
        currentPercent: liveRamPct,
        avgPercent: ramStats.avg,
        peakPercent: ramStats.peak,
      },
      vram: {
        usedMiB: liveVramUsed,
        totalMiB: liveVramTotal,
        freeMiB: Math.max(0, liveVramTotal - liveVramUsed),
        currentPercent: liveVramPct,
        avgPercent: vramStats.avg,
        peakPercent: vramStats.peak,
        samples: vramStats.samples,
      },
      gpuCompute: {
        currentAvg: liveGpuUtilAvg,
        ...gpuComputeStats,
      },
      gpuMemUtil: {
        currentAvg: liveGpuMemUtilAvg,
        ...gpuMemUtilStats,
      },
      series: clusterSeries,
    },
    hosts: hostsSummary,
  };
}
