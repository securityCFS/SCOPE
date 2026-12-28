"use client";
import {
  ArrowDown,
  ArrowDownLeft,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  LoaderCircle,
} from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityDisclosure } from "./ActivityDisclosure";
import { AgentLogo } from "@/components/agent-logo";
import { CollapsibleUserMessage } from "@/components/collapsible-user-message";
import { CopyablePre } from "@/components/copyable-pre";
import { MessageCopyButton } from "@/components/message-copy-button";
import {
  conversationEntries,
  dialogueContainsPendingUser,
} from "@/lib/conversation";
import { MarkdownBody } from "@/features/workspace/shared";
import type { DialogueEvent, Rollout } from "@/features/workspace/types";
import { useLocale } from "@/lib/i18n";
import {
  SCROLL_BOTTOM_FOLLOW_PX,
  SCROLL_REATTACH_PX,
  UPWARD_INTENT_COOLDOWN_MS,
  captureReadingAnchor,
  compensateReadingAnchor,
  type ReadingAnchor,
} from "../../lib/scroll-anchor.js";
import {
  parsePeerInquiryEnvelope,
  peerCoordToolAction,
} from "@/lib/peer-coordination";
import { useSubagentDisplayPrefs } from "@/lib/subagent-display-prefs";
import {
  PeerInquiryEnvelopeCard,
  PeerToolInteractionCard,
} from "./PeerCoordinationCard";
import {
  crossModelToolAction,
  extractCrossModelSubagentIdFromText,
} from "./use-cross-model-subagents";
import type { NativeSubagent } from "./use-native-history";

const CODEX_SUBAGENT_TOOLS = new Set([
  "spawn_agent",
  "send_message",
  "send_input",
  "wait_agent",
  "close_agent",
]);

function isCodexSubagentInteraction(
  event: DialogueEvent,
  subagents: Rollout[],
): boolean {
  if (event.category === "subagent") return true;
  if (event.kind !== "tool") return false;
  if (peerCoordToolAction(event.toolName)) return true;
  const xAction = crossModelToolAction(event.toolName);
  if (xAction) {
    if (xAction !== "spawn") return true;
    const out = String(event.output || "").trim();
    if (/^Error:/i.test(out)) return false;
    return Boolean(event.text || out);
  }
  if (!CODEX_SUBAGENT_TOOLS.has(event.toolName || "")) {
    return false;
  }
  if (event.toolName !== "spawn_agent") return true;
  let targetHint = event.agentPath || "";
  if (event.text) {
    try {
      const parsed = JSON.parse(event.text) as Record<string, unknown>;
      targetHint = String(
        parsed.target ||
          parsed.task_name ||
          parsed.agent_path ||
          parsed.nickname ||
          parsed.id ||
          targetHint,
      );
    } catch {
      /* ignore */
    }
  }
  if (matchCodexSubagent(subagents, targetHint)) return true;
  const out = String(event.output || "").trim();
  if (!out) return false;
  if (
    /permission|denied|rejected|failed|error:|cannot spawn|limit reached/i.test(
      out,
    )
  ) {
    return false;
  }
  return /"agent_id"|"thread_id"|"nickname"|agent_id:|spawned/i.test(out);
}

function matchCodexSubagent(
  subagents: Rollout[],
  hint: string,
): Rollout | null {
  if (!hint || !subagents.length) return null;
  const norm = hint.trim().toLowerCase();
  return (
    subagents.find((sub) => {
      const candidates = [
        sub.id,
        sub.agentNickname || "",
        sub.agentPath || "",
        (sub.agentPath || "").split("/").pop() || "",
      ];
      return candidates.some(
        (c) => c && (c.toLowerCase() === norm || c.toLowerCase().includes(norm)),
      );
    }) || null
  );
}

