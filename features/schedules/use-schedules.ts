"use client";

import { useEffect, useRef, useState } from "react";
import { bridgeUrl } from "@/features/workspace/shared";
import { readJsonResponse } from "@/lib/http-json";
import type {
  CalendarUpcomingEvent,
  CronPreview,
  ScheduleCreateInput,
  ScheduleItem,
  ScheduleRun,
  ScheduleSummary,
} from "./types";

interface ScheduleList {
  schedules: ScheduleItem[];
  summary: ScheduleSummary;
}

interface CalendarData {
  events: CalendarUpcomingEvent[];
  runs: ScheduleRun[];
}

async function request<T>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
) {
  const response = await fetch(bridgeUrl("/api/schedules" + path), {
    method,
    signal,
    cache: "no-store",
    ...(body !== undefined && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  const data = await readJsonResponse<T & { error?: string }>(response);
  if (!response.ok)
    throw new Error(
      data?.error || response.statusText || String(response.status),
    );
  return data;
}

export function previewCron(
  cronExpr: string,
  timezone: string,
  locale: string,
  signal: AbortSignal,
) {
  return request<CronPreview>(
    "/preview-cron",
    "POST",
    { cronExpr, timezone, locale, count: 4 },
    signal,
  );
}

export function recentRuns(scheduleId: string, signal: AbortSignal) {
  return request<{ runs: ScheduleRun[] }>(
    "/runs?" + new URLSearchParams({ scheduleId, limit: "5" }),
    "GET",
    undefined,
    signal,
  );
}

export type ScheduleAction = "pause" | "resume" | "run" | "delete";

export function useSchedules(
  start: number,
  end: number,
  category: string,
  status: string,
) {
  const [version, setVersion] = useState(0);
  const [list, setList] = useState<ScheduleList>();
  const [calendar, setCalendar] = useState<CalendarData & { query: string }>();
  const [errorState, setErrorState] = useState<{ key: string; text: string }>({
    key: "",
    text: "",
  });
  const [settledKey, setSettledKey] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const query = new URLSearchParams({
    start: String(start),
    end: String(end),
    category,
    status,
  }).toString();
  const requestKey = `${query}::${version}`;
  const loading = settledKey !== requestKey;
  const error = errorState.key === requestKey ? errorState.text : "";
  const setError = (text: string) => setErrorState({ key: requestKey, text });

  function refresh() {
    setVersion((v) => v + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    // Keep the global counts stable while switching chips.
    Promise.all([
      request<ScheduleList>("", "GET", undefined, signal),
      request<CalendarData>("/calendar?" + query, "GET", undefined, signal),
    ])
      .then(([result, data]) => {
        if (signal.aborted) return;
        setList(result);
        setCalendar({ ...data, query });
        setErrorState({ key: requestKey, text: "" });
      })
      .catch((err) => {
        if (!signal.aborted) {
          setErrorState({ key: requestKey, text: String(err) });
        }
      })
      .finally(() => {
        if (!signal.aborted) setSettledKey(requestKey);
      });
    return () => controller.abort();
  }, [query, requestKey]);

  async function mutate(path: string, method: string, input?: unknown) {
    if (submitting.current) return false;
    submitting.current = true;
    setBusy(true);
    try {
      await request(path, method, input);
      refresh();
      return true;
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function save(input: ScheduleCreateInput, id?: string) {
    return mutate(
      id ? "/" + encodeURIComponent(id) : "",
      id ? "PATCH" : "POST",
      input,
    );
  }

  async function act(id: string, action: ScheduleAction) {
    const path = "/" + encodeURIComponent(id);
    try {
      if (action === "delete") await mutate(path, "DELETE");
      else
        await mutate(
          path + "/" + action,
          "POST",
          action === "run" ? { trigger: "manual" } : undefined,
        );
    } catch (err) {
      setError(String(err));
    }
  }

  return {
    summary: list?.summary,
    schedules:
      list?.schedules.filter(
        (s) =>
          (!category || s.category === category) &&
          (!status || s.status === status),
      ) ?? [],
    calendar: calendar?.query === query ? calendar : undefined,
    version,
    busy,
    loading,
    error,
    refresh,
    save,
    act,
  };
}
