const ATTACHMENT_PREVIEW_RE = /\n*\s*\[附件:\s*[^\]]*\]\s*$/;
const ATTACHMENT_MANIFEST_RE = /\n*\[SCOPE 网页附件：[\s\S]*$/;
const EMPTY_ATTACHMENT_PROMPT = "请查看并处理本条消息附带的文件。";
const TERMINAL_TURN_STATUSES = new Set(["completed", "stopped", "failed"]);
const ACTIVE_TURN_STATUSES = new Set([
  "launching",
  "running",
  "waiting_permission",
  "stopping",
  "finishing",
  "unknown",
]);
const SPOOL_HISTORY_GRACE_MS = 5_000;
const SYNTHETIC_CONTINUATION_RE =
  /^(?:This session is being continued from a previous conversation\b|<command-message>|<local-command-(?:stdout|stderr|caveat)>)/i;

function parseTimestampMs(raw) {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw < 100_000_000_000 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

function normalizeWhitespace(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function isSyntheticContinuationUser(message) {
  if (!message || message.role !== "user") return false;
  const trimmed = String(message.text || "").trim();
  return Boolean(trimmed && SYNTHETIC_CONTINUATION_RE.test(trimmed));
}

function lastTurnAssistantText(turn) {
  if (!Array.isArray(turn?.events)) return "";
  for (let i = turn.events.length - 1; i >= 0; i -= 1) {
    const ev = turn.events[i];
    if (ev?.kind === "assistant" && typeof ev.text === "string" && ev.text.trim()) {
      return ev.text.trim();
    }
  }
  return "";
}

function assistantTextsMatch(candidateText, targetText) {
  const cand = String(candidateText || "").trim();
  const target = String(targetText || "").trim();
  if (!cand || !target) return false;
  if (cand === target) return true;
  const candNorm = normalizeWhitespace(cand);
  const targetNorm = normalizeWhitespace(target);
  if (!candNorm || !targetNorm) return false;
  if (candNorm === targetNorm) return true;
  if (candNorm.length >= 24 && targetNorm.endsWith(candNorm)) return true;
  if (targetNorm.length >= 24 && candNorm.endsWith(targetNorm)) return true;
  return false;
}

function assistantChunksMatchTurn(assistantChunks, turn) {
  if (!Array.isArray(assistantChunks) || assistantChunks.length === 0) {
    return false;
  }
  const turnText = String(turn?.text || "").trim();
  const lastEventText = lastTurnAssistantText(turn);
  for (const chunk of assistantChunks) {
    if (turnText && assistantTextsMatch(chunk, turnText)) return true;
    if (lastEventText && assistantTextsMatch(chunk, lastEventText)) return true;
  }
  if (assistantChunks.length > 1 && turnText) {
    const turnTextNorm = normalizeWhitespace(turnText);
    if (
      normalizeWhitespace(assistantChunks.join(" ")) === turnTextNorm ||
      normalizeWhitespace(assistantChunks.join("")) === turnTextNorm
    ) {
      return true;
    }
  }
  return false;
}

function turnEndTimeMs(turn) {
  let latest = Math.max(
    parseTimestampMs(turn?.completedAt),
    parseTimestampMs(turn?.createdAt),
  );
  if (Array.isArray(turn?.events)) {
    for (const ev of turn.events) {
      const at = parseTimestampMs(ev?.at);
      if (at > latest) latest = at;
    }
  }
  return latest;
}

function stripAttachmentEnvelope(text, pattern) {
  const source = typeof text === "string" ? text : "";
  const matched = pattern.test(source);
  return {
    text: source.replace(pattern, "").trim(),
    hasAttachment: matched,
  };
}

export function promptsMatch(messageText, turnPrompt) {
  const msg = stripAttachmentEnvelope(messageText, ATTACHMENT_MANIFEST_RE);
  const turn = stripAttachmentEnvelope(turnPrompt, ATTACHMENT_PREVIEW_RE);
  if (msg.text === turn.text) return true;
  if (msg.hasAttachment || turn.hasAttachment) {
    if (
      (turn.text === "" && msg.text === EMPTY_ATTACHMENT_PROMPT) ||
      (msg.text === "" && turn.text === EMPTY_ATTACHMENT_PROMPT)
    ) {
      return true;
    }
  }
  return false;
}

function findUserPromptIndexInHistory(messages, prompt, sinceMs = 0) {
  if (!Array.isArray(messages) || !prompt) return -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (
      message.role !== "user" ||
      !promptsMatch(message.text || "", prompt || "")
    )
      continue;
    const at = parseTimestampMs(message.createdAt);
    if (!at || !sinceMs || at < sinceMs - 2000) continue;
    // If an assistant reply (or error) already finished strictly before `sinceMs`
    // after this user entry (e.g. repeating a short prompt like "继续" within 2s
    // or under minor clock skew), this history entry belongs to an older turn.
    let supersededByPreTurnReply = false;
    for (let next = index + 1; next < messages.length; next++) {
      const candidate = messages[next];
      if (candidate.role === "user" && !isSyntheticContinuationUser(candidate)) {
        break;
      }
      if (candidate.role === "assistant" || candidate.role === "error") {
        const replyAt = parseTimestampMs(candidate.createdAt);
        if ((replyAt && replyAt < sinceMs) || (!replyAt && at < sinceMs)) {
          supersededByPreTurnReply = true;
        }
        break;
      }
    }
    if (supersededByPreTurnReply) continue;
    return index;
  }
  return -1;
}

/** Check whether native history already contains a specific user prompt at/after `sinceMs`. */
export function historyContainsUserPrompt(messages, prompt, sinceMs = 0) {
  return findUserPromptIndexInHistory(messages, prompt, sinceMs) >= 0;
}

/** Match a spool turn against its corresponding native history user entry. */
export function historyContainsUserTurn(messages, turn) {
  return historyContainsUserPrompt(messages, turn?.prompt || "", turn?.createdAt || 0);
}

/** Check whether native history already contains a matching assistant message at/after `sinceMs`. */
export function historyContainsAssistantMessage(messages, text, sinceMs = 0) {
  const target = String(text || "").trim();
  if (!Array.isArray(messages) || !target) return false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message || message.role !== "assistant") continue;
    const candidateText = String(message.text || "").trim();
    if (!candidateText) continue;
    const at = parseTimestampMs(message.createdAt);
    if (sinceMs > 0 && at > 0 && at < sinceMs - SPOOL_HISTORY_GRACE_MS) {
      continue;
    }
    if (assistantTextsMatch(candidateText, target)) {
      return true;
    }
  }
  return false;
}