function CodexSubagentInteractionCard({
  event,
  subagents,
  crossSubagents = [],
  host,
  cwd,
  defaultOpen = false,
  onInspectSubagent,
}: {
  event: DialogueEvent;
  subagents: Rollout[];
  crossSubagents?: NativeSubagent[];
  host: string;
  cwd: string;
  defaultOpen?: boolean;
  onInspectSubagent?: (id: string) => void;
}) {
  const { tr } = useLocale();
  const tool = event.toolName || "";
  const peerAction = peerCoordToolAction(tool);
  if (peerAction) {
    let parsedArgs: Record<string, unknown> | null = null;
    if (event.text) {
      try {
        const obj = JSON.parse(event.text);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          parsedArgs = obj as Record<string, unknown>;
        }
      } catch {
        /* keep null */
      }
    }
    return (
      <PeerToolInteractionCard
        action={peerAction}
        args={parsedArgs}
        output={event.output || ""}
        host={host}
        cwd={cwd}
        defaultOpen={defaultOpen}
      />
    );
  }
  const xAction = crossModelToolAction(tool);
  const isOutbound =
    xAction === "spawn" ||
    xAction === "message" ||
    tool === "spawn_agent" ||
    tool === "send_message" ||
    tool === "send_input";
  let targetHint = event.agentPath || "";
  let bodyText = event.text || event.output || "";
  let encryptedNote = false;
  let xProvider: "codex" | "claude" | "antigravity" | null = null;
  let xSubId = extractCrossModelSubagentIdFromText(event.output);

  if (tool && event.text) {
    try {
      const parsed = JSON.parse(event.text) as Record<string, unknown>;
      targetHint = String(
        parsed.role ||
          parsed.subagentId ||
          parsed.target ||
          parsed.task_name ||
          parsed.agent_path ||
          parsed.nickname ||
          parsed.id ||
          targetHint,
      );
      if (!xSubId && typeof parsed.subagentId === "string") {
        xSubId = parsed.subagentId.trim();
      }
      if (!xSubId && Array.isArray(parsed.subagentIds) && typeof parsed.subagentIds[0] === "string") {
        xSubId = parsed.subagentIds[0].trim();
      }
      const pRaw = String(parsed.provider || "").toLowerCase();
      if (pRaw === "codex" || pRaw === "claude" || pRaw === "antigravity") {
        xProvider = pRaw;
      }
      const msg = parsed.message || parsed.input || parsed.prompt;
      if (typeof msg === "string" && msg.trim()) {
        if (msg.startsWith("gAAAAAB") && msg.length > 60) {
          encryptedNote = true;
          bodyText = event.output || "";
        } else {
          bodyText = msg;
        }
      }
    } catch {
      // keep raw text
    }
  }

  const matchedCross = xAction
    ? crossSubagents.find(
        (s) =>
          (xSubId && s.id === xSubId) ||
          (targetHint && s.role.toLowerCase() === targetHint.trim().toLowerCase()),
      ) || null
    : null;
  if (!xProvider && matchedCross?.provider) {
    xProvider = matchedCross.provider;
  }
  const matched = matchedCross ? null : matchCodexSubagent(subagents, targetHint);
  const jumpId = matchedCross?.id || xSubId || matched?.id || "";
  const peerLabel =
    matchedCross?.role ||
    matched?.agentNickname ||
    targetHint ||
    event.title ||
    tr("子代理", "Subagent");
  const badgeLabel =
    tool === "spawn_agent" || xAction === "spawn"
      ? tr("主会话 → 新建子代理", "Main → Spawn")
      : isOutbound
        ? tr("主会话 → 子代理", "Main → Subagent")
        : tool === "wait_agent" || xAction === "wait"
          ? tr("等待子代理返回", "Wait subagent")
          : tr("子代理回传 → 主会话", "Subagent → Main");
  const preview = encryptedNote
    ? tr(
        "已加密协作载荷 · 点击右侧“查看工作流”在子代理会话阅读完整明文",
        "Encrypted handoff payload · Click Workflow to read plaintext inside subagent",
      )
    : (bodyText || event.output || "")
        .split(/\r?\n/)
        .find((ln) => ln.trim()) || "";

  return (
    <details
      className={`agent-interaction-card ${isOutbound ? "is-outbound" : "is-inbound"}`}
      open={defaultOpen}
    >
      <summary>
        <span className="agent-interaction-badge">
          {isOutbound ? (
            <ArrowUpRight size={11} />
          ) : (
            <ArrowDownLeft size={11} />
          )}
          {badgeLabel}
        </span>
        <span className="agent-interaction-copy">
          {xProvider && <AgentLogo provider={xProvider} size={13} />}
          <span className="agent-interaction-peer" title={peerLabel}>
            {peerLabel}
          </span>
          {preview && (
            <span className="agent-interaction-preview" title={preview}>
              {preview}
            </span>
          )}
        </span>
        <span className="agent-interaction-right">
          {jumpId && onInspectSubagent && (
            <button
              type="button"
              className="agent-interaction-jump"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onInspectSubagent(jumpId);
              }}
            >
              {tr("查看工作流", "Workflow")}
              <ChevronRight size={11} />
            </button>
          )}
          <ChevronRight size={13} />
        </span>
      </summary>
      {(bodyText || event.output || encryptedNote) && (
        <div className="agent-interaction-body">
          {encryptedNote && (
            <p className="native-note" style={{ marginTop: 0 }}>
              {tr(
                "Codex 在父会话中加密存储了该条协作消息载荷；点击上方“查看工作流”可直接查看子代理侧的明文指令与执行过程。",
                "Codex encrypted this handoff payload in the parent rollout; click Workflow above to read the plaintext prompt and steps inside the subagent.",
              )}
            </p>
          )}
          {bodyText && (
            <MarkdownBody value={bodyText} remoteHost={host} remoteCwd={cwd} />
          )}
          {event.output && event.output !== bodyText && (
            <CopyablePre
              className="subagent-step-pre"
              style={{ marginTop: 8 }}
              text={event.output}
              label={tr("输出", "Output")}
            />
          )}
        </div>
      )}
    </details>
  );
}

