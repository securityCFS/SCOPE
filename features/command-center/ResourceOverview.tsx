"use client";
import { useEffect, useMemo, useState } from "react";
import { bridgeUrl } from "@/features/workspace/shared";
import type {
  Gpu,
  GpuResourceStats,
  Host,
  HostResourceStats,
  ResourceStatsResponse,
  ResourceStatsWindow,
} from "@/features/workspace/types";
import { hostLabel } from "@/lib/execution-host";
import { useLocale } from "@/lib/i18n";
import {
  Activity,
  AlertCircle,
  BarChart3,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Cpu,
  HardDrive,
  Server,
} from "lucide-react";
import type { TaskRecord } from "./types";

const STAT_WINDOWS: Array<{ id: ResourceStatsWindow; labelZh: string; labelEn: string }> = [
  { id: "15m", labelZh: "15 分钟", labelEn: "15m" },
  { id: "1h", labelZh: "1 小时", labelEn: "1h" },
  { id: "6h", labelZh: "6 小时", labelEn: "6h" },
  { id: "24h", labelZh: "24 小时", labelEn: "24h" },
];

function cleanHostError(
  raw: string | null | undefined,
  tr: (zh: string, en: string) => string,
) {
  if (!raw) return tr("连接不可达", "Unreachable");
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|@{4,}/i.test(raw)) {
    return tr(
      "SSH 主机指纹已变更，请在终端更新 known_hosts",
      "SSH host key changed — refresh known_hosts",
    );
  }
  const singleLine = raw.replace(/\s+/g, " ").trim();
  return singleLine.length > 90 ? `${singleLine.slice(0, 89)}…` : singleLine;
}

function gpuVramPercent(gpu: Gpu) {
  if (typeof gpu.memoryPercent === "number" && Number.isFinite(gpu.memoryPercent)) {
    return Math.max(0, Math.min(100, Math.round(gpu.memoryPercent)));
  }
  return gpu.memoryTotal
    ? Math.max(0, Math.min(100, Math.round((gpu.memoryUsed / gpu.memoryTotal) * 100)))
    : 0;
}

function summarizeGpus(host: Host) {
  let memUsed = 0;
  let memTotal = 0;
  let activeGpus = 0;
  let computeSum = 0;
  let memUtilSum = 0;
  let memUtilCount = 0;
  for (const gpu of host.gpus) {
    memUsed += gpu.memoryUsed || 0;
    memTotal += gpu.memoryTotal || 0;
    const pct = gpuVramPercent(gpu);
    const util = gpu.utilization || 0;
    computeSum += util;
    if (
      typeof gpu.memoryUtilization === "number" &&
      Number.isFinite(gpu.memoryUtilization)
    ) {
      memUtilSum += gpu.memoryUtilization;
      memUtilCount += 1;
    }
    if (pct >= 5 || util >= 5) activeGpus += 1;
  }
  const memPercent = memTotal
    ? Math.min(100, Math.round((memUsed / memTotal) * 100))
    : 0;
  return {
    memUsed,
    memTotal,
    memPercent,
    activeGpus,
    avgCompute: host.gpus.length ? Math.round(computeSum / host.gpus.length) : 0,
    avgMemUtil: memUtilCount ? Math.round(memUtilSum / memUtilCount) : null,
    modelName: host.gpus[0]?.name || "GPU",
  };
}

function fmtPct(value: number | null | undefined, digits = 0) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (digits > 0) return `${value.toFixed(digits)}%`;
  return `${Math.round(value)}%`;
}

function fmtGiB(mib: number | null | undefined) {
  if (mib === null || mib === undefined || !Number.isFinite(mib)) return "—";
  if (mib >= 1024) {
    const gib = mib / 1024;
    return `${gib >= 100 ? gib.toFixed(0) : gib.toFixed(1)} GiB`;
  }
  return `${Math.round(mib)} MiB`;
}

function meterTone(percent: number | null | undefined) {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return "";
  if (percent >= 90) return "is-hot";
  if (percent >= 70) return "is-warn";
  return "";
}

