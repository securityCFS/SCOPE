"use client";
import { maskAgyEmail, useAgyAccountName } from "./agy-accounts";
import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeftRight,
  Check,
  ExternalLink,
  GitBranch,
  Link2,
  LoaderCircle,
  Send,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import { AgentLogo } from "@/components/agent-logo";
import { ChoiceMenu } from "@/components/choice-menu";
import { bridgeUrl, hostRuntimeConfig } from "@/features/workspace/shared";
import type {
  AntigravityAuthStatus,
  ManagementState,
  ModelOption,
  ProviderAuthStatusesResponse,
  TaskGroup,
  TaskGroupSession,
} from "@/features/workspace/types";
import { hostLabel, LOCAL_HOST } from "@/lib/execution-host";
import { readJsonResponse } from "@/lib/http-json";
import { useLocale } from "@/lib/i18n";
import { CodexAccountSelect } from "./codex-accounts";
import { NativeModelControl } from "./NativeModelControl";
import {
  NativePermissionControl,
  type NativePermission,
} from "./NativePermissionControl";
import { NewAgentChoice, type NewAgent } from "./NewAgentChoice";
import "./task-handoff.css";

export type HandoffSourceSession = {
  host: string;
  cwd: string;
  provider: "codex" | "claude" | "antigravity";
  sessionId: string;
  key: string;
  profile?: string;
  title?: string;
};

export type HandoffTargetResult = {
  key: string;
  sessionId: string;
  host: string;
  provider: "codex" | "claude" | "antigravity";
  cwd: string;
  profile?: string;
  title?: string;
};

type PreviewResponse = {
  ok: boolean;
  taskGroup: TaskGroup | null;
  git: {
    isGit: boolean;
    branch: string;
    status: string[];
    recentCommits: string[];
  };
  skillInstalled: boolean;
  installedSkillPaths: string[];
  turnsCount: number;
  suggestedTitle: string;
  markdown: string;
  error?: string;
};

export function findTaskGroupForSession(
  management: ManagementState | undefined,
  source: Pick<HandoffSourceSession, "host" | "provider" | "sessionId" | "key">,
): TaskGroup | null {
  const groups = management?.taskGroups;
  if (!groups) return null;
  for (const group of Object.values(groups)) {
    if (
      group.sessions.some(
        (s) =>
          (source.key && s.key === source.key) ||
          (source.sessionId &&
            s.host === source.host &&
            s.provider === source.provider &&
            s.sessionId === source.sessionId),
      )
    ) {
      return group;
    }
  }
  return null;
}

const ROLE_PRESETS = [
  {
    id: "continue",
    mode: "handoff" as const,
    zh: "换 Session 接力继续",
    en: "Handoff & continue",
    instructionZh: "请对照交接上下文与当前工作区真实文件状态，无缝接力完成剩余步骤。",
    instructionEn: "Verify git/workspace facts against the handoff capsule and continue remaining work.",
  },
  {
    id: "review",
    mode: "delegate" as const,
    zh: "代码审阅 (Review)",
    en: "Code review",
    instructionZh: "请作为独立审阅者检查当前改动是否存在逻辑缺陷、边界问题、安全隐患或回归风险，列出具体文件与行号。",
    instructionEn: "Act as an independent reviewer: audit current changes for bugs, edge cases, security issues, and regressions.",
  },
  {
    id: "debug",
    mode: "delegate" as const,
    zh: "定位 / 修复 Bug",
    en: "Debug & fix",
    instructionZh: "请基于交接上下文复现并定位当前问题根因，给出最小验证修复方案并跑通回归测试。",
    instructionEn: "Reproduce and diagnose the root cause from the handoff context, apply a clean fix, and verify with tests.",
  },
  {
    id: "research",
    mode: "delegate" as const,
    zh: "深度方案调研",
    en: "Deep research",
    instructionZh: "请只读调研与当前任务相关的代码、文档与最佳实践，给出可执行方案与权衡建议（不要修改正在进行中的代码文件）。",
    instructionEn: "Perform read-only research on relevant codebase/docs and report concrete recommendations without conflicting edits.",
  },
];

