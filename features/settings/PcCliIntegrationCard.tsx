"use client";
import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, RefreshCw, Terminal, Zap } from "lucide-react";
import { AgentLogo } from "@/components/agent-logo";
import { bridgeUrl } from "@/features/workspace/shared";
import { readJsonResponse } from "@/lib/http-json";
import { useLocale } from "@/lib/i18n";

type LocalCliEntry = {
  id: "codex" | "claude" | "antigravity";
  name: string;
  installed: boolean;
  flavor: string | null;
  nativeCli?: boolean;
  executable: string | null;
  version: string | null;
  loggedIn: boolean;
  authMethod: string;
  email: string;
  mcpConfigured: boolean;
  mcpConfigPath: string;
  protocolConfigured: boolean;
  instructionPath: string;
  skillsDir: string;
  skillsCount: number;
};

type LocalClisPayload = {
  ok: boolean;
  platform: string;
  homeDir: string;
  allUnified: boolean;
  canonicalSkillsDir: string;
  canonicalSkillsCount: number;
  mirroredSkills?: number;
  clis: {
    codex: LocalCliEntry;
    claude: LocalCliEntry;
    gemini: LocalCliEntry;
  };
};

function compactPath(filePath: string | null, homeDir: string): string {
  if (!filePath) return "";
  const normFile = filePath.replace(/\\/g, "/");
  const normHome = (homeDir || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (
    normHome &&
    normFile.toLowerCase().startsWith(`${normHome.toLowerCase()}/`)
  ) {
    return `~/${normFile.slice(normHome.length + 1)}`;
  }
  return filePath;
}

function maskEmail(raw: string): string {
  const clean = (raw || "").trim();
  const at = clean.indexOf("@");
  if (at <= 2) return clean;
  return `${clean.slice(0, 2)}…${clean.slice(Math.max(2, at - 2))}`;
}

export function PcCliIntegrationCard({
  operatorName = "",
}: {
  operatorName?: string;
}) {
  const { tr } = useLocale();
  const [data, setData] = useState<LocalClisPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [notice, setNotice] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);

  const fetchStatus = useCallback(
    async (refresh = false, signal?: AbortSignal) => {
      const res = await fetch(
        bridgeUrl(`/api/local-clis${refresh ? "?refresh=1" : ""}`),
        { cache: "no-store", signal },
      );
      const payload = await readJsonResponse<LocalClisPayload>(
        res,
        tr("无法读取本机三端 CLI 状态", "Failed to inspect local PC CLIs"),
      );
      if (!res.ok) {
        throw new Error(
          (payload as unknown as { error?: string })?.error ||
            `HTTP ${res.status}`,
        );
      }
      return payload;
    },
    [tr],
  );

  useEffect(() => {
    const controller = new AbortController();
    fetchStatus(false, controller.signal)
      .then((payload) => {
        if (!controller.signal.aborted) setData(payload);
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setNotice({ kind: "error", text: (error as Error).message });
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [fetchStatus]);

  async function handleRefresh() {
    if (loading || syncing) return;
    setLoading(true);
    try {
      const payload = await fetchStatus(true);
      setData(payload);
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setLoading(false);
    }
  }

  async function handleUnify() {
    if (syncing) return;
    setSyncing(true);
    setNotice(null);
    try {
      const res = await fetch(bridgeUrl("/api/local-clis/sync"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operatorName }),
      });
      const payload = await readJsonResponse<LocalClisPayload>(
        res,
        tr("本机三端 CLI 打通失败", "Failed to unify local PC CLIs"),
      );
      if (!res.ok) {
        throw new Error(
          (payload as unknown as { error?: string })?.error ||
            `HTTP ${res.status}`,
        );
      }
      setData(payload);
      setNotice({
        kind: "success",
        text: tr(
          "已完成本机 Codex CLI、Claude Code CLI 与 Gemini / AGY CLI 的跨模型 MCP、协作协议与 Skills 目录统一打通。",
          "Unified cross-model MCP, collaboration protocols, and Skills directories across local Codex, Claude Code, and Gemini / AGY CLIs.",
        ),
      });
    } catch (error) {
      setNotice({
        kind: "error",
        text: (error as Error).message,
      });
    } finally {
      setSyncing(false);
    }
  }

  const rows: LocalCliEntry[] = data
    ? [data.clis.codex, data.clis.claude, data.clis.gemini]
    : [];

  return (
    <div className="settings-card" data-testid="pc-cli-integration-card">
      <div className="settings-card-head">
        <div>
          <h2>
            <Terminal size={16} />
            {tr(
              "本机 PC 三端 CLI 统一打通（Codex / Claude / Gemini）",
              "Local PC 3-CLI Unification (Codex / Claude / Gemini)",
            )}
          </h2>
          <p>
            {tr(
              "自动探测本机安装的 Codex CLI、Claude Code CLI 与 Gemini CLI / AGY，统一接入跨模型 Subagent MCP、点对点会话协调协议、Skills 共享目录与本机交互会话。",
              "Auto-discovers local Codex, Claude Code, and Gemini / AGY CLIs, unifying cross-model Subagent MCP, peer coordination rules, shared Skills, and native local interactive sessions.",
            )}
          </p>
        </div>
        <div className="cli-maint-actions">
          <button
            type="button"
            className="settings-icon-btn"
            disabled={loading || syncing}
            title={tr("重新探测本机 CLI", "Re-scan local CLIs")}
            aria-label={tr("重新探测本机 CLI", "Re-scan local CLIs")}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw size={14} className={loading ? "is-spinning" : ""} />
          </button>
          <button
            type="button"
            className="center-primary"
            data-testid="pc-cli-unify-btn"
            disabled={syncing}
            onClick={() => void handleUnify()}
          >
            {syncing ? (
              <RefreshCw size={14} className="is-spinning" />
            ) : data?.allUnified ? (
              <CheckCircle2 size={14} />
            ) : (
              <Zap size={14} />
            )}
            {syncing
              ? tr("正在打通三端…", "Unifying CLIs…")
              : data?.allUnified
                ? tr("重新同步三端配置", "Re-sync all 3 CLIs")
                : tr("一键打通本机三端 CLI", "Unify all 3 local CLIs")}
          </button>
        </div>
      </div>

      {rows.length > 0 && (
        <div className="cli-maint-list">
          {rows.map((cli) => (
            <div
              className="cli-maint-row"
              key={`${cli.id}-${cli.name}`}
              data-testid={`pc-cli-row-${cli.id}`}
            >
              <div className="cli-maint-main">
                <div className="cli-maint-identity">
                  <AgentLogo provider={cli.id} />
                  <strong>{cli.name}</strong>
                  <span
                    className={`settings-badge ${cli.installed ? "ok" : ""}`}
                  >
                    {cli.installed
                      ? cli.version || tr("已安装", "Installed")
                      : tr("未安装", "Not installed")}
                  </span>
                  <span
                    className={`settings-badge ${cli.loggedIn ? "ok" : ""}`}
                  >
                    {cli.loggedIn
                      ? cli.email
                        ? `${maskEmail(cli.email)}`
                        : cli.authMethod || tr("已认证", "Authenticated")
                      : tr("待登录 / 待配 Key", "Auth pending")}
                  </span>
                </div>
                <div className="cli-maint-identity">
                  <span
                    className={`settings-badge ${cli.mcpConfigured ? "ok" : ""}`}
                    title={cli.mcpConfigPath}
                  >
                    {cli.mcpConfigured
                      ? tr("MCP 已打通", "MCP ready")
                      : tr("MCP 未配置", "MCP unconfigured")}
                  </span>
                  <span
                    className={`settings-badge ${cli.protocolConfigured ? "ok" : ""}`}
                    title={cli.instructionPath}
                  >
                    {cli.protocolConfigured
                      ? tr("协议已同步", "Protocol synced")
                      : tr("协议未同步", "Protocol pending")}
                  </span>
                  <span className="settings-badge" title={cli.skillsDir}>
                    {tr(
                      `Skills ${cli.skillsCount}`,
                      `${cli.skillsCount} skills`,
                    )}
                  </span>
                </div>
              </div>
              <p className="cli-maint-meta">
                {cli.executable
                  ? `${tr("路径", "Binary")}: ${compactPath(cli.executable, data?.homeDir || "")} · ${tr("规则", "Rules")}: ${compactPath(cli.instructionPath, data?.homeDir || "")}`
                  : tr(
                      cli.id === "codex"
                        ? "未检测到 Codex CLI（可执行 npm i -g @openai/codex 安装），配置文件仍可预同步。"
                        : cli.id === "claude"
                          ? "未检测到 Claude Code CLI（可执行 npm i -g @anthropic-ai/claude-code 安装），配置文件仍可预同步。"
                          : "未检测到 Gemini CLI / AGY（可执行 npm i -g @google/gemini-cli 安装），配置文件仍可预同步。",
                      "CLI binary not detected yet; MCP & instruction files can still be pre-configured.",
                    )}
              </p>
            </div>
          ))}
        </div>
      )}

      {notice && (
        <p
          className={`settings-status-banner ${notice.kind}`}
          data-testid="pc-cli-notice"
        >
          {notice.text}
        </p>
      )}
    </div>
  );
}
