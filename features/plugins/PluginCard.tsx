"use client";
import { useEffect, useState } from "react";
import { Check, Save } from "lucide-react";
import { bridgeUrl } from "@/features/workspace/shared";
import type { Host } from "@/features/workspace/types";
import { LOCAL_HOST } from "@/lib/execution-host";
import { readJsonResponse } from "@/lib/http-json";
import type { PluginDescriptor } from "./types";
import { notifyPluginsChanged } from "./use-plugin-slots";

export function PluginCard({ plugin, hosts }: { plugin: PluginDescriptor; hosts: Host[] }) {
  const [draft, setDraft] = useState(plugin);
  const [clearSecrets, setClearSecrets] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const m = draft.manifest;
  const configuredSecrets = draft.configuredSecrets || [];
  useEffect(() => {
    if (draft.status.state !== "loading") return;
    const abort = new AbortController();
    const timer = setInterval(() => {
      void fetch(bridgeUrl(`/api/plugins/${m.id}/config`), {
        signal: abort.signal,
        cache: "no-store",
      })
        .then(async (response) => {
          const value = await readJsonResponse(response, "无法读取插件状态");
          if (!response.ok) throw new Error(value.error || "无法读取插件状态");
          if (!abort.signal.aborted) {
            setDraft(value);
            if (value?.status?.state && value.status.state !== "loading") {
              notifyPluginsChanged();
            }
          }
        })
        .catch((cause) => {
          if (!abort.signal.aborted) setError(cause.message);
        });
    }, 750);
    return () => {
      clearInterval(timer);
      abort.abort();
    };
  }, [draft.status.state, m.id]);

  const supported =
    [1, 2, 3].includes(m.protocolVersion) &&
    m.settings.every((f) => ["ssh-host", "text", "boolean", "select", "secret"].includes(f.type));

  function update(value: Partial<PluginDescriptor>) {
    setDraft((v) => ({ ...v, ...value }));
    setSaved(false);
  }

  function toggleClearSecret(key: string) {
    setClearSecrets((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    );
    setSaved(false);
  }

  async function save() {
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const response = await fetch(bridgeUrl(`/api/plugins/${m.id}/config`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: draft.enabled,
          config: draft.config,
          revision: draft.revision,
          ...(clearSecrets.length ? { clearSecrets } : {}),
        }),
      });
      const res = await readJsonResponse(response, "保存失败");
      if (!response.ok) throw new Error(res.error || "保存失败");
      setDraft(res);
      setClearSecrets([]);
      setSaved(true);
      notifyPluginsChanged();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function runAction(id: string) {
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const response = await fetch(bridgeUrl(`/api/plugins/${m.id}/actions/${id}`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const value = await readJsonResponse(response, "操作失败");
      if (!response.ok) throw new Error(value.error || "操作失败");
      setResult(JSON.stringify(value, null, 2));
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const slotHints: string[] = [];
  if (m.slots?.newSession) slotHints.push(`新建会话选项（${m.slots.newSession.label}）`);
  if (m.slots?.conversationPanel) {
    slotHints.push(`会话顶栏面板（${m.slots.conversationPanel.label}）`);
  }
  if (m.slots?.topbarPanel) {
    slotHints.push(`工作台顶栏面板（${m.slots.topbarPanel.label}）`);
  }

  return (
    <article className="scope-plugin-card" aria-label={`${m.name}插件`}>
      <header>
        <div>
          <h3>
            {m.name}
            <small>
              {draft.source === "local" ? "本地导入" : "内置"} · v{m.version} · Protocol v{m.protocolVersion}
            </small>
          </h3>
          <p>{m.description}</p>
        </div>
        <span className="scope-plugin-state">
          {{
            disabled: "未启用",
            loading: "加载中",
            running: "运行中",
            idle: "已启用",
            error: "运行异常",
          }[draft.status.state] || draft.status.state}
        </span>
      </header>
      <label className="settings-checkbox">
        <input
          type="checkbox"
          checked={draft.enabled}
          disabled={busy || !supported}
          onChange={(e) => update({ enabled: e.target.checked })}
        />
        启用插件
      </label>
      {supported ? (
        <div className="center-form-grid">
          {m.settings.map((field) => {
            if (field.type === "boolean") {
              const checked = (draft.config[field.key] ?? field.default ?? "false") === "true";
              return (
                <label className="settings-checkbox span-full" key={field.key}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={busy}
                    onChange={(e) =>
                      update({
                        config: {
                          ...draft.config,
                          [field.key]: e.target.checked ? "true" : "false",
                        },
                      })
                    }
                  />
                  {field.label}
                </label>
              );
            }
            if (field.type === "select" && field.options?.length) {
              return (
                <label className="span-full" key={field.key}>
                  {field.label}
                  <select
                    value={draft.config[field.key] ?? field.default ?? ""}
                    disabled={busy}
                    onChange={(e) =>
                      update({
                        config: { ...draft.config, [field.key]: e.target.value },
                      })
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
            if (field.type === "secret") {
              const hasSaved = configuredSecrets.includes(field.key);
              const markedClear = clearSecrets.includes(field.key);
              return (
                <label className="span-full" key={field.key}>
                  <span className="scope-plugin-secret-label">
                    <span>{field.label}</span>
                    {hasSaved && !markedClear && (
                      <span className="scope-plugin-secret-badge">已保存密钥</span>
                    )}
                    {markedClear && (
                      <span className="scope-plugin-secret-badge is-clearing">保存后清除</span>
                    )}
                  </span>
                  <div className="scope-plugin-secret-row">
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={draft.config[field.key] || ""}
                      placeholder={
                        hasSaved && !markedClear
                          ? "已保存密钥（留空保持不变）"
                          : field.placeholder || "输入密钥"
                      }
                      disabled={busy || markedClear}
                      onChange={(e) => {
                        if (markedClear) {
                          setClearSecrets((prev) => prev.filter((item) => item !== field.key));
                        }
                        update({ config: { ...draft.config, [field.key]: e.target.value } });
                      }}
                    />
                    {hasSaved && (
                      <button
                        type="button"
                        className="center-secondary scope-plugin-secret-clear"
                        disabled={busy}
                        onClick={() => toggleClearSecret(field.key)}
                      >
                        {markedClear ? "取消清除" : "清除密钥"}
                      </button>
                    )}
                  </div>
                </label>
              );
            }
            return (
              <label className="span-full" key={field.key}>
                {field.label}
                <input
                  value={draft.config[field.key] || ""}
                  placeholder={field.placeholder}
                  disabled={busy}
                  list={field.type === "ssh-host" ? `${m.id}-${field.key}` : undefined}
                  onChange={(e) =>
                    update({ config: { ...draft.config, [field.key]: e.target.value } })
                  }
                />
                {field.type === "ssh-host" && (
                  <datalist id={`${m.id}-${field.key}`}>
                    <option value={LOCAL_HOST} />
                    {hosts
                      .filter((h) => h.alias !== LOCAL_HOST)
                      .map((h) => (
                        <option key={h.alias} value={h.alias} />
                      ))}
                  </datalist>
                )}
              </label>
            );
          })}
        </div>
      ) : (
        <p role="alert">当前界面不支持此插件的配置版本，请更新 SCOPE。</p>
      )}
      <p className="scope-plugin-permissions">{m.permissions.join(" / ")}</p>
      {m.view === "submission-tracker/v1" && (
        <p className="settings-hint">
          结果在「更多 → 提交追踪」查看。保存立即生效；启用后定期扫描，也可在追踪页手动刷新。
        </p>
      )}
      {slotHints.length > 0 && (
        <p className="settings-hint">
          启用后自动挂载：{slotHints.join("、")}；也可在终端运行{" "}
          <code>scope plugin call {m.id} &lt;action&gt;</code> 供 Agent 直接调用。
        </p>
      )}
      {draft.source === "local" && m.actions.some((a) => a.surface !== "slot") && (
        <div className="scope-plugin-actions">
          {m.actions
            .filter((a) => a.surface !== "slot")
            .map((a) => (
              <button
                key={a.id}
                className="center-secondary"
                disabled={busy || draft.status.state !== "idle"}
                onClick={() => void runAction(a.id)}
              >
                {a.label}
              </button>
            ))}
        </div>
      )}
      {result !== null && (
        <pre className="scope-plugin-result" aria-label="插件操作结果">
          {result}
        </pre>
      )}
      {draft.status.error && <p className="settings-error">{draft.status.error}</p>}
      {error && (
        <p className="settings-error" role="alert">
          {error}
        </p>
      )}
      <footer className="settings-footer">
        {saved && (
          <span role="status">
            <Check size={14} />已保存
          </span>
        )}
        <button
          className="center-secondary"
          type="button"
          disabled={
            busy ||
            !supported ||
            (draft.enabled &&
              m.settings.some((f) => {
                if (!f.requiredWhenEnabled) return false;
                if (draft.config[f.key]?.trim()) return false;
                if (
                  f.type === "secret" &&
                  configuredSecrets.includes(f.key) &&
                  !clearSecrets.includes(f.key)
                ) {
                  return false;
                }
                return true;
              }))
          }
          onClick={() => void save()}
        >
          <Save size={14} />
          {busy ? "保存中…" : "保存插件设置"}
        </button>
      </footer>
    </article>
  );
}
