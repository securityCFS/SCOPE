"use client";
import { hostLabel } from "@/lib/execution-host";
import { openRemoteFilePreview } from "@/lib/file-preview";
import { readJsonResponse } from "@/lib/http-json";
import { useMemo, useState } from "react";
import { ArrowLeftRight, Bot, FolderOpen, Info, LoaderCircle, MessageSquare, Pin, Plus, Square } from "lucide-react";
import { SubagentWorkflowDrawer } from "@/components/subagent-workflow-drawer";
import { PortForwardsPopover } from "@/components/port-forwards-popover";
import { PluginConversationSlots } from "@/features/plugins/PluginConversationSlots";
import {
  CodexSubagentsCard,
  toCodexDrawerItems,
} from "@/features/workspace/CodexSubagentsPanel";
import { HumanRequests } from "@/features/workspace/HumanRequests";
import { SessionComposer } from "@/features/workspace/SessionComposer";
import { useCodexSubagentWorkflow } from "@/features/workspace/use-codex-subagent-workflow";
import {
  toCrossModelNativeSubagents,
  useCrossModelSubagents,
} from "./use-cross-model-subagents";
import { NativeSubagentsPanel } from "./NativeHistoryView";
import { ComposerControls } from "./ComposerControls";
import {
  LiveMessageQueue,
  type DeliveryMode,
  type QueuedMessageItem,
} from "./LiveMessageQueue";
import { bridgeUrl, managementKey } from "@/features/workspace/shared";
import type { WorkspaceController } from "@/features/workspace/use-workspace-controller";
import { useLocale } from "@/lib/i18n";
import { useSubagentDisplayPrefs } from "@/lib/subagent-display-prefs";
import {
  codexDraftKey,
  getCodexAttachments,
  getSessionDraft,
} from "./use-session-draft";
import { ConversationFeed } from "./ConversationFeed";
import {
  TaskHandoffModal,
  findTaskGroupForSession,
  type HandoffTargetResult,
} from "./TaskHandoffModal";

