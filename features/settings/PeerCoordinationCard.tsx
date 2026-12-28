"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronRight,
  Network,
  RefreshCw,
  RotateCcw,
  Save,
} from "lucide-react";
import { ChoiceMenu } from "@/components/choice-menu";
import { bridgeUrl } from "@/features/workspace/shared";
import { readJsonResponse, readJsonResponseSafe } from "@/lib/http-json";
import { useLocale } from "@/lib/i18n";
import {
  cloneDefaultPeerCoordPolicy,
  normalizePeerCoordPolicy,
  type PeerAccessMode,
  type PeerCoordPolicy,
  type PeerDeliveryMode,
} from "@/lib/peer-coordination";

type LiveCounts = {
  runningTotal: number;
  residentTotal: number;
  recentIdleTotal: number;
  activeHostCount: number;
  totalCandidates: number;
};

type AuditTarget = {
  peerId: string;
  provider?: string;
  host?: string;
  cwd?: string;
  title?: string;
  tier?: string;
  status: string;
  deliveryMode?: string;
  woke?: boolean;
  answerPreview?: string;
  reason?: string;
};

type AuditInquiry = {
  inquiryId: string;
  createdAt: string;
  hop: number;
  question: string;
  caller?: {
    host?: string;
    provider?: string;
    cwd?: string;
    title?: string;
  };
  status: string;
  targets: AuditTarget[];
};

type ConfigResponse = {
  policy?: unknown;
  liveCounts?: Partial<LiveCounts>;
  recentInquiries?: AuditInquiry[];
  error?: string;
};

function policiesEqual(a: PeerCoordPolicy, b: PeerCoordPolicy): boolean {
  return (
    a.enabled === b.enabled &&
    a.sameCwd.mode === b.sameCwd.mode &&
    a.sameCwd.allowWake === b.sameCwd.allowWake &&
    a.sameCwd.recentActiveMinutes === b.sameCwd.recentActiveMinutes &&
    a.crossCwdRunning.mode === b.crossCwdRunning.mode &&
    a.crossHostRunning.mode === b.crossHostRunning.mode &&
    a.defaultDelivery === b.defaultDelivery &&
    a.maxBroadcastTargets === b.maxBroadcastTargets &&
    a.maxHops === b.maxHops
  );
}

