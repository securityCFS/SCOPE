"use client";
import { useEffect, type Dispatch, type SetStateAction } from "react";

const MOBILE_BREAKPOINT_PX = 880;
const EDGE_SWIPE_ZONE_PX = 28;
const OPEN_SWIPE_THRESHOLD_PX = 48;
const CLOSE_SWIPE_THRESHOLD_PX = 52;
const KEYBOARD_SHRINK_THRESHOLD_PX = 120;

function isInsideHorizontalScroller(target: EventTarget | null): boolean {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== document.body) {
    if (
      node.matches(
        "pre, table, .katex-display, .formula-preview, .mermaid-stage, .conversation-header-actions, .sidebar-host-pills, .sidebar-hosts-scroll, .sidebar-hosts-resizer, .mobile-sidebar-resizer, .file-preview-code-wrap, .xterm, input, textarea, select",
      )
    ) {
      return true;
    }
    if (node.scrollWidth > node.clientWidth + 4) {
      const style = window.getComputedStyle(node);
      if (style.overflowX === "auto" || style.overflowX === "scroll") {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

function hasBlockingOverlayOpen(): boolean {
  return Boolean(
    document.querySelector(
      ".subagent-drawer-backdrop, .file-preview-backdrop, .port-forwards-backdrop, .modal-backdrop, dialog[open]",
    ),
  );
}

/**
 * Keeps mobile visual viewport height (`--app-height`), virtual-keyboard state,
 * edge-swipe sidebar drawer gestures, and `Ctrl/Cmd+B` sidebar toggle in sync.
 */
export function useMobileViewport({
  mobileHostsOpen,
  setMobileHostsOpen,
  toggleHostSidebar,
}: {
  mobileHostsOpen: boolean;
  setMobileHostsOpen: Dispatch<SetStateAction<boolean>>;
  toggleHostSidebar: () => void;
}) {
  // 1. VisualViewport height + mobile virtual keyboard & composer focus state
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const root = document.documentElement;
    let rafId = 0;

    const updateViewport = () => {
      const vv = window.visualViewport;
      const layoutHeight = window.innerHeight;
      const visualHeight = vv ? vv.height : layoutHeight;
      const nextHeight = Math.max(240, Math.round(visualHeight));
      root.style.setProperty("--app-height", `${nextHeight}px`);

      const isCompact = window.innerWidth <= MOBILE_BREAKPOINT_PX;
      const keyboardLikelyOpen =
        isCompact && layoutHeight - visualHeight > KEYBOARD_SHRINK_THRESHOLD_PX;
      root.dataset.mobileKeyboardOpen = keyboardLikelyOpen ? "true" : "false";

      // Guard against iOS Safari leaving document scrolled vertically after keyboard closes
      if (isCompact && !keyboardLikelyOpen && (window.scrollY !== 0 || window.scrollX !== 0)) {
        window.scrollTo(0, 0);
      }
    };

    const scheduleUpdate = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        updateViewport();
      });
    };

    const updateComposerFocus = () => {
      const active = document.activeElement;
      const focused =
        active instanceof HTMLTextAreaElement &&
        Boolean(
          active.closest(
            ".native-composer, .session-reply-composer, .manager-composer",
          ),
        );
      root.dataset.mobileComposerFocus = focused ? "true" : "false";
    };

    let blurRafId = 0;
    const handleFocusOut = () => {
      if (blurRafId) window.cancelAnimationFrame(blurRafId);
      blurRafId = window.requestAnimationFrame(() => {
        blurRafId = 0;
        updateComposerFocus();
        scheduleUpdate();
      });
    };

    updateViewport();
    updateComposerFocus();

    window.addEventListener("resize", scheduleUpdate, { passive: true });
    window.addEventListener("orientationchange", scheduleUpdate, { passive: true });
    window.visualViewport?.addEventListener("resize", scheduleUpdate, { passive: true });
    window.visualViewport?.addEventListener("scroll", scheduleUpdate, { passive: true });
    document.addEventListener("focusin", updateComposerFocus, { passive: true });
    document.addEventListener("focusout", handleFocusOut, { passive: true });

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      if (blurRafId) window.cancelAnimationFrame(blurRafId);
      window.removeEventListener("resize", scheduleUpdate);
      window.removeEventListener("orientationchange", scheduleUpdate);
      window.visualViewport?.removeEventListener("resize", scheduleUpdate);
      window.visualViewport?.removeEventListener("scroll", scheduleUpdate);
      document.removeEventListener("focusin", updateComposerFocus);
      document.removeEventListener("focusout", handleFocusOut);
    };
  }, []);

  // 2. Native-feeling mobile edge-swipe to open / swipe-left to close sidebar drawer
  useEffect(() => {
    if (typeof window === "undefined") return;
    let tracking:
      | {
          mode: "open" | "close";
          startX: number;
          startY: number;
          locked: boolean;
        }
      | null = null;

    const onTouchStart = (event: TouchEvent) => {
      if (window.innerWidth > MOBILE_BREAKPOINT_PX) return;
      if (event.touches.length !== 1) {
        tracking = null;
        return;
      }
      if (hasBlockingOverlayOpen()) {
        tracking = null;
        return;
      }
      const touch = event.touches[0];
      if (!mobileHostsOpen) {
        if (touch.clientX > EDGE_SWIPE_ZONE_PX) return;
        if (isInsideHorizontalScroller(event.target)) return;
        tracking = {
          mode: "open",
          startX: touch.clientX,
          startY: touch.clientY,
          locked: false,
        };
      } else {
        if (isInsideHorizontalScroller(event.target)) return;
        tracking = {
          mode: "close",
          startX: touch.clientX,
          startY: touch.clientY,
          locked: false,
        };
      }
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!tracking || event.touches.length !== 1) return;
      const touch = event.touches[0];
      const dx = touch.clientX - tracking.startX;
      const dy = touch.clientY - tracking.startY;
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);

      // Abort swipe recognition if vertical scrolling clearly dominates
      if (!tracking.locked && absY > 14 && absY > absX) {
        tracking = null;
        return;
      }

      if (
        tracking.mode === "open" &&
        dx >= OPEN_SWIPE_THRESHOLD_PX &&
        absX > absY * 1.35
      ) {
        tracking = null;
        setMobileHostsOpen(true);
      } else if (
        tracking.mode === "close" &&
        dx <= -CLOSE_SWIPE_THRESHOLD_PX &&
        absX > absY * 1.3
      ) {
        tracking = null;
        setMobileHostsOpen(false);
      } else if (absX > 18 && absX > absY * 1.4) {
        tracking.locked = true;
      }
    };

    const onTouchEnd = () => {
      tracking = null;
    };

    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchmove", onTouchMove, { passive: true });
    window.addEventListener("touchend", onTouchEnd, { passive: true });
    window.addEventListener("touchcancel", onTouchEnd, { passive: true });

    return () => {
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [mobileHostsOpen, setMobileHostsOpen]);

  // 3. Codex-style Ctrl/Cmd+B sidebar toggle + Escape closes mobile drawer
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "b"
      ) {
        event.preventDefault();
        if (window.innerWidth <= MOBILE_BREAKPOINT_PX) {
          setMobileHostsOpen((open) => !open);
        } else {
          toggleHostSidebar();
        }
        return;
      }
      if (event.key === "Escape" && mobileHostsOpen && !hasBlockingOverlayOpen()) {
        setMobileHostsOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileHostsOpen, setMobileHostsOpen, toggleHostSidebar]);
}
