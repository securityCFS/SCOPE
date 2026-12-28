"use client";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowLeftRight, ArrowRight, ArrowUp, Bot, FolderOpen, KeyRound, LoaderCircle, Lock, RefreshCw, Square, UserRound } from "lucide-react";
import {
  historyContainsAssistantMessage,
  historyContainsUserPrompt,
  historyContainsUserTurn,
  mergeLiveTurnEvents,
  splitHistoryForActiveSpool,
  visibleSpoolTurns,
} from "@/lib/native-history";
import { isDuplicateErrorText } from "@/lib/claude-error";
import { readJsonResponse } from "@/lib/http-json";
import { useNativeHistory, type NativeSubagent } from "./use-native-history";
import { InlineTaskSubagentGroup, NativeHistoryView, NativeSubagentsPanel } from "./NativeHistoryView";
import { NativeErrorCard } from "./NativeErrorCard";
import { useNativeScroll } from "./use-native-scroll";
import { useAutoResizeTextarea } from "./use-auto-resize-textarea";
import { setSessionDraft, useSessionDraft } from "./use-session-draft";
import { NativeModelControl } from "./NativeModelControl";
import { NativeElicitation } from "./NativeElicitation";
import {
  DeliveryModeToggle,
  LiveMessageQueue,
  type DeliveryMode,
  type QueuedMessageItem,
} from "./LiveMessageQueue";
import { useSlashCommands } from "./use-slash-commands";
import { useClaudeSubagentWorkflow } from "./use-claude-subagent-workflow";
import {
  toCrossModelNativeSubagents,
  useCrossModelSubagents,
} from "./use-cross-model-subagents";
import { SubagentWorkflowDrawer } from "@/components/subagent-workflow-drawer";
import { CollapsibleUserMessage } from "@/components/collapsible-user-message";
import { MessageCopyButton } from "@/components/message-copy-button";
import { PortForwardsPopover } from "@/components/port-forwards-popover";
import { PluginConversationSlots } from "@/features/plugins/PluginConversationSlots";
import {
  ComposerAttachmentButton,
  ComposerAttachmentInput,
  ComposerAttachmentList,
  useComposerAttachments,
} from "./use-composer-attachments";
import { useLocale } from "@/lib/i18n";
import { useLayoutPrefs } from "@/lib/layout-prefs";
import { openRemoteFilePreview } from "@/lib/file-preview";
import { useSubagentDisplayPrefs } from "@/lib/subagent-display-prefs";
import {
  NativePermissionControl,
  type NativePermission,
} from "./NativePermissionControl";
import { AgentLogo } from "@/components/agent-logo";
import { ChoiceMenu } from "@/components/choice-menu";
import { QuotaInlineBadge } from "@/components/quota-meter";
import { agyRemaining, maskAgyEmail, useAgyAccountName, useAgyAutoSwitch } from "./agy-accounts";
import { bridgeUrl, MarkdownBody } from "@/features/workspace/shared";
import type {
  ManagementState,
  ProviderAuthStatusesResponse,
} from "@/features/workspace/types";
import {
  TaskHandoffModal,
  findTaskGroupForSession,
  type HandoffTargetResult,
} from "./TaskHandoffModal";
import { LOCAL_HOST, hostLabel } from "@/lib/execution-host";
import { isRemoteBrowserLocation } from "@/lib/remote-ports";
import {
  conversationPollRequest,
  conversationRequest,
  formatNetworkError,
  isTransientNetworkError,
  type CatalogEntry,
} from "./use-session-catalog";

import { NativeLiveEvents, NativePermissionRequest, type LiveEvent, type PermissionRequest } from "./NativeLiveEvents";

const ACTIVE = ["launching", "running", "unknown", "waiting_permission", "stopping", "finishing"];
type Turn = {
  notLaunched?: boolean;
  events?: LiveEvent[];
  subagents?: NativeSubagent[];
  queue?: QueuedMessageItem[];
  partial?: string;
  truncated?: boolean;
  createdAt?: number;
  id: string;
  prompt: string;
  text: string;
  error?: string;
  errorCode?: string;
  errorDetail?: string;
  rateLimit?: Record<string, unknown>;
  status: string;
};
type Conversation = CatalogEntry & {
  commands?: {name:string;description?:string}[];
  turns: Turn[];
  subagents?: NativeSubagent[];
  queue?: QueuedMessageItem[];
  steering?: { id: string; prompt: string; createdAt?: number } | null;
  interactive?: boolean;
  permissions?: PermissionRequest[];
  controlResults?: { id: string; status: string; error?: string }[];
  status: string;
  permissionMode?: NativePermission;
  effort?: string;
  agyProfile?: string;
  agyNextProfile?: string;
  agyRunEmail?: string;
  agySelectedEmail?: string;
  agyQueued?: { id: string; prompt: string; error?: string };
};
type OptimisticControl = {
  id: string;
  action: "message" | "steer" | "cancel_queued";
  mode?: DeliveryMode;
  queueId?: string;
  prompt?: string;
  rawDraft?: string;
  createdAt: number;
  inFlight: boolean;
};

function mergeNativeSubagents(
  historySubs: NativeSubagent[] = [],
  liveSubs: NativeSubagent[] = [],
  preferLive: boolean,
): NativeSubagent[] {
  const byKey = new Map<string, NativeSubagent>();
  const keyFor = (item: NativeSubagent) =>
    item.childId || item.agentId || item.toolUseId || item.id;
  const ordered = preferLive
    ? [...historySubs, ...liveSubs]
    : [...liveSubs, ...historySubs];
  for (const item of ordered) {
    if (!item?.id) continue;
    const key = keyFor(item);
    const existingKey =
      (byKey.has(key) && key) ||
      (item.childId && byKey.has(item.childId) && item.childId) ||
      (item.agentId && byKey.has(item.agentId) && item.agentId) ||
      (item.toolUseId && byKey.has(item.toolUseId) && item.toolUseId) ||
      (byKey.has(item.id) && item.id) ||
      "";
    const prev = existingKey ? byKey.get(existingKey) : undefined;
    if (!prev) {
      byKey.set(key, item);
      continue;
    }
    const prevAt = prev.updatedAt || 0;
    const nextAt = item.updatedAt || 0;
    const prevWorking = prev.status === "working";
    const nextWorking = item.status === "working";
    const newer = nextAt > prevAt || (nextAt === prevAt && prevWorking && !nextWorking);
    const merged: NativeSubagent = newer
      ? {
          ...prev,
          ...item,
          agentId: item.agentId || prev.agentId || item.childId || prev.childId,
          childId: item.childId || prev.childId,
          toolUseId: item.toolUseId || prev.toolUseId,
          model: item.model || prev.model,
          spawnDepth: item.spawnDepth ?? prev.spawnDepth,
          promptPreview: item.promptPreview || prev.promptPreview,
          taskTitle: item.taskTitle || prev.taskTitle,
          steps: item.steps?.length ? item.steps : prev.steps,
          partial: item.partial || prev.partial,
          hasWorkflow: Boolean(item.hasWorkflow || prev.hasWorkflow),
        }
      : {
          ...item,
          ...prev,
          agentId: prev.agentId || item.agentId || prev.childId || item.childId,
          childId: prev.childId || item.childId,
          toolUseId: prev.toolUseId || item.toolUseId,
          model: prev.model || item.model,
          spawnDepth: prev.spawnDepth ?? item.spawnDepth,
          promptPreview: prev.promptPreview || item.promptPreview,
          taskTitle: prev.taskTitle || item.taskTitle,
          steps: prev.steps?.length ? prev.steps : item.steps,
          partial: prev.partial || item.partial,
          hasWorkflow: Boolean(prev.hasWorkflow || item.hasWorkflow),
        };
    if (existingKey && existingKey !== key) {
      byKey.delete(existingKey);
    }
    byKey.set(key, merged);
  }
  return Array.from(byKey.values());
}

type ComposerSubmitPayload = {
  submittedAt: number;
  rawDraft: string;
  preview: string;
  tokens: Array<{ token: string }>;
  modeOverride?: DeliveryMode;
  clearAttachments: () => void;
};

