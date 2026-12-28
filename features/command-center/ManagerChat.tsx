"use client";
import { CollapsibleUserMessage } from "@/components/collapsible-user-message";
import { MessageCopyButton } from "@/components/message-copy-button";
import { MarkdownBody } from "@/features/workspace/shared";
import { managerPlans } from "@/lib/manager-plan";
import {
  ArrowUp,
  ArrowDown,
  ArrowUpRight,
  Bot,
  LoaderCircle,
  RotateCcw,
  SlidersHorizontal,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { TaskDraft, WorkbenchState } from "./types";
import { ManagerModelPicker } from "./ManagerModelPicker";
import { ManagerSetup } from "./ManagerSetup";
import { ActivityDisclosure } from "@/features/conversation/ActivityDisclosure";
import {
  ComposerAttachmentButton,
  ComposerAttachmentInput,
  ComposerAttachmentList,
  useComposerAttachments,
} from "@/features/conversation/use-composer-attachments";
import { useSessionDraft } from "@/features/conversation/use-session-draft";
import { useAutoResizeTextarea } from "@/features/conversation/use-auto-resize-textarea";
import { useLocale } from "@/lib/i18n";
import { useLayoutPrefs } from "@/lib/layout-prefs";
import { taskStatus } from "./types";
import type { WorkbenchClient } from "./use-workbench";

export function ManagerChat({
  state,
  busy,
  mutate,
  onSettings,
  onDraft,
  hosts,
}: Pick<WorkbenchClient, "busy" | "mutate"> & {
  state: WorkbenchState;
  hosts: { alias: string; reachable: boolean; defaultCwd?: string }[];
  onSettings: () => void;
  onDraft?: (draft: TaskDraft) => void;
}) {
  const { tr } = useLocale();
  const [draft, setDraft] = useSessionDraft("workbench:manager");
  const [attachError, setAttachError] = useState("");
  const [setup, setSetup] = useState(false);
  const [sendAfterSetup, setSendAfterSetup] = useState(false);
  const request = useRef({ text: "", id: "" });
  const submittingRef = useRef(false);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const interacting = useRef(false);
  const lastUpwardIntentAt = useRef(0);
  const lastScrollTop = useRef(0);
  const [atBottom, setAtBottom] = useState(true);
  const [newBelow, setNewBelow] = useState(false);
  const { prefs: layoutPrefs } = useLayoutPrefs();
  useAutoResizeTextarea(textareaRef, draft, {
    minHeight: 52,
    maxHeight: layoutPrefs.composerMaxHeight,
    mobileMinHeight: 42,
    mobileMaxHeight: Math.min(layoutPrefs.composerMaxHeight, 220),
  });
  const configured = Boolean(
    state.config.manager.host && state.config.manager.cwd,
  );
  const attach = useComposerAttachments({
    host: configured ? state.config.manager.host : "",
    scope: "manager",
    persist: true,
    onError: setAttachError,
  });
  const pending = state.tasks.filter(
    (t) =>
      t.kind === "manager" &&
      ["queued", "starting", "running", "waiting", "unknown"].includes(
        t.status,
      ),
  );
  useEffect(() => {
    const element = scrollerRef.current;
    if (!element || typeof element.addEventListener !== "function") return;
    let touchStartY = 0;

    const detach = () => {
      if (element.scrollHeight <= element.clientHeight + 2) return;
      lastUpwardIntentAt.current = Date.now();
      follow.current = false;
      setAtBottom(false);
    };
    const onTouchStart = (event: TouchEvent) => {
      interacting.current = true;
      if (event.touches.length === 1) touchStartY = event.touches[0].clientY;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 1) return;
      if (event.touches[0].clientY - touchStartY > 4 && follow.current) detach();
    };
    const onTouchEnd = () => {
      interacting.current = false;
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0 && follow.current) detach();
      else if (event.deltaY > 0) lastUpwardIntentAt.current = 0;
    };
    element.addEventListener("touchstart", onTouchStart, { passive: true });
    element.addEventListener("touchmove", onTouchMove, { passive: true });
    element.addEventListener("touchend", onTouchEnd, { passive: true });
    element.addEventListener("touchcancel", onTouchEnd, { passive: true });
    element.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      element.removeEventListener("touchend", onTouchEnd);
      element.removeEventListener("touchcancel", onTouchEnd);
      element.removeEventListener("wheel", onWheel);
    };
  }, []);

  useEffect(() => {
    const element = scrollerRef.current;
    if (!element || !state.messages.length) return;
    if (follow.current && !interacting.current) {
      element.scrollTop = element.scrollHeight;
      lastScrollTop.current = element.scrollTop;
    } else if (!follow.current) {
      const frame = requestAnimationFrame(() => setNewBelow(true));
      return () => cancelAnimationFrame(frame);
    }
  }, [state.messages.length]);

  function scrollToLatest(smooth = true) {
    const element = scrollerRef.current;
    follow.current = true;
    setAtBottom(true);
    setNewBelow(false);
    if (!element) return;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (smooth && typeof element.scrollTo === "function" && !reducedMotion) {
      element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
    } else {
      element.scrollTop = element.scrollHeight;
    }
    lastScrollTop.current = element.scrollTop;
  }
  async function send(ready = false) {
    if (submittingRef.current) return;
    const text = draft.trim();
    const hasContent = Boolean(text || attach.readyTokens.length > 0);
    if (!hasContent || attach.hasUnready || (busy && !ready)) return;
    if (!configured && !ready) {
      setSendAfterSetup(true);
      setSetup(true);
      return;
    }
    const sig = JSON.stringify({ text, tokens: attach.readyTokens });
    if (request.current.text !== sig)
      request.current = { text: sig, id: crypto.randomUUID() };
    submittingRef.current = true;
    setAttachError("");
    try {
      await mutate("messages", {
        prompt: text,
        ...(attach.readyTokens.length ? { attachments: attach.readyTokens } : {}),
        requestId: request.current.id,
      });
      setDraft("");
      attach.clear();
      request.current = { text: "", id: "" };
    } catch {
      /* shown by the shared error region */
    } finally {
      submittingRef.current = false;
    }
  }
  const canReset =
    state.messages.length > 0 ||
    Boolean(state.managerSession) ||
    pending.length > 0;
  const hasRunningPending = pending.some(
    (t) => t.status === "starting" || t.status === "running",
  );
  async function resetConversation() {
    if (busy || !canReset) return;
    const message = hasRunningPending
      ? tr(
          "总调度当前仍在执行回复，确定强制清空对话并开启全新会话吗？（不会终止已派发的项目任务）",
          "Coordinator is still replying. Force-clear the conversation and start a fresh session? (Dispatched project tasks are unaffected.)",
        )
      : tr(
          "清空当前总调度对话并开启全新会话？（不会影响已派发的项目任务）",
          "Clear this coordinator conversation and start a fresh session? (Dispatched project tasks are unaffected.)",
        );
    if (typeof window !== "undefined" && !window.confirm(message)) return;
    setAttachError("");
    try {
      await mutate("manager/reset", { force: hasRunningPending });
      setDraft("");
      attach.clear();
      request.current = { text: "", id: "" };
      setNewBelow(false);
    } catch {
      /* shown by the shared error region */
    }
  }
  return (
    <section className="manager-chat" aria-label="跨项目总调度">
      <header className="center-page-heading">
        <div>
          <span className="center-eyebrow">SCOPE / 总调度</span>
          <h1>总调度</h1>
        </div>
        <div className="manager-head-actions">
          {canReset && (
            <button
              type="button"
              className="center-secondary manager-reset-button"
              disabled={busy}
              onClick={() => void resetConversation()}
              aria-label={tr("重置并开启新对话", "Reset and start new session")}
              title={tr(
                "清空总调度对话记录并断开旧会话上下文，下一条消息开启全新会话",
                "Clear coordinator history and detach previous session context",
              )}
            >
              <RotateCcw size={14} />
              <span>{tr("新对话 / 重置", "New chat")}</span>
            </button>
          )}
          <button
            type="button"
            className="center-icon-button"
            onClick={onSettings}
            aria-label={tr("配置总调度", "Coordinator settings")}
          >
            <SlidersHorizontal size={18} />
          </button>
        </div>
      </header>
      <div className="manager-conversation-wrap">
      <div
        ref={scrollerRef}
        className="manager-conversation"
        role="log"
        aria-label="总调度对话"
        onScroll={(event) => {
          const element = event.currentTarget;
          const distanceFromBottom =
            element.scrollHeight - element.scrollTop - element.clientHeight;
          const nearBottom = distanceFromBottom < 80;
          const atReattachZone = distanceFromBottom <= 24;
          const scrolledUp = element.scrollTop < lastScrollTop.current - 0.5;
          const scrolledDown = element.scrollTop > lastScrollTop.current + 0.5;
          const recentUpwardIntent = Date.now() - lastUpwardIntentAt.current < 450;
          if (scrolledUp) {
            follow.current = false;
            setAtBottom(false);
          } else if (follow.current) {
            if (nearBottom) {
              setAtBottom(true);
              setNewBelow(false);
            }
          } else if (atReattachZone && scrolledDown && !recentUpwardIntent) {
            lastUpwardIntentAt.current = 0;
            follow.current = true;
            setAtBottom(true);
            setNewBelow(false);
          }
          lastScrollTop.current = element.scrollTop;
        }}
      >
        {!state.messages.length && (
          <div className="manager-welcome">
            <div className="manager-emblem">
              <Bot size={28} strokeWidth={1.5} />
            </div>
            <h2>多个项目，一个目标。</h2>
            <p>从这里了解进展、梳理下一步，把任务送到合适的主机与 Agent。</p>
            <div className="manager-suggestions">
              {[
                "帮我梳理所有项目的进展和阻塞",
                "看看现有资源，安排下一批任务",
                "我想开始一个新项目，先一起拆解目标",
              ].map((text) => (
                <button key={text} onClick={() => setDraft(text)}>
                  {text}
                  <ArrowUpRight size={16} />
                </button>
              ))}
            </div>
          </div>
        )}
        {state.messages.map((message) => (
          <article
            className={`manager-message ${message.role}`}
            key={message.id}
          >
            <span className="message-author">
              {message.role === "user" ? "你" : "SCOPE"}
            </span>
            {message.role === "assistant" &&
              !!state.tasks.find((t) => t.id === message.taskId)?.result
                ?.activity?.length && (
                <ActivityDisclosure
                  events={
                    state.tasks.find((t) => t.id === message.taskId)!.result!
                      .activity!
                  }
                />
              )}
            {message.role === "user" ? (
              <CollapsibleUserMessage value={message.text} surface="panel-2" />
            ) : (
              <MarkdownBody value={message.text} />
            )}
            <MessageCopyButton text={message.text} align="start" />
            {message.role === "assistant" &&
              onDraft && managerPlans(message.text).map((plan, index) => (
                <button
                  className="manager-plan"
                  key={index}
                  onClick={() => onDraft(plan as TaskDraft)}
                >
                  <span>
                    <strong>
                      {plan.host} · {plan.cwd.split("/").pop()}
                    </strong>
                    <small>
                      {plan.provider} · {plan.prompt.slice(0, 90)}
                    </small>
                  </span>
                  <span>
                    查看任务 <ArrowUpRight size={14} />
                  </span>
                </button>
              ))}
          </article>
        ))}
        {pending.map((task) =>
          task.result?.activity?.length ? (
            <ActivityDisclosure
              key={task.id}
              events={task.result.activity}
              active={task.status === "running"}
            />
          ) : (
            <div className="manager-pending" key={task.id}>
              {["unknown", "waiting"].includes(task.status) ? (
                <Bot size={16} />
              ) : (
                <LoaderCircle className="is-spinning" size={16} />
              )}
              <span>
                {taskStatus[task.status]}
                {task.error
                  ? ` · ${task.error}`
                  : task.queueReason
                    ? ` · ${task.queueReason}`
                    : task.status === "running"
                      ? " · 正在思考"
                      : ""}
              </span>
              {task.status === "unknown" && (
                <button
                  type="button"
                  className="center-secondary manager-release-btn"
                  disabled={busy}
                  onClick={() =>
                    void mutate("task-action", { id: task.id, action: "release" })
                  }
                >
                  {tr("释放占用", "Release")}
                </button>
              )}
            </div>
          ),
        )}
      </div>
      {(!atBottom || newBelow) && state.messages.length > 0 && (
        <button
          type="button"
          className={`conversation-jump ${newBelow ? "is-unread" : ""}`}
          onClick={() => scrollToLatest(true)}
        >
          {newBelow && <span className="conversation-jump-dot" aria-hidden="true" />}
          <ArrowDown size={14} />
          {newBelow
            ? tr("有新消息 · 回到底部", "New messages · Latest")
            : tr("回到最新消息", "Jump to latest")}
        </button>
      )}
      </div>
      <div className="manager-compose-wrap">
        {!configured && (
          <div className="setup-callout">
            <span>选择运行总调度的主机和目录，即可开始对话。</span>
            <button
              onClick={() => {
                setSendAfterSetup(false);
                setSetup(true);
              }}
            >
              完成设置 <ArrowUpRight size={14} />
            </button>
          </div>
        )}
        {setup && (
          <ManagerSetup
            state={state}
            hosts={hosts}
            busy={busy}
            mutate={mutate}
            sending={sendAfterSetup && Boolean(draft.trim() || attach.readyTokens.length)}
            onCancel={() => setSetup(false)}
            onReady={async () => {
              setSetup(false);
              if (sendAfterSetup) await send(true);
            }}
          />
        )}
        {attachError && (
          <p className="form-error" role="alert">
            {attachError}
          </p>
        )}
        <form
          className="manager-composer"
          onDragOver={attach.onDragOver}
          onDrop={(event) => {
            if (!event.dataTransfer.files.length) return;
            event.preventDefault();
            if (!configured) {
              setSetup(true);
              return;
            }
            setAttachError("");
            attach.onDrop(event);
          }}
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <ComposerAttachmentList
            attachments={attach.attachments}
            onRemove={attach.remove}
          />
          <ComposerAttachmentInput
            inputRef={attach.inputRef}
            onFiles={(files) => {
              setAttachError("");
              return attach.uploadFiles(files);
            }}
          />
          <textarea
            ref={textareaRef}
            aria-label={tr("发送给总调度", "Message coordinator")}
            rows={1}
            maxLength={16000}
            placeholder={tr(
              "说说你想做什么，或者问问项目现在怎么样…（支持拖拽或粘贴附件）",
              "Ask about project status or plan next steps… (drop or paste files)",
            )}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onPaste={(event) => {
              if (!event.clipboardData.files.length) return;
              if (!configured) {
                event.preventDefault();
                setSetup(true);
                return;
              }
              setAttachError("");
              attach.onPaste(event);
            }}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing &&
                event.nativeEvent.keyCode !== 229
              ) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <div>
            <span>{tr("全部项目", "All projects")}</span>
            <ComposerAttachmentButton
              compact
              uploading={attach.uploading}
              disabled={busy}
              onClick={() => {
                if (!configured) {
                  setSendAfterSetup(false);
                  setSetup(true);
                  return;
                }
                setAttachError("");
                attach.openPicker();
              }}
            />
            <ManagerModelPicker
              state={state}
              busy={busy}
              mutate={mutate}
              hosts={hosts}
              pending={pending.length > 0}
            />
            <button
              className="center-send"
              aria-label={tr("发送消息", "Send message")}
              title={configured ? tr("发送消息", "Send message") : tr("选择运行设备和目录后发送", "Choose host & directory first")}
              disabled={
                busy ||
                (!draft.trim() && attach.attachments.length === 0) ||
                attach.hasUnready
              }
            >
              <ArrowUp size={18} />
            </button>
          </div>
        </form>
        <p className="compose-caption">
          总调度负责分析与规划 · 执行任务进入调度队列 · Shift + Enter 换行
        </p>
      </div>
    </section>
  );
}
