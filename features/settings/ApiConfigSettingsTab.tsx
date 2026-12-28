"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Check,
  Eye,
  EyeOff,
  LoaderCircle,
  RefreshCw,
  Save,
  Send,
  ShieldCheck,
  Webhook,
} from "lucide-react";
import { AgentLogo } from "@/components/agent-logo";
import { bridgeUrl } from "@/features/workspace/shared";
import type { Host } from "@/features/workspace/types";
import type {
  AgentApiProvider,
  AgentApiProviderState,
  HostAgentApiResponse,
} from "@/lib/agent-api";
import { LOCAL_HOST, hostLabel } from "@/lib/execution-host";
import { readJsonResponse } from "@/lib/http-json";
import { useLocale } from "@/lib/i18n";

type ProviderDraft = {
  enabled: boolean;
  apiKey: string;
  clearApiKey: boolean;
  baseUrl: string;
  model: string;
  authStyle: "api_key" | "bearer";
  modelProviderId: string;
  wireApi: "responses" | "chat";
  extraEnvText: string;
};

type TestResult = {
  ok: boolean;
  statusCode?: number;
  latencyMs?: number;
  endpoint?: string;
  modelsSample?: string[];
  error?: string;
};

const PROVIDER_META: Array<{
  id: AgentApiProvider;
  title: string;
  defaultUrl: string;
  nativeHintZh: string;
  nativeHintEn: string;
  keyPlaceholder: string;
}> = [
  {
    id: "claude",
    title: "Claude Code",
    defaultUrl: "https://api.anthropic.com",
    nativeHintZh: "同步写入 ~/.claude/settings.json (env) 与 ~/.config/scope/agent-api.env",
    nativeHintEn: "Writes to ~/.claude/settings.json (env) & ~/.config/scope/agent-api.env",
    keyPlaceholder: "sk-ant-...",
  },
  {
    id: "codex",
    title: "Codex (OpenAI / Relay)",
    defaultUrl: "https://api.openai.com/v1",
    nativeHintZh: "写入 ~/.codex/config.toml ([model_providers.*]) 与 0600 环境变量文件，不破坏 OAuth 登录",
    nativeHintEn: "Writes delimited [model_providers.*] to ~/.codex/config.toml & 0600 env file; preserves OAuth",
    keyPlaceholder: "sk-...",
  },
  {
    id: "antigravity",
    title: "Antigravity / Gemini API",
    defaultUrl: "https://generativelanguage.googleapis.com",
    nativeHintZh: "写入 0600 环境变量文件（GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL），启动会话自动加载",
    nativeHintEn: "Writes 0600 env file (GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL), sourced automatically on launch",
    keyPlaceholder: "AIza...",
  },
];

function serializeExtraEnv(env: Record<string, string>, masked: Record<string, string>): string {
  const keys = Object.keys(masked || env || {});
  return keys
    .map((k) => `${k}=${env[k] || ""}`)
    .join("\n");
}

