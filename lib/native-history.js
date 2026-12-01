const ATTACHMENT_PREVIEW_RE = /\n*\s*\[附件:\s*[^\]]*\]\s*$/;
const ATTACHMENT_MANIFEST_RE = /\n*\[SCOPE 网页附件：[\s\S]*$/;
const EMPTY_ATTACHMENT_PROMPT = "请查看并处理本条消息附带的文件。";

function stripAttachmentEnvelope(text, pattern) {
  const source = typeof text === "string" ? text : "";
  const matched = pattern.test(source);
  return {
    text: source.replace(pattern, "").trim(),
    hasAttachment: matched,
  };
}

function promptsMatch(messageText, turnPrompt) {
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
      if (
        isCompletedWithText &&
        candidate.role === "assistant" &&
        candidate.text.trim() === turn.text.trim()
      ) {
        return true;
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
    return true;
  });
}