function Sparkline({
  values,
  secondaryValues,
  color = "var(--blue)",
  secondaryColor = "var(--success)",
  label,
  compact = false,
}: {
  values: Array<number | null | undefined>;
  secondaryValues?: Array<number | null | undefined>;
  color?: string;
  secondaryColor?: string;
  label: string;
  compact?: boolean;
}) {
  const width = 120;
  const height = compact ? 22 : 34;
  const padY = 3;
  const clean = values
    .map((v, idx) =>
      v !== null && v !== undefined && Number.isFinite(v)
        ? { idx, val: Math.max(0, Math.min(100, v)) }
        : null,
    )
    .filter((item): item is { idx: number; val: number } => Boolean(item));

  const toCoords = (
    items: Array<{ idx: number; val: number }>,
    denom: number,
  ) =>
    items.map(({ idx, val }) => {
      const x =
        items.length === 1
          ? width / 2
          : (idx / Math.max(1, denom)) * width;
      const y = height - padY - (val / 100) * (height - padY * 2);
      return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
    });

  const denom = Math.max(1, values.length - 1);
  const coords = toCoords(clean, denom);

  const secClean = (secondaryValues || [])
    .map((v, idx) =>
      v !== null && v !== undefined && Number.isFinite(v)
        ? { idx, val: Math.max(0, Math.min(100, v)) }
        : null,
    )
    .filter((item): item is { idx: number; val: number } => Boolean(item));
  const secCoords = toCoords(
    secClean,
    Math.max(1, (secondaryValues?.length || 1) - 1),
  );

  const polyline =
    coords.length >= 2
      ? coords.map((p) => `${p.x},${p.y}`).join(" ")
      : coords.length === 1
        ? `0,${coords[0].y} ${width},${coords[0].y}`
        : "";
  const area =
    coords.length >= 2
      ? `${coords[0].x},${height} ${polyline} ${coords[coords.length - 1].x},${height}`
      : coords.length === 1
        ? `0,${height} 0,${coords[0].y} ${width},${coords[0].y} ${width},${height}`
        : "";
  const secPolyline =
    secCoords.length >= 2
      ? secCoords.map((p) => `${p.x},${p.y}`).join(" ")
      : "";

  return (
    <svg
      className={`resource-sparkline ${compact ? "is-compact" : ""}`}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
    >
      <line
        x1={0}
        y1={height - 1}
        x2={width}
        y2={height - 1}
        stroke="var(--line-soft)"
        strokeWidth={1}
        vectorEffect="non-scaling-stroke"
      />
      {area && <polygon points={area} fill={color} fillOpacity={0.12} />}
      {secPolyline && (
        <polyline
          points={secPolyline}
          fill="none"
          stroke={secondaryColor}
          strokeWidth={1.25}
          strokeDasharray="3 2"
          strokeOpacity={0.85}
          vectorEffect="non-scaling-stroke"
        />
      )}
      {polyline && (
        <polyline
          points={polyline}
          fill="none"
          stroke={color}
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      )}
    </svg>
  );
}