export const ConversationFeed = memo(function ConversationFeed({
  events,
  host,
  cwd,
  loading,
  error,
  working,
  hasMore,
  loadingMore,
  onOlder,
  onRetry,
  subagents = [],
  crossSubagents = [],
  onInspectSubagent,
  children,
  sentAt,
  optimisticPrompt = null,
}: {
  events: DialogueEvent[];
  host: string;
  cwd: string;
  loading: boolean;
  error: string;
  working: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onOlder: () => Promise<void>;
  onRetry: () => void;
  subagents?: Rollout[];
  crossSubagents?: NativeSubagent[];
  onInspectSubagent?: (id: string) => void;
  children?: React.ReactNode;
  sentAt?: number;
  optimisticPrompt?: {
    text: string;
    sentAt: number;
    sending?: boolean;
    baselineUserId?: string;
    baselineAssistantId?: string;
    baselineLoaded?: boolean;
  } | null;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const { prefs: subagentPrefs } = useSubagentDisplayPrefs();
  const { tr } = useLocale();
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const didInitialSync = useRef(false);
  const interacting = useRef(false);
  const smoothScrolling = useRef(false);
  const programmaticScrollTop = useRef<number | null>(null);
  const lastUpwardIntentAt = useRef(0);
  const lastScrollTop = useRef(0);
  const lastSyncedHeight = useRef(0);
  const lastSentAt = useRef<number | undefined>(undefined);
  const prevContentKey = useRef("");
  const readingAnchor = useRef<ReadingAnchor | null>(null);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [newBelow, setNewBelow] = useState(false);

  const entries = useMemo(() => conversationEntries(events), [events]);
  const activeGroup = working && entries.at(-1)?.type === "activity";
  const showOptimisticUser = Boolean(
    optimisticPrompt?.text &&
      !dialogueContainsPendingUser(events, {
        prompt: optimisticPrompt.text,
        sentAt: optimisticPrompt.sentAt,
        baselineUserId: optimisticPrompt.baselineUserId,
        baselineAssistantId: optimisticPrompt.baselineAssistantId,
        baselineLoaded: optimisticPrompt.baselineLoaded,
      }),
  );
  const contentKey = useMemo(() => {
    const last = events.at(-1);
    return [
      events.length,
      last?.id || "",
      last?.kind || "",
      last?.text?.length || 0,
      last?.output?.length || 0,
      showOptimisticUser ? optimisticPrompt?.sentAt || 1 : 0,
    ].join("|");
  }, [events, showOptimisticUser, optimisticPrompt?.sentAt]);

  function markProgrammaticScroll(element: HTMLDivElement) {
    lastScrollTop.current = element.scrollTop;
    programmaticScrollTop.current = element.scrollTop;
  }

  function holdReadingViewport() {
    const element = scroll.current;
    if (!element || follow.current || interacting.current || anchor.current) {
      return;
    }
    const result = compensateReadingAnchor(element, readingAnchor.current);
    if (result.adjusted) {
      markProgrammaticScroll(element);
    }
    if (!result.connected) {
      readingAnchor.current = captureReadingAnchor(element, content.current);
    }
  }

  function toBottom(smooth = false) {
    const element = scroll.current;
    readingAnchor.current = null;
    if (element) {
      const reducedMotion =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (smooth && typeof element.scrollTo === "function" && !reducedMotion) {
        smoothScrolling.current = true;
        element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
      } else {
        smoothScrolling.current = false;
        element.scrollTop = element.scrollHeight;
      }
      markProgrammaticScroll(element);
      lastSyncedHeight.current = element.scrollHeight;
    }
    lastUpwardIntentAt.current = 0;
    follow.current = true;
    didInitialSync.current = true;
    setAtBottom(true);
    setNewBelow(false);
  }

  useEffect(() => {
    const element = scroll.current;
    if (!element || typeof element.addEventListener !== "function") return;
    let touchStartY = 0;

    const detachFollow = () => {
      lastUpwardIntentAt.current = Date.now();
      programmaticScrollTop.current = null;
      if (element.scrollHeight <= element.clientHeight + 2) return;
      if (smoothScrolling.current) {
        smoothScrolling.current = false;
        element.scrollTop = element.scrollTop;
        lastScrollTop.current = element.scrollTop;
      }
      follow.current = false;
      readingAnchor.current = captureReadingAnchor(element, content.current);
      setAtBottom(false);
    };

    const onTouchStart = (event: TouchEvent) => {
      interacting.current = true;
      if (event.touches.length === 1) touchStartY = event.touches[0].clientY;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 1) return;
      const dy = event.touches[0].clientY - touchStartY;
      if (dy > 4) {
        detachFollow();
      } else if (dy < -10) {
        lastUpwardIntentAt.current = 0;
      }
    };
    const onTouchEnd = () => {
      interacting.current = false;
      if (!follow.current) {
        readingAnchor.current = captureReadingAnchor(element, content.current);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "mouse") {
        const rect = element.getBoundingClientRect();
        if (event.clientX >= rect.right - 22) {
          interacting.current = true;
          if (event.clientY < rect.bottom - 36) {
            detachFollow();
          }
        }
      } else {
        interacting.current = true;
      }
    };
    const onPointerEnd = () => {
      interacting.current = false;
      if (!follow.current) {
        readingAnchor.current = captureReadingAnchor(element, content.current);
      }
    };
    const onWheel = (event: WheelEvent) => {
      programmaticScrollTop.current = null;
      if (event.deltaY < 0) {
        detachFollow();
      } else if (event.deltaY > 0) {
        lastUpwardIntentAt.current = 0;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "PageUp" ||
        event.key === "ArrowUp" ||
        event.key === "Home" ||
        (event.key === " " && event.shiftKey)
      ) {
        detachFollow();
      }
    };

    element.addEventListener("touchstart", onTouchStart, { passive: true });
    element.addEventListener("touchmove", onTouchMove, { passive: true });
    element.addEventListener("touchend", onTouchEnd, { passive: true });
    element.addEventListener("touchcancel", onTouchEnd, { passive: true });
    element.addEventListener("pointerdown", onPointerDown, { passive: true });
    window.addEventListener("pointerup", onPointerEnd, { passive: true });
    window.addEventListener("pointercancel", onPointerEnd, { passive: true });
    element.addEventListener("wheel", onWheel, { passive: true });
    element.addEventListener("keydown", onKeyDown, { passive: true });

    return () => {
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      element.removeEventListener("touchend", onTouchEnd);
      element.removeEventListener("touchcancel", onTouchEnd);
      element.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
      element.removeEventListener("wheel", onWheel);
      element.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element) return;
    if (anchor.current) {
      element.scrollTop =
        anchor.current.top + element.scrollHeight - anchor.current.height;
      markProgrammaticScroll(element);
      lastSyncedHeight.current = element.scrollHeight;
      anchor.current = null;
      readingAnchor.current = captureReadingAnchor(element, content.current);
      prevContentKey.current = contentKey;
      return;
    }
    const contentChanged = prevContentKey.current !== contentKey;
    prevContentKey.current = contentKey;
    if (follow.current && !interacting.current) {
      if (smoothScrolling.current) {
        const dist =
          element.scrollHeight - element.scrollTop - element.clientHeight;
        if (dist <= 4) {
          smoothScrolling.current = false;
        } else {
          if (contentChanged && typeof element.scrollTo === "function") {
            element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
          }
          lastSyncedHeight.current = element.scrollHeight;
          return;
        }
      }
      const distanceFromBottom =
        element.scrollHeight - element.scrollTop - element.clientHeight;
      if (
        !didInitialSync.current ||
        contentChanged ||
        element.scrollHeight !== lastSyncedHeight.current ||
        distanceFromBottom > 2
      ) {
        didInitialSync.current = true;
        element.scrollTop = element.scrollHeight;
        markProgrammaticScroll(element);
        lastSyncedHeight.current = element.scrollHeight;
      }
    } else if (!follow.current) {
      holdReadingViewport();
      if (contentChanged) {
        setNewBelow(true);
      }
    }
  }, [contentKey, working]);
  useEffect(() => {
    const observer = new ResizeObserver(() => {
      const element = scroll.current;
      if (!element || interacting.current || anchor.current) {
        return;
      }
      if (!follow.current) {
        holdReadingViewport();
        return;
      }
      if (smoothScrolling.current) {
        const dist =
          element.scrollHeight - element.scrollTop - element.clientHeight;
        if (dist <= 4) {
          smoothScrolling.current = false;
        } else {
          return;
        }
      }
      const distanceFromBottom =
        element.scrollHeight - element.scrollTop - element.clientHeight;
      if (
        element.scrollHeight !== lastSyncedHeight.current ||
        distanceFromBottom > 2
      ) {
        element.scrollTop = element.scrollHeight;
        markProgrammaticScroll(element);
        lastSyncedHeight.current = element.scrollHeight;
      }
    });
    if (content.current) observer.observe(content.current);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!sentAt || sentAt === lastSentAt.current || !scroll.current) return;
    lastSentAt.current = sentAt;
    lastUpwardIntentAt.current = 0;
    smoothScrolling.current = false;
    follow.current = true;
    readingAnchor.current = null;
    didInitialSync.current = true;
    scroll.current.scrollTop = scroll.current.scrollHeight;
    markProgrammaticScroll(scroll.current);
    lastSyncedHeight.current = scroll.current.scrollHeight;
    setAtBottom(true);
    setNewBelow(false);
  }, [sentAt]);
  async function older() {
    const element = scroll.current;
    if (element)
      anchor.current = { height: element.scrollHeight, top: element.scrollTop };
    smoothScrolling.current = false;
    follow.current = false;
    setAtBottom(false);
    await onOlder();
    requestAnimationFrame(() => {
      anchor.current = null;
      if (scroll.current && !follow.current) {
        readingAnchor.current = captureReadingAnchor(
          scroll.current,
          content.current,
        );
      }
    });
  }
  return (
    <div className="conversation-feed-wrap">
      <div
        className="conversation-feed"
        ref={scroll}
        aria-label="会话消息"
        onScroll={(event) => {
          const element = event.currentTarget;
          if (programmaticScrollTop.current !== null) {
            const expected = programmaticScrollTop.current;
            programmaticScrollTop.current = null;
            if (Math.abs(element.scrollTop - expected) <= 1) {
              lastScrollTop.current = element.scrollTop;
              return;
            }
          }
          const distanceFromBottom =
            element.scrollHeight - element.scrollTop - element.clientHeight;
          if (smoothScrolling.current && distanceFromBottom <= 4) {
            smoothScrolling.current = false;
          }
          const nearBottom = distanceFromBottom < SCROLL_BOTTOM_FOLLOW_PX;
          const atReattachZone = distanceFromBottom <= SCROLL_REATTACH_PX;
          const scrolledUp = element.scrollTop < lastScrollTop.current - 0.5;
          const scrolledDown = element.scrollTop > lastScrollTop.current + 0.5;
          const recentUpwardIntent =
            Date.now() - lastUpwardIntentAt.current < UPWARD_INTENT_COOLDOWN_MS;
          if (scrolledUp) {
            smoothScrolling.current = false;
            follow.current = false;
            readingAnchor.current = captureReadingAnchor(
              element,
              content.current,
            );
            setAtBottom(false);
          } else if (follow.current) {
            if (nearBottom) {
              setAtBottom(true);
              setNewBelow(false);
            }
          } else if (atReattachZone && scrolledDown && !recentUpwardIntent) {
            lastUpwardIntentAt.current = 0;
            follow.current = true;
            readingAnchor.current = null;
            setAtBottom(true);
            setNewBelow(false);
          } else {
            readingAnchor.current = captureReadingAnchor(
              element,
              content.current,
            );
          }
          lastScrollTop.current = element.scrollTop;
        }}
      >
        <div className="conversation-messages" ref={content}>
          {hasMore && (
            <button
              className="conversation-history"
              disabled={loadingMore}
              onClick={() => void older()}
            >
              {loadingMore ? (
                <LoaderCircle size={14} className="is-spinning" />
              ) : (
                <ChevronDown size={14} />
              )}
              加载更早消息
            </button>
          )}
          {loading && !events.length && (
            <p className="conversation-state">
              <LoaderCircle size={16} className="is-spinning" />
              正在读取对话…
            </p>
          )}
          {!loading && !error && !events.length && (
            <div className="conversation-intro">
              <h2>从这里继续。</h2>
              <p>发送一条消息，开始这个项目的工作。</p>
            </div>
          )}
          {entries.map((entry, index) => {
            if (entry.type === "message") {
              return (
                <Message
                  key={entry.id}
                  event={entry.event as DialogueEvent}
                  host={host}
                  cwd={cwd}
                />
              );
            }
            const segments: Array<
              | { kind: "interaction"; event: DialogueEvent }
              | { kind: "activity"; events: DialogueEvent[] }
            > = [];
            for (const ev of entry.events as DialogueEvent[]) {
              if (isCodexSubagentInteraction(ev, subagents)) {
                segments.push({ kind: "interaction", event: ev });
              } else {
                const prev = segments.at(-1);
                if (prev?.kind === "activity") prev.events.push(ev);
                else segments.push({ kind: "activity", events: [ev] });
              }
            }
            return segments.map((seg, segIdx) =>
              seg.kind === "interaction" ? (
                subagentPrefs.showInteractions ? (
                  <CodexSubagentInteractionCard
                    key={`${seg.event.id}:${subagentPrefs.autoExpandInteractions ? "1" : "0"}`}
                    event={seg.event}
                    subagents={subagents}
                    crossSubagents={crossSubagents}
                    host={host}
                    cwd={cwd}
                    defaultOpen={subagentPrefs.autoExpandInteractions}
                    onInspectSubagent={onInspectSubagent}
                  />
                ) : null
              ) : (
                <ActivityDisclosure
                  key={`${entry.id}:${segIdx}`}
                  events={seg.events}
                  active={
                    working &&
                    index === entries.length - 1 &&
                    segIdx === segments.length - 1
                  }
                  host={host}
                  cwd={cwd}
                />
              ),
            );
          })}
          {showOptimisticUser && optimisticPrompt && (
            <article className="conversation-message message-user is-optimistic">
              <div className="conversation-message-body">
                {optimisticPrompt.sending && (
                  <small className="native-sending-badge">
                    <LoaderCircle size={11} className="is-spinning" />
                    发送中…
                  </small>
                )}
                <CollapsibleUserMessage
                  value={optimisticPrompt.text}
                  remoteHost={host}
                  remoteCwd={cwd}
                  surface="panel-2"
                />
              </div>
            </article>
          )}
          {error && (
            <div className="conversation-error" role="alert">
              <span>{error}</span>
              <button onClick={onRetry}>重新读取</button>
            </div>
          )}
          {working && !activeGroup && (
            <div className="conversation-working" role="status">
              <LoaderCircle size={15} className="is-spinning" />
              正在思考
            </div>
          )}
          {children}
        </div>
      </div>
      {(!atBottom || newBelow) && (
        <button
          type="button"
          className={`conversation-jump ${newBelow ? "is-unread" : ""}`}
          onClick={() => toBottom(true)}
        >
          {newBelow && <span className="conversation-jump-dot" aria-hidden="true" />}
          <ArrowDown size={14} />
          {newBelow
            ? tr("有新消息 · 回到底部", "New messages · Latest")
            : tr("回到最新消息", "Jump to latest")}
        </button>
      )}
    </div>
  );
});

