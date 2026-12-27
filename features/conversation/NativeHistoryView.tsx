"use client";
import { memo, useState } from "react";
import {
  AlertCircle,
  ArrowDownLeft,
  ArrowUpRight,
  Bell,
  Bot,
  Brain,
  ChevronRight,
  LoaderCircle,
  Terminal,
  Wrench,
} from "lucide-react";
import { AgentLogo } from "@/components/agent-logo";
import { CollapsibleUserMessage } from "@/components/collapsible-user-message";
import { CopyablePre } from "@/components/copyable-pre";
import { MessageCopyButton } from "@/components/message-copy-button";
import { MarkdownBody } from "@/features/workspace/shared";
import { useLocale } from "@/lib/i18n";
import {
  parsePeerInquiryEnvelope,
  peerCoordToolAction,
} from "@/lib/peer-coordination";
import { useSubagentDisplayPrefs } from "@/lib/subagent-display-prefs";
import { NativeErrorCard } from "./NativeErrorCard";
import { PeerInquiryEnvelopeCard } from "./PeerCoordinationCard";
import {
  crossModelToolAction,
  extractCrossModelSubagentIdFromText,
} from "./use-cross-model-subagents";
import type {
  NativeHistoryMessage,
  NativeSubagent,
  useNativeHistory,
} from "./use-native-history";

export const InlineTaskSubagentGroup = memo(function InlineTaskSubagentGroup({
  subagents,
  canInspect,
  onInspect,
}: {
  subagents: NativeSubagent[];
  canInspect: boolean;
  onInspect?: (subagent: NativeSubagent) => void;
}) {
  const { tr } = useLocale();
  const [expanded, setExpanded] = useState(false);
  if (!subagents.length) return null;
  const isItemWorking = (s: NativeSubagent) =>
    s.status === "working" || s.status === "running" || s.status === "waiting_permission";
  const workingCount = subagents.filter(isItemWorking).length;
  const doneCount = subagents.length - workingCount;
  const visible = expanded ? subagents : subagents.slice(0, 5);
  const hiddenCount = subagents.length - visible.length;
  const statusLabels: Record<string, string> = {
    working: tr("工作中", "Working"),
    running: tr("工作中", "Working"),
    waiting_permission: tr("等待审批", "Approval"),
    completed: tr("已完成", "Done"),
    failed: tr("失败", "Failed"),
    stopped: tr("已停止", "Stopped"),
  };

  return (
    <div
      className={`native-task-subagents${workingCount > 0 ? " is-working" : ""}`}
    >
      <div className="native-task-subagents-head">
        <span className="native-task-subagents-title">
          {workingCount > 0 ? (
            <LoaderCircle size={13} className="is-spinning" />
          ) : (
            <Bot size={13} />
          )}
          {tr(
            `当前任务新建了 ${subagents.length} 个子代理`,
            `Spawned ${subagents.length} subagent${subagents.length > 1 ? "s" : ""} for this task`,
          )}
        </span>
        <span className="native-task-subagents-count">
          {workingCount > 0
            ? tr(
                `${workingCount} 工作中 · ${doneCount} 已完成`,
                `${workingCount} active · ${doneCount} done`,
              )
            : tr(`${doneCount} 已完成`, `${doneCount} completed`)}
        </span>
      </div>
      <div className="native-task-subagents-list">
        {visible.map((item) => {
          const statusLabel = statusLabels[item.status] || item.status;
          const showLastAction = Boolean(
            item.lastAction && item.lastAction.trim() !== statusLabel,
          );
          const inner = (
            <>
              <div className="native-subagent-stack">
                <div className="native-subagent-meta">
                  <span
                    className={`native-subagent-badge is-${item.status === "waiting_permission" ? "working" : item.status || "completed"}`}
                  >
                    {isItemWorking(item) ? (
                      <LoaderCircle size={11} className="is-spinning" />
                    ) : (
                      <Bot size={11} />
                    )}
                    {statusLabel}
                  </span>
                  {item.provider && <AgentLogo provider={item.provider} size={13} />}
                  <strong title={item.role}>{item.role}</strong>
                  {item.typeName && <small>{item.typeName}</small>}
                  {item.model && <small>{item.model}</small>}
                </div>
                {item.promptPreview && (
                  <span
                    className="native-subagent-prompt"
                    title={item.promptPreview}
                  >
                    {tr("派发指令：", "Prompt: ")}
                    {item.promptPreview.split(/\r?\n/)[0]}
                  </span>
                )}
              </div>
              <span className="native-subagent-right">
                {showLastAction && (
                  <span className="native-subagent-action" title={item.lastAction}>
                    {item.lastAction}
                  </span>
                )}
                {canInspect && <ChevronRight size={13} />}
              </span>
            </>
          );
          return canInspect && onInspect ? (
            <button
              type="button"
              className="native-subagent-row"
              key={item.toolUseId || item.id}
              onClick={() => onInspect(item)}
              title={tr("点击查看该子代理完整工作流", "Inspect subagent workflow")}
            >
              {inner}
            </button>
          ) : (
            <div className="native-subagent-row" key={item.toolUseId || item.id}>
              {inner}
            </div>
          );
        })}
      </div>
      {hiddenCount > 0 && (
        <button
          type="button"
          className="native-task-subagents-more"
          onClick={() => setExpanded(true)}
        >
          {tr(`展开其余 ${hiddenCount} 个子代理`, `Show ${hiddenCount} more subagents`)}
        </button>
      )}
    </div>
  );
});

