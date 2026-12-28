export type ReadingAnchor = {
  node: HTMLElement;
  offsetTop: number;
};

export const SCROLL_BOTTOM_FOLLOW_PX: number;
export const SCROLL_REATTACH_PX: number;
export const UPWARD_INTENT_COOLDOWN_MS: number;

export function captureReadingAnchor(
  container: HTMLElement | null,
  content: HTMLElement | null,
): ReadingAnchor | null;

export function compensateReadingAnchor(
  container: HTMLElement | null,
  anchor: ReadingAnchor | null,
): { adjusted: boolean; connected: boolean };
