"use client";
import {
  formatAttachmentSize,
  InspectorModule,
  managementKey,
  relativeTime,
  temporaryRemoteCwd,
} from "@/features/workspace/shared";
import {
  ArrowRight,
  FileText,
  ImageIcon,
  LoaderCircle,
  Paperclip,
  RefreshCw,
  Send,
  X,
} from "lucide-react";
import type { WorkspaceController } from "./use-workspace-controller";
import type { ComponentProps, ReactNode } from "react";
import { useRef } from "react";
import { useSlashCommands } from "@/features/conversation/use-slash-commands";
import { useAutoResizeTextarea } from "@/features/conversation/use-auto-resize-textarea";
import {
  codexDraftKey,
  useCodexAttachments,
  useSessionDraft,
} from "@/features/conversation/use-session-draft";
import {
  DeliveryModeToggle,
  type DeliveryMode,
} from "@/features/conversation/LiveMessageQueue";
import { useLocale } from "@/lib/i18n";
import { useLayoutPrefs } from "@/lib/layout-prefs";

function ComposerFrame({
  children,
  className,
}: ComponentProps<typeof InspectorModule>) {
  return (
    <div className={`chat-compose-surface ${className || ""}`}>{children}</div>
  );
}

export function SessionComposer({
  conversation = false,
  controls,
  onCommand,
  liveDelivery = false,
  deliveryMode = "queue",
  onDeliveryModeChange,
  onSendWithMode,
  selectedInspectorKey,
  pendingInstruction,
  selectedAgent,
  selectedAppServerSession,
  selectedAgentIsExternalTerminal,
  sendInstruction,
  uploadInstructionFiles,
  removeInstructionAttachment,
  busyAction,
  instructionFileInputRef,
  unarchiveSession,
  selectedRecoveryCwd,
  setRecoveryCwdDrafts,
  selectedRecoveryCwdOptions,
}: Pick<
  WorkspaceController,
  | "selectedInspectorKey"
  | "pendingInstruction"
  | "selectedAgent"
  | "selectedAppServerSession"
  | "selectedAgentIsExternalTerminal"
  | "sendInstruction"
  | "uploadInstructionFiles"
  | "removeInstructionAttachment"
  | "busyAction"
  | "instructionFileInputRef"
  | "unarchiveSession"
  | "selectedRecoveryCwd"
  | "setRecoveryCwdDrafts"
  | "selectedRecoveryCwdOptions"
> & {
  conversation?: boolean;
  controls?: ReactNode;
  onCommand?: (name: string) => void;
  liveDelivery?: boolean;
  deliveryMode?: DeliveryMode;
  onDeliveryModeChange?: (mode: DeliveryMode) => void;
  onSendWithMode?: (mode?: DeliveryMode) => void;
}) {
  const { tr } = useLocale();
  const draftScopeKey = codexDraftKey(selectedAgent);
  const [instructionDraft, setInstructionDraft] = useSessionDraft(draftScopeKey);
  const instructionAttachments = useCodexAttachments(draftScopeKey);
  const composer = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const { prefs: layoutPrefs } = useLayoutPrefs();
  useAutoResizeTextarea(textareaRef, instructionDraft, {
    minHeight: conversation ? 48 : 66,
    maxHeight: layoutPrefs.composerMaxHeight,
    mobileMinHeight: 40,
    mobileMaxHeight: Math.min(layoutPrefs.composerMaxHeight, 220),
  });
  const isArchivedRollout = Boolean(selectedAgent?.rollout?.archived);
  const isReadOnlyLocked = Boolean(
    !selectedAgent ||
      selectedAgent.remoteAppServer ||
      selectedAgentIsExternalTerminal ||
      isArchivedRollout ||
      (!selectedAgent.rollout && !selectedAgent.pane),
  );
  const isDetachedWakeable = Boolean(
    selectedAgent &&
      !selectedAppServerSession &&
      !selectedAgent.pane &&
      selectedAgent.rollout &&
      !isReadOnlyLocked,
  );
  const needsTemporaryCwdOverride = Boolean(
    isDetachedWakeable &&
      selectedAgent?.historical &&
      temporaryRemoteCwd(selectedAgent.cwd),
  );
  const missingRequiredCwd =
    needsTemporaryCwdOverride && !selectedRecoveryCwd.trim();
  const slash = useSlashCommands({
    provider: "codex",
    host: selectedAgent?.host || "",
    cwd: selectedAgent?.cwd || "",
    sessionId: selectedAgent?.rollout?.id,
    draft: instructionDraft,
    setDraft: setInstructionDraft,
    disabled: !conversation || isReadOnlyLocked,
    onLocal: (name) => {
      if (name === "compact" || name === "stop") {
        if (selectedAppServerSession || selectedAgent?.pane) {
          onCommand?.(name);
        }
        return;
      }
      composer.current
        ?.querySelector<HTMLButtonElement>(
          name === "permissions" ? ".composer-permission" : ".composer-model",
        )
        ?.click();
    },
  });
  function submit(modeOverride?: DeliveryMode) {
    if (!selectedAgent || isReadOnlyLocked || missingRequiredCwd) return;
    if (slash.handleLocal()) return;
    if (onSendWithMode) {
      onSendWithMode(modeOverride);
      return;
    }
    void sendInstruction(selectedAgent, {
      ...(liveDelivery ? { deliveryMode: modeOverride || deliveryMode } : {}),
      draft: instructionDraft,
    });
  }
  if (!selectedAgent) return null;
  const Frame = conversation ? ComposerFrame : InspectorModule;
  const busySending = busyAction === `instruct:${managementKey(selectedAgent)}`;
  const composerDisabled = isReadOnlyLocked || missingRequiredCwd;
  return (
    <Frame
      key={`${selectedInspectorKey}:reply`}
      title="继续对话"
      defaultOpen
      meta={
        pendingInstruction?.key === managementKey(selectedAgent)
          ? `等待回复 · ${relativeTime(pendingInstruction.sentAt)}`
          : selectedAppServerSession
            ? "app-server"
            : selectedAgent.remoteAppServer
              ? "其他 SCOPE 实例运行中"
              : selectedAgent.pane
                ? `tmux:${selectedAgent.pane.session}`
                : selectedAgentIsExternalTerminal
                  ? `外部终端:${selectedAgent.tty || "unknown"}`
                  : "后台休眠（发消息自动唤醒）"
      }
      className={`session-reply-section ${
        !isReadOnlyLocked ? "is-live" : ""
      }`}
    >
      <form
        ref={composer}
        className={`session-reply-composer${isReadOnlyLocked ? " is-readonly" : ""}`}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        onDragOver={(event) => {
          if (composerDisabled) return;
          if (event.dataTransfer.types.includes("Files")) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
          }
        }}
        onDrop={(event) => {
          if (composerDisabled || !event.dataTransfer.files.length) return;
          event.preventDefault();
          void uploadInstructionFiles(
            selectedAgent,
            Array.from(event.dataTransfer.files),
          );
        }}
      >
        {isArchivedRollout && (
          <div className="session-inline-banner">
            <span>
              {tr(
                "该会话日志位于旧版归档目录，恢复日志后即可直接发送消息。",
                "This session log is in the legacy archive folder; restore it to continue chatting.",
              )}
            </span>
            <button
              type="button"
              className="secondary-action"
              disabled={
                busyAction === `unarchive:${managementKey(selectedAgent)}`
              }
              onClick={() => unarchiveSession(selectedAgent)}
            >
              {busyAction === `unarchive:${managementKey(selectedAgent)}` ? (
                <LoaderCircle size={14} className="is-spinning" />
              ) : (
                <RefreshCw size={14} />
              )}
              {tr("恢复 Session 日志", "Restore log")}
            </button>
          </div>
        )}
        {needsTemporaryCwdOverride && (
          <label className="session-inline-cwd">
            <span>{tr("恢复到工作目录", "Working directory")}</span>
            <input
              required
              list={`scope-recovery-cwds-${selectedAgent.rollout?.id || "session"}`}
              placeholder={tr("/persistent/path/to/project（原临时目录不可复用）", "/persistent/path/to/project")}
              value={selectedRecoveryCwd}
              onChange={(event) =>
                setRecoveryCwdDrafts((current) => ({
                  ...current,
                  [managementKey(selectedAgent)]: event.target.value,
                }))
              }
            />
            <datalist
              id={`scope-recovery-cwds-${selectedAgent.rollout?.id || "session"}`}
            >
              {selectedRecoveryCwdOptions.map((cwd) => (
                <option key={cwd} value={cwd} />
              ))}
            </datalist>
          </label>
        )}
        {instructionAttachments.length > 0 && (
          <div className="instruction-attachment-list">
            {instructionAttachments.map((attachment) => (
              <div
                className={`instruction-attachment is-${attachment.status}`}
                key={attachment.localId}
                title={
                  attachment.error || attachment.remotePath || attachment.name
                }
              >
                {attachment.previewUrl ? (
                  // Blob previews are local-only and never exposed by the Bridge.
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={attachment.previewUrl} alt="" />
                ) : attachment.kind === "image" ? (
                  <ImageIcon size={17} />
                ) : (
                  <FileText size={17} />
                )}
                <span>
                  <strong>{attachment.name}</strong>
                  <small>
                    {formatAttachmentSize(attachment.size)} ·{" "}
                    {attachment.status === "uploading"
                      ? tr("正在上传", "Uploading")
                      : attachment.status === "error"
                        ? tr("上传失败", "Failed")
                        : tr("已就绪", "Ready")}
                  </small>
                </span>
                {attachment.status === "uploading" ? (
                  <LoaderCircle size={14} className="is-spinning" />
                ) : (
                  <button
                    type="button"
                    aria-label={tr(`移除附件 ${attachment.name}`, `Remove ${attachment.name}`)}
                    onClick={() =>
                      removeInstructionAttachment(
                        attachment.localId,
                        selectedAgent,
                      )
                    }
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {slash.panel}
        <textarea
          ref={textareaRef}
          {...slash.inputProps}
          aria-label={tr("发送消息", "Send message")}
          maxLength={20000}
          rows={conversation ? 1 : 3}
          disabled={composerDisabled}
          value={instructionDraft}
          placeholder={
            selectedAgent.remoteAppServer
              ? tr(
                  "另一台 SCOPE 实例运行中 · 正在实时同步，本轮结束后自动解锁发送",
                  "Running on another SCOPE instance · Live syncing, unlocks after turn finishes",
                )
              : selectedAgentIsExternalTerminal
                ? tr(
                    `原外部终端 (${selectedAgent.tty || "CLI"}) 占用中（只读监控）· 请在原终端继续或退出后接管`,
                    `Locked by external terminal (${selectedAgent.tty || "CLI"}) · Reply in original terminal or exit it to continue here`,
                  )
                : isArchivedRollout
                  ? tr("请先点击上方“恢复 Session 日志”后再继续对话", "Restore the archived session log above to continue")
                  : missingRequiredCwd
                    ? tr("原目录为临时目录，请先在上方填入持久工作目录…", "Original directory was temporary; enter a persistent working directory above…")
                    : liveDelivery
                      ? deliveryMode === "steer"
                        ? tr("输入实时引导消息，立即调整当前任务…", "Steer the active turn immediately…")
                        : tr("加入消息队列（当前轮完成后自动发送，或点 → 立即引导）…", "Queue a follow-up (runs next, or tap → to steer)…")
                      : tr("继续聊聊，或者交给我一个任务…", "Continue chatting or assign a task…")
          }
          onChange={(event) => setInstructionDraft(event.target.value)}
          onPaste={(event) => {
            if (composerDisabled || !event.clipboardData.files.length) return;
            void uploadInstructionFiles(
              selectedAgent,
              Array.from(event.clipboardData.files),
            );
          }}
          onKeyDown={(event) => {
            if (composerDisabled) return;
            if (slash.onKeyDown(event)) return;
            const canSubmit =
              Boolean(
                instructionDraft.trim() || instructionAttachments.length > 0,
              ) &&
              instructionAttachments.every(
                (attachment) => attachment.status === "ready",
              ) &&
              !busySending;
            if (
              liveDelivery &&
              event.altKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              event.key.toLowerCase() === "m"
            ) {
              event.preventDefault();
              if (canSubmit) {
                submit("steer");
              } else {
                onDeliveryModeChange?.(deliveryMode === "queue" ? "steer" : "queue");
              }
              return;
            }
            if (
              event.key === "Enter" &&
              !event.nativeEvent.isComposing &&
              event.nativeEvent.keyCode !== 229 &&
              (conversation
                ? !event.shiftKey
                : event.ctrlKey || event.metaKey) &&
              canSubmit
            ) {
              event.preventDefault();
              const forceSteer =
                liveDelivery && conversation && (event.ctrlKey || event.metaKey);
              submit(forceSteer ? "steer" : undefined);
            }
          }}
        />
        <div className="session-reply-actions">
          <button
            type="button"
            className="secondary-action attachment-picker"
            disabled={
              composerDisabled ||
              instructionAttachments.some(
                (attachment) => attachment.status === "uploading",
              )
            }
            onClick={() => instructionFileInputRef.current?.click()}
          >
            <Paperclip size={15} />
            {tr("附件", "Attach")}
          </button>
          <input
            ref={instructionFileInputRef}
            className="visually-hidden"
            type="file"
            multiple
            onChange={(event) => {
              const files = Array.from(event.target.files || []);
              if (files.length && !composerDisabled) {
                void uploadInstructionFiles(selectedAgent, files);
              }
            }}
          />
          {controls}
          {liveDelivery && onDeliveryModeChange && (
            <DeliveryModeToggle
              mode={deliveryMode}
              onChange={onDeliveryModeChange}
            />
          )}
          <button
            type="submit"
            className={`primary-action${liveDelivery && deliveryMode === "steer" ? " is-steer-submit" : ""}`}
            aria-label={
              liveDelivery && deliveryMode === "steer"
                ? tr("立即引导发送", "Steer now")
                : tr("发送消息", "Send message")
            }
            title={
              liveDelivery
                ? deliveryMode === "steer"
                  ? tr("立即引导发送 (Ctrl+Enter / Alt+M)", "Steer now (Ctrl+Enter / Alt+M)")
                  : tr("加入队列 (Enter)，Ctrl+Enter 或 Alt+M 立即引导", "Queue (Enter), Ctrl+Enter or Alt+M to steer")
                : tr("发送消息 (Enter)", "Send (Enter)")
            }
            disabled={
              composerDisabled ||
              (!instructionDraft.trim() &&
                instructionAttachments.length === 0) ||
              instructionAttachments.some(
                (attachment) => attachment.status !== "ready",
              ) ||
              busySending
            }
          >
            {busySending ? (
              <LoaderCircle size={15} className="is-spinning" />
            ) : liveDelivery && deliveryMode === "steer" ? (
              <ArrowRight size={15} />
            ) : (
              <Send size={15} />
            )}
            {liveDelivery
              ? deliveryMode === "steer"
                ? tr("引导", "Steer")
                : tr("排队", "Queue")
              : tr("发送", "Send")}
          </button>
        </div>
      </form>
    </Frame>
  );
}
