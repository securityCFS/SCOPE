export const SUBAGENT_WORKTREE_SEGMENT: string;
export const CROSS_MODEL_SUBAGENT_HEADER: string;

export interface InferredSubagentMeta {
  isolation: string;
  role?: string;
  parentProvider?: string;
  worktreePath?: string;
}

export function isSubagentWorktreePath(cwd?: string | null): boolean;
export function isCrossModelSubagentText(text?: string | null): boolean;
export function inferCrossModelSubagentOf(input?: {
  cwd?: string | null;
  title?: string | null;
  firstUser?: string | null;
  prompt?: string | null;
}): InferredSubagentMeta | null;
export function isCrossModelSubagentEntry(entry?: {
  subagentOf?: unknown;
  cwd?: string | null;
  title?: string | null;
  rollout?: { cwd?: string | null; firstUser?: string | null } | null;
} | null): boolean;