export const NativeSubagentsPanel = memo(function NativeSubagentsPanel({
  subagents,
  totalCount,
  canInspect,
  onInspect,
  onOpenDirectory,
}: {
  subagents: NativeSubagent[];
  totalCount?: number;
  canInspect: boolean;
  onInspect: (subagent: NativeSubagent) => void;
  onOpenDirectory?: () => void;
}) {
  const { tr } = useLocale();
  if (!subagents.length) return null;
  const total = Math.max(totalCount || 0, subagents.length);
  const statusLabels: Record<string, string> = {
    working: tr("工作中", "Working"),
    running: tr("工作中", "Working"),
    waiting_permission: tr("等待审批", "Approval"),
    completed: tr("已完成", "Done"),
    failed: tr("失败", "Failed"),
    stopped: tr("已停止", "Stopped"),
  };
  const isItemWorking = (item: NativeSubagent) =>
    item.status === "working" ||
    item.status === "running" ||
    item.status === "waiting_permission";
  const workingList = subagents.filter(isItemWorking);
  const finishedCount = subagents.length - workingList.length;
  const body = (
    <div className="native-subagents-list">
      {subagents.map((item) => {
        const statusLabel = statusLabels[item.status] || item.status;
        const showLastAction = Boolean(
          item.lastAction && item.lastAction.trim() !== statusLabel,
        );
        const inner = (
          <>
            <div className="native-subagent-meta">
              <span
                className={`native-subagent-badge is-${item.status === "waiting_permission" ? "working" : item.status || "working"}`}
              >
                {isItemWorking(item) ? (
                  <LoaderCircle size={11} className="is-spinning" />
                ) : (
                  <Bot size={11} />
                )}
                {statusLabel}
              </span>
              {item.provider && <AgentLogo provider={item.provider} size={13} />}
              <strong title={item.role}>{item.role}</strong>
              {item.typeName && <small>{item.typeName}</small>}
              {item.model && <small>{item.model}</small>}
            </div>
            <span className="native-subagent-right">
              {showLastAction && (
                <span className="native-subagent-action" title={item.lastAction}>
                  {item.lastAction}
                </span>
              )}
              {canInspect && <ChevronRight size={13} />}
            </span>
          </>
        );
        return canInspect ? (
          <button
            type="button"
            className="native-subagent-row"
            key={item.id}
            onClick={() => onInspect(item)}
            title={tr("点击查看子代理实际工作流", "Inspect subagent workflow")}
          >
            {inner}
          </button>
        ) : (
          <div className="native-subagent-row" key={item.id}>
            {inner}
          </div>
        );
      })}
    </div>
  );

  if (workingList.length > 0) {
    return (
      <section
        className="native-subagents-card is-working"
        aria-label={tr("后台子代理状态", "Background subagents")}
      >
        <div className="native-subagents-head">
          <LoaderCircle size={13} className="is-spinning" />
          <strong>
            {tr(
              `后台子代理工作中 · ${workingList.length} 个运行中`,
              `Background subagents working · ${workingList.length} active`,
            )}
          </strong>
          {finishedCount > 0 && (
            <span>
              {tr(` · ${finishedCount} 个已完成`, ` · ${finishedCount} done`)}
            </span>
          )}
        </div>
        {body}
      </section>
    );
  }
  return (
    <details className="native-subagents-card">
      <summary className="native-subagents-head">
        <Bot size={13} />
        <span>
          {total > subagents.length
            ? tr(
                `本会话共新建 ${total} 个子代理（展开最近 ${subagents.length} 个）`,
                `${total} subagents created in this session (showing latest ${subagents.length})`,
              )
            : tr(
                `本会话子代理 · ${subagents.length} 个已完成`,
                `Session subagents · ${subagents.length} completed`,
              )}
        </span>
      </summary>
      {body}
      {canInspect && onOpenDirectory && total > subagents.length && (
        <button
          type="button"
          className="native-task-subagents-more"
          onClick={onOpenDirectory}
        >
          {tr(`在右侧总览查看全部 ${total} 个子代理 →`, `Browse all ${total} subagents in drawer →`)}
        </button>
      )}
    </details>
  );
});

