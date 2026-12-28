export const SUBAGENT_WORKTREE_SEGMENT = ".local/state/scope/subagent-worktrees";
export const CROSS_MODEL_SUBAGENT_HEADER = "[SCOPE 跨模型 Subagent 委派]";

export function isSubagentWorktreePath(cwd = "") {
  const norm = String(cwd || "").replace(/\\/g, "/");
  return (
    norm.includes(`/${SUBAGENT_WORKTREE_SEGMENT}/`) ||
    norm.endsWith(`/${SUBAGENT_WORKTREE_SEGMENT}`)
  );
}

export function isCrossModelSubagentText(text = "") {
  return String(text || "").trimStart().startsWith(CROSS_MODEL_SUBAGENT_HEADER);
}

export function inferCrossModelSubagentOf({ cwd = "", title = "", firstUser = "", prompt = "" } = {}) {
  const texts = [title, firstUser, prompt];
  const matchedText = texts.find((item) => isCrossModelSubagentText(item));
  const worktree = isSubagentWorktreePath(cwd);
  if (!matchedText && !worktree) return null;

  const meta = {
    isolation: worktree ? "worktree" : "readonly",
  };
  if (matchedText) {
    const roleMatch = matchedText.match(/角色[：:]\s*([^\n\r]+?)(?:\s+父会话来源[：:]|\s*$)/);
    if (roleMatch?.[1]) meta.role = roleMatch[1].trim().slice(0, 100);
    const parentMatch = matchedText.match(/父会话来源[：:]\s*([a-zA-Z0-9_-]+)/);
    if (parentMatch?.[1]) meta.parentProvider = parentMatch[1].trim().toLowerCase();
    if (/隔离模式[：:]\s*独立\s*Git\s*Worktree/i.test(matchedText) || worktree) {
      meta.isolation = "worktree";
    } else if (/隔离模式[：:]\s*共享目录/i.test(matchedText)) {
      meta.isolation = "shared";
    } else if (/隔离模式[：:]\s*只读/i.test(matchedText)) {
      meta.isolation = "readonly";
    }
  }
  if (worktree) meta.worktreePath = String(cwd || "");
  return meta;
}

export function isCrossModelSubagentEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.subagentOf) return true;
  if (isSubagentWorktreePath(entry.cwd || entry.rollout?.cwd || "")) return true;
  if (isCrossModelSubagentText(entry.title || "")) return true;
  if (isCrossModelSubagentText(entry.rollout?.firstUser || "")) return true;
  return false;
}
