"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Bot,
  Check,
  Copy,
  Cpu,
  GitBranch,
  LoaderCircle,
  MessageSquare,
  Mic,
  Plug,
  Radio,
  RefreshCw,
  Sparkles,
  Users,
  Video,
  X,
  Zap,
} from "lucide-react";
import { bridgeUrl } from "@/features/workspace/shared";
import { readJsonResponse } from "@/lib/http-json";
import type {
  PluginConversationPanelSlot,
  PluginPanelAction,
  PluginPanelForm,
  PluginPanelPayload,
  PluginTopbarPanelSlot,
} from "./types";
import { usePluginSlots } from "./use-plugin-slots";
import "./plugin-slots.css";

function SlotIcon({ icon }: { icon?: string }) {
  if (icon === "git-branch") return <GitBranch size={14} />;
  if (icon === "users") return <Users size={14} />;
  if (icon === "video") return <Video size={14} />;
  if (icon === "mic") return <Mic size={14} />;
  if (icon === "radio") return <Radio size={14} />;
  if (icon === "message-square") return <MessageSquare size={14} />;
  if (icon === "bot") return <Bot size={14} />;
  if (icon === "sparkles") return <Sparkles size={14} />;
  if (icon === "zap") return <Zap size={14} />;
  if (icon === "cpu") return <Cpu size={14} />;
  return <Plug size={14} />;
}

async function copyString(text: string) {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fallback */
    }
  }
  return false;
}

