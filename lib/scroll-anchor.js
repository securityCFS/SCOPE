/**
 * Viewport reading-anchor helpers for streaming chat containers.
 *
 * When a user scrolls up to read earlier messages while new output streams at
 * the bottom, any layout shift ABOVE the viewport (e.g., lazy images, Mermaid
 * diagrams, wrapping subagent badges, or prepended pages) would otherwise shift
 * the visible paragraph because `overflow-anchor: none` is set on chat scrollers.
 *
 * Anchoring to the first visible message/event node and compensating by its
 * exact `getBoundingClientRect().top` delta is idempotent and produces 0px
 * adjustment when content only grows BELOW the reading anchor.
 */

export const SCROLL_BOTTOM_FOLLOW_PX = 80;
export const SCROLL_REATTACH_PX = 24;
export const UPWARD_INTENT_COOLDOWN_MS = 450;

/**
 * Collect candidate block elements inside `content` for viewport anchoring.
 * Descends one level into `.native-turn` so readers scrolled inside a long
 * active turn anchor to the specific message or tool card they are reading.
 * @param {HTMLElement | null} content
 * @returns {HTMLElement[]}
 */
function collectAnchorCandidates(content) {
  if (!content || !content.children) return [];
  const candidates = [];
  for (let i = 0; i < content.children.length; i += 1) {
    const child = /** @type {HTMLElement} */ (content.children[i]);
    if (!child || typeof child.getBoundingClientRect !== "function") continue;
    if (
      child.classList &&
      child.classList.contains("native-turn") &&
      child.children &&
      child.children.length > 0
    ) {
      for (let j = 0; j < child.children.length; j += 1) {
        const inner = /** @type {HTMLElement} */ (child.children[j]);
        if (inner && typeof inner.getBoundingClientRect === "function") {
          candidates.push(inner);
        }
      }
    } else {
      candidates.push(child);
    }
  }
  return candidates;
}

/**
 * Capture the first visible content node inside the scroll viewport and its
 * exact top offset relative to the scroll container.
 * Returns `null` when layout rects are unavailable (e.g., JSDOM or empty).
 * @param {HTMLElement | null} container
 * @param {HTMLElement | null} content
 * @returns {{ node: HTMLElement; offsetTop: number } | null}
 */
export function captureReadingAnchor(container, content) {
  if (
    !container ||
    !content ||
    typeof container.getBoundingClientRect !== "function"
  ) {
    return null;
  }
  const containerRect = container.getBoundingClientRect();
  if (!containerRect || containerRect.height <= 0) {
    return null;
  }
  const candidates = collectAnchorCandidates(content);
  if (candidates.length === 0) return null;
  const topEdge = containerRect.top + 4;
  for (let i = 0; i < candidates.length; i += 1) {
    const node = candidates[i];
    const rect = node.getBoundingClientRect();
    if (!rect || (rect.height <= 0 && rect.width <= 0)) continue;
    if (rect.bottom > topEdge) {
      return {
        node,
        offsetTop: rect.top - containerRect.top,
      };
    }
  }
  return null;
}

/**
 * Compensate `container.scrollTop` if the anchored node shifted vertically due
 * to layout changes above it. Returns `{ adjusted: boolean; connected: boolean }`.
 * Pure growth below the anchored node yields `delta === 0` (`adjusted: false`).
 * @param {HTMLElement | null} container
 * @param {{ node: HTMLElement; offsetTop: number } | null} anchor
 * @returns {{ adjusted: boolean; connected: boolean }}
 */
export function compensateReadingAnchor(container, anchor) {
  if (!container || !anchor || !anchor.node) {
    return { adjusted: false, connected: false };
  }
  if (!anchor.node.isConnected) {
    return { adjusted: false, connected: false };
  }
  if (
    typeof container.getBoundingClientRect !== "function" ||
    typeof anchor.node.getBoundingClientRect !== "function"
  ) {
    return { adjusted: false, connected: true };
  }
  const containerRect = container.getBoundingClientRect();
  const nodeRect = anchor.node.getBoundingClientRect();
  if (!containerRect || containerRect.height <= 0) {
    return { adjusted: false, connected: true };
  }
  const currentOffset = nodeRect.top - containerRect.top;
  const delta = currentOffset - anchor.offsetTop;
  if (!Number.isFinite(delta) || Math.abs(delta) <= 0.5) {
    return { adjusted: false, connected: true };
  }
  const maxScrollTop = Math.max(
    0,
    container.scrollHeight - container.clientHeight,
  );
  const nextTop = Math.max(0, Math.min(maxScrollTop, container.scrollTop + delta));
  if (Math.abs(nextTop - container.scrollTop) <= 0.5) {
    return { adjusted: false, connected: true };
  }
  container.scrollTop = nextTop;
  return { adjusted: true, connected: true };
}
