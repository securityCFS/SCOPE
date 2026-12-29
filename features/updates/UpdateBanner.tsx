"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUpCircle, Check, Copy, ExternalLink, RefreshCw, RotateCw, X } from "lucide-react";
import { useLocale } from "@/lib/i18n";
import type { UpdateController } from "./use-update-status";
import "./update-banner.css";

type Props = { updates: UpdateController };

function SyncButton({ updates }: Props) {
  const { tr } = useLocale();
  return (
    <button type="button" className="scope-update-pill warm" onClick={updates.reloadWeb}>
      <RefreshCw size={14} />
      {updates.phase === "syncing" ? tr("服务已重启，正在同步页面...", "Service restarted. Reloading UI…")
        : tr("服务端已更新 · 点击同步网页", "Server updated · Reload UI")}
    </button>
  );
}

function Command({ value }: { value: string }) {
  const { tr } = useLocale();
  const [copied, setCopied] = useState(false);
  const code = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      if (code.current) window.getSelection()?.selectAllChildren(code.current);
    }
  }
  return (
    <div className="scope-update-command">
      <code ref={code}>{value}</code>
      <button type="button" onClick={copy} aria-label={copied ? tr("已复制", "Copied") : tr("复制命令", "Copy command")}>
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </button>
    </div>
  );
}

export function UpdateStatusCard({ updates, onClose }: Props & { onClose?: () => void }) {
  const { tr } = useLocale();
  const { status, checking, busy, phase, checkNow, triggerRestart, triggerUpgrade } = updates;
  const [confirm, setConfirm] = useState(false);
  const logs = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (logs.current) logs.current.scrollTop = logs.current.scrollHeight;
  }, [status?.job?.logs]);
  const error = updates.error || status?.job?.error || status?.error;
  return (
    <section className="scope-update-card">
      <header>
        <strong>{tr("更新与重启", "Update & restart")}</strong>
        {status && <a href={status.releaseUrl} target="_blank" rel="noreferrer">
          {tr("发布记录", "Releases")} <ExternalLink size={12} />
        </a>}
        {onClose && <button type="button" aria-label={tr("关闭", "Close")} onClick={onClose}><X size={15} /></button>}
      </header>
      {updates.webSyncNeeded && <SyncButton updates={updates} />}
      {status && <>
        <div className="scope-update-version">
          <span>SCOPE v{status.currentVersion}</span>
          {status.updateAvailable ? <b>→ v{status.latestVersion}</b>
            : status.latestVersion && !status.error && <span>{tr("已是最新版本", "Up to date")}</span>}
        </div>
        {status.disabled && <small>{tr("自动检查已关闭", "Automatic checks are off")}</small>}
        <Command value={status.upgradeCommand} />
        {status.installMode !== "git-checkout" && <Command value={status.npmCommand} />}
        {!status.canSelfRestart && <small>{tr("请在终端中手动重启 SCOPE。", "Restart SCOPE manually in your terminal.")}</small>}
        {status.canSelfUpgrade && status.updateAvailable && !busy && (
          confirm ? <div className="scope-update-actions">
            <span>{tr("更新将暂时中断连接。", "Updating briefly disconnects this session.")}</span>
            <button type="button" className="primary" onClick={() => { setConfirm(false); void triggerUpgrade(); }}>
              {tr("确认更新", "Confirm update")}
            </button>
            <button type="button" onClick={() => setConfirm(false)}>{tr("取消", "Cancel")}</button>
          </div> : <button type="button" className="primary" onClick={() => setConfirm(true)}>
            <ArrowUpCircle size={15} />{tr("一键更新并重启", "Update & restart")}
          </button>
        )}
        {busy && <span role="status">
          {phase === "syncing" ? tr("服务已重启，正在同步页面...", "Service restarted. Reloading UI…")
            : status.job?.status === "running" ? tr("正在安装更新…", "Installing update…")
            : tr("正在等待服务重启…", "Waiting for restart…")}
        </span>}
        {!!status.job?.logs.length && <pre ref={logs} role="log">{status.job.logs.join("\n")}</pre>}
      </>}
      {error && <small role="alert">{error}</small>}
      <div className="scope-update-actions">
        <button type="button" disabled={!status?.canSelfRestart || busy} onClick={triggerRestart}>
          <RotateCw size={14} />{tr("重启服务", "Restart service")}
        </button>
        <button type="button" disabled={checking || busy} onClick={checkNow}>
          <RefreshCw size={14} />{checking ? tr("检查中…", "Checking…") : tr("检查更新", "Check for updates")}
        </button>
        {updates.updateAvailable && status?.latestVersion && !busy &&
          <button type="button" onClick={() => { updates.dismissVersion(status.latestVersion!); onClose?.(); }}>
            {tr("忽略此版本", "Skip this version")}
          </button>}
      </div>
    </section>
  );
}

export function UpdateTopbarControl({ updates, showAlways = false }: Props & { showAlways?: boolean }) {
  const { tr } = useLocale();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (!anchor.current?.contains(event.target as Node)) setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  if (updates.webSyncNeeded && (!updates.busy || updates.phase === "syncing")) return <SyncButton updates={updates} />;
  if (!showAlways && !updates.updateAvailable && !updates.busy && !open) return null;
  return (
    <div className="scope-update-anchor" ref={anchor}>
      <button type="button" className={`scope-update-pill${updates.updateAvailable ? " warm" : ""}`}
        aria-expanded={open} onClick={() => setOpen(!open)}>
        <ArrowUpCircle size={15} />
        {updates.busy ? tr("处理中…", "Working…")
          : updates.updateAvailable ? `v${updates.status?.latestVersion} ${tr("可更新", "available")}`
          : tr("更新", "Updates")}
      </button>
      {open && <div className="scope-update-popover">
        <UpdateStatusCard updates={updates} onClose={() => setOpen(false)} />
      </div>}
    </div>
  );
}
