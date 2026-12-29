import { hostLabel, LOCAL_HOST } from "@/lib/execution-host";
import type {
  Agent,
  AuthProfile,
  AuthProfilesState,
  AuthRestartJob,
  DeviceLoginJob,
  Snapshot,
} from "@/features/workspace/types";
import type { Dispatch, RefObject, SetStateAction } from "react";

export function openAccountProfiles(
  {
    selectedAgent,
    hostFilter,
    snapshot,
    accountHostRef,
    setAccountHost,
    setAccountProfiles,
    setDeviceLoginJob,
    setAuthRestartJob,
    setProfileNameDraft,
    setAccountProfilesOpen,
  }: {
    selectedAgent: Agent | null;
    hostFilter: string;
    snapshot: Snapshot;
    accountHostRef: RefObject<string>;
    setAccountHost: Dispatch<SetStateAction<string>>;
    setAccountProfiles: Dispatch<SetStateAction<AuthProfilesState | null>>;
    setDeviceLoginJob: Dispatch<SetStateAction<DeviceLoginJob | null>>;
    setAuthRestartJob: Dispatch<SetStateAction<AuthRestartJob | null>>;
    setProfileNameDraft: Dispatch<SetStateAction<string>>;
    setAccountProfilesOpen: Dispatch<SetStateAction<boolean>>;
  },
  preferredHost?: unknown,
) {
  const preferred =
    (typeof preferredHost === "string" && preferredHost) ||
    selectedAgent?.host ||
    (hostFilter !== "all" ? hostFilter : "") ||
    snapshot.hosts.find((host) => host.reachable && host.alias !== LOCAL_HOST)?.alias ||
    snapshot.hosts.find((host) => host.reachable)?.alias ||
    "";
  accountHostRef.current = preferred;
  setAccountHost(preferred);
  setAccountProfiles(null);
  setDeviceLoginJob(null);
  setAuthRestartJob(null);
  setProfileNameDraft("");
  setAccountProfilesOpen(true);
}

export async function loadAccountProfiles(
  {
    accountHost,
    accountHostRef,
    accountProfilesRequestRef,
    setAccountProfilesLoading,
    getJson,
    setAccountProfiles,
    setAuthRestartJob,
    setActionNotice,
  }: {
    accountHost: string;
    accountHostRef: RefObject<string>;
    accountProfilesRequestRef: RefObject<number>;
    setAccountProfilesLoading: Dispatch<SetStateAction<boolean>>;
    getJson: <T>(path: string) => Promise<T & { error?: string | undefined }>;
    setAccountProfiles: Dispatch<SetStateAction<AuthProfilesState | null>>;
    setAuthRestartJob: Dispatch<SetStateAction<AuthRestartJob | null>>;
    setActionNotice: Dispatch<
      SetStateAction<{ kind: "success" | "error"; text: string } | null>
    >;
  },
  host = accountHost,
) {
  if (!host || host !== accountHostRef.current) return;
  const requestId = ++accountProfilesRequestRef.current;
  const isCurrentRequest = () =>
    requestId === accountProfilesRequestRef.current &&
    host === accountHostRef.current;
  setAccountProfilesLoading(true);
  try {
    const result = await getJson<AuthProfilesState>(
      `/api/auth/profiles?host=${encodeURIComponent(host)}`,
    );
    if (!isCurrentRequest()) return;
    setAccountProfiles(result);
    setAuthRestartJob(result.restartJob || null);
  } catch (error) {
    if (isCurrentRequest()) {
      setActionNotice({ kind: "error", text: (error as Error).message });
    }
  } finally {
    if (isCurrentRequest()) setAccountProfilesLoading(false);
  }
}

export async function saveCurrentAccountProfile({
  accountHost,
  profileNameDraft,
  setBusyAction,
  postJson,
  setProfileNameDraft,
  loadAccountProfiles,
  setActionNotice,
}: {
  accountHost: string;
  profileNameDraft: string;
  setBusyAction: Dispatch<SetStateAction<string>>;
  postJson: <T>(
    path: string,
    body: unknown,
  ) => Promise<T & { error?: string | undefined }>;
  setProfileNameDraft: Dispatch<SetStateAction<string>>;
  loadAccountProfiles: (host?: string) => Promise<void>;
  setActionNotice: Dispatch<
    SetStateAction<{ kind: "success" | "error"; text: string } | null>
  >;
}) {
  if (!accountHost || !profileNameDraft.trim()) return;
  setBusyAction("profile-save-current");
  try {
    await postJson("/api/auth/profiles/save", {
      host: accountHost,
      profileName: profileNameDraft.trim(),
    });
    setProfileNameDraft("");
    await loadAccountProfiles(accountHost);
    setActionNotice({
      kind: "success",
      text: `已在 ${hostLabel(accountHost)} 保存当前账号 Profile；凭据未经过浏览器。`,
    });
  } catch (error) {
    setActionNotice({ kind: "error", text: (error as Error).message });
  } finally {
    setBusyAction("");
  }
}