export function SessionConversation({
  workspace,
  onTools,
  openSubagent,
  onOpenSubagent,
  localCliSupported = false,
  localDesktopAgySupported = false,
  candidateSessions = [],
  onSwitchSession,
}: {
  workspace: WorkspaceController;
  onTools: () => void;
  openSubagent?: { open: boolean; id: string | null };
  onOpenSubagent?: (next: { open: boolean; id: string | null } | null) => void;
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
  const { tr } = useLocale();
  const { prefs: subagentPrefs } = useSubagentDisplayPrefs();
  const [stopping, setStopping] = useState(false);
  const [deliveryMode, setDeliveryMode] = useState<DeliveryMode>("queue");
  const [steeringQueueIds, setSteeringQueueIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [optimisticQueue, setOptimisticQueue] = useState<
    Array<{
      id: string;
      sessionKey: string;
      serverId?: string;
      prompt: string;
      createdAt: number;
      pending: boolean;
    }>
  >([]);
  const [localSubagent, setLocalSubagent] = useState<{
    open: boolean;
    id: string | null;
  } | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const {
    selectedAgent: agent,
    selectedDialogue: dialogue,
    selectedAppServerSession: session,
    selectedProject: project,
  } = workspace;
  const subagents = useMemo(() => agent?.subagents || [], [agent?.subagents]);
  const drawerState =
    openSubagent !== undefined ? openSubagent : localSubagent;
  const isDrawerOpen = Boolean(drawerState?.open);
  const activeSubagentId = isDrawerOpen ? drawerState?.id ?? null : null;
  const setDrawerState = onOpenSubagent || setLocalSubagent;
  const codexSessionKey = agent?.rollout?.id
    ? JSON.stringify([agent.host, "codex", agent.rollout.id])
    : "";
  const crossSubagents = useCrossModelSubagents({
    host: agent?.host || "",
    parentKey: codexSessionKey,
    parentProvider: "codex",
    parentSessionId: agent?.rollout?.id || "",
    activeSubagentId,
    enabled: Boolean(agent),
  });
  const codexWorkflow = useCodexSubagentWorkflow(
    agent?.host || "",
    agent?.rollout?.id || "",
    subagents,
    crossSubagents.isCrossModelActive ? null : activeSubagentId,
  );
  const crossNativeSubagents = useMemo(
    () => toCrossModelNativeSubagents(crossSubagents.records),
    [crossSubagents.records],
  );
  const codexDrawerItems = useMemo(
    () => [...crossSubagents.drawerItems, ...toCodexDrawerItems(subagents)],
    [subagents, crossSubagents.drawerItems],
  );
  const taskGroup = useMemo(
    () =>
      agent
        ? findTaskGroupForSession(workspace.snapshot.management, {
            host: agent.host,
            provider: "codex",
            sessionId: agent.rollout?.id || "",
            key: codexSessionKey,
          })
        : null,
    [workspace.snapshot.management, agent, codexSessionKey],
  );
  const working =
    agent?.status === "working" ||
    session?.status === "working" ||
    Boolean(
      agent && workspace.pendingInstruction?.key === managementKey(agent),
    );
  const liveDelivery = Boolean(working && session);
  const queuedMessages: QueuedMessageItem[] = useMemo(() => {
    const serverItems = (session?.queuedMessages || []).map((item) => ({
      ...item,
      steering: steeringQueueIds.has(item.id),
    }));
    const seenIds = new Set(serverItems.map((item) => item.id));
    const localItems: QueuedMessageItem[] = optimisticQueue
      .filter((item) => {
        if (item.sessionKey !== codexSessionKey) return false;
        if (item.pending) return true;
        if (!working) return false;
        if (item.serverId && seenIds.has(item.serverId)) return false;
        return true;
      })
      .map((item) => ({
        id: item.serverId || item.id,
        prompt: item.prompt,
        createdAt: item.createdAt,
        pending: item.pending,
      }));
    return [...serverItems, ...localItems];
  }, [
    session?.queuedMessages,
    steeringQueueIds,
    optimisticQueue,
    codexSessionKey,
    working,
  ]);
  async function handleCodexSend(modeOverride?: DeliveryMode) {
    if (!agent) return;
    const effectiveMode = liveDelivery ? modeOverride || deliveryMode : undefined;
    if (effectiveMode !== "queue") {
      await workspace.sendInstruction(agent, {
        ...(effectiveMode ? { deliveryMode: effectiveMode } : {}),
      });
      return;
    }
    const scopeKey = codexDraftKey(agent);
    const rawDraft = getSessionDraft(scopeKey);
    const text = rawDraft.trim();
    const attachments = getCodexAttachments(scopeKey);
    if (!text && !attachments.length) return;
    const names = attachments.map((item) => item.name).filter(Boolean);
    const preview = names.length
      ? text
        ? `${text}\n[附件: ${names.join(", ")}]`
        : `[附件: ${names.join(", ")}]`
      : text;
    const now = Date.now();
    const localId = `opt-q-${now}-${Math.random().toString(16).slice(2, 8)}`;
    const sentSessionKey = codexSessionKey;
    setOptimisticQueue((prev) => [
      ...prev.filter(
        (item) =>
          item.pending ||
          (item.sessionKey === sentSessionKey && now - item.createdAt < 15_000),
      ),
      {
        id: localId,
        sessionKey: sentSessionKey,
        prompt: preview,
        createdAt: now,
        pending: true,
      },
    ]);
    const result = await workspace.sendInstruction(agent, {
      deliveryMode: "queue",
      draft: rawDraft,
    });
    if (!result || result.deliveryMode !== "queue") {
      setOptimisticQueue((prev) => prev.filter((item) => item.id !== localId));
      return;
    }
    setOptimisticQueue((prev) =>
      prev.map((item) =>
        item.id === localId
          ? {
              ...item,
              serverId: result.queueItem?.id || item.serverId,
              pending: false,
            }
          : item,
      ),
    );
    window.setTimeout(() => {
      setOptimisticQueue((prev) => prev.filter((item) => item.id !== localId));
    }, 15_000);
  }
  async function steerQueuedCodex(queueId: string) {
    if (!agent?.rollout) return;
    setSteeringQueueIds((prev) => new Set(prev).add(queueId));
    try {
      await workspace.postJson("/api/session/queue/steer", {
        host: agent.host,
        sessionId: agent.rollout.id,
        queueId,
      });
      workspace.setDialogueRefresh((value) => value + 1);
    } catch (error) {
      workspace.setActionNotice({
        kind: "error",
        text: (error as Error).message,
      });
    } finally {
      setSteeringQueueIds((prev) => {
        const next = new Set(prev);
        next.delete(queueId);
        return next;
      });
    }
  }
  async function cancelQueuedCodex(queueId: string) {
    if (!agent?.rollout) return;
    try {
      await workspace.postJson("/api/session/queue/cancel", {
        host: agent.host,
        sessionId: agent.rollout.id,
        queueId,
      });
    } catch (error) {
      workspace.setActionNotice({
        kind: "error",
        text: (error as Error).message,
      });
    }
  }
  async function stop() {
    if (!agent?.rollout || stopping) return;
    setStopping(true);
    try {
      const response = await fetch(bridgeUrl("/api/session/interrupt"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ host: agent.host, sessionId: agent.rollout.id }),
      });
      const result = await readJsonResponse(response, "停止失败");
      if (!response.ok) throw new Error(result.error || "停止失败");
      workspace.setPendingInstruction(null);
      workspace.setActionNotice({
        kind: "success",
        text: "已停止生成，可以继续发送消息。",
      });
      workspace.setDialogueRefresh((value) => value + 1);
    } catch (error) {
      workspace.setActionNotice({
        kind: "error",
        text: (error as Error).message,
      });
    } finally {
      setStopping(false);
    }
  }
  if (!agent)
    return (
      <section className="session-conversation conversation-empty">
        <header className="conversation-header">
          <strong>{project?.name || tr("项目会话", "Project Sessions")}</strong>
        </header>
        <div className="conversation-start">
          <MessageSquare size={30} strokeWidth={1.4} />
          <h1>
            {project
              ? tr(`在 ${project.name} 开始工作`, `Work in ${project.name}`)
              : tr("继续你的工作。", "Continue your work.")}
          </h1>
          <p>{tr("从左侧选择一段对话，或新建一个会话。", "Select a conversation on the left, or start a new session.")}</p>
          <button
            className="center-primary"
            onClick={() => workspace.openNewTask(project || undefined)}
          >
            <Plus size={16} />
            {tr("新建会话", "New session")}
          </button>
        </div>
      </section>
    );
  return (
    <section className="session-conversation" aria-label={tr("项目对话", "Project conversation")}>
      <header className="conversation-header">
        <div>
          <h1>{workspace.selectedSummary?.theme || agent.title || tr("新会话", "New session")}</h1>
          <small title={agent.cwd}>
            {project?.name || agent.cwd.split("/").pop()} · {hostLabel(agent.host)}
            {agent.remoteAppServer
              ? tr(" · 其他 SCOPE 实例运行中 · 实时监控", " · Running on another SCOPE · Watching")
              : workspace.selectedAgentIsExternalTerminal
                ? tr(" · 外部终端 · 持续监控", " · External terminal · Read-only")
                : ""}
          </small>
        </div>
        <div className="conversation-header-actions">
          {agent.rollout && !agent.historical && (() => {
            const key = managementKey(agent);
            const reserved = Boolean(workspace.snapshot.management.sessions[key]?.reserved);
            const reserveBusy = workspace.busyAction === `reserve:${key}`;
            return (
              <button
                type="button"
                className={`session-reserve-trigger ${reserved ? "active" : ""}`}
                disabled={reserveBusy}
                aria-pressed={reserved}
                onClick={() => void workspace.toggleSessionReserved(agent)}
                title={tr(
                  "设为保留后不会因超出设备常驻池而被自动释放（适合带 Timer 或长期等待的会话）",
                  "Reserved sessions stay pinned when the host resident pool overflows",
                )}
              >
                {reserveBusy ? (
                  <LoaderCircle size={13} className="is-spinning" />
                ) : (
                  <Pin size={13} />
                )}
                <span>{reserved ? tr("常驻保留", "Reserved") : tr("设为保留", "Pin")}</span>
              </button>
            );
          })()}
          {subagentPrefs.showHeaderBadge && codexDrawerItems.length > 0 && (
            <button
              type="button"
              className="session-info-trigger"
              onClick={() =>
                setDrawerState({
                  open: true,
                  id: codexDrawerItems.length === 1 ? codexDrawerItems[0].id : null,
                })
              }
              title={tr("查看本会话所有子代理与工作流", "View all subagents and workflows")}
            >
              <Bot size={14} />
              <span>
                {tr(`子代理 · ${codexDrawerItems.length}`, `Subagents · ${codexDrawerItems.length}`)}
              </span>
            </button>
          )}
          {agent.cwd && (
            <button
              type="button"
              className="session-info-trigger"
              onClick={() =>
                openRemoteFilePreview({
                  host: agent.host,
                  cwd: agent.cwd,
                  path: agent.cwd,
                })
              }
              title={tr(`浏览工作目录文件 (${agent.cwd})`, `Browse workspace files (${agent.cwd})`)}
            >
              <FolderOpen size={14} />
              <span>{tr("文件", "Files")}</span>
            </button>
          )}
          <PortForwardsPopover
            host={agent.host}
            cwd={agent.cwd}
            allowLocal
          />
          <PluginConversationSlots
            host={agent.host}
            cwd={agent.cwd}
            provider="codex"
            sessionId={agent.rollout?.id || ""}
            sessionKey={codexSessionKey}
            title={agent.rollout?.firstUser || ""}
            onChanged={() => void workspace.refresh()}
          />
          {agent.cwd && (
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
          <button
            type="button"
            className="session-info-trigger"
            onClick={onTools}
            aria-label={tr("会话信息", "Session info")}
          >
            <Info size={14} />
            <span>{tr("会话信息", "Session info")}</span>
          </button>
        </div>
      </header>
      <ConversationFeed
        sentAt={
          workspace.pendingInstruction?.key === managementKey(agent)
            ? workspace.pendingInstruction.sentAt
            : undefined
        }
        optimisticPrompt={
          workspace.pendingInstruction?.key === managementKey(agent) &&
          workspace.pendingInstruction.prompt
            ? {
                text: workspace.pendingInstruction.prompt,
                sentAt: workspace.pendingInstruction.sentAt,
                sending: workspace.pendingInstruction.sending,
                baselineUserId: workspace.pendingInstruction.baselineUserId,
                baselineAssistantId:
                  workspace.pendingInstruction.baselineAssistantId,
                baselineLoaded: workspace.pendingInstruction.baselineLoaded,
              }
            : null
        }
        key={managementKey(agent)}
        events={dialogue?.events || []}
        host={agent.host}
        cwd={agent.cwd}
        loading={workspace.selectedDialoguePending}
        error={workspace.selectedDialogueError}
        working={working && !workspace.selectedHumanRequests.length}
        hasMore={Boolean(dialogue?.hasMore)}
        loadingMore={workspace.dialogueLoadingMore}
        onOlder={workspace.loadOlderDialogue}
        onRetry={() => workspace.setDialogueRefresh((value) => value + 1)}
        subagents={subagents}
        crossSubagents={crossNativeSubagents}
        onInspectSubagent={(id) => setDrawerState({ open: true, id })}
      >
        {subagentPrefs.showInlineCards && crossNativeSubagents.length > 0 && (
          <NativeSubagentsPanel
            subagents={crossNativeSubagents}
            totalCount={crossNativeSubagents.length}
            canInspect
            onInspect={(item) => setDrawerState({ open: true, id: item.id })}
            onOpenDirectory={() => setDrawerState({ open: true, id: null })}
          />
        )}
        {subagentPrefs.showInlineCards && (
          <CodexSubagentsCard
            subagents={subagents}
            onInspect={(sub) => setDrawerState({ open: true, id: sub.id })}
          />
        )}
        <HumanRequests {...workspace} />
      </ConversationFeed>
      <div className="conversation-bottom">
        {working && session && (
          <button
            className="conversation-stop"
            disabled={stopping}
            onClick={() => void stop()}
          >
            <Square size={12} />
            {stopping ? "正在停止…" : "停止生成"}
          </button>
        )}
        {session && queuedMessages.length > 0 && (
          <LiveMessageQueue
            items={queuedMessages}
            onSteer={(queueId) => void steerQueuedCodex(queueId)}
            onCancel={(queueId) => void cancelQueuedCodex(queueId)}
          />
        )}
        <SessionComposer
          {...workspace}
          conversation
          liveDelivery={liveDelivery}
          deliveryMode={deliveryMode}
          onDeliveryModeChange={setDeliveryMode}
          onSendWithMode={(modeOverride) => void handleCodexSend(modeOverride)}
          onCommand={name => { if (name === "stop") void stop(); else if (name === "compact") void workspace.compactSession(agent); }}
          controls={<ComposerControls workspace={workspace} />}
        />
        <p className="conversation-caption">
          {liveDelivery
            ? deliveryMode === "steer"
              ? tr("Enter 立即引导 / Alt+M 切换模式 / Shift + Enter 换行", "Enter to steer now / Alt+M to toggle mode / Shift + Enter for newline")
              : tr("Enter 加入队列 / Ctrl+Enter 或 Alt+M 立即引导 / Shift + Enter 换行", "Enter to queue / Ctrl+Enter or Alt+M to steer now / Shift + Enter for newline")
            : session
              ? tr("Enter 发送 / Shift + Enter 换行", "Enter to send / Shift + Enter for newline")
              : agent.pane
                ? tr("消息发送到当前终端 / Enter 发送", "Send to active terminal / Enter to send")
                : workspace.selectedAgentIsExternalTerminal
                  ? tr("正在监控原终端会话 / 请在原终端输入", "Watching external terminal / Reply in original terminal")
                  : tr("恢复会话后即可继续对话", "Resume session to continue chatting")}
        </p>
      </div>
      <SubagentWorkflowDrawer
        open={isDrawerOpen}
        providerLabel="Codex"
        items={codexDrawerItems}
        totalSubagents={codexDrawerItems.length}
        selectedId={activeSubagentId}
        onSelect={(id) => {
          crossSubagents.clearNotice();
          setDrawerState({ open: true, id });
        }}
        onClose={() => setDrawerState(null)}
        onRefresh={crossSubagents.isCrossModelActive ? crossSubagents.refresh : codexWorkflow.refresh}
        onLoadMore={crossSubagents.isCrossModelActive ? undefined : codexWorkflow.loadMore}
        loading={crossSubagents.isCrossModelActive ? crossSubagents.workflow.loading : codexWorkflow.loading}
        error={crossSubagents.isCrossModelActive ? crossSubagents.workflow.error : codexWorkflow.error}
        steps={crossSubagents.isCrossModelActive ? crossSubagents.workflow.steps : codexWorkflow.steps}
        partial={crossSubagents.isCrossModelActive ? crossSubagents.workflow.partial : undefined}
        totalSteps={crossSubagents.isCrossModelActive ? crossSubagents.workflow.totalSteps : undefined}
        truncated={crossSubagents.isCrossModelActive ? crossSubagents.workflow.truncated : undefined}
        hasMore={crossSubagents.isCrossModelActive ? false : codexWorkflow.hasMore}
        host={agent.host}
        cwd={crossSubagents.activeRecord?.cwd || agent.cwd}
        activeStatus={crossSubagents.isCrossModelActive ? crossSubagents.workflow.status : codexWorkflow.status}
        activeModel={crossSubagents.isCrossModelActive ? crossSubagents.workflow.model : codexWorkflow.model}
        activeTypeName={crossSubagents.isCrossModelActive ? "" : codexWorkflow.selected?.agentRole || ""}
        activeSpawnDepth={crossSubagents.isCrossModelActive ? crossSubagents.workflow.spawnDepth : undefined}
        activeRole={
          crossSubagents.isCrossModelActive
            ? crossSubagents.workflow.role
            : codexWorkflow.selected?.agentNickname ||
              codexWorkflow.selected?.agentPath ||
              ""
        }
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
          host: agent.host,
          cwd: agent.cwd,
          provider: "codex",
          sessionId: agent.rollout?.id || "",
          key: codexSessionKey,
          title: workspace.selectedSummary?.theme || agent.title || agent.rollout?.firstUser || "",
        }}
        management={workspace.snapshot.management}
        localCliSupported={localCliSupported}
        localDesktopAgySupported={localDesktopAgySupported}
        candidateSessions={candidateSessions}
        onSwitchSession={onSwitchSession}
      />
    </section>
  );
}