export function ResourceOverview({
  hosts,
  tasks,
  onSelectHost,
}: {
  hosts: Host[];
  tasks: TaskRecord[];
  onSelectHost?: (alias: string) => void;
}) {
  const { locale, tr } = useLocale();
  const [expandedGpuHosts, setExpandedGpuHosts] = useState<Record<string, boolean>>({});
  const [allGpusExpanded, setAllGpusExpanded] = useState(false);
  const [windowKey, setWindowKey] = useState<ResourceStatsWindow>("1h");
  const [stats, setStats] = useState<ResourceStatsResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    let activeController: AbortController | null = null;

    const load = () => {
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      fetch(
        bridgeUrl(`/api/resource-stats?window=${encodeURIComponent(windowKey)}&maxPoints=48`),
        { cache: "no-store", signal: controller.signal },
      )
        .then((res) => (res.ok ? res.json() : null))
        .then((data: ResourceStatsResponse | null) => {
          if (!cancelled && data?.ok && data.cluster) {
            setStats(data);
          }
        })
        .catch(() => {
          // Keep live fallback metrics from snapshot hosts if bridge stats are unavailable.
        });
    };

    load();
    const timer = setInterval(load, 15_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      activeController?.abort();
    };
  }, [windowKey]);

  const activeTasksByHost = useMemo(() => {
    const map: Record<string, number> = {};
    for (const t of tasks) {
      if (["starting", "running", "waiting", "unknown"].includes(t.status)) {
        map[t.host] = (map[t.host] || 0) + 1;
      }
    }
    return map;
  }, [tasks]);

  const onlineHosts = useMemo(
    () =>
      hosts
        .filter((host) => host.reachable)
        .sort((a, b) => {
          const aBusy =
            (a.agents.length > 0 ? 4 : 0) +
            ((activeTasksByHost[a.alias] || 0) > 0 ? 2 : 0) +
            (summarizeGpus(a).activeGpus > 0 ? 1 : 0) +
            ((a.cpu?.utilization || 0) >= 30 ? 1 : 0);
          const bBusy =
            (b.agents.length > 0 ? 4 : 0) +
            ((activeTasksByHost[b.alias] || 0) > 0 ? 2 : 0) +
            (summarizeGpus(b).activeGpus > 0 ? 1 : 0) +
            ((b.cpu?.utilization || 0) >= 30 ? 1 : 0);
          return (
            bBusy - aBusy ||
            b.agents.length - a.agents.length ||
            b.gpus.length - a.gpus.length ||
            a.alias.localeCompare(b.alias)
          );
        }),
    [hosts, activeTasksByHost],
  );
  const offlineHosts = useMemo(
    () => hosts.filter((host) => !host.reachable),
    [hosts],
  );

  const { activeOnlineHosts, idleOnlineHosts } = useMemo(() => {
    if (onlineHosts.length <= 6) {
      return { activeOnlineHosts: onlineHosts, idleOnlineHosts: [] as Host[] };
    }
    const active: Host[] = [];
    const idle: Host[] = [];
    for (const host of onlineHosts) {
      const hasActivity =
        host.agents.length > 0 ||
        (activeTasksByHost[host.alias] || 0) > 0 ||
        summarizeGpus(host).activeGpus > 0 ||
        (host.cpu?.utilization || 0) >= 30;
      if (hasActivity) active.push(host);
      else idle.push(host);
    }
    if (active.length === 0) {
      return { activeOnlineHosts: onlineHosts, idleOnlineHosts: [] as Host[] };
    }
    return { activeOnlineHosts: active, idleOnlineHosts: idle };
  }, [onlineHosts, activeTasksByHost]);

  const liveCluster = useMemo(() => {
    let totalCores = 0;
    let cpuSum = 0;
    let cpuHosts = 0;
    let ramUsed = 0;
    let ramTotal = 0;
    let vramUsed = 0;
    let vramTotal = 0;
    let totalGpus = 0;
    let activeGpus = 0;
    let gpuComputeSum = 0;
    let gpuMemUtilSum = 0;
    let gpuMemUtilCount = 0;

    for (const host of onlineHosts) {
      if (host.cpu) {
        totalCores += host.cpu.cores || 0;
        cpuSum += host.cpu.utilization || 0;
        cpuHosts += 1;
        if (host.cpu.memoryTotalMiB) {
          ramTotal += host.cpu.memoryTotalMiB;
          ramUsed += host.cpu.memoryUsedMiB || 0;
        }
      }
      const gs = summarizeGpus(host);
      totalGpus += host.gpus.length;
      activeGpus += gs.activeGpus;
      vramUsed += gs.memUsed;
      vramTotal += gs.memTotal;
      for (const gpu of host.gpus) {
        gpuComputeSum += gpu.utilization || 0;
        if (
          typeof gpu.memoryUtilization === "number" &&
          Number.isFinite(gpu.memoryUtilization)
        ) {
          gpuMemUtilSum += gpu.memoryUtilization;
          gpuMemUtilCount += 1;
        }
      }
    }

    return {
      totalCores,
      cpuHosts,
      cpuAvg: cpuHosts ? Math.round((cpuSum / cpuHosts) * 10) / 10 : null,
      ramUsed,
      ramTotal,
      ramPct: ramTotal ? Math.round((ramUsed / ramTotal) * 1000) / 10 : null,
      totalGpus,
      activeGpus,
      vramUsed,
      vramTotal,
      vramFree: Math.max(0, vramTotal - vramUsed),
      vramPct: vramTotal ? Math.round((vramUsed / vramTotal) * 1000) / 10 : null,
      gpuComputeAvg: totalGpus
        ? Math.round((gpuComputeSum / totalGpus) * 10) / 10
        : null,
      gpuMemUtilAvg: gpuMemUtilCount
        ? Math.round((gpuMemUtilSum / gpuMemUtilCount) * 10) / 10
        : null,
    };
  }, [onlineHosts]);

  const totalGpus = liveCluster.totalGpus;
  const idleOnlineGpus = idleOnlineHosts.reduce(
    (sum, host) => sum + host.gpus.length,
    0,
  );
  const totalSessions = onlineHosts.reduce(
    (sum, host) => sum + host.agents.length,
    0,
  );
  const hasCollapsibleGpuCards = onlineHosts.some((h) => h.gpus.length > 2);

  const clusterStats = stats?.cluster || null;
  const clusterSeries = clusterStats?.series || [];

  const vramCurrentPct = liveCluster.vramPct ?? clusterStats?.vram.currentPercent ?? null;
  const vramAvgPct = clusterStats?.vram.avgPercent ?? vramCurrentPct;
  const vramPeakPct = clusterStats?.vram.peakPercent ?? vramCurrentPct;
  const gpuMemUtilCur = liveCluster.gpuMemUtilAvg ?? clusterStats?.gpuMemUtil.currentAvg ?? null;
  const gpuMemUtilAvg = clusterStats?.gpuMemUtil.avg ?? gpuMemUtilCur;
  const gpuMemUtilPeak = clusterStats?.gpuMemUtil.peak ?? gpuMemUtilCur;

  const gpuComputeCur = liveCluster.gpuComputeAvg ?? clusterStats?.gpuCompute.currentAvg ?? null;
  const gpuComputeAvg = clusterStats?.gpuCompute.avg ?? gpuComputeCur;
  const gpuComputePeak = clusterStats?.gpuCompute.peak ?? gpuComputeCur;

  const cpuCur = liveCluster.cpuAvg ?? clusterStats?.cpu.currentAvg ?? null;
  const cpuAvg = clusterStats?.cpu.avg ?? cpuCur;
  const cpuPeak = clusterStats?.cpu.peak ?? cpuCur;
  const ramPct = liveCluster.ramPct ?? clusterStats?.ram.currentPercent ?? null;

  const activeWindowMeta =
    STAT_WINDOWS.find((w) => w.id === windowKey) || STAT_WINDOWS[1];

  function renderHostCard(host: Host) {
    const activeTasks = activeTasksByHost[host.alias] || 0;
    const gpuSummary = summarizeGpus(host);
    const collapsible = host.gpus.length > 2;
    const gpusOpen = !collapsible || (expandedGpuHosts[host.alias] ?? allGpusExpanded);
    const hostStat: HostResourceStats | null = stats?.hosts?.[host.alias] || null;
    const gpuStatByIndex = new Map<number, GpuResourceStats>(
      (hostStat?.gpus || []).map((g) => [g.index, g]),
    );
    const cpu = host.cpu || null;
    const cpuUtil = cpu ? cpu.utilization : hostStat?.cpu.current ?? null;
    const cpuCores = cpu?.cores ?? hostStat?.cpu.cores ?? null;
    const cpuLoad1 = cpu?.load1 ?? hostStat?.cpu.load1 ?? null;
    const cpuSeries = (hostStat?.series || []).map((p) => p.cpu);
    const hasRam =
      cpu &&
      typeof cpu.memoryTotalMiB === "number" &&
      cpu.memoryTotalMiB > 0;

    return (
      <article className="resource-card center-card" key={host.alias}>
        <header>
          <Server size={18} />
          <strong>{hostLabel(host.alias, locale)}</strong>
          <span className="resource-status online">{tr("在线", "Online")}</span>
        </header>
        <p className="resource-hostname" title={host.hostname || ""}>
          {host.hostname || host.alias}
        </p>
        {(host.stale || host.inventoryError) && (
          <p className="center-error">
            {cleanHostError(host.inventoryError, tr)}
          </p>
        )}
        <div className="resource-metrics">
          <span>
            <strong>{host.agents.length}</strong>{" "}
            {tr("活动会话", "Sessions")}
          </span>
          <span>
            <strong>{activeTasks}</strong> {tr("工作台占用", "Tasks")}
          </span>
          {onSelectHost && (
            <button
              type="button"
              className="resource-jump"
              onClick={() => onSelectHost(host.alias)}
            >
              {tr("查看会话", "Sessions")}
              <ChevronRight size={13} />
            </button>
          )}
        </div>

        {cpuUtil !== null && (
          <div className="resource-cpu" data-testid={`host-cpu-${host.alias}`}>
            <div className="resource-cpu-head">
              <Activity size={14} />
              <strong>CPU {fmtPct(cpuUtil)}</strong>
              <span className="resource-cpu-specs">
                {cpuCores ? `${cpuCores} ${tr("核", "cores")}` : ""}
                {cpuLoad1 !== null ? ` · Load ${cpuLoad1.toFixed(2)}` : ""}
              </span>
              {cpuSeries.length > 0 && (
                <div className="resource-mini-spark">
                  <Sparkline
                    values={cpuSeries}
                    color="var(--success)"
                    label={`${host.alias} CPU trend`}
                    compact
                  />
                </div>
              )}
            </div>
            <div
              className="resource-gpu-bar"
              role="progressbar"
              aria-valuenow={Math.round(cpuUtil)}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={`${host.alias} CPU 利用率`}
            >
              <div
                className={`resource-gpu-fill is-cpu ${meterTone(cpuUtil)}`}
                style={{ width: `${Math.max(0, Math.min(100, Math.round(cpuUtil)))}%` }}
              />
            </div>
            <small className="resource-cpu-meta">
              {tr("均值", "Avg")} {fmtPct(hostStat?.cpu.avg ?? cpuUtil)} ·{" "}
              {tr("峰值", "Peak")} {fmtPct(hostStat?.cpu.peak ?? cpuUtil)}
              {hasRam && (
                <>
                  {" · "}
                  {tr("内存", "RAM")} {fmtGiB(cpu.memoryUsedMiB)} /{" "}
                  {fmtGiB(cpu.memoryTotalMiB)} ({fmtPct(cpu.memoryPercent)})
                </>
              )}
            </small>
          </div>
        )}

        {host.gpus.length ? (
          <>
            {collapsible && (
              <button
                type="button"
                className="resource-gpu-toggle"
                aria-expanded={gpusOpen}
                onClick={() =>
                  setExpandedGpuHosts((prev) => ({
                    ...prev,
                    [host.alias]: !gpusOpen,
                  }))
                }
              >
                <div className="resource-gpu-toggle-head">
                  <Cpu size={14} />
                  <strong>
                    {host.gpus.length} × {gpuSummary.modelName}
                  </strong>
                  <span className="resource-gpu-toggle-meta">
                    {gpuSummary.activeGpus}/{host.gpus.length}{" "}
                    {tr("活跃", "active")}
                    {gpusOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  </span>
                </div>
                <div className="resource-gpu-bar">
                  <div
                    className={`resource-gpu-fill ${meterTone(gpuSummary.memPercent)}`}
                    style={{ width: `${gpuSummary.memPercent}%` }}
                  />
                </div>
                <small>
                  {tr("显存占用", "VRAM")}{" "}
                  {(gpuSummary.memUsed / 1024).toFixed(1)} /{" "}
                  {(gpuSummary.memTotal / 1024).toFixed(0)} GiB (
                  {gpuSummary.memPercent}%
                  {hostStat?.vram.avgPercent !== null &&
                  hostStat?.vram.avgPercent !== undefined
                    ? ` · ${tr("均值", "avg")} ${fmtPct(hostStat.vram.avgPercent)} / ${tr("峰值", "peak")} ${fmtPct(hostStat.vram.peakPercent)}`
                    : ""}
                  ) · {tr("计算", "Compute")} {gpuSummary.avgCompute}%
                  {gpuSummary.avgMemUtil !== null
                    ? ` · ${tr("显存带宽", "Mem Util")} ${gpuSummary.avgMemUtil}%`
                    : ""}{" "}
                  ·{" "}
                  {gpusOpen
                    ? tr("点击收起各卡详情", "Collapse GPUs")
                    : tr("点击展开各卡详情", "Inspect all GPUs")}
                </small>
              </button>
            )}
            {gpusOpen &&
              host.gpus.map((gpu) => {
                const percent = gpuVramPercent(gpu);
                const gStat = gpuStatByIndex.get(gpu.index) || null;
                const hasMemUtil =
                  typeof gpu.memoryUtilization === "number" &&
                  Number.isFinite(gpu.memoryUtilization);
                return (
                  <div className="resource-gpu" key={gpu.index}>
                    <div>
                      <Cpu size={14} />
                      <strong>GPU {gpu.index}</strong>
                      <span title={gpu.name}>{gpu.name}</span>
                      <b className="resource-gpu-pct">{percent}%</b>
                    </div>
                    <div
                      className="resource-gpu-bar"
                      role="progressbar"
                      aria-valuenow={percent}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label={`${host.alias} GPU ${gpu.index} 显存利用率`}
                    >
                      <div
                        className={`resource-gpu-fill ${meterTone(percent)}`}
                        style={{ width: `${percent}%` }}
                      />
                    </div>
                    <small className="resource-gpu-vram-line">
                      {tr("显存占用", "VRAM")}{" "}
                      {gpu.memoryUsed.toLocaleString()} /{" "}
                      {gpu.memoryTotal.toLocaleString()} MiB ({percent}%)
                      {gStat && gStat.samples > 1 && (
                        <>
                          {" · "}
                          {tr("均值", "avg")} {fmtPct(gStat.vramAvg)} /{" "}
                          {tr("峰值", "peak")} {fmtPct(gStat.vramPeak)}
                        </>
                      )}
                    </small>
                    <div className="resource-gpu-pills">
                      <span className="resource-gpu-pill">
                        {tr("计算利用率", "Compute")} <b>{gpu.utilization}%</b>
                        {gStat && gStat.samples > 1
                          ? ` (${tr("均", "avg")} ${fmtPct(gStat.gpuUtilAvg)} / ${tr("峰", "pk")} ${fmtPct(gStat.gpuUtilPeak)})`
                          : ""}
                      </span>
                      {hasMemUtil && (
                        <span className="resource-gpu-pill">
                          {tr("显存带宽", "Mem Util")}{" "}
                          <b>{gpu.memoryUtilization}%</b>
                          {gStat && gStat.memUtilAvg !== null && gStat.samples > 1
                            ? ` (${tr("均", "avg")} ${fmtPct(gStat.memUtilAvg)} / ${tr("峰", "pk")} ${fmtPct(gStat.memUtilPeak)})`
                            : ""}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
          </>
        ) : (
          <p className="resource-no-gpu">
            {cpuUtil !== null
              ? tr("无独立 GPU · 通用 CPU 计算节点", "CPU-only host · general workloads")
              : tr("未发现 GPU，可运行通用任务", "CPU host · general workloads")}
          </p>
        )}
      </article>
    );
  }

  return (
    <section className="resource-overview" aria-label={tr("主机与资源", "Hosts & Resources")}>
      <header className="center-page-heading">
        <div>
          <span className="center-eyebrow">
            {tr("SCOPE / 资源", "SCOPE / Resources")}
          </span>
          <h1>{tr("知道工作在哪里运行。", "See where every job runs.")}</h1>
          <p>
            {tr(
              "实时监控全集群 GPU 显存利用率、GPU 计算利用率与主机 CPU / 内存负载，并按时间窗汇总均值、峰值与趋势。",
              "Track cluster GPU VRAM utilization, compute utilization, and host CPU/RAM stats with rolling averages, peaks, and trend sparklines.",
            )}
          </p>
        </div>
        {hosts.length > 0 && (
          <div className="resource-summary-strip">
            <span>
              <strong>{onlineHosts.length}</strong> / {hosts.length}{" "}
              {tr("在线主机", "Online")}
            </span>
            <span>
              <strong>{totalGpus}</strong> GPU
            </span>
            {totalGpus > 0 && vramCurrentPct !== null && (
              <span>
                {tr("显存", "VRAM")} <strong>{fmtPct(vramCurrentPct)}</strong>
              </span>
            )}
            {cpuCur !== null && (
              <span>
                CPU <strong>{fmtPct(cpuCur)}</strong>
              </span>
            )}
            <span>
              <strong>{totalSessions}</strong> {tr("活动会话", "Active sessions")}
            </span>
            {hasCollapsibleGpuCards && (
              <button
                type="button"
                className="resource-summary-toggle"
                onClick={() => {
                  const next = !allGpusExpanded;
                  setAllGpusExpanded(next);
                  setExpandedGpuHosts({});
                }}
              >
                {allGpusExpanded
                  ? tr("折叠 GPU 详情", "Collapse GPUs")
                  : tr("展开全部 GPU", "Expand all GPUs")}
              </button>
            )}
          </div>
        )}
      </header>

      {onlineHosts.length > 0 && (
        <section
          className="resource-stats-panel"
          data-testid="resource-stats-panel"
          aria-label={tr("显存与 CPU 利用率统计", "GPU VRAM & CPU Utilization Statistics")}
        >
          <div className="resource-stats-head">
            <div className="resource-stats-title">
              <BarChart3 size={15} />
              <h2>
                {tr("利用率统计总览", "Utilization Statistics")}
              </h2>
              <span className="resource-stats-window-note">
                {tr(
                  `统计窗口：最近 ${activeWindowMeta.labelZh}`,
                  `Window: last ${activeWindowMeta.labelEn}`,
                )}
              </span>
            </div>
            <div className="resource-window-tabs" role="group" aria-label={tr("统计时间窗口", "Statistics time window")}>
              {STAT_WINDOWS.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  className={windowKey === w.id ? "active" : ""}
                  aria-pressed={windowKey === w.id}
                  onClick={() => setWindowKey(w.id)}
                >
                  {tr(w.labelZh, w.labelEn)}
                </button>
              ))}
            </div>
          </div>

          <div className="resource-stats-grid">
            <article className="resource-stat-card center-card" data-testid="stat-card-vram">
              <div className="resource-stat-top">
                <span className="resource-stat-label">
                  <HardDrive size={14} />
                  {tr("GPU 显存利用率统计", "GPU VRAM Utilization")}
                </span>
                <strong className="resource-stat-value">
                  {totalGpus > 0 ? fmtPct(vramCurrentPct, 1) : "—"}
                </strong>
              </div>
              <div className="resource-gpu-bar">
                <div
                  className={`resource-gpu-fill ${meterTone(vramCurrentPct)}`}
                  style={{ width: `${Math.max(0, Math.min(100, Math.round(vramCurrentPct || 0)))}%` }}
                />
              </div>
              <div className="resource-stat-metrics">
                <span>
                  {tr("均值", "Avg")} <b>{totalGpus > 0 ? fmtPct(vramAvgPct, 1) : "—"}</b>
                </span>
                <span>
                  {tr("峰值", "Peak")} <b>{totalGpus > 0 ? fmtPct(vramPeakPct, 1) : "—"}</b>
                </span>
                <span>
                  {totalGpus > 0
                    ? `${fmtGiB(liveCluster.vramUsed)} / ${fmtGiB(liveCluster.vramTotal)}`
                    : tr("无在线 GPU", "No online GPUs")}
                </span>
              </div>
              <p className="resource-stat-sub">
                {gpuMemUtilCur !== null
                  ? tr(
                      `显存带宽利用率：当前 ${fmtPct(gpuMemUtilCur, 1)} · 均值 ${fmtPct(gpuMemUtilAvg, 1)} · 峰值 ${fmtPct(gpuMemUtilPeak, 1)}`,
                      `Memory bus util: now ${fmtPct(gpuMemUtilCur, 1)} · avg ${fmtPct(gpuMemUtilAvg, 1)} · peak ${fmtPct(gpuMemUtilPeak, 1)}`,
                    )
                  : totalGpus > 0
                    ? tr(
                        `空闲显存 ${fmtGiB(liveCluster.vramFree)} · 等待显存带宽采样`,
                        `Free VRAM ${fmtGiB(liveCluster.vramFree)} · awaiting memory-bus sample`,
                      )
                    : tr("接入含 NVIDIA GPU 主机后自动统计", "Populates when NVIDIA GPU hosts are online")}
              </p>
              <Sparkline
                values={clusterSeries.map((p) => p.vramPct)}
                secondaryValues={clusterSeries.map((p) => p.gpuMemUtil)}
                color="var(--blue)"
                secondaryColor="var(--amber)"
                label={tr("集群 GPU 显存利用率趋势", "Cluster GPU VRAM utilization trend")}
              />
            </article>

            <article className="resource-stat-card center-card" data-testid="stat-card-gpu-compute">
              <div className="resource-stat-top">
                <span className="resource-stat-label">
                  <Cpu size={14} />
                  {tr("GPU 计算利用率统计", "GPU Compute Utilization")}
                </span>
                <strong className="resource-stat-value">
                  {totalGpus > 0 ? fmtPct(gpuComputeCur, 1) : "—"}
                </strong>
              </div>
              <div className="resource-gpu-bar">
                <div
                  className={`resource-gpu-fill ${meterTone(gpuComputeCur)}`}
                  style={{ width: `${Math.max(0, Math.min(100, Math.round(gpuComputeCur || 0)))}%` }}
                />
              </div>
              <div className="resource-stat-metrics">
                <span>
                  {tr("均值", "Avg")} <b>{totalGpus > 0 ? fmtPct(gpuComputeAvg, 1) : "—"}</b>
                </span>
                <span>
                  {tr("峰值", "Peak")} <b>{totalGpus > 0 ? fmtPct(gpuComputePeak, 1) : "—"}</b>
                </span>
                <span>
                  {liveCluster.activeGpus}/{totalGpus} {tr("卡活跃", "active")}
                </span>
              </div>
              <p className="resource-stat-sub">
                {totalGpus > 0
                  ? tr(
                      `跨 ${onlineHosts.filter((h) => h.gpus.length > 0).length} 台 GPU 节点统计，按 15 秒轮询持续采样`,
                      `Aggregated across ${onlineHosts.filter((h) => h.gpus.length > 0).length} GPU host(s), sampled every 15s`,
                    )
                  : tr("当前在线主机未检测到独立 GPU", "No GPUs detected on online hosts")}
              </p>
              <Sparkline
                values={clusterSeries.map((p) => p.gpuUtil)}
                color="var(--amber)"
                label={tr("集群 GPU 计算利用率趋势", "Cluster GPU compute utilization trend")}
              />
            </article>

            <article className="resource-stat-card center-card" data-testid="stat-card-cpu">
              <div className="resource-stat-top">
                <span className="resource-stat-label">
                  <Activity size={14} />
                  {tr("CPU 利用率统计", "CPU Utilization")}
                </span>
                <strong className="resource-stat-value">
                  {fmtPct(cpuCur, 1)}
                </strong>
              </div>
              <div className="resource-gpu-bar">
                <div
                  className={`resource-gpu-fill is-cpu ${meterTone(cpuCur)}`}
                  style={{ width: `${Math.max(0, Math.min(100, Math.round(cpuCur || 0)))}%` }}
                />
              </div>
              <div className="resource-stat-metrics">
                <span>
                  {tr("均值", "Avg")} <b>{fmtPct(cpuAvg, 1)}</b>
                </span>
                <span>
                  {tr("峰值", "Peak")} <b>{fmtPct(cpuPeak, 1)}</b>
                </span>
                <span>
                  {liveCluster.totalCores > 0
                    ? `${liveCluster.totalCores} ${tr("核", "cores")} · ${liveCluster.cpuHosts} ${tr("台", "hosts")}`
                    : tr("采样中", "Sampling")}
                </span>
              </div>
              <p className="resource-stat-sub">
                {liveCluster.ramTotal > 0
                  ? tr(
                      `系统内存：${fmtGiB(liveCluster.ramUsed)} / ${fmtGiB(liveCluster.ramTotal)} (${fmtPct(ramPct, 1)})`,
                      `System RAM: ${fmtGiB(liveCluster.ramUsed)} / ${fmtGiB(liveCluster.ramTotal)} (${fmtPct(ramPct, 1)})`,
                    )
                  : tr("已覆盖本机及全部在线 SSH 主机 CPU 采样", "Tracking local and all online SSH hosts")}
              </p>
              <Sparkline
                values={clusterSeries.map((p) => p.cpu)}
                color="var(--success)"
                label={tr("集群 CPU 利用率趋势", "Cluster CPU utilization trend")}
              />
            </article>
          </div>
        </section>
      )}

      {activeOnlineHosts.length > 0 && (
        <div className="resource-grid">
          {activeOnlineHosts.map((host) => renderHostCard(host))}
        </div>
      )}

      {idleOnlineHosts.length > 0 && (
        <details className="resource-offline-section resource-idle-section">
          <summary>
            <Server size={15} />
            <strong>
              {tr(
                `已折叠 ${idleOnlineHosts.length} 台空闲在线主机`,
                `${idleOnlineHosts.length} idle online hosts collapsed`,
              )}
            </strong>
            <span>
              {idleOnlineGpus > 0
                ? `${idleOnlineGpus} GPU · ${tr("点击展开", "Click to expand")}`
                : tr("点击展开", "Click to expand")}
            </span>
          </summary>
          <div className="resource-grid resource-idle-grid">
            {idleOnlineHosts.map((host) => renderHostCard(host))}
          </div>
        </details>
      )}

      {offlineHosts.length > 0 && (
        <details
          className="resource-offline-section"
          open={onlineHosts.length === 0}
        >
          <summary>
            <AlertCircle size={15} />
            <strong>
              {tr(
                `已折叠 ${offlineHosts.length} 台不可用 / 离线主机`,
                `${offlineHosts.length} unreachable / offline hosts collapsed`,
              )}
            </strong>
            <span>{tr("点击展开连接诊断", "Click to inspect connection errors")}</span>
          </summary>
          <div className="resource-offline-grid">
            {offlineHosts.map((host) => {
              const reason = cleanHostError(
                host.error || host.inventoryError,
                tr,
              );
              return (
                <div className="resource-offline-item" key={host.alias}>
                  <div>
                    <span className="dot" />
                    <strong>{hostLabel(host.alias, locale)}</strong>
                  </div>
                  <p title={host.error || host.inventoryError || ""}>
                    {reason}
                  </p>
                </div>
              );
            })}
          </div>
        </details>
      )}

      {!hosts.length && (
        <div className="queue-empty">
          <Server size={24} />
          <strong>{tr("连接你的工作主机", "Connect your hosts")}</strong>
          <p>
            {tr(
              "配置 SSH 主机并完成首次扫描后，资源会显示在这里。",
              "Configure SSH aliases and complete a scan to monitor resources here.",
            )}
          </p>
        </div>
      )}
    </section>
  );
}
