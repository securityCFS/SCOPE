"use client";
import { useSyncExternalStore, type CSSProperties } from "react";

export type SidebarNavMode = "auto" | "compact" | "expanded";

export type LayoutPrefs = {
  sidebarWidth: number; // desktop px: 200..520
  mobileSidebarVw: number; // mobile vw %: 65..96
  sidebarNavMode: SidebarNavMode; // auto = compact on mobile, expanded on desktop
  sidebarHostsMaxH: number; // expanded host-pills max-height px: 64..360
  sidebarArchiveVh: number; // desktop max-height vh: 14..50
  conversationMaxWidth: number; // px: 680 | 780 | 960 | 1200 | 0 (full width)
  composerMaxHeight: number; // px: 120..360
  workbenchActivityWidth: number; // desktop px: 240..520
  drawerWidth: number; // desktop px: 480..1160
};

export const LAYOUT_PREFS_KEY = "scope:layout-prefs";
const LEGACY_SIDEBAR_WIDTH_KEY = "scope:sidebar-width";

export const DEFAULT_LAYOUT_PREFS: LayoutPrefs = {
  sidebarWidth: 270,
  mobileSidebarVw: 86,
  sidebarNavMode: "auto",
  sidebarHostsMaxH: 136,
  sidebarArchiveVh: 26,
  conversationMaxWidth: 780,
  composerMaxHeight: 190,
  workbenchActivityWidth: 304,
  drawerWidth: 820,
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizeLayoutPrefs(
  raw: Partial<LayoutPrefs> | null | undefined,
): LayoutPrefs {
  const input = raw || {};
  const navMode =
    input.sidebarNavMode === "compact" ||
    input.sidebarNavMode === "expanded" ||
    input.sidebarNavMode === "auto"
      ? input.sidebarNavMode
      : DEFAULT_LAYOUT_PREFS.sidebarNavMode;
  const rawConvWidth = Number(input.conversationMaxWidth);
  const conversationMaxWidth =
    rawConvWidth === 0
      ? 0
      : Number.isFinite(rawConvWidth) && rawConvWidth >= 560
        ? clamp(rawConvWidth, 560, 1400)
        : DEFAULT_LAYOUT_PREFS.conversationMaxWidth;

  return {
    sidebarWidth: Number.isFinite(Number(input.sidebarWidth))
      ? clamp(Number(input.sidebarWidth), 200, 520)
      : DEFAULT_LAYOUT_PREFS.sidebarWidth,
    mobileSidebarVw: Number.isFinite(Number(input.mobileSidebarVw))
      ? clamp(Number(input.mobileSidebarVw), 65, 96)
      : DEFAULT_LAYOUT_PREFS.mobileSidebarVw,
    sidebarNavMode: navMode,
    sidebarHostsMaxH: Number.isFinite(Number(input.sidebarHostsMaxH))
      ? clamp(Number(input.sidebarHostsMaxH), 64, 360)
      : DEFAULT_LAYOUT_PREFS.sidebarHostsMaxH,
    sidebarArchiveVh: Number.isFinite(Number(input.sidebarArchiveVh))
      ? clamp(Number(input.sidebarArchiveVh), 14, 50)
      : DEFAULT_LAYOUT_PREFS.sidebarArchiveVh,
    conversationMaxWidth,
    composerMaxHeight: Number.isFinite(Number(input.composerMaxHeight))
      ? clamp(Number(input.composerMaxHeight), 120, 360)
      : DEFAULT_LAYOUT_PREFS.composerMaxHeight,
    workbenchActivityWidth: Number.isFinite(Number(input.workbenchActivityWidth))
      ? clamp(Number(input.workbenchActivityWidth), 240, 520)
      : DEFAULT_LAYOUT_PREFS.workbenchActivityWidth,
    drawerWidth: Number.isFinite(Number(input.drawerWidth))
      ? clamp(Number(input.drawerWidth), 480, 1160)
      : DEFAULT_LAYOUT_PREFS.drawerWidth,
  };
}

let cachedPrefs: LayoutPrefs = DEFAULT_LAYOUT_PREFS;
let loadedFromStorage = false;
const listeners = new Set<() => void>();

function readInitialPrefs(): LayoutPrefs {
  if (typeof window === "undefined") return DEFAULT_LAYOUT_PREFS;
  if (loadedFromStorage) return cachedPrefs;
  loadedFromStorage = true;
  try {
    const raw = window.localStorage.getItem(LAYOUT_PREFS_KEY);
    if (raw) {
      cachedPrefs = normalizeLayoutPrefs(JSON.parse(raw) as Partial<LayoutPrefs>);
      return cachedPrefs;
    }
    const legacySidebar = Number(
      window.localStorage.getItem(LEGACY_SIDEBAR_WIDTH_KEY),
    );
    if (Number.isFinite(legacySidebar) && legacySidebar >= 200) {
      cachedPrefs = normalizeLayoutPrefs({ sidebarWidth: legacySidebar });
    }
  } catch {
    cachedPrefs = DEFAULT_LAYOUT_PREFS;
  }
  return cachedPrefs;
}

function emit() {
  for (const listener of listeners) listener();
}

export function getLayoutPrefs(): LayoutPrefs {
  return readInitialPrefs();
}

export function setLayoutPrefs(patch: Partial<LayoutPrefs>): LayoutPrefs {
  const next = normalizeLayoutPrefs({ ...readInitialPrefs(), ...patch });
  cachedPrefs = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(LAYOUT_PREFS_KEY, JSON.stringify(next));
      window.localStorage.setItem(
        LEGACY_SIDEBAR_WIDTH_KEY,
        String(next.sidebarWidth),
      );
    } catch {
      /* ignore unavailable storage */
    }
  }
  emit();
  return next;
}

export function resetLayoutPrefs(): LayoutPrefs {
  return setLayoutPrefs(DEFAULT_LAYOUT_PREFS);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window !== "undefined") {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== LAYOUT_PREFS_KEY) return;
      loadedFromStorage = false;
      readInitialPrefs();
      emit();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      listeners.delete(listener);
      window.removeEventListener("storage", onStorage);
    };
  }
  return () => {
    listeners.delete(listener);
  };
}

export function useLayoutPrefs() {
  const prefs = useSyncExternalStore(
    subscribe,
    getLayoutPrefs,
    () => DEFAULT_LAYOUT_PREFS,
  );
  return {
    prefs,
    update: setLayoutPrefs,
    reset: resetLayoutPrefs,
  };
}

export function layoutCssVars(prefs: LayoutPrefs): CSSProperties {
  return {
    "--sidebar-width": `${prefs.sidebarWidth}px`,
    "--mobile-sidebar-width": `${prefs.mobileSidebarVw}vw`,
    "--sidebar-hosts-max-h": `${prefs.sidebarHostsMaxH}px`,
    "--sidebar-archive-max-h": `${prefs.sidebarArchiveVh}vh`,
    "--conversation-max-width":
      prefs.conversationMaxWidth === 0
        ? "100%"
        : `${prefs.conversationMaxWidth}px`,
    "--composer-max-height": `${prefs.composerMaxHeight}px`,
    "--workbench-activity-width": `${prefs.workbenchActivityWidth}px`,
    "--drawer-width": `${prefs.drawerWidth}px`,
  } as CSSProperties;
}
