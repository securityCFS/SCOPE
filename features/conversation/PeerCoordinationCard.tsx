"use client";
import { ArrowDownLeft, ArrowUpRight, ChevronRight, Network } from "lucide-react";
import { CopyablePre } from "@/components/copyable-pre";
import { MarkdownBody } from "@/features/workspace/shared";
import { useLocale } from "@/lib/i18n";
import type { ParsedPeerInquiry } from "@/lib/peer-coordination";

export function PeerInquiryEnvelopeCard({
  inquiry,
  host,
  cwd,
  defaultOpen = false,
}: {
  inquiry: ParsedPeerInquiry;
  host?: string;
  cwd?: string;
  defaultOpen?: boolean;
}) {
  const { tr } = useLocale();
  return (
    <details
      className="agent-interaction-card is-inbound"
      open={defaultOpen}
    >
      <summary>
        <span className="agent-interaction-badge">
          <ArrowDownLeft size={11} />
          {tr("跨会话协调询问", "Peer Inquiry")}
        </span>
        <span className="agent-interaction-copy">
          <span className="agent-interaction-peer" title={inquiry.fromLabel}>
            {inquiry.fromLabel}
          </span>
          {inquiry.preview && (
            <span className="agent-interaction-preview" title={inquiry.preview}>
              {inquiry.preview}
            </span>
          )}
        </span>
        <span className="agent-interaction-right">
          <ChevronRight size={13} />
        </span>
      </summary>
      <div className="agent-interaction-body">
        <p className="native-note" style={{ marginTop: 0 }}>
          {tr(
            `协调编号 ${inquiry.inquiryId} · 级联跳数 ${inquiry.hop}/${inquiry.maxHops}`,
            `Inquiry ${inquiry.inquiryId} · Hop ${inquiry.hop}/${inquiry.maxHops}`,
          )}
        </p>
        <MarkdownBody
          value={inquiry.question}
          remoteHost={host}
          remoteCwd={cwd}
        />
      </div>
    </details>
  );
}

export function PeerToolInteractionCard({
  action,
  args,
  output,
  host,
  cwd,
  defaultOpen = false,
}: {
  action: "list" | "peek" | "ask" | "reply";
  args?: Record<string, unknown> | null;
  output?: string;
  host?: string;
  cwd?: string;
  defaultOpen?: boolean;
}) {
  const { tr } = useLocale();
  const isInbound = action === "reply";
  const badgeLabel =
    action === "list"
      ? tr("发现同台活体会话", "Peer Discovery")
      : action === "peek"
        ? tr("只读查看其他会话", "Peer Peek")
        : action === "ask"
          ? tr("跨会话协调询问", "Peer Ask")
          : tr("回传协调答复", "Peer Reply");

  const peerLabel = (() => {
    if (action === "ask") {
      if (typeof args?.broadcast === "string" && args.broadcast) {
        return args.broadcast === "same_cwd"
          ? tr("广播：同路径会话", "Broadcast: same cwd")
          : args.broadcast === "alive"
            ? tr("广播：所有活体会话", "Broadcast: alive peers")
            : tr("广播：全部允许会话", "Broadcast: all allowed");
      }
      if (Array.isArray(args?.peerIds) && args.peerIds.length > 0) {
        return args.peerIds.length === 1
          ? String(args.peerIds[0])
          : tr(`${args.peerIds.length} 个会话`, `${args.peerIds.length} peers`);
      }
    }
    if (action === "peek" && Array.isArray(args?.peerIds) && args.peerIds.length > 0) {
      return args.peerIds.length === 1
        ? String(args.peerIds[0])
        : tr(`${args.peerIds.length} 个会话`, `${args.peerIds.length} peers`);
    }
    if (action === "reply" && typeof args?.inquiryId === "string" && args.inquiryId) {
      return args.inquiryId;
    }
    if (action === "list") {
      const filters = [args?.tier, args?.host, args?.provider]
        .filter((v) => typeof v === "string" && v)
        .map(String);
      return filters.length ? filters.join(" · ") : tr("全部允许层级", "All allowed tiers");
    }
    return "";
  })();

  const primaryText =
    action === "ask" && typeof args?.question === "string"
      ? args.question.trim()
      : action === "reply" && typeof args?.answer === "string"
        ? args.answer.trim()
        : action === "peek" && typeof args?.query === "string"
          ? args.query.trim()
          : "";

  const preview =
    primaryText.split(/\r?\n/).find((ln) => ln.trim()) ||
    (output || "").split(/\r?\n/).find((ln) => ln.trim()) ||
    "";

  const formattedArgs =
    args && Object.keys(args).length > 0 ? JSON.stringify(args, null, 2) : "";

  return (
    <details
      className={`agent-interaction-card ${isInbound ? "is-inbound" : "is-outbound"}`}
      open={defaultOpen}
    >
      <summary>
        <span className="agent-interaction-badge">
          {action === "list" || action === "peek" ? (
            <Network size={11} />
          ) : isInbound ? (
            <ArrowDownLeft size={11} />
          ) : (
            <ArrowUpRight size={11} />
          )}
          {badgeLabel}
        </span>
        <span className="agent-interaction-copy">
          {peerLabel && (
            <span className="agent-interaction-peer" title={peerLabel}>
              {peerLabel}
            </span>
          )}
          {preview && (
            <span className="agent-interaction-preview" title={preview}>
              {preview}
            </span>
          )}
        </span>
        <span className="agent-interaction-right">
          <ChevronRight size={13} />
        </span>
      </summary>
      {(primaryText || formattedArgs || output) && (
        <div className="agent-interaction-body">
          {primaryText && (
            <MarkdownBody
              value={primaryText}
              remoteHost={host}
              remoteCwd={cwd}
            />
          )}
          {!primaryText && formattedArgs && (
            <CopyablePre text={formattedArgs} label={tr("参数", "Args")} />
          )}
          {output && (
            <CopyablePre
              className="subagent-step-pre"
              style={primaryText ? { marginTop: 8 } : undefined}
              text={output}
              label={tr("返回结果", "Result")}
            />
          )}
        </div>
      )}
    </details>
  );
}