/** Hide a spool turn only when native history contains that exact user/reply (or error) pair. */
export function historyContainsTurn(messages, turn) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const isCompletedWithText =
    turn?.status === "completed" &&
    Boolean(turn.text?.trim() || lastTurnAssistantText(turn));
  const isFailedWithError =
    turn?.status === "failed" && Boolean(turn.error || turn.errorCode);
  if (!isCompletedWithText && !isFailedWithError) return false;
  const followUpPrompts = Array.isArray(turn?.events)
    ? turn.events
        .filter((ev) => ev?.kind === "user" && typeof ev.text === "string" && ev.text.trim())
        .map((ev) => ev.text)
    : [];

  let matchedAnyUserPrompt = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (
      message.role !== "user" ||
      !promptsMatch(message.text || "", turn.prompt || "")
    )
      continue;
    const at = parseTimestampMs(message.createdAt);
    if (!at || !turn.createdAt || at < turn.createdAt - 2000) continue;
    matchedAnyUserPrompt = true;
    let remainingFollowUps = [...followUpPrompts];
    const assistantChunks = [];
    for (let next = index + 1; next < messages.length; next++) {
      const candidate = messages[next];
      if (candidate.role === "user") {
        // A single spool turn can include live-queued/steered follow-up user
        // messages or synthetic auto-compaction continuations before its final
        // assistant reply. Continue scanning across those, stop at a new turn.
        if (isSyntheticContinuationUser(candidate)) {
          continue;
        }
        const followIdx = remainingFollowUps.findIndex((p) =>
          promptsMatch(candidate.text || "", p),
        );
        if (followIdx >= 0) {
          remainingFollowUps.splice(followIdx, 1);
          continue;
        }
        break;
      }
      if (isCompletedWithText && candidate.role === "assistant") {
        const candidateText = String(candidate.text || "").trim();
        if (candidateText) {
          assistantChunks.push(candidateText);
          if (assistantChunksMatchTurn(assistantChunks, turn)) {
            return true;
          }
        }
      }
      if (
        isFailedWithError &&
        candidate.role === "error" &&
        (!turn.errorCode ||
          !candidate.errorCode ||
          candidate.errorCode === turn.errorCode)
      ) {
        return true;
      }
    }
  }

  // Tail-window overflow fallback: a long turn with >100 tool/activity rows can
  // push its originating `role: "user"` prompt off the front of the loaded tail
  // window while its final assistant reply (or error) is still at the tail.
  if (!matchedAnyUserPrompt && turn.createdAt > 0) {
    let earliestHistoryMs = 0;
    for (const message of messages) {
      const at = parseTimestampMs(message?.createdAt);
      if (at && (!earliestHistoryMs || at < earliestHistoryMs)) {
        earliestHistoryMs = at;
      }
    }
    const promptMayHaveScrolledOff =
      earliestHistoryMs > 0 && earliestHistoryMs >= turn.createdAt - 2000;
    if (promptMayHaveScrolledOff) {
      let remainingFollowUps = [...followUpPrompts];
      const leadingAssistantChunks = [];
      let sawTimestampedMatch = false;
      for (let i = 0; i < messages.length; i += 1) {
        const candidate = messages[i];
        const candAt = parseTimestampMs(candidate?.createdAt);
        if (candidate.role === "user") {
          if (isSyntheticContinuationUser(candidate)) continue;
          const followIdx = remainingFollowUps.findIndex((p) =>
            promptsMatch(candidate.text || "", p),
          );
          if (followIdx >= 0) {
            remainingFollowUps.splice(followIdx, 1);
            continue;
          }
          // Stop once a later unrelated user turn begins.
          if (!candAt || candAt > turn.createdAt + 2000) break;
          continue;
        }
        if (candAt > 0 && candAt < turn.createdAt - SPOOL_HISTORY_GRACE_MS) {
          continue;
        }
        if (isCompletedWithText && candidate.role === "assistant") {
          const candidateText = String(candidate.text || "").trim();
          if (candidateText) {
            leadingAssistantChunks.push(candidateText);
            if (candAt >= turn.createdAt - SPOOL_HISTORY_GRACE_MS) {
              sawTimestampedMatch = true;
            }
            if (
              sawTimestampedMatch &&
              assistantChunksMatchTurn(leadingAssistantChunks, turn)
            ) {
              return true;
            }
          }
        }
        if (
          isFailedWithError &&
          candidate.role === "error" &&
          candAt >= turn.createdAt - SPOOL_HISTORY_GRACE_MS &&
          (!turn.errorCode ||
            !candidate.errorCode ||
            candidate.errorCode === turn.errorCode)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Trim trailing disk-history messages that belong to an active/unresolved spool
 * turn so `NativeHistoryView` renders strictly prior turns while the spool turn
 * renders its user prompt, tools, follow-ups, and assistant replies once in
 * true chronological order.
 */
export function splitHistoryForActiveSpool(messages, visibleTurns) {
  if (
    !Array.isArray(messages) ||
    messages.length === 0 ||
    !Array.isArray(visibleTurns) ||
    visibleTurns.length === 0
  ) {
    return { messages: Array.isArray(messages) ? messages : [], trimmed: false };
  }
  const firstTurn = visibleTurns.find((turn) => {
    if (!turn || !turn.createdAt) return false;
    if (ACTIVE_TURN_STATUSES.has(turn.status)) return true;
    return Boolean(
      (Array.isArray(turn.events) && turn.events.length > 0) ||
        String(turn.text || "").trim() ||
        String(turn.partial || "").trim(),
    );
  });
  if (!firstTurn) {
    return { messages, trimmed: false };
  }

  const userIndex = findUserPromptIndexInHistory(
    messages,
    firstTurn.prompt || "",
    firstTurn.createdAt || 0,
  );
  if (userIndex >= 0) {
    return { messages: messages.slice(0, userIndex), trimmed: true };
  }

  // If the active turn's prompt scrolled off the front of the tail window, trim
  // the overlapping tail messages whose timestamps belong to `firstTurn`.
  if (
    ACTIVE_TURN_STATUSES.has(firstTurn.status) &&
    firstTurn.createdAt > 0 &&
    Array.isArray(firstTurn.events) &&
    firstTurn.events.length > 0
  ) {
    let lastPreTurnIndex = -1;
    let firstTurnMsgIndex = -1;
    for (let i = 0; i < messages.length; i += 1) {
      const at = parseTimestampMs(messages[i]?.createdAt);
      if (!at) continue;
      if (at < firstTurn.createdAt - 2000) {
        lastPreTurnIndex = i;
        firstTurnMsgIndex = -1;
      } else if (firstTurnMsgIndex === -1) {
        firstTurnMsgIndex = i;
      }
    }
    if (firstTurnMsgIndex >= 0) {
      const cutIndex = lastPreTurnIndex >= 0 ? lastPreTurnIndex + 1 : 0;
      return { messages: messages.slice(0, cutIndex), trimmed: true };
    }
  }

  return { messages, trimmed: false };
}

/** Keep only unresolved spool turns after the latest native-history-matched turn. */
export function visibleSpoolTurns(messages, turns) {
  if (!Array.isArray(turns)) return [];
  if (!Array.isArray(messages) || messages.length === 0) return turns;
  let earliestHistoryMs = 0;
  let latestUserHistoryMs = 0;
  for (const message of messages) {
    const at = parseTimestampMs(message?.createdAt);
    if (!at) continue;
    if (!earliestHistoryMs || at < earliestHistoryMs) earliestHistoryMs = at;
    if (
      message?.role === "user" &&
      !isSyntheticContinuationUser(message) &&
      at > latestUserHistoryMs
    ) {
      latestUserHistoryMs = at;
    }
  }
  const matched = turns.map((turn) => historyContainsTurn(messages, turn));
  const lastMatchedIndex = matched.lastIndexOf(true);
  return turns.filter((turn, index) => {
    if (matched[index]) return false;
    if (index < lastMatchedIndex) return false;
    if (
      turn.status === "stopped" &&
      index < turns.length - 1 &&
      historyContainsUserTurn(messages, turn)
    ) {
      return false;
    }
    if (TERMINAL_TURN_STATUSES.has(turn?.status)) {
      const endMs = turnEndTimeMs(turn);
      // Terminal spool turns older than the loaded native-history tail window
      // (or strictly older than a newer user turn persisted on disk by another
      // SCOPE instance / terminal) must never be appended after newer messages.
      if (
        earliestHistoryMs > 0 &&
        endMs > 0 &&
        endMs < earliestHistoryMs - SPOOL_HISTORY_GRACE_MS
      ) {
        return false;
      }
      if (
        latestUserHistoryMs > 0 &&
        endMs > 0 &&
        endMs < latestUserHistoryMs - SPOOL_HISTORY_GRACE_MS
      ) {
        return false;
      }
    }
    return true;
  });
}

const MAX_MERGED_HISTORY_MESSAGES = 1200;
const MAX_MERGED_LIVE_EVENTS = 1200;

function sameHistoryMessage(a, b) {
  if (!a || !b || a.role !== b.role) return false;
  if (a.id && b.id && a.id === b.id) {
    if (!a.createdAt || !b.createdAt || a.createdAt === b.createdAt) {
      return true;
    }
  }
  const aText = String(a.text || "").slice(0, 120);
  const bText = String(b.text || "").slice(0, 120);
  const aTitle = String(a.title || "");
  const bTitle = String(b.title || "");
  const aPeer = String(a.peerId || "");
  const bPeer = String(b.peerId || "");
  if (a.createdAt && b.createdAt) {
    if (a.createdAt !== b.createdAt) return false;
    if (a.role === "subagent_group") {
      const aSub = a.subagents?.[0]?.toolUseId || a.subagents?.[0]?.id || "";
      const bSub = b.subagents?.[0]?.toolUseId || b.subagents?.[0]?.id || "";
      return Boolean(aSub && bSub && aSub === bSub);
    }
    return aText === bText && aTitle === bTitle && aPeer === bPeer;
  }
  if (!a.createdAt && !b.createdAt && aText && aText === bText && aTitle === bTitle && aPeer === bPeer) {
    return true;
  }
  return false;
}

/**
 * Preserve already-loaded older native-history messages across tail-window
 * background refreshes so streaming output at the bottom never evicts content
 * above the reader's viewport or wipes out explicitly loaded earlier pages.
 */
export function mergeNativeHistory(previous, incoming) {
  if (
    !previous ||
    !Array.isArray(previous.messages) ||
    previous.messages.length === 0 ||
    !incoming ||
    incoming.reset ||
    incoming.summaryOnly ||
    !Array.isArray(incoming.messages) ||
    incoming.messages.length === 0
  ) {
    return incoming;
  }
  const prevMsgs = previous.messages;
  const incMsgs = incoming.messages;
  let best = null;
  const maxProbe = Math.min(3, incMsgs.length);
  for (let inOffset = 0; inOffset < maxProbe; inOffset += 1) {
    for (let prevIdx = prevMsgs.length - 1; prevIdx >= 0; prevIdx -= 1) {
      if (!sameHistoryMessage(prevMsgs[prevIdx], incMsgs[inOffset])) continue;
      let run = 1;
      while (
        run < 4 &&
        prevIdx + run < prevMsgs.length &&
        inOffset + run < incMsgs.length &&
        sameHistoryMessage(prevMsgs[prevIdx + run], incMsgs[inOffset + run])
      ) {
        run += 1;
      }
      const prefixLen = prevIdx - inOffset;
      if (prefixLen < 0) continue;
      if (
        !best ||
        run > best.run ||
        (run === best.run && prefixLen > best.prefixLen)
      ) {
        best = { prevIdx, inOffset, run, prefixLen };
        if (run >= 3 && inOffset === 0) break;
      }
    }
    if (best && best.run >= 2) break;
  }
  if (!best || best.prefixLen <= 0) {
    return incoming;
  }
  const prefix = prevMsgs.slice(0, best.prefixLen);
  let merged = [...prefix, ...incMsgs];
  let preservedOldest = true;
  const cap = Math.max(MAX_MERGED_HISTORY_MESSAGES, prevMsgs.length);
  if (merged.length > cap) {
    merged = merged.slice(merged.length - cap);
    preservedOldest = false;
  }
  return {
    ...incoming,
    messages: merged,
    limited: Boolean(previous.limited || incoming.limited),
    ...(preservedOldest && previous.nextBefore !== undefined
      ? { nextBefore: previous.nextBefore }
      : {}),
  };
}

function sameLiveEvent(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.id && b.id) {
    if (a.id !== b.id) return false;
    return a.kind !== "tool_result" || a.at === b.at;
  }
  if (a.controlId && b.controlId) {
    return a.controlId === b.controlId;
  }
  if (a.childId && b.childId && a.childId === b.childId && a.at === b.at) {
    return true;
  }
  return (
    a.at === b.at &&
    String(a.name || "") === String(b.name || "") &&
    String(a.text || "").slice(0, 80) === String(b.text || "").slice(0, 80)
  );
}

/**
 * Preserve already-rendered prefix events of an active spool turn when the
 * server caps persisted `turn.events` to MAX_STORED_EVENTS_PER_TURN (200),
 * preventing top-of-turn DOM eviction and scroll jumping while reading above.
 */
export function mergeLiveTurnEvents(previousTurns, incomingTurns) {
  if (
    !Array.isArray(previousTurns) ||
    previousTurns.length === 0 ||
    !Array.isArray(incomingTurns) ||
    incomingTurns.length === 0
  ) {
    return incomingTurns;
  }
  const prevById = new Map();
  for (const t of previousTurns) {
    if (t?.id) prevById.set(t.id, t);
  }
  let anyChanged = false;
  const nextTurns = incomingTurns.map((incTurn) => {
    if (
      !incTurn?.id ||
      !Array.isArray(incTurn.events) ||
      incTurn.events.length === 0
    ) {
      return incTurn;
    }
    const prevTurn = prevById.get(incTurn.id);
    if (
      !prevTurn ||
      !Array.isArray(prevTurn.events) ||
      prevTurn.events.length === 0
    ) {
      return incTurn;
    }
    if (!incTurn.truncated && prevTurn.events.length <= incTurn.events.length) {
      return incTurn;
    }
    const prevEvs = prevTurn.events;
    const incEvs = incTurn.events;
    // Server compaction may keep leading preserved `user` events before the
    // sliding `-200` tail window. Start overlap probing from the first tail
    // non-user event (or 0 if none) so leading preserved user events don't
    // shadow the true tail overlap.
    let tailStart = incEvs.findIndex((ev) => ev?.kind !== "user");
    if (tailStart < 0) tailStart = 0;
    let best = null;
    const probeEnd = Math.min(tailStart + 4, incEvs.length);
    for (let inIdx = tailStart; inIdx < probeEnd; inIdx += 1) {
      for (let prevIdx = prevEvs.length - 1; prevIdx >= 0; prevIdx -= 1) {
        if (!sameLiveEvent(prevEvs[prevIdx], incEvs[inIdx])) continue;
        let run = 1;
        while (
          run < 4 &&
          prevIdx + run < prevEvs.length &&
          inIdx + run < incEvs.length &&
          sameLiveEvent(prevEvs[prevIdx + run], incEvs[inIdx + run])
        ) {
          run += 1;
        }
        if (prevIdx <= inIdx) continue;
        if (
          !best ||
          run > best.run ||
          (run === best.run && prevIdx > best.prevIdx)
        ) {
          best = { prevIdx, inIdx, run };
          if (run >= 3 && inIdx === tailStart) break;
        }
      }
      if (best && best.run >= 2) break;
    }
    if (!best) return incTurn;
    const prefix = prevEvs.slice(0, best.prevIdx);
    const missingLeading = incEvs
      .slice(0, best.inIdx)
      .filter((ev) => !prefix.some((p) => sameLiveEvent(p, ev)));
    let merged = [...missingLeading, ...prefix, ...incEvs.slice(best.inIdx)];
    const cap = Math.max(MAX_MERGED_LIVE_EVENTS, prevEvs.length);
    if (merged.length > cap) {
      merged = merged.slice(merged.length - cap);
    }
    if (merged.length <= incEvs.length) return incTurn;
    anyChanged = true;
    return { ...incTurn, events: merged };
  });
  return anyChanged ? nextTurns : incomingTurns;
}

/**
 * Compute position-independent stable React keys for live spool events so
 * front truncation never shifts keys or scrambles expanded <details> cards.
 */
export function stableLiveEventKeys(events) {
  if (!Array.isArray(events) || events.length === 0) return [];
  const counts = new Map();
  return events.map((ev) => {
    const kind = String(ev?.kind || "event");
    let base;
    if (ev?.id) {
      base =
        kind === "tool_result"
          ? `${kind}:id:${ev.id}:${ev.at || 0}`
          : `${kind}:id:${ev.id}`;
    } else if (ev?.controlId) {
      base = `${kind}:ctrl:${ev.controlId}`;
    } else if (ev?.childId) {
      base = `${kind}:child:${ev.childId}:${ev.at || 0}`;
    } else {
      const name = String(ev?.name || "").slice(0, 48);
      const snippet = String(ev?.text || "").slice(0, 32);
      base = `${kind}:at:${ev?.at || 0}:${name}:${snippet}`;
    }
    const occ = counts.get(base) || 0;
    counts.set(base, occ + 1);
    return occ === 0 ? base : `${base}#${occ}`;
  });
}
