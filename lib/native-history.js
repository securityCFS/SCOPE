const ATTACHMENT_PREVIEW_RE = /\n*\s*\[附件:\s*[^\]]*\]\s*$/;
const ATTACHMENT_MANIFEST_RE = /\n*\[SCOPE 网页附件：[\s\S]*$/;
const EMPTY_ATTACHMENT_PROMPT = "请查看并处理本条消息附带的文件。";
const TERMINAL_TURN_STATUSES = new Set(["completed", "stopped", "failed"]);
const SPOOL_HISTORY_GRACE_MS = 5_000;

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

/** Check whether native history already contains a specific user prompt at/after `sinceMs`. */
export function historyContainsUserPrompt(messages, prompt, sinceMs = 0) {
  if (!Array.isArray(messages) || !prompt) return false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (
      message.role !== "user" ||
      !promptsMatch(message.text || "", prompt || "")
    )
      continue;
    const at = Date.parse(message.createdAt || "");
    if (!Number.isFinite(at) || !sinceMs || at < sinceMs - 2000)
      continue;
    // If an assistant reply already finished strictly before `sinceMs - 2000`
    // after this user entry (e.g. small clock skew when repeating a short prompt
    // like "继续"), this history entry belongs to an older turn, not the new one.
    let supersededByPreTurnReply = false;
    for (let next = index + 1; next < messages.length; next++) {
      const candidate = messages[next];
      if (candidate.role === "user") break;
      if (candidate.role === "assistant" || candidate.role === "error") {
        const replyAt = Date.parse(candidate.createdAt || "");
        if (Number.isFinite(replyAt) && replyAt < sinceMs - 2000) {
          supersededByPreTurnReply = true;
        }
        break;
      }
    }
    if (supersededByPreTurnReply) continue;
    return true;
  }
  return false;
}

/** Match a spool turn against its corresponding native history user entry. */
export function historyContainsUserTurn(messages, turn) {
  return historyContainsUserPrompt(messages, turn?.prompt || "", turn?.createdAt || 0);
}

/** Hide a spool turn only when native history contains that exact user/reply (or error) pair. */
export function historyContainsTurn(messages, turn) {
  if (!Array.isArray(messages)) return false;
  const isCompletedWithText = turn?.status === "completed" && Boolean(turn.text?.trim());
  const isFailedWithError = turn?.status === "failed" && Boolean(turn.error || turn.errorCode);
  if (!isCompletedWithText && !isFailedWithError) return false;
  const followUpPrompts = Array.isArray(turn?.events)
    ? turn.events
        .filter((ev) => ev?.kind === "user" && typeof ev.text === "string" && ev.text.trim())
        .map((ev) => ev.text)
    : [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (
      message.role !== "user" ||
      !promptsMatch(message.text || "", turn.prompt || "")
    )
      continue;
    const at = Date.parse(message.createdAt || "");
    if (!Number.isFinite(at) || !turn.createdAt || at < turn.createdAt - 2000)
      continue;
    let remainingFollowUps = [...followUpPrompts];
    const turnText = isCompletedWithText ? turn.text.trim() : "";
    const turnTextNorm = isCompletedWithText ? normalizeWhitespace(turnText) : "";
    const assistantChunks = [];
    for (let next = index + 1; next < messages.length; next++) {
      const candidate = messages[next];
      if (candidate.role === "user") {
        // A single spool turn can include live-queued or steered follow-up user
        // messages before its final assistant reply. Continue scanning across
        // matching follow-up prompts, but stop at an unrelated later turn.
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
        if (candidateText === turnText) {
          return true;
        }
        if (candidateText) {
          assistantChunks.push(candidateText);
          if (
            candidateText.length >= 24 &&
            turnText.endsWith(candidateText)
          ) {
            return true;
          }
          if (
            assistantChunks.length > 1 &&
            normalizeWhitespace(assistantChunks.join(" ")) === turnTextNorm
          ) {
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
  return false;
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
    if (message?.role === "user" && at > latestUserHistoryMs) {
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
