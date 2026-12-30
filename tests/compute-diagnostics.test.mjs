import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyGpuEfficiency, diagnoseClusterCompute } from "../bridge/compute-diagnostics.mjs";
import { seedBundledScopeSkills } from "../bridge/local/cli-unification.mjs";
import { pythonExecutable } from "../bridge/local/python-probe.mjs";
import { createMcpHandler, MCP_TOOLS } from "../bridge/mcp/subagent-server.mjs";
import { summarizeResourceStats, updateResourceStatsHistory } from "../bridge/resource-stats.mjs";
import { mkdtempSync, existsSync, rmSync } from "node:fs";

test("classifyGpuEfficiency distinguishes truly idle, transient checkpoint pause, VRAM hoarding, CPU bottleneck, and underbatched GPUs", () => {
  const idle = classifyGpuEfficiency(
    {
      index: 0,
      memoryUsed: 4,
      memoryTotal: 81920,
      vramPercent: 0,
      vramAvg: 0,
      vramPeak: 0,
      utilization: 0,
      gpuUtilAvg: 0,
      gpuUtilPeak: 0,
      memUtilAvg: 0,
    },
    { gpuPids: [] },
  );
  assert.equal(idle.state, "truly_idle");
  assert.equal(idle.allocatable, true);

  // Instant 0% right now, 1h avg 69% & VRAM 67% -> transient pause, NEVER hijack!
  const transient = classifyGpuEfficiency(
    {
      index: 0,
      memoryUsed: 54000,
      memoryTotal: 81920,
      vramPercent: 66,
      vramAvg: 63,
      vramPeak: 78,
      utilization: 0,
      gpuUtilAvg: 69,
      gpuUtilPeak: 100,
      memUtilAvg: 18,
    },
    { gpuPids: [4102] },
  );
  assert.equal(transient.state, "transient_pause_do_not_hijack");
  assert.equal(transient.allocatable, false);

  // Holding 12 GiB VRAM with 1% avg SM compute -> VRAM hoarding / stalled eval
  const hoarding = classifyGpuEfficiency(
    {
      index: 1,
      memoryUsed: 12288,
      memoryTotal: 24564,
      vramPercent: 50,
      vramAvg: 50,
      vramPeak: 50,
      utilization: 0,
      gpuUtilAvg: 1.2,
      gpuUtilPeak: 4,
      memUtilAvg: 0,
    },
    { gpuPids: [8812] },
  );
  assert.equal(hoarding.state, "vram_hoarding_idle_compute");
  assert.equal(hoarding.allocatable, false);

  // Low GPU compute (18%) + high host CPU (82%) -> CPU / DataLoader bottleneck
  const cpuBound = classifyGpuEfficiency(
    {
      index: 2,
      memoryUsed: 8192,
      memoryTotal: 24564,
      vramPercent: 33,
      vramAvg: 33,
      vramPeak: 35,
      utilization: 18,
      gpuUtilAvg: 19,
      gpuUtilPeak: 40,
      memUtilAvg: 5,
    },
    { gpuPids: [9921], hostCpu: { avg: 82, cores: 32, load1: 29 } },
  );
  assert.equal(cpuBound.state, "underutilized_compute");
  assert.equal(cpuBound.bottleneck, "cpu_or_dataloader_bottleneck");

  // Low GPU compute (20%) + low VRAM (16%) + low CPU (15%) -> underbatched with ~5x VRAM headroom
  const underBatched = classifyGpuEfficiency(
    {
      index: 3,
      memoryUsed: 4000,
      memoryTotal: 24564,
      vramPercent: 16,
      vramAvg: 16,
      vramPeak: 18,
      utilization: 20,
      gpuUtilAvg: 20,
      gpuUtilPeak: 30,
      memUtilAvg: 6,
    },
    { gpuPids: [9922], hostCpu: { avg: 15, cores: 64, load1: 4 } },
  );
  assert.equal(underBatched.state, "underutilized_compute");
  assert.equal(underBatched.bottleneck, "underbatched_low_occupancy");
  assert.ok(underBatched.headroomFactor >= 4.5);

  // Empty GPU (0 PIDs, 0 MiB VRAM, 0% current & <5% avg compute) after an older job exited 50m ago -> truly_idle (not transient_pause)
  const exitedPriorJob = classifyGpuEfficiency(
    {
      index: 4,
      memoryUsed: 0,
      memoryTotal: 81920,
      vramPercent: 0,
      vramAvg: 13.3,
      vramPeak: 68,
      utilization: 0,
      gpuUtilAvg: 0.9,
      gpuUtilPeak: 53,
      memUtilAvg: 0.3,
    },
    { gpuPids: [] },
  );
  assert.equal(exitedPriorJob.state, "truly_idle");
  assert.equal(exitedPriorJob.allocatable, true);

  // Newly-launched 7-minute job running at 98% compute / 72% VRAM inside a 60-minute window (raw 1h avg 8%) -> duty-adjusted healthy!
  const freshHighUtilJob = classifyGpuEfficiency(
    {
      index: 5,
      memoryUsed: 59000,
      memoryTotal: 81920,
      vramPercent: 72,
      vramAvg: 24.2,
      vramPeak: 72,
      utilization: 98,
      gpuUtilAvg: 8.5,
      gpuUtilPeak: 98,
      memUtilAvg: 11,
    },
    { gpuPids: [2943392], activeElapsedSec: 414, windowSec: 3600 },
  );
  assert.equal(freshHighUtilJob.state, "well_saturated");
  assert.equal(freshHighUtilJob.bottleneck, null);
});