function AgentInteractionCard({
  message,
  host,
  cwd,
  canInspect,
  defaultOpen = false,
  onInspectSubagent,
}: {
  message: NativeHistoryMessage;
  host?: string;
  cwd?: string;
  canInspect: boolean;
  defaultOpen?: boolean;
  onInspectSubagent?: (subagent: NativeSubagent) => void;
}) {
  const { tr } = useLocale();
  const isOutbound = message.direction === "outbound";
  const isNotif = message.interactionKind === "notification";
  const isHandback = message.interactionKind === "handback";
  const variant = isNotif
    ? "is-notification"
    : isOutbound
      ? "is-outbound"
      : "is-inbound";

  const badgeLabel = isNotif
    ? tr("后台任务通知", "Background task")
    : message.interactionKind === "spawn"
      ? tr("主会话 → 新建子代理", "Main → Spawn")
      : isOutbound
        ? tr("主会话 → 协作消息", "Main → Agent")
        : isHandback
          ? tr("子代理回传 → 主会话", "Subagent → Main")
          : tr("收到协作消息", "Agent → Main");

  const peerLabel = message.peerName || message.peerId || "";
  const preview =
    message.summary ||
    (message.text || "").split(/\r?\n/).find((ln) => ln.trim()) ||
    "";
  const canJump = Boolean(
    message.subagentId && canInspect && onInspectSubagent,
  );

  return (
    <details
      className={`agent-interaction-card ${variant}`}
      open={defaultOpen}
    >
      <summary>
        <span className="agent-interaction-badge">
          {isNotif ? (
            <Bell size={11} />
          ) : isOutbound ? (
            <ArrowUpRight size={11} />
          ) : (
            <ArrowDownLeft size={11} />
          )}
          {badgeLabel}
        </span>
        <span className="agent-interaction-copy">
          {peerLabel && (
            <span className="agent-interaction-peer" title={peerLabel}>
              {peerLabel}
            </span>
          )}
          {preview && (
            <span className="agent-interaction-preview" title={preview}>
              {preview}
            </span>
          )}
        </span>
        <span className="agent-interaction-right">
          {canJump && (
            <button
              type="button"
              className="agent-interaction-jump"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onInspectSubagent?.({
                  id: message.subagentId!,
                  agentId: message.subagentId!,
                  role: peerLabel || message.subagentId!,
                  status: message.status || "completed",
                });
              }}
            >
              {tr("查看工作流", "Workflow")}
              <ChevronRight size={11} />
            </button>
          )}
          <ChevronRight size={13} />
        </span>
      </summary>
      {message.text && (
        <div className="agent-interaction-body">
          <MarkdownBody
            value={message.text}
            remoteHost={host}
            remoteCwd={cwd}
          />
        </div>
      )}
    </details>
  );
}

