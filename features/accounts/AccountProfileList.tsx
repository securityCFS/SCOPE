"use client";
import { useState } from "react";
import { Check, KeyRound, LoaderCircle, RefreshCw, Trash2 } from "lucide-react";
import { QuotaInlineBadge } from "@/components/quota-meter";
import { useLocale } from "@/lib/i18n";
import { relativeTime } from "../workspace/shared";
import type { AuthProfile, HostProfileQuotaEntry } from "../workspace/types";
import type { WorkspaceController } from "../workspace/use-workspace-controller";
export function AccountProfileList({
  accountProfiles,
  accountProfilesLoading,
  busyAction,
  activateAuthProfile,
  deleteAuthProfile,
  reauthAuthProfile,
  deviceLoginActive,
  profileQuotas,
  quotasLoading,
}: Pick<
  WorkspaceController,
  | "accountProfiles"
  | "accountProfilesLoading"
  | "busyAction"
  | "activateAuthProfile"
  | "deleteAuthProfile"
> & {
  reauthAuthProfile?: (profile: AuthProfile) => void;
  deviceLoginActive?: boolean;
  profileQuotas?: Record<string, HostProfileQuotaEntry>;
  quotasLoading?: boolean;
}) {
  const { tr } = useLocale();
  const [confirmingSlug, setConfirmingSlug] = useState<string | null>(null);
  return (
    <div className="auth-profile-list">
      <div className="auth-profile-list-head">
        <strong>{tr("已保存账号", "Saved profiles")}</strong>
        <span>{tr(`${accountProfiles?.profiles.length || 0} 个`, `${accountProfiles?.profiles.length || 0}`)}</span>
      </div>
      {accountProfilesLoading && !accountProfiles ? (
        <div className="submission-empty">
          <LoaderCircle size={17} className="is-spinning" />
          {tr("正在读取账号…", "Loading profiles…")}
        </div>
      ) : accountProfiles?.profiles.length ? (
        accountProfiles.profiles.map((profile) => {
          const isDeleting = busyAction === `profile-delete:${profile.slug}`;
          const isActivating = busyAction === `profile-activate:${profile.slug}`;
          const isConfirming = confirmingSlug === profile.slug;
          return (
            <article
              className={profile.active ? "active" : ""}
              key={profile.slug}
              title={
                profile.updatedAt
                  ? tr(`更新 ${relativeTime(profile.updatedAt)}`, `Updated ${relativeTime(profile.updatedAt)}`)
                  : profile.slug
              }
            >
              <div>
                <div className="account-profile-name">
                  <strong>{profile.name}</strong>
                  {profile.account?.planType &&
                    profile.account.planType !== "unknown" && (
                      <small className="account-plan">
                        {profile.account.planType}
                      </small>
                    )}
                  <QuotaInlineBadge
                    quota={profileQuotas?.[profile.slug]?.quota}
                    loading={Boolean(
                      quotasLoading &&
                        profile.ready &&
                        !profileQuotas?.[profile.slug],
                    )}
                  />
                </div>
                <span title={profile.account?.email || undefined}>
                  {profile.account?.email ||
                    (profile.ready ? tr("未识别账号信息", "Unknown account") : tr("尚未登录", "Signed out"))}
                </span>
                {isConfirming && (
                  <small style={{ display: "block", color: "var(--red, #e5484d)", marginTop: 4 }}>
                    {profile.active
                      ? tr(
                          "该配置当前为新会话默认；确认删除后将自动切回设备默认登录并解绑历史会话。",
                          "This is the current default profile; deleting it resets default login and unbinds idle sessions.",
                        )
                      : tr(
                          "确认永久删除这套登录凭据？（已绑定的空闲/历史会话将自动解绑）",
                          "Permanently delete this saved login? (Bound idle/historical sessions will be unbound.)",
                        )}
                  </small>
                )}
              </div>
              <div className="auth-profile-actions">
                {isConfirming ? (
                  <>
                    <button
                      type="button"
                      className="danger-secondary-action"
                      disabled={isDeleting}
                      onClick={() => {
                        setConfirmingSlug(null);
                        void deleteAuthProfile(profile);
                      }}
                    >
                      {isDeleting ? (
                        <LoaderCircle size={13} className="is-spinning" />
                      ) : (
                        <Trash2 size={13} />
                      )}
                      {tr("确认删除", "Confirm delete")}
                    </button>
                    <button
                      type="button"
                      className="inline-action"
                      disabled={isDeleting}
                      onClick={() => setConfirmingSlug(null)}
                    >
                      {tr("取消", "Cancel")}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className={profile.active ? "profile-active" : "inline-action"}
                      disabled={
                        profile.active ||
                        !profile.ready ||
                        isActivating ||
                        isDeleting
                      }
                      onClick={() => activateAuthProfile(profile)}
                    >
                      {isActivating ? (
                        <LoaderCircle size={14} className="is-spinning" />
                      ) : profile.active ? (
                        <Check size={14} />
                      ) : (
                        <KeyRound size={14} />
                      )}
                      {profile.active ? tr("已选配置", "Active") : tr("切换", "Switch")}
                    </button>
                    {reauthAuthProfile && (
                      <button
                        type="button"
                        className="inline-action"
                        title={tr(
                          `通过 Device Auth 重新登录 / 更新 ${profile.name} 的凭据`,
                          `Re-authenticate ${profile.name} via Device Auth`,
                        )}
                        disabled={
                          Boolean(deviceLoginActive) ||
                          busyAction === "profile-device-login" ||
                          isActivating ||
                          isDeleting
                        }
                        onClick={() => reauthAuthProfile(profile)}
                      >
                        <RefreshCw size={13} />
                        {tr("更新登录", "Re-auth")}
                      </button>
                    )}
                    <button
                      type="button"
                      className="profile-delete-action"
                      aria-label={tr(`删除 Profile ${profile.name}`, `Delete profile ${profile.name}`)}
                      title={tr(`删除 ${profile.name}`, `Delete ${profile.name}`)}
                      disabled={isDeleting || isActivating}
                      onClick={() => setConfirmingSlug(profile.slug)}
                    >
                      {isDeleting ? (
                        <LoaderCircle size={14} className="is-spinning" />
                      ) : (
                        <Trash2 size={14} />
                      )}
                    </button>
                  </>
                )}
              </div>
            </article>
          );
        })
      ) : (
        <div className="submission-empty">
          {tr(
            "暂无已保存账号。展开“添加账号”保存当前登录，或登录其他账号。",
            'No saved profiles yet. Expand "Add account" to save the active login or sign in to another.',
          )}
        </div>
      )}
    </div>
  );
}
