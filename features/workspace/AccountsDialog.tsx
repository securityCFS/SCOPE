"use client";
import { AgyNickname, useAgyAccountName } from "@/features/conversation/agy-accounts";
import { hostLabel, LOCAL_HOST } from "@/lib/execution-host";
import { useEffect, useRef, useState } from "react";
import { AgentLogo } from "@/components/agent-logo";
import { ChoiceMenu } from "@/components/choice-menu";
import { QuotaMeterCard } from "@/components/quota-meter";
import { quotaHeadline } from "@/lib/account-quota";
import { readJsonResponse } from "@/lib/http-json";
import { useLocale } from "@/lib/i18n";
import { AccountProfileList } from "../accounts/AccountProfileList";
import { DeviceLoginCard } from "../accounts/DeviceLoginCard";
import "../accounts/accounts.css";
import {
  Check,
  Copy,
  KeyRound,
  LoaderCircle,
  RefreshCw,
  Save,
  SquareTerminal,
  Trash2,
  X,
} from "lucide-react";
import { bridgeUrl, hostRuntimeConfig } from "./shared";
import type {
  AntigravityAuthStatus,
  ClaudeAuthStatus,
  HostQuotasResponse,
  ProviderAuthStatusesResponse,
} from "./types";
import type { WorkspaceController } from "./use-workspace-controller";

type AccountProviderTab = "codex" | "claude" | "antigravity";

function formatLoginExpiry(iso: string | undefined) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatClaudePlan(tier?: string, sub?: string) {
  const key = (tier || sub || "").trim().toLowerCase();
  if (key === "max_20x") return "Claude Max (20x)";
  if (key === "max_5x") return "Claude Max (5x)";
  if (key === "max") return "Claude Max";
  if (key === "pro") return "Claude Pro";
  if (key === "team") return "Claude Team";
  if (key === "enterprise") return "Claude Enterprise";
  return tier || sub || "";
}

