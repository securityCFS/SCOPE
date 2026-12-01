"use client";
import { useEffect, useState } from "react";
import { bridgeUrl } from "@/features/workspace/shared";
import { readJsonResponse } from "@/lib/http-json";
import type { PluginSlotsResponse } from "./types";

const EMPTY_SLOTS: PluginSlotsResponse = {
  protocolVersion: 3,
  newSession: [],
  conversationPanels: [],
  topbarPanels: [],
};

export const PLUGINS_CHANGED_EVENT = "scope:plugins-changed";

export function notifyPluginsChanged() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PLUGINS_CHANGED_EVENT));
  }
}

export function usePluginSlots(): PluginSlotsResponse {
  const [slots, setSlots] = useState<PluginSlotsResponse>(EMPTY_SLOTS);
  const [seq, setSeq] = useState(0);

  useEffect(() => {
    const onChanged = () => setSeq((v) => v + 1);
    window.addEventListener(PLUGINS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(PLUGINS_CHANGED_EVENT, onChanged);
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    fetch(bridgeUrl("/api/plugins/slots"), {
      signal: abort.signal,
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) return;
        const data = await readJsonResponse<PluginSlotsResponse>(res);
        if (!abort.signal.aborted && data && typeof data === "object") {
          setSlots({
            protocolVersion: data.protocolVersion || 3,
            newSession: Array.isArray(data.newSession) ? data.newSession : [],
            conversationPanels: Array.isArray(data.conversationPanels)
              ? data.conversationPanels
              : [],
            topbarPanels: Array.isArray(data.topbarPanels)
              ? data.topbarPanels
              : [],
          });
        }
      })
      .catch(() => {});
    return () => abort.abort();
  }, [seq]);

  return slots;
}