const NativeComposerForm = memo(function NativeComposerForm({
  entry,
  liveCommands,
  isLocalReadOnly,
  isLocalDesktopAgy,
  isExternalLocked,
  isRemoteScopeActive,
  isComposerReadOnly,
  working,
  canControl,
  sending,
  controlBusy,
  hasPendingControl,
  conversationInteractive,
  deliveryMode,
  setDeliveryMode,
  permissionMode,
  setPermissionMode,
  model,
  setModel,
  effort,
  setEffort,
  autoSupported,
  setAutoSupported,
  localCliSupported,
  activeAgyProfile,
  accountPicker,
  accountNotice,
  switchPending,
  sendBlocked,
  providerName,
  onError,
  onStop,
  onSubmitPayload,
}: {
  entry: CatalogEntry;
  liveCommands?: { name: string; description?: string }[];
  isLocalReadOnly: boolean;
  isLocalDesktopAgy: boolean;
  isExternalLocked: boolean;
  isRemoteScopeActive: boolean;
  isComposerReadOnly: boolean;
  working: boolean;
  canControl: boolean;
  sending: boolean;
  controlBusy: boolean;
  hasPendingControl: boolean;
  conversationInteractive: boolean;
  deliveryMode: DeliveryMode;
  setDeliveryMode: React.Dispatch<React.SetStateAction<DeliveryMode>>;
  permissionMode: NativePermission;
  setPermissionMode: React.Dispatch<React.SetStateAction<NativePermission>>;
  model: string;
  setModel: React.Dispatch<React.SetStateAction<string>>;
  effort: string;
  setEffort: React.Dispatch<React.SetStateAction<string>>;
  autoSupported: boolean | null;
  setAutoSupported: React.Dispatch<React.SetStateAction<boolean | null>>;
  localCliSupported: boolean;
  activeAgyProfile: string;
  accountPicker?: React.ReactNode;
  accountNotice?: React.ReactNode;
  switchPending: boolean;
  sendBlocked: boolean;
  providerName: string;
  onError: (msg: string) => void;
  onStop: () => void;
  onSubmitPayload: (payload: ComposerSubmitPayload) => Promise<void>;
}) {
  const [draft, setDraft] = useSessionDraft(entry.key);
  const composer = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const { prefs: layoutPrefs } = useLayoutPrefs();
  useAutoResizeTextarea(textareaRef, draft, {
    minHeight: 44,
    maxHeight: layoutPrefs.composerMaxHeight,
    mobileMinHeight: 40,
    mobileMaxHeight: Math.min(layoutPrefs.composerMaxHeight, 220),
  });
  const { tr } = useLocale();
  const attach = useComposerAttachments({
    host: entry.host,
    scope: entry.key,
    persist: true,
    onError,
  });
  const slash = useSlashCommands({
    provider: entry.provider,
    host: entry.host,
    cwd: entry.cwd,
    sessionId: entry.sessionId,
    draft,
    setDraft,
    disabled: isLocalReadOnly,
    liveCommands: liveCommands?.length ? liveCommands : undefined,
    onLocal: (name) => {
      if (name === "stop") {
        onStop();
        return;
      }
      const button = composer.current?.querySelector<HTMLButtonElement>(
        name === "permissions"
          ? ".native-permission-control button"
          : ".native-model-trigger",
      );
      if (button?.disabled)
        onError("本轮结束后可调整下一轮的模型、强度和权限。");
      else button?.click();
    },
  });

  function formatPreview(rawText: string) {
    const trimmed = rawText.trim();
    const names = attach.attachments.map((item) => item.name).filter(Boolean);
    if (!names.length) return trimmed;
    const badge = `[附件: ${names.join(", ")}]`;
    return trimmed ? `${trimmed}\n${badge}` : badge;
  }

  function submit(modeOverride?: DeliveryMode) {
    if (sending || sendBlocked) return;
    if (slash.handleLocal()) return;
    const hasContent = Boolean(draft.trim() || attach.readyTokens.length > 0);
    if (
      !hasContent ||
      attach.hasUnready ||
      (working && !canControl) ||
      isComposerReadOnly ||
      !entry.cwd
    ) {
      return;
    }
    void onSubmitPayload({
      submittedAt: Date.now(),
      rawDraft: draft,
      preview: formatPreview(draft),
      tokens: attach.readyTokens,
      modeOverride,
      clearAttachments: attach.clear,
    });
  }

  return (
    <>
      <form
        ref={composer}
        className="native-composer"
        onDragOver={attach.onDragOver}
        onDrop={attach.onDrop}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {accountNotice}
        <ComposerAttachmentList
          attachments={attach.attachments}
          onRemove={attach.remove}
        />
        <ComposerAttachmentInput
          inputRef={attach.inputRef}
          onFiles={attach.uploadFiles}
        />
        {slash.panel}
        <textarea
          ref={textareaRef}
          {...slash.inputProps}
          aria-label={tr("发送消息", "Send message")}
          placeholder={
            isLocalDesktopAgy
              ? tr(
                  "本机 Antigravity Desktop 支持新建派发、进度监控与归档；多轮续聊请在 Antigravity 客户端中继续",
                  "Local Antigravity Desktop supports dispatching new sessions, live monitoring & archiving; continue multi-turn replies in the Antigravity app",
                )
              : isLocalReadOnly
                ? tr("本机历史记录仅支持只读查看", "Local history is read-only")
                : isRemoteScopeActive
                  ? tr(
                      "另一台 SCOPE 实例运行中 · 正在实时同步，本轮结束后自动解锁发送",
                      "Running on another SCOPE instance · Live syncing, unlocks after turn finishes",
                    )
                : isExternalLocked
                  ? tr(
                      "原外部终端占用中（只读锁定）· 请在原终端继续或退出后接管",
                      "Locked by external terminal (read-only) · Reply in original terminal or exit it to take over",
                    )
                  : !entry.cwd
                    ? tr("缺少工作目录，暂无法继续发送", "Working directory is required")
                    : working && switchPending
                      ? tr("写给下一轮，本轮完成后用所选账号发送…", "Queue for the selected account after this turn…")
                    : working && canControl
                      ? deliveryMode === "steer"
                        ? tr("输入实时引导消息，立即调整当前任务…", "Steer the active turn immediately…")
                        : tr("加入消息队列（当前轮完成后自动发送，或点 → 立即引导）…", "Queue a follow-up (runs next, or tap → to steer)…")
                      : tr("继续对话…（支持拖拽或粘贴附件）", "Continue conversation… (drop or paste files)")
          }
          rows={1}
          disabled={isComposerReadOnly || !entry.cwd}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onPaste={attach.onPaste}
          onKeyDown={(event) => {
            if (slash.onKeyDown(event)) return;
            if (
              working &&
              canControl &&
              !switchPending &&
              event.altKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              event.key.toLowerCase() === "m"
            ) {
              event.preventDefault();
              if (draft.trim() || attach.readyTokens.length > 0) {
                submit("steer");
              } else {
                setDeliveryMode((mode) => (mode === "queue" ? "steer" : "queue"));
              }
              return;
            }
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing &&
              event.nativeEvent.keyCode !== 229
            ) {
              event.preventDefault();
              const forceSteer =
                working && canControl && !switchPending && (event.ctrlKey || event.metaKey);
              submit(forceSteer ? "steer" : undefined);
            }
          }}
        />
        <footer>
          <span className="native-provider-badge" title={providerName}>
            <AgentLogo provider={entry.provider} />
            <span>{providerName}</span>
          </span>
          <ComposerAttachmentButton
            compact
            uploading={attach.uploading}
            disabled={isComposerReadOnly || !entry.cwd || (working && !canControl)}
            onClick={attach.openPicker}
          />
          <NativePermissionControl
            autoSupported={autoSupported}
            provider={entry.provider}
            compact
            value={permissionMode}
            onChange={setPermissionMode}
            disabled={working || isComposerReadOnly}
          />
          <NativeModelControl
            onAutoSupportChange={setAutoSupported}
            allowLocal={localCliSupported}
            agyProfile={activeAgyProfile}
            effort={effort}
            onEffortChange={setEffort}
            compact
            host={entry.host}
            provider={entry.provider}
            value={model}
            onChange={setModel}
            disabled={working || isComposerReadOnly}
          />
          {accountPicker}
          {working && canControl && !switchPending && (
            <DeliveryModeToggle
              mode={deliveryMode}
              onChange={setDeliveryMode}
              disabled={isComposerReadOnly}
            />
          )}
          {canControl && (
            <button
              className="native-stop"
              type="button"
              aria-label={`停止 ${providerName}`}
              title="停止当前 SCOPE 任务"
              disabled={controlBusy || hasPendingControl}
              onClick={onStop}
            >
              <Square size={14} />
            </button>
          )}
          <button
            type="submit"
            className={working && canControl && deliveryMode === "steer" ? "is-steer-submit" : undefined}
            aria-label={
              working && canControl && deliveryMode === "steer"
                ? tr("立即引导发送", "Steer now")
                : tr("发送消息", "Send message")
            }
            title={
              working && canControl
                ? deliveryMode === "steer"
                  ? tr("立即引导发送 (Ctrl+Enter / Alt+M)", "Steer now (Ctrl+Enter / Alt+M)")
                  : tr("加入队列 (Enter)，Ctrl+Enter 或 Alt+M 立即引导", "Queue (Enter), Ctrl+Enter or Alt+M to steer")
                : tr("发送消息 (Enter)", "Send (Enter)")
            }
            disabled={
              sending || sendBlocked ||
              (working && !canControl) ||
              (!working && (controlBusy || hasPendingControl)) ||
              (!draft.trim() && attach.attachments.length === 0) ||
              attach.hasUnready ||
              isComposerReadOnly ||
              !entry.cwd
            }
          >
            {working && canControl && deliveryMode === "steer" ? (
              <ArrowRight size={16} />
            ) : (
              <ArrowUp size={16} />
            )}
          </button>
        </footer>
      </form>
      <p
        className={`native-note${!isLocalReadOnly && !isExternalLocked && !isRemoteScopeActive ? " native-compose-hint" : ""}`}
      >
        {isLocalDesktopAgy
          ? tr(
              "本机 Antigravity Desktop 实时同步 / 新建本机 AGY 会话请点「新建会话」或在工作台派发",
              "Local Antigravity Desktop live sync / Use New Conversation or Workbench to dispatch a new local AGY session",
            )
          : isLocalReadOnly
            ? tr(
                "本机历史只读 / 新建 Claude / Antigravity 会话请选择远程设备",
                "Local history is read-only / Choose a remote host for new Claude / Antigravity sessions",
              )
          : working && switchPending
            ? tr("Enter 排队到下一轮 · 当前审批仍由原账号处理", "Enter to queue for the next account. Current approvals stay with this turn.")
          : isRemoteScopeActive
            ? tr(
                "另一台 SCOPE 实例正在执行此会话 / 每 3 秒自动同步进展，完成后自动解锁",
                "Running on another SCOPE instance / Auto-syncing every 3s, unlocks on completion",
              )
          : isExternalLocked
            ? tr(
                "正在只读监控外部终端会话 / 原终端退出后自动解锁发送",
                "Watching external terminal session (read-only) / Unlocks automatically after terminal exits",
              )
            : working && canControl
              ? deliveryMode === "steer"
                ? tr(
                    "Enter 立即引导 / Alt+M 切换模式 / Shift + Enter 换行",
                    "Enter to steer now / Alt+M to toggle mode / Shift + Enter for newline",
                  )
                : tr(
                    "Enter 加入队列 / Ctrl+Enter 或 Alt+M 立即引导 / Shift + Enter 换行",
                    "Enter to queue / Ctrl+Enter or Alt+M to steer now / Shift + Enter for newline",
                  )
              : tr(
                  `${permissionMode === "full" ? "完全访问 / 跳过权限审批 / " : ""}Enter 发送 / Shift + Enter 换行${working && !conversationInteractive ? " / 回复在本轮结束后显示" : ""}`,
                  `${permissionMode === "full" ? "Full access / Skipping approvals / " : ""}Enter to send / Shift + Enter for newline${working && !conversationInteractive ? " / Reply displays after turn finishes" : ""}`,
                )}
      </p>
    </>
  );
});

