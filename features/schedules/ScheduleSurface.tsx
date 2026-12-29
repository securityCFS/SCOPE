"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Plus,
  RefreshCw,
} from "lucide-react";
import type { Host as HostSnapshot } from "@/features/workspace/types";
import type { ProjectEntry as ProjectGroup } from "@/components/project-sidebar";
import { useLocale, type Locale } from "@/lib/i18n";
import { hostLabel } from "@/lib/execution-host";
import { ScheduleEditorModal } from "./ScheduleEditorModal";
import { recentRuns, useSchedules } from "./use-schedules";
import type {
  CalendarUpcomingEvent,
  ScheduleCategory,
  ScheduleItem,
  ScheduleRun,
} from "./types";
import "./schedules.css";

export interface ScheduleSurfaceProps {
  hosts: HostSnapshot[];
  projects?: ProjectGroup[];
  defaultHost?: string;
  defaultCwd?: string;
  onOpenSession?: (
    host: string,
    sessionId: string,
    sessionKey?: string | null,
  ) => void;
}

type View = "month" | "week" | "timeline";
type Entry = CalendarUpcomingEvent | ScheduleRun;
type SessionHandler = ScheduleSurfaceProps["onOpenSession"];
const categories = ["scheduled", "autonomous", "maintenance"] as const;

