"use client";
import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { ChoiceMenu } from "@/components/choice-menu";
import { useLocale } from "@/lib/i18n";
import { conversationRequest } from "./use-session-catalog";
import { NativeModelMenu } from "./NativeModelMenu";
type NativeModelItem = {
  id: string;
  label: string;
  resolvedModel?: string;
  efforts?: string[];
  effortModels?: Record<string, string>;
  currentEffort?: string;
  supportsAutoMode?: boolean;
};

export function NativeModelControl({
  host,
  provider,
  value,
  onChange,
  disabled = false,
  compact = false,
  allowLocal = false,
  agyProfile,
  effort = "",
  onEffortChange,
  onAutoSupportChange,
}: {
  host: string;
  provider: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  compact?: boolean;
  allowLocal?: boolean;
  agyProfile?: string;
  effort?: string;
  onEffortChange?: (value: string) => void;
  onAutoSupportChange?: (value: boolean | null) => void;
}) {
  const [result, setResult] = useState<{
    scopeKey: string;
    requestKey: string;
    models: NativeModelItem[];
    error: string;
  } | null>(null);
  const [revision, setRevision] = useState(0);
  const canRead =
    ["antigravity", "claude"].includes(provider) &&
    Boolean(host) &&
    (host !== "@local" || allowLocal);
  const scopeKey = JSON.stringify([host, provider, agyProfile]);
  const requestKey = JSON.stringify([host, provider, agyProfile, revision]);
  const sameScope = result?.scopeKey === scopeKey ? result : null;
  const current = result?.requestKey === requestKey ? result : null;
  const loading = canRead && !current;
  const models = sameScope?.models || [];
  const error = current?.error || "";
  const hasLoadedModels = models.length > 0;
  useEffect(() => {
    if (!canRead) return;
    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const profileQuery =
      provider === "antigravity" && agyProfile !== undefined
        ? `&agyProfile=${encodeURIComponent(agyProfile)}`
        : "";
    const url = `/api/cli-conversations/models?host=${encodeURIComponent(host)}&provider=${provider}${profileQuery}${revision ? "&refresh=1" : ""}`;
    const load = (attempt: number) => {
      conversationRequest<{ models: NativeModelItem[] }>(url)
        .then((payload) => {
          if (active) {
            setResult({
              scopeKey,
              requestKey,
              models: payload.models,
              error: "",
            });
          }
        })
        .catch((cause) => {
          if (!active) return;
          if (attempt === 0 && revision === 0) {
            retryTimer = setTimeout(() => load(1), 800);
            return;
          }
          setResult((prev) => ({
            scopeKey,
            requestKey,
            // Preserve previously loaded models for this scope instead of wiping the picker.
            models: prev?.scopeKey === scopeKey ? prev.models : [],
            error: (cause as Error).message,
          }));
        });
    };
    load(0);
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [host, provider, agyProfile, canRead, revision, scopeKey, requestKey]);
  const { tr } = useLocale();
  const selected = value
    ? models.find((m) => m.id === value) ||
      models.find((m) => m.id !== "default" && m.resolvedModel === value) ||
      models.find((m) => m.resolvedModel === value)
    : models.find((m) => m.id === "default");
  const menuValue =
    value && selected && selected.id !== "default" ? selected.id : value;
  const formatOptionLabel = (model: NativeModelItem) =>
    provider === "claude" &&
    model.resolvedModel &&
    model.resolvedModel !== model.id &&
    !model.label.includes(model.resolvedModel)
      ? `${model.label} (${model.resolvedModel})`
      : model.label;
  const autoSupport = provider === "antigravity" ? models[0]?.supportsAutoMode : selected?.supportsAutoMode;
  useEffect(() => { onAutoSupportChange?.(autoSupport ?? null); }, [autoSupport, onAutoSupportChange]);
  const efforts = selected?.efforts || [];
  const effortLabels: Record<string, string> = {
    low: tr("低", "Low"),
    medium: tr("中", "Med"),
    high: tr("高", "High"),
    xhigh: tr("极高", "XHigh"),
    max: tr("最高", "Max"),
  };
  const controls = (
    <div className="native-model-control">
      {["antigravity", "claude"].includes(provider) ? (
        <ChoiceMenu
          label={tr("下一轮模型", "Next turn model")}
          fieldLabel={tr("模型", "Model")}
          value={menuValue}
          onChange={(next) => { onChange(next); onEffortChange?.(""); }}
          disabled={disabled || (loading && !hasLoadedModels)}
          searchable
          options={[
            { value: "", label: loading && !hasLoadedModels ? tr("读取模型…", "Loading models…") : tr("主机默认", "Host default") },
            ...(value && !selected
              ? [{ value, label: tr(`${value}（待核验）`, `${value} (unverified)`) }]
              : []),
            ...models.filter(model => model.id !== "default").map((model) => ({ value: model.id, label: formatOptionLabel(model) })),
          ]}
        />
      ) : (
        <label className="native-model-field">
          <span>{tr("模型", "Model")}</span>
          <input
            aria-label={tr("下一轮模型", "Next turn model")}
            placeholder={tr("默认", "Default")}
            value={value}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value)}
          />
        </label>
      )}
      {["claude", "antigravity"].includes(provider) && onEffortChange && (
        <ChoiceMenu label={tr("推理强度", "Reasoning effort")} fieldLabel={tr("推理强度", "Effort")} value={provider === "antigravity" ? effort || selected?.currentEffort || "" : effort}
          onChange={(level) => { onEffortChange(level); if (provider === "antigravity" && selected?.effortModels?.[level]) onChange(selected.effortModels[level]); }} disabled={disabled || (loading && !hasLoadedModels) || !efforts.length}
          options={[{ value: "", label: !loading && selected && !efforts.length ? tr("不支持强度", "Not supported") : provider === "antigravity" && !value ? tr("先选择模型", "Select model first") : tr("默认强度", "Default effort") },
            ...efforts.map(level => ({ value: level, label: effortLabels[level] || level }))]} />
      )}
      {["antigravity", "claude"].includes(provider) && (
        <button
          type="button"
          className="native-model-refresh"
          aria-label={tr("刷新模型能力", "Refresh models")}
          disabled={loading || disabled || !host || (host === "@local" && !allowLocal)}
          onClick={() => setRevision((value) => value + 1)}
        >
          <RefreshCw size={12} className={loading ? "is-spinning" : undefined} />
        </button>
      )}
      {error && (
        <small className="native-model-error" role="alert">
          {error}
        </small>
      )}
    </div>
  );
  return compact ? <NativeModelMenu label={loading && !hasLoadedModels ? tr("读取模型…", "Loading…") : selected?.label || value || tr("主机默认", "Host default")} effort={effortLabels[effort || selected?.currentEffort || ""] || tr("默认", "Default")} disabled={disabled}>{controls}</NativeModelMenu> : controls;
}