export function AccountsDialog({
  accountProfilesOpen,
  setAccountProfilesOpen,
  accountHost,
  accountHostRef,
  setAccountHost,
  setAccountProfiles,
  snapshot,
  accountProfilesLoading,
  loadAccountProfiles,
  accountProfiles,
  profileNameDraft,
  setProfileNameDraft,
  busyAction,
  saveCurrentAccountProfile,
  deviceLoginJob,
  startDeviceLogin,
  closeDeviceLogin,
  copy,
  copied,
  activateAuthProfile,
  deleteAuthProfile,
  restartHostSessionsForAccount,
  authRestartJob,
  setSshTerminalTarget,
  actionNotice,
  setActionNotice,
  defaultProvider = "codex",
}: Pick<
  WorkspaceController,
  | "accountProfilesOpen"
  | "setAccountProfilesOpen"
  | "accountHost"
  | "accountHostRef"
  | "setAccountHost"
  | "setAccountProfiles"
  | "snapshot"
  | "accountProfilesLoading"
  | "loadAccountProfiles"
  | "accountProfiles"
  | "profileNameDraft"
  | "setProfileNameDraft"
  | "busyAction"
  | "saveCurrentAccountProfile"
  | "deviceLoginJob"
  | "startDeviceLogin"
  | "closeDeviceLogin"
  | "copy"
  | "copied"
  | "activateAuthProfile"
  | "deleteAuthProfile"
  | "restartHostSessionsForAccount"
  | "authRestartJob"
  | "setSshTerminalTarget"
  | "actionNotice"
  | "setActionNotice"
> & {
  defaultProvider?: AccountProviderTab;
}) {
  const { locale, tr } = useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  const [tabOverride, setTabOverride] = useState<{
    sessionKey: string;
    tab: AccountProviderTab;
  } | null>(null);
  const [quotasState, setQuotasState] = useState<{
    requestKey: string;
    data: HostQuotasResponse | null;
    error: string;
  } | null>(null);
  const [providersState, setProvidersState] = useState<{
    requestKey: string;
    data: ProviderAuthStatusesResponse | null;
    error: string;
  } | null>(null);
  const [quotaRefreshSeq, setQuotaRefreshSeq] = useState(0);
  const [addSectionOverride, setAddSectionOverride] = useState<{
    host: string;
    open: boolean;
  } | null>(null);
  const [agySwitchBusy, setAgySwitchBusy] = useState<string | null>(null);
  const [confirmClearDefaultHost, setConfirmClearDefaultHost] = useState("");
  const [agySwitchStatus, setAgySwitchStatus] = useState<{
    host: string;
    kind: "success" | "error";
    text: string;
  } | null>(null);
  const dialogSessionKey = `${accountProfilesOpen ? "open" : "closed"}:${defaultProvider}`;
  const activeTab: AccountProviderTab =
    tabOverride?.sessionKey === dialogSessionKey
      ? tabOverride.tab
      : defaultProvider;
  const completedLoginKey =
    deviceLoginJob?.status === "completed" && deviceLoginJob.host === accountHost
      ? deviceLoginJob.id
      : "";
  const quotaRequestKey =
    accountProfilesOpen && accountHost
      ? `${accountHost}:${quotaRefreshSeq}:${completedLoginKey}`
      : "";
  useEffect(() => {
    if (accountProfilesOpen) dialog.current?.showModal();
  }, [accountProfilesOpen]);
  useEffect(() => {
    if (!accountProfilesOpen || !accountHost) return;
    const controller = new AbortController();
    const query =
      `/api/auth/quota?host=${encodeURIComponent(accountHost)}&all=1` +
      `${quotaRefreshSeq > 0 || completedLoginKey ? "&refresh=1" : ""}`;
    fetch(bridgeUrl(query), {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (response) => {
        const result = await readJsonResponse<
          HostQuotasResponse & { error?: string }
        >(response, "读取账号额度失败");
        if (controller.signal.aborted) return;
        if (!response.ok) {
          throw new Error(result.error || "读取账号额度失败");
        }
        setQuotasState({
          requestKey: quotaRequestKey,
          data: result,
          error: result.error || "",
        });
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        setQuotasState({
          requestKey: quotaRequestKey,
          data: null,
          error: (failure as Error).message,
        });
      });
    return () => controller.abort();
  }, [accountProfilesOpen, accountHost, quotaRefreshSeq, completedLoginKey, quotaRequestKey]);
  useEffect(() => {
    if (!accountProfilesOpen || !accountHost) return;
    const controller = new AbortController();
    const query =
      `/api/auth/providers?host=${encodeURIComponent(accountHost)}` +
      `${quotaRefreshSeq > 0 ? "&refresh=1" : ""}`;
    fetch(bridgeUrl(query), {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (response) => {
        const result = await readJsonResponse<
          ProviderAuthStatusesResponse & { error?: string }
        >(response, "读取 Agent 登录状态失败");
        if (controller.signal.aborted) return;
        if (!response.ok) {
          throw new Error(result.error || "读取 Agent 登录状态失败");
        }
        setProvidersState({
          requestKey: quotaRequestKey,
          data: result,
          error: "",
        });
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        setProvidersState({
          requestKey: quotaRequestKey,
          data: null,
          error: (failure as Error).message,
        });
      });
    return () => controller.abort();
  }, [accountProfilesOpen, accountHost, quotaRefreshSeq, quotaRequestKey]);
  const quotasLoading = Boolean(
    quotaRequestKey && quotasState?.requestKey !== quotaRequestKey,
  );
  const providersLoading = Boolean(
    quotaRequestKey && providersState?.requestKey !== quotaRequestKey,
  );
  const activeHostQuotas =
    quotasState?.data?.host === accountHost ? quotasState.data : null;
  const activeQuotasError =
    quotasState?.requestKey === quotaRequestKey ? quotasState.error : "";
  const activeProviders =
    providersState?.data?.host === accountHost ? providersState.data : null;
  const activeProvidersError =
    providersState?.requestKey === quotaRequestKey ? providersState.error : "";
  const claudeAuth = activeProviders?.claude || null;
  const agyAuth = activeProviders?.antigravity || null;
  const agyName = useAgyAccountName(accountHost || "");
  const activeAgyProfile =
    hostRuntimeConfig(snapshot.management, accountHost).defaultAgyProfile ||
    agyAuth?.activeProfile ||
    "";
  const effectiveAgyAuth = activeAgyProfile
    ? agyAuth?.profiles?.find((p) => p.profile === activeAgyProfile) || agyAuth
    : agyAuth;
  function providerTag(auth: ClaudeAuthStatus | AntigravityAuthStatus | null) {
    if (!auth && providersLoading) return "…";
    if (!auth || auth.error) return tr("状态未知", "Unknown");
    if (!auth.loggedIn) {
      return auth.installed ? tr("未登录", "Signed out") : tr("未安装", "Not installed");
    }
    const quota = quotaHeadline(auth.quota);
    return quota
      ? tr(`剩 ${quota.remainingPercent}%`, `${quota.remainingPercent}% left`)
      : tr("已登录", "Signed in");
  }
  const selectedHostInfo = snapshot.hosts.find(
    (candidate) => candidate.alias === accountHost,
  );
  const isLocalHost =
    accountHost === LOCAL_HOST || Boolean(accountProfiles?.local);
  const supportsProfileManagement =
    accountProfiles?.supportsProfileManagement ??
    (!isLocalHost || Boolean(selectedHostInfo?.nativeCliSupported));
  const addSectionOpen =
    addSectionOverride?.host === accountHost
      ? addSectionOverride.open
      : Boolean(
          accountProfiles &&
            (!accountProfiles.profiles.length ||
              !accountProfiles.defaultAuthPresent),
        );
  const deviceLoginActive = Boolean(
    deviceLoginJob && ["starting", "waiting"].includes(deviceLoginJob.status),
  );
  const refreshingAny =
    accountProfilesLoading || quotasLoading || providersLoading;
  async function activateAgyProfile(profile: string) {
    if (!accountHost || agySwitchBusy !== null) return;
    setAgySwitchBusy(profile || "__default__");
    setAgySwitchStatus(null);
    try {
      const response = await fetch(bridgeUrl("/api/auth/agy-profiles/activate"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host: accountHost, profile }),
      });
      const result = await readJsonResponse<{
        ok?: boolean;
        activeProfile?: string;
        error?: string;
      }>(response, "切换 Antigravity 账号失败");
      if (!response.ok) {
        throw new Error(result.error || "切换 Antigravity 账号失败");
      }
      const matched = profile
        ? agyAuth?.profiles?.find((p) => p.profile === profile)
        : agyAuth;
      const label = profile
        ? `${agyName(matched, 1)}${matched?.email ? ` (${matched.email})` : ""}`
        : `${tr("默认账号", "Default")}${matched?.email ? ` (${matched.email})` : ""}`;
      const msg = tr(
        `${hostLabel(accountHost, locale)} 新建对话和任务将使用 ${label}，已有对话保持原账号。`,
        `Active Antigravity profile on ${hostLabel(accountHost, locale)} set to ${label}. New AGY sessions and workbench tasks will use it by default.`,
      );
      setAgySwitchStatus({ host: accountHost, kind: "success", text: msg });
      setActionNotice({ kind: "success", text: msg });
      setProvidersState((prev) =>
        prev?.data?.host === accountHost && prev.data.antigravity
          ? {
              ...prev,
              data: {
                ...prev.data,
                antigravity: {
                  ...prev.data.antigravity,
                  activeProfile: profile,
                },
              },
            }
          : prev,
      );
    } catch (cause) {
      const msg = (cause as Error).message || "切换 Antigravity 账号失败";
      setAgySwitchStatus({ host: accountHost, kind: "error", text: msg });
      setActionNotice({ kind: "error", text: msg });
    } finally {
      setAgySwitchBusy(null);
    }
  }
  function openProviderLoginTerminal(providerLabel: string, command: string) {
    if (!accountHost || isLocalHost) return;
    void copy(command, `login:${command}`);
    setAccountProfilesOpen(false);
    setSshTerminalTarget({ host: accountHost, cwd: "", tmuxSession: "" });
    setActionNotice({
      kind: "success",
      text: `已打开 ${accountHost} 的 SSH 终端并复制 ${command}，粘贴回车即可完成 ${providerLabel} 登录。`,
    });
  }
  const savedActive = accountProfiles?.profiles.find(
    (profile) => profile.active,
  );
  const activeCodexQuota =
    (accountProfiles?.activeProfile
      ? activeHostQuotas?.profileQuotas?.[accountProfiles.activeProfile]?.quota
      : null) ||
    activeHostQuotas?.currentQuota ||
    null;
  const accountMismatch = Boolean(
    savedActive?.account?.email &&
    accountProfiles?.currentAccount?.email &&
    savedActive.account.email.toLowerCase() !==
      accountProfiles.currentAccount.email.toLowerCase(),
  );
  return (
    <>
      {accountProfilesOpen && (
        <dialog
          ref={dialog}
          className="account-profile-modal"
          aria-labelledby="account-dialog-title"
          onCancel={(event) => {
            event.preventDefault();
            setAccountProfilesOpen(false);
          }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget)
              setAccountProfilesOpen(false);
          }}
        >
          <div className="account-dialog-head">
            <div>
              <h2 id="account-dialog-title">{tr("账号管理", "Accounts & Quotas")}</h2>
              <p>
                {tr(
                  "查看所选设备的 Codex、Claude Code 与 Antigravity 登录状态；凭据保留在对应设备上。",
                  "Inspect Codex, Claude Code, and Antigravity logins and live quotas; credentials stay on each host.",
                )}
              </p>
            </div>
            <button
              type="button"
              aria-label={tr("关闭账号管理", "Close accounts")}
              onClick={() => setAccountProfilesOpen(false)}
            >
              <X size={17} />
            </button>
          </div>
          <div className="account-profile-toolbar">
            <ChoiceMenu
              label={tr("账号所在设备", "Target host")}
              value={accountHost}
              onChange={(host) => {
                accountHostRef.current = host;
                setAccountHost(host);
                setAccountProfiles(null);
                setQuotasState(null);
                setProvidersState(null);
                setQuotaRefreshSeq(0);
              }}
              options={snapshot.hosts
                .filter((host) => host.reachable)
                .map((host) => ({
                  value: host.alias,
                  label: hostLabel(host.alias, locale),
                  description: tr(`${host.agents.length} 个 Codex 会话`, `${host.agents.length} Codex sessions`),
                }))}
            />
            <button
              type="button"
              className="inline-action"
              disabled={!accountHost || refreshingAny}
              onClick={() => {
                void loadAccountProfiles(accountHost);
                setQuotaRefreshSeq((value) => value + 1);
              }}
            >
              <RefreshCw
                size={14}
                className={refreshingAny ? "is-spinning" : ""}
              />
              {tr("刷新", "Refresh")}
            </button>
          </div>
          <div className="account-provider-tabs">
            <div className="new-agent-choice" role="group" aria-label={tr("选择 Agent 账号类型", "Choose agent provider")}>
              {(
                [
                  {
                    id: "codex",
                    label: "Codex",
                    tag:
                      accountProfilesLoading && !accountProfiles
                        ? "…"
                        : accountProfiles?.defaultAuthPresent || savedActive?.ready
                          ? quotaHeadline(activeCodexQuota)
                            ? tr(
                                `剩 ${quotaHeadline(activeCodexQuota)!.remainingPercent}%`,
                                `${quotaHeadline(activeCodexQuota)!.remainingPercent}% left`,
                              )
                            : tr("已登录", "Signed in")
                          : tr("未登录", "Signed out"),
                  },
                  {
                    id: "claude",
                    label: "Claude Code",
                    tag: providerTag(claudeAuth),
                  },
                  {
                    id: "antigravity",
                    label: "Antigravity",
                    tag: providerTag(effectiveAgyAuth),
                  },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={activeTab === item.id}
                  onClick={() =>
                    setTabOverride({ sessionKey: dialogSessionKey, tab: item.id })
                  }
                >
                  <span className="provider-tab-head">
                    <AgentLogo provider={item.id} size={15} />
                    <span>{item.label}</span>
                  </span>
                  <small className="provider-tab-pill">{item.tag}</small>
                </button>
              ))}
            </div>
          </div>
          <div className="account-profile-body">
            {actionNotice &&
              !(
                activeTab === "antigravity" &&
                agySwitchStatus?.host === accountHost &&
                agySwitchStatus.text === actionNotice.text
              ) && (
                <div
                  className={`agy-profile-notice is-${actionNotice.kind}`}
                  role={actionNotice.kind === "error" ? "alert" : "status"}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                  }}
                >
                  <span>{actionNotice.text}</span>
                  <button
                    type="button"
                    aria-label={tr("关闭提示", "Dismiss notice")}
                    onClick={() => setActionNotice(null)}
                    style={{ minHeight: 24, padding: "2px 6px" }}
                  >
                    <X size={13} />
                  </button>
                </div>
              )}
            {activeTab === "claude" && (
              <>
                <div className="current-account-card">
                  <span>
                    {tr(
                      `Claude Code 当前登录（${hostLabel(accountHost, locale)}）`,
                      `Claude Code Active Login (${hostLabel(accountHost, locale)})`,
                    )}
                  </span>
                  <strong>
                    {providersLoading && !claudeAuth
                      ? tr("正在读取…", "Loading…")
                      : !claudeAuth || claudeAuth.error
                        ? tr("读取登录状态失败", "Failed to read login status")
                        : claudeAuth.loggedIn
                          ? claudeAuth.email || tr("已登录 Claude Code", "Signed in to Claude Code")
                          : claudeAuth.installed
                            ? tr("尚未登录", "Signed out")
                            : tr("未检测到 claude CLI", "claude CLI not detected")}
                  </strong>
                  <small>
                    {claudeAuth?.loggedIn
                      ? [
                          formatClaudePlan(
                            claudeAuth.planTier,
                            claudeAuth.subscriptionType,
                          ) || tr("未返回套餐类型", "Unknown plan"),
                          claudeAuth.authMethod && claudeAuth.authMethod !== "none"
                            ? claudeAuth.authMethod
                            : "",
                          claudeAuth.orgName,
                          claudeAuth.loginExpiresAt
                            ? tr(
                                `授权到期 ${formatLoginExpiry(claudeAuth.loginExpiresAt)}`,
                                `Expires ${formatLoginExpiry(claudeAuth.loginExpiresAt)}`,
                              )
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")
                      : providersLoading && !claudeAuth
                        ? tr("正在检测本机或远端登录态…", "Checking local or remote login…")
                        : !claudeAuth || claudeAuth.error
                          ? null
                          : claudeAuth?.installed
                            ? tr("尚未登录 · 请通过下方终端执行 claude auth login", "Signed out · run claude auth login via terminal below")
                            : tr("未在目标主机检测到 claude 命令", "claude CLI not found on target host")}
                  </small>
                  {(activeProvidersError || claudeAuth?.error) && (
                    <small className="account-mismatch">
                      {activeProvidersError || claudeAuth?.error}
                    </small>
                  )}
                  <QuotaMeterCard
                    quota={claudeAuth?.quota || null}
                    loading={providersLoading}
                    error={claudeAuth?.quotaError || activeProvidersError || null}
                    compact
                    onRefresh={() => setQuotaRefreshSeq((value) => value + 1)}
                    emptyNote={
                      claudeAuth?.loggedIn
                        ? tr(
                            "暂未读取到 Claude 订阅用量窗口（API Key 模式或网络未连通时不返回 OAuth 配额）",
                            "No Claude subscription quota returned (API key mode or offline host).",
                          )
                        : tr(
                            "登录 Claude Code 后可查看 5 小时与 7 天订阅剩余额度",
                            "Sign in to Claude Code to view 5-hour and 7-day subscription quotas.",
                          )
                    }
                  />
                </div>

                <div className="provider-auth-guide">
                  <strong>{tr("登录 / 切换 Claude Code 账号", "Sign in / switch Claude Code account")}</strong>
                  <p>
                    {locale === "en" ? (
                      <>
                        Run <code>claude auth login</code> in an interactive terminal to authorize via OAuth (credentials stay in <code>~/.claude</code> on the host). SCOPE never reads Claude credentials; quotas are reported by Claude Code itself via <code>claude -p /usage</code> on the host (zero tokens).
                      </>
                    ) : (
                      <>
                        Claude Code 通过交互式终端执行{" "}
                        <code>claude auth login</code> 完成浏览器 OAuth 授权（凭据保存在目标主机{" "}
                        <code>~/.claude</code>）。SCOPE 不读取 Claude 凭据，额度由目标主机上的 Claude Code 通过{" "}
                        <code>claude -p /usage</code> 自行上报（零 Token 消耗）。
                      </>
                    )}
                  </p>
                  <div className="provider-auth-actions">
                    {!isLocalHost && (
                      <button
                        type="button"
                        className="primary-action"
                        onClick={() =>
                          openProviderLoginTerminal("Claude Code", "claude auth login")
                        }
                      >
                        <SquareTerminal size={14} />
                        {tr("打开 SSH 终端登录 / 切换", "Open SSH terminal to sign in")}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void copy("claude auth login", "claude-login")}
                    >
                      {copied === "claude-login" ? <Check size={14} /> : <Copy size={14} />}
                      {copied === "claude-login"
                        ? tr("已复制命令", "Copied")
                        : tr("复制 claude auth login", "Copy claude auth login")}
                    </button>
                    <button
                      type="button"
                      onClick={() => void copy("claude auth logout", "claude-logout")}
                    >
                      {copied === "claude-logout" ? <Check size={14} /> : <Copy size={14} />}
                      {copied === "claude-logout"
                        ? tr("已复制命令", "Copied")
                        : tr("复制退出命令", "Copy logout command")}
                    </button>
                  </div>
                </div>
              </>
            )}

            {activeTab === "antigravity" && (
              <>
                {agySwitchStatus?.host === accountHost && (
                  <div
                    className={`agy-profile-notice is-${agySwitchStatus.kind}`}
                    role="status"
                  >
                    {agySwitchStatus.text}
                  </div>
                )}
                <div
                  className={`current-account-card${!activeAgyProfile ? " is-active-profile" : ""}`}
                >
                  <div className="agy-profile-card-head">
                    <span>
                      {tr(
                        `Antigravity · ${agyName(agyAuth)}（${hostLabel(accountHost, locale)}）`,
                        `Antigravity · ${agyName(agyAuth)} (${hostLabel(accountHost, locale)})`,
                      )}
                    </span>
                    <div className="agy-profile-card-actions">
                      {!activeAgyProfile ? (
                        <span className="agy-profile-active-badge">
                          <Check size={12} />
                          {tr("新会话默认", "New chat default")}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="primary-action"
                          disabled={agySwitchBusy !== null || !agyAuth?.loggedIn}
                          onClick={() => void activateAgyProfile("")}
                        >
                          {agySwitchBusy === "__default__" ? (
                            <LoaderCircle size={13} className="is-spinning" />
                          ) : (
                            <Check size={13} />
                          )}
                          {tr("设为新会话默认", "Set as default for new chats")}
                        </button>
                      )}
                    </div>
                  </div>
                  <AgyNickname host={accountHost || ""} email={agyAuth?.email} />
                  <strong>
                    {providersLoading && !agyAuth
                      ? tr("正在读取…", "Loading…")
                      : !agyAuth || agyAuth.error
                        ? tr("读取登录状态失败", "Failed to read login status")
                        : agyAuth?.loggedIn
                          ? agyAuth.email || tr("已登录 Antigravity", "Signed in to Antigravity")
                          : agyAuth?.installed
                            ? tr("尚未登录", "Signed out")
                            : tr("未检测到 agy CLI", "agy CLI not detected")}
                  </strong>
                  <small>
                    {[
                      agyAuth?.authMethod || "Google OAuth",
                      agyAuth?.defaultModel
                        ? tr(`默认模型 ${agyAuth.defaultModel}`, `Default ${agyAuth.defaultModel}`)
                        : "",
                      agyAuth?.useG1Credits ? tr("已启用 G1 Credits", "G1 Credits enabled") : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </small>
                  {(activeProvidersError || agyAuth?.error) && (
                    <small className="account-mismatch">
                      {activeProvidersError || agyAuth?.error}
                    </small>
                  )}
                  <QuotaMeterCard
                    quota={agyAuth?.quota || null}
                    loading={providersLoading}
                    error={agyAuth?.quotaError || activeProvidersError || null}
                    compact
                    onRefresh={() => setQuotaRefreshSeq((value) => value + 1)}
                    emptyNote={
                      agyAuth?.loggedIn
                        ? tr(
                            "暂未读取到 Antigravity 额度（请确认目标主机已配置代理/网络且 agy CLI 支持 /usage）",
                            "No Antigravity quota returned (verify network/proxy and agy /usage support).",
                          )
                        : tr(
                            "登录 Antigravity 后可查看各模型分组的 5 小时与周剩余额度",
                            "Sign in to Antigravity to view per-model-group 5-hour and weekly quotas.",
                          )
                    }
                  />
                </div>

                {(agyAuth?.profiles || []).map((prof) => {
                  const profName = prof.profile || "";
                  const isActive = Boolean(profName && activeAgyProfile === profName);
                  const loginCmd =
                    profName === "acc2"
                      ? "agy2"
                      : `HOME="$HOME/.agy-profiles/${profName}" agy`;
                  return (
                    <div
                      key={profName || "extra"}
                      className={`current-account-card${isActive ? " is-active-profile" : ""}`}
                    >
                      <div className="agy-profile-card-head">
                        <span>
                          {tr(
                            `Antigravity · ${agyName(prof, 1)}（${hostLabel(accountHost, locale)}）`,
                            `Antigravity · ${agyName(prof, 1)} (${hostLabel(accountHost, locale)})`,
                          )}
                        </span>
                        <div className="agy-profile-card-actions">
                          {isActive ? (
                            <span className="agy-profile-active-badge">
                              <Check size={12} />
                              {tr("新会话默认", "New chat default")}
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="primary-action"
                              disabled={
                                agySwitchBusy !== null || !profName || !prof.loggedIn
                              }
                              title={
                                !prof.loggedIn
                                  ? tr("请先登录该独立账号", "Sign in to this profile first")
                                  : tr(
                                      `将 ${profName} 设为当前设备的默认 Antigravity 账号`,
                                      `Set ${profName} as default Antigravity account on this host`,
                                    )
                              }
                              onClick={() => void activateAgyProfile(profName)}
                            >
                              {agySwitchBusy === profName ? (
                                <LoaderCircle size={13} className="is-spinning" />
                              ) : (
                                <Check size={13} />
                              )}
                              {tr("设为新会话默认", "Set as default for new chats")}
                            </button>
                          )}
                          {!isLocalHost && profName && (
                            <button
                              type="button"
                              onClick={() =>
                                openProviderLoginTerminal(
                                  `Antigravity (${profName})`,
                                  loginCmd,
                                )
                              }
                            >
                              <SquareTerminal size={13} />
                              {tr("终端登录", "Terminal")}
                            </button>
                          )}
                        </div>
                      </div>
                      <AgyNickname host={accountHost || ""} email={prof.email} />
                      <strong>
                        {prof.loggedIn
                          ? prof.email || tr(`已登录 (${profName})`, `Signed in (${profName})`)
                          : tr("尚未登录", "Signed out")}
                      </strong>
                      <small>
                        {[
                          prof.authMethod || "Google OAuth",
                          prof.defaultModel
                            ? tr(`默认模型 ${prof.defaultModel}`, `Default ${prof.defaultModel}`)
                            : "",
                          prof.useG1Credits ? tr("已启用 G1 Credits", "G1 Credits enabled") : "",
                          profName === "acc2" ? "agy2" : `agy-profile ${profName}`,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </small>
                      {prof.error && (
                        <small className="account-mismatch">{prof.error}</small>
                      )}
                      <QuotaMeterCard
                        quota={prof.quota || null}
                        loading={providersLoading}
                        error={prof.quotaError || null}
                        compact
                        onRefresh={() => setQuotaRefreshSeq((value) => value + 1)}
                        emptyNote={tr(
                          `独立配置 ${profName} 暂未返回额度`,
                          `No quota returned for profile ${profName}.`,
                        )}
                      />
                    </div>
                  );
                })}

                <div className="provider-auth-guide">
                  <strong>{tr("登录 / 切换 Antigravity 账号", "Sign in / switch Antigravity account")}</strong>
                  <p>
                    {locale === "en" ? (
                      <>
                        Launch <code>agy</code> interactively (or run <code>/login</code>) to complete Google OAuth. Credentials stay in <code>~/.gemini/antigravity-cli/antigravity-oauth-token</code>, and quotas are read via <code>agy -p /usage --output-format json</code> with zero token cost.
                      </>
                    ) : (
                      <>
                        Antigravity CLI 通过交互式启动 <code>agy</code>（首次启动或会话内执行{" "}
                        <code>/login</code>）完成 Google OAuth 授权，凭据保存在目标主机{" "}
                        <code>~/.gemini/antigravity-cli/antigravity-oauth-token</code>。剩余额度通过目标主机官方{" "}
                        <code>agy -p /usage --output-format json</code>（零 Token 消耗）实时读取。
                      </>
                    )}
                  </p>
                  <div className="provider-auth-actions">
                    {!isLocalHost && (
                      <button
                        type="button"
                        className="primary-action"
                        onClick={() => openProviderLoginTerminal("Antigravity", "agy")}
                      >
                        <SquareTerminal size={14} />
                        {tr("打开 SSH 终端登录 / 管理 AGY", "Open SSH terminal for AGY")}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void copy("agy", "agy-login")}
                    >
                      {copied === "agy-login" ? <Check size={14} /> : <Copy size={14} />}
                      {copied === "agy-login"
                        ? tr("已复制命令", "Copied")
                        : tr("复制启动命令 agy", "Copy agy command")}
                    </button>
                  </div>
                </div>
              </>
            )}

            {activeTab === "codex" && (
              <>
                <div
                  className={`current-account-card${
                    supportsProfileManagement &&
                    accountProfiles?.defaultAuthPresent &&
                    !accountProfiles?.activeProfile
                      ? " is-active-profile"
                      : ""
                  }`}
                >
              <div className="agy-profile-card-head">
                <span>
                  {supportsProfileManagement
                    ? tr(
                        `主机默认登录（${hostLabel(accountHost, locale)} · ~/.codex/auth.json）`,
                        `Host Default Login (${hostLabel(accountHost, locale)} · ~/.codex/auth.json)`,
                      )
                    : tr("当前登录", "Active login")}
                </span>
                {supportsProfileManagement && accountProfiles?.defaultAuthPresent && (
                  <div className="agy-profile-card-actions">
                    {confirmClearDefaultHost === accountHost ? (
                      <>
                        <button
                          type="button"
                          className="danger-secondary-action"
                          disabled={busyAction === "profile-delete:__host_default__"}
                          onClick={() => {
                            setConfirmClearDefaultHost("");
                            void deleteAuthProfile({
                              slug: "__host_default__",
                              name: tr("主机默认登录 (auth.json)", "Host default login (auth.json)"),
                              ready: true,
                              active: !accountProfiles.activeProfile,
                              createdAt: null,
                              updatedAt: null,
                              account: accountProfiles.currentAccount || null,
                            }).then(() => setQuotaRefreshSeq((v) => v + 1));
                          }}
                        >
                          {busyAction === "profile-delete:__host_default__" ? (
                            <LoaderCircle size={13} className="is-spinning" />
                          ) : (
                            <Trash2 size={13} />
                          )}
                          {tr("确认清除默认登录", "Confirm clear")}
                        </button>
                        <button
                          type="button"
                          className="inline-action"
                          disabled={busyAction === "profile-delete:__host_default__"}
                          onClick={() => setConfirmClearDefaultHost("")}
                        >
                          {tr("取消", "Cancel")}
                        </button>
                      </>
                    ) : (
                      <>
                        {!accountProfiles.activeProfile ? (
                          <span className="agy-profile-active-badge">
                            <Check size={12} />
                            {tr("新会话默认", "New chat default")}
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="primary-action"
                            disabled={busyAction === "profile-activate:__default__"}
                            onClick={() => void activateAuthProfile(null)}
                          >
                            {busyAction === "profile-activate:__default__" ? (
                              <LoaderCircle size={13} className="is-spinning" />
                            ) : (
                              <Check size={13} />
                            )}
                            {tr("设为新会话默认", "Set as default for new chats")}
                          </button>
                        )}
                        <button
                          type="button"
                          className="profile-delete-action"
                          aria-label={tr("清除设备默认登录 (auth.json)", "Clear host default login (auth.json)")}
                          title={tr("清除设备默认登录 (~/.codex/auth.json)", "Clear host default login (~/.codex/auth.json)")}
                          disabled={busyAction === "profile-delete:__host_default__"}
                          onClick={() => setConfirmClearDefaultHost(accountHost)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
              <strong>
                {!accountProfiles && accountProfilesLoading
                  ? tr("正在读取…", "Loading…")
                  : accountProfiles?.currentAccount?.email ||
                    (accountProfiles?.defaultAuthPresent
                      ? tr("已登录（未读取邮箱）", "Signed in")
                      : tr("未登录", "Signed out"))}
              </strong>
              <small>
                {accountProfiles?.currentAccount?.planType &&
                accountProfiles.currentAccount.planType !== "unknown"
                  ? accountProfiles.currentAccount.planType
                  : tr("套餐未识别", "Unknown plan")}{" "}
                ·{" "}
                {!supportsProfileManagement
                  ? tr("本机当前登录", "Local active login")
                  : accountProfiles?.activeProfile
                    ? tr(
                        `新会话默认使用已选配置 ${savedActive?.name || accountProfiles.activeProfile}`,
                        `New chats default to profile ${savedActive?.name || accountProfiles.activeProfile}`,
                      )
                    : tr("新会话默认使用此主机登录", "New chats use this host login")}
              </small>
              {accountMismatch && savedActive && (
                <small style={{ color: "var(--muted)" }}>
                  {tr(
                    `当前新会话默认已切换到 ${savedActive.name}（${savedActive.account?.email}）；点击右上角「设为新会话默认」可随时切回 ${accountProfiles?.currentAccount?.email}。`,
                    `New sessions currently default to ${savedActive.name} (${savedActive.account?.email}); click "Set as default" above to switch back to ${accountProfiles?.currentAccount?.email}.`,
                  )}
                </small>
              )}
              <QuotaMeterCard
                quota={activeHostQuotas?.currentQuota || null}
                loading={quotasLoading}
                error={activeQuotasError || activeHostQuotas?.error || null}
                compact
              />
            </div>

            {accountProfiles?.automaticFailover && (
              <div className="profile-restart-card">
                <div>
                  <strong>账号故障自动切换</strong>
                  <span>
                    {accountProfiles.automaticFailover.status ===
                    "checking-profiles"
                      ? "正在验证下一套 Profile 的 refresh token。"
                      : accountProfiles.automaticFailover.status ===
                          "waiting-for-turns"
                        ? `已选 ${accountProfiles.automaticFailover.targetProfile || "备用账号"}；为避免中断 ${accountProfiles.automaticFailover.waitingForSessions.length} 条正在运行的 Turn，空闲后自动切换。`
                        : accountProfiles.automaticFailover.status ===
                            "switching"
                          ? `正在将该主机从 ${accountProfiles.automaticFailover.failedProfile || "失效账号"} 切换到 ${accountProfiles.automaticFailover.targetProfile || "备用账号"} 并恢复中断任务。`
                          : accountProfiles.automaticFailover.status ===
                              "completed"
                            ? `已切换到 ${accountProfiles.automaticFailover.targetProfile || "备用账号"}。`
                            : `自动切换失败：${accountProfiles.automaticFailover.error || "没有可用 Profile"}`}
                  </span>
                </div>
              </div>
            )}

            {!supportsProfileManagement ? (
              <p className="account-local-note">
                当前本机系统读取 <code>~/.codex/auth.json</code> 的当前登录与实时订阅额度；
                多账号 Profile 保存、Device Auth 登录与会话自动故障切换支持 Linux / macOS 本机及远端 SSH 主机。
              </p>
            ) : (
              <>
                <details
                  className="account-add-section"
                  open={addSectionOpen}
                  onToggle={(event) =>
                    setAddSectionOverride({
                      host: accountHost,
                      open: event.currentTarget.open,
                    })
                  }
                >
                  <summary>{tr("添加账号", "Add account")}</summary>
                  <div className="profile-create-row">
                    <label>
                      <span>{tr("账号名称", "Profile name")}</span>
                      <input
                        value={profileNameDraft}
                        maxLength={48}
                        placeholder={tr("例如 work / personal", "e.g. work / personal")}
                        onChange={(event) =>
                          setProfileNameDraft(event.target.value)
                        }
                      />
                    </label>
                    <button
                      type="button"
                      className="secondary-action"
                      disabled={
                        !profileNameDraft.trim() ||
                        !accountProfiles?.defaultAuthPresent ||
                        busyAction === "profile-save-current"
                      }
                      onClick={saveCurrentAccountProfile}
                    >
                      {busyAction === "profile-save-current" ? (
                        <LoaderCircle size={14} className="is-spinning" />
                      ) : (
                        <Save size={14} />
                      )}
                      {tr("保存当前登录", "Save active login")}
                    </button>
                    <button
                      type="button"
                      className="primary-action"
                      disabled={
                        !profileNameDraft.trim() ||
                        busyAction === "profile-device-login" ||
                        deviceLoginActive
                      }
                      onClick={() => void startDeviceLogin()}
                    >
                      {busyAction === "profile-device-login" ? (
                        <LoaderCircle size={14} className="is-spinning" />
                      ) : (
                        <KeyRound size={14} />
                      )}
                      {tr("登录其他账号", "Sign in another")}
                    </button>
                  </div>
                </details>

                <DeviceLoginCard
                  deviceLoginJob={deviceLoginJob}
                  busyAction={busyAction}
                  closeDeviceLogin={closeDeviceLogin}
                  copy={copy}
                  copied={copied}
                />

                <AccountProfileList
                  accountProfiles={accountProfiles}
                  accountProfilesLoading={accountProfilesLoading}
                  busyAction={busyAction}
                  activateAuthProfile={activateAuthProfile}
                  deleteAuthProfile={deleteAuthProfile}
                  reauthAuthProfile={(profile) =>
                    void startDeviceLogin(profile.name)
                  }
                  deviceLoginActive={deviceLoginActive}
                  profileQuotas={activeHostQuotas?.profileQuotas}
                  quotasLoading={quotasLoading}
                />

                {(accountProfiles?.runningSessions || 0) > 0 && (
                  <details className="account-recovery-section">
                    <summary>
                      {tr(
                        `会话恢复 · ${accountProfiles?.runningSessions} 个会话`,
                        `Session recovery · ${accountProfiles?.runningSessions} sessions`,
                      )}
                    </summary>
                    <div className="profile-restart-card">
                      <div>
                        <strong>切换账号后恢复会话</strong>
                        <span>
                          只处理 {hostLabel(accountHost, locale)} 上可精确关联 rollout 的{" "}
                          {accountProfiles?.runningSessions} 个 Codex
                          Session；按主机串行恢复， 不主动终止训练/评测进程。
                        </span>
                      </div>
                      <button
                        type="button"
                        className="danger-secondary-action"
                        disabled={busyAction === "profile-restart-host"}
                        onClick={restartHostSessionsForAccount}
                      >
                        {busyAction === "profile-restart-host" ? (
                          <LoaderCircle size={14} className="is-spinning" />
                        ) : (
                          <RefreshCw size={14} />
                        )}
                        重启该主机 Codex
                      </button>
                      {authRestartJob && (
                        <div className="auth-restart-report">
                          <small>
                            {authRestartJob.status} · {authRestartJob.completed}/
                            {authRestartJob.total} · 成功{" "}
                            {
                              authRestartJob.results.filter((result) => result.ok)
                                .length
                            }{" "}
                            · 失败{" "}
                            {
                              authRestartJob.results.filter((result) => !result.ok)
                                .length
                            }
                          </small>
                          {authRestartJob.results.some((result) => !result.ok) && (
                            <div className="auth-restart-failures">
                              {authRestartJob.results
                                .filter((result) => !result.ok)
                                .slice(0, 12)
                                .map((result) => (
                                  <span key={result.sessionId} title={result.error}>
                                    <code>{result.sessionId.slice(0, 8)}</code>
                                    {result.error || "恢复失败"}
                                  </span>
                                ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </details>
                )}
              </>
            )}
              </>
            )}
          </div>
        </dialog>
      )}
    </>
  );
}
