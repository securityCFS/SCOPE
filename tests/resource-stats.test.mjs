import assert from "node:assert/strict";
import test from "node:test";
import {
  LocalSystemMetrics,
  computeCpuPercentFromTotals,
  parseNvidiaSmiCsv,
  parseOptionalPercent,
} from "../bridge/local/system-metrics.mjs";
import { createInventoryScanner } from "../bridge/inventory-scanner.mjs";
import {
  emptyResourceStatsHistory,
  normalizeResourceStatsHistory,
  summarizeResourceStats,
  updateResourceStatsHistory,
} from "../bridge/resource-stats.mjs";
import { systemRoutes } from "../bridge/routes/system.mjs";

test("parseNvidiaSmiCsv & parseOptionalPercent parse 7-field memory utilization and legacy formats", () => {
  assert.equal(parseOptionalPercent("42"), 42);
  assert.equal(parseOptionalPercent("[N/A]"), null);
  assert.equal(parseOptionalPercent("[Not Supported]"), null);
  assert.equal(parseOptionalPercent(""), null);

  const csv = [
    "0, GPU-aaa, NVIDIA GeForce RTX 4090, 75, 48, 18432, 24576",
    "1, GPU-bbb, NVIDIA H100, 10, [N/A], 4096, 81920",
    "2, GPU-ccc, NVIDIA A100, 50, 20480, 40960",
    "3, NVIDIA RTX 3090, 25, 6144, 24576",
  ].join("\n");
  const gpus = parseNvidiaSmiCsv(csv);
  assert.equal(gpus.length, 4);

  assert.deepEqual(gpus[0], {
    index: 0,
    uuid: "GPU-aaa",
    name: "NVIDIA GeForce RTX 4090",
    utilization: 75,
    memoryUtilization: 48,
    memoryPercent: 75,
    memoryUsed: 18432,
    memoryTotal: 24576,
  });
  assert.equal(gpus[1].memoryUtilization, null);
  assert.equal(gpus[1].memoryPercent, 5);
  assert.equal(gpus[2].memoryUtilization, null);
  assert.equal(gpus[2].memoryPercent, 50);
  assert.equal(gpus[3].uuid, "");
  assert.equal(gpus[3].memoryPercent, 25);
});

test("computeCpuPercentFromTotals and LocalSystemMetrics sample CPU, RAM, and GPUs cleanly", async () => {
  assert.equal(
    computeCpuPercentFromTotals({ total: 1000, idle: 500 }, { total: 2000, idle: 750 }),
    75,
  );
  assert.equal(
    computeCpuPercentFromTotals({ total: 2000, idle: 750 }, { total: 2000, idle: 750 }),
    null,
  );

  let calls = 0;
  const metrics = new LocalSystemMetrics({
    gpuRefreshMs: 60_000,
    queryGpus: async () => {
      calls += 1;
      return {
        ok: true,
        missing: false,
        gpus: parseNvidiaSmiCsv(
          "0, GPU-win, NVIDIA GeForce RTX 4080 Laptop GPU, 12, 8, 2048, 12288",
        ),
      };
    },
  });

  const first = await metrics.refresh({ forceGpus: true });
  assert.equal(calls, 1);
  assert.ok(first.cpu.cores >= 1);
  assert.ok(first.cpu.utilization >= 0 && first.cpu.utilization <= 100);
  assert.ok(first.cpu.memoryTotalMiB > 0);
  assert.equal(first.gpus.length, 1);
  assert.equal(first.gpus[0].memoryUtilization, 8);
  assert.equal(first.gpus[0].memoryPercent, 17);

  // Cached GPU response avoids repeated spawns within TTL
  await metrics.refresh();
  assert.equal(calls, 1);
});

