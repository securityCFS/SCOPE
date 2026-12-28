"use client";

import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";
import { useLocale } from "@/lib/i18n";
import { quotaHeadline } from "@/lib/account-quota";
import type { AntigravityAuthStatus } from "@/features/workspace/types";

const namesKey = "scope.agy.accountNames.v1";
function subscribe(update: () => void) {
  window.addEventListener(namesKey, update);
  window.addEventListener("storage", update);
  return () => {
    window.removeEventListener(namesKey, update);
    window.removeEventListener("storage", update);
  };
}
function readNames() {
  try { return localStorage.getItem(namesKey) || "{}"; } catch { return "{}"; }
}
function parseNames(raw: string): Record<string, string> {
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}
function identity(host: string, email: string) {
  return JSON.stringify([host, email.trim().toLowerCase()]);
}
export function maskAgyEmail(email = "") {
  const [name, domain] = email.split("@");
  if (!name || !domain) return "";
  return `${name.slice(0, 2)}…${name.length > 5 ? name.slice(-2) : ""}@${domain}`;
}
export function useAgyAccountName(host: string) {
  const raw = useSyncExternalStore(subscribe, readNames, () => "{}");
  const names = parseNames(raw);
  const { tr } = useLocale();
  return (account?: AntigravityAuthStatus | null, index = 0) => {
    const email = account?.email || "";
    const nickname = email && names[identity(host, email)];
    return nickname || maskAgyEmail(email).split("@")[0] ||
      (index < 0 ? tr("查看账号", "Accounts") : tr(`账号 ${index + 1}`, `Account ${index + 1}`));
  };
}
export function agyRemaining(account?: AntigravityAuthStatus | null) {
  const window = quotaHeadline(account?.quota);
  return window?.expired ? undefined : window?.remainingPercent;
}

/** Opt-in per chat and browser. Never replay prompts or act on unknown quota. */
export function useAgyAutoSwitch(key: string, target: string | undefined, onSelect: (profile: string) => void) {
  const pref = "scope.agy.auto." + key;
  const enabled = useSyncExternalStore(subscribe, () => {
    try { return localStorage.getItem(pref) === "1"; } catch { return false; }
  }, () => false);
  const attempted = useRef("");
  const select = useEffectEvent(onSelect);
  useEffect(() => {
    if (!enabled || target === undefined) return;
    const attempt = JSON.stringify([pref, target]);
    if (attempted.current === attempt) return;
    attempted.current = attempt;
    select(target);
  }, [pref, enabled, target]);
  function toggle() {
    attempted.current = "";
    if (enabled) localStorage.removeItem(pref);
    else localStorage.setItem(pref, "1");
    window.dispatchEvent(new Event(namesKey));
  }
  return { enabled, toggle };
}
export function AgyNickname({ host, email }: { host: string; email?: string }) {
  const { tr } = useLocale();
  const raw = useSyncExternalStore(subscribe, readNames, () => "{}");
  if (!email) return null;
  const id = identity(host, email);
  return (
    <label className="agy-nickname">
      {tr("昵称", "Nickname")}
      <input
        key={id}
        maxLength={20}
        placeholder={tr("仅此浏览器，留空显示邮箱缩写", "This browser only")}
        defaultValue={parseNames(raw)[id] || ""}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
        onBlur={event => {
          const names = parseNames(readNames());
          const value = event.currentTarget.value.trim();
          if (value) names[id] = value;
          else delete names[id];
          try {
            localStorage.setItem(namesKey, JSON.stringify(names));
            window.dispatchEvent(new Event(namesKey));
          } catch { event.currentTarget.value = parseNames(raw)[id] || ""; }
        }}
      />
    </label>
  );
}