test("diagnoseClusterCompute ranks idle nodes, protects transient-pause nodes, and audits low-utilization workloads", () => {
  const t0 = Date.now() - 20 * 60_000;
  const t1 = Date.now() - 1 * 60_000;

  let history = updateResourceStatsHistory(
    null,
    [
      {
        alias: "idle-a800",
        hostname: "node-a800-idle",
        reachable: true,
        cpu: { utilization: 1, cores: 128, memoryUsedMiB: 20000, memoryTotalMiB: 512000, memoryPercent: 4 },
        gpus: [
          { index: 0, name: "NVIDIA A800-80GB", memoryUsed: 2, memoryTotal: 81920, utilization: 0, memoryUtilization: 0 },
          { index: 1, name: "NVIDIA A800-80GB", memoryUsed: 2, memoryTotal: 81920, utilization: 0, memoryUtilization: 0 },
        ],
      },
      {
        alias: "ckpt-pause-node",
        hostname: "node-a800-busy",
        reachable: true,
        cpu: { utilization: 12, cores: 128, memoryUsedMiB: 120000, memoryTotalMiB: 512000, memoryPercent: 23 },
        gpus: [
          { index: 0, name: "NVIDIA A800-80GB", memoryUsed: 56000, memoryTotal: 81920, utilization: 95, memoryUtilization: 42 },
        ],
      },
      {
        alias: "low-util-4090",
        hostname: "node-4090",
        reachable: true,
        cpu: { utilization: 12, cores: 64, memoryUsedMiB: 32000, memoryTotalMiB: 256000, memoryPercent: 12 },
        gpus: [
          { index: 0, name: "NVIDIA RTX 4090", memoryUsed: 3600, memoryTotal: 24564, utilization: 18, memoryUtilization: 5 },
          { index: 1, name: "NVIDIA RTX 4090", memoryUsed: 2, memoryTotal: 24564, utilization: 0, memoryUtilization: 0 },
        ],
      },
    ],
    t0,
  );

  // At t1, ckpt-pause-node momentarily drops to 0% utilization during checkpoint save
  const liveHosts = [
    {
      alias: "idle-a800",
      hostname: "node-a800-idle",
      reachable: true,
      cpu: { utilization: 1, cores: 128, load1: 0.4, memoryUsedMiB: 20000, memoryTotalMiB: 512000, memoryPercent: 4 },
      gpus: [
        { index: 0, name: "NVIDIA A800-80GB", memoryUsed: 2, memoryTotal: 81920, utilization: 0, memoryUtilization: 0 },
        { index: 1, name: "NVIDIA A800-80GB", memoryUsed: 2, memoryTotal: 81920, utilization: 0, memoryUtilization: 0 },
      ],
      workloads: [],
    },
    {
      alias: "ckpt-pause-node",
      hostname: "node-a800-busy",
      reachable: true,
      cpu: { utilization: 10, cores: 128, load1: 8.0, memoryUsedMiB: 120000, memoryTotalMiB: 512000, memoryPercent: 23 },
      gpus: [
        { index: 0, name: "NVIDIA A800-80GB", memoryUsed: 56000, memoryTotal: 81920, utilization: 0, memoryUtilization: 0 },
      ],
      workloads: [
        {
          pid: 3100,
          kind: "training",
          cwd: "/workspace/pretrain",
          cmdline: "torchrun --nproc_per_node=1 train.py",
          elapsedSeconds: 3600,
          gpuMemoryMiB: 56000,
          gpus: [{ index: 0, memoryMiB: 56000, pid: 3100 }],
        },
      ],
    },
    {
      alias: "low-util-4090",
      hostname: "node-4090",
      reachable: true,
      cpu: { utilization: 14, cores: 64, load1: 3.2, memoryUsedMiB: 32000, memoryTotalMiB: 256000, memoryPercent: 12 },
      gpus: [
        { index: 0, name: "NVIDIA RTX 4090", memoryUsed: 3600, memoryTotal: 24564, utilization: 16, memoryUtilization: 4 },
        { index: 1, name: "NVIDIA RTX 4090", memoryUsed: 2, memoryTotal: 24564, utilization: 0, memoryUtilization: 0 },
      ],
      workloads: [
        {
          pid: 7788,
          kind: "training",
          cwd: "/workspace/rl_exp",
          cmdline: "python train_ppo.py --num-envs 4 --batch-size 32",
          elapsedSeconds: 900,
          gpuMemoryMiB: 3600,
          gpus: [{ index: 0, memoryMiB: 3600, pid: 7788 }],
        },
      ],
    },
  ];
  history = updateResourceStatsHistory(history, liveHosts, t1);
  const summary = summarizeResourceStats(history, liveHosts, { window: "1h", now: t1 });
  const diag = diagnoseClusterCompute(summary, liveHosts, { cwd: "/workspace/rl_exp" });

  assert.equal(diag.ok, true);
  assert.deepEqual(diag.clusterSummary.idleFullNodes, ["idle-a800"]);
  assert.equal(diag.clusterSummary.trulyIdleGpus, 3); // 2 on idle-a800 + 1 sibling on low-util-4090
  assert.equal(diag.clusterSummary.transientPauseGpus, 1);

  // Placement puts full idle node first and NEVER recommends ckpt-pause-node
  assert.equal(diag.placementRecommendations[0].host, "idle-a800");
  assert.equal(diag.placementRecommendations[0].suggestedCudaVisibleDevices, "0,1");
  assert.equal(
    diag.placementRecommendations.some((r) => r.host === "ckpt-pause-node"),
    false,
  );

  // Matching workload highlights underbatched RL job and suggests both batch scaling + idle sibling GPU 1
  assert.equal(diag.matchingWorkloads.length, 1);
  assert.equal(diag.matchingWorkloads[0].diagnosis, "underbatched_low_occupancy");
  assert.ok(diag.matchingWorkloads[0].suggestions.some((s) => s.includes("batch_size")));
  assert.ok(diag.matchingWorkloads[0].suggestions.some((s) => s.includes("CUDA_VISIBLE_DEVICES=1")));
});

