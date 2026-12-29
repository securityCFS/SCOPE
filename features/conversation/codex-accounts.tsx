"use client";

import { useEffect, useMemo, useState } from "react";
import { ChoiceMenu } from "@/components/choice-menu";
import { bridgeUrl } from "@/features/workspace/shared";
import type { AccountQuota, AuthProfilesState } from "@/features/workspace/types";
import { quotaHeadline } from "@/lib/account-quota";
import { readJsonResponse } from "@/lib/http-json";
import { useLocale } from "@/lib/i18n";

export const CODEX_HOST_DEFAULT_PROFILE = "__host_default__";

export function maskCodexEmail(email?: string | null): string {
  const raw = String(email || "").trim();
  const at = raw.indexOf("@");
  if (at <= 0) return raw;
  const local = raw.slice(0, at);
  const domain = raw.slice(at + 1);
  if (local.length <= 3) return `${local[0] || ""}…@${domain}`;
  return `${local.slice(0, 2)}…${local.slice(-2)}@${domain}`;
}

type HostQuotaMap = Record<string, AccountQuota | null>;

type HostQuotasApiPayload = {
  currentQuota?: AccountQuota | null;
  profileQuotas?: Record<string, { quota?: AccountQuota | null }>;
  current?: { quota?: AccountQuota | null };
  profiles?: Array<{
    slug?: string;
    connectionKey?: string;
    quota?: AccountQuota | null;
  }>;
};

export function useCodexHostProfiles(host: string) {
  const [state, setState] = useState<{
    host: string;
    data: AuthProfilesState | null;
    quotas: HostQuotaMap;
    loading: boolean;
  }>({
    host: "",
    data: null,
    quotas: {},
    loading: false,
  });

  useEffect(() => {
    if (!host) return;
    const controller = new AbortController();
    let cancelled = false;
    fetch(bridgeUrl(`/api/auth/profiles?host=${encodeURIComponent(host)}`), {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return await readJsonResponse<AuthProfilesState>(res);
      })
      .then((data) => {
        if (cancelled || controller.signal.aborted) return;
        setState((prev) => ({
          host,
          data,
          quotas: prev.host === host ? prev.quotas : {},
          loading: false,
        }));
      })
      .catch(() => {
        if (!cancelled && !controller.signal.aborted) {
          setState({ host, data: null, quotas: {}, loading: false });
        }
      });

    fetch(bridgeUrl(`/api/auth/quota?host=${encodeURIComponent(host)}&all=1`), {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return await readJsonResponse<HostQuotasApiPayload>(res);
      })
      .then((payload) => {
        if (cancelled || controller.signal.aborted || !payload) return;
        const map: HostQuotaMap = {};
        const baseQuota = payload.currentQuota ?? payload.current?.quota ?? null;
        if (baseQuota) {
          map[CODEX_HOST_DEFAULT_PROFILE] = baseQuota;
        }
        if (payload.profileQuotas && typeof payload.profileQuotas === "object") {
          for (const [slug, entry] of Object.entries(payload.profileQuotas)) {
            if (slug && entry?.quota) {
              map[slug] = entry.quota;
            }
          }
        }
        for (const item of payload.profiles || []) {
          if (item.slug && item.quota) {
            map[item.slug] = item.quota;
          }
        }
        setState((prev) =>
          prev.host === host ? { ...prev, quotas: map } : prev,
        );
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [host]);

  return state.host === host
    ? state
    : { host, data: null, quotas: {} as HostQuotaMap, loading: Boolean(host) };
}

export function CodexAccountSelect({
  host,
  value,
  onChange,
  disabled = false,
  compact = false,
}: {
  host: string;
  value: string;
  onChange: (nextProfile: string) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const { tr } = useLocale();
  const { data, quotas } = useCodexHostProfiles(host);

  const options = useMemo(() => {
    const profiles = data?.profiles || [];
    const activeSlug = data?.activeProfile || "";
    const activeProfileObj = activeSlug
      ? profiles.find((p) => p.slug === activeSlug)
      : null;
    const currentAcc = data?.currentAccount || null;

    const formatDetail = (
      account?: { email?: string; planType?: string } | null,
      quota?: AccountQuota | null,
    ) => {
      const headline = quotaHeadline(quota || null);
      const parts = [
        maskCodexEmail(account?.email),
        account?.planType && account.planType !== "unknown"
          ? account.planType
          : "",
        headline
          ? tr(`剩 ${headline.remainingPercent}%`, `${headline.remainingPercent}% left`)
          : "",
      ].filter(Boolean);
      return parts.join(" · ") || undefined;
    };

    const defaultTargetName = activeProfileObj
      ? activeProfileObj.name || activeProfileObj.slug
      : currentAcc?.email
        ? maskCodexEmail(currentAcc.email)
        : "";
    const defaultAccountMeta = activeProfileObj
      ? formatDetail(activeProfileObj.account, quotas[activeProfileObj.slug])
      : formatDetail(currentAcc, quotas[CODEX_HOST_DEFAULT_PROFILE]);

    const list: Array<{
      value: string;
      label: string;
      description?: string;
      disabled?: boolean;
    }> = [
      {
        value: "",
        label: defaultTargetName
          ? tr(
              `跟随设备默认（${defaultTargetName}）`,
              `Host default (${defaultTargetName})`,
            )
          : tr("跟随设备默认账号", "Follow host default account"),
        description: defaultAccountMeta,
      },
    ];

    if (data?.supportsProfileManagement) {
      const baseEmail = currentAcc?.email?.toLowerCase() || "";
      const baseAlreadyCovered =
        Boolean(baseEmail) &&
        profiles.some(
          (p) => p.ready && p.account?.email?.toLowerCase() === baseEmail,
        );
      if (data.defaultAuthPresent && Boolean(activeSlug) && !baseAlreadyCovered) {
        list.push({
          value: CODEX_HOST_DEFAULT_PROFILE,
          label: currentAcc?.email
            ? tr(
                `设备基础登录（${maskCodexEmail(currentAcc.email)}）`,
                `Base auth.json (${maskCodexEmail(currentAcc.email)})`,
              )
            : tr("设备基础登录（auth.json）", "Base auth.json"),
          description: formatDetail(
            currentAcc,
            quotas[CODEX_HOST_DEFAULT_PROFILE],
          ),
        });
      }
      for (const profile of profiles) {
        const isCurrentDefault = profile.slug === activeSlug;
        list.push({
          value: profile.slug,
          label:
            (profile.name || profile.slug) +
            (isCurrentDefault ? tr(" · 当前默认", " · Default") : ""),
          description: profile.ready
            ? formatDetail(profile.account, quotas[profile.slug]) ||
              tr("已登录", "Signed in")
            : tr("未完成登录", "Not signed in"),
          disabled: !profile.ready,
        });
      }
    }

    return list;
  }, [data, quotas, tr]);

  if (!host) return null;
  if (!data) return null;
  if (!data.supportsProfileManagement && !data.currentAccount) return null;

  return (
    <ChoiceMenu
      label={tr("Codex (GPT) 账号", "Codex (GPT) account")}
      fieldLabel={compact ? undefined : tr("账号", "Account")}
      value={data.supportsProfileManagement ? value : ""}
      disabled={disabled || !data.supportsProfileManagement}
      options={options}
      onChange={onChange}
    />
  );
}
