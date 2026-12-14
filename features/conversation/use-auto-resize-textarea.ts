"use client";
import { useLayoutEffect, type RefObject } from "react";

/**
 * Smoothly auto-grows a composer textarea to fit its content up to `maxHeight`,
 * eliminating awkward fixed heights and resize grab handles across desktop & mobile.
 */
export function useAutoResizeTextarea(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  options?: {
    minHeight?: number;
    maxHeight?: number;
    mobileMinHeight?: number;
    mobileMaxHeight?: number;
  },
) {
  const minHeight = options?.minHeight ?? 44;
  const maxHeight = options?.maxHeight ?? 200;
  const mobileMinHeight = options?.mobileMinHeight ?? 40;
  const mobileMaxHeight = options?.mobileMaxHeight ?? 136;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const isMobile =
      typeof window !== "undefined" && window.innerWidth <= 720;
    const min = isMobile ? mobileMinHeight : minHeight;
    const max = isMobile ? mobileMaxHeight : maxHeight;
    el.style.height = "auto";
    const next = Math.min(max, Math.max(min, el.scrollHeight));
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }, [ref, value, minHeight, maxHeight, mobileMinHeight, mobileMaxHeight]);
}
