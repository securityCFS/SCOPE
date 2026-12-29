"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { bridgeUrl } from "@/features/workspace/shared";
import { readJsonResponse } from "@/lib/http-json";
import { useLocale } from "@/lib/i18n";

const dismissalKey = "scope-dismissed-update-version";

type Identity = { serverBootId?: string | null; distBuildId?: string | null };
type UpdateJob = {
  id: string;
  status: "running" | "restarting" | "failed";
  logs: string[];
  error?: string;
};
export type UpdateStatus = Identity & {
  packageName: string;
  currentVersion: string;
  latestVersion: string | null;
  checkedAt: string | null;
  updateAvailable: boolean;
  disabled: boolean;
  releaseUrl: string;
  upgradeCommand: string;
  npmCommand: string;
  canSelfRestart: boolean;
  canSelfUpgrade: boolean;
  installMode: "git-checkout" | "npm-global" | "standalone";
  serviceManager: "systemd-user" | "supervisor" | "standalone";
  job: UpdateJob | null;
  error: string | null;
};

async function request<T>(path: string, method = "GET", timeout = 10000) {
  const response = await fetch(bridgeUrl(path), {
    method, cache: "no-store", signal: AbortSignal.timeout(timeout),
    ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: "{}" } : {}),
  });
  const body = await readJsonResponse<T & { error?: string }>(response);
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

export function useUpdateStatus({ bridgeState, healthBootId, healthBuildId }: {
  bridgeState?: string;
  healthBootId?: string | null;
  healthBuildId?: string | null;
} = {}) {
  const { tr } = useLocale();
  const initial = useRef<Identity>({});
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [webSyncNeeded, setWebSyncNeeded] = useState(false);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [phase, setPhase] = useState<"idle" | "starting" | "waiting" | "syncing">("idle");
  const [beforeRestart, setBeforeRestart] = useState("");
  const sequence = useRef(0);

  const observe = useCallback(({ serverBootId, distBuildId }: Identity) => {
    if (serverBootId) initial.current.serverBootId ??= serverBootId;
    if (distBuildId) initial.current.distBuildId ??= distBuildId;
    if ((serverBootId && initial.current.serverBootId !== serverBootId) ||
        (distBuildId && initial.current.distBuildId !== distBuildId)) setWebSyncNeeded(true);
  }, []);

  useEffect(() => {
    observe({ serverBootId: healthBootId, distBuildId: healthBuildId });
  }, [observe, healthBootId, healthBuildId]);

  useEffect(() => {
    function readDismissal() {
      try { setDismissedVersion(localStorage.getItem(dismissalKey)); } catch { /* Private browsing */ }
    }
    readDismissal();
    window.addEventListener("storage", readDismissal);
    return () => window.removeEventListener("storage", readDismissal);
  }, []);

  const refresh = useCallback(async (force = false) => {
    const id = ++sequence.current;
    if (force) setActionError("");
    setChecking(true);
    try {
      const next = await request<UpdateStatus>(force ? "/api/updates/check" : "/api/updates/status", force ? "POST" : "GET");
      if (id !== sequence.current) return;
      observe(next);
      setStatus(next);
      setError("");
    } catch (reason) {
      if (id === sequence.current) setError(String(reason));
    } finally {
      if (id === sequence.current) setChecking(false);
    }
  }, [observe]);

  const jobActive = status?.job?.status === "running" || status?.job?.status === "restarting";
  const invalidateRefresh = useCallback(() => { sequence.current++; }, []);
  useEffect(() => {
    if (phase !== "idle") return;
    const first = window.setTimeout(() => void refresh(), 0);
    const timer = window.setInterval(() => void refresh(), jobActive ? 1500 : 30 * 60_000);
    return () => {
      invalidateRefresh();
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [refresh, invalidateRefresh, bridgeState, phase, jobActive]);

  async function start(action: "apply" | "restart") {
    if (phase !== "idle" || !status?.serverBootId) return;
    setPhase("starting");
    setChecking(false);
    setError("");
    setActionError("");
    try {
      const result = await request<Identity & { status?: UpdateStatus; job: UpdateJob }>(`/api/updates/${action}`, "POST");
      setBeforeRestart(result.serverBootId || result.status?.serverBootId || status.serverBootId);
      setStatus(result.status || { ...status, job: result.job });
      setPhase("waiting");
    } catch (reason) {
      setActionError(String(reason));
      setPhase("idle");
    }
  }

  const timedOut = tr("等待服务重启超时，请检查服务状态。", "Restart timed out. Check the service status.");
  useEffect(() => {
    if (phase !== "waiting") return;
    let stopped = false;
    let polling = false;
    async function poll() {
      if (polling || stopped) return;
      polling = true;
      const [next, health] = await Promise.all([
        request<UpdateStatus>("/api/updates/status", "GET", 1400).catch(() => null),
        request<Identity & { ok: boolean }>("/api/health", "GET", 1400).catch(() => null),
      ]);
      polling = false;
      if (stopped) return;
      if (next) {
        setStatus(next);
        observe(next);
      }
      if (health?.ok) observe(health);
      const boot = health?.serverBootId || next?.serverBootId;
      if (health?.ok && boot && boot !== beforeRestart) setPhase("syncing");
      else if (next?.job?.status === "failed") setPhase("idle");
    }
    const timer = window.setInterval(poll, 1500);
    const deadline = window.setTimeout(() => {
      setPhase("idle");
      setActionError(timedOut);
    }, 5 * 60_000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.clearTimeout(deadline);
    };
  }, [phase, beforeRestart, observe, timedOut]);

  useEffect(() => {
    if (phase !== "syncing") return;
    const timer = window.setTimeout(() => window.location.reload(), 800);
    return () => window.clearTimeout(timer);
  }, [phase]);

  function dismissVersion(version: string) {
    setDismissedVersion(version);
    try { localStorage.setItem(dismissalKey, version); } catch { /* Keep session state. */ }
  }

  return {
    status, checking, phase, error: actionError || error, webSyncNeeded, dismissedVersion,
    updateAvailable: Boolean(status?.updateAvailable && status.latestVersion !== dismissedVersion),
    busy: phase !== "idle" || jobActive,
    checkNow: () => refresh(true), triggerUpgrade: () => start("apply"),
    triggerRestart: () => start("restart"), reloadWeb: () => window.location.reload(), dismissVersion,
  };
}

export type UpdateController = ReturnType<typeof useUpdateStatus>;