test("inventory-scanner parses GPU memoryUtilization and SYSTEM CPU delta across polls", () => {
  const { parseHost } = createInventoryScanner({
    REMOTE_PROBE: "",
    shellQuote: (s) => `'${s}'`,
    guardPersistentCodexHome: (c) => c,
    persistentCodexHomes: {},
    SSH_TIMEOUT_MS: 5_000,
    INVENTORY_TIMEOUT_MS: 20_000,
    inventoryOperations: new Map(),
    spawn: () => {
      throw new Error("unused");
    },
    heuristicSummary: () => ({ theme: "", category: "other" }),
    preserveHostSessions: (_prev, host) => ({ sessions: host.sessions }),
  });

  const b64 = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");

  const poll1 = parseHost(
    "sim_eval8",
    {
      code: 0,
      latencyMs: 35,
      stderr: "",
      stdout: [
        "META\tbcp-eval8",
        "GPU\t0, GPU-001, NVIDIA GeForce RTX 4090, 62, 39, 12282, 24564",
        "SYSTEM\t" +
          b64({
            utilization: 18,
            cores: 192,
            load1: 8.3,
            load5: 8.05,
            load15: 7.72,
            memoryUsedMiB: 109000,
            memoryTotalMiB: 1031168,
            memoryPercent: 11,
            cpuTicks: [10000, 8000],
          }),
      ].join("\n"),
    },
    null,
  );

  assert.equal(poll1.gpus.length, 1);
  assert.equal(poll1.gpus[0].utilization, 62);
  assert.equal(poll1.gpus[0].memoryUtilization, 39);
  assert.equal(poll1.gpus[0].memoryPercent, 50);
  assert.deepEqual(poll1.cpu, {
    utilization: 18,
    cores: 192,
    load1: 8.3,
    load5: 8.05,
    load15: 7.72,
    memoryUsedMiB: 109000,
    memoryTotalMiB: 1031168,
    memoryPercent: 11,
  });
  assert.equal("cpuTicks" in poll1.cpu, false, "internal cpuTicks must not leak to snapshot");

  // Second poll: ticks advance by +1000 total, +250 idle => 75% interval CPU!
  const poll2 = parseHost(
    "sim_eval8",
    {
      code: 0,
      latencyMs: 30,
      stderr: "",
      stdout: [
        "META\tbcp-eval8",
        "GPU\t0, GPU-001, NVIDIA GeForce RTX 4090, 80, 55, 19651, 24564",
        "SYSTEM\t" +
          b64({
            utilization: 10, // instantaneous fallback ignored in favor of 15s tick delta
            cores: 192,
            load1: 12.5,
            load5: 9.1,
            load15: 8.0,
            memoryUsedMiB: 120000,
            memoryTotalMiB: 1031168,
            memoryPercent: 12,
            cpuTicks: [11000, 8250],
          }),
      ].join("\n"),
    },
    poll1,
  );

  assert.equal(poll2.cpu.utilization, 75);
  assert.equal(poll2.gpus[0].memoryPercent, 80);
  assert.equal(poll2.gpus[0].memoryUtilization, 55);
});