const Message = memo(function Message({
  event,
  host,
  cwd,
}: {
  event: DialogueEvent;
  host: string;
  cwd: string;
}) {
  const progress = event.kind === "assistant" && event.phase === "commentary";
  if (event.kind === "user") {
    const peerInquiry = parsePeerInquiryEnvelope(event.text);
    if (peerInquiry) {
      return (
        <PeerInquiryEnvelopeCard
          inquiry={peerInquiry}
          host={host}
          cwd={cwd}
        />
      );
    }
  }
  return (
    <article className={`conversation-message message-${event.kind}${progress ? " message-progress" : ""}`}>
      {event.kind !== "user" && !progress && (
        <span className="conversation-author">
          {event.kind === "error" ? "执行遇到问题" : "Codex"}
        </span>
      )}
      <div className="conversation-message-body">
        {event.kind === "user" ? (
          <CollapsibleUserMessage
            value={event.text}
            remoteHost={host}
            remoteCwd={cwd}
            surface="panel-2"
          />
        ) : (
          <MarkdownBody value={event.text} remoteHost={host} remoteCwd={cwd} />
        )}
      </div>
      {!progress && (
        <MessageCopyButton
          text={event.text}
          title={event.timestamp || undefined}
          align={event.kind === "user" ? "end" : "start"}
        />
      )}
    </article>
  );
});
