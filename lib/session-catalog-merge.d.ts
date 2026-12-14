export function isFallbackSessionTitle(
  title: string | null | undefined,
  sessionId?: string | null,
): boolean;

export function mergeCatalogEntries<
  T extends {
    key: string;
    host: string;
    provider: string;
    sessionId: string | null;
    cwd: string;
    title: string;
    status?: string;
    updatedAt: string | number;
    phase?: string;
    profile?: string;
    historyVersion?: string;
    activeSubagents?: number;
    externalLock?: unknown;
    scopeRun?: {
      active?: boolean;
      runId?: string;
      status?: string;
      pid?: number | null;
      startedAt?: number | null;
      updatedAt?: number | null;
      waitingPermissions?: number;
      activeSubagents?: number;
    } | null;
    subagentOf?: {
      subagentId?: string;
      parentKey?: string;
      parentProvider?: string;
      parentSessionId?: string;
      parentCwd?: string;
      role?: string;
      isolation?: string;
      worktreePath?: string;
      branch?: string;
      depth?: number;
    } | null;
  },
>(entries: T[], managed: T[], now?: number): T[];