export async function startDeviceLogin(
  {
    accountHost,
    profileNameDraft,
    setBusyAction,
    postJson,
    setDeviceLoginJob,
    setActionNotice,
  }: {
    accountHost: string;
    profileNameDraft: string;
    setBusyAction: Dispatch<SetStateAction<string>>;
    postJson: <T>(
      path: string,
      body: unknown,
    ) => Promise<T & { error?: string | undefined }>;
    setDeviceLoginJob: Dispatch<SetStateAction<DeviceLoginJob | null>>;
    setActionNotice: Dispatch<
      SetStateAction<{ kind: "success" | "error"; text: string } | null>
    >;
  },
  overrideProfileName?: unknown,
) {
  const targetName =
    typeof overrideProfileName === "string"
      ? overrideProfileName.trim()
      : profileNameDraft.trim();
  if (!accountHost || !targetName) return;
  setBusyAction("profile-device-login");
  try {
    const job = await postJson<DeviceLoginJob>("/api/auth/login/start", {
      host: accountHost,
      profileName: targetName,
    });
    setDeviceLoginJob(job);
    setActionNotice({
      kind: "success",
      text: `Device auth 已在 ${hostLabel(accountHost)} 启动，请复制一次性代码完成登录。`,
    });
  } catch (error) {
    setActionNotice({ kind: "error", text: (error as Error).message });
  } finally {
    setBusyAction("");
  }
}

export async function closeDeviceLogin({
  deviceLoginJob,
  setDeviceLoginJob,
  setBusyAction,
  postJson,
  loadAccountProfiles,
  setActionNotice,
}: {
  deviceLoginJob: DeviceLoginJob | null;
  setDeviceLoginJob: Dispatch<SetStateAction<DeviceLoginJob | null>>;
  setBusyAction: Dispatch<SetStateAction<string>>;
  postJson: <T>(
    path: string,
    body: unknown,
  ) => Promise<T & { error?: string | undefined }>;
  loadAccountProfiles: (host?: string) => Promise<void>;
  setActionNotice: Dispatch<
    SetStateAction<{ kind: "success" | "error"; text: string } | null>
  >;
}) {
  if (!deviceLoginJob) return;
  if (!["starting", "waiting"].includes(deviceLoginJob.status)) {
    setDeviceLoginJob(null);
    return;
  }
  setBusyAction("profile-device-cancel");
  try {
    await postJson("/api/auth/login/cancel", {
      jobId: deviceLoginJob.id,
    });
    setDeviceLoginJob(null);
    await loadAccountProfiles(deviceLoginJob.host);
    setActionNotice({
      kind: "success",
      text: `${deviceLoginJob.profile.name} 的 Device Auth 已取消。`,
    });
  } catch (error) {
    setActionNotice({ kind: "error", text: (error as Error).message });
  } finally {
    setBusyAction("");
  }
}