test("resource-stats aggregates cluster/host/GPU VRAM & CPU utilization, supports windows, compaction, and round-trip persistence", () => {
  const base = Date.parse("2026-12-28T10:00:00.000Z");
  let history = emptyResourceStatsHistory();

  const makeHosts = ({ cpuA, cpuB, vram0, memUtil0, gpuUtil0 }) => [
    {
      alias: "yifei-google",
      hostname: "yifei-dev",
      reachable: true,
      gpus: [],
      cpu: {
        utilization: cpuA,
        cores: 2,
        load1: 1.5,
        load5: 1.2,
        load15: 1.0,
        memoryUsedMiB: 4096,
        memoryTotalMiB: 8192,
        memoryPercent: 50,
      },
    },
    {
      alias: "sim_eval8",
      hostname: "bcp-eval8",
      reachable: true,
      gpus: [
        {
          index: 0,
          name: "NVIDIA GeForce RTX 4090",
          utilization: gpuUtil0,
          memoryUtilization: memUtil0,
          memoryPercent: Math.round((vram0 / 24576) * 100),
          memoryUsed: vram0,
          memoryTotal: 24576,
        },
      ],
      cpu: {
        utilization: cpuB,
        cores: 192,
        load1: 8.0,
        load5: 7.5,
        load15: 7.0,
        memoryUsedMiB: 102400,
        memoryTotalMiB: 1024000,
        memoryPercent: 10,
      },
    },
  ];

  // Sample 1 at T-10h (older than 6h => should be compacted into 5m bucket & excluded from 1h window)
  history = updateResourceStatsHistory(
    history,
    makeHosts({ cpuA: 90, cpuB: 80, vram0: 24576, memUtil0: 95, gpuUtil0: 98 }),
    base - 10 * 60 * 60_000,
  );
  // Sample 2 at T-20m
  history = updateResourceStatsHistory(
    history,
    makeHosts({ cpuA: 20, cpuB: 40, vram0: 12288, memUtil0: 30, gpuUtil0: 50 }),
    base - 20 * 60_000,
  );
  // Sample 3 at T-5m
  const latestHosts = makeHosts({
    cpuA: 60,
    cpuB: 20,
    vram0: 18432,
    memUtil0: 50,
    gpuUtil0: 70,
  });
  history = updateResourceStatsHistory(history, latestHosts, base - 5 * 60_000);

  // Round-trip through JSON normalization
  const restored = normalizeResourceStatsHistory(JSON.parse(JSON.stringify(history)));

  // 1h window includes only T-20m and T-5m (not T-10h)
  const summary1h = summarizeResourceStats(restored, latestHosts, {
    window: "1h",
    now: base,
  });
  assert.equal(summary1h.window, "1h");
  assert.equal(summary1h.cluster.totalCores, 194);
  assert.equal(summary1h.cluster.totalGpus, 1);
  assert.equal(summary1h.cluster.cpu.currentAvg, 40);
  assert.equal(summary1h.cluster.cpu.avg, 35); // T-20m avg(20,40)=30, T-5m avg(60,20)=40 => avg=35
  assert.equal(summary1h.cluster.vram.currentPercent, 75);
  assert.equal(summary1h.cluster.vram.avgPercent, 62.5); // 50% and 75%
  assert.equal(summary1h.cluster.vram.peakPercent, 75);
  assert.equal(summary1h.cluster.gpuMemUtil.avg, 40); // 30% and 50%
  assert.equal(summary1h.cluster.gpuMemUtil.peak, 50);
  assert.equal(summary1h.cluster.gpuCompute.avg, 60); // 50% and 70%

  const simHost = summary1h.hosts["sim_eval8"];
  assert.equal(simHost.cpu.avg, 30);
  assert.equal(simHost.cpu.peak, 40);
  assert.equal(simHost.gpus.length, 1);
  assert.equal(simHost.gpus[0].vramAvg, 62.5);
  assert.equal(simHost.gpus[0].vramPeak, 75);
  assert.equal(simHost.gpus[0].memUtilAvg, 40);
  assert.equal(simHost.gpus[0].memUtilPeak, 50);

  // 24h window includes T-10h peak (100% VRAM, 95% memUtil, 98% gpuUtil)
  const summary24h = summarizeResourceStats(restored, latestHosts, {
    window: "24h",
    now: base,
  });
  assert.equal(summary24h.cluster.vram.peakPercent, 100);
  assert.equal(summary24h.cluster.gpuMemUtil.peak, 95);
  assert.equal(summary24h.cluster.gpuCompute.peak, 98);
});

test("systemRoutes exposes GET /api/resource-stats cleanly", async () => {
  let receivedArgs = null;
  let status = 0;
  let body = null;
  const headers = {};
  const handler = systemRoutes(() => ({
    jsonResponse: (_res, s, payload) => {
      status = s;
      body = payload;
    },
    getResourceStatsSummary: (args) => {
      receivedArgs = args;
      return { ok: true, window: args.window, cluster: { totalGpus: 2 }, hosts: {} };
    },
  }));
  const handled = await handler(
    { method: "GET" },
    { setHeader: (k, v) => { headers[k] = v; } },
    new URL("http://127.0.0.1:4815/api/resource-stats?window=6h&maxPoints=24"),
  );
  assert.equal(handled, true);
  assert.equal(status, 200);
  assert.equal(headers["Cache-Control"], "no-store");
  assert.deepEqual(receivedArgs, { window: "6h", maxPoints: 24 });
  assert.equal(body.ok, true);
  assert.equal(body.window, "6h");
});
