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
  },
>(entries: T[], managed: T[], now?: number): T[];