function formatShortTime(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  return new Date(ts).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

async function fetchPeerCoordConfig(
  fallbackError: string,
  signal?: AbortSignal,
): Promise<{
  policy: PeerCoordPolicy;
  liveCounts: LiveCounts | null;
  recentInquiries: AuditInquiry[];
}> {
  const response = await fetch(bridgeUrl("/api/peer-coordination/config"), {
    cache: "no-store",
    signal,
  });
  const data = await readJsonResponse<ConfigResponse>(response, fallbackError);
  if (!response.ok) {
    throw new Error(data.error || fallbackError);
  }
  return {
    policy: normalizePeerCoordPolicy(data.policy),
    liveCounts: data.liveCounts
      ? {
          runningTotal: Number(data.liveCounts.runningTotal) || 0,
          residentTotal: Number(data.liveCounts.residentTotal) || 0,
          recentIdleTotal: Number(data.liveCounts.recentIdleTotal) || 0,
          activeHostCount: Number(data.liveCounts.activeHostCount) || 0,
          totalCandidates: Number(data.liveCounts.totalCandidates) || 0,
        }
      : null,
    recentInquiries: Array.isArray(data.recentInquiries)
      ? data.recentInquiries
      : [],
  };
}

export function PeerCoordinationCard() {
  const { tr } = useLocale();
  const [savedPolicy, setSavedPolicy] = useState<PeerCoordPolicy>(() =>
    cloneDefaultPeerCoordPolicy(),
  );
  const [draft, setDraft] = useState<PeerCoordPolicy>(() =>
    cloneDefaultPeerCoordPolicy(),
  );
  const [liveCounts, setLiveCounts] = useState<LiveCounts | null>(null);
  const [recentInquiries, setRecentInquiries] = useState<AuditInquiry[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [notice, setNotice] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);

  const loadErrorFallback = tr(
    "无法读取跨会话协调权限配置",
    "Failed to load peer coordination policy",
  );

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const next = await fetchPeerCoordConfig(loadErrorFallback);
      setSavedPolicy(next.policy);
      setDraft(next.policy);
      if (next.liveCounts) setLiveCounts(next.liveCounts);
      setRecentInquiries(next.recentInquiries);
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setLoading(false);
    }
  }, [loadErrorFallback]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    fetchPeerCoordConfig(loadErrorFallback, controller.signal)
      .then((next) => {
        if (cancelled) return;
        setSavedPolicy(next.policy);
        setDraft(next.policy);
        if (next.liveCounts) setLiveCounts(next.liveCounts);
        setRecentInquiries(next.recentInquiries);
      })
      .catch((error) => {
        if (!cancelled && !controller.signal.aborted) {
          setNotice({ kind: "error", text: (error as Error).message });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [loadErrorFallback]);

  const isDirty = useMemo(
    () => !policiesEqual(savedPolicy, draft),
    [savedPolicy, draft],
  );
  const isDefault = useMemo(
    () => policiesEqual(draft, cloneDefaultPeerCoordPolicy()),
    [draft],
  );

  const modeOptions: Array<{
    value: PeerAccessMode;
    label: string;
    description: string;
  }> = useMemo(
    () => [
      {
        value: "off",
        label: tr("关闭", "Off"),
        description: tr("对 Agent 隐藏该层级会话", "Hide peers in this tier"),
      },
      {
        value: "peek",
        label: tr("仅只读查看", "Peek only"),
        description: tr(
          "可零打扰读取最近摘要，不可发消息",
          "Zero-disturbance summary read only; no messaging",
        ),
      },
      {
        value: "ask",
        label: tr("可询问协作", "Peek + Ask"),
        description: tr(
          "支持 peer_peek 查看与 peer_ask 发问协作",
          "Allow both peer_peek inspection and peer_ask inquiries",
        ),
      },
    ],
    [tr],
  );

  const deliveryOptions: Array<{
    value: PeerDeliveryMode;
    label: string;
    description: string;
  }> = useMemo(
    () => [
      {
        value: "steer",
        label: tr("实时引导插入（推荐）", "Live steer mid-turn (recommended)"),
        description: tr(
          "直接走 Steer 模式即时投递给 Claude / Antigravity / Codex，无需排队等待本轮结束",
          "Deliver directly via live steer without waiting in queue",
        ),
      },
      {
        value: "queue",
        label: tr("排队投递", "Queue after turn"),
        description: tr(
          "等待目标当前轮次结束后答复，不打断正在执行的操作",
          "Wait until the peer finishes its current turn before answering",
        ),
      },
    ],
    [tr],
  );

  async function savePolicy() {
    if (saving || resetting) return;
    setSaving(true);
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/peer-coordination/config"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ policy: draft }),
      });
      const data = await readJsonResponseSafe<ConfigResponse>(response, {});
      if (!response.ok) {
        throw new Error(
          data.error ||
            tr("保存跨会话协调权限失败", "Failed to save peer coordination policy"),
        );
      }
      const next = normalizePeerCoordPolicy(data.policy ?? draft);
      setSavedPolicy(next);
      setDraft(next);
      if (data.liveCounts) {
        setLiveCounts({
          runningTotal: Number(data.liveCounts.runningTotal) || 0,
          residentTotal: Number(data.liveCounts.residentTotal) || 0,
          recentIdleTotal: Number(data.liveCounts.recentIdleTotal) || 0,
          activeHostCount: Number(data.liveCounts.activeHostCount) || 0,
          totalCandidates: Number(data.liveCounts.totalCandidates) || 0,
        });
      }
      setNotice({
        kind: "success",
        text: tr(
          "已保存跨会话 Agent 协调权限配置并立即生效（持久保存在 .scope/peer-coordination.json）。",
          "Peer coordination policy saved and active immediately (.scope/peer-coordination.json).",
        ),
      });
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setSaving(false);
    }
  }

  async function resetPolicy() {
    if (saving || resetting) return;
    setResetting(true);
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/peer-coordination/reset"), {
        method: "POST",
      });
      const data = await readJsonResponseSafe<ConfigResponse>(response, {});
      if (!response.ok) {
        throw new Error(
          data.error ||
            tr("恢复默认配置失败", "Failed to reset peer coordination policy"),
        );
      }
      const next = normalizePeerCoordPolicy(data.policy);
      setSavedPolicy(next);
      setDraft(next);
      setNotice({
        kind: "success",
        text: tr("已恢复默认分层协调权限。", "Restored default tiered peer coordination policy."),
      });
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setResetting(false);
    }
  }

  const tierStatusLabel: Record<string, string> = {
    answered: tr("已答复", "Answered"),
    pending: tr("等待中", "Pending"),
    denied: tr("已拒绝", "Denied"),
    skipped: tr("已跳过", "Skipped"),
    error: tr("失败", "Error"),
    waiting: tr("等待中", "Waiting"),
  };

  return (
    <div className="settings-card" data-testid="peer-coordination-card">
      <div className="settings-card-head">
        <div>
          <h2>
            <Network size={16} />
            {tr("跨会话 Agent 协调（Peer Coordination）", "Peer Agent Coordination")}
          </h2>
          <p>
            {tr(
              "允许 Claude Code、Codex 与 Antigravity 通过 MCP 工具（peer_list / peer_peek / peer_ask / peer_reply）按层级互相发现与内部核对分工。权限保存在 .scope/peer-coordination.json 并即时生效。",
              "Allows Claude Code, Codex, and Antigravity sessions to discover and coordinate with each other via MCP (peer_list / peer_peek / peer_ask / peer_reply) under strict tiered permissions stored in .scope/peer-coordination.json.",
            )}
          </p>
        </div>
        <div className="trusted-devices-head-actions">
          <span className={`settings-badge ${draft.enabled ? "ok" : ""}`}>
            {draft.enabled
              ? tr("协调已启用", "Enabled")
              : tr("协调已关闭", "Disabled")}
          </span>
          {liveCounts && (
            <span
              className="settings-badge"
              title={tr(
                "当前工作台可发现会话统计（不含子代理与已归档会话）",
                "Discoverable peer sessions currently visible to SCOPE (excluding subagents & archived)",
              )}
            >
              {tr(
                `运行中 ${liveCounts.runningTotal} · 常驻 ${liveCounts.residentTotal} · 近期 ${liveCounts.recentIdleTotal}`,
                `Running ${liveCounts.runningTotal} · Resident ${liveCounts.residentTotal} · Recent ${liveCounts.recentIdleTotal}`,
              )}
            </span>
          )}
          <button
            type="button"
            className="settings-icon-btn"
            disabled={loading}
            onClick={() => void loadConfig()}
            title={tr("刷新协调配置与实时统计", "Refresh policy and live peer counts")}
            aria-label={tr("刷新协调配置与实时统计", "Refresh policy and live peer counts")}
          >
            <RefreshCw size={14} className={loading ? "is-spinning" : ""} />
          </button>
        </div>
      </div>

      <label className="settings-checkbox peer-coord-master-toggle">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(e) => {
            setDraft((prev) => ({ ...prev, enabled: e.target.checked }));
            setNotice(null);
          }}
        />
        <span>
          {tr(
            "启用跨会话 Agent 内部协调（关闭后所有 peer_* 工具立即拒绝访问）",
            "Enable peer agent coordination (disabling immediately blocks all peer_* MCP calls)",
          )}
        </span>
      </label>

      <div
        className={`peer-coord-tiers${draft.enabled ? "" : " is-disabled"}`}
        aria-disabled={!draft.enabled}
      >
        <div className="peer-coord-tier-row">
          <div className="peer-coord-tier-info">
            <div className="peer-coord-tier-title">
              <strong>{tr("层级 1 · 同路径常驻与近期活跃会话", "Tier 1 · Same-directory resident & recent sessions")}</strong>
              <span className="settings-badge ok">{tr("支持唤醒", "Wake-capable")}</span>
            </div>
            <p>
              {tr(
                "同主机、相同工作目录下的运行中会话、常驻会话及近期活跃空闲会话。空闲会话仅在勾选允许唤醒时才会被自动恢复作答。",
                "Running, resident, and recently active idle sessions in the same host and working directory. Idle sessions are only woken when Wake is enabled below.",
              )}
            </p>
          </div>
          <div className="peer-coord-tier-control">
            <ChoiceMenu
              label={tr("同路径权限", "Same-directory access")}
              value={draft.sameCwd.mode}
              options={modeOptions}
              disabled={!draft.enabled}
              onChange={(value) => {
                setDraft((prev) => ({
                  ...prev,
                  sameCwd: { ...prev.sameCwd, mode: value as PeerAccessMode },
                }));
                setNotice(null);
              }}
            />
          </div>
          <div className="peer-coord-tier-suboptions">
            <label className="settings-checkbox">
              <input
                type="checkbox"
                disabled={!draft.enabled || draft.sameCwd.mode !== "ask"}
                checked={draft.sameCwd.allowWake}
                onChange={(e) => {
                  setDraft((prev) => ({
                    ...prev,
                    sameCwd: { ...prev.sameCwd, allowWake: e.target.checked },
                  }));
                  setNotice(null);
                }}
              />
              <span>
                {tr(
                  "允许唤醒同路径空闲/常驻会话（自动 resume 原会话作答）",
                  "Allow waking idle/resident sessions in the same directory",
                )}
              </span>
            </label>
            <label className="peer-coord-inline-number">
              <span>{tr("近期活跃窗口（分钟）", "Recent window (min)")}</span>
              <input
                type="number"
                min={5}
                max={1440}
                disabled={!draft.enabled || draft.sameCwd.mode === "off"}
                value={draft.sameCwd.recentActiveMinutes}
                onChange={(e) => {
                  setDraft((prev) => ({
                    ...prev,
                    sameCwd: {
                      ...prev.sameCwd,
                      recentActiveMinutes: Number(e.target.value),
                    },
                  }));
                  setNotice(null);
                }}
              />
            </label>
          </div>
        </div>

        <div className="peer-coord-tier-row">
          <div className="peer-coord-tier-info">
            <div className="peer-coord-tier-title">
              <strong>{tr("层级 2 · 跨路径运行中会话", "Tier 2 · Cross-directory running sessions")}</strong>
              <span className="settings-badge">{tr("仅运行中 · 不唤醒", "Running only · No wake")}</span>
            </div>
            <p>
              {tr(
                "同一台主机上、其他工作目录中当前正在运行的活体会话；不会扫描或唤醒已闲置会话。",
                "Currently running sessions in other directories on the same host; idle sessions are never discovered or woken.",
              )}
            </p>
          </div>
          <div className="peer-coord-tier-control">
            <ChoiceMenu
              label={tr("跨路径运行中权限", "Cross-directory running access")}
              value={draft.crossCwdRunning.mode}
              options={modeOptions}
              disabled={!draft.enabled}
              onChange={(value) => {
                setDraft((prev) => ({
                  ...prev,
                  crossCwdRunning: { mode: value as PeerAccessMode },
                }));
                setNotice(null);
              }}
            />
          </div>
        </div>

        <div className="peer-coord-tier-row">
          <div className="peer-coord-tier-info">
            <div className="peer-coord-tier-title">
              <strong>{tr("层级 3 · 跨设备运行中会话", "Tier 3 · Cross-host running sessions")}</strong>
              <span className="settings-badge">{tr("仅运行中 · 不唤醒", "Running only · No wake")}</span>
            </div>
            <p>
              {tr(
                "其他在线 SSH 主机上正在运行的活体会话（便于跨机器核对 GPU 实验、构建与服务归属）；联邦只读对端（peer:*）始终仅限只读查看。",
                "Currently running sessions on other online SSH hosts (ideal for checking GPU jobs or builds across machines); federated peer:* hosts stay read-only peek.",
              )}
            </p>
          </div>
          <div className="peer-coord-tier-control">
            <ChoiceMenu
              label={tr("跨设备运行中权限", "Cross-host running access")}
              value={draft.crossHostRunning.mode}
              options={modeOptions}
              disabled={!draft.enabled}
              onChange={(value) => {
                setDraft((prev) => ({
                  ...prev,
                  crossHostRunning: { mode: value as PeerAccessMode },
                }));
                setNotice(null);
              }}
            />
          </div>
        </div>
      </div>

      <div className="center-form-grid">
        <div className="settings-field">
          <span className="settings-field-label">
            {tr("运行中会话默认投递方式", "Default delivery to running peers")}
          </span>
          <ChoiceMenu
            label={tr("默认投递方式", "Default delivery")}
            value={draft.defaultDelivery}
            options={deliveryOptions}
            disabled={!draft.enabled}
            onChange={(value) => {
              setDraft((prev) => ({
                ...prev,
                defaultDelivery: value as PeerDeliveryMode,
              }));
              setNotice(null);
            }}
          />
        </div>
        <label className="settings-field">
          <span className="settings-field-label">
            {tr("单次广播最多询问数（1–12）", "Max broadcast targets (1–12)")}
          </span>
          <input
            type="number"
            min={1}
            max={12}
            disabled={!draft.enabled}
            value={draft.maxBroadcastTargets}
            onChange={(e) => {
              setDraft((prev) => ({
                ...prev,
                maxBroadcastTargets: Number(e.target.value),
              }));
              setNotice(null);
            }}
          />
        </label>
        <label className="settings-field">
          <span className="settings-field-label">
            {tr("最大级联跳数（防环，1–3）", "Max cascade hops (anti-loop, 1–3)")}
          </span>
          <input
            type="number"
            min={1}
            max={3}
            disabled={!draft.enabled}
            value={draft.maxHops}
            onChange={(e) => {
              setDraft((prev) => ({
                ...prev,
                maxHops: Number(e.target.value),
              }));
              setNotice(null);
            }}
          />
        </label>
      </div>

      <div className="settings-actions">
        <button
          type="button"
          className="center-primary"
          disabled={saving || resetting || !isDirty}
          onClick={() => void savePolicy()}
        >
          <Save size={14} />
          {saving
            ? tr("保存中…", "Saving…")
            : tr("保存协调权限", "Save coordination policy")}
        </button>
        <button
          type="button"
          className="center-secondary"
          disabled={saving || resetting || (isDefault && !isDirty)}
          onClick={() => void resetPolicy()}
        >
          <RotateCcw size={14} />
          {resetting
            ? tr("恢复中…", "Resetting…")
            : tr("恢复默认权限", "Reset defaults")}
        </button>
        {isDirty && (
          <span className="settings-badge warn">
            {tr("有未保存的更改", "Unsaved changes")}
          </span>
        )}
      </div>

      {notice && (
        <p className={`settings-status-banner ${notice.kind}`}>{notice.text}</p>
      )}

      {recentInquiries.length > 0 && (
        <details className="peer-coord-audit">
          <summary>
            <ChevronRight size={13} />
            <span>
              {tr(
                `最近跨会话协调记录（${recentInquiries.length} 条）`,
                `Recent peer coordination log (${recentInquiries.length})`,
              )}
            </span>
          </summary>
          <div className="peer-coord-audit-list">
            {recentInquiries.map((item) => (
              <div className="peer-coord-audit-row" key={item.inquiryId}>
                <div className="peer-coord-audit-head">
                  <strong>
                    {item.caller?.title || item.caller?.provider || "Agent"}
                  </strong>
                  <span className="settings-badge">
                    {item.inquiryId} · hop {item.hop}
                  </span>
                  <span className="peer-coord-audit-time">
                    {formatShortTime(item.createdAt)}
                  </span>
                </div>
                <p className="peer-coord-audit-q">{item.question}</p>
                {item.targets.length > 0 && (
                  <div className="peer-coord-audit-targets">
                    {item.targets.map((t) => (
                      <div
                        className="peer-coord-audit-target"
                        key={`${item.inquiryId}:${t.peerId}`}
                      >
                        <span
                          className={`settings-badge ${t.status === "answered" ? "ok" : t.status === "denied" || t.status === "error" ? "err" : ""}`}
                        >
                          {tierStatusLabel[t.status] || t.status}
                        </span>
                        <strong>{t.title || t.peerId}</strong>
                        <small>
                          {[t.provider, t.host, t.tier, t.woke ? tr("已唤醒", "woke") : ""]
                            .filter(Boolean)
                            .join(" · ")}
                        </small>
                        {(t.answerPreview || t.reason) && (
                          <span className="peer-coord-audit-answer">
                            {t.answerPreview || t.reason}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
