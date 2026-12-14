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
  ready,
  working,
}: {
  history: unknown;
  turns: unknown;
  ready: boolean;
  working: boolean;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const settled = useRef(false);
  const lastScrollTop = useRef(0);
  const interacting = useRef(false);
  const lastUpwardIntentAt = useRef(0);
  const prevContentRef = useRef<{ history: unknown; turns: unknown }>({
    history,
    turns,
  });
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

  const syncToBottom = useCallback((smooth = false) => {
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
    updateAtBottom(true);
    updateHasUnread(false);
  }, [updateAtBottom, updateHasUnread]);

  // Passive touch, pointer, and wheel listeners prevent auto-scroll from
  // fighting the user's finger or mouse drag during streaming or viewport shifts.
  useEffect(() => {
    const element = scroll.current;
    if (!element || typeof element.addEventListener !== "function") return;

    let touchStartY = 0;

    const detachFollow = () => {
      if (!settled.current) return;
      if (element.scrollHeight <= element.clientHeight + 2) return;
      lastUpwardIntentAt.current = Date.now();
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
      if (dy > 10 && follow.current) {
        detachFollow();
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
      if (event.deltaY < -2 && follow.current) {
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

    return () => {
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      element.removeEventListener("touchend", onTouchEnd);
      element.removeEventListener("touchcancel", onTouchEnd);
      element.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
      element.removeEventListener("wheel", onWheel);
    };
  }, [updateAtBottom]);

  useLayoutEffect(() => {
    const element = scroll.current;
    const hasTurns = Array.isArray(turns) ? turns.length > 0 : Boolean(turns);
    if (!element || (!ready && !hasTurns)) return;
    if (ready) settled.current = true;
    if (anchor.current) {
      if (anchor.current.history !== history) {
        element.scrollTop =
          anchor.current.top + element.scrollHeight - anchor.current.height;
        lastScrollTop.current = element.scrollTop;
        anchor.current = null;
      }
      return;
    }
    const contentChanged =
      prevContentRef.current.history !== history ||
      prevContentRef.current.turns !== turns;
    prevContentRef.current = { history, turns };
    if (follow.current && !interacting.current) {
      syncToBottom();
      const frame = requestAnimationFrame(() => {
        if (follow.current && !anchor.current && !interacting.current) {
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
  }, [history, turns, ready, working, syncToBottom, updateHasUnread]);

  useEffect(() => {
    const observer = new ResizeObserver(() => {
      if (
        settled.current &&
        follow.current &&
        !anchor.current &&
        !interacting.current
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
    const recentUpwardIntent = Date.now() - lastUpwardIntentAt.current < 260;

    if (scrolledUp) {
      follow.current = false;
      updateAtBottom(false);
    } else if (nearBottom && !recentUpwardIntent) {
      if (!interacting.current || scrolledDown) {
        follow.current = true;
        updateAtBottom(true);
        updateHasUnread(false);
      }
    } else if (nearBottom && scrolledDown) {
      // User explicitly scrolled back down to the bottom
      lastUpwardIntentAt.current = 0;
      follow.current = true;
      updateAtBottom(true);
      updateHasUnread(false);
    }
    lastScrollTop.current = element.scrollTop;
  }

  const toBottom = useCallback(
    (smooth = false) => {
      follow.current = true;
      anchor.current = null;
      syncToBottom(smooth);
    },
    [syncToBottom],
  );

  const older = useCallback(async (load: () => Promise<void>) => {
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
  }, [updateAtBottom]);

  return { scroll, content, onScroll, toBottom, older, atBottom, hasUnread };
}
