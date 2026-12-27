import { promptsMatch } from "./native-history.js";

/**
 * Keep progress reports in the timeline; collapse only adjacent internal activity.
 * @param {import('../features/workspace/types').DialogueEvent[]} events
 * @returns {({type: 'message', id: string, event: import('../features/workspace/types').DialogueEvent} | {type: 'activity', id: string, events: import('../features/workspace/types').DialogueEvent[]})[]}
 */
export function conversationEntries(events) {
  /** @type {ReturnType<typeof conversationEntries>} */
  const entries = [];
  const seen = new Set();
  for (const event of events) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    if (
      event.kind === "user" ||
      event.kind === "error" ||
      (event.kind === "assistant" &&
        (event.phase === "commentary" || event.category !== "reasoning"))
    ) {
      if (event.kind === "assistant") {
        const textNorm = String(event.text || "").trim();
        const prev = entries.at(-1);
        if (
          textNorm &&
          prev?.type === "message" &&
          prev.event.kind === "assistant" &&
          String(prev.event.text || "").trim() === textNorm &&
          (!prev.event.turnId || !event.turnId || prev.event.turnId === event.turnId)
        ) {
          // Prefer the final_answer / non-commentary copy when rollout or
          // app-server emits the exact same reply twice in the same turn.
          if (event.phase === "final_answer" || prev.event.phase === "commentary") {
            entries[entries.length - 1] = { type: "message", id: event.id, event };
          }
          continue;
        }
      }
      entries.push({ type: "message", id: event.id, event });
    } else {
      const previous = entries.at(-1);
      if (previous?.type === "activity") previous.events.push(event);
      else entries.push({ type: "activity", id: event.id, events: [event] });
    }
  }
  return entries;
}

/** A new tail must not discard the older pages the reader explicitly loaded. */
export function mergeConversationPage(previous, incoming) {
  if (
    !previous ||
    previous.sessionId !== incoming.sessionId ||
    previous.host !== incoming.host
  )
    return incoming;
  const events = new Map(previous.events.map((event) => [event.id, event]));
  incoming.events.forEach((event) => events.set(event.id, event));
  const older =
    previous.nextBefore !== null &&
    incoming.nextBefore !== null &&
    previous.nextBefore < incoming.nextBefore;
  const complete = previous.hasMore === false;
  return {
    ...incoming,
    events: [...events.values()],
    hasMore: complete ? false : older ? previous.hasMore : incoming.hasMore,
    nextBefore: complete
      ? null
      : older
        ? previous.nextBefore
        : incoming.nextBefore,
  };
}

/**
 * Check whether the loaded Codex dialogue events already contain the user's
 * just-sent prompt strictly after `baselineUserId` (or after `sentAt` when no
 * prior user message existed).
 * @param {import('../features/workspace/types').DialogueEvent[]} events
 * @param {{ prompt?: string, sentAt?: number, baselineUserId?: string, baselineAssistantId?: string, baselineLoaded?: boolean } | null | undefined} pending
 * @returns {boolean}
 */
export function dialogueContainsPendingUser(events, pending) {
  const prompt = String(pending?.prompt || "").trim();
  if (!prompt || !Array.isArray(events) || events.length === 0) return false;
  const baselineUserId = pending?.baselineUserId || "";
  const baselineAssistantId = pending?.baselineAssistantId || "";
  const baselineLoaded = Boolean(pending?.baselineLoaded);
  const sentAt = Number(pending?.sentAt) || 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev) continue;
    if (baselineUserId && ev.id === baselineUserId) {
      return false;
    }
    if (!baselineUserId && baselineAssistantId && ev.id === baselineAssistantId) {
      return false;
    }
    if (ev.kind !== "user" || !ev.text?.trim()) continue;
    if (!promptsMatch(ev.text, prompt)) continue;
    if (baselineUserId) {
      return true;
    }
    const ts = ev.timestamp ? Date.parse(ev.timestamp) : NaN;
    if (Number.isFinite(ts) && sentAt > 0 && ts < sentAt - 5_000) {
      continue;
    }
    if (baselineLoaded) {
      return true;
    }
    if (Number.isFinite(ts) && sentAt > 0 && ts >= sentAt - 5_000) {
      return true;
    }
  }
  return false;
}

/** Identical text in separate assistant messages is still a new reply. */
export function hasConversationReply(pending, latest) {
  if (!latest.latestAssistant) return false;
  if (pending.baselineLoaded === false && !pending.baselineAssistantId && latest.userPersisted !== true) {
    return false;
  }
  if (latest.userPersisted === false) {
    return false;
  }
  if (pending.baselineAssistantId !== undefined && latest.latestAssistantId)
    return latest.latestAssistantId !== pending.baselineAssistantId;
  return latest.latestAssistant !== pending.baselineAssistant;
}