export async function deleteAuthProfile(
  {
    accountHost,
    setBusyAction,
    postJson,
    setDeviceLoginJob,
    loadAccountProfiles,
    reloadModelsForHost,
    setActionNotice,
  }: {
    accountHost: string;
    setBusyAction: Dispatch<SetStateAction<string>>;
    postJson: <T>(
      path: string,
      body: unknown,
    ) => Promise<T & { error?: string | undefined }>;
    setDeviceLoginJob: Dispatch<SetStateAction<DeviceLoginJob | null>>;
    loadAccountProfiles: (host?: string) => Promise<void>;
    reloadModelsForHost?: (host: string) => void;
    setActionNotice: Dispatch<
      SetStateAction<{ kind: "success" | "error"; text: string } | null>
    >;
  },
  profile: AuthProfile,
) {
  if (!accountHost || !profile?.slug) return;
  setBusyAction(`profile-delete:${profile.slug}`);
  try {
    const result = await postJson<{
      removed?: boolean;
      clearedActive?: boolean;
      promotedProfile?: string | null;
      unboundSessions?: number;
    }>("/api/auth/profiles/delete", {
      host: accountHost,
      slug: profile.slug,
      confirmation: `${accountHost}:${profile.slug}`,
    });
    setDeviceLoginJob((current) =>
      current?.host === accountHost && current.profile.slug === profile.slug
        ? null
        : current,
    );
    await loadAccountProfiles(accountHost);
    reloadModelsForHost?.(accountHost);
    const notes: string[] = [];
    if (result.unboundSessions && result.unboundSessions > 0) {
      notes.push(`已自动解绑 ${result.unboundSessions} 个关联会话`);
    }
    if (result.promotedProfile) {
      notes.push(`新会话默认已切换到 ${result.promotedProfile}`);
    } else if (result.clearedActive) {
      notes.push("新会话默认已切回设备基础登录");
    }
    setActionNotice({
      kind: "success",
      text: `${profile.name} 已从 ${hostLabel(accountHost)} 删除${
        notes.length ? `（${notes.join("，")}）` : ""
      }。`,
    });
  } catch (error) {
    setActionNotice({ kind: "error", text: (error as Error).message });
  } finally {
    setBusyAction("");
  }
}

export async function activateAuthProfile(
  {
    accountHost,
    setBusyAction,
    postJson,
    loadAccountProfiles,
    reloadModelsForHost,
    setActionNotice,
  }: {
    accountHost: string;
    setBusyAction: Dispatch<SetStateAction<string>>;
    postJson: <T>(
      path: string,
      body: unknown,
    ) => Promise<T & { error?: string | undefined }>;
    loadAccountProfiles: (host?: string) => Promise<void>;
    reloadModelsForHost: (host: string) => void;
    setActionNotice: Dispatch<
      SetStateAction<{ kind: "success" | "error"; text: string } | null>
    >;
  },
  profile: AuthProfile | null,
) {
  if (!accountHost) return;
  if (profile && profile.active) return;
  const busyKey = profile
    ? `profile-activate:${profile.slug}`
    : "profile-activate:__default__";
  setBusyAction(busyKey);
  try {
    await postJson<{
      runningSessions: number;
      restartRequired: boolean;
    }>(
      "/api/auth/profiles/activate",
      profile
        ? {
            host: accountHost,
            slug: profile.slug,
            name: profile.name,
            account: profile.account,
          }
        : {
            host: accountHost,
            slug: "",
          },
    );
    await loadAccountProfiles(accountHost);
    reloadModelsForHost(accountHost);
    setActionNotice({
      kind: "success",
      text: profile
        ? `${hostLabel(accountHost)} 新 App Server 会话默认使用 ${profile.name}；现有会话及终端账号保持不变，无需重启。`
        : `${hostLabel(accountHost)} 新 App Server 会话已切回主机默认登录（~/.codex/auth.json）；现有会话保持不变。`,
    });
  } catch (error) {
    setActionNotice({ kind: "error", text: (error as Error).message });
  } finally {
    setBusyAction("");
  }
}

export async function restartHostSessionsForAccount({
  accountHost,
  accountProfiles,
  setBusyAction,
  postJson,
  setAuthRestartJob,
  setActionNotice,
}: {
  accountHost: string;
  accountProfiles: AuthProfilesState | null;
  setBusyAction: Dispatch<SetStateAction<string>>;
  postJson: <T>(
    path: string,
    body: unknown,
  ) => Promise<T & { error?: string | undefined }>;
  setAuthRestartJob: Dispatch<SetStateAction<AuthRestartJob | null>>;
  setActionNotice: Dispatch<
    SetStateAction<{ kind: "success" | "error"; text: string } | null>
  >;
}) {
  if (!accountHost) return;
  const count = accountProfiles?.runningSessions || 0;
  if (
    !window.confirm(
      `只重启设备 ${hostLabel(accountHost)} 上可安全确认的 ${count} 个 Codex Session？当前 turn 会被中断；训练/评测进程不会主动终止。`,
    )
  ) {
    return;
  }
  setBusyAction("profile-restart-host");
  try {
    const job = await postJson<AuthRestartJob>("/api/auth/restart", {
      host: accountHost,
      confirmation: accountHost,
    });
    setAuthRestartJob(job);
  } catch (error) {
    setActionNotice({ kind: "error", text: (error as Error).message });
    setBusyAction("");
  }
}
