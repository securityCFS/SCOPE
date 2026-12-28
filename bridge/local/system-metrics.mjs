import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";

function clampPercent(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, Math.round(num)));
}

export function parseOptionalPercent(raw) {
  const text = String(raw ?? "").trim();
  if (!text || /n\/?a|not supported/i.test(text)) return null;
  const num = Number(text);
  return Number.isFinite(num) ? clampPercent(num) : null;
}

export function parseNvidiaSmiCsv(output) {
  const gpus = [];
  for (const rawLine of String(output || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const fields = line.split(",").map((item) => item.trim());
    if (fields.length < 5) continue;
    const index = Number(fields[0]);
    if (!Number.isFinite(index) || index < 0) continue;

    let uuid = "";
    let name = "GPU";
    let utilization = 0;
    let memoryUtilization = null;
    let memoryUsed = 0;
    let memoryTotal = 0;

    if (fields.length >= 7) {
      uuid = fields[1] || "";
      name = fields[2] || "GPU";
      utilization = clampPercent(fields[3]);
      memoryUtilization = parseOptionalPercent(fields[4]);
      memoryUsed = Math.max(0, Number(fields[5]) || 0);
      memoryTotal = Math.max(0, Number(fields[6]) || 0);
    } else if (fields.length === 6) {
      uuid = fields[1] || "";
      name = fields[2] || "GPU";
      utilization = clampPercent(fields[3]);
      memoryUsed = Math.max(0, Number(fields[4]) || 0);
      memoryTotal = Math.max(0, Number(fields[5]) || 0);
    } else {
      name = fields[1] || "GPU";
      utilization = clampPercent(fields[2]);
      memoryUsed = Math.max(0, Number(fields[3]) || 0);
      memoryTotal = Math.max(0, Number(fields[4]) || 0);
    }

    const memoryPercent =
      memoryTotal > 0 ? clampPercent((memoryUsed / memoryTotal) * 100) : 0;

    gpus.push({
      index,
      uuid,
      name,
      utilization,
      memoryUtilization,
      memoryPercent,
      memoryUsed,
      memoryTotal,
    });
  }
  return gpus;
}

export function snapshotNodeCpuTotals(cpus = os.cpus()) {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus || []) {
    const times = cpu?.times || {};
    const cpuIdle = Number(times.idle) || 0;
    const cpuTotal =
      (Number(times.user) || 0) +
      (Number(times.nice) || 0) +
      (Number(times.sys) || 0) +
      cpuIdle +
      (Number(times.irq) || 0);
    idle += cpuIdle;
    total += cpuTotal;
  }
  return { total, idle, cores: Math.max(1, (cpus || []).length || 1) };
}

export function computeCpuPercentFromTotals(previous, current) {
  if (!previous || !current) return null;
  const dTotal = current.total - previous.total;
  const dIdle = Math.max(0, current.idle - previous.idle);
  if (dTotal <= 0) return null;
  return clampPercent((1 - dIdle / dTotal) * 100);
}

async function readLocalMemory() {
  if (process.platform === "linux") {
    try {
      const meminfo = await readFile("/proc/meminfo", "utf8");
      let totalKb = null;
      let availKb = null;
      for (const line of meminfo.split(/\r?\n/)) {
        if (line.startsWith("MemTotal:")) totalKb = Number(line.split(/\s+/)[1]);
        else if (line.startsWith("MemAvailable:")) {
          availKb = Number(line.split(/\s+/)[1]);
        }
        if (totalKb !== null && availKb !== null) break;
      }
      if (Number.isFinite(totalKb) && totalKb > 0) {
        const usedKb = Math.max(0, totalKb - (Number.isFinite(availKb) ? availKb : 0));
        return {
          memoryUsedMiB: Math.round(usedKb / 1024),
          memoryTotalMiB: Math.round(totalKb / 1024),
          memoryPercent: clampPercent((usedKb / totalKb) * 100),
        };
      }
    } catch {
      // Fallback to os.totalmem/freemem below.
    }
  }
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    return { memoryUsedMiB: null, memoryTotalMiB: null, memoryPercent: null };
  }
  const usedBytes = Math.max(0, totalBytes - Math.max(0, freeBytes));
  return {
    memoryUsedMiB: Math.round(usedBytes / (1024 * 1024)),
    memoryTotalMiB: Math.round(totalBytes / (1024 * 1024)),
    memoryPercent: clampPercent((usedBytes / totalBytes) * 100),
  };
}

