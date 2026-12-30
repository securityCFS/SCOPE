function round1(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Math.round(value * 10) / 10;
}

function cleanCmd(value, maxLen = 220) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function normPath(value) {
  return String(value || "").replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

const WINDOW_SECONDS = {
  "15m": 900,
  "1h": 3600,
  "6h": 21600,
  "24h": 86400,
};

/**
 * Classify a single GPU using both instant snapshot metrics, rolling window
 * averages/peaks (15m/1h/6h/24h), and live compute process PIDs so agents
 * never confuse a momentary checkpoint pause with a truly idle GPU, never
 * lock out an empty GPU whose previous job already exited, and never falsely
 * penalize a newly-launched high-utilization job for pre-launch idle history.
 */
export function classifyGpuEfficiency(
  gpu,
  { gpuPids = [], hostCpu = null, activeElapsedSec = 0, windowSec = 3600 } = {},
) {
  const vramCurrent = Number(gpu?.vramPercent ?? 0);
  const vramAvg = Number(gpu?.vramAvg ?? vramCurrent);
  const vramPeak = Number(gpu?.vramPeak ?? vramCurrent);
  const utilCurrent = Number(gpu?.utilization ?? 0);
  const utilAvg = Number(gpu?.gpuUtilAvg ?? utilCurrent);
  const utilPeak = Number(gpu?.gpuUtilPeak ?? utilCurrent);
  const memUtilAvg =
    gpu?.memUtilAvg !== null && gpu?.memUtilAvg !== undefined
      ? Number(gpu.memUtilAvg)
      : gpu?.memoryUtilization !== null && gpu?.memoryUtilization !== undefined
        ? Number(gpu.memoryUtilization)
        : null;
  const usedMiB = Number(gpu?.memoryUsed ?? 0);
  const totalMiB = Number(gpu?.memoryTotal ?? 0);
  const hasProcess = gpuPids.length > 0;

  // 1. Truly idle: either completely empty right now (0 compute PIDs, <512 MiB VRAM,
  //    <5% current & window-average SM compute — even if an older job exited earlier
  //    in the window), or only holding a tiny <512 MiB Xorg/display context with no spikes.
  const emptyAfterPriorExit =
    !hasProcess && usedMiB < 512 && vramCurrent < 5 && utilCurrent < 5 && utilAvg < 5;
  const quietDisplayContext =
    usedMiB < 512 &&
    vramCurrent < 5 &&
    vramAvg < 5 &&
    utilCurrent < 5 &&
    utilAvg < 5 &&
    utilPeak < 15;
  if (emptyAfterPriorExit || quietDisplayContext) {
    return {
      state: "truly_idle",
      bottleneck: null,
      allocatable: true,
      headroomFactor: null,
      effectiveUtilAvg: utilAvg,
      effectiveVramAvg: vramAvg,
    };
  }

  // 2. Freshly launched job (< 3 min): still compiling XLA/Triton/torch.compile or loading weights.
  if (hasProcess && activeElapsedSec > 0 && activeElapsedSec < 180) {
    return {
      state: "warming_up",
      bottleneck: null,
      allocatable: false,
      headroomFactor: null,
      effectiveUtilAvg: Math.max(utilAvg, utilCurrent),
      effectiveVramAvg: Math.max(vramAvg, vramCurrent),
    };
  }

  // Duty-cycle adjustment when a live job started more recently than the rolling window span
  // (e.g. a 7-minute job running at 95% inside a 60-minute window has raw 1h avg ~11%).
  // Clamping by utilPeak / vramPeak guarantees a genuinely idle/stalled job is never inflated.
  const dutyScale =
    hasProcess && activeElapsedSec >= 180 && windowSec > activeElapsedSec
      ? Math.min(8, windowSec / activeElapsedSec)
      : 1;
  const effectiveUtilAvg =
    dutyScale > 1
      ? round1(Math.max(utilAvg, Math.min(100, Math.min(utilPeak || 100, utilAvg * dutyScale))))
      : utilAvg;
  const effectiveVramAvg =
    dutyScale > 1
      ? round1(Math.max(vramAvg, Math.min(100, Math.min(vramPeak || 100, vramAvg * dutyScale))))
      : vramAvg;
  const effectiveMemUtilAvg =
    memUtilAvg !== null && dutyScale > 1
      ? round1(Math.min(100, memUtilAvg * dutyScale))
      : memUtilAvg;

  // 3. Momentary checkpoint / epoch / eval pause: instant SM compute is ~0%, but either an active
  //    process/VRAM allocation is still resident OR window-average compute is substantial (>=20%).
  if (
    utilCurrent < 5 &&
    (effectiveUtilAvg >= 20 || utilPeak >= 45) &&
    (hasProcess || vramCurrent >= 10 || usedMiB >= 1024 || utilAvg >= 20)
  ) {
    return {
      state: "transient_pause_do_not_hijack",
      bottleneck: "checkpoint_or_eval_boundary",
      allocatable: false,
      headroomFactor: null,
      effectiveUtilAvg,
      effectiveVramAvg,
    };
  }

  // 4. VRAM hoarding / stalled compute: >=10% VRAM (or >=2 GiB) with <10% active-duty SM compute.
  if (
    (vramCurrent >= 10 || effectiveVramAvg >= 10 || usedMiB >= 2048) &&
    effectiveUtilAvg < 10 &&
    (dutyScale > 1 ? utilCurrent < 15 : utilPeak < 25)
  ) {
    return {
      state: "vram_hoarding_idle_compute",
      bottleneck: "stalled_or_sequential_low_compute",
      allocatable: false,
      headroomFactor:
        totalMiB > 0 && usedMiB > 0
          ? round1(Math.max(1, (totalMiB * 0.82) / Math.max(usedMiB, 512)))
          : null,
      effectiveUtilAvg,
      effectiveVramAvg,
    };
  }

  // 5. Underutilized active compute (<35% active-duty SM & memory-bus utilization).
  if (effectiveUtilAvg < 35 && (effectiveMemUtilAvg === null || effectiveMemUtilAvg < 35)) {
    const cpuAvg = Number(hostCpu?.avg ?? hostCpu?.current ?? 0);
    const cores = Number(hostCpu?.cores ?? 0);
    const load1 = Number(hostCpu?.load1 ?? 0);
    const cpuBound = cpuAvg >= 65 || (cores > 0 && load1 >= cores * 0.75);
    const underBatched = !cpuBound && effectiveVramAvg < 45;
    return {
      state: "underutilized_compute",
      bottleneck: cpuBound
        ? "cpu_or_dataloader_bottleneck"
        : underBatched
          ? "underbatched_low_occupancy"
          : "sync_or_io_stall",
      allocatable: false,
      headroomFactor:
        totalMiB > 0 && usedMiB > 0
          ? round1(Math.max(1, (totalMiB * 0.82) / Math.max(usedMiB, 512)))
          : null,
      effectiveUtilAvg,
      effectiveVramAvg,
    };
  }

  return {
    state:
      effectiveUtilAvg >= 65 || (effectiveMemUtilAvg !== null && effectiveMemUtilAvg >= 50)
        ? "well_saturated"
        : "healthy_active",
    bottleneck: null,
    allocatable: false,
    headroomFactor: null,
    effectiveUtilAvg,
    effectiveVramAvg,
  };
}

function buildWorkloadRecommendations(diagnosis, { headroomFactor, idleSiblingGpus, kind }) {
  const tips = [];
  if (diagnosis === "vram_hoarding_idle_compute") {
    tips.push(
      "GPU holds VRAM while average SM compute is <10%: check for hung DDP/NCCL barrier, paused interactive REPL/notebook, or sequential single-env evaluation loop.",
    );
    if (kind === "evaluation") {
      tips.push("Vectorize evaluation environments (num_envs >= 16-64) or run multiple eval seeds in parallel.");
    }
  } else if (diagnosis === "cpu_or_dataloader_bottleneck") {
    tips.push(
      "GPU compute is <35% while host CPU load is high: profile DataLoader (num_workers, pin_memory=True, persistent_workers=True) or move physics/env rollouts to GPU/vectorized workers.",
    );
  } else if (diagnosis === "underbatched_low_occupancy") {
    const scaleHint =
      headroomFactor && headroomFactor >= 1.6
        ? ` (~${Math.min(8, Math.floor(headroomFactor))}x VRAM headroom available)`
        : "";
    tips.push(
      `Both average GPU compute (<35%) and VRAM (<45%) are low${scaleHint}: increase batch_size / num_envs, enable torch.compile, or pack 2-3 independent seeds onto the same GPU.`,
    );
  } else if (diagnosis === "sync_or_io_stall") {
    tips.push(
      "VRAM is allocated (>=45%) and CPU is not saturated, yet average GPU compute is <35%: check frequent disk checkpointing, synchronous video rendering/eval inside train steps, or slow shared-FS reads.",
    );
  }
  if (idleSiblingGpus.length > 0) {
    tips.push(
      `Same host has ${idleSiblingGpus.length} truly idle sibling GPU(s) (CUDA_VISIBLE_DEVICES=${idleSiblingGpus.join(",")}): scale out with torchrun --nproc_per_node or dispatch parallel seed/ablation runs.`,
    );
  }
  return tips;
}

/**
 * Combines rolling time-series `summarizeResourceStats` output with live host
 * workloads/processes to produce actionable placement & utilization diagnostics
 * for experiment agents.
 */
export function diagnoseClusterCompute(
  statsSummary,
  liveHosts = [],
  { host = "", cwd = "", onlyActionable = false } = {},
) {
  const windowKey = statsSummary?.window || "1h";
  const hostsMap = statsSummary?.hosts || {};
  const liveByAlias = new Map(
    (Array.isArray(liveHosts) ? liveHosts : [])
      .filter((item) => item && item.alias)
      .map((item) => [item.alias, item]),
  );

  const requestedHosts = String(host || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const hostFilterSet = requestedHosts.length > 0 ? new Set(requestedHosts) : null;
  const targetCwdNorm = normPath(cwd);

  let totalGpus = 0;
  let trulyIdleGpus = 0;
  let transientPauseGpus = 0;
  let underutilizedGpus = 0;
  let healthyActiveGpus = 0;
  const idleFullNodes = [];
  const placementRecommendations = [];
  const alerts = [];
  const hostDiagnostics = [];
  const matchingWorkloads = [];

  const allAliases = Object.keys(hostsMap).sort();

  for (const alias of allAliases) {
    const statHost = hostsMap[alias];
    const liveHost = liveByAlias.get(alias) || null;
    if (!statHost?.reachable) continue;

    const gpus = Array.isArray(statHost.gpus) ? statHost.gpus : [];
    const workloads = Array.isArray(liveHost?.workloads) ? liveHost.workloads : [];
    const nominalWindowSec = WINDOW_SECONDS[windowKey] || 3600;
    const series = Array.isArray(statHost.series) ? statHost.series : [];
    const observedSpanSec =
      series.length >= 2
        ? Math.max(60, Math.round((Number(series[series.length - 1]?.ts ?? 0) - Number(series[0]?.ts ?? 0)) / 1000))
        : nominalWindowSec;
    const effectiveWindowSec = Math.min(nominalWindowSec, observedSpanSec);

    // Map GPU index -> active PIDs and max workload elapsed seconds
    const pidsByGpu = new Map();
    const maxElapsedByGpu = new Map();
    for (const wl of workloads) {
      const wlElapsed = Math.max(0, Number(wl?.elapsedSeconds ?? 0));
      for (const g of Array.isArray(wl?.gpus) ? wl.gpus : []) {
        if (Number.isInteger(g?.index)) {
          const list = pidsByGpu.get(g.index) || [];
          if (g.pid && !list.includes(g.pid)) list.push(g.pid);
          pidsByGpu.set(g.index, list);
          if (wlElapsed > (maxElapsedByGpu.get(g.index) || 0)) {
            maxElapsedByGpu.set(g.index, wlElapsed);
          }
        }
      }
    }

    const classifiedGpus = gpus.map((gpu) => {
      const gpuPids = pidsByGpu.get(gpu.index) || [];
      const activeElapsedSec = maxElapsedByGpu.get(gpu.index) || 0;
      const eff = classifyGpuEfficiency(gpu, {
        gpuPids,
        hostCpu: statHost.cpu,
        activeElapsedSec,
        windowSec: effectiveWindowSec,
      });
      return {
        index: gpu.index,
        name: gpu.name,
        memoryUsedMiB: gpu.memoryUsed,
        memoryTotalMiB: gpu.memoryTotal,
        vramCurrentPct: gpu.vramPercent,
        vramAvgPct: gpu.vramAvg,
        vramEffectiveAvgPct: eff.effectiveVramAvg,
        vramPeakPct: gpu.vramPeak,
        gpuUtilCurrentPct: gpu.utilization,
        gpuUtilAvgPct: gpu.gpuUtilAvg,
        gpuUtilEffectiveAvgPct: eff.effectiveUtilAvg,
        gpuUtilPeakPct: gpu.gpuUtilPeak,
        memUtilAvgPct: gpu.memUtilAvg,
        samples: gpu.samples,
        activePids: gpuPids,
        state: eff.state,
        bottleneck: eff.bottleneck,
        allocatable: eff.allocatable,
        headroomFactor: eff.headroomFactor,
      };
    });

    const idleIndices = classifiedGpus.filter((g) => g.state === "truly_idle").map((g) => g.index);
    const transientIndices = classifiedGpus
      .filter((g) => g.state === "transient_pause_do_not_hijack")
      .map((g) => g.index);
    const hoardingIndices = classifiedGpus
      .filter((g) => g.state === "vram_hoarding_idle_compute")
      .map((g) => g.index);
    const underutilIndices = classifiedGpus
      .filter((g) => g.state === "underutilized_compute" || g.state === "vram_hoarding_idle_compute")
      .map((g) => g.index);
    const healthyIndices = classifiedGpus
      .filter(
        (g) =>
          g.state === "healthy_active" ||
          g.state === "well_saturated" ||
          g.state === "warming_up",
      )
      .map((g) => g.index);

    totalGpus += classifiedGpus.length;
    trulyIdleGpus += idleIndices.length;
    transientPauseGpus += transientIndices.length;
    underutilizedGpus += underutilIndices.length;
    healthyActiveGpus += healthyIndices.length;

    let hostStatus = "cpu_only";
    if (classifiedGpus.length > 0) {
      if (idleIndices.length === classifiedGpus.length) {
        hostStatus = "idle_node";
        idleFullNodes.push(alias);
      } else if (
        Number(statHost.gpuCompute?.current ?? 0) < 5 &&
        transientIndices.length > 0 &&
        idleIndices.length === 0
      ) {
        hostStatus = "transiently_quiet_active";
      } else if (underutilIndices.length > 0 && healthyIndices.length === 0) {
        hostStatus = idleIndices.length > 0 ? "underutilized_with_idle_gpus" : "underutilized";
      } else if (idleIndices.length > 0) {
        hostStatus = "partially_idle";
      } else {
        hostStatus = "healthy_busy";
      }
    }

    if (idleIndices.length > 0) {
      const firstIdle = classifiedGpus.find((g) => g.state === "truly_idle");
      const perGpuMiB = firstIdle?.memoryTotalMiB || 0;
      placementRecommendations.push({
        host: alias,
        hostname: statHost.hostname || alias,
        gpuModel: firstIdle?.name || "GPU",
        trulyIdleGpuCount: idleIndices.length,
        totalGpuCount: classifiedGpus.length,
        trulyIdleGpuIndices: idleIndices,
        suggestedCudaVisibleDevices: idleIndices.join(","),
        perGpuVramMiB: perGpuMiB,
        totalFreeIdleVramMiB: idleIndices.length * perGpuMiB,
        transientPauseGpuIndices: transientIndices,
        hostCpuAvgPct: statHost.cpu?.avg ?? null,
        hostCpuCores: statHost.cpu?.cores ?? null,
        hostRamFreeMiB:
          statHost.ram?.totalMiB && statHost.ram?.usedMiB !== null
            ? Math.max(0, statHost.ram.totalMiB - statHost.ram.usedMiB)
            : null,
        fullNodeIdle: idleIndices.length === classifiedGpus.length,
      });
    }

    if (classifiedGpus.length > 0 && idleIndices.length === classifiedGpus.length) {
      const model = classifiedGpus[0]?.name || "GPU";
      alerts.push({
        severity: "opportunity",
        kind: "idle_full_node",
        host: alias,
        summary: `Host '${alias}' is 100% idle over ${windowKey}: ${classifiedGpus.length}x ${model} (CUDA_VISIBLE_DEVICES=${idleIndices.join(",")}) available for experiments or parallel sweeps.`,
      });
    } else if (transientIndices.length > 0 && Number(statHost.gpuCompute?.current ?? 0) < 5) {
      alerts.push({
        severity: "caution",
        kind: "transient_pause_do_not_hijack",
        host: alias,
        summary: `Host '${alias}' GPUs [${transientIndices.join(",")}] show 0% instant compute right now, but ${windowKey} average is ${statHost.gpuCompute?.avg ?? "?"}% (VRAM ${statHost.vram?.currentPercent ?? "?"}%). Active job is between epochs/checkpoints — do NOT treat as idle.`,
      });
    }

    // Audit active workloads on this host
    const gpuByIndex = new Map(classifiedGpus.map((g) => [g.index, g]));
    const auditedWorkloads = workloads.map((wl) => {
      const indices = [
        ...new Set(
          (Array.isArray(wl?.gpus) ? wl.gpus : [])
            .map((g) => g?.index)
            .filter((idx) => Number.isInteger(idx)),
        ),
      ].sort((a, b) => a - b);
      const occupied = indices.map((idx) => gpuByIndex.get(idx)).filter(Boolean);
      const elapsedSec = Number(wl?.elapsedSeconds ?? 0);
      const avgUtil =
        occupied.length > 0
          ? round1(
              occupied.reduce(
                (acc, g) => acc + Number(g.gpuUtilEffectiveAvgPct ?? g.gpuUtilAvgPct ?? 0),
                0,
              ) / occupied.length,
            )
          : null;
      const avgVramPct =
        occupied.length > 0
          ? round1(
              occupied.reduce(
                (acc, g) => acc + Number(g.vramEffectiveAvgPct ?? g.vramAvgPct ?? 0),
                0,
              ) / occupied.length,
            )
          : null;
      const avgHeadroom =
        occupied.length > 0
          ? round1(
              occupied.reduce((acc, g) => acc + Number(g.headroomFactor ?? 1), 0) / occupied.length,
            )
          : null;

      let diagnosis = "cpu_workload";
      if (occupied.length > 0) {
        if (elapsedSec > 0 && elapsedSec < 180 && (avgUtil ?? 0) < 35) {
          diagnosis = "warming_up";
        } else if (occupied.every((g) => g.state === "vram_hoarding_idle_compute")) {
          diagnosis = "vram_hoarding_idle_compute";
        } else if (occupied.some((g) => g.bottleneck === "cpu_or_dataloader_bottleneck")) {
          diagnosis = "cpu_or_dataloader_bottleneck";
        } else if (occupied.some((g) => g.bottleneck === "underbatched_low_occupancy")) {
          diagnosis = "underbatched_low_occupancy";
        } else if (occupied.some((g) => g.bottleneck === "sync_or_io_stall")) {
          diagnosis = "sync_or_io_stall";
        } else {
          diagnosis = "healthy";
        }
      }

      const suggestions =
        occupied.length > 0 && diagnosis !== "warming_up"
          ? buildWorkloadRecommendations(diagnosis, {
              headroomFactor: avgHeadroom,
              idleSiblingGpus: idleIndices,
              kind: wl?.kind || "training",
            })
          : [];

      const wlCwd = String(wl?.cwd || "");
      const matchesCwd = Boolean(
        targetCwdNorm && wlCwd && normPath(wlCwd).startsWith(targetCwdNorm),
      );

      const record = {
        host: alias,
        pid: wl?.pid ?? null,
        kind: wl?.kind || "training",
        cwd: wlCwd,
        cmdline: cleanCmd(wl?.cmdline),
        elapsedMinutes: round1(elapsedSec / 60),
        gpuIndices: indices,
        gpuMemoryMiB: Number(wl?.gpuMemoryMiB ?? 0),
        windowGpuUtilAvgPct: avgUtil,
        windowVramAvgPct: avgVramPct,
        estimatedBatchHeadroomFactor: avgHeadroom,
        diagnosis,
        matchesCallerCwd: matchesCwd,
        suggestions,
      };
      if (matchesCwd) matchingWorkloads.push(record);
      if (
        diagnosis === "vram_hoarding_idle_compute" ||
        diagnosis === "cpu_or_dataloader_bottleneck" ||
        diagnosis === "underbatched_low_occupancy" ||
        diagnosis === "sync_or_io_stall"
      ) {
        alerts.push({
          severity: "warning",
          kind: diagnosis,
          host: alias,
          pid: record.pid,
          cwd: record.cwd,
          summary: `Low utilization (${diagnosis}) on '${alias}' GPUs [${indices.join(",")}] (PID ${record.pid}, ${record.elapsedMinutes}m): ${windowKey} avg GPU compute=${avgUtil}% / avg VRAM=${avgVramPct}%. ${suggestions[0] || ""}`.trim(),
        });
      }
      return record;
    });

    // Also emit an alert if GPUs have hoarding/underutilization without an attributed ps workload (e.g. container namespace PID)
    if (hoardingIndices.length > 0 && auditedWorkloads.length === 0) {
      const sample = hoardingIndices.map((idx) => gpuByIndex.get(idx)).filter(Boolean);
      const avgU = round1(
        sample.reduce((a, g) => a + Number(g.gpuUtilAvgPct ?? 0), 0) / sample.length,
      );
      const avgV = round1(
        sample.reduce((a, g) => a + Number(g.vramAvgPct ?? 0), 0) / sample.length,
      );
      alerts.push({
        severity: "warning",
        kind: "vram_hoarding_idle_compute",
        host: alias,
        summary: `Host '${alias}' GPUs [${hoardingIndices.join(",")}] hold VRAM (${avgV}% avg) with only ${avgU}% average GPU compute over ${windowKey} (possible container/background process holding VRAM idle).`,
      });
    }

    if (hostFilterSet && !hostFilterSet.has(alias)) continue;
    const isActionable =
      hostStatus === "idle_node" ||
      hostStatus === "partially_idle" ||
      hostStatus === "underutilized" ||
      hostStatus === "underutilized_with_idle_gpus" ||
      auditedWorkloads.some((w) => w.suggestions.length > 0);
    if (onlyActionable && !isActionable) continue;

    hostDiagnostics.push({
      host: alias,
      hostname: statHost.hostname || alias,
      status: hostStatus,
      samples: statHost.samples,
      gpuCount: classifiedGpus.length,
      trulyIdleGpuIndices: idleIndices,
      suggestedCudaVisibleDevices: idleIndices.length ? idleIndices.join(",") : null,
      transientPauseGpuIndices: transientIndices,
      underutilizedGpuIndices: underutilIndices,
      cpu: {
        currentPct: statHost.cpu?.current ?? null,
        avgPct: statHost.cpu?.avg ?? null,
        peakPct: statHost.cpu?.peak ?? null,
        cores: statHost.cpu?.cores ?? null,
        load1: statHost.cpu?.load1 ?? null,
      },
      ram: {
        usedMiB: statHost.ram?.usedMiB ?? null,
        totalMiB: statHost.ram?.totalMiB ?? null,
        currentPct: statHost.ram?.currentPercent ?? null,
        avgPct: statHost.ram?.avgPercent ?? null,
      },
      vram: {
        usedMiB: statHost.vram?.usedMiB ?? null,
        totalMiB: statHost.vram?.totalMiB ?? null,
        currentPct: statHost.vram?.currentPercent ?? null,
        avgPct: statHost.vram?.avgPercent ?? null,
        peakPct: statHost.vram?.peakPercent ?? null,
      },
      gpuCompute: {
        currentPct: statHost.gpuCompute?.current ?? null,
        avgPct: statHost.gpuCompute?.avg ?? null,
        peakPct: statHost.gpuCompute?.peak ?? null,
      },
      gpuMemBandwidth: {
        currentPct: statHost.gpuMemUtil?.current ?? null,
        avgPct: statHost.gpuMemUtil?.avg ?? null,
        peakPct: statHost.gpuMemUtil?.peak ?? null,
      },
      gpus: classifiedGpus,
      workloads: auditedWorkloads,
    });
  }

  placementRecommendations.sort(
    (a, b) =>
      Number(b.fullNodeIdle) - Number(a.fullNodeIdle) ||
      b.totalFreeIdleVramMiB - a.totalFreeIdleVramMiB ||
      b.trulyIdleGpuCount - a.trulyIdleGpuCount,
  );

  return {
    ok: true,
    window: windowKey,
    updatedAt: statsSummary?.updatedAt || new Date().toISOString(),
    clusterSummary: {
      onlineHosts: statsSummary?.cluster?.onlineHosts ?? 0,
      gpuHosts: statsSummary?.cluster?.gpuHosts ?? 0,
      totalCores: statsSummary?.cluster?.totalCores ?? 0,
      totalGpus,
      trulyIdleGpus,
      transientPauseGpus,
      underutilizedGpus,
      healthyActiveGpus,
      idleFullNodes,
      clusterGpuComputeAvgPct: statsSummary?.cluster?.gpuCompute?.avg ?? null,
      clusterGpuComputeCurrentPct: statsSummary?.cluster?.gpuCompute?.currentAvg ?? null,
      clusterVramAvgPct: statsSummary?.cluster?.vram?.avgPercent ?? null,
      clusterVramFreeMiB: statsSummary?.cluster?.vram?.freeMiB ?? null,
      clusterCpuAvgPct: statsSummary?.cluster?.cpu?.avg ?? null,
    },
    placementRecommendations,
    ...(targetCwdNorm ? { matchingWorkloads } : {}),
    alerts,
    hosts: hostDiagnostics,
  };
}
