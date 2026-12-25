"use client";
import { useMemo, useState } from "react";
import type { Host } from "@/features/workspace/types";
import { hostLabel } from "@/lib/execution-host";
import { useLocale } from "@/lib/i18n";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Cpu,
  Server,
} from "lucide-react";
import type { TaskRecord } from "./types";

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

function summarizeGpus(host: Host) {
  let memUsed = 0;
  let memTotal = 0;
  let activeGpus = 0;
  for (const gpu of host.gpus) {
    memUsed += gpu.memoryUsed || 0;
    memTotal += gpu.memoryTotal || 0;
    const pct = gpu.memoryTotal ? (gpu.memoryUsed / gpu.memoryTotal) * 100 : 0;
    if (pct >= 5 || (gpu.utilization || 0) >= 5) activeGpus += 1;
  }
  const memPercent = memTotal ? Math.min(100, Math.round((memUsed / memTotal) * 100)) : 0;
  return {
    memUsed,
    memTotal,
    memPercent,
    activeGpus,
    modelName: host.gpus[0]?.name || "GPU",
  };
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
            (summarizeGpus(a).activeGpus > 0 ? 1 : 0);
          const bBusy =
            (b.agents.length > 0 ? 4 : 0) +
            ((activeTasksByHost[b.alias] || 0) > 0 ? 2 : 0) +
            (summarizeGpus(b).activeGpus > 0 ? 1 : 0);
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
        summarizeGpus(host).activeGpus > 0;
      if (hasActivity) active.push(host);
      else idle.push(host);
    }
    if (active.length === 0) {
      return { activeOnlineHosts: onlineHosts, idleOnlineHosts: [] as Host[] };
    }
    return { activeOnlineHosts: active, idleOnlineHosts: idle };
  }, [onlineHosts, activeTasksByHost]);

  const totalGpus = onlineHosts.reduce((sum, host) => sum + host.gpus.length, 0);
  const idleOnlineGpus = idleOnlineHosts.reduce(
    (sum, host) => sum + host.gpus.length,
    0,
  );
  const totalSessions = onlineHosts.reduce(
    (sum, host) => sum + host.agents.length,
    0,
  );
  const hasCollapsibleGpuCards = onlineHosts.some((h) => h.gpus.length > 2);

  function renderHostCard(host: Host) {
    const activeTasks = activeTasksByHost[host.alias] || 0;
    const gpuSummary = summarizeGpus(host);
    const collapsible = host.gpus.length > 2;
    const gpusOpen = !collapsible || (expandedGpuHosts[host.alias] ?? allGpusExpanded);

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
                    className="resource-gpu-fill"
                    style={{ width: `${gpuSummary.memPercent}%` }}
                  />
                </div>
                <small>
                  {tr("总显存", "Total VRAM")}{" "}
                  {(gpuSummary.memUsed / 1024).toFixed(1)} /{" "}
                  {(gpuSummary.memTotal / 1024).toFixed(0)} GiB (
                  {gpuSummary.memPercent}%) ·{" "}
                  {gpusOpen
                    ? tr("点击收起各卡详情", "Click to collapse GPUs")
                    : tr("点击展开各卡详情", "Click to inspect all GPUs")}
                </small>
              </button>
            )}
            {gpusOpen &&
              host.gpus.map((gpu) => {
                const percent = gpu.memoryTotal
                  ? Math.min(
                      100,
                      Math.round((gpu.memoryUsed / gpu.memoryTotal) * 100),
                    )
                  : 0;
                return (
                  <div className="resource-gpu" key={gpu.index}>
                    <div>
                      <Cpu size={14} />
                      <strong>GPU {gpu.index}</strong>
                      <span title={gpu.name}>{gpu.name}</span>
                    </div>
                    <div
                      className="resource-gpu-bar"
                      role="progressbar"
                      aria-valuenow={percent}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label={`${host.alias} GPU ${gpu.index} 显存使用率`}
                    >
                      <div
                        className="resource-gpu-fill"
                        style={{ width: `${percent}%` }}
                      />
                    </div>
                    <small>
                      {gpu.memoryUsed.toLocaleString()} /{" "}
                      {gpu.memoryTotal.toLocaleString()} MiB ·{" "}
                      {tr("计算利用率", "Compute")} {gpu.utilization}%
                    </small>
                  </div>
                );
              })}
          </>
        ) : (
          <p className="resource-no-gpu">
            {tr("未发现 GPU，可运行通用任务", "CPU host · general workloads")}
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
              "优先展示有活跃会话或 GPU 负载的在线主机；空闲与离线节点支持按需折叠展开。",
              "Prioritizing active online hosts; idle cluster nodes and offline hosts collapse cleanly.",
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