export const NativeHistoryView = memo(function NativeHistoryView({
  value,
  history: historyProp,
  busy: busyProp,
  error: errorProp,
  available: availableProp,
  earlier: earlierProp,
  refresh: refreshProp,
  provider = "claude",
  host,
  cwd,
  canInspectSubagent = false,
  crossSubagents = [],
  onInspectSubagent,
  onAccounts,
}: {
  value?: ReturnType<typeof useNativeHistory>;
  history?: ReturnType<typeof useNativeHistory>["history"];
  busy?: boolean;
  error?: string;
  available?: boolean;
  earlier?: () => Promise<void> | void;
  refresh?: () => Promise<void> | void;
  provider?: string;
  host?: string;
  cwd?: string;
  canInspectSubagent?: boolean;
  crossSubagents?: NativeSubagent[];
  onInspectSubagent?: (subagent: NativeSubagent) => void;
  onAccounts?: () => void;
}) {
  const history = value ? value.history : historyProp ?? null;
  const busy = value ? value.busy : Boolean(busyProp);
  const error = value ? value.error : errorProp || "";
  const available = value ? value.available : Boolean(availableProp);
  const earlier = value ? value.earlier : earlierProp || (() => {});
  const refresh = value ? value.refresh : refreshProp || (() => {});
  const { tr } = useLocale();
  const { prefs } = useSubagentDisplayPrefs();
  return (
    <>
      <div className="native-history-actions">
        {history?.nextBefore != null && (
          <button type="button" disabled={busy} onClick={() => void earlier()}>
            加载较早记录
          </button>
        )}
        <button
          type="button"
          disabled={busy || !available}
          onClick={() => void refresh()}
        >
          {busy ? "同步历史…" : "刷新历史"}
        </button>
      </div>
      {error && (
        <p className="form-error" role="alert">
          历史同步失败：{error}
        </p>
      )}
      {history?.reset && (
        <p className="native-note">远端记录已变化，已重新载入最新历史。</p>
      )}
      {history?.summaryOnly && (
        <div className="native-note native-summary-card">
          <strong>历史摘要</strong>
          <p>{history.summary}</p>
          <small>
            {history.reason || "此会话尚无可读取的文本历史"}
            。继续发送仍沿用原会话。
          </small>
        </div>
      )}
      {history?.limited && (
        <p className="native-note">
          部分记录过长、已被上游截断或尚未写完，当前显示可读取的内容。
        </p>
      )}
      {history?.messages.map((message, index) => (
        <div key={`${message.id || index}:${message.role}`}>
          {message.role === "subagent_group" && message.subagents?.length ? (
            prefs.showInlineCards ? (
              <InlineTaskSubagentGroup
                subagents={message.subagents.map((sub) => {
                  const live = crossSubagents.find((c) => c.id === sub.id || c.id === sub.childId);
                  return live ? { ...sub, ...live } : sub;
                })}
                canInspect={canInspectSubagent}
                onInspect={onInspectSubagent}
              />
            ) : null
          ) : message.role === "agent_interaction" ? (
            prefs.showInteractions ? (
              <AgentInteractionCard
                key={`${message.id || index}:${prefs.autoExpandInteractions ? "1" : "0"}`}
                message={message}
                host={host}
                cwd={cwd}
                canInspect={canInspectSubagent}
                defaultOpen={prefs.autoExpandInteractions}
                onInspectSubagent={onInspectSubagent}
              />
            ) : null
          ) : message.role === "error" ? (
            <NativeErrorCard
              provider={provider}
              error={message.text}
              errorCode={message.errorCode}
              errorDetail={message.errorDetail}
              stopReason={message.stopReason}
              stopDetails={message.stopDetails}
              onAccounts={onAccounts}
            />
          ) : message.role === "activity" ? (
            <details className="native-history-activity">
              <summary>
                {(message.title || "").startsWith("执行错误") ? (
                  <AlertCircle size={13} />
                ) : (
                  <Terminal size={13} />
                )}
                <span>{message.title || "工具记录"}</span>
              </summary>
              <CopyablePre text={message.text} />
            </details>
          ) : (
            <>
              {message.thinking && (
                <details className="native-history-thinking">
                  <summary>
                    <Brain size={13} />
                    <strong>{tr("思考过程", "Thinking")}</strong>
                    <span className="native-history-preview">
                      {message.thinking
                        .split(/\r?\n/)
                        .find((ln) => ln.trim()) || ""}
                    </span>
                  </summary>
                  <CopyablePre text={message.thinking} />
                </details>
              )}
              {message.text && (() => {
                const peerInquiry =
                  message.role === "user"
                    ? parsePeerInquiryEnvelope(message.text)
                    : null;
                if (peerInquiry) {
                  return (
                    <PeerInquiryEnvelopeCard
                      key={`${message.id || index}:peer:${prefs.autoExpandInteractions ? "1" : "0"}`}
                      inquiry={peerInquiry}
                      host={host}
                      cwd={cwd}
                      defaultOpen={prefs.autoExpandInteractions}
                    />
                  );
                }
                return (
                  <div
                    className={`native-message-block ${message.role === "user" ? "is-user" : "is-assistant"}`}
                  >
                    <div className={`native-message ${message.role}`}>
                      {message.role === "user" ? (
                        <CollapsibleUserMessage
                          value={message.text}
                          remoteHost={host}
                          remoteCwd={cwd}
                          surface="hover"
                        />
                      ) : (
                        <MarkdownBody
                          value={message.text}
                          remoteHost={host}
                          remoteCwd={cwd}
                        />
                      )}
                    </div>
                    <MessageCopyButton
                      text={message.text}
                      align={message.role === "user" ? "end" : "start"}
                    />
                  </div>
                );
              })()}
            </>
          )}
          {message.toolCalls && message.toolCalls.length > 0 ? (
            <details className="native-history-activity">
              <summary>
                <Wrench size={13} />
                <span>{message.title || tr("工具调用", "Tool calls")}</span>
              </summary>
              <div className="native-history-tool-list">
                {message.toolCalls.map((call, callIdx) => {
                  const xAction = crossModelToolAction(call.name);
                  const peerAction = peerCoordToolAction(call.name);
                  const allKnownSubs = [...crossSubagents, ...(history?.subagents || [])];
                  const matchedSub =
                    canInspectSubagent &&
                    onInspectSubagent &&
                    (call.name === "invoke_subagent" || call.name === "swarm" || Boolean(xAction))
                      ? (() => {
                          const xId =
                            extractCrossModelSubagentIdFromText(call.argsText) ||
                            extractCrossModelSubagentIdFromText(call.summary);
                          if (xId) {
                            return (
                              allKnownSubs.find((sub) => sub.id === xId || sub.childId === xId) || {
                                id: xId,
                                role: call.summary || xId,
                                status: "completed",
                              }
                            );
                          }
                          return (
                            allKnownSubs.find((sub) => {
                              const sum = `${call.summary || ""} ${call.argsText || ""}`.toLowerCase();
                              const role = (sub.role || "").toLowerCase();
                              return Boolean(role && sum && (sum.includes(role) || role.includes(sum)));
                            }) || null
                          );
                        })()
                      : null;
                  return (
                    <div className="native-history-tool-item" key={`${call.name}:${callIdx}`}>
                      <div className="native-history-tool-head">
                        <strong>{call.name}</strong>
                        {peerAction && (
                          <span className="agent-interaction-badge">
                            {tr("跨会话协调", "Peer Coord")}
                          </span>
                        )}
                        {call.summary && <span>{call.summary}</span>}
                        {matchedSub && (
                          <button
                            type="button"
                            className="agent-interaction-jump"
                            onClick={() => onInspectSubagent?.(matchedSub)}
                          >
                            {tr("查看工作流", "Workflow")}
                            <ChevronRight size={11} />
                          </button>
                        )}
                      </div>
                      {call.command && (
                        <CopyablePre text={call.command} label={tr("命令", "Command")}>
                          <code>{call.command}</code>
                        </CopyablePre>
                      )}
                      {call.argsText && call.argsText !== "{}" && (
                        <CopyablePre text={call.argsText} label={tr("参数", "Args")} />
                      )}
                    </div>
                  );
                })}
              </div>
            </details>
          ) : (
            message.activity && (
              <details className="native-history-activity">
                <summary>
                  <Wrench size={13} />
                  <span>{message.title || "工具调用"}</span>
                </summary>
                <CopyablePre text={message.activity} />
              </details>
            )
          )}
        </div>
      ))}
    </>
  );
});
