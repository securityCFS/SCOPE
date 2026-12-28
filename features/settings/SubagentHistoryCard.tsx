"use client";
import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Eye,
  GitBranch,
  LoaderCircle,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { ChoiceMenu } from "@/components/choice-menu";
import type { CrossModelCleanupResult } from "@/features/conversation/use-cross-model-subagents";
import { bridgeUrl } from "@/features/workspace/shared";
import { readJsonResponse } from "@/lib/http-json";
import { useLocale } from "@/lib/i18n";

type SubagentSummary = {
  total: number;
  active: number;
  finished: number;
  byStatus?: {
    working?: number;
    waiting_permission?: number;
    completed?: number;
    stopped?: number;
    failed?: number;
  };
  uncleanedWorktrees: number;
  activeWorktrees: number;
  olderThan24h: number;
  olderThan72h: number;
  olderThan168h: number;
  maxStored: number;
};

export function SubagentHistoryCard() {
  const { tr } = useLocale();
  const [summary, setSummary] = useState<SubagentSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [olderThanHours, setOlderThanHours] = useState("0");
  const [cleanupWorktrees, setCleanupWorktrees] = useState(true);
  const [forceDirtyWorktrees, setForceDirtyWorktrees] = useState(false);
  const [lastResult, setLastResult] = useState<CrossModelCleanupResult | null>(null);
  const [notice, setNotice] = useState<{ kind: "success" | "error"; text: string } | null>(
    null,
  );

  const fetchSummaryData = useCallback(
    async (signal?: AbortSignal) => {
      const response = await fetch(bridgeUrl("/api/subagents/summary"), {
        cache: "no-store",
        signal,
      });
      const data = await readJsonResponse<SubagentSummary & { error?: string }>(
        response,
        tr("无法读取历史子代理统计", "Failed to load subagent history summary"),
      );
      if (!response.ok) {
        throw new Error(
          data.error || tr("无法读取历史子代理统计", "Failed to load subagent history summary"),
        );
      }
      return data;
    },
    [tr],
  );

  const loadSummary = useCallback(async () => {
    setLoading(true);
    try {
      setSummary(await fetchSummaryData());
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setLoading(false);
    }
  }, [fetchSummaryData]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    fetchSummaryData(controller.signal)
      .then((data) => {
        if (!cancelled) {
          setSummary(data);
          setLoading(false);
        }
      })
      .catch((error) => {
        if (!cancelled && !controller.signal.aborted) {
          setNotice({ kind: "error", text: (error as Error).message });
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [fetchSummaryData]);

  async function runCleanup(dryRun: boolean) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/subagents/cleanup"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          olderThanHours: Number(olderThanHours) || 0,
          cleanupWorktrees,
          forceDirtyWorktrees: cleanupWorktrees ? forceDirtyWorktrees : false,
          dryRun,
        }),
      });
      const data = await readJsonResponse<CrossModelCleanupResult & { error?: string }>(
        response,
        tr("清理历史子代理失败", "Failed to clean historical subagents"),
      );
      if (!response.ok) {
        throw new Error(
          data.error || tr("清理历史子代理失败", "Failed to clean historical subagents"),
        );
      }
      setLastResult(data);
      const verb = dryRun ? tr("预计可清理", "Preview: would clean") : tr("已清理", "Cleaned");
      const parts = [
        tr(
          `${verb} ${data.removedCount} 条历史子代理记录`,
          `${verb} ${data.removedCount} historical subagent record(s)`,
        ),
      ];
      if (data.removedCliConversations > 0) {
        parts.push(
          tr(
            `${data.removedCliConversations} 条 CLI 缓存会话`,
            `${data.removedCliConversations} cached CLI conversation(s)`,
          ),
        );
      }
      if (data.cleanedWorktrees.length > 0) {
        parts.push(
          tr(
            `${data.cleanedWorktrees.length} 个隔离 Worktree`,
            `${data.cleanedWorktrees.length} isolated worktree(s)`,
          ),
        );
      }
      if (data.skippedDirtyWorktrees.length > 0) {
        parts.push(
          tr(
            `已保护 ${data.skippedDirtyWorktrees.length} 个含未合并/未跟踪改动的 Worktree`,
            `protected ${data.skippedDirtyWorktrees.length} dirty/unmerged worktree(s)`,
          ),
        );
      }
      if (data.skippedInUseWorktrees.length > 0) {
        parts.push(
          tr(
            `已保护 ${data.skippedInUseWorktrees.length} 个正被活跃子代理占用的 Worktree`,
            `protected ${data.skippedInUseWorktrees.length} in-use worktree(s)`,
          ),
        );
      }
      setNotice({ kind: "success", text: parts.join(" · ") });
      if (!dryRun) {
        setForceDirtyWorktrees(false);
        await loadSummary();
      }
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusy(false);
    }
  }

  const finishedCount = summary?.finished ?? 0;

  return (
    <div className="settings-card" data-testid="subagent-history-card">
      <div className="settings-card-head">
        <div>
          <h2>
            <Trash2 size={16} />
            {tr("历史子代理清理", "Historical Subagent Cleanup")}
          </h2>
          <p>
            {tr(
              "按时间范围批量清理已结束（已完成 / 已停止 / 失败）的跨模型子代理记录、臃肿 CLI 缓存与空闲 Worktree。运行中的子代理及被其占用的目录始终受保护，且底层会话标记保留不回流侧边栏。",
              "Prune finished cross-model subagent records, cached CLI transcripts, and idle worktrees. Running subagents and active worktrees are always protected, and host markers remain intact so cleaned subagents never reappear in the sidebar.",
            )}
          </p>
        </div>
        <div className="trusted-devices-head-actions">
          {summary && (
            <span
              className={`settings-badge ${finishedCount > 0 ? "warn" : "ok"}`}
              data-testid="subagent-history-summary-badge"
            >
              {tr(
                `共 ${summary.total} 条 · 运行中 ${summary.active} · 可清理 ${summary.finished}`,
                `${summary.total} total · ${summary.active} active · ${summary.finished} finished`,
              )}
            </span>
          )}
          <button
            type="button"
            className="settings-icon-btn"
            disabled={loading || busy}
            onClick={() => void loadSummary()}
            title={tr("刷新统计", "Refresh stats")}
            aria-label={tr("刷新历史子代理统计", "Refresh subagent history summary")}
          >
            <RefreshCw size={14} className={loading ? "is-spinning" : ""} />
          </button>
        </div>
      </div>

      {summary && (
        <div className="subagent-history-stats">
          <div className="subagent-history-stat">
            <span>{tr("运行中", "Active")}</span>
            <strong>{summary.active}</strong>
          </div>
          <div className="subagent-history-stat">
            <span>{tr("历史已结束", "Finished")}</span>
            <strong>{summary.finished}</strong>
          </div>
          <div className="subagent-history-stat">
            <span>{tr("历史未清理 Worktree", "Uncleaned worktrees")}</span>
            <strong>{summary.uncleanedWorktrees}</strong>
          </div>
          <div className="subagent-history-stat">
            <span>{tr("记录容量", "Registry usage")}</span>
            <strong>
              {summary.total} / {summary.maxStored}
            </strong>
          </div>
        </div>
      )}

      <div className="subagent-history-controls">
        <div className="settings-field">
          <span className="settings-field-label">{tr("清理范围", "Retention cutoff")}</span>
          <ChoiceMenu
            label={tr("清理范围", "Retention cutoff")}
            value={olderThanHours}
            options={[
              {
                value: "0",
                label: tr(
                  `全部已结束历史 (${summary?.finished ?? 0})`,
                  `All finished history (${summary?.finished ?? 0})`,
                ),
              },
              {
                value: "24",
                label: tr(
                  `超过 24 小时 (${summary?.olderThan24h ?? 0})`,
                  `Older than 24h (${summary?.olderThan24h ?? 0})`,
                ),
              },
              {
                value: "72",
                label: tr(
                  `超过 3 天 (${summary?.olderThan72h ?? 0})`,
                  `Older than 3 days (${summary?.olderThan72h ?? 0})`,
                ),
              },
              {
                value: "168",
                label: tr(
                  `超过 7 天 (${summary?.olderThan168h ?? 0})`,
                  `Older than 7 days (${summary?.olderThan168h ?? 0})`,
                ),
              },
            ]}
            onChange={(value) => setOlderThanHours(value)}
          />
        </div>

        <div className="subagent-history-checks">
          <label className="settings-checkbox">
            <input
              type="checkbox"
              checked={cleanupWorktrees}
              onChange={(e) => {
                setCleanupWorktrees(e.target.checked);
                if (!e.target.checked) setForceDirtyWorktrees(false);
              }}
            />
            <span>
              {tr(
                "同时清理空闲隔离 Worktree 及 scope-sub/* 分支（默认跳过含未合并/未跟踪改动或正在被活跃子代理使用的目录）",
                "Also remove idle isolated worktrees and scope-sub/* branches (protects dirty/unmerged and in-use worktrees by default)",
              )}
            </span>
          </label>
          {cleanupWorktrees && (
            <label className="settings-checkbox subagent-history-warn-check">
              <input
                type="checkbox"
                checked={forceDirtyWorktrees}
                onChange={(e) => setForceDirtyWorktrees(e.target.checked)}
              />
              <span>
                {tr(
                  "强制清理含未合并/未跟踪文件的历史 Worktree（谨慎开启；仍会保护正在被活跃子代理占用的目录）",
                  "Force-remove dirty/unmerged historical worktrees (in-use worktrees remain strictly protected)",
                )}
              </span>
            </label>
          )}
        </div>

        <div className="settings-inline-row">
          <button
            type="button"
            className="center-secondary"
            data-testid="subagent-history-preview-btn"
            disabled={busy || loading}
            onClick={() => void runCleanup(true)}
          >
            {busy ? <LoaderCircle size={14} className="is-spinning" /> : <Eye size={14} />}
            {tr("预览清理范围", "Preview cleanup")}
          </button>
          <button
            type="button"
            className="center-secondary is-danger-btn"
            data-testid="subagent-history-clean-btn"
            disabled={busy || loading || finishedCount === 0}
            onClick={() => void runCleanup(false)}
          >
            {busy ? <LoaderCircle size={14} className="is-spinning" /> : <Trash2 size={14} />}
            {tr("清理历史子代理", "Clean historical subagents")}
          </button>
        </div>
      </div>

      {notice && (
        <p className={`settings-status-banner ${notice.kind}`} data-testid="subagent-history-notice">
          {notice.text}
        </p>
      )}

      {lastResult &&
        (lastResult.skippedDirtyWorktrees.length > 0 ||
          lastResult.skippedInUseWorktrees.length > 0) && (
          <div className="subagent-history-protected">
            <div className="subagent-history-protected-head">
              <AlertTriangle size={14} />
              <strong>
                {tr(
                  `已自动保护的 Worktree（共 ${lastResult.skippedInUseWorktrees.length + lastResult.skippedDirtyWorktrees.length} 个）`,
                  `Protected worktrees (${lastResult.skippedInUseWorktrees.length + lastResult.skippedDirtyWorktrees.length})`,
                )}
              </strong>
            </div>
            <ul className="subagent-history-protected-list">
              {lastResult.skippedInUseWorktrees.map((item) => (
                <li key={`inuse-${item.id}`}>
                  <GitBranch size={12} />
                  <span className="subagent-history-protected-role">
                    {item.role || item.id}
                  </span>
                  <span className="settings-badge ok">
                    {tr(
                      `活跃占用 (${item.usedByIds.join(", ")})`,
                      `In use (${item.usedByIds.join(", ")})`,
                    )}
                  </span>
                </li>
              ))}
              {lastResult.skippedDirtyWorktrees.map((item) => (
                <li key={`dirty-${item.id}`}>
                  <GitBranch size={12} />
                  <span className="subagent-history-protected-role" title={item.worktreePath}>
                    {item.role || item.id}
                  </span>
                  <span className="settings-badge warn">
                    {tr(
                      `${item.trackedModified} 修改 · ${item.untracked} 未跟踪${item.unmergedCommits > 0 ? ` · ${item.unmergedCommits} 未合并提交` : ""}${item.ageHours != null ? ` · ${item.ageHours}h 前` : ""}`,
                      `${item.trackedModified} modified · ${item.untracked} untracked${item.unmergedCommits > 0 ? ` · ${item.unmergedCommits} unmerged` : ""}`,
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
    </div>
  );
}