function DeclarativeForm({
  form,
  busy,
  onSubmit,
}: {
  form: PluginPanelForm;
  busy: boolean;
  onSubmit: (actionId: string, values: Record<string, unknown>) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(form.fields.map((f) => [f.key, f.default || ""])),
  );

  return (
    <form
      className="plugin-panel-form"
      onSubmit={(e) => {
        e.preventDefault();
        const payload: Record<string, unknown> = {};
        for (const field of form.fields) {
          const raw = values[field.key] ?? "";
          payload[field.key] = field.type === "checkbox" ? raw === "true" : raw;
        }
        onSubmit(form.action, payload);
      }}
    >
      <h4>{form.title}</h4>
      <div className="plugin-panel-form-fields">
        {form.fields.map((field) => {
          if (field.type === "checkbox") {
            const checked = (values[field.key] ?? field.default ?? "false") === "true";
            return (
              <label className="plugin-panel-checkbox" key={field.key}>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={busy}
                  onChange={(e) =>
                    setValues((v) => ({
                      ...v,
                      [field.key]: e.target.checked ? "true" : "false",
                    }))
                  }
                />
                <span>{field.label}</span>
              </label>
            );
          }
          if (field.type === "select" && field.options?.length) {
            return (
              <label key={field.key}>
                <span>{field.label}</span>
                <select
                  value={values[field.key] ?? field.default ?? ""}
                  disabled={busy}
                  onChange={(e) =>
                    setValues((v) => ({ ...v, [field.key]: e.target.value }))
                  }
                >
                  {field.options.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            );
          }
          if (field.type === "textarea") {
            return (
              <label key={field.key}>
                <span>{field.label}</span>
                <textarea
                  rows={2}
                  required={field.required}
                  disabled={busy}
                  placeholder={field.placeholder}
                  value={values[field.key] || ""}
                  onChange={(e) =>
                    setValues((v) => ({ ...v, [field.key]: e.target.value }))
                  }
                />
              </label>
            );
          }
          return (
            <label key={field.key}>
              <span>{field.label}</span>
              <input
                type="text"
                required={field.required}
                disabled={busy}
                placeholder={field.placeholder}
                value={values[field.key] || ""}
                onChange={(e) =>
                  setValues((v) => ({ ...v, [field.key]: e.target.value }))
                }
              />
            </label>
          );
        })}
      </div>
      <div className="plugin-panel-form-foot">
        <button type="submit" className="plugin-panel-submit" disabled={busy}>
          {busy && <LoaderCircle size={13} className="is-spinning" />}
          {form.submitLabel}
        </button>
      </div>
    </form>
  );
}

function PluginPanelModal({
  slot,
  context,
  onClose,
  onChanged,
}: {
  slot: PluginConversationPanelSlot | PluginTopbarPanelSlot;
  context: {
    host: string;
    cwd: string;
    provider: string;
    sessionId?: string;
    key?: string;
    title?: string;
  };
  onClose: () => void;
  onChanged?: () => void;
}) {
  const [payload, setPayload] = useState<PluginPanelPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState("");
  const [error, setError] = useState("");
  const [copiedId, setCopiedId] = useState("");
  const [liveState, setLiveState] = useState<"connecting" | "live" | "offline">("connecting");
  const invalidateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const invoke = useCallback(
    async (actionId: string, extraInput: Record<string, unknown> = {}, isInitial = false) => {
      if (isInitial) setLoading(true);
      else setBusyAction(actionId);
      setError("");
      try {
        const res = await fetch(
          bridgeUrl(`/api/plugins/${encodeURIComponent(slot.pluginId)}/actions/${encodeURIComponent(actionId)}`),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...context, ...extraInput }),
          },
        );
        const body = await readJsonResponse(res);
        if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
        if (body && typeof body === "object" && (body.resultType === "panel/v1" || Array.isArray(body.sections))) {
          setPayload(body as PluginPanelPayload);
        } else {
          setPayload({
            resultType: "panel/v1",
            summary: slot.pluginName,
            sections: [
              {
                title: "返回结果",
                items: [
                  {
                    id: "raw-json",
                    title: actionId,
                    code: JSON.stringify(body, null, 2),
                  },
                ],
              },
            ],
          });
        }
        if (actionId !== slot.action) {
          onChanged?.();
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
        setBusyAction("");
      }
    },
    [context, onChanged, slot.action, slot.pluginId, slot.pluginName],
  );
  const invokeRef = useRef(invoke);
  useEffect(() => {
    invokeRef.current = invoke;
  }, [invoke]);

  useEffect(() => {
    const abort = new AbortController();
    fetch(
      bridgeUrl(
        `/api/plugins/${encodeURIComponent(slot.pluginId)}/actions/${encodeURIComponent(slot.action)}`,
      ),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(context),
        signal: abort.signal,
      },
    )
      .then(async (res) => {
        const body = await readJsonResponse(res);
        if (abort.signal.aborted) return;
        if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
        if (
          body &&
          typeof body === "object" &&
          (body.resultType === "panel/v1" || Array.isArray(body.sections))
        ) {
          setPayload(body as PluginPanelPayload);
        } else {
          setPayload({
            resultType: "panel/v1",
            summary: slot.pluginName,
            sections: [
              {
                title: "返回结果",
                items: [
                  {
                    id: "raw-json",
                    title: slot.action,
                    code: JSON.stringify(body, null, 2),
                  },
                ],
              },
            ],
          });
        }
        setError("");
      })
      .catch((err) => {
        if (!abort.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
    // Initial load when the modal mounts for a slot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slot.pluginId, slot.action]);

  useEffect(() => {
    if (!slot.live || typeof EventSource === "undefined") {
      return;
    }
    const source = new EventSource(
      bridgeUrl(`/api/plugins/${encodeURIComponent(slot.pluginId)}/events`),
    );
    const onOpen = () => setLiveState("live");
    const onError = () => setLiveState("offline");
    const onPanel = (event: Event) => {
      try {
        const parsed = JSON.parse((event as MessageEvent).data || "{}") as PluginPanelPayload;
        if (parsed && typeof parsed === "object") {
          setPayload(parsed);
          setError("");
          setLoading(false);
        }
      } catch {
        /* ignore malformed panel frame */
      }
    };
    const onInvalidate = () => {
      if (invalidateTimerRef.current) clearTimeout(invalidateTimerRef.current);
      invalidateTimerRef.current = setTimeout(() => {
        invalidateTimerRef.current = null;
        void invokeRef.current(slot.action, {}, false);
      }, 180);
    };
    const onReset = () => {
      setLiveState("offline");
    };
    source.addEventListener("open", onOpen);
    source.addEventListener("error", onError);
    source.addEventListener("panel", onPanel);
    source.addEventListener("invalidate", onInvalidate);
    source.addEventListener("reset", onReset);
    return () => {
      if (invalidateTimerRef.current) {
        clearTimeout(invalidateTimerRef.current);
        invalidateTimerRef.current = null;
      }
      source.removeEventListener("open", onOpen);
      source.removeEventListener("error", onError);
      source.removeEventListener("panel", onPanel);
      source.removeEventListener("invalidate", onInvalidate);
      source.removeEventListener("reset", onReset);
      source.close();
    };
  }, [slot.action, slot.live, slot.pluginId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const portalRoot =
    (typeof document !== "undefined" &&
      (document.querySelector(".monitor-shell") || document.body)) ||
    null;
  if (!portalRoot) return null;

  const isBusy = loading || Boolean(busyAction);

  return createPortal(
    <>
      <div className="plugin-panel-backdrop" onClick={onClose} />
      <section
        className="plugin-panel-sheet"
        role="dialog"
        aria-label={slot.pluginName}
      >
        <header className="plugin-panel-head">
          <div className="plugin-panel-title">
            <SlotIcon icon={slot.icon} />
            <div>
              <strong>{slot.pluginName}</strong>
              {payload?.summary && <small>{payload.summary}</small>}
            </div>
          </div>
          <div className="plugin-panel-head-actions">
            {slot.live && (
              <span
                className={`plugin-panel-live is-${liveState}`}
                title={
                  liveState === "live"
                    ? "已连接实时事件流"
                    : liveState === "connecting"
                      ? "正在连接实时事件流"
                      : "实时流已断开，等待重连"
                }
              >
                <i className="plugin-panel-live-dot" />
                {liveState === "live" ? "LIVE" : liveState === "connecting" ? "连接中" : "重连中"}
              </span>
            )}
            <button
              type="button"
              className="plugin-panel-icon-btn"
              disabled={isBusy}
              onClick={() => void invoke(slot.action, {}, false)}
              title="刷新"
            >
              <RefreshCw size={14} className={isBusy ? "is-spinning" : ""} />
            </button>
            <button
              type="button"
              className="plugin-panel-icon-btn"
              onClick={onClose}
              aria-label="关闭插件面板"
            >
              <X size={15} />
            </button>
          </div>
        </header>

        <div className="plugin-panel-body">
          {payload?.badges && payload.badges.length > 0 && (
            <div className="plugin-panel-badges">
              {payload.badges.map((b, i) => (
                <span key={i} className={`plugin-badge is-${b.tone || "neutral"}`}>
                  {b.label}
                </span>
              ))}
            </div>
          )}

          {payload?.notice && (
            <div className={`plugin-panel-notice is-${payload.notice.tone || "info"}`} role="status">
              {payload.notice.text}
            </div>
          )}

          {error && (
            <div className="plugin-panel-notice is-error" role="alert">
              {error}
            </div>
          )}

          {loading && !payload && (
            <p className="plugin-panel-loading">
              <LoaderCircle size={14} className="is-spinning" /> 正在读取插件数据…
            </p>
          )}

          {payload?.sections?.map((section, sIdx) => (
            <div className="plugin-panel-section" key={`${section.title}-${sIdx}`}>
              <h4>{section.title}</h4>
              {section.items.length === 0 ? (
                <p className="plugin-panel-empty">{section.emptyText || "暂无数据"}</p>
              ) : (
                <div className="plugin-panel-list">
                  {section.items.map((item) => (
                    <div className="plugin-panel-item" key={item.id}>
                      <div className="plugin-panel-item-head">
                        <div className="plugin-panel-item-copy">
                          <div className="plugin-panel-item-row">
                            {item.badge && (
                              <span className={`plugin-badge is-${item.badgeTone || "neutral"}`}>
                                {item.badge}
                              </span>
                            )}
                            <strong title={item.title}>{item.title}</strong>
                            {item.meta && <small className="plugin-panel-meta">{item.meta}</small>}
                          </div>
                          {item.subtitle && (
                            <span className="plugin-panel-sub" title={item.subtitle}>
                              {item.subtitle}
                            </span>
                          )}
                        </div>
                        {item.actions && item.actions.length > 0 && (
                          <div className="plugin-panel-item-actions">
                            {item.actions.map((act: PluginPanelAction) => (
                              <button
                                key={act.id}
                                type="button"
                                className={`plugin-item-btn is-${act.tone || "default"}`}
                                disabled={isBusy}
                                onClick={() => {
                                  if (act.confirm && !window.confirm(act.confirm)) return;
                                  void invoke(act.id, act.input || {}, false);
                                }}
                              >
                                {act.label}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                      {item.body && (
                        <p className="plugin-panel-body-text">{item.body}</p>
                      )}
                      {item.code && (
                        <div className="plugin-panel-code-wrap">
                          <button
                            type="button"
                            className="plugin-code-copy"
                            onClick={() => {
                              void copyString(item.code || "").then((ok) => {
                                if (!ok) return;
                                setCopiedId(item.id);
                                setTimeout(() => setCopiedId(""), 1600);
                              });
                            }}
                          >
                            {copiedId === item.id ? <Check size={11} /> : <Copy size={11} />}
                            {copiedId === item.id ? "已复制" : "复制"}
                          </button>
                          <pre className="plugin-panel-code">{item.code}</pre>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}

          {payload?.forms?.map((form) => (
            <DeclarativeForm
              key={form.id}
              form={form}
              busy={isBusy}
              onSubmit={(actionId, values) => void invoke(actionId, values, false)}
            />
          ))}
        </div>
      </section>
    </>,
    portalRoot,
  );
}

export function PluginConversationSlots({
  host,
  cwd,
  provider,
  sessionId,
  sessionKey,
  title,
  onChanged,
}: {
  host: string;
  cwd?: string;
  provider: string;
  sessionId?: string;
  sessionKey?: string;
  title?: string;
  onChanged?: () => void;
}) {
  const { conversationPanels } = usePluginSlots();
  const [openSlot, setOpenSlot] = useState<PluginConversationPanelSlot | null>(null);

  if (!conversationPanels.length || !host) return null;

  return (
    <>
      {conversationPanels.map((slot) => (
        <button
          key={`${slot.pluginId}:${slot.id}`}
          type="button"
          className="session-info-trigger"
          title={slot.description || slot.pluginName}
          onClick={() => setOpenSlot(slot)}
        >
          <SlotIcon icon={slot.icon} />
          <span>{slot.label}</span>
        </button>
      ))}
      {openSlot && (
        <PluginPanelModal
          key={`${openSlot.pluginId}:${openSlot.id}`}
          slot={openSlot}
          context={{
            host,
            cwd: cwd || "",
            provider,
            sessionId: sessionId || "",
            key: sessionKey || "",
            title: title || "",
          }}
          onClose={() => setOpenSlot(null)}
          onChanged={onChanged}
        />
      )}
    </>
  );
}

function TopbarSlotButton({
  slot,
  active,
  onOpen,
}: {
  slot: PluginTopbarPanelSlot;
  active: boolean;
  onOpen: () => void;
}) {
  const slotKey = `${slot.pluginId}:${slot.id}`;
  const [liveBadge, setLiveBadge] = useState<{
    slotKey: string;
    text: string;
    tone?: PluginTopbarPanelSlot["badgeTone"];
  } | null>(null);

  useEffect(() => {
    if (!slot.live || typeof EventSource === "undefined") return;
    const source = new EventSource(
      bridgeUrl(`/api/plugins/${encodeURIComponent(slot.pluginId)}/events`),
    );
    const onBadge = (event: Event) => {
      try {
        const parsed = JSON.parse((event as MessageEvent).data || "{}") as {
          text?: string;
          tone?: PluginTopbarPanelSlot["badgeTone"];
        };
        if (parsed && typeof parsed.text === "string" && parsed.text.trim()) {
          setLiveBadge({
            slotKey,
            text: parsed.text.trim(),
            tone: parsed.tone || "neutral",
          });
        }
      } catch {
        /* ignore malformed badge frame */
      }
    };
    source.addEventListener("badge", onBadge);
    return () => {
      source.removeEventListener("badge", onBadge);
      source.close();
    };
  }, [slot.live, slot.pluginId, slotKey]);

  const badge =
    liveBadge && liveBadge.slotKey === slotKey
      ? liveBadge
      : slot.badge
        ? { text: slot.badge, tone: slot.badgeTone || "neutral" }
        : null;

  return (
    <button
      type="button"
      className={`topbar-nav-btn ${active ? "active" : ""}`}
      title={slot.description || slot.pluginName}
      onClick={onOpen}
    >
      <SlotIcon icon={slot.icon} />
      <span>{slot.label}</span>
      {badge && (
        <span className={`topbar-plugin-badge is-${badge.tone || "neutral"}`}>
          {badge.text}
        </span>
      )}
    </button>
  );
}

export function PluginTopbarSlots({
  host,
  cwd,
  onChanged,
}: {
  host?: string;
  cwd?: string;
  onChanged?: () => void;
}) {
  const { topbarPanels } = usePluginSlots();
  const [openSlot, setOpenSlot] = useState<PluginTopbarPanelSlot | null>(null);
  const topbarContext = useMemo(
    () => ({
      host: host || "",
      cwd: cwd || "",
      provider: "",
    }),
    [host, cwd],
  );

  if (!topbarPanels.length) return null;

  return (
    <>
      {topbarPanels.map((slot) => (
        <TopbarSlotButton
          key={`${slot.pluginId}:${slot.id}`}
          slot={slot}
          active={
            openSlot?.pluginId === slot.pluginId && openSlot?.id === slot.id
          }
          onOpen={() => setOpenSlot(slot)}
        />
      ))}
      {openSlot && (
        <PluginPanelModal
          key={`${openSlot.pluginId}:${openSlot.id}`}
          slot={openSlot}
          context={topbarContext}
          onClose={() => setOpenSlot(null)}
          onChanged={onChanged}
        />
      )}
    </>
  );
}
