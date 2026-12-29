"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { hostLabel, LOCAL_HOST } from "@/lib/execution-host";
import { useLocale } from "@/lib/i18n";
import type { ScheduleSurfaceProps } from "./ScheduleSurface";
import type {
  CronPreview,
  ScheduleCategory,
  ScheduleCreateInput,
  ScheduleItem,
  ScheduleTarget,
  ScheduleType,
} from "./types";
import { previewCron } from "./use-schedules";

type CronPreviewResult = CronPreview & { zone: string; cron: string };

interface EditorProps extends ScheduleSurfaceProps {
  item?: ScheduleItem;
  day?: string;
  busy: boolean;
  onClose: () => void;
  onSave: (input: ScheduleCreateInput, id?: string) => Promise<boolean>;
}

function wallTime(date: Date, timeZone: string) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(date)
    .replace(" ", "T");
}

// datetime-local has no offset. Resolve the selected zone's offset on the
// requested day, then round-trip to reject a nonexistent time in a DST gap.
function instant(value: string, zone: string) {
  const wall = Date.parse(value + "Z");
  let timestamp = wall;
  for (let n = 0; n < 3; n++) {
    const rendered = wallTime(new Date(timestamp), zone);
    if (rendered === value) return new Date(timestamp).toISOString();
    timestamp += wall - Date.parse(rendered + "Z");
  }
  return null;
}

