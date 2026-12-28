"use client";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type UIEvent,
} from "react";
import {
  SCROLL_BOTTOM_FOLLOW_PX,
  SCROLL_REATTACH_PX,
  UPWARD_INTENT_COOLDOWN_MS,
  captureReadingAnchor,
  compensateReadingAnchor,
  type ReadingAnchor,
} from "../../lib/scroll-anchor.js";

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Follow the latest messages until the reader deliberately scrolls into history.
 * Touch-, trackpad-, scrollbar-, and wheel-aware so reading above NEVER jumps
 * when new output streams below or layout shifts occur above the viewport.
 */
export function useNativeScroll({
  history,
  turns,
  contentKey,
  ready,
  working,
}: {
  history: unknown;
  turns?: unknown;
  contentKey?: string;
  ready: boolean;
  working: boolean;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const settled = useRef(false);
  const didInitialSync = useRef(false);
  const lastScrollTop = useRef(0);
  const lastSyncedHeight = useRef(0);
  const interacting = useRef(false);
  const smoothScrolling = useRef(false);
  const programmaticScrollTop = useRef<number | null>(null);
  const lastUpwardIntentAt = useRef(0);
  const readingAnchor = useRef<ReadingAnchor | null>(null);
  const prevContentRef = useRef<{ history: unknown; turns: unknown }>({
    history,
    turns,
  });
  const prevContentKeyRef = useRef<string | undefined>(contentKey);
  const historyRef = useRef<unknown>(history);
  const anchor = useRef<{
    height: number;
    top: number;
    history: unknown;
  } | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [hasUnread, setHasUnread] = useState(false);
  const atBottomRef = useRef(true);
  const hasUnreadRef = useRef(false);

  const updateAtBottom = useCallback((next: boolean) => {
    if (atBottomRef.current === next) return;
    atBottomRef.current = next;
    setAtBottom(next);
  }, []);

  const updateHasUnread = useCallback((next: boolean) => {
    if (hasUnreadRef.current === next) return;
    hasUnreadRef.current = next;
    setHasUnread(next);
  }, []);

  useEffect(() => {
    historyRef.current = history;
  }, [history]);

  const markProgrammaticScroll = useCallback((element: HTMLDivElement) => {
    lastScrollTop.current = element.scrollTop;
    programmaticScrollTop.current = element.scrollTop;
  }, []);

  const holdReadingViewport = useCallback(() => {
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
  }, [markProgrammaticScroll]);

  const syncToBottom = useCallback(
    (smooth = false) => {
      const element = scroll.current;
      if (!element) return;
      readingAnchor.current = null;
      if (
        smooth &&
        typeof element.scrollTo === "function" &&
        !prefersReducedMotion()
      ) {
        smoothScrolling.current = true;
        element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
      } else {
        smoothScrolling.current = false;
        element.scrollTop = element.scrollHeight;
      }
      markProgrammaticScroll(element);
      lastSyncedHeight.current = element.scrollHeight;
      updateAtBottom(true);
      updateHasUnread(false);
    },
    [markProgrammaticScroll, updateAtBottom, updateHasUnread],
  );

  // Passive touch, pointer, wheel, and keyboard listeners prevent auto-scroll
  // from fighting the user's finger, trackpad, wheel, keyboard, or scrollbar drag.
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
        // Cancel any in-flight smooth scroll immediately so it stops pushing downward.
        element.scrollTop = element.scrollTop;
        lastScrollTop.current = element.scrollTop;
      }
      follow.current = false;
      readingAnchor.current = captureReadingAnchor(element, content.current);
      updateAtBottom(false);
    };

    const onTouchStart = (event: TouchEvent) => {
      interacting.current = true;
      if (event.touches.length === 1) {
        touchStartY = event.touches[0].clientY;
      }
    };

    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 1) return;
      const dy = event.touches[0].clientY - touchStartY;
      // Finger dragging downward means scrolling UP into message history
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
        // Detect scrollbar thumb grabs / track clicks on right edge without interfering with clicks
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
      // Catch high-precision trackpad micro-scrolls (deltaY = -0.5..-2) as well as mouse notches.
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
  }, [updateAtBottom]);

  useLayoutEffect(() => {
    const element = scroll.current;
    const hasTurns = Array.isArray(turns) ? turns.length > 0 : Boolean(turns);
    if (!element || (!ready && !hasTurns)) return;
    const justSettled = !settled.current && ready;
    if (ready) settled.current = true;
    if (anchor.current) {
      if (anchor.current.history !== history) {
        element.scrollTop =
          anchor.current.top + element.scrollHeight - anchor.current.height;
        markProgrammaticScroll(element);
        lastSyncedHeight.current = element.scrollHeight;
        anchor.current = null;
        readingAnchor.current = captureReadingAnchor(element, content.current);
      }
      return;
    }
    const contentChanged =
      contentKey !== undefined
        ? prevContentKeyRef.current !== contentKey
        : prevContentRef.current.history !== history ||
          prevContentRef.current.turns !== turns;
    prevContentKeyRef.current = contentKey;
    prevContentRef.current = { history, turns };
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
      const needsSync =
        justSettled ||
        !didInitialSync.current ||
        contentChanged ||
        element.scrollHeight !== lastSyncedHeight.current ||
        distanceFromBottom > 2;
      if (!needsSync) return;
      didInitialSync.current = true;
      syncToBottom();
      const frame = requestAnimationFrame(() => {
        if (!follow.current || anchor.current || interacting.current) return;
        const el = scroll.current;
        if (!el) return;
        const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (el.scrollHeight !== lastSyncedHeight.current || remaining > 2) {
          syncToBottom();
        }
      });
      return () => {
        if (typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(frame);
        }
      };
    }
    if (!follow.current) {
      holdReadingViewport();
      if (settled.current && contentChanged) {
        updateHasUnread(true);
      }
    }
  }, [
    history,
    turns,
    contentKey,
    ready,
    working,
    syncToBottom,
    updateHasUnread,
    holdReadingViewport,
    markProgrammaticScroll,
  ]);

  useEffect(() => {
    const observer = new ResizeObserver(() => {
      const element = scroll.current;
      if (!element || !settled.current || anchor.current || interacting.current) {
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
        syncToBottom();
      }
    });
    if (content.current) observer.observe(content.current);
    if (scroll.current) observer.observe(scroll.current);
    return () => observer.disconnect();
  }, [syncToBottom, holdReadingViewport]);

  function onScroll(event: UIEvent<HTMLDivElement>) {
    if (!settled.current) return;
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
      readingAnchor.current = captureReadingAnchor(element, content.current);
      updateAtBottom(false);
    } else if (follow.current) {
      // Already following bottom; async layout expansion without upward motion stays pinned.
      if (nearBottom) {
        updateAtBottom(true);
        updateHasUnread(false);
      }
    } else if (atReattachZone && scrolledDown && !recentUpwardIntent) {
      // Only re-attach follow when the reader explicitly scrolls all the way back to bottom.
      lastUpwardIntentAt.current = 0;
      follow.current = true;
      readingAnchor.current = null;
      updateAtBottom(true);
      updateHasUnread(false);
    } else {
      readingAnchor.current = captureReadingAnchor(element, content.current);
    }
    lastScrollTop.current = element.scrollTop;
  }

  const toBottom = useCallback(
    (smooth = false) => {
      lastUpwardIntentAt.current = 0;
      follow.current = true;
      anchor.current = null;
      readingAnchor.current = null;
      didInitialSync.current = true;
      syncToBottom(smooth);
    },
    [syncToBottom],
  );

  const older = useCallback(
    async (load: () => Promise<void>) => {
      const element = scroll.current;
      if (element)
        anchor.current = {
          height: element.scrollHeight,
          top: element.scrollTop,
          history: historyRef.current,
        };
      smoothScrolling.current = false;
      follow.current = false;
      updateAtBottom(false);
      try {
        await load();
      } finally {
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
    },
    [updateAtBottom],
  );

  return { scroll, content, onScroll, toBottom, older, atBottom, hasUnread };
}