function queryLocalNvidiaSmi(timeoutMs = 2_500) {
  return new Promise((resolve) => {
    const exe = process.platform === "win32" ? "nvidia-smi.exe" : "nvidia-smi";
    execFile(
      exe,
      [
        "--query-gpu=index,uuid,name,utilization.gpu,utilization.memory,memory.used,memory.total",
        "--format=csv,noheader,nounits",
      ],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve({
            ok: false,
            missing: error.code === "ENOENT",
            gpus: [],
          });
          return;
        }
        resolve({
          ok: true,
          missing: false,
          gpus: parseNvidiaSmiCsv(stdout),
        });
      },
    );
  });
}

export class LocalSystemMetrics {
  constructor({
    gpuRefreshMs = 12_000,
    gpuMissingRetryMs = 5 * 60_000,
    queryGpus = queryLocalNvidiaSmi,
  } = {}) {
    this.gpuRefreshMs = gpuRefreshMs;
    this.gpuMissingRetryMs = gpuMissingRetryMs;
    this.queryGpus = queryGpus;
    this.prevCpuTotals = snapshotNodeCpuTotals();
    this.latestCpu = null;
    this.latestGpus = [];
    this.lastGpuAt = 0;
    this.gpuMissingUntil = 0;
    this.refreshPromise = null;
  }

  async refresh({ forceGpus = false } = {}) {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = (async () => {
      let current = snapshotNodeCpuTotals();
      let util = computeCpuPercentFromTotals(this.prevCpuTotals, current);
      if (util === null) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        current = snapshotNodeCpuTotals();
        util = computeCpuPercentFromTotals(this.prevCpuTotals, current);
      }
      this.prevCpuTotals = current;

      const isWin = process.platform === "win32";
      const loads = isWin ? [null, null, null] : os.loadavg().map((v) => Math.round(v * 100) / 100);
      const mem = await readLocalMemory();
      const fallbackUtil =
        util ??
        (loads[0] !== null ? clampPercent((loads[0] / current.cores) * 100) : 0);

      this.latestCpu = {
        utilization: fallbackUtil,
        cores: current.cores,
        load1: loads[0],
        load5: loads[1],
        load15: loads[2],
        memoryUsedMiB: mem.memoryUsedMiB,
        memoryTotalMiB: mem.memoryTotalMiB,
        memoryPercent: mem.memoryPercent,
      };

      const now = Date.now();
      const shouldQueryGpus =
        forceGpus ||
        (now >= this.gpuMissingUntil && now - this.lastGpuAt >= this.gpuRefreshMs);
      if (shouldQueryGpus) {
        const res = await this.queryGpus().catch(() => ({
          ok: false,
          missing: false,
          gpus: [],
        }));
        this.lastGpuAt = Date.now();
        if (res.ok) {
          this.latestGpus = res.gpus;
          this.gpuMissingUntil = 0;
        } else if (res.missing) {
          this.latestGpus = [];
          this.gpuMissingUntil = Date.now() + this.gpuMissingRetryMs;
        }
      }

      return { cpu: this.latestCpu, gpus: this.latestGpus };
    })().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  cpu() {
    if (this.latestCpu) return { ...this.latestCpu };
    const current = snapshotNodeCpuTotals();
    const util = computeCpuPercentFromTotals(this.prevCpuTotals, current);
    if (util !== null) this.prevCpuTotals = current;
    const isWin = process.platform === "win32";
    const loads = isWin ? [null, null, null] : os.loadavg().map((v) => Math.round(v * 100) / 100);
    const totalBytes = os.totalmem();
    const usedBytes = Math.max(0, totalBytes - os.freemem());
    return {
      utilization:
        util ??
        (loads[0] !== null ? clampPercent((loads[0] / current.cores) * 100) : 0),
      cores: current.cores,
      load1: loads[0],
      load5: loads[1],
      load15: loads[2],
      memoryUsedMiB: totalBytes > 0 ? Math.round(usedBytes / (1024 * 1024)) : null,
      memoryTotalMiB: totalBytes > 0 ? Math.round(totalBytes / (1024 * 1024)) : null,
      memoryPercent: totalBytes > 0 ? clampPercent((usedBytes / totalBytes) * 100) : null,
    };
  }

  gpus() {
    return this.latestGpus.map((gpu) => ({ ...gpu }));
  }
}