test("compute_overview MCP tool, check_compute.py CLI, and seedBundledScopeSkills work end-to-end", async (t) => {
  assert.ok(MCP_TOOLS.some((tool) => tool.name === "compute_overview"));

  const fakePayload = {
    ok: true,
    window: "15m",
    clusterSummary: {
      onlineHosts: 2,
      gpuHosts: 2,
      totalCores: 192,
      totalGpus: 16,
      trulyIdleGpus: 8,
      transientPauseGpus: 0,
      underutilizedGpus: 2,
      healthyActiveGpus: 6,
      idleFullNodes: ["baidu3"],
      clusterGpuComputeAvgPct: 31.4,
      clusterVramAvgPct: 38.2,
      clusterCpuAvgPct: 12.0,
    },
    placementRecommendations: [
      {
        host: "baidu3",
        gpuModel: "NVIDIA A800-80GB",
        trulyIdleGpuCount: 8,
        totalGpuCount: 8,
        trulyIdleGpuIndices: [0, 1, 2, 3, 4, 5, 6, 7],
        suggestedCudaVisibleDevices: "0,1,2,3,4,5,6,7",
        perGpuVramMiB: 81920,
        totalFreeIdleVramMiB: 655360,
        hostCpuAvgPct: 0.2,
        fullNodeIdle: true,
      },
    ],
    alerts: [
      {
        severity: "opportunity",
        kind: "idle_full_node",
        host: "baidu3",
        summary: "Host 'baidu3' is 100% idle over 15m.",
      },
    ],
    hosts: [],
  };

  let lastUrl = "";
  const server = createServer((req, res) => {
    lastUrl = req.url || "";
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(fakePayload));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const bridgeUrl = `http://127.0.0.1:${server.address().port}`;
  const tempHome = mkdtempSync(path.join(os.tmpdir(), "scope-compute-skill-"));
  t.after(() => {
    server.close();
    rmSync(tempHome, { recursive: true, force: true });
  });

  // 1. Verify MCP compute_overview call forwards default parent cwd & window
  const handler = createMcpHandler({
    bridgeUrl,
    env: { SCOPE_PARENT_CWD: "/workspace/my-exp" },
  });
  const mcpRes = await handler({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "compute_overview", arguments: { window: "15m", onlyActionable: true } },
  });
  assert.equal(mcpRes.result.isError, undefined);
  assert.match(lastUrl, /\/api\/resource-stats\/diagnose\?/);
  assert.match(lastUrl, /window=15m/);
  assert.match(lastUrl, /onlyActionable=1/);
  assert.match(lastUrl, /cwd=%2Fworkspace%2Fmy-exp/);

  // 2. Verify seedBundledScopeSkills seeds scope-compute-utilization into ~/.agents/skills
  const seeded = seedBundledScopeSkills(tempHome);
  assert.ok(seeded.includes("scope-compute-utilization"));
  const scriptPath = path.join(
    tempHome,
    ".agents",
    "skills",
    "scope-compute-utilization",
    "scripts",
    "check_compute.py",
  );
  assert.equal(existsSync(scriptPath), true);

  // 3. Verify check_compute.py CLI renders clean Markdown against SCOPE Bridge
  const cliRun = await new Promise((resolve) => {
    const child = spawn(
      pythonExecutable(),
      [scriptPath, "--bridge-url", bridgeUrl, "--window", "15m"],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => {
      stdout += c;
    });
    child.stderr.setEncoding("utf8").on("data", (c) => {
      stderr += c;
    });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  assert.equal(cliRun.status, 0, cliRun.stderr);
  assert.match(cliRun.stdout, /baidu3/);
  assert.match(cliRun.stdout, /0,1,2,3,4,5,6,7/);
});
