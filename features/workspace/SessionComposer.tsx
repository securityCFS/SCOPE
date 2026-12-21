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
  MessageSquareText,
  Paperclip,
  RefreshCw,
  Send,
  SquareTerminal,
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
import { LOCAL_HOST } from "@/lib/execution-host";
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
  selectedRecoveryYolo,
  setRecoveryYoloDrafts,
  connectAppServer,
  takeoverSession,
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
  | "selectedRecoveryYolo"
  | "setRecoveryYoloDrafts"
  | "connectAppServer"
  | "takeoverSession"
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
  const slash = useSlashCommands({provider:"codex",host:selectedAgent?.host || "",cwd:selectedAgent?.cwd || "",sessionId:selectedAgent?.rollout?.id,
    draft:instructionDraft,setDraft:setInstructionDraft,disabled:!conversation || !selectedAppServerSession,
    onLocal:name => {
      if (name === "compact" || name === "stop") {onCommand?.(name);return;}
      composer.current?.querySelector<HTMLButtonElement>(name === "permissions" ? '.composer-permission' : '.composer-model')?.click();
    }});
  function submit(modeOverride?: DeliveryMode) {
    if (!selectedAgent || slash.handleLocal()) return;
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
                  : "尚未接管"
      }
      className={`session-reply-section ${
        selectedAppServerSession || selectedAgent.pane ? "is-live" : ""
      }`}
    >
      {selectedAppServerSession || selectedAgent.pane ? (
        <form
          ref={composer}
          className="session-reply-composer"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes("Files")) {
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
            }
          }}
          onDrop={(event) => {
            if (!event.dataTransfer.files.length) return;
            event.preventDefault();
            void uploadInstructionFiles(
              selectedAgent,
              Array.from(event.dataTransfer.files),
            );
          }}
        >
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
            value={instructionDraft}
            placeholder={
              liveDelivery
                ? deliveryMode === "steer"
                  ? tr("输入实时引导消息，立即调整当前任务…", "Steer the active turn immediately…")
                  : tr("加入消息队列（当前轮完成后自动发送，或点 → 立即引导）…", "Queue a follow-up (runs next, or tap → to steer)…")
                : selectedAppServerSession
                  ? tr("继续聊聊，或者交给我一个任务…", "Continue chatting or assign a task…")
                  : tr("发送消息到当前会话…", "Send a message to this session…")
            }
            onChange={(event) => setInstructionDraft(event.target.value)}
            onPaste={(event) => {
              if (!event.clipboardData.files.length) return;
              void uploadInstructionFiles(
                selectedAgent,
                Array.from(event.clipboardData.files),
              );
            }}
            onKeyDown={(event) => {
              if (slash.onKeyDown(event)) return;
              const canSubmit =
                Boolean(
                  instructionDraft.trim() || instructionAttachments.length > 0,
                ) &&
                instructionAttachments.every(
                  (attachment) => attachment.status === "ready",
                ) &&
                busyAction !== `instruct:${managementKey(selectedAgent)}`;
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
              disabled={instructionAttachments.some(
                (attachment) => attachment.status === "uploading",
              )}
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
                if (files.length) {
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
                (!instructionDraft.trim() &&
                  instructionAttachments.length === 0) ||
                instructionAttachments.some(
                  (attachment) => attachment.status !== "ready",
                ) ||
                busyAction === `instruct:${managementKey(selectedAgent)}`
              }
            >
              {busyAction === `instruct:${managementKey(selectedAgent)}` ? (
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
      ) : (
        <div className="session-recovery-panel">
          <p className="session-reply-unavailable">
            {selectedAgent.remoteAppServer
              ? "该 Codex 会话正由另一台 SCOPE 实例运行中，正在实时监控进展。请等待本轮结束后再接管发送，以免产生写入锁冲突。"
              : selectedAgentIsExternalTerminal
                ? `该 Codex 仍在外部终端 ${selectedAgent.tty || "unknown"} 中运行。SCOPE 不会终止或劫持它；请回到原 VS Code/SSH terminal 继续。正常退出原 CLI 后，才能在这里恢复同一 Session。`
                : selectedAgent.historical &&
                    temporaryRemoteCwd(selectedAgent.cwd)
                  ? `原目录 ${selectedAgent.cwd} 是临时目录；恢复时不会再使用它。`
                  : "选择恢复目录和运行通道后，将恢复同一个 Session 与 Dialogue。"}
          </p>
          {selectedAgent.rollout?.archived && (
            <div className="session-archive-recovery">
              <p>
                该 Session
                是被旧版“关闭”按钮错误归档的；日志仍在远端归档目录中。
              </p>
              <button
                type="button"
                className="secondary-action"
                disabled={
                  busyAction === `unarchive:${managementKey(selectedAgent)}`
                }
                onClick={() => unarchiveSession(selectedAgent)}
              >
                {busyAction === `unarchive:${managementKey(selectedAgent)}` ? (
                  <LoaderCircle size={15} className="is-spinning" />
                ) : (
                  <RefreshCw size={15} />
                )}
                恢复 Session 日志
              </button>
            </div>
          )}
          {selectedAgent.historical && (
            <label className="session-recovery-cwd">
              <span>恢复到工作目录</span>
              <input
                required
                list={`scope-recovery-cwds-${selectedAgent.rollout?.id || "session"}`}
                placeholder="/persistent/path/to/project"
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
              <small>已优先建议同项目的持久目录；后端会先验证目录存在。</small>
            </label>
          )}
          <label className="session-recovery-cwd">
            <span>恢复执行策略</span>
            <select
              value={selectedRecoveryYolo ? "yolo" : "guarded"}
              onChange={(event) =>
                setRecoveryYoloDrafts((current) => ({
                  ...current,
                  [managementKey(selectedAgent)]: event.target.value === "yolo",
                }))
              }
            >
              <option value="yolo">YOLO（不审批、完整权限）</option>
              <option value="guarded">受控（按需审批、仅工作区可写）</option>
            </select>
          </label>
          <div className="session-recovery-actions">
            <button
              type="button"
              className="primary-action"
              disabled={
                !selectedAgent.rollout ||
                Boolean(selectedAgent.remoteAppServer) ||
                (!selectedAgent.historical &&
                  !selectedAgent.appServerManaged) ||
                (selectedAgent.historical && !selectedRecoveryCwd.trim()) ||
                Boolean(selectedAgent.rollout?.archived) ||
                busyAction === `app-server:${managementKey(selectedAgent)}` ||
                busyAction === `takeover:${managementKey(selectedAgent)}`
              }
              onClick={() => connectAppServer(selectedAgent)}
            >
              {busyAction === `app-server:${managementKey(selectedAgent)}` ? (
                <LoaderCircle size={15} className="is-spinning" />
              ) : (
                <MessageSquareText size={15} />
              )}
              恢复到 App Server
            </button>
            {selectedAgent.host !== LOCAL_HOST && (
              <button
                type="button"
                className="secondary-action"
                disabled={
                  !selectedAgent.rollout ||
                  Boolean(selectedAgent.remoteAppServer) ||
                  (!selectedAgent.historical &&
                    !selectedAgent.appServerManaged) ||
                  (selectedAgent.historical && !selectedRecoveryCwd.trim()) ||
                  Boolean(selectedAgent.rollout?.archived) ||
                  busyAction === `app-server:${managementKey(selectedAgent)}` ||
                  busyAction === `takeover:${managementKey(selectedAgent)}`
                }
                onClick={() => takeoverSession(selectedAgent)}
              >
                {busyAction === `takeover:${managementKey(selectedAgent)}` ? (
                  <LoaderCircle size={15} className="is-spinning" />
                ) : (
                  <SquareTerminal size={15} />
                )}
                恢复到 tmux
              </button>
            )}
          </div>
        </div>
      )}
    </Frame>
  );
}