export function ScheduleEditorModal({
  hosts,
  projects = [],
  defaultHost,
  defaultCwd,
  item,
  day,
  busy,
  onClose,
  onSave,
}: EditorProps) {
  const { tr, locale } = useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const localZone =
    Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
  const [zone, setZone] = useState(item?.timezone || localZone);
  const [type, setType] = useState<ScheduleType>(
    item?.scheduleType ?? (day ? "once" : "cron"),
  );
  const [cron, setCron] = useState(item?.cronExpr || "0 9 * * *");
  const [once, setOnce] = useState(() =>
    item?.runAt
      ? wallTime(new Date(item.runAt), zone)
      : day
        ? day + "T09:00"
        : wallTime(new Date(Date.now() + 3600000), zone),
  );
  const [minutes, setMinutes] = useState(String(item?.intervalMinutes ?? 60));
  const [host, setHost] = useState(
    item?.target.host || defaultHost || LOCAL_HOST,
  );
  const [cwd, setCwd] = useState(
    item?.target.cwd ||
      defaultCwd ||
      hosts.find((h) => h.alias === host)?.defaultCwd ||
      "",
  );
  const [provider, setProvider] = useState<ScheduleTarget["provider"]>(
    item?.target.provider ?? "codex",
  );
  const [result, setPreview] = useState<CronPreviewResult>();
  const preview =
    result?.zone === zone && result.cron === cron ? result : undefined;
  const [error, setError] = useState("");

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);

  useEffect(() => {
    if (type !== "cron") return;
    const controller = new AbortController();
    setPreview(undefined);
    const timeout = window.setTimeout(async () => {
      try {
        const result = await previewCron(
          cron.trim(),
          zone.trim(),
          locale,
          controller.signal,
        );
        if (!controller.signal.aborted) setPreview({ ...result, zone, cron });
      } catch (err) {
        if (!controller.signal.aborted)
          setPreview({ zone, cron, valid: false, error: String(err) });
      }
    }, 350);
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [type, cron, zone, locale]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const field = (name: string) => String(form.get(name) ?? "").trim();
    const timezone = zone.trim();
    if (!field("title") || !field("prompt") || !cwd.trim())
      return setError(
        tr(
          "请填写标题、工作目录和提示词。",
          "Enter a title, working directory and prompt.",
        ),
      );
    let runAt = null;
    try {
      new Intl.DateTimeFormat(locale, { timeZone: timezone });
      if (type === "once") {
        runAt =
          item?.runAt &&
          item.timezone === timezone &&
          wallTime(new Date(item.runAt), timezone) === once
            ? item.runAt
            : instant(once, timezone);
        if (!runAt)
          return setError(
            tr(
              "该时间在所选时区不存在。",
              "This time does not exist in the selected time zone.",
            ),
          );
      }
    } catch {
      return setError(
        tr("请检查时区和日期。", "Check the time zone and date."),
      );
    }
    setError("");
    try {
      const saved = await onSave(
        {
          title: field("title"),
          description: field("description"),
          category: field("category") as ScheduleCategory,
          timezone,
          scheduleType: type,
          runAt,
          cronExpr: type === "cron" ? cron.trim() : null,
          intervalMinutes: type === "interval" ? Number(minutes) : null,
          target: {
            ...(item?.target.provider === provider && item.target.host === host
              ? item.target
              : {}),
            host,
            cwd: cwd.trim(),
            provider,
            prompt: field("prompt"),
            model: field("model"),
            effort: field("effort"),
          },
          guardrails: {
            ...item?.guardrails,
            maxRunsPerDay: Number(field("budget")),
            overlapPolicy: field("overlap") === "allow" ? "allow" : "skip",
          },
        },
        item?.id,
      );
      if (saved) onClose();
    } catch (err) {
      setError(String(err));
    }
  }

  const presets = [
    ["0 9 * * *", tr("每天 09:00", "Daily 09:00")],
    ["0 9 * * 1-5", tr("工作日 09:00", "Weekdays 09:00")],
    ["0 * * * *", tr("每小时", "Hourly")],
    ["0 23 * * *", tr("每晚 23:00", "Nightly 23:00")],
    ["0 10 * * 1", tr("每周一 10:00", "Mondays 10:00")],
  ];
  const triggers = {
    cron: tr("Cron 周期", "Cron"),
    once: tr("一次性定时", "Once"),
    interval: tr("固定间隔", "Interval"),
  };

  return (
    <dialog
      className="sch-dialog"
      ref={dialog}
      aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (!busy && event.target === event.currentTarget) onClose();
      }}
    >
      <form onSubmit={submit}>
        <header className="sch-row">
          <h2 id={id}>
            {item
              ? tr("编辑日程", "Edit schedule")
              : tr("新建日程", "New schedule")}
          </h2>
          <button
            type="button"
            className="sch-end"
            disabled={busy}
            aria-label={tr("关闭", "Close")}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </header>
        <div className="sch-fields">
          <label>
            {tr("标题", "Title")}
            <input required name="title" defaultValue={item?.title} />
          </label>
          <label>
            {tr("分类", "Category")}
            <select
              name="category"
              defaultValue={item?.category ?? "scheduled"}
            >
              <option value="scheduled">{tr("预定", "Scheduled")}</option>
              <option value="autonomous">{tr("自主", "Autonomous")}</option>
              <option value="maintenance">{tr("维护", "Maintenance")}</option>
            </select>
          </label>
          <label className="sch-full">
            {tr("描述（可选）", "Description (optional)")}
            <input name="description" defaultValue={item?.description} />
          </label>
          <h3 className="sch-full">{tr("触发方式", "Trigger")}</h3>
          <div className="sch-segments sch-full">
            {(Object.keys(triggers) as ScheduleType[]).map((key) => (
              <button
                key={key}
                type="button"
                aria-pressed={type === key}
                onClick={() => setType(key)}
              >
                {triggers[key]}
              </button>
            ))}
          </div>
          {type === "cron" ? (
            <label>
              Cron
              <input
                required
                value={cron}
                onChange={(e) => setCron(e.target.value)}
              />
            </label>
          ) : type === "once" ? (
            <label>
              {tr("执行时间", "Run at")}
              <input
                required
                type="datetime-local"
                value={once}
                onChange={(e) => setOnce(e.target.value)}
              />
            </label>
          ) : (
            <label>
              {tr("间隔（分钟）", "Interval (minutes)")}
              <input
                required
                type="number"
                min="1"
                value={minutes}
                onChange={(e) => setMinutes(e.target.value)}
              />
            </label>
          )}
          <label>
            {tr("时区", "Time zone")}
            <input
              required
              list={id + "-zones"}
              value={zone}
              onChange={(e) => setZone(e.target.value)}
            />
          </label>
          <datalist id={id + "-zones"}>
            {[
              ...new Set([
                localZone,
                "Asia/Shanghai",
                "UTC",
                "Asia/Tokyo",
                "Europe/London",
                "America/New_York",
                "America/Los_Angeles",
              ]),
            ].map((z) => (
              <option key={z} value={z} />
            ))}
          </datalist>
          {type === "cron" && (
            <>
              <div className="sch-row sch-full">
                {presets.map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={cron === value}
                    onClick={() => setCron(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="sch-preview sch-full" aria-live="polite">
                {!preview ? (
                  tr("正在预览…", "Previewing…")
                ) : !preview.valid ? (
                  <span className="sch-error">
                    {preview.error || tr("无效表达式", "Invalid expression")}
                  </span>
                ) : (
                  <>
                    {preview.description || preview.normalized}
                    <div className="sch-row">
                      {preview.nextRuns?.map((time) => (
                        <time key={time} dateTime={time}>
                          {wallTime(new Date(time), zone.trim()).replace(
                            "T",
                            " ",
                          )}
                        </time>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </>
          )}
          {type === "interval" && (
            <div className="sch-row sch-full">
              {[5, 15, 30, 60, 360].map((n) => (
                <button
                  type="button"
                  key={n}
                  aria-pressed={minutes === String(n)}
                  onClick={() => setMinutes(String(n))}
                >
                  {n} min
                </button>
              ))}
            </div>
          )}
          <h3 className="sch-full">{tr("执行目标", "Execution target")}</h3>
          <label>
            {tr("执行主机", "Host")}
            <select
              value={host}
              onChange={(e) => {
                setHost(e.target.value);
                setCwd(
                  hosts.find((h) => h.alias === e.target.value)?.defaultCwd ||
                    "",
                );
              }}
            >
              {[
                ...new Set([LOCAL_HOST, ...hosts.map((h) => h.alias), host]),
              ].map((h) => (
                <option key={h} value={h}>
                  {hostLabel(h, locale)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {tr("工作目录", "Working directory")}
            <input
              required
              list={id + "-paths"}
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
            />
          </label>
          <datalist id={id + "-paths"}>
            {projects
              .filter((p) => p.host === host)
              .map((p) => (
                <option key={p.key} value={p.cwd}>
                  {p.name}
                </option>
              ))}
          </datalist>
          <label>
            Agent
            <select
              value={provider}
              onChange={(e) =>
                setProvider(e.target.value as ScheduleTarget["provider"])
              }
            >
              <option value="codex">Codex</option>
              <option value="claude">Claude</option>
              <option value="antigravity">Antigravity</option>
            </select>
          </label>
          <div className="sch-pair" key={provider}>
            <label>
              {tr("模型", "Model")}
              <input
                name="model"
                defaultValue={
                  item?.target.provider === provider ? item.target.model : ""
                }
              />
            </label>
            <label>
              {tr("推理强度", "Effort")}
              <input
                name="effort"
                defaultValue={
                  item?.target.provider === provider ? item.target.effort : ""
                }
              />
            </label>
          </div>
          <label className="sch-full">
            {tr("提示词", "Prompt")}
            <textarea
              name="prompt"
              required
              rows={4}
              defaultValue={item?.target.prompt}
            />
          </label>
          <h3 className="sch-full">{tr("执行限制", "Guardrails")}</h3>
          <label>
            {tr("每日最大执行次数", "Maximum runs per day")}
            <input
              required
              type="number"
              min={0}
              name="budget"
              defaultValue={item?.guardrails.maxRunsPerDay ?? 24}
            />
          </label>
          <label>
            {tr("重叠策略", "Overlap policy")}
            <select
              name="overlap"
              defaultValue={item?.guardrails.overlapPolicy ?? "skip"}
            >
              <option value="skip">
                {tr("跳过重叠执行", "Skip overlapping runs")}
              </option>
              <option value="allow">
                {tr("允许重叠执行", "Allow overlapping runs")}
              </option>
            </select>
          </label>
        </div>
        <footer className="sch-row">
          {error && (
            <div role="alert" className="sch-error sch-full">
              {error}
            </div>
          )}
          <button
            className="sch-end"
            type="button"
            disabled={busy}
            onClick={onClose}
          >
            {tr("取消", "Cancel")}
          </button>
          <button
            className="sch-primary"
            disabled={busy || (type === "cron" && !preview?.valid)}
          >
            {busy ? tr("保存中…", "Saving…") : tr("保存日程", "Save schedule")}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
