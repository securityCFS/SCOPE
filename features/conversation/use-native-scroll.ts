"use client";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type UIEvent,
} from "react";

const BOTTOM_THRESHOLD_PX = 80;
const UPWARD_INTENT_COOLDOWN_MS = 400;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Follow the latest messages until the reader deliberately scrolls into history.
 * Touch- and wheel-aware so active finger/scrollbar drags NEVER fight auto-scroll.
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
  const lastUpwardIntentAt = useRef(0);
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

  const syncToBottom = useCallback(
    (smooth = false) => {
      const element = scroll.current;
      if (!element) return;
      if (
        smooth &&
        typeof element.scrollTo === "function" &&
        !prefersReducedMotion()
      ) {
        element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
      } else {
        element.scrollTop = element.scrollHeight;
      }
      lastScrollTop.current = element.scrollTop;
      lastSyncedHeight.current = element.scrollHeight;
      updateAtBottom(true);
      updateHasUnread(false);
    },
    [updateAtBottom, updateHasUnread],
  );

  // Passive touch, pointer, wheel, and keyboard listeners prevent auto-scroll
  // from fighting the user's finger, wheel, keyboard, or scrollbar drag.
  useEffect(() => {
    const element = scroll.current;
    if (!element || typeof element.addEventListener !== "function") return;

    let touchStartY = 0;

    const detachFollow = () => {
      lastUpwardIntentAt.current = Date.now();
      if (!settled.current) return;
      if (element.scrollHeight <= element.clientHeight + 2) return;
      follow.current = false;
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
      if (dy > 10) {
        detachFollow();
      } else if (dy < -10) {
        lastUpwardIntentAt.current = 0;
      }
    };

    const onTouchEnd = () => {
      interacting.current = false;
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "mouse") {
        // Detect scrollbar thumb grabs on right edge without interfering with clicks
        const rect = element.getBoundingClientRect();
        if (event.clientX >= rect.right - 22) {
          interacting.current = true;
        }
      } else {
        interacting.current = true;
      }
    };

    const onPointerEnd = () => {
      interacting.current = false;
    };

    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < -2) {
        detachFollow();
      } else if (event.deltaY > 2) {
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
        lastScrollTop.current = element.scrollTop;
        lastSyncedHeight.current = element.scrollHeight;
        anchor.current = null;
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
    if (!follow.current && settled.current && contentChanged) {
      updateHasUnread(true);
    }
  }, [history, turns, contentKey, ready, working, syncToBottom, updateHasUnread]);

  useEffect(() => {
    const observer = new ResizeObserver(() => {
      const element = scroll.current;
      if (
        !element ||
        !settled.current ||
        !follow.current ||
        anchor.current ||
        interacting.current
      ) {
        return;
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
  }, [syncToBottom]);

  function onScroll(event: UIEvent<HTMLDivElement>) {
    if (!settled.current) return;
    const element = event.currentTarget;
    const distanceFromBottom =
      element.scrollHeight - element.scrollTop - element.clientHeight;
    const nearBottom = distanceFromBottom < BOTTOM_THRESHOLD_PX;
    const scrolledUp = element.scrollTop < lastScrollTop.current - 0.5;
    const scrolledDown = element.scrollTop > lastScrollTop.current + 0.5;
    const recentUpwardIntent =
      Date.now() - lastUpwardIntentAt.current < UPWARD_INTENT_COOLDOWN_MS;

    if (scrolledUp) {
      follow.current = false;
      updateAtBottom(false);
    } else if (follow.current) {
      // Already following bottom; async layout expansion without upward motion stays pinned.
      if (nearBottom) {
        updateAtBottom(true);
        updateHasUnread(false);
      }
    } else if (nearBottom && scrolledDown && !recentUpwardIntent) {
      // Only re-attach follow when the reader explicitly scrolls downward back to bottom.
      lastUpwardIntentAt.current = 0;
      follow.current = true;
      updateAtBottom(true);
      updateHasUnread(false);
    }
    lastScrollTop.current = element.scrollTop;
  }

  const toBottom = useCallback(
    (smooth = false) => {
      lastUpwardIntentAt.current = 0;
      follow.current = true;
      anchor.current = null;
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
      follow.current = false;
      updateAtBottom(false);
      try {
        await load();
      } finally {
        requestAnimationFrame(() => {
          anchor.current = null;
        });
      }
    },
    [updateAtBottom],
  );

  return { scroll, content, onScroll, toBottom, older, atBottom, hasUnread };
}
