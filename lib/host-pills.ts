export type HostPillItem = {
  alias: string;
  reachable: boolean;
};

export type PartitionHostPillsOptions = {
  activeHost: string;
  showAllOnline: boolean;
  showOffline: boolean;
  /** Max online hosts shown when collapsed (applied when onlineHosts.length > collapseThreshold). */
  collapsedOnlineLimit?: number;
  /** Online host count above which online folding activates. Defaults to collapsedOnlineLimit. */
  collapseThreshold?: number;
  localAlias?: string;
  /** Higher-priority hosts (e.g. hosts with active sessions/projects) surface first. */
  priorityCounts?: Record<string, number>;
};

export type PartitionedHostPills<T extends HostPillItem> = {
  onlineHosts: T[];
  offlineHosts: T[];
  visibleOnline: T[];
  visibleOffline: T[];
  hiddenOnlineCount: number;
  hiddenOfflineCount: number;
  canCollapseOnline: boolean;
};

export function partitionHostPills<T extends HostPillItem>(
  hosts: T[],
  options: PartitionHostPillsOptions,
): PartitionedHostPills<T> {
  const {
    activeHost,
    showAllOnline,
    showOffline,
    collapsedOnlineLimit = 2,
    collapseThreshold = collapsedOnlineLimit,
    localAlias = "@local",
    priorityCounts = {},
  } = options;

  const originalIndex = new Map<string, number>();
  hosts.forEach((h, index) => {
    if (!originalIndex.has(h.alias)) originalIndex.set(h.alias, index);
  });

  const onlineHosts = hosts
    .filter((h) => h.reachable)
    .sort((a, b) => {
      const aLocal = a.alias === localAlias ? 1 : 0;
      const bLocal = b.alias === localAlias ? 1 : 0;
      if (aLocal !== bLocal) return bLocal - aLocal;
      const aScore = priorityCounts[a.alias] || 0;
      const bScore = priorityCounts[b.alias] || 0;
      if (aScore !== bScore) return bScore - aScore;
      return (originalIndex.get(a.alias) ?? 0) - (originalIndex.get(b.alias) ?? 0);
    });

  const offlineHosts = hosts.filter((h) => !h.reachable);

  const limit = Math.max(1, collapsedOnlineLimit);
  const threshold = Math.max(limit, collapseThreshold);
  const canCollapseOnline = onlineHosts.length > threshold;

  let visibleOnline: T[];
  if (showAllOnline || !canCollapseOnline) {
    visibleOnline = onlineHosts;
  } else {
    const activeOnline = onlineHosts.find((h) => h.alias === activeHost);
    const picked: T[] = [];
    if (activeOnline) {
      picked.push(activeOnline);
    }
    for (const host of onlineHosts) {
      if (picked.length >= limit) break;
      if (!picked.some((item) => item.alias === host.alias)) {
        picked.push(host);
      }
    }
    visibleOnline = picked;
  }

  const visibleOffline = showOffline
    ? offlineHosts
    : offlineHosts.filter((h) => h.alias === activeHost);

  return {
    onlineHosts,
    offlineHosts,
    visibleOnline,
    visibleOffline,
    hiddenOnlineCount: Math.max(0, onlineHosts.length - visibleOnline.length),
    hiddenOfflineCount: Math.max(0, offlineHosts.length - visibleOffline.length),
    canCollapseOnline,
  };
}