export function TaskHandoffModal({
  open,
  onClose,
  source,
  management,
  localCliSupported = false,
  localDesktopAgySupported = false,
  candidateSessions = [],
  onSwitchSession,
}: {
  open: boolean;
  onClose: () => void;
  source: HandoffSourceSession;
  management?: ManagementState;
  localCliSupported?: boolean;
  localDesktopAgySupported?: boolean;
  candidateSessions?: Array<{
    key: string;
    sessionId: string;
    provider: "codex" | "claude" | "antigravity";
    title: string;
    profile?: string;
  }>;
  onSwitchSession?: (target: HandoffTargetResult, isNew?: boolean) => void;
}) {
  const { locale, tr } = useLocale();
  const existingGroup = useMemo(
    () => findTaskGroupForSession(management, source),
    [management, source],
  );
  const [tab, setTab] = useState<"dispatch" | "siblings">("dispatch");
  const [mode, setMode] = useState<"handoff" | "delegate">("handoff");
  const [targetProvider, setTargetProvider] = useState<NewAgent>(
    source.provider === "codex" ? "claude" : "codex",
  );
  const defaultHostAgyProfile = management
    ? hostRuntimeConfig(management, source.host).defaultAgyProfile || ""
    : "";
  const [targetAgyProfile, setTargetAgyProfile] = useState(
    source.provider === "antigravity" && !source.profile
      ? defaultHostAgyProfile
      : defaultHostAgyProfile,
  );
  const [targetCodexProfile, setTargetCodexProfile] = useState("");
  const [codexYolo, setCodexYolo] = useState(
    management ? hostRuntimeConfig(management, source.host).yolo : true,
  );
  const [codexModels, setCodexModels] = useState<ModelOption[]>([]);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [permissionMode, setPermissionMode] = useState<NativePermission>("auto");
  const [autoSupported, setAutoSupported] = useState<boolean | null>(null);
  const [taskTitle, setTaskTitle] = useState(
    existingGroup?.title || source.title || "",
  );
  const [roleLabel, setRoleLabel] = useState(tr("接力继续", "Continue handoff"));
  const [extraInstruction, setExtraInstruction] = useState("");
  const [markdown, setMarkdown] = useState("");
  const [previewData, setPreviewData] = useState<PreviewResponse | null>(null);
  const [loadedPreviewKey, setLoadedPreviewKey] = useState("");
  const [installSkillChecked, setInstallSkillChecked] = useState(true);
  const [skillBusy, setSkillBusy] = useState(false);
  const [dispatchBusy, setDispatchBusy] = useState(false);
  const [agyAuth, setAgyAuth] = useState<AntigravityAuthStatus | null>(null);
  const [notice, setNotice] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);
  const [siblingDrafts, setSiblingDrafts] = useState<Record<string, string>>({});
  const [siblingBusyKey, setSiblingBusyKey] = useState("");
  const [linkCandidateKey, setLinkCandidateKey] = useState("");
  const [linkBusy, setLinkBusy] = useState(false);

  const localProviderSupported =
    targetProvider === "codex"
      ? true
      : targetProvider === "antigravity"
        ? localCliSupported || localDesktopAgySupported
        : localCliSupported;
  const blockedOnLocal = source.host === LOCAL_HOST && !localProviderSupported;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  const previewRequestKey = open && source.host
    ? `${source.host}\0${source.cwd}\0${source.provider}\0${source.sessionId}\0${source.key}\0${mode}\0${existingGroup?.id || ""}`
    : "";
  const previewLoading = Boolean(previewRequestKey && loadedPreviewKey !== previewRequestKey);

  useEffect(() => {
    if (!previewRequestKey) return;
    let active = true;
    fetch(bridgeUrl("/api/task-handoff/preview"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        host: source.host,
        cwd: source.cwd,
        provider: source.provider,
        sessionId: source.sessionId,
        key: source.key,
        profile: source.profile || "",
        title: existingGroup?.title || source.title || "",
        groupId: existingGroup?.id || "",
        mode,
      }),
    })
      .then(async (res) => {
        const data = await readJsonResponse<PreviewResponse>(res, "读取交接上下文失败");
        if (!active) return;
        if (!res.ok) throw new Error(data.error || "读取交接上下文失败");
        setPreviewData(data);
        setMarkdown(data.markdown || "");
        setTaskTitle((prev) => prev || data.suggestedTitle || "");
        setInstallSkillChecked(!data.skillInstalled);
        setNotice((prev) => (prev?.kind === "error" ? null : prev));
      })
      .catch((cause) => {
        if (active) {
          setNotice({
            kind: "error",
            text: (cause as Error).message || "读取交接上下文失败",
          });
        }
      })
      .finally(() => {
        if (active) setLoadedPreviewKey(previewRequestKey);
      });
    return () => {
      active = false;
    };
  }, [previewRequestKey, source.host, source.cwd, source.provider, source.sessionId, source.key, source.profile, source.title, existingGroup?.id, existingGroup?.title, mode]);

  useEffect(() => {
    if (!open || targetProvider !== "antigravity" || !source.host || blockedOnLocal) {
      return;
    }
    const controller = new AbortController();
    fetch(bridgeUrl(`/api/auth/providers?host=${encodeURIComponent(source.host)}`), {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) return;
        const data = await readJsonResponse<ProviderAuthStatusesResponse>(res);
        if (!controller.signal.aborted) {
          setAgyAuth(data.antigravity || null);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [open, targetProvider, source.host, blockedOnLocal]);

  useEffect(() => {
    if (!open || targetProvider !== "codex" || !source.host || blockedOnLocal) {
      return;
    }
    const controller = new AbortController();
    const query =
      `/api/models?host=${encodeURIComponent(source.host)}` +
      (targetCodexProfile
        ? `&profile=${encodeURIComponent(targetCodexProfile)}`
        : "");
    fetch(bridgeUrl(query), {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) return;
        const data = await readJsonResponse<{ models?: ModelOption[] }>(res);
        if (!controller.signal.aborted) {
          setCodexModels(data.models || []);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [open, targetProvider, source.host, targetCodexProfile, blockedOnLocal]);

  const agyName = useAgyAccountName(source.host);
  if (!open) return null;

  const extraAgyProfiles = agyAuth?.profiles || [];
  const activeGroup = existingGroup || previewData?.taskGroup || null;
  const linkedSessions = activeGroup?.sessions || [];
  const linkableCandidates = candidateSessions.filter(
    (c) =>
      c.key !== source.key &&
      !linkedSessions.some(
        (s) =>
          s.key === c.key ||
          (c.sessionId && s.sessionId === c.sessionId && s.provider === c.provider),
      ),
  );

  async function installSkillNow() {
    setSkillBusy(true);
    setNotice(null);
    try {
      const res = await fetch(bridgeUrl("/api/task-handoff/install-skill"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host: source.host }),
      });
      const body = await readJsonResponse<{
        ok?: boolean;
        installedPaths?: string[];
        error?: string;
      }>(res, "同步 Skill 失败");
      if (!res.ok) throw new Error(body.error || "同步 Skill 失败");
      setPreviewData((prev) =>
        prev
          ? {
              ...prev,
              skillInstalled: true,
              installedSkillPaths: body.installedPaths || [],
            }
          : prev,
      );
      setInstallSkillChecked(false);
      setNotice({
        kind: "success",
        text: tr(
          `已将 scope-session-handoff Skill 同步至 ${hostLabel(source.host, locale)}（${(body.installedPaths || []).length} 个目录）。`,
          `Synced scope-session-handoff skill to ${hostLabel(source.host, locale)} (${(body.installedPaths || []).length} paths).`,
        ),
      });
    } catch (cause) {
      setNotice({ kind: "error", text: (cause as Error).message });
    } finally {
      setSkillBusy(false);
    }
  }

  async function runDispatch(switchAfter: boolean) {
    if (dispatchBusy || blockedOnLocal || !source.cwd) return;
    setDispatchBusy(true);
    setNotice(null);
    try {
      const res = await fetch(bridgeUrl("/api/task-handoff/dispatch"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          host: source.host,
          cwd: source.cwd,
          mode,
          groupId: activeGroup?.id || "",
          taskTitle: taskTitle.trim() || source.title || "协作任务",
          roleLabel: roleLabel.trim(),
          extraInstruction: extraInstruction.trim(),
          markdown: markdown.trim(),
          installSkill: installSkillChecked,
          skillInstalled: Boolean(previewData?.skillInstalled),
          sourceProvider: source.provider,
          sourceSessionId: source.sessionId,
          sourceKey: source.key,
          sourceProfile: source.profile || "",
          sourceTitle: source.title || "",
          targetProvider,
          ...(targetProvider === "antigravity"
            ? { targetAgyProfile }
            : {}),
          ...(targetProvider === "codex" && targetCodexProfile
            ? { targetCodexProfile }
            : {}),
          model,
          effort,
          permissionMode:
            targetProvider === "codex"
              ? codexYolo
                ? "yolo"
                : "workspace"
              : permissionMode,
        }),
      });
      const body = await readJsonResponse<{
        ok?: boolean;
        taskGroup?: TaskGroup;
        target?: HandoffTargetResult;
        handoffPath?: string;
        error?: string;
      }>(res, "派发交接会话失败");
      if (!res.ok) throw new Error(body.error || "派发交接会话失败");
      setNotice({
        kind: "success",
        text: tr(
          `已创建并关联 ${targetProvider} 会话${body.handoffPath ? `，交接文件：${body.handoffPath}` : ""}。`,
          `Launched and linked ${targetProvider} session${body.handoffPath ? ` (${body.handoffPath})` : ""}.`,
        ),
      });
      if (switchAfter && body.target && onSwitchSession) {
        onSwitchSession(
          {
            ...body.target,
            title: `${roleLabel.trim() || targetProvider} · ${taskTitle.trim() || source.title || ""}`,
          },
          true,
        );
        onClose();
      } else {
        setTab("siblings");
      }
    } catch (cause) {
      setNotice({ kind: "error", text: (cause as Error).message });
    } finally {
      setDispatchBusy(false);
    }
  }

  async function sendMessageToSibling(session: TaskGroupSession) {
    const prompt = (siblingDrafts[session.key] || "").trim();
    if (!prompt || siblingBusyKey) return;
    setSiblingBusyKey(session.key);
    setNotice(null);
    try {
      const res = await fetch(bridgeUrl("/api/task-handoff/message"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: session.key,
          host: session.host,
          provider: session.provider,
          sessionId: session.sessionId,
          cwd: activeGroup?.cwd || source.cwd,
          profile: session.profile || "",
          prompt,
        }),
      });
      const body = await readJsonResponse<{ ok?: boolean; error?: string }>(
        res,
        "发送协同消息失败",
      );
      if (!res.ok) throw new Error(body.error || "发送协同消息失败");
      setSiblingDrafts((prev) => ({ ...prev, [session.key]: "" }));
      setNotice({
        kind: "success",
        text: tr(
          `已向 ${session.roleLabel || session.provider} 发送协同指令。`,
          `Sent coordination message to ${session.roleLabel || session.provider}.`,
        ),
      });
    } catch (cause) {
      setNotice({ kind: "error", text: (cause as Error).message });
    } finally {
      setSiblingBusyKey("");
    }
  }

  async function linkExistingCandidate() {
    const candidate = linkableCandidates.find((c) => c.key === linkCandidateKey);
    if (!candidate || linkBusy) return;
    setLinkBusy(true);
    setNotice(null);
    try {
      const res = await fetch(bridgeUrl("/api/task-handoff/link"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "link",
          groupId: activeGroup?.id || "",
          title: taskTitle.trim() || source.title || "协作任务",
          host: source.host,
          cwd: source.cwd,
          sessions: [
            {
              provider: source.provider,
              host: source.host,
              sessionId: source.sessionId,
              key: source.key,
              profile: source.profile || "",
              title: source.title || "",
              roleLabel: "当前会话",
            },
            {
              provider: candidate.provider,
              host: source.host,
              sessionId: candidate.sessionId,
              key: candidate.key,
              profile: candidate.profile || "",
              title: candidate.title,
              roleLabel: "关联会话",
            },
          ],
        }),
      });
      const body = await readJsonResponse<{ ok?: boolean; error?: string }>(
        res,
        "关联会话失败",
      );
      if (!res.ok) throw new Error(body.error || "关联会话失败");
      setLinkCandidateKey("");
      setNotice({
        kind: "success",
        text: tr("已将该会话加入当前任务协作组。", "Linked session to this task group."),
      });
    } catch (cause) {
      setNotice({ kind: "error", text: (cause as Error).message });
    } finally {
      setLinkBusy(false);
    }
  }

  return (
    <div
      className="task-handoff-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !dispatchBusy) onClose();
      }}
    >
      <div
        className="task-handoff-modal"
        role="dialog"
        aria-modal="true"
        aria-label={tr("同任务换 Session 与多 Agent 调度", "Task Session Handoff & Multi-Agent Dispatch")}
      >
        <header className="task-handoff-head">
          <div>
            <h3>
              <ArrowLeftRight size={16} />
              {tr("同任务换 Session / 多 Agent 调度", "Session Handoff & Task Agents")}
            </h3>
            <p>
              {hostLabel(source.host, locale)} · {source.cwd || tr("未记录工作目录", "Unknown directory")}
            </p>
          </div>
          <button
            type="button"
            className="task-handoff-btn"
            onClick={onClose}
            disabled={dispatchBusy}
            aria-label={tr("关闭", "Close")}
          >
            <X size={14} />
          </button>
        </header>

        <div className="task-handoff-tabs" role="tablist">
          <button
            type="button"
            className={`task-handoff-tab${tab === "dispatch" ? " is-active" : ""}`}
            onClick={() => setTab("dispatch")}
          >
            <Sparkles size={13} />
            {tr("换 Session / 派发协同 Agent", "Handoff / Dispatch Agent")}
          </button>
          <button
            type="button"
            className={`task-handoff-tab${tab === "siblings" ? " is-active" : ""}`}
            onClick={() => setTab("siblings")}
          >
            <Users size={13} />
            {tr(
              `同任务关联 Agent (${linkedSessions.length})`,
              `Task Agents (${linkedSessions.length})`,
            )}
          </button>
        </div>

        <div className="task-handoff-body">
          {notice && (
            <div
              className={`task-handoff-banner${notice.kind === "error" ? " is-error" : ""}`}
              role={notice.kind === "error" ? "alert" : "status"}
            >
              {notice.text}
            </div>
          )}

          {tab === "dispatch" ? (
            <>
              <div className="task-handoff-mode-row">
                <button
                  type="button"
                  className={`task-handoff-mode-btn${mode === "handoff" ? " is-active" : ""}`}
                  onClick={() => {
                    setMode("handoff");
                    setRoleLabel(tr("接力继续", "Continue handoff"));
                  }}
                >
                  <strong>{tr("换 Session 切上下文 (Handoff)", "Switch Session with Context")}</strong>
                  <small>
                    {tr(
                      "将当前会话进展与 Git 事实打包为交接文档，切换到新 Session 或其他模型/凭据无缝续做。",
                      "Package conversation digest + git state into a handoff capsule and continue in a fresh session/provider.",
                    )}
                  </small>
                </button>
                <button
                  type="button"
                  className={`task-handoff-mode-btn${mode === "delegate" ? " is-active" : ""}`}
                  onClick={() => {
                    setMode("delegate");
                    setRoleLabel(tr("代码审阅 (Review)", "Code review"));
                  }}
                >
                  <strong>{tr("同任务派发协同 Agent", "Dispatch Sibling Agent")}</strong>
                  <small>
                    {tr(
                      "在同一个任务组下调度 Codex / Claude / Antigravity 分工协作（如 Review、修 Bug、调研）。",
                      "Spawn a sibling Codex / Claude / Antigravity agent under the same task group for review, debugging, or research.",
                    )}
                  </small>
                </button>
              </div>

              <div className="task-handoff-presets">
                {ROLE_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={`task-handoff-preset${roleLabel === tr(preset.zh, preset.en) ? " is-active" : ""}`}
                    onClick={() => {
                      setMode(preset.mode);
                      setRoleLabel(tr(preset.zh, preset.en));
                      setExtraInstruction(tr(preset.instructionZh, preset.instructionEn));
                    }}
                  >
                    {tr(preset.zh, preset.en)}
                  </button>
                ))}
              </div>

              <div className="task-handoff-field">
                <span className="task-handoff-field-label">
                  {tr("目标 Agent", "Target Agent")}
                </span>
                <NewAgentChoice
                  value={targetProvider}
                  onChange={(next) => {
                    setTargetProvider(next);
                    setModel("");
                    setEffort("");
                    setPermissionMode(next === "claude" ? "auto" : "default");
                  }}
                />
              </div>

              {targetProvider === "codex" && !blockedOnLocal && (
                <div className="task-handoff-cli-row">
                  <CodexAccountSelect
                    compact
                    host={source.host}
                    value={targetCodexProfile}
                    onChange={(next) => {
                      setTargetCodexProfile(next);
                      setModel("");
                      setEffort("");
                    }}
                  />
                  <ChoiceMenu
                    label={tr("Codex 模型", "Codex Model")}
                    searchable
                    searchPlaceholder={tr("搜索模型…", "Search models…")}
                    value={model}
                    options={[
                      { value: "", label: tr("主机默认模型", "Host default model") },
                      ...codexModels.map((item) => ({
                        value: item.id,
                        label: item.displayName || item.id,
                      })),
                    ]}
                    onChange={(nextModel) => {
                      const opt = codexModels.find((item) => item.id === nextModel);
                      setModel(nextModel);
                      setEffort(opt?.defaultReasoningEffort || "");
                    }}
                  />
                  <ChoiceMenu
                    label={tr("推理强度", "Reasoning effort")}
                    value={effort}
                    disabled={
                      !codexModels.find((item) => item.id === model)
                        ?.supportedReasoningEfforts?.length
                    }
                    options={[
                      { value: "", label: tr("默认推理强度", "Default effort") },
                      ...(
                        codexModels.find((item) => item.id === model)
                          ?.supportedReasoningEfforts || []
                      ).map((v) => ({
                        value: v,
                        label: v,
                      })),
                    ]}
                    onChange={setEffort}
                  />
                  <ChoiceMenu
                    label={tr("权限", "Permissions")}
                    value={codexYolo ? "yolo" : "workspace"}
                    options={[
                      {
                        value: "workspace",
                        label: tr("工作区权限", "Workspace"),
                        description: tr("越界操作按需审批", "Ask before out-of-workspace ops"),
                      },
                      {
                        value: "yolo",
                        label: tr("完全访问", "Full access"),
                        description: tr("不请求工具审批", "No tool approval prompts"),
                      },
                    ]}
                    onChange={(next) => setCodexYolo(next === "yolo")}
                  />
                </div>
              )}

              {targetProvider !== "codex" && !blockedOnLocal && (
                <div className="task-handoff-cli-row">
                  {targetProvider === "antigravity" && extraAgyProfiles.length > 0 && (
                    <ChoiceMenu
                      label={tr("Antigravity 凭据", "AGY Account")}
                      fieldLabel={tr("凭据", "Account")}
                      value={targetAgyProfile}
                      onChange={(next) => {
                        setTargetAgyProfile(next);
                        setModel("");
                        setEffort("");
                      }}
                      options={[
                        {
                          value: "",
                          label: agyName(agyAuth),
                          description: maskAgyEmail(agyAuth?.email) || undefined,
                        },
                        ...extraAgyProfiles.map((p, index) => ({
                          value: p.profile || "",
                          label: agyName(p, index + 1),
                          description: maskAgyEmail(p.email) || undefined,
                        })),
                      ]}
                    />
                  )}
                  <NativeModelControl
                    compact
                    allowLocal={localProviderSupported}
                    agyProfile={targetAgyProfile}
                    host={source.host}
                    provider={targetProvider}
                    value={model}
                    onChange={setModel}
                    effort={effort}
                    onEffortChange={setEffort}
                    onAutoSupportChange={setAutoSupported}
                  />
                  <NativePermissionControl
                    compact
                    autoSupported={autoSupported}
                    provider={targetProvider}
                    value={permissionMode}
                    onChange={setPermissionMode}
                  />
                </div>
              )}

              {blockedOnLocal && (
                <div className="task-handoff-banner is-error">
                  {tr(
                    `当前本机不支持直接启动 ${targetProvider} 新会话，请选择 Codex 或切换到远程设备会话。`,
                    `Local host does not support launching new ${targetProvider} sessions; choose Codex or a remote host.`,
                  )}
                </div>
              )}

              <div className="task-handoff-mode-row">
                <div className="task-handoff-field">
                  <label htmlFor="handoff-task-title">
                    {tr("任务组名称", "Task Group Title")}
                  </label>
                  <input
                    id="handoff-task-title"
                    value={taskTitle}
                    onChange={(e) => setTaskTitle(e.target.value)}
                    placeholder={tr("例如：修复 AGY 凭据切换", "e.g., Fix AGY profile switching")}
                  />
                </div>
                <div className="task-handoff-field">
                  <label htmlFor="handoff-role-label">
                    {tr("目标 Agent 角色标签", "Target Role Label")}
                  </label>
                  <input
                    id="handoff-role-label"
                    value={roleLabel}
                    onChange={(e) => setRoleLabel(e.target.value)}
                    placeholder={tr("接力继续 / 代码审阅 / 调研", "Continue / Review / Research")}
                  />
                </div>
              </div>

              <div className="task-handoff-field">
                <label htmlFor="handoff-extra-instruction">
                  {tr("交接 / 派发指令（可选）", "Handoff / Dispatch Instruction (Optional)")}
                </label>
                <textarea
                  id="handoff-extra-instruction"
                  rows={2}
                  value={extraInstruction}
                  onChange={(e) => setExtraInstruction(e.target.value)}
                  placeholder={tr(
                    "告诉新 Session 或协同 Agent 接下来最关键的目标…",
                    "Describe what the incoming session or sibling agent should focus on…",
                  )}
                />
              </div>

              <div className="task-handoff-skill-bar">
                <div className="task-handoff-skill-meta">
                  <span
                    className={`task-handoff-pill${previewData?.skillInstalled ? " is-ok" : ""}`}
                  >
                    {previewData?.skillInstalled ? (
                      <>
                        <Check size={11} />
                        {tr("已安装 scope-session-handoff Skill", "Handoff Skill Installed")}
                      </>
                    ) : (
                      tr("主机尚未同步 Handoff Skill", "Handoff Skill Not Installed")
                    )}
                  </span>
                  {previewData?.git?.isGit && (
                    <span className="task-handoff-pill">
                      <GitBranch size={11} />
                      {previewData.git.branch}
                      {previewData.git.status.length > 0
                        ? ` · ${previewData.git.status.length} 改动`
                        : " · clean"}
                    </span>
                  )}
                  {previewData && (
                    <span>
                      {tr(
                        `已提取 ${previewData.turnsCount} 条源会话上下文`,
                        `Extracted ${previewData.turnsCount} source turns`,
                      )}
                    </span>
                  )}
                </div>
                <div className="task-handoff-cli-row">
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5 }}>
                    <input
                      type="checkbox"
                      checked={installSkillChecked}
                      onChange={(e) => setInstallSkillChecked(e.target.checked)}
                    />
                    {tr("派发时同步 Skill", "Sync Skill on dispatch")}
                  </label>
                  <button
                    type="button"
                    className="task-handoff-btn"
                    disabled={skillBusy}
                    onClick={() => void installSkillNow()}
                  >
                    {skillBusy ? <LoaderCircle size={12} className="is-spinning" /> : <Sparkles size={12} />}
                    {tr("立即同步 Skill", "Sync Skill Now")}
                  </button>
                </div>
              </div>

              <div className="task-handoff-capsule">
                <details>
                  <summary>
                    {previewLoading
                      ? tr("正在生成交接上下文胶囊…", "Generating handoff capsule…")
                      : tr("查看 / 编辑交接上下文胶囊 (Markdown)", "Inspect / Edit Handoff Capsule (Markdown)")}
                  </summary>
                  <textarea
                    rows={12}
                    spellCheck={false}
                    value={markdown}
                    onChange={(e) => setMarkdown(e.target.value)}
                  />
                </details>
              </div>
            </>
          ) : (
            <div className="task-handoff-siblings">
              {activeGroup?.handoffPath && (
                <div className="task-handoff-skill-bar">
                  <span>
                    {tr("最新交接文件：", "Latest handoff file: ")}
                    <code>{activeGroup.handoffPath}</code>
                  </span>
                </div>
              )}

              {linkedSessions.length === 0 ? (
                <div className="task-handoff-skill-bar">
                  <span>
                    {tr(
                      "当前会话尚未加入协作任务组。你可以在「换 Session / 派发协同 Agent」中一键创建，或将下方同目录已有会话关联进来。",
                      "This session is not in a task group yet. Dispatch a handoff/sibling agent or link an existing session below.",
                    )}
                  </span>
                </div>
              ) : (
                linkedSessions.map((session) => {
                  const isCurrent =
                    session.key === source.key ||
                    (Boolean(source.sessionId) &&
                      session.sessionId === source.sessionId &&
                      session.provider === source.provider);
                  return (
                    <div
                      key={`${session.key}:${session.sessionId}`}
                      className={`task-handoff-sibling-card${isCurrent ? " is-current" : ""}`}
                    >
                      <div className="task-handoff-sibling-top">
                        <div className="task-handoff-sibling-id">
                          <AgentLogo provider={session.provider} size={15} />
                          <strong>{session.roleLabel || session.title || session.provider}</strong>
                          {session.profile && (
                            <span className="task-handoff-pill">{session.profile}</span>
                          )}
                          {isCurrent && (
                            <span className="task-handoff-pill is-ok">
                              {tr("当前查看", "Current")}
                            </span>
                          )}
                        </div>
                        {!isCurrent && onSwitchSession && (
                          <button
                            type="button"
                            className="task-handoff-btn"
                            onClick={() => {
                              onSwitchSession(
                                {
                                  key: session.key,
                                  sessionId: session.sessionId,
                                  host: session.host,
                                  provider: session.provider,
                                  cwd: activeGroup?.cwd || source.cwd,
                                  profile: session.profile,
                                  title: session.title,
                                },
                                false,
                              );
                              onClose();
                            }}
                          >
                            <ExternalLink size={12} />
                            {tr("切换过去", "Open")}
                          </button>
                        )}
                      </div>
                      <small style={{ color: "var(--muted)", fontSize: 11.5 }}>
                        {session.title && session.title !== session.roleLabel ? `${session.title} · ` : ""}
                        <code>{session.sessionId || session.key}</code>
                      </small>
                      {!isCurrent && (
                        <div className="task-handoff-msg-row">
                          <input
                            value={siblingDrafts[session.key] || ""}
                            onChange={(e) =>
                              setSiblingDrafts((prev) => ({
                                ...prev,
                                [session.key]: e.target.value,
                              }))
                            }
                            placeholder={tr(
                              "向该关联 Agent 发送一条协同指令…",
                              "Send a coordination instruction to this sibling agent…",
                            )}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.shiftKey) {
                                e.preventDefault();
                                void sendMessageToSibling(session);
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="task-handoff-btn"
                            disabled={
                              !(siblingDrafts[session.key] || "").trim() ||
                              siblingBusyKey === session.key
                            }
                            onClick={() => void sendMessageToSibling(session)}
                          >
                            {siblingBusyKey === session.key ? (
                              <LoaderCircle size={12} className="is-spinning" />
                            ) : (
                              <Send size={12} />
                            )}
                            {tr("发送", "Send")}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}

              {linkableCandidates.length > 0 && (
                <div className="task-handoff-field">
                  <span className="task-handoff-field-label">
                    {tr("关联同目录已有会话到当前任务", "Link an existing session in this directory")}
                  </span>
                  <div className="task-handoff-msg-row">
                    <select
                      value={linkCandidateKey}
                      onChange={(e) => setLinkCandidateKey(e.target.value)}
                    >
                      <option value="">
                        {tr("选择一个同目录会话…", "Choose a session in this directory…")}
                      </option>
                      {linkableCandidates.map((c) => (
                        <option key={c.key} value={c.key}>
                          {`[${c.provider}${c.profile ? `:${c.profile}` : ""}] ${c.title}`}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="task-handoff-btn"
                      disabled={!linkCandidateKey || linkBusy}
                      onClick={() => void linkExistingCandidate()}
                    >
                      {linkBusy ? <LoaderCircle size={12} className="is-spinning" /> : <Link2 size={12} />}
                      {tr("关联", "Link")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <footer className="task-handoff-footer">
          <small style={{ color: "var(--muted)", fontSize: 11.5 }}>
            {tr(
              "交接文档保存在目标主机 ~/.local/state/scope/handoffs/，不污染 Git 工作区",
              "Handoff capsules are saved in ~/.local/state/scope/handoffs/ without dirtying Git",
            )}
          </small>
          {tab === "dispatch" && (
            <div className="task-handoff-actions">
              <button
                type="button"
                className="task-handoff-btn"
                disabled={dispatchBusy || blockedOnLocal || !source.cwd}
                onClick={() => void runDispatch(false)}
              >
                {dispatchBusy && <LoaderCircle size={13} className="is-spinning" />}
                {tr("后台派发（留在当前页）", "Dispatch in Background")}
              </button>
              <button
                type="button"
                className="task-handoff-btn is-primary"
                disabled={dispatchBusy || blockedOnLocal || !source.cwd}
                onClick={() => void runDispatch(true)}
              >
                {dispatchBusy ? (
                  <LoaderCircle size={13} className="is-spinning" />
                ) : (
                  <ArrowLeftRight size={13} />
                )}
                {mode === "handoff"
                  ? tr("换 Session 并切换", "Handoff & Switch")
                  : tr("派发并进入会话", "Dispatch & Open")}
              </button>
            </div>
          )}
        </footer>
      </div>
    </div>
  );
}
