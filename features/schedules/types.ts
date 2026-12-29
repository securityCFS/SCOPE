export type ScheduleCategory = "scheduled" | "autonomous" | "maintenance";
export type ScheduleType = "once" | "cron" | "interval";
export type ScheduleStatus = "active" | "paused" | "completed" | "error";
export type ScheduleRunStatus =
  "running" | "launched" | "completed" | "failed" | "skipped";

export interface ScheduleTarget {
  host: string;
  cwd: string;
  provider: "codex" | "claude" | "antigravity";
  model?: string;
  effort?: string;
  permissionMode?: string;
  agyProfile?: string;
  codexProfile?: string;
  prompt: string;
}

export interface ScheduleItem {
  id: string;
  title: string;
  description: string;
  category: ScheduleCategory;
  scheduleType: ScheduleType;
  runAt: string | null;
  cronExpr: string | null;
  intervalMinutes: number | null;
  timezone: string;
  enabled: boolean;
  status: ScheduleStatus;
  target: ScheduleTarget;
  origin: {
    source: "user" | "agent";
    parentKey?: string;
    parentSessionId?: string;
    parentProvider?: string;
  };
  guardrails: {
    maxRunsPerDay: number;
    maxTotalRuns: number;
    overlapPolicy: "skip" | "allow";
  };
  stats: {
    totalRuns: number;
    successRuns: number;
    failedRuns: number;
    runsToday: number;
    runsTodayDate: string;
    lastRunAt: string | null;
    lastStatus: string | null;
    lastSessionKey: string | null;
    lastSessionId: string | null;
    lastError: string | null;
    nextRunAt: string | null;
  };
  createdAt: string;
  updatedAt: string;
}

export type ScheduleCreateInput = Pick<
  ScheduleItem,
  | "title"
  | "description"
  | "category"
  | "scheduleType"
  | "runAt"
  | "cronExpr"
  | "intervalMinutes"
  | "timezone"
  | "target"
> & { guardrails: Partial<ScheduleItem["guardrails"]>; enabled?: boolean };

export interface CalendarUpcomingEvent {
  kind: "upcoming";
  scheduleId: string;
  title: string;
  category: ScheduleCategory;
  status: ScheduleStatus;
  at: string;
  host: string;
  cwd: string;
  provider: string;
  cronExpr: string | null;
  scheduleType: ScheduleType;
  timezone: string;
}

export interface ScheduleRun {
  id: string;
  scheduleId: string;
  scheduleTitle: string;
  category: ScheduleCategory;
  trigger: "timer" | "manual" | "mcp";
  startedAt: string;
  finishedAt: string | null;
  status: ScheduleRunStatus;
  host: string;
  cwd: string;
  provider: string;
  sessionKey: string | null;
  sessionId: string | null;
  error: string | null;
  summary: string | null;
}

export interface ScheduleSummary {
  total: number;
  active: number;
  paused: number;
  completed: number;
  error: number;
  byCategory: Record<ScheduleCategory, number>;
  runsToday: number;
}

export interface CronPreview {
  valid: boolean;
  normalized?: string;
  description?: string;
  nextRuns?: string[];
  error?: string;
}
