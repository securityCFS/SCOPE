"use client";
import { useState, type CSSProperties, type ReactNode } from "react";
import { useLocale } from "@/lib/i18n";
import { copyTextToClipboard } from "@/lib/clipboard";

export function CopyablePre({
  text,
  label,
  className = "",
  style,
  children,
}: {
  text: string;
  label?: string;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}) {
  const { tr } = useLocale();
  const [copied, setCopied] = useState(false);
  const raw = String(text ?? "");

  async function handleCopy() {
    const ok = await copyTextToClipboard(raw.replace(/\n$/, ""));
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <div className={`copyable-pre-wrap ${className}`.trim()} style={style}>
      <div className="copyable-pre-bar">
        {label ? <span className="copyable-pre-label">{label}</span> : <span />}
        <button
          type="button"
          className={`copyable-pre-btn ${copied ? "is-copied" : ""}`}
          aria-label={copied ? tr("已复制", "Copied") : tr("复制内容", "Copy")}
          onClick={(e) => {
            e.stopPropagation();
            void handleCopy();
          }}
        >
          {copied ? (
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M20 6 9 17l-5-5" />
            </svg>
          ) : (
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
              <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
            </svg>
          )}
          <span>{copied ? tr("已复制", "Copied") : tr("复制", "Copy")}</span>
        </button>
      </div>
      <pre className={className || undefined}>
        {children !== undefined ? children : raw}
      </pre>
    </div>
  );
}