export function NativeConversation({
  entry,
  management,
  localCliSupported = false,
  localDesktopAgySupported = false,
  candidateSessions = [],
  onChanged,
  onAccounts,
  onSwitchSession,
}: {
  entry: CatalogEntry;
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
  onChanged: () => void;
  onAccounts?: () => void;
  onSwitchSession?: (target: HandoffTargetResult, isNew?: boolean) => void;
}) {
  const [conversation, setConversationState] = useState<Conversation | null>(null);
  const setConversation = useCallback((next: Conversation | null) => {
    if (!next) {
      setConversationState(null);
      return;
    }
    setConversationState((prev) => {
      if (!prev || prev.key !== next.key) return next;
      const mergedTurns = mergeLiveTurnEvents(prev.turns, next.turns);
      return mergedTurns === next.turns ? next : { ...next, turns: mergedTurns };
    });
  }, []);

  const [pendingControl, setPendingControl] = useState<{ id: string; prompt?: string } | null>(null);
  const pendingControlRef = useRef<{ id: string; prompt?: string } | null>(null);
  const [optimisticTurn, setOptimisticTurn] = useState<{ id: string; prompt: string; createdAt: number } | null>(null);
  const [optimisticControls, setOptimisticControls] = useState<OptimisticControl[]>([]);
  const optimisticControlsRef = useRef<OptimisticControl[]>([]);
  const triggerPollRef = useRef<((delayMs?: number) => void) | null>(null);
  const [deliveryMode, setDeliveryMode] = useState<DeliveryMode>("steer");
  const [readError, setReadError] = useState("");
  const [controlBusy, setControlBusy] = useState(false);
  const [model, setModel] = useState(entry.model || "");
  const [effort, setEffort] = useState("");
  const [autoSupported, setAutoSupported] = useState<boolean | null>(null);
  const [permissionMode, setPermissionMode] =
    useState<NativePermission>(entry.provider === "claude" ? "auto" : "default");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [switchingProfile, setSwitchingProfile] = useState(false);
  const sendLockRef = useRef(false);
  const sendAttemptRef = useRef<{
    key: string;
    signature: string;
    id: string;
  } | null>(null);
  const [loading, setLoading] = useState(Boolean(entry.managed));
  const [openSubagent, setOpenSubagent] = useState<{
    entryKey: string;
    id: string | null;
  } | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const { tr } = useLocale();
  const { prefs: subagentPrefs } = useSubagentDisplayPrefs();
  const isLocalReadOnly = entry.host === LOCAL_HOST && !localCliSupported;
  const isLocalDesktopAgy =
    isLocalReadOnly &&
    entry.provider === "antigravity" &&
    localDesktopAgySupported;
  const currentAgyProfile =
    entry.provider === "antigravity"
      ? conversation?.agyProfile ?? entry.agyProfile ?? entry.profile ?? ""
      : "";
  const selectedAgyProfile = conversation?.agyNextProfile ?? currentAgyProfile;
  const switchPending = conversation?.agyNextProfile !== undefined;
  const activeKey = conversation?.key || entry.key;
  const working =
    sending ||
    ACTIVE.includes(conversation?.status || "");
  const activeAgyProfile = working ? currentAgyProfile : selectedAgyProfile;
  function updateOptimisticControls(updater: (prev: OptimisticControl[]) => OptimisticControl[]) {
    const next = updater(optimisticControlsRef.current);
    optimisticControlsRef.current = next;
    setOptimisticControls(next);
  }
  function reconcileControl(value: Conversation) {
    const pendingControl = pendingControlRef.current;
    if (pendingControl) {
      const receipt = value.controlResults?.find(item => item.id === pendingControl.id);
      if (receipt) {
        if (receipt.status === "rejected") { setError(receipt.error || "操作未接收"); if (pendingControl.prompt) setSessionDraft(entry.key, pendingControl.prompt); }
        pendingControlRef.current = null; setPendingControl(null);
      } else if (!ACTIVE.includes(value.status)) {
        setError("本轮已结束，控制请求未确认，请核对后重试");
        if (pendingControl.prompt) setSessionDraft(entry.key, pendingControl.prompt);
        pendingControlRef.current = null; setPendingControl(null);
      }
    }
    const pendingList = optimisticControlsRef.current;
    if (!pendingList.length) return;
    const isActive = ACTIVE.includes(value.status);
    const results = value.controlResults || [];
    const serverQueueIds = new Set((value.queue || []).map((item) => item.id));
    const latestEvents = value.turns.at(-1)?.events || [];
    const eventControlIds = new Set(latestEvents.map((ev) => ev.controlId).filter(Boolean));
    const remaining: OptimisticControl[] = [];
    for (const item of pendingList) {
      const receipt = results.find((r) => r.id === item.id);
      if (receipt?.status === "rejected") {
        setError(receipt.error || "操作未接收");
        if (item.rawDraft) setSessionDraft(entry.key, (cur) => (cur ? cur : item.rawDraft!));
        continue;
      }
      if (!item.inFlight && item.action === "message" && item.mode !== "steer" && (serverQueueIds.has(item.id) || eventControlIds.has(item.id))) {
        continue;
      }
      if (!item.inFlight && (item.action === "steer" || item.mode === "steer") && (value.steering?.id === item.id || (item.queueId && value.steering?.id === item.queueId) || eventControlIds.has(item.id) || (item.queueId && eventControlIds.has(item.queueId)))) {
        continue;
      }
      if (!item.inFlight && item.action === "cancel_queued" && ((item.queueId && !serverQueueIds.has(item.queueId)) || receipt?.status === "accepted")) {
        continue;
      }
      if (!isActive && !item.inFlight) {
        if (item.rawDraft && receipt?.status !== "accepted") {
          setError("本轮已结束，消息未确认，已恢复到输入框");
          setSessionDraft(entry.key, (cur) => (cur ? cur : item.rawDraft!));
        }
        continue;
      }
      remaining.push(item);
    }
    if (remaining.length !== pendingList.length) {
      optimisticControlsRef.current = remaining;
      setOptimisticControls(remaining);
    }
  }
  const latestTurnId = conversation?.turns.at(-1)?.id || "";
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    let lastEtag = "";
    let lastStatus = conversation?.status || "";
    let queued = Boolean(conversation?.agyQueued && !conversation.agyQueued.error);
    let lastSteering = conversation?.steering || null;
    let consecutiveFailures = 0;
    const schedule = (delayMs: number) => {
      if (!active) return;
      clearTimeout(timer);
      timer = setTimeout(read, delayMs);
    };
    triggerPollRef.current = (delayMs = 150) => {
      lastEtag = "";
      schedule(delayMs);
    };
    function nextActiveInterval(status: string, steering: Conversation["steering"]) {
      const hasFastActivity =
        Boolean(pendingControlRef.current) ||
        optimisticControlsRef.current.length > 0 ||
        Boolean(steering);
      if (typeof document !== "undefined" && document.hidden) return 2500;
      if (status === "waiting_permission" && !hasFastActivity) return 2000;
      return isRemoteBrowserLocation() ? 1200 : 800;
    }
    async function read() {
      try {
        const res = await conversationPollRequest<Conversation>(
          `/api/cli-conversations?key=${encodeURIComponent(activeKey)}`,
          { signal: controller.signal, etag: lastEtag, retries: 1 },
        );
        if (!active || controller.signal.aborted) return;
        consecutiveFailures = 0;
        setReadError("");
        if (res.notModified) {
          if (res.etag) lastEtag = res.etag;
          if (ACTIVE.includes(lastStatus) || queued) {
            schedule(nextActiveInterval(lastStatus, lastSteering));
          }
          return;
        }
        const value = res.data;
        if (res.etag) lastEtag = res.etag;
        lastStatus = value.status;
        queued = Boolean(value.agyQueued && !value.agyQueued.error);
        lastSteering = value.steering || null;
        setConversation(value);
        if (!conversation) {
          setPermissionMode(value.permissionMode || (entry.provider === "claude" ? "auto" : "default"));
          setModel(value.model || "");
          setEffort(value.effort || "");
        }
        reconcileControl(value);
        if (ACTIVE.includes(value.status) || queued) {
          schedule(nextActiveInterval(value.status, value.steering));
        } else {
          onChanged();
        }
      } catch (cause) {
        if (!active || controller.signal.aborted) return;
        if (entry.managed || conversation) {
          consecutiveFailures += 1;
          const transient = isTransientNetworkError(cause);
          // Silently retry 1-2 transient network blips (e.g. Cloudflare QUIC reset)
          // without flashing a raw error banner inside the conversation stream.
          if (!transient || consecutiveFailures >= 3) {
            setReadError(
              formatNetworkError(cause, "与服务端连接暂时中断，正在自动重连…"),
            );
          }
          schedule(transient && consecutiveFailures < 3 ? 1500 * consecutiveFailures : 3500);
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    if (entry.managed || conversation) void read();
    return () => {
      active = false;
      controller.abort();
      clearTimeout(timer);
      triggerPollRef.current = null;
    };
    // A new submitted turn starts polling. Parent refresh callbacks need not restart it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, entry.managed, latestTurnId]);
  const nativeHistory = useNativeHistory(
    entry,
    conversation?.sessionId,
    conversation?.status,
  );
  const visibleTurns = useMemo(
    () =>
      visibleSpoolTurns(
        nativeHistory.history?.messages || [],
        conversation?.turns || [],
      ),
    [nativeHistory.history?.messages, conversation?.turns],
  );
  const displayHistory = useMemo(() => {
    const raw = nativeHistory.history;
    if (!raw) return null;
    const split = splitHistoryForActiveSpool(raw.messages || [], visibleTurns);
    if (!split.trimmed) return raw;
    return { ...raw, messages: split.messages };
  }, [nativeHistory.history, visibleTurns]);
  const subagents = useMemo(() => {
    const spoolSubagents =
      working || visibleTurns.length > 0 || !nativeHistory.history
        ? conversation?.subagents || conversation?.turns.at(-1)?.subagents || []
        : [];
    return mergeNativeSubagents(
      nativeHistory.history?.subagents || [],
      spoolSubagents,
      working,
    );
  }, [
    nativeHistory.history,
    conversation?.subagents,
    conversation?.turns,
    visibleTurns.length,
    working,
  ]);
  const externalLock = nativeHistory.history
    ? nativeHistory.history.externalLock || null
    : entry.externalLock || null;
  const scopeRun = nativeHistory.history
    ? nativeHistory.history.scopeRun || null
    : entry.scopeRun || null;
  const isRemoteScopeActive =
    Boolean(scopeRun?.active) && !working && !isLocalReadOnly;
  const isExternalLocked =
    Boolean(externalLock?.locked) && !working && !isRemoteScopeActive && !isLocalReadOnly;
  const isComposerReadOnly = isLocalReadOnly || isExternalLocked || isRemoteScopeActive;
  const resolvedSessionId = conversation?.sessionId || entry.sessionId;
  const resolvedCatalogKey =
    (entry.provider === "claude" || entry.provider === "antigravity") &&
    resolvedSessionId
      ? JSON.stringify([entry.host, entry.provider, resolvedSessionId])
      : entry.key;
  const canInspectSubagents =
    entry.provider === "claude" || entry.provider === "antigravity";
  const isDrawerOpen =
    openSubagent?.entryKey === entry.key && canInspectSubagents;
  const activeSubagentId = isDrawerOpen ? openSubagent.id : null;
  const crossSubagents = useCrossModelSubagents({
    host: entry.host,
    parentKey: resolvedCatalogKey,
    parentProvider: entry.provider,
    parentSessionId: resolvedSessionId,
    activeSubagentId,
    enabled: canInspectSubagents,
  });
  const crossNativeSubagents = useMemo(
    () => toCrossModelNativeSubagents(crossSubagents.records),
    [crossSubagents.records],
  );
  const allSubagents = useMemo(
    () => [...crossNativeSubagents, ...subagents],
    [crossNativeSubagents, subagents],
  );
  const workingSubagentsCount = useMemo(
    () =>
      allSubagents.filter(
        (item) =>
          item.status === "working" ||
          item.status === "running" ||
          item.status === "waiting_permission",
      ).length,
    [allSubagents],
  );
  const totalSubagentsCount =
    Math.max(nativeHistory.history?.totalSubagents || 0, subagents.length) +
    crossSubagents.records.length;
  const claudeWorkflow = useClaudeSubagentWorkflow(
    resolvedCatalogKey,
    entry.provider,
    subagents,
    crossSubagents.isCrossModelActive ? null : activeSubagentId,
  );
  const subagentDrawerItems = useMemo(
    () => [
      ...crossSubagents.drawerItems,
      ...subagents.map((item) => ({
        id: item.childId || item.agentId || item.id,
        label: item.role || item.id,
        role: item.role,
        typeName: item.typeName,
        model: item.model,
        spawnDepth: item.spawnDepth,
        status: item.status,
        lastAction: item.lastAction,
        taskTitle: item.taskTitle,
        updatedAt: item.updatedAt,
      })),
    ],
    [subagents, crossSubagents.drawerItems],
  );
  const refreshNativeHistory = nativeHistory.refresh;
  const wasRemoteScopeActiveRef = useRef(isRemoteScopeActive);
  useEffect(() => {
    if (wasRemoteScopeActiveRef.current && !isRemoteScopeActive) {
      onChanged();
    }
    wasRemoteScopeActiveRef.current = isRemoteScopeActive;
  }, [isRemoteScopeActive, onChanged]);
  useEffect(() => {
    if (
      working ||
      (workingSubagentsCount === 0 && !isExternalLocked && !isRemoteScopeActive) ||
      !nativeHistory.available
    ) {
      return;
    }
    const timer = setInterval(() => {
      if (!document.hidden) void refreshNativeHistory();
    }, isRemoteScopeActive ? 3000 : 4000);
    return () => clearInterval(timer);
  }, [
    working,
    workingSubagentsCount,
    isExternalLocked,
    isRemoteScopeActive,
    nativeHistory.available,
    refreshNativeHistory,
  ]);
  const optimisticSteerMessages = useMemo(
    () =>
      optimisticControls.filter(
        (c) => (c.action === "steer" || c.mode === "steer") && Boolean(c.prompt),
      ),
    [optimisticControls],
  );
  const scrollTurns = useMemo(
    () => (optimisticTurn ? [...(conversation?.turns || []), optimisticTurn] : conversation?.turns),
    [conversation?.turns, optimisticTurn],
  );
  const scrollContentKey = useMemo(() => {
    const histMsgs = displayHistory?.messages || [];
    const lastHist = histMsgs.at(-1);
    const lastVis = visibleTurns.at(-1);
    const lastEv = lastVis?.events?.at(-1);
    return [
      histMsgs.length,
      lastHist?.id || "",
      lastHist?.role || "",
      lastHist?.text?.length || 0,
      lastHist?.thinking?.length || 0,
      visibleTurns.length,
      lastVis?.id || "",
      lastVis?.status || "",
      lastVis?.events?.length || 0,
      lastEv?.kind || "",
      lastEv?.text?.length || 0,
      lastVis?.partial?.length || 0,
      lastVis?.text?.length || 0,
      lastVis?.error || "",
      optimisticTurn?.id || "",
      optimisticSteerMessages.map((item) => item.id).join(","),
      conversation?.permissions?.length || 0,
    ].join("|");
  }, [
    displayHistory?.messages,
    visibleTurns,
    optimisticTurn?.id,
    optimisticSteerMessages,
    conversation?.permissions?.length,
  ]);
  const { scroll, content, onScroll, toBottom, older, atBottom, hasUnread } = useNativeScroll({
    history: displayHistory,
    turns: scrollTurns,
    contentKey: scrollContentKey,
    ready:
      !loading &&
      (!nativeHistory.available ||
        Boolean(nativeHistory.history || nativeHistory.error)),
    working,
  });
  async function control(action: string, values: Record<string, unknown> = {}) {
    if (controlBusy || pendingControl) return false;
    setControlBusy(true); setError("");
    const id = crypto.randomUUID();
    try {
      await conversationRequest("/api/cli-conversations/control", { key: activeKey, id, action, ...values });
      pendingControlRef.current = { id, prompt: action === "message" ? String(values.prompt) : undefined };
      setPendingControl(pendingControlRef.current);
      triggerPollRef.current?.(160);
      return true;
    } catch (cause) { setError((cause as Error).message); return false; }
    finally { setControlBusy(false); }
  }
  const canControl = Boolean(conversation?.interactive && ["running", "waiting_permission"].includes(conversation.status));
  function resolveAttemptId(rawText: string, tokens: Array<{ token: string }>) {
    const signature = JSON.stringify({
      text: rawText.trim(),
      tokens: tokens.map((item) => item.token),
    });
    const prev = sendAttemptRef.current;
    if (prev && prev.key === entry.key && prev.signature === signature) {
      return prev.id;
    }
    const id = crypto.randomUUID();
    sendAttemptRef.current = { key: entry.key, signature, id };
    return id;
  }
  async function sendLiveControl(
    mode: DeliveryMode,
    payload: ComposerSubmitPayload,
  ) {
    if (sendLockRef.current) return;
    const { rawDraft, preview, tokens, clearAttachments } = payload;
    const id = resolveAttemptId(rawDraft, tokens);
    sendLockRef.current = true;
    setError("");
    // Instant mobile-first feedback: clear composer and surface the item immediately.
    setSessionDraft(entry.key, "");
    clearAttachments();
    const optimistic: OptimisticControl = {
      id,
      action: mode === "steer" ? "steer" : "message",
      mode,
      prompt: preview,
      rawDraft,
      createdAt: payload.submittedAt,
      inFlight: true,
    };
    updateOptimisticControls((prev) => [...prev, optimistic]);
    toBottom();
    try {
      const result = await conversationRequest<{ status?: string; deduplicated?: boolean }>(
        "/api/cli-conversations/control",
        {
          key: activeKey,
          id,
          action: "message",
          mode,
          prompt: rawDraft,
          attachments: tokens,
        },
      );
      sendAttemptRef.current = null;
      if (result?.deduplicated || result?.status === "deduplicated") {
        updateOptimisticControls((prev) => prev.filter((item) => item.id !== id));
      } else {
        updateOptimisticControls((prev) =>
          prev.map((item) => (item.id === id ? { ...item, inFlight: false } : item)),
        );
      }
      triggerPollRef.current?.(150);
    } catch (cause) {
      updateOptimisticControls((prev) => prev.filter((item) => item.id !== id));
      setError((cause as Error).message);
      if (rawDraft) setSessionDraft(entry.key, (cur) => (cur ? cur : rawDraft));
    } finally {
      sendLockRef.current = false;
    }
  }
  async function steerQueued(queueId: string) {
    if (!canControl) return;
    const id = crypto.randomUUID();
    setError("");
    updateOptimisticControls((prev) => [
      ...prev,
      { id, action: "steer", queueId, createdAt: Date.now(), inFlight: true },
    ]);
    try {
      await conversationRequest("/api/cli-conversations/control", {
        key: activeKey,
        id,
        action: "steer",
        queueId,
      });
      updateOptimisticControls((prev) =>
        prev.map((item) => (item.id === id ? { ...item, inFlight: false } : item)),
      );
      triggerPollRef.current?.(150);
    } catch (cause) {
      updateOptimisticControls((prev) => prev.filter((item) => item.id !== id));
      setError((cause as Error).message);
    }
  }
  async function cancelQueued(queueId: string) {
    if (!canControl) return;
    const id = crypto.randomUUID();
    setError("");
    updateOptimisticControls((prev) => [
      ...prev,
      { id, action: "cancel_queued", queueId, createdAt: Date.now(), inFlight: true },
    ]);
    try {
      await conversationRequest("/api/cli-conversations/control", {
        key: activeKey,
        id,
        action: "cancel_queued",
        queueId,
      });
      updateOptimisticControls((prev) =>
        prev.map((item) => (item.id === id ? { ...item, inFlight: false } : item)),
      );
      triggerPollRef.current?.(150);
    } catch (cause) {
      updateOptimisticControls((prev) => prev.filter((item) => item.id !== id));
      setError((cause as Error).message);
    }
  }
  async function sendPayload(payload: ComposerSubmitPayload) {
    if (sendLockRef.current || sending || switchingProfile || conversation?.agyQueued) return;
    const { rawDraft, preview, tokens, modeOverride, clearAttachments } = payload;
    const hasContent = Boolean(rawDraft.trim() || tokens.length > 0);
    if (!hasContent || (working && !canControl) || isComposerReadOnly || !entry.cwd)
      return;
    if (working && canControl && switchPending) {
      if (tokens.length) {
        setError(tr("换号排队暂支持文字，附件已保留，请在本轮完成后发送。", "Attachments are kept. Send them after this turn finishes."));
        return;
      }
      sendLockRef.current = true;
      setSending(true);
      setError("");
      try {
        const next = await conversationRequest<Conversation>("/api/cli-conversations/agy-followup", {
          id: resolveAttemptId(rawDraft, tokens), key: activeKey, turnId: latestTurnId,
          profile: selectedAgyProfile, prompt: rawDraft,
        });
        setConversation(next);
        setSessionDraft(entry.key, current => current === rawDraft ? "" : current);
        sendAttemptRef.current = null;
      } catch (cause) {
        setError((cause as Error).message);
      } finally {
        sendLockRef.current = false;
        setSending(false);
        triggerPollRef.current?.(0);
      }
      return;
    }
    if (working && canControl) {
      void sendLiveControl(modeOverride || deliveryMode, payload);
      return;
    }
    if (controlBusy || pendingControl) return;
    sendLockRef.current = true;
    const prevDraft = rawDraft;
    const requestId = resolveAttemptId(prevDraft, tokens);
    const optId = `opt-${requestId}`;
    setSending(true);
    setError("");
    // Instant mobile feedback: clear input and display user bubble before network roundtrip.
    setSessionDraft(entry.key, "");
    setOptimisticTurn({ id: optId, prompt: preview, createdAt: payload.submittedAt });
    toBottom();
    try {
      const result = await conversationRequest<Conversation>(
        "/api/cli-conversations/send",
        {
          key: activeKey,
          requestId,
          prompt: prevDraft,
          attachments: tokens,
          model,
          effort,
          permissionMode,
          ...(entry.provider === "antigravity" ? { agyProfile: activeAgyProfile, expectedEmail: selectedAccount?.email } : {}),
        },
      );
      sendAttemptRef.current = null;
      if (tokens.length) clearAttachments();
      setConversation(result);
      if (Array.isArray(result.turns) && result.turns.length > 0) {
        setOptimisticTurn(null);
      }
      onChanged();
    } catch (cause) {
      setOptimisticTurn(null);
      triggerPollRef.current?.(0);
      if (prevDraft) setSessionDraft(entry.key, (cur) => (cur ? cur : prevDraft));
      setError((cause as Error).message);
    } finally {
      sendLockRef.current = false;
      setSending(false);
    }
  }
  const mergedQueue = useMemo(() => {
    const cancelledIds = new Set(
      optimisticControls
        .filter((c) => c.action === "cancel_queued" && c.queueId)
        .map((c) => c.queueId!),
    );
    const steeringQueueIds = new Set(
      optimisticControls
        .filter((c) => c.action === "steer" && c.queueId)
        .map((c) => c.queueId!),
    );
    const serverItems = (conversation?.queue || [])
      .filter((item) => !cancelledIds.has(item.id))
      .map((item) => ({
        ...item,
        steering: steeringQueueIds.has(item.id),
      }));
    const seenIds = new Set(serverItems.map((item) => item.id));
    const optimisticQueued = optimisticControls
      .filter((c) => c.action === "message" && c.mode !== "steer" && !seenIds.has(c.id))
      .map((c) => ({
        id: c.id,
        prompt: c.prompt || "",
        createdAt: c.createdAt,
        pending: c.inFlight,
      }));
    return [...serverItems, ...optimisticQueued];
  }, [conversation?.queue, optimisticControls]);
  const serverSteering = conversation?.steering || null;
  const activeSteeringItem = useMemo(() => {
    if (serverSteering) return serverSteering;
    const directSteer = optimisticControls.find(
      (c) => (c.action === "steer" || c.mode === "steer") && c.prompt,
    );
    if (directSteer?.prompt) {
      return { id: directSteer.id, prompt: directSteer.prompt };
    }
    return null;
  }, [serverSteering, optimisticControls]);
  const [providerQuotaState, setProviderQuotaState] = useState<{
    key: string;
    data: ProviderAuthStatusesResponse;
  } | null>(null);
  const [quotaRevision, setQuotaRevision] = useState(0);
  const quotaScopeKey = !isLocalReadOnly
    ? `${entry.host}:${entry.provider}`
    : "";
  useEffect(() => {
    if (!quotaScopeKey) return;
    const controller = new AbortController();
    fetch(
      bridgeUrl(`/api/auth/providers?host=${encodeURIComponent(entry.host)}${quotaRevision ? "&refresh=1" : ""}`),
      { signal: controller.signal, cache: "no-store" },
    )
      .then(async (response) => {
        if (!response.ok) throw new Error("读取账号失败");
        const data = await readJsonResponse<ProviderAuthStatusesResponse>(response);
        if (controller.signal.aborted) return;
        setProviderQuotaState({ key: quotaScopeKey, data });
      })
      .catch(() => {
        if (quotaRevision && !controller.signal.aborted) setError(tr("刷新账号失败，请重试", "Could not refresh accounts. Please retry."));
      });
    return () => controller.abort();
  }, [entry.host, quotaScopeKey, quotaRevision, tr]);
  const auth = providerQuotaState?.key === quotaScopeKey ? providerQuotaState.data : null;
  const agy = auth?.antigravity;
  const agyAccounts = agy ? [agy, ...(agy.profiles || [])] : [];
  const currentAccount = agyAccounts.find((account) => (account.profile || "") === activeAgyProfile);
  const providerQuota = entry.provider === "claude" ? auth?.claude?.quota : currentAccount?.quota;
  const canSwitchProfile = (!working || canControl) && !loading && !isComposerReadOnly && !switchingProfile &&
    !pendingControl && !controlBusy && !mergedQueue.length && !activeSteeringItem &&
    (!entry.phase || entry.phase === "active");
  const selectedAccount = agyAccounts.find((account) => (account.profile || "") === selectedAgyProfile);
  const accountName = useAgyAccountName(entry.host);
  const queuedAgy = conversation?.agyQueued;
  const canUseAgy = entry.provider === "antigravity" && resolvedSessionId && !isLocalReadOnly;
  const activeAccount = agyAccounts.find(a => (a.profile || "") === currentAgyProfile);
  const currentName = accountName(activeAccount, activeAccount ? agyAccounts.indexOf(activeAccount) : -1);
  const selectedName = accountName(selectedAccount, selectedAccount ? agyAccounts.indexOf(selectedAccount) : -1);
  const previousLogin = working && conversation?.agyRunEmail && activeAccount?.email &&
    conversation.agyRunEmail.toLowerCase() !== activeAccount.email.toLowerCase();
  useEffect(() => {
    if (!canUseAgy) return;
    let last = Date.now();
    const refresh = () => {
      if (!document.hidden && Date.now() - last >= 15000) {
        last = Date.now();
        setQuotaRevision(n => n + 1);
      }
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    const interval = window.setInterval(refresh, 120000);
    return () => {
      clearInterval(interval);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [canUseAgy, entry.host]);
  async function switchProfile(profile: string) {
    if (profile === ":manage") { onAccounts?.(); return; }
    if (profile === ":refresh") {
      setError("");
      setQuotaRevision((revision) => revision + 1);
      return;
    }
    if (!canSwitchProfile || sendLockRef.current || queuedAgy || profile === selectedAgyProfile) return;
    setSwitchingProfile(true);
    setError("");
    try {
      const next = await conversationRequest<Conversation>("/api/cli-conversations/agy-profile", {
        key: activeKey, profile, expectedProfile: selectedAgyProfile, defer: working,
        expectedEmail: agyAccounts.find(a => (a.profile || "") === profile)?.email,
      });
      setConversation(next);
      onChanged();
    } catch (cause) {
      setError((cause as Error).message);
      triggerPollRef.current?.(0);
    } finally {
      setSwitchingProfile(false);
    }
  }
  async function withdrawAgyMessage() {
    if (!queuedAgy || switchingProfile) return;
    setSwitchingProfile(true);
    try {
      const next = await conversationRequest<Conversation>("/api/cli-conversations/agy-followup", {
        key: activeKey, id: queuedAgy.id, cancel: true,
      });
      setSessionDraft(entry.key, draft => [queuedAgy.prompt, draft].filter(Boolean).join("\n\n"));
      setConversation(next);
      setError("");
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setSwitchingProfile(false);
      triggerPollRef.current?.(0);
    }
  }
  const alternative = agyAccounts.filter(a => (a.profile || "") !== selectedAgyProfile && a.loggedIn &&
    a.installed && a.email && !a.error && !a.verificationRequired && (agyRemaining(a) ?? 0) > 0)
    .sort((a, b) => (agyRemaining(b) || 0) - (agyRemaining(a) || 0))[0];
  const depleted = agyRemaining(selectedAccount) === 0;
  const autoTarget = canUseAgy && depleted && canSwitchProfile && !switchPending && !queuedAgy &&
    !previousLogin && alternative && selectedAccount?.email && alternative.email !== selectedAccount.email &&
    !selectedAccount.quota?.groups?.some(group => (group.primary?.remainingPercent || 0) > 0)
    ? alternative.profile || "" : undefined;
  const autoSwitch = useAgyAutoSwitch(activeKey, autoTarget, profile => void switchProfile(profile));
  const accountPicker = canUseAgy ? (
    <ChoiceMenu
      compact
      className="agy-chat-account"
      icon={switchingProfile ? <LoaderCircle size={14} className="is-spinning" /> : <UserRound size={14} />}
      label={tr("选择本次对话的续聊账号", "Choose an account for this chat")}
      value={selectedAgyProfile}
      disabled={switchingProfile}
      onChange={profile => {
        if (profile !== ":auto") return void switchProfile(profile);
        try { autoSwitch.toggle(); } catch { setError(tr("无法保存此浏览器的偏好", "Cannot save browser preferences")); }
      }}
      options={[
        ...agyAccounts.map((account, index) => {
          const profile = account.profile || "";
          const remaining = agyRemaining(account);
          const cancel = switchPending && profile === currentAgyProfile;
          const unavailable = account.verificationRequired ? tr("需验证", "Verify")
            : !account.installed || !account.loggedIn || account.error ? tr("未登录", "Sign in") : "";
          const quota = remaining == null ? "" : tr(`余 ${remaining}%`, `${remaining}% left`);
          const prefix = switchPending && working && profile === selectedAgyProfile ? tr("下轮 ", "Next ") : "";
          return {
            value: profile,
            label: [prefix + accountName(account, index), unavailable || quota].filter(Boolean).join(" · "),
            description: [maskAgyEmail(account.email), cancel && tr("取消切换", "Cancel switch"),
              profile === currentAgyProfile && working && tr("本轮使用中", "Current turn")].filter(Boolean).join(" · "),
            disabled: !canSwitchProfile || !!queuedAgy || (!cancel && Boolean(unavailable)),
          };
        }),
        ...(!selectedAccount ? [{ value: selectedAgyProfile, label: tr("查看账号", "Accounts"), disabled: true }] : []),
        { value: ":auto", label: autoSwitch.enabled ? tr("自动选备用账号 · 已开启", "Auto switch · On") : tr("自动选备用账号 · 关闭", "Auto switch · Off"),
          description: tr("仅此对话，额度用尽后为下一轮选择，不重发消息", "This chat only, after quota runs out. No message replay.") },
        { value: ":refresh", label: tr("刷新账号与额度", "Refresh accounts and quota") },
        ...(onAccounts ? [{ value: ":manage", label: tr("登录与管理账号", "Sign in and manage accounts") }] : []),
      ]}
    />
  ) : null;
  const accountNotice = canUseAgy && (queuedAgy || switchPending || previousLogin || depleted) ? (
    <div className="agy-chat-notice" role="status">
      {queuedAgy ? <>
        <span title={queuedAgy.prompt}>{queuedAgy.error || tr(`已排队 · ${selectedName}`, `Queued · ${selectedName}`)} · {queuedAgy.prompt.slice(0, 100)}</span>
        <button type="button" disabled={switchingProfile} onClick={() => void withdrawAgyMessage()}>{tr("撤回到输入框", "Return to draft")}</button>
      </> : previousLogin ? <span>{tr("登录已更换，本轮仍使用", "Login changed. This turn still uses")} {maskAgyEmail(conversation?.agyRunEmail)}</span>
        : switchPending ? <>
          <span>{working ? tr(`本轮 ${currentName} · 下轮 ${selectedName}，保留上下文`, `Current: ${currentName} · Next: ${selectedName}, same history`)
            : tr(`将用 ${selectedName} 续聊，保留原对话`, `Continue with ${selectedName} and the same history`)}</span>
          <button type="button" disabled={!canSwitchProfile} onClick={() => void switchProfile(currentAgyProfile)}>{tr("取消切换", "Cancel switch")}</button>
        </> : <>
          <span>{tr("当前账号有额度已用尽", "A quota on this account is exhausted")}</span>
          {alternative && <button type="button" disabled={!canSwitchProfile} onClick={() => void switchProfile(alternative.profile || "")}>
            {tr("换号继续", "Switch account")} · {accountName(alternative)}
          </button>}
        </>}
    </div>
  ) : null;
  const providerName = entry.provider === "claude" ? "Claude" : "Antigravity";
  const loadEarlierHistory = useCallback(
    () => older(nativeHistory.earlier),
    [older, nativeHistory.earlier],
  );
  const handleInspectSubagent = useCallback(
    (item: NativeSubagent) =>
      setOpenSubagent({
        entryKey: entry.key,
        id: item.childId || item.agentId || item.id,
      }),
    [entry.key, setOpenSubagent],
  );
  const handleInspectSubagentId = useCallback(
    (subId: string) => setOpenSubagent({ entryKey: entry.key, id: subId }),
    [entry.key, setOpenSubagent],
  );
  const handleOpenSubagentDirectory = useCallback(
    () => setOpenSubagent({ entryKey: entry.key, id: null }),
    [entry.key, setOpenSubagent],
  );
  const handleContinueDraft = useCallback(
    (promptText: string) => setSessionDraft(entry.key, promptText),
    [entry.key],
  );
  const preparedSpoolTurns = useMemo(() => {
    const historyMessages = displayHistory?.messages || [];
    const historyInlineSubagentIds = new Set(
      historyMessages
        .filter((m) => m.role === "subagent_group")
        .flatMap((m) =>
          (m.subagents || [])
            .map((s) => s.childId || s.agentId || s.id)
            .filter(Boolean),
        ),
    );
    return visibleTurns.map((turn, turnIdx) => {
      const nextTurnCreatedAt = visibleTurns[turnIdx + 1]?.createdAt || Infinity;
      const nativeTurnSubs = (turn.subagents || []).filter((item) => {
        const sid = item.childId || item.agentId || item.id;
        if (sid && historyInlineSubagentIds.has(sid)) return false;
        if (
          turn.createdAt &&
          item.updatedAt &&
          item.updatedAt < turn.createdAt - 5_000
        ) {
          return false;
        }
        return true;
      });
      const crossTurnSubs = crossNativeSubagents.filter((item) => {
        if (historyInlineSubagentIds.has(item.id)) return false;
        const spawnedMs = item.spawnedAt ? Date.parse(item.spawnedAt) : item.updatedAt || 0;
        if (!turn.createdAt || !spawnedMs) return turnIdx === visibleTurns.length - 1;
        return spawnedMs >= turn.createdAt - 5_000 && spawnedMs < nextTurnCreatedAt - 1_000;
      });
      const visibleEvents = (turn.events || []).filter((event) => {
        if (
          event.kind === "user" &&
          event.text &&
          historyContainsUserPrompt(
            historyMessages,
            event.text,
            event.at || turn.createdAt || 0,
          )
        ) {
          return false;
        }
        if (
          event.kind === "assistant" &&
          event.text &&
          historyContainsAssistantMessage(
            historyMessages,
            event.text,
            event.at || turn.createdAt || 0,
          )
        ) {
          return false;
        }
        return true;
      });
      const lastVisibleAssistant = [...visibleEvents]
        .reverse()
        .find((ev) => ev.kind === "assistant" && ev.text?.trim())
        ?.text?.trim();
      const rawPartial = String(turn.partial || "");
      const partialTrimmed = rawPartial.trim();
      const visiblePartial =
        partialTrimmed &&
        partialTrimmed !== lastVisibleAssistant &&
        !historyContainsAssistantMessage(
          historyMessages,
          partialTrimmed,
          turn.createdAt || 0,
        )
          ? rawPartial
          : "";
      const showFallbackText = Boolean(
        turn.text &&
          !turn.events?.some((event) => event.kind === "assistant") &&
          !isDuplicateErrorText(turn.text, turn.error, turn.errorDetail) &&
          !historyContainsAssistantMessage(
            historyMessages,
            turn.text,
            turn.createdAt || 0,
          ),
      );
      return {
        turn,
        turnSubagents: [...crossTurnSubs, ...nativeTurnSubs],
        promptAlreadyInHistory: historyContainsUserTurn(historyMessages, turn),
        visibleEvents,
        visiblePartial,
        showFallbackText,
      };
    });
  }, [displayHistory?.messages, visibleTurns, crossNativeSubagents]);
  const showFooterSubagentsPanel = useMemo(() => {
    if (!subagentPrefs.showInlineCards) return false;
    if (workingSubagentsCount > 0) return true;
    if (allSubagents.length === 0) return false;
    const inlineIds = new Set(
      (nativeHistory.history?.messages || [])
        .filter((m) => m.role === "subagent_group")
        .flatMap((m) =>
          (m.subagents || []).map((s) => s.childId || s.agentId || s.id),
        ),
    );
    return inlineIds.size === 0 || allSubagents.length > inlineIds.size;
  }, [
    subagentPrefs.showInlineCards,
    workingSubagentsCount,
    allSubagents.length,
    nativeHistory.history?.messages,
  ]);
  const footerSubagents = useMemo(
    () =>
      workingSubagentsCount > 0
        ? allSubagents.filter(
            (item) =>
              item.status === "working" ||
              item.status === "running" ||
              item.status === "waiting_permission",
          )
        : allSubagents.slice(0, 6),
    [workingSubagentsCount, allSubagents],
  );
  const taskGroup = useMemo(
    () =>
      findTaskGroupForSession(management, {
        host: entry.host,
        provider: entry.provider,
        sessionId: resolvedSessionId || "",
        key: entry.key,
      }),
    [management, entry.host, entry.provider, resolvedSessionId, entry.key],
  );
  return (
    <section className="session-conversation native-conversation">
      <header className="conversation-header">
        <div>
          <strong title={entry.title}>
            <AgentLogo provider={entry.provider} />
            <span>{entry.title || `${providerName} 会话`}</span>
          </strong>
          <small
            title={`${hostLabel(entry.host)} · ${entry.cwd || "未记录工作目录"}`}
          >
            {hostLabel(entry.host)}
            {" · "}
            {entry.cwd || "未记录工作目录"}
            {isLocalDesktopAgy
              ? " · 本机桌面端"
              : isLocalReadOnly
                ? " · 本机只读"
                : isRemoteScopeActive
                  ? tr(
                      scopeRun?.status === "waiting_permission"
                        ? " · 其他 SCOPE 实例等待审批 · 实时同步"
                        : " · 其他 SCOPE 实例运行中 · 实时同步",
                      scopeRun?.status === "waiting_permission"
                        ? " · Waiting approval on another SCOPE · Live sync"
                        : " · Running on another SCOPE · Live sync",
                    )
                : isExternalLocked
                  ? tr(
                      ` · 外部终端 (${externalLock?.tty || (externalLock?.pid ? `PID ${externalLock.pid}` : "只读")}) · 持续监控`,
                      ` · External terminal (${externalLock?.tty || (externalLock?.pid ? `PID ${externalLock.pid}` : "read-only")}) · Watching`,
                    )
                  : ""}
          </small>
        </div>
        <div className="conversation-header-actions">
            {isRemoteScopeActive && (
              <span
                className="native-lock-pill"
                title={tr(
                  "另一台 SCOPE 实例正在执行此会话，本页每 3 秒自动同步进展",
                  "Running on another SCOPE instance — auto-syncing every 3s",
                )}
              >
                <LoaderCircle size={12} className="is-spinning" />
                {tr(
                  scopeRun?.status === "waiting_permission"
                    ? "其他 SCOPE 等待审批"
                    : "其他 SCOPE 运行中",
                  scopeRun?.status === "waiting_permission"
                    ? "Approval pending (other SCOPE)"
                    : "Running (other SCOPE)",
                )}
              </span>
            )}
            {isExternalLocked && (
              <span
                className="native-lock-pill"
                title={
                  externalLock?.reason ||
                  tr("外部终端占用锁定，只读监控中", "Locked by external terminal (read-only)")
                }
              >
                <Lock size={12} />
                {tr(
                  externalLock?.tty
                    ? `终端锁定 · ${externalLock.tty}`
                    : "外部终端锁定",
                  externalLock?.tty
                    ? `Terminal lock · ${externalLock.tty}`
                    : "Terminal locked",
                )}
              </span>
            )}
            {entry.cwd && (
              <button
                type="button"
                className="session-info-trigger"
                onClick={() =>
                  openRemoteFilePreview({
                    host: entry.host,
                    cwd: entry.cwd,
                    path: entry.cwd,
                  })
                }
                title={tr(`浏览工作目录文件 (${entry.cwd})`, `Browse workspace files (${entry.cwd})`)}
              >
                <FolderOpen size={14} />
                <span>{tr("文件", "Files")}</span>
              </button>
            )}
            <PortForwardsPopover
              host={entry.host}
              cwd={entry.cwd}
              allowLocal
            />
            <PluginConversationSlots
              host={entry.host}
              cwd={entry.cwd}
              provider={entry.provider}
              sessionId={resolvedSessionId || ""}
              sessionKey={entry.key}
              title={entry.title}
              onChanged={onChanged}
            />
            {entry.cwd && (
              <button
                type="button"
                className="session-info-trigger"
                onClick={() => setHandoffOpen(true)}
                title={tr(
                  "同任务换 Session 切上下文（Skill）或调度关联 Agent",
                  "Switch session with context handoff or dispatch sibling task agents",
                )}
              >
                <ArrowLeftRight size={14} />
                <span>
                  {taskGroup && taskGroup.sessions.length > 1
                    ? tr(`任务协作 · ${taskGroup.sessions.length}`, `Task · ${taskGroup.sessions.length}`)
                    : tr("换 Session / 协作", "Handoff / Agents")}
                </span>
              </button>
            )}
            {subagentPrefs.showHeaderBadge &&
              canInspectSubagents &&
              totalSubagentsCount > 0 && (
              <button
                type="button"
                className="session-info-trigger"
                onClick={() =>
                  setOpenSubagent({
                    entryKey: entry.key,
                    id:
                      subagents.length === 1
                        ? subagents[0].childId ||
                          subagents[0].agentId ||
                          subagents[0].id
                        : null,
                  })
                }
                title={tr(
                  "查看本会话所有子代理与实际工作流",
                  "View all subagents and inspect workflows",
                )}
              >
                <Bot size={14} />
                <span>
                  {tr(
                    `子代理 · ${totalSubagentsCount}`,
                    `Subagents · ${totalSubagentsCount}`,
                  )}
                </span>
              </button>
            )}
            {onAccounts && !isLocalReadOnly && (entry.provider !== "antigravity" || !resolvedSessionId) && (
              <button
                type="button"
                className="session-info-trigger"
                onClick={onAccounts}
              >
                <KeyRound size={14} />
                <span>{tr("账号管理", "Accounts")}</span>
                <QuotaInlineBadge quota={providerQuota} />
              </button>
            )}
          </div>
      </header>
      <div className="native-messages-wrap">
        <div
          className="native-messages"
          ref={scroll}
          onScroll={onScroll}
          aria-label="会话消息"
        >
        <div ref={content}>
          {loading && <p className="native-note">正在读取会话…</p>}
          <NativeHistoryView
            provider={entry.provider}
            host={entry.host}
            cwd={entry.cwd}
            canInspectSubagent={canInspectSubagents}
            crossSubagents={crossNativeSubagents}
            onAccounts={!isLocalReadOnly ? onAccounts : undefined}
            onInspectSubagent={handleInspectSubagent}
            history={displayHistory}
            busy={nativeHistory.busy}
            error={nativeHistory.error}
            available={nativeHistory.available}
            earlier={loadEarlierHistory}
            refresh={nativeHistory.refresh}
          />
          {preparedSpoolTurns.map(
            ({
              turn,
              turnSubagents,
              promptAlreadyInHistory,
              visibleEvents,
              visiblePartial,
              showFallbackText,
            }) => (
              <div className="native-turn" key={turn.id}>
                {!promptAlreadyInHistory && (
                  <div className="native-message-block is-user">
                    <div className="native-message user">
                      <CollapsibleUserMessage
                        value={turn.prompt}
                        remoteHost={entry.host}
                        remoteCwd={entry.cwd}
                        surface="hover"
                      />
                    </div>
                    <MessageCopyButton text={turn.prompt} align="end" />
                  </div>
                )}
                {turn.truncated && <p className="native-note">过程记录较长，仅显示最近部分；完整记录保留在原生会话中。</p>}
                <NativeLiveEvents
                  events={visibleEvents}
                  partial={visiblePartial}
                  host={entry.host}
                  cwd={entry.cwd}
                  subagents={allSubagents}
                  canInspectSubagent={canInspectSubagents}
                  onInspectSubagent={handleInspectSubagentId}
                />
                {subagentPrefs.showInlineCards &&
                  turnSubagents.length > 0 && (
                  <InlineTaskSubagentGroup
                    subagents={turnSubagents}
                    canInspect={canInspectSubagents}
                    onInspect={handleInspectSubagent}
                  />
                )}
                {turn.status === "stopped" && <p className="native-note">已停止，保留已产生的消息和操作记录。</p>}
                {showFallbackText && (
                  <div className="native-message-block is-assistant">
                    <div className="native-message assistant">
                      <MarkdownBody value={turn.text} remoteHost={entry.host} remoteCwd={entry.cwd} />
                    </div>
                    <MessageCopyButton text={turn.text} align="start" />
                  </div>
                )}
                {turn.notLaunched && turn.prompt && !working && !isComposerReadOnly && (
                  <button type="button" className="session-info-trigger" onClick={() =>
                    setSessionDraft(entry.key, draft => draft === turn.prompt ? draft : [turn.prompt, draft].filter(Boolean).join("\n\n"))
                  }>{tr("恢复未发送的消息", "Restore unsent message")}</button>
                )}
                {(turn.error || turn.errorCode) && (
                  <NativeErrorCard
                    provider={entry.provider}
                    error={turn.error}
                    errorCode={turn.errorCode}
                    errorDetail={turn.errorDetail}
                    rateLimit={turn.rateLimit}
                    canContinue={!working && !isComposerReadOnly}
                    onContinue={handleContinueDraft}
                    onAccounts={!isLocalReadOnly ? onAccounts : undefined}
                  />
                )}
              </div>
            ),
          )}
          {optimisticSteerMessages.map((item) => (
            <div className="native-turn is-optimistic" key={`steer-${item.id}`}>
              <div className="native-message-block is-user">
                <div className="native-message user is-optimistic">
                  <small className="native-sending-badge">
                    <LoaderCircle size={11} className="is-spinning" />
                    {item.inFlight
                      ? tr("实时引导发送中…", "Sending steer…")
                      : tr("已提交实时引导…", "Steering…")}
                  </small>
                  <CollapsibleUserMessage
                    value={item.prompt || ""}
                    remoteHost={entry.host}
                    remoteCwd={entry.cwd}
                    surface="hover"
                  />
                </div>
              </div>
            </div>
          ))}
          {optimisticTurn && (
            <div className="native-turn is-optimistic" key={optimisticTurn.id}>
              <div className="native-message-block is-user">
                <div className="native-message user is-optimistic">
                  <small className="native-sending-badge">
                    <LoaderCircle size={11} className="is-spinning" />
                    {tr("发送中…", "Sending…")}
                  </small>
                  <CollapsibleUserMessage
                    value={optimisticTurn.prompt}
                    remoteHost={entry.host}
                    remoteCwd={entry.cwd}
                    surface="hover"
                  />
                </div>
              </div>
            </div>
          )}
          {conversation?.permissions?.map(request => request.kind === "acp-form"
            ? <NativeElicitation key={request.id} fields={request.fields || []} message={request.description} disabled={controlBusy || Boolean(pendingControl) || !canControl}
              respond={(decision, content) => void control("permission", { requestId: request.id, decision, content })} />
            : <NativePermissionRequest key={request.id} request={request} provider={providerName} disabled={controlBusy || Boolean(pendingControl) || !canControl}
              respond={(decision, answers, optionId) => void control("permission", { requestId: request.id, decision, answers, optionId })} />)}
          {showFooterSubagentsPanel && (
            <NativeSubagentsPanel
              subagents={footerSubagents}
              totalCount={totalSubagentsCount}
              canInspect={canInspectSubagents}
              onInspect={handleInspectSubagent}
              onOpenDirectory={handleOpenSubagentDirectory}
            />
          )}
          {(working || isRemoteScopeActive) && (
            <details className="native-thinking">
              <summary>
                <LoaderCircle size={14} className="is-spinning" />
                <span>
                  {isRemoteScopeActive
                    ? scopeRun?.status === "waiting_permission"
                      ? tr("另一台 SCOPE 实例正在等待审批…", "Another SCOPE instance is waiting for approval…")
                      : tr("另一台 SCOPE 实例正在执行本轮任务…", "Another SCOPE instance is running this turn…")
                    : conversation?.status === "unknown"
                      ? tr("正在确认远端状态…", "Checking remote status…")
                      : conversation?.status === "waiting_permission"
                        ? tr("等待你的审批或回答…", "Waiting for your approval or reply…")
                        : conversation?.status === "stopping"
                          ? tr("正在停止…", "Stopping…")
                          : tr("正在执行本轮任务…", "Running current turn…")}
                </span>
                <small>
                  {isRemoteScopeActive
                    ? tr("每 3 秒自动同步进展", "Auto-syncing every 3s")
                    : conversation?.interactive
                      ? tr("过程消息持续更新", "Live streaming updates")
                      : tr("完成后返回", "Returns on completion")}
                </small>
              </summary>
              <p>
                {isRemoteScopeActive
                  ? tr(
                      "该会话当前由另一台 SCOPE 实例驱动，本页自动同步远端记录；如需发送引导、审批或停止，请回到发起该轮的 SCOPE 页面，或等待本轮结束后在此继续。",
                      "This turn is driven by another SCOPE instance. History updates automatically here; steer, approve, or stop from the originating SCOPE instance, or wait for completion to continue here.",
                    )
                  : conversation?.interactive
                    ? "可追加消息，当前一轮结束后接着处理；权限请求会在这里等待你的决定。离开页面不会自动批准或停止任务。"
                    : "此任务完成后返回完整回复；离开页面不会中断远端任务。"}
              </p>
            </details>
          )}
          {(error || readError) && (
            <p className="form-error native-error" role="alert">
              {error || readError}
            </p>
          )}
        </div>
      </div>
      {!atBottom && (
        <button
          type="button"
          className={`conversation-jump ${hasUnread ? "is-unread" : ""}`}
          onClick={() => toBottom(true)}
        >
          {hasUnread && <span className="conversation-jump-dot" aria-hidden="true" />}
          <ArrowDown size={14} />
          {hasUnread
            ? tr("有新消息 · 回到底部", "New messages · Latest")
            : tr("回到最新消息", "Jump to latest")}
        </button>
      )}
    </div>
    <div className="native-compose-wrap">
        {isRemoteScopeActive && (
          <div className="native-lock-banner" role="status">
            <div className="native-lock-banner-main">
              <LoaderCircle size={14} className="is-spinning" />
              <span>
                {tr(
                  scopeRun?.status === "waiting_permission"
                    ? `该 ${providerName} 会话当前正由另一台 SCOPE 实例运行并等待审批（每 3 秒自动同步）。请前往原 SCOPE 实例审批，或等待本轮结束后继续发送。`
                    : `该 ${providerName} 会话当前正由另一台 SCOPE 实例执行中（每 3 秒自动同步进展）。本轮结束后将自动解锁，避免并发写入冲突。`,
                  scopeRun?.status === "waiting_permission"
                    ? `This ${providerName} session is waiting for approval on another SCOPE instance (auto-syncing every 3s). Approve there or wait for completion.`
                    : `This ${providerName} session is actively running on another SCOPE instance (auto-syncing every 3s). Sending unlocks automatically once the turn completes.`,
                )}
              </span>
            </div>
            <button
              type="button"
              className="native-lock-banner-btn"
              disabled={nativeHistory.busy}
              onClick={() => {
                void nativeHistory.refresh();
                onChanged();
              }}
            >
              <RefreshCw
                size={12}
                className={nativeHistory.busy ? "is-spinning" : ""}
              />
              {tr("刷新状态", "Refresh")}
            </button>
          </div>
        )}
        {isExternalLocked && (
          <div className="native-lock-banner" role="status">
            <div className="native-lock-banner-main">
              <Lock size={14} />
              <span>
                {tr(
                  `该 ${providerName} 会话当前正由外部终端（${externalLock?.inTmux ? `tmux ${externalLock.tty || ""}` : externalLock?.tty || "非 tmux 终端"}${externalLock?.pid ? ` · PID ${externalLock.pid}` : ""}）占用，已只读锁定并每 4 秒自动同步。请先正常退出原终端后再由 SCOPE 接管发送。`,
                  `This ${providerName} session is locked by an external terminal (${externalLock?.inTmux ? `tmux ${externalLock.tty || ""}` : externalLock?.tty || "non-tmux"}${externalLock?.pid ? ` · PID ${externalLock.pid}` : ""}). Read-only live monitoring every 4s — exit the original terminal to take over here.`,
                )}
              </span>
            </div>
            <button
              type="button"
              className="native-lock-banner-btn"
              disabled={nativeHistory.busy}
              onClick={() => void nativeHistory.refresh()}
            >
              <RefreshCw
                size={12}
                className={nativeHistory.busy ? "is-spinning" : ""}
              />
              {tr("检查解锁", "Check status")}
            </button>
          </div>
        )}
        {(canControl || mergedQueue.length > 0 || Boolean(activeSteeringItem)) && (
          <LiveMessageQueue
            items={mergedQueue}
            steeringItem={activeSteeringItem}
            onSteer={(queueId) => void steerQueued(queueId)}
            onCancel={(queueId) => void cancelQueued(queueId)}
            disabled={isComposerReadOnly || !canControl}
          />
        )}
        <NativeComposerForm
          entry={entry}
          liveCommands={conversation?.commands}
          isLocalReadOnly={isLocalReadOnly}
          isLocalDesktopAgy={isLocalDesktopAgy}
          isExternalLocked={isExternalLocked}
          isRemoteScopeActive={isRemoteScopeActive}
          isComposerReadOnly={isComposerReadOnly}
          sendBlocked={switchingProfile || Boolean(conversation?.agyQueued)}
          switchPending={switchPending}
          accountPicker={accountPicker}
          accountNotice={accountNotice}
          working={working}
          canControl={canControl}
          sending={sending}
          controlBusy={controlBusy}
          hasPendingControl={Boolean(pendingControl)}
          conversationInteractive={Boolean(conversation?.interactive)}
          deliveryMode={switchPending ? "queue" : deliveryMode}
          setDeliveryMode={setDeliveryMode}
          permissionMode={permissionMode}
          setPermissionMode={setPermissionMode}
          model={model}
          setModel={setModel}
          effort={effort}
          setEffort={setEffort}
          autoSupported={autoSupported}
          setAutoSupported={setAutoSupported}
          localCliSupported={localCliSupported}
          activeAgyProfile={activeAgyProfile}
          providerName={providerName}
          onError={setError}
          onStop={() => void control("stop")}
          onSubmitPayload={sendPayload}
        />
      </div>
      <SubagentWorkflowDrawer
        open={isDrawerOpen}
        providerLabel={entry.provider === "antigravity" ? "Antigravity" : "Claude Code"}
        items={subagentDrawerItems}
        totalSubagents={totalSubagentsCount}
        selectedId={activeSubagentId}
        onSelect={(id) => {
          crossSubagents.clearNotice();
          setOpenSubagent({ entryKey: entry.key, id });
        }}
        onClose={() => setOpenSubagent(null)}
        onRefresh={crossSubagents.isCrossModelActive ? crossSubagents.refresh : claudeWorkflow.refresh}
        loading={crossSubagents.isCrossModelActive ? crossSubagents.workflow.loading : claudeWorkflow.loading}
        error={crossSubagents.isCrossModelActive ? crossSubagents.workflow.error : claudeWorkflow.error}
        steps={crossSubagents.isCrossModelActive ? crossSubagents.workflow.steps : claudeWorkflow.steps}
        partial={crossSubagents.isCrossModelActive ? crossSubagents.workflow.partial : claudeWorkflow.partial}
        totalSteps={crossSubagents.isCrossModelActive ? crossSubagents.workflow.totalSteps : claudeWorkflow.totalSteps}
        truncated={crossSubagents.isCrossModelActive ? crossSubagents.workflow.truncated : claudeWorkflow.truncated}
        host={entry.host}
        cwd={crossSubagents.activeRecord?.cwd || entry.cwd}
        activeStatus={crossSubagents.isCrossModelActive ? crossSubagents.workflow.status : claudeWorkflow.status}
        activeModel={crossSubagents.isCrossModelActive ? crossSubagents.workflow.model : claudeWorkflow.model}
        activeTypeName={crossSubagents.isCrossModelActive ? "" : claudeWorkflow.typeName}
        activeSpawnDepth={crossSubagents.isCrossModelActive ? crossSubagents.workflow.spawnDepth : claudeWorkflow.spawnDepth}
        activeRole={crossSubagents.isCrossModelActive ? crossSubagents.workflow.role : claudeWorkflow.role}
        crossModel={
          crossSubagents.activeRecord
            ? {
                provider: crossSubagents.activeRecord.provider,
                isolation: crossSubagents.activeRecord.isolation,
                branch: crossSubagents.activeRecord.branch,
                worktreePath: crossSubagents.activeRecord.worktreePath,
                worktreeCleaned: crossSubagents.activeRecord.worktreeCleaned,
                waitingPermissions: crossSubagents.workflow.waitingPermissions,
                diff: crossSubagents.diff,
                actionBusy: crossSubagents.actionBusy,
                actionNotice: crossSubagents.actionNotice,
                onSendMessage: (msg, mode) =>
                  crossSubagents.sendMessage(crossSubagents.activeRecord!.id, msg, mode),
                onApprovePermission: (reqId, dec) =>
                  crossSubagents.approvePermission(crossSubagents.activeRecord!.id, reqId, dec),
                onApplyDiff: (clean) =>
                  crossSubagents.applyDiff(crossSubagents.activeRecord!.id, clean),
                onDiscardWorktree: () =>
                  crossSubagents.discardWorktree(crossSubagents.activeRecord!.id),
                onCancel: (clean) =>
                  crossSubagents.cancel(crossSubagents.activeRecord!.id, clean),
              }
            : null
        }
        historyCleanup={
          crossSubagents.records.length > 0 || crossSubagents.actionNotice
            ? {
                finishedCount: crossSubagents.finishedCount,
                uncleanedWorktreeCount: crossSubagents.uncleanedWorktreeCount,
                busy: crossSubagents.actionBusy,
                notice: crossSubagents.actionNotice,
                onCleanup: (opts) => crossSubagents.cleanupHistory(opts),
                onRemoveOne: (id) => crossSubagents.removeSubagent(id),
              }
            : null
        }
      />
      <TaskHandoffModal
        open={handoffOpen}
        onClose={() => setHandoffOpen(false)}
        source={{
          host: entry.host,
          cwd: entry.cwd,
          provider: entry.provider,
          sessionId: resolvedSessionId || "",
          key: entry.key,
          profile: activeAgyProfile,
          title: entry.title,
        }}
        management={management}
        localCliSupported={localCliSupported}
        localDesktopAgySupported={localDesktopAgySupported}
        candidateSessions={candidateSessions}
        onSwitchSession={onSwitchSession}
      />
    </section>
  );
}