function dayKey(date: Date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}
function shift(date: Date, days: number) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}
function monday(date: Date) {
  return shift(date, -((date.getDay() + 6) % 7));
}
function range(date: Date, view: View) {
  const first = new Date(date.getFullYear(), date.getMonth(), 1);
  const next = new Date(date.getFullYear(), date.getMonth() + 1, 1);
  const start =
    view === "week" ? monday(date) : view === "month" ? monday(first) : first;
  const end =
    view === "week"
      ? shift(start, 7)
      : view === "month"
        ? shift(monday(shift(next, -1)), 7)
        : next;
  const days: Date[] = [];
  for (let d = start; d < end; d = shift(d, 1)) days.push(d);
  return { start: start.getTime(), end: end.getTime() - 1, days };
}
function at(entry: Entry) {
  return "at" in entry ? entry.at : entry.startedAt;
}
function entryKey(entry: Entry) {
  return "at" in entry ? entry.scheduleId + ":" + entry.at : entry.id;
}
function title(entry: Entry) {
  return "at" in entry ? entry.title : entry.scheduleTitle;
}
function format(time: string, locale: Locale, withDate = false) {
  return new Date(time).toLocaleString(locale, {
    ...(withDate ? { month: "short", day: "numeric" } : {}),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

function Category({ category }: { category: ScheduleCategory }) {
  const { tr } = useLocale();
  return (
    <span className="sch-category" data-category={category}>
      <i />
      {
        {
          scheduled: tr("预定", "Scheduled"),
          autonomous: tr("自主", "Autonomous"),
          maintenance: tr("维护", "Maintenance"),
        }[category]
      }
    </span>
  );
}

function Status({ value }: { value: Entry["status"] }) {
  const { tr } = useLocale();
  return (
    <span className="sch-badge" data-status={value}>
      {
        {
          active: tr("运行中", "Active"),
          paused: tr("已暂停", "Paused"),
          completed: tr("已完成", "Completed"),
          error: tr("异常", "Error"),
          running: tr("执行中", "Running"),
          launched: tr("已启动", "Launched"),
          failed: tr("失败", "Failed"),
          skipped: tr("已跳过", "Skipped"),
        }[value]
      }
    </span>
  );
}

function EventCard({
  entry,
  inspect,
  open,
  compact = false,
  withDate = false,
}: {
  entry: Entry;
  inspect?: () => void;
  open?: SessionHandler;
  compact?: boolean;
  withDate?: boolean;
}) {
  const { locale, tr } = useLocale();
  const run = "startedAt" in entry ? entry : null;
  const content = (
    <>
      <div className="sch-row">
        <time dateTime={at(entry)}>{format(at(entry), locale, withDate)}</time>
        <strong>{title(entry)}</strong>
        <Category category={entry.category} />
        <Status value={entry.status} />
        {!compact && (
          <span className="sch-badge">
            {run
              ? {
                  timer: tr("定时", "Timer"),
                  manual: tr("手动", "Manual"),
                  mcp: "Agent MCP",
                }[run.trigger]
              : tr("即将执行", "Upcoming")}
          </span>
        )}
      </div>
      <div className="sch-muted">
        {entry.provider} · {hostLabel(entry.host, locale)}
      </div>
    </>
  );
  return (
    <article
      className="sch-event"
      data-category={entry.category}
      data-upcoming={!run}
    >
      {inspect ? (
        <button className="sch-inspect" onClick={inspect}>
          {content}
        </button>
      ) : (
        content
      )}
      {!compact && run && (
        <>
          {run.summary && <p>{run.summary}</p>}
          {run.error && <p className="sch-error">{run.error}</p>}
          {open && (run.sessionId || run.sessionKey) && (
            <button
              onClick={() =>
                open(run.host, run.sessionId || "", run.sessionKey)
              }
            >
              <ExternalLink size={13} />
              {tr("打开会话", "Open session")}
            </button>
          )}
        </>
      )}
    </article>
  );
}

function Recent({ id, open }: { id: string; open?: SessionHandler }) {
  const { tr } = useLocale();
  const [runs, setRuns] = useState<ScheduleRun[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    recentRuns(id, controller.signal)
      .then((data) => setRuns(data.runs))
      .catch((err) => {
        if (!controller.signal.aborted) setError(String(err));
      });
    return () => controller.abort();
  }, [id]);
  if (error) return <p className="sch-error">{error}</p>;
  if (!runs) return <p>{tr("加载中…", "Loading…")}</p>;
  return runs.length ? (
    runs.map((run) => (
      <EventCard key={run.id} entry={run} open={open} withDate />
    ))
  ) : (
    <p>{tr("暂无记录", "No runs yet")}</p>
  );
}

function ScheduleCard({
  item,
  client,
  edit,
  open,
}: {
  item: ScheduleItem;
  client: ReturnType<typeof useSchedules>;
  edit: () => void;
  open?: SessionHandler;
}) {
  const { tr, locale } = useLocale();
  const [expanded, setExpanded] = useState(false);
  const { stats, target, guardrails } = item;
  const paused = item.status === "paused";
  const trigger =
    item.scheduleType === "cron"
      ? item.cronExpr
      : item.scheduleType === "once"
        ? tr("一次性", "Once")
        : tr(
            "每 " + item.intervalMinutes + " 分钟",
            "Every " + item.intervalMinutes + " min",
          );
  return (
    <article className="sch-card">
      <div className="sch-row">
        <strong>{item.title}</strong>
        <Category category={item.category} />
        <Status value={item.status} />
      </div>
      <div title={item.timezone}>
        {trigger} ·{" "}
        {stats.nextRunAt
          ? tr("下次 ", "Next ") + format(stats.nextRunAt, locale, true)
          : tr("无后续执行", "No next run")}
      </div>
      <div className="sch-muted" title={target.cwd}>
        {hostLabel(target.host, locale)} · {target.provider} ·{" "}
        {target.cwd.split(/[\\/]/).filter(Boolean).pop() || target.cwd}
      </div>
      <span className="sch-badge">
        {tr("今日", "Today")} {stats.runsToday}/
        {guardrails.maxRunsPerDay || "∞"} {tr("次", "runs")}
      </span>
      {stats.lastError && <div className="sch-error">{stats.lastError}</div>}
      <div className="sch-row">
        <button
          disabled={client.busy}
          onClick={() => client.act(item.id, "run")}
        >
          {tr("立即运行", "Run now")}
        </button>
        <button
          disabled={client.busy}
          onClick={() => client.act(item.id, paused ? "resume" : "pause")}
        >
          {paused ? tr("恢复", "Resume") : tr("暂停", "Pause")}
        </button>
        <button disabled={client.busy} onClick={edit}>
          {tr("编辑", "Edit")}
        </button>
        <button
          className="sch-error"
          disabled={client.busy}
          onClick={() => {
            if (
              window.confirm(
                tr(
                  "删除日程「" + item.title + "」？",
                  "Delete “" + item.title + "”?",
                ),
              )
            )
              void client.act(item.id, "delete");
          }}
        >
          {tr("删除", "Delete")}
        </button>
      </div>
      <details onToggle={(e) => setExpanded(e.currentTarget.open)}>
        <summary>
          {tr("最近执行", "Recent runs")} · {stats.totalRuns}
        </summary>
        {expanded && <Recent key={client.version} id={item.id} open={open} />}
      </details>
    </article>
  );
}

export function ScheduleSurface(props: ScheduleSurfaceProps) {
  const { tr, locale } = useLocale();
  const [view, setView] = useState<View>("month");
  const [category, setCategory] = useState<ScheduleCategory | "">("");
  const [status, setStatus] = useState("");
  const [anchor, setAnchor] = useState(() => new Date());
  const [selected, setSelected] = useState(anchor);
  const [editor, setEditor] = useState<{ item?: ScheduleItem; day?: string }>();
  const inspector = useRef<HTMLElement>(null);
  const { start, end, days } = range(anchor, view);
  const client = useSchedules(start, end, category, status);
  const { summary, calendar, loading } = client;
  const entries = useMemo(() => {
    const byDay = new Map<string, Entry[]>();
    const upcoming = [...(calendar?.events ?? [])].sort(
      (a, b) => Date.parse(a.at) - Date.parse(b.at),
    );
    const history = [...(calendar?.runs ?? [])].sort(
      (a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt),
    );
    for (const entry of [...upcoming, ...history].sort(
      (a, b) => Date.parse(at(a)) - Date.parse(at(b)),
    )) {
      const key = dayKey(new Date(at(entry)));
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key)!.push(entry);
    }
    return { byDay, upcoming, history };
  }, [calendar]);

  function navigate(date: Date) {
    setAnchor(date);
    setSelected(date);
  }
  function step(direction: number) {
    navigate(
      view === "week"
        ? shift(anchor, direction * 7)
        : new Date(anchor.getFullYear(), anchor.getMonth() + direction, 1),
    );
  }
  function inspect(day: Date) {
    setSelected(day);
    inspector.current
      ?.querySelector("h3")
      ?.scrollIntoView({ block: "nearest" });
    if (inspector.current) inspector.current.scrollTop = 0;
  }

  const today = dayKey(new Date());
  const views = {
    month: tr("月视图", "Month"),
    week: tr("周视图", "Week"),
    timeline: tr("时间线", "Timeline"),
  };
  const caption =
    view === "week"
      ? new Intl.DateTimeFormat(locale, {
          year: "numeric",
          month: "short",
          day: "numeric",
        }).formatRange(start, end)
      : anchor.toLocaleDateString(locale, { year: "numeric", month: "long" });
  const selectedEntries = entries.byDay.get(dayKey(selected)) || [];
  const empty = (
    <p className="sch-muted">
      {loading ? tr("加载中…", "Loading…") : tr("暂无记录", "No entries")}
    </p>
  );
  const open = props.onOpenSession;
  const telemetry = [
    [tr("运行中", "Active"), summary?.active],
    [tr("今日执行", "Runs today"), summary?.runsToday],
    [tr("自主", "Autonomous") + " · MCP", summary?.byCategory.autonomous],
    [tr("已暂停", "Paused"), summary?.paused],
  ];
  return (
    <section className="sch-surface">
      <header className="sch-toolbar">
        <div className="sch-row">
          <h2>{caption}</h2>
          <div className="sch-row">
            <button
              aria-label={tr("上一页", "Previous")}
              onClick={() => step(-1)}
            >
              <ChevronLeft size={15} />
            </button>
            <button onClick={() => navigate(new Date())}>
              {tr("今天", "Today")}
            </button>
            <button aria-label={tr("下一页", "Next")} onClick={() => step(1)}>
              <ChevronRight size={15} />
            </button>
          </div>
          <div className="sch-segments sch-end">
            {(Object.keys(views) as View[]).map((key) => (
              <button
                key={key}
                aria-pressed={view === key}
                onClick={() => {
                  setAnchor(selected);
                  setView(key);
                }}
              >
                {views[key]}
              </button>
            ))}
          </div>
          <button
            disabled={loading}
            aria-label={tr("刷新", "Refresh")}
            onClick={client.refresh}
          >
            <RefreshCw size={15} />
          </button>
          <button
            className="sch-primary"
            disabled={client.busy}
            onClick={() => setEditor({})}
          >
            <Plus size={15} />
            {tr("新建日程", "New schedule")}
          </button>
        </div>
        <div className="sch-row sch-filters">
          <button aria-pressed={!category} onClick={() => setCategory("")}>
            {tr("全部", "All")} <b>{summary?.total ?? "–"}</b>
          </button>
          {categories.map((c) => (
            <button
              key={c}
              aria-pressed={category === c}
              onClick={() => setCategory(c)}
            >
              <Category category={c} /> <b>{summary?.byCategory[c] ?? "–"}</b>
            </button>
          ))}
          <select
            aria-label={tr("状态", "Status")}
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">{tr("全部状态", "All statuses")}</option>
            <option value="active">{tr("运行中", "Active")}</option>
            <option value="paused">{tr("已暂停", "Paused")}</option>
          </select>
          <span className="sch-end sch-muted">
            {Intl.DateTimeFormat().resolvedOptions().timeZone}
          </span>
        </div>
        <div className="sch-row sch-stats">
          {telemetry.map(([label, count]) => (
            <span key={label}>
              {label} <b>{count ?? "–"}</b>
            </span>
          ))}
        </div>
        {client.error && (
          <div role="alert" className="sch-error">
            {client.error}
          </div>
        )}
      </header>
      <div className="sch-layout">
        <div className="sch-main" aria-busy={loading}>
          {view === "timeline" ? (
            <div className="sch-timeline">
              {(["upcoming", "history"] as const).map((key) => (
                <section key={key}>
                  <h3>
                    {key === "upcoming"
                      ? tr("即将执行", "Upcoming")
                      : tr("执行历史", "Run history")}{" "}
                    · {entries[key].length}
                  </h3>
                  {entries[key].length
                    ? entries[key].map((entry) => (
                        <EventCard
                          key={entryKey(entry)}
                          entry={entry}
                          open={open}
                          withDate
                        />
                      ))
                    : empty}
                </section>
              ))}
            </div>
          ) : (
            <div className={"sch-grid sch-" + view}>
              {days.map((date) => {
                const day = dayKey(date);
                const list = entries.byDay.get(day) ?? [];
                const dateLabel = date.toLocaleDateString(locale, {
                  dateStyle: "full",
                });
                return (
                  <div
                    key={day}
                    className="sch-cell"
                    data-selected={day === dayKey(selected)}
                    data-outside={
                      view === "month" && date.getMonth() !== anchor.getMonth()
                    }
                  >
                    <button
                      className="sch-day"
                      aria-label={dateLabel}
                      aria-pressed={day === dayKey(selected)}
                      onClick={() => inspect(date)}
                    >
                      <span aria-current={day === today ? "date" : undefined}>
                        {date.getDate()}
                      </span>
                    </button>
                    <button
                      className="sch-add"
                      disabled={client.busy}
                      aria-label={
                        tr("新建日程", "New schedule") + " · " + dateLabel
                      }
                      onClick={() => setEditor({ day })}
                    >
                      <Plus size={13} />
                    </button>
                    {view === "month" ? (
                      <div className="sch-chips">
                        {list.slice(0, 3).map((entry) => (
                          <div
                            key={entryKey(entry)}
                            className="sch-chip"
                            data-category={entry.category}
                            data-upcoming={"at" in entry}
                            data-status={entry.status}
                            title={title(entry)}
                          >
                            <i />
                            {format(at(entry), locale)} {title(entry)}
                          </div>
                        ))}
                        {list.length > 3 && (
                          <span className="sch-badge">+{list.length - 3}</span>
                        )}
                      </div>
                    ) : (
                      list.map((entry) => (
                        <EventCard
                          key={entryKey(entry)}
                          entry={entry}
                          compact
                          inspect={() => inspect(date)}
                        />
                      ))
                    )}
                  </div>
                );
              })}
              {days.slice(0, 7).map((d) => (
                <div key={"weekday-" + dayKey(d)} className="sch-weekday">
                  {d.toLocaleDateString(locale, { weekday: "short" })}
                </div>
              ))}
            </div>
          )}
        </div>
        <aside className="sch-inspector" ref={inspector}>
          {view !== "timeline" && (
            <section>
              <h3>
                {selected.toLocaleDateString(locale, {
                  month: "long",
                  day: "numeric",
                  weekday: "short",
                })}{" "}
                · {selectedEntries.length}
              </h3>
              {selectedEntries.length
                ? selectedEntries.map((entry) => (
                    <EventCard
                      key={entryKey(entry)}
                      entry={entry}
                      open={open}
                    />
                  ))
                : empty}
            </section>
          )}
          <section>
            <h3>
              {tr("日程", "Schedules")} · {client.schedules.length}
            </h3>
            {client.schedules.length
              ? client.schedules.map((item) => (
                  <ScheduleCard
                    key={item.id}
                    item={item}
                    client={client}
                    open={open}
                    edit={() => setEditor({ item })}
                  />
                ))
              : empty}
          </section>
          <footer>
            {tr(
              "对话中的 Agent 也可通过 MCP 创建和管理日程。",
              "Agents can also manage schedules in conversation using MCP.",
            )}{" "}
            <code>schedule_create</code> · <code>schedule_list</code>
          </footer>
        </aside>
      </div>
      {editor && (
        <ScheduleEditorModal
          {...props}
          {...editor}
          busy={client.busy}
          onSave={client.save}
          onClose={() => setEditor(undefined)}
        />
      )}
    </section>
  );
}

export default ScheduleSurface;