function parseExtraEnvText(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toUpperCase();
    const val = line.slice(eq + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

function toDraft(state: AgentApiProviderState): ProviderDraft {
  return {
    enabled: Boolean(state.enabled),
    apiKey: "",
    clearApiKey: false,
    baseUrl: state.baseUrl || "",
    model: state.model || "",
    authStyle: state.authStyle === "bearer" ? "bearer" : "api_key",
    modelProviderId: state.modelProviderId || "scope_custom",
    wireApi: state.wireApi === "chat" ? "chat" : "responses",
    extraEnvText: serializeExtraEnv(state.extraEnv || {}, state.extraEnvMasked || {}),
  };
}

export function ApiConfigSettingsTab({ hosts }: { hosts: Host[] }) {
  const { tr } = useLocale();
  const selectableHosts = useMemo(() => {
    const online = hosts.filter((h) => h.reachable);
    const offline = hosts.filter((h) => !h.reachable);
    return [...online, ...offline];
  }, [hosts]);

  const [selectedHost, setSelectedHost] = useState(
    () => selectableHosts.find((h) => h.reachable)?.alias || LOCAL_HOST,
  );
  const activeHost = selectableHosts.some((h) => h.alias === selectedHost)
    ? selectedHost
    : selectableHosts[0]?.alias || LOCAL_HOST;

  const [data, setData] = useState<HostAgentApiResponse | null>(null);
  const [drafts, setDrafts] = useState<Record<AgentApiProvider, ProviderDraft> | null>(null);
  const [showKey, setShowKey] = useState<Record<AgentApiProvider, boolean>>({
    claude: false,
    codex: false,
    antigravity: false,
  });
  const [loadedHost, setLoadedHost] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const loading = refreshing || loadedHost !== activeHost;
  const [busyKey, setBusyKey] = useState("");
  const [notice, setNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [testResults, setTestResults] = useState<Partial<Record<AgentApiProvider, TestResult>>>({});

  // Cross-host sync state
  const [syncProviders, setSyncProviders] = useState<AgentApiProvider[]>(["codex", "antigravity"]);
  const [syncHosts, setSyncHosts] = useState<string[]>([]);

  const loadHostApi = useCallback(async (hostAlias: string) => {
    setRefreshing(true);
    setNotice(null);
    setTestResults({});
    try {
      const response = await fetch(
        bridgeUrl(`/api/agent-api?host=${encodeURIComponent(hostAlias)}`),
        { cache: "no-store" },
      );
      const res = await readJsonResponse<HostAgentApiResponse & { error?: string }>(
        response,
        tr("读取 API 配置失败", "Failed to load API configuration"),
      );
      if (!response.ok) throw new Error(res.error || tr("读取失败", "Load failed"));
      setData(res);
      setDrafts({
        claude: toDraft(res.providers.claude),
        codex: toDraft(res.providers.codex),
        antigravity: toDraft(res.providers.antigravity),
      });
    } catch (error) {
      setData(null);
      setDrafts(null);
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setLoadedHost(hostAlias);
      setRefreshing(false);
    }
  }, [tr]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    fetch(bridgeUrl(`/api/agent-api?host=${encodeURIComponent(activeHost)}`), {
      cache: "no-store",
      signal: controller.signal,
    })
      .then((response) =>
        readJsonResponse<HostAgentApiResponse & { error?: string }>(
          response,
          tr("读取 API 配置失败", "Failed to load API configuration"),
        ).then((res) => ({ ok: response.ok, res })),
      )
      .then(({ ok, res }) => {
        if (cancelled) return;
        if (!ok) throw new Error(res.error || tr("读取失败", "Load failed"));
        setData(res);
        setDrafts({
          claude: toDraft(res.providers.claude),
          codex: toDraft(res.providers.codex),
          antigravity: toDraft(res.providers.antigravity),
        });
        setNotice(null);
        setTestResults({});
      })
      .catch((error) => {
        if (cancelled || controller.signal.aborted) return;
        setData(null);
        setDrafts(null);
        setNotice({ kind: "error", text: (error as Error).message });
      })
      .finally(() => {
        if (!cancelled) setLoadedHost(activeHost);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeHost, tr]);

  function patchDraft(provider: AgentApiProvider, patch: Partial<ProviderDraft>) {
    setDrafts((prev) =>
      prev ? { ...prev, [provider]: { ...prev[provider], ...patch } } : prev,
    );
  }

  async function saveProvider(provider: AgentApiProvider) {
    if (!drafts) return;
    const d = drafts[provider];
    setBusyKey(`save:${provider}`);
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/agent-api/save"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: activeHost,
          provider,
          enabled: d.enabled,
          ...(d.apiKey.trim() ? { apiKey: d.apiKey.trim() } : {}),
          clearApiKey: d.clearApiKey,
          baseUrl: d.baseUrl.trim(),
          model: d.model.trim(),
          authStyle: d.authStyle,
          modelProviderId: d.modelProviderId.trim(),
          wireApi: d.wireApi,
          extraEnv: parseExtraEnvText(d.extraEnvText),
        }),
      });
      const res = await readJsonResponse<HostAgentApiResponse & { error?: string }>(
        response,
        tr("保存 API 配置失败", "Failed to save API configuration"),
      );
      if (!response.ok) throw new Error(res.error || tr("保存失败", "Save failed"));
      setData(res);
      setDrafts((prev) =>
        prev ? { ...prev, [provider]: toDraft(res.providers[provider]) } : prev,
      );
      setNotice({
        kind: "success",
        text: tr(
          `已保存 ${hostLabel(activeHost)} 的 ${provider} API 配置（凭据仅留在该主机 0600 文件中，新启动会话自动生效）。`,
          `Saved ${provider} API config on ${hostLabel(activeHost)} (0600 file on host).`,
        ),
      });
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusyKey("");
    }
  }

  async function testProvider(provider: AgentApiProvider) {
    if (!drafts) return;
    const d = drafts[provider];
    setBusyKey(`test:${provider}`);
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/agent-api/test"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: activeHost,
          provider,
          ...(d.apiKey.trim() ? { apiKey: d.apiKey.trim() } : {}),
          baseUrl: d.baseUrl.trim(),
          authStyle: d.authStyle,
        }),
      });
      const res = await readJsonResponse<TestResult & { error?: string }>(
        response,
        tr("连通性测试失败", "Connectivity test failed"),
      );
      if (!response.ok) throw new Error(res.error || tr("测试失败", "Test failed"));
      setTestResults((prev) => ({ ...prev, [provider]: res }));
    } catch (error) {
      setTestResults((prev) => ({
        ...prev,
        [provider]: { ok: false, error: (error as Error).message },
      }));
    } finally {
      setBusyKey("");
    }
  }

  async function syncApiAcrossHosts() {
    if (!syncHosts.length || !syncProviders.length) return;
    setBusyKey("sync:hosts");
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/agent-api/sync"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sourceHost: activeHost,
          targetHosts: syncHosts,
          providers: syncProviders,
        }),
      });
      const res = await readJsonResponse<{
        synced?: Record<string, Record<string, { ok: boolean; error?: string }>>;
        error?: string;
      }>(response, tr("跨主机同步 API 配置失败", "Failed to sync API config"));
      if (!response.ok) throw new Error(res.error || tr("同步失败", "Sync failed"));
      const failures: string[] = [];
      for (const [prov, hostsMap] of Object.entries(res.synced || {})) {
        for (const [h, st] of Object.entries(hostsMap)) {
          if (!st.ok) failures.push(`${prov}@${h}: ${st.error}`);
        }
      }
      if (failures.length) {
        setNotice({
          kind: "error",
          text: tr(`部分同步失败：${failures.join("；")}`, `Partial failures: ${failures.join("; ")}`),
        });
      } else {
        setNotice({
          kind: "success",
          text: tr(
            `已安全同步 ${syncProviders.join(", ")} 的 API 配置到 ${syncHosts.map((h) => hostLabel(h)).join(", ")}。`,
            `Synced ${syncProviders.join(", ")} API config to ${syncHosts.map((h) => hostLabel(h)).join(", ")}.`,
          ),
        });
      }
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusyKey("");
    }
  }

  const otherReachableHosts = selectableHosts.filter(
    (h) => h.alias !== activeHost && h.reachable,
  );

  return (
    <div className="settings-hub-body" data-testid="api-config-settings-tab">
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <h2>
              <Webhook size={16} />
              {tr("Agent 模型 API 凭据与中转配置", "Agent Model API Keys & Custom Endpoints")}
            </h2>
            <p>
              {tr(
                "按主机统一配置 Claude Code、Codex 与 Antigravity / Gemini 的自定义 API Key、中转 Base URL、默认模型与额外环境变量。读取接口全程脱敏，关闭开关即可无损恢复原 OAuth 订阅登录。",
                "Configure per-host custom API keys, relay base URLs, default models, and extra env vars for Claude Code, Codex, and Antigravity / Gemini. Reads are always masked, and disabling restores native OAuth cleanly.",
              )}
            </p>
          </div>
          <button
            type="button"
            className="center-secondary"
            disabled={loading}
            onClick={() => void loadHostApi(activeHost)}
          >
            <RefreshCw size={14} className={loading ? "is-spinning" : ""} />
            {tr("刷新状态", "Refresh")}
          </button>
        </div>

        <div className="settings-host-pills">
          {selectableHosts.map((h) => (
            <button
              key={h.alias}
              type="button"
              className={`settings-host-pill ${activeHost === h.alias ? "active" : ""}`}
              onClick={() => setSelectedHost(h.alias)}
            >
              <span className={`dot ${h.reachable ? "online" : ""}`} />
              <span>{hostLabel(h.alias)}</span>
            </button>
          ))}
        </div>

        {data && (
          <div className="skills-summary-badges">
            <span className="settings-badge ok">
              <ShieldCheck size={12} />
              {tr("脱敏保护已启用（仅 0600 落盘目标主机）", "Masked reads · 0600 on target host")}
            </span>
            <span className="settings-badge">
              {data.envFileExists
                ? tr(`环境文件已生效：${data.envFilePath}`, `Active env file: ${data.envFilePath}`)
                : tr("当前全部使用 OAuth 默认登录（未生成自定义 API 环境文件）", "All using OAuth default (no env override file)")}
            </span>
          </div>
        )}

        {notice && (
          <div
            className={`skills-notice ${notice.kind === "success" ? "is-success" : "is-error"}`}
            role={notice.kind === "error" ? "alert" : "status"}
          >
            {notice.kind === "success" ? <Check size={14} /> : <AlertTriangle size={14} />}
            <span>{notice.text}</span>
          </div>
        )}
      </div>

      {loading && !drafts ? (
        <div className="settings-card">
          <p className="trusted-devices-empty">
            <LoaderCircle size={14} className="is-spinning" />{" "}
            {tr("正在读取主机 API 配置…", "Loading host API configuration…")}
          </p>
        </div>
      ) : drafts && data ? (
        <div className="api-provider-grid">
          {PROVIDER_META.map((meta) => {
            const state = data.providers[meta.id];
            const d = drafts[meta.id];
            const testRes = testResults[meta.id];
            return (
              <article key={meta.id} className="settings-card api-provider-card">
                <div className="settings-card-head">
                  <div>
                    <h3 style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <AgentLogo provider={meta.id} size={18} />
                      <span>{meta.title}</span>
                    </h3>
                    <p>{tr(meta.nativeHintZh, meta.nativeHintEn)}</p>
                  </div>
                  <label className="provider-toggle">
                    <input
                      type="checkbox"
                      checked={d.enabled}
                      onChange={(e) => patchDraft(meta.id, { enabled: e.target.checked })}
                    />
                    {d.enabled ? tr("已启用 API 模式", "API Enabled") : tr("使用 OAuth 默认", "OAuth Default")}
                  </label>
                </div>

                <div className="skills-summary-badges">
                  <span className={`settings-badge ${state.hasApiKey ? "ok" : ""}`}>
                    {state.hasApiKey
                      ? tr(`已保存密钥：${state.maskedKey}`, `Saved key: ${state.maskedKey}`)
                      : tr("未设置 API Key", "No API key saved")}
                  </span>
                  {state.nativeDetected && state.nativeSummary && (
                    <span className="settings-badge">
                      {tr("检测到原生配置：", "Native: ")}
                      {state.nativeSummary}
                    </span>
                  )}
                </div>

                <div className="api-form-grid">
                  <label className="span-full">
                    {tr("API Key（留空保持现有密钥不变）", "API Key (leave blank to keep saved key)")}
                    <div className="api-secret-row">
                      <input
                        type={showKey[meta.id] ? "text" : "password"}
                        autoComplete="off"
                        value={d.apiKey}
                        onChange={(e) =>
                          patchDraft(meta.id, { apiKey: e.target.value, clearApiKey: false })
                        }
                        placeholder={state.maskedKey || meta.keyPlaceholder}
                      />
                      <button
                        type="button"
                        className="center-secondary"
                        onClick={() =>
                          setShowKey((prev) => ({ ...prev, [meta.id]: !prev[meta.id] }))
                        }
                        aria-label={tr("显示或隐藏密钥", "Toggle secret visibility")}
                      >
                        {showKey[meta.id] ? <EyeOff size={14} /> : <Eye size={14} />}
                      </button>
                      {state.hasApiKey && (
                        <label className="skills-check-pill">
                          <input
                            type="checkbox"
                            checked={d.clearApiKey}
                            onChange={(e) =>
                              patchDraft(meta.id, {
                                clearApiKey: e.target.checked,
                                ...(e.target.checked ? { apiKey: "" } : {}),
                              })
                            }
                          />
                          <span>{tr("清空密钥", "Clear key")}</span>
                        </label>
                      )}
                    </div>
                  </label>

                  <label>
                    {tr("自定义 Base URL / 中转地址（可选）", "Custom Base URL / Relay (optional)")}
                    <input
                      value={d.baseUrl}
                      onChange={(e) => patchDraft(meta.id, { baseUrl: e.target.value })}
                      placeholder={meta.defaultUrl}
                    />
                  </label>

                  <label>
                    {tr("默认模型覆盖（可选）", "Default Model Override (optional)")}
                    <input
                      value={d.model}
                      onChange={(e) => patchDraft(meta.id, { model: e.target.value })}
                      placeholder={tr("留空沿用 CLI 默认模型", "Empty: CLI default")}
                    />
                  </label>

                  {meta.id === "claude" && (
                    <label>
                      {tr("鉴权头格式", "Auth Header Style")}
                      <select
                        value={d.authStyle}
                        onChange={(e) =>
                          patchDraft(meta.id, {
                            authStyle: e.target.value === "bearer" ? "bearer" : "api_key",
                          })
                        }
                      >
                        <option value="api_key">ANTHROPIC_API_KEY (x-api-key)</option>
                        <option value="bearer">ANTHROPIC_AUTH_TOKEN (Bearer 中转常用)</option>
                      </select>
                    </label>
                  )}

                  {meta.id === "codex" && (
                    <>
                      <label>
                        {tr("Codex Provider ID", "Codex Provider ID")}
                        <input
                          value={d.modelProviderId}
                          onChange={(e) => patchDraft(meta.id, { modelProviderId: e.target.value })}
                          placeholder="scope_custom"
                        />
                      </label>
                      <label>
                        {tr("协议类型 (wire_api)", "Wire API")}
                        <select
                          value={d.wireApi}
                          onChange={(e) =>
                            patchDraft(meta.id, {
                              wireApi: e.target.value === "chat" ? "chat" : "responses",
                            })
                          }
                        >
                          <option value="responses">responses (推荐 / Codex 原生)</option>
                          <option value="chat">chat (OpenAI Chat Completions 兼容)</option>
                        </select>
                      </label>
                    </>
                  )}

                  <label className="span-full">
                    {tr("额外环境变量（每行 KEY=VALUE，可选）", "Extra Env Vars (KEY=VALUE per line, optional)")}
                    <textarea
                      rows={2}
                      className="skills-code-editor"
                      value={d.extraEnvText}
                      onChange={(e) => patchDraft(meta.id, { extraEnvText: e.target.value })}
                      placeholder={
                        meta.id === "claude"
                          ? "API_TIMEOUT_MS=600000"
                          : meta.id === "codex"
                            ? "OPENAI_ORG_ID=org-..."
                            : "GOOGLE_CLOUD_LOCATION=us-central1"
                      }
                    />
                  </label>
                </div>

                {testRes && (
                  <div className={`skills-notice ${testRes.ok ? "is-success" : "is-error"}`}>
                    {testRes.ok ? <Check size={14} /> : <AlertTriangle size={14} />}
                    <span>
                      {testRes.ok
                        ? tr(
                            `连通成功 · HTTP ${testRes.statusCode} · ${testRes.latencyMs}ms${testRes.modelsSample?.length ? ` · 样例模型：${testRes.modelsSample.slice(0, 4).join(", ")}` : ""}`,
                            `Connected · HTTP ${testRes.statusCode} · ${testRes.latencyMs}ms`,
                          )
                        : tr(
                            `连通失败${testRes.statusCode ? ` (HTTP ${testRes.statusCode})` : ""}：${testRes.error || "未知错误"}`,
                            `Failed${testRes.statusCode ? ` (HTTP ${testRes.statusCode})` : ""}: ${testRes.error || "unknown error"}`,
                          )}
                    </span>
                  </div>
                )}

                <div className="trusted-devices-footer">
                  <button
                    type="button"
                    className="center-secondary"
                    disabled={Boolean(busyKey)}
                    onClick={() => void testProvider(meta.id)}
                  >
                    {busyKey === `test:${meta.id}` ? (
                      <LoaderCircle size={14} className="is-spinning" />
                    ) : (
                      <Activity size={14} />
                    )}
                    {tr("测试连通性", "Test Connection")}
                  </button>
                  <button
                    type="button"
                    className="center-primary"
                    disabled={Boolean(busyKey)}
                    onClick={() => void saveProvider(meta.id)}
                  >
                    {busyKey === `save:${meta.id}` ? (
                      <LoaderCircle size={14} className="is-spinning" />
                    ) : (
                      <Save size={14} />
                    )}
                    {tr(`保存 ${meta.title} 配置`, `Save ${meta.title}`)}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      ) : null}

      {otherReachableHosts.length > 0 && data && (
        <div className="settings-card">
          <div className="settings-card-head">
            <div>
              <h3>
                <Send size={15} />
                {tr("跨主机安全同步 API 配置", "Secure Cross-Host API Config Sync")}
              </h3>
              <p>
                {tr(
                  `将 ${hostLabel(activeHost)} 已保存的 API 配置经由 Bridge 内存与 SSH 管道直接同步到目标主机 0600 文件（不会经由浏览器暴露明文密钥；陌生机器请谨慎同步 Claude 凭据）。`,
                  `Sync saved API configs directly host-to-host via Bridge SSH stdin (never exposes plaintext keys to the browser).`,
                )}
              </p>
            </div>
          </div>
          <div className="skills-toolbar">
            <div className="skills-target-group">
              <span className="skills-toolbar-label">{tr("要同步的 Agent：", "Providers:")}</span>
              {PROVIDER_META.map((m) => (
                <label key={m.id} className="skills-check-pill">
                  <input
                    type="checkbox"
                    checked={syncProviders.includes(m.id)}
                    onChange={() =>
                      setSyncProviders((prev) =>
                        prev.includes(m.id) ? prev.filter((x) => x !== m.id) : [...prev, m.id],
                      )
                    }
                  />
                  <span>{m.title}</span>
                </label>
              ))}
            </div>
            <div className="skills-target-group">
              <span className="skills-toolbar-label">{tr("目标主机：", "Target hosts:")}</span>
              {otherReachableHosts.map((h) => (
                <label key={h.alias} className="skills-check-pill">
                  <input
                    type="checkbox"
                    checked={syncHosts.includes(h.alias)}
                    onChange={() =>
                      setSyncHosts((prev) =>
                        prev.includes(h.alias)
                          ? prev.filter((x) => x !== h.alias)
                          : [...prev, h.alias],
                      )
                    }
                  />
                  <span>{hostLabel(h.alias)}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="trusted-devices-footer">
            <button
              type="button"
              className="center-primary"
              disabled={!syncHosts.length || !syncProviders.length || Boolean(busyKey)}
              onClick={() => void syncApiAcrossHosts()}
            >
              {busyKey === "sync:hosts" ? (
                <LoaderCircle size={14} className="is-spinning" />
              ) : (
                <Send size={14} />
              )}
              {tr("立即跨主机同步 API 配置", "Sync API Configs Now")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
