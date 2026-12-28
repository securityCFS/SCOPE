"use client";
import { memo, useMemo } from "react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Brain,
  ChevronRight,
  ListChecks,
  Terminal,
  Wrench,
} from "lucide-react";
import { AgentLogo } from "@/components/agent-logo";
import { CollapsibleUserMessage } from "@/components/collapsible-user-message";
import { CopyablePre } from "@/components/copyable-pre";
import { MessageCopyButton } from "@/components/message-copy-button";
import { MarkdownBody } from "@/features/workspace/shared";
import { useLocale } from "@/lib/i18n";
import { stableLiveEventKeys } from "@/lib/native-history";
import {
  parsePeerInquiryEnvelope,
  peerCoordToolAction,
} from "@/lib/peer-coordination";
import { useSubagentDisplayPrefs } from "@/lib/subagent-display-prefs";
import {
  PeerInquiryEnvelopeCard,
  PeerToolInteractionCard,
} from "./PeerCoordinationCard";
import {
  crossModelToolAction,
  extractCrossModelSubagentIdFromText,
} from "./use-cross-model-subagents";
import type { NativeSubagent } from "./use-native-history";
import "./native-live.css";
export { NativePermissionRequest } from "./NativePermissionRequest";
export type { PermissionRequest } from "./NativePermissionRequest";

export type LiveEvent = {
  kind: string;
  at: number;
  text?: string;
  name?: string;
  id?: string;
  childId?: string;
  input?: unknown;
  subtype?: string;
  code?: string;
  detail?: string;
  controlId?: string;
  delivery?: string;
  queued?: boolean;
  steered?: boolean;
  isError?: boolean;
};

function extractAgentIdFromResult(text?: string): string {
  if (!text) return "";
  const m = text.match(/agentId:\s*([a-zA-Z0-9_-]+)/);
  if (!m) return "";
  return m[1].startsWith("agent-") ? m[1] : `agent-${m[1]}`;
}

function extractAgyChildId(
  inp: Record<string, unknown> | null,
  resultText: string,
): string {
  const haystacks = [resultText];
  if (inp?.content !== undefined) {
    try {
      haystacks.push(JSON.stringify(inp.content));
    } catch {
      /* ignore */
    }
  }
  for (const raw of haystacks) {
    if (!raw) continue;
    const m = raw.match(/"conversationId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})"/);
    if (m) return m[1];
  }
  return "";
}

function normalizeLiveToolName(name?: string): string {
  const raw = String(name || "").trim();
  return raw.startsWith("Run ") ? raw.slice(4).trim() : raw;
}

function stripTimestampHeaders(raw: string): string {
  const lines = raw.split(/\r?\n/);
  let idx = 0;
  while (
    idx < lines.length &&
    idx < 8 &&
    /^(Created At|Completed At):\s*\S+\s*$/.test(lines[idx].trim())
  ) {
    idx += 1;
  }
  const cleaned = lines.slice(idx).join("\n").trim();
  return cleaned || raw.trim();
}

function extractAcpOutputText(content: unknown): string {
  if (typeof content === "string") return stripTimestampHeaders(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const entry of content) {
    if (typeof entry === "string") {
      parts.push(entry);
    } else if (entry && typeof entry === "object") {
      const obj = entry as Record<string, unknown>;
      const nested =
        obj.content && typeof obj.content === "object"
          ? (obj.content as Record<string, unknown>)
          : obj;
      if (typeof nested.text === "string" && nested.text.trim()) {
        parts.push(stripTimestampHeaders(nested.text));
      }
    }
  }
  return parts.join("\n").trim();
}

function formatToolSummaryTitle(
  name: string | undefined,
  toolArgs: Record<string, unknown> | null,
  fallback: string,
): string {
  const firstLine =
    String(name || "")
      .split(/\r?\n/)
      .map((ln) => ln.trim())
      .find(Boolean) || fallback;
  const cleanTitle = firstLine.length > 100 ? `${firstLine.slice(0, 100)}…` : firstLine;
  if (
    toolArgs &&
    typeof toolArgs.toolSummary === "string" &&
    toolArgs.toolSummary.trim()
  ) {
    return toolArgs.toolSummary.trim().slice(0, 100);
  }
  return cleanTitle;
}

const EMPTY_TOOL_RESULTS: LiveEvent[] = [];

export const NativeLiveEvents = memo(function NativeLiveEvents({
  events,
  partial,
  host,
  cwd,
  subagents = [],
  canInspectSubagent = false,
  onInspectSubagent,
}: {
  events: LiveEvent[];
  partial?: string;
  host?: string;
  cwd?: string;
  subagents?: NativeSubagent[];
  canInspectSubagent?: boolean;
  onInspectSubagent?: (subagentId: string) => void;
}) {
  const { tr } = useLocale();
  const { prefs } = useSubagentDisplayPrefs();
  const toolResultsById = useMemo(() => {
    const map = new Map<string, LiveEvent[]>();
    for (const item of events) {
      if (item.kind === "tool_result" && item.id) {
        const list = map.get(item.id);
        if (list) list.push(item);
        else map.set(item.id, [item]);
      }
    }
    return map;
  }, [events]);
  const subagentLookup = useMemo(() => {
    const byKey = new Map<string, NativeSubagent>();
    const byRole = new Map<string, NativeSubagent>();
    for (const s of subagents) {
      if (s.childId && !byKey.has(s.childId)) byKey.set(s.childId, s);
      if (s.agentId && !byKey.has(s.agentId)) byKey.set(s.agentId, s);
      if (s.toolUseId && !byKey.has(s.toolUseId)) byKey.set(s.toolUseId, s);
      if (s.id && !byKey.has(s.id)) byKey.set(s.id, s);
      if (s.role && !byRole.has(s.role)) byRole.set(s.role, s);
    }
    return { byKey, byRole };
  }, [subagents]);
  const eventKeys = useMemo(() => stableLiveEventKeys(events), [events]);
  return (
    <>
      {events.map((event, index) => {
        const eventKey = eventKeys[index] || String(index);
        if (event.kind === "tool_result") return null;
        if (event.kind === "thinking") {
          const text = String(event.text || "").trim();
          if (!text) return null;
          const preview = text.split(/\r?\n/).find((ln) => ln.trim()) || "";
          return (
            <details className="native-tool-event is-thinking" key={eventKey}>
              <summary>
                <Brain size={13} />
                <strong>{tr("思考过程", "Thinking")}</strong>
                {preview && (
                  <span className="native-tool-preview" title={preview}>
                    {preview}
                  </span>
                )}
              </summary>
              <CopyablePre text={text} />
            </details>
          );
        }
        if (event.kind === "plan") {
          const text = String(event.text || "").trim();
          if (!text) return null;
          return (
            <details className="native-tool-event is-plan" key={eventKey} open>
              <summary>
                <ListChecks size={13} />
                <strong>{tr("执行计划", "Plan")}</strong>
              </summary>
              <CopyablePre text={text} />
            </details>
          );
        }
        if (event.kind === "tool") {
          const inp =
            event.input && typeof event.input === "object"
              ? (event.input as Record<string, unknown>)
              : null;
          const toolArgs =
            inp?.rawInput && typeof inp.rawInput === "object"
              ? (inp.rawInput as Record<string, unknown>)
              : inp;
          const baseName = normalizeLiveToolName(event.name);
          const results = (event.id && toolResultsById.get(event.id)) || EMPTY_TOOL_RESULTS;
          const resultText = results.length ? results.map((r) => r.text || "").join("\n") : "";
          const xAction = crossModelToolAction(baseName);
          const peerAction = peerCoordToolAction(baseName);
          if (peerAction) {
            if (!prefs.showInteractions) return null;
            return (
              <PeerToolInteractionCard
                key={`${eventKey}:peer:${prefs.autoExpandInteractions ? "1" : "0"}`}
                action={peerAction}
                args={toolArgs}
                output={resultText || extractAcpOutputText(inp?.content)}
                host={host}
                cwd={cwd}
                defaultOpen={prefs.autoExpandInteractions}
              />
            );
          }
          const isAgySpawn =
            baseName === "invoke_subagent" ||
            (baseName === "swarm" && toolArgs?.action === "add") ||
            Boolean(toolArgs && "Role" in toolArgs && "TypeName" in toolArgs);

          if (event.name === "Agent" || event.name === "Task" || isAgySpawn || xAction === "spawn") {
            const desc = String(
              toolArgs?.Role ||
                toolArgs?.role ||
                toolArgs?.name ||
                toolArgs?.description ||
                tr("子代理", "Subagent"),
            );
            const prompt = String(
              toolArgs?.Prompt || toolArgs?.brief || toolArgs?.prompt || "",
            );
            const xSubId =
              xAction === "spawn"
                ? extractCrossModelSubagentIdFromText(resultText) ||
                  extractCrossModelSubagentIdFromText(
                    inp?.content !== undefined ? JSON.stringify(inp.content) : "",
                  )
                : "";
            const matched =
              (xSubId ? subagentLookup.byKey.get(xSubId) : undefined) ||
              (event.childId ? subagentLookup.byKey.get(event.childId) : undefined) ||
              (event.id ? subagentLookup.byKey.get(event.id) : undefined) ||
              (xAction === "spawn" && desc ? subagentLookup.byRole.get(desc) : undefined);
            const createdChildId =
              xSubId ||
              event.childId ||
              matched?.childId ||
              matched?.agentId ||
              extractAgyChildId(inp, resultText) ||
              extractAgentIdFromResult(resultText) ||
              "";
            const xProviderRaw = String(toolArgs?.provider || matched?.provider || "").toLowerCase();
            const xProvider =
              xProviderRaw === "codex" || xProviderRaw === "claude" || xProviderRaw === "antigravity"
                ? (xProviderRaw as "codex" | "claude" | "antigravity")
                : null;
            const acpStatus = String(inp?.status || "").toLowerCase();
            const spawnFailed =
              acpStatus === "failed" ||
              acpStatus === "error" ||
              acpStatus === "cancelled" ||
              results.some((r) => Boolean(r.isError)) ||
              (!createdChildId &&
                /permission check failed|user denied|permission denied|not allowed|rejected/i.test(
                  resultText,
                ));
            const hasEstablishedSubagent =
              !spawnFailed &&
              Boolean(
                createdChildId ||
                  (matched && matched.status !== "failed") ||
                  (xAction === "spawn" && Boolean(toolArgs?.role || toolArgs?.provider)) ||
                  (results.length > 0 && /Async agent launched/i.test(resultText)),
              );
            if (hasEstablishedSubagent) {
              if (!prefs.showInteractions) return null;
              const jumpId = createdChildId || matched?.id || "";
              return (
                <details
                  className="agent-interaction-card is-outbound"
                  key={`${eventKey}:${prefs.autoExpandInteractions ? "1" : "0"}`}
                  open={prefs.autoExpandInteractions}
                >
                  <summary>
                    <span className="agent-interaction-badge">
                      <ArrowUpRight size={11} />
                      {tr("主会话 → 新建子代理", "Main → Spawn")}
                    </span>
                    <span className="agent-interaction-copy">
                      {xProvider && <AgentLogo provider={xProvider} size={13} />}
                      <span className="agent-interaction-peer" title={desc}>
                        {desc}
                      </span>
                      {prompt && (
                        <span className="agent-interaction-preview" title={prompt}>
                          {prompt.split(/\r?\n/)[0]}
                        </span>
                      )}
                    </span>
                    <span className="agent-interaction-right">
                      {canInspectSubagent && jumpId && onInspectSubagent && (
                        <button
                          type="button"
                          className="agent-interaction-jump"
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            onInspectSubagent(jumpId);
                          }}
                        >
                          {tr("查看工作流", "Workflow")}
                          <ChevronRight size={11} />
                        </button>
                      )}
                      <ChevronRight size={13} />
                    </span>
                  </summary>
                  {prompt && (
                    <div className="agent-interaction-body">
                      <MarkdownBody
                        value={prompt}
                        remoteHost={host}
                        remoteCwd={cwd}
                      />
                    </div>
                  )}
                </details>
              );
            }
          }

          if (event.name === "SendMessage" || baseName === "send_message" || xAction === "message") {
            if (!prefs.showInteractions) return null;
            const to = String(
              toolArgs?.subagentId || toolArgs?.Recipient || toolArgs?.to || toolArgs?.recipient || "",
            );
            const summary = String(toolArgs?.summary || "");
            const body = String(
              toolArgs?.Message || toolArgs?.message || toolArgs?.content || "",
            );
            const matched = to
              ? subagentLookup.byKey.get(to) || subagentLookup.byRole.get(to) || null
              : null;
            const peerLabel = matched?.role || to;
            const jumpId = matched?.childId || matched?.agentId || matched?.id || (xAction === "message" ? to : "");
            return (
              <details
                className="agent-interaction-card is-outbound"
                key={`${eventKey}:${prefs.autoExpandInteractions ? "1" : "0"}`}
                open={prefs.autoExpandInteractions}
              >
                <summary>
                  <span className="agent-interaction-badge">
                    <ArrowUpRight size={11} />
                    {tr("主会话 → 协作消息", "Main → Agent")}
                  </span>
                  <span className="agent-interaction-copy">
                    {peerLabel && (
                      <span className="agent-interaction-peer" title={peerLabel}>
                        {peerLabel}
                      </span>
                    )}
                    <span className="agent-interaction-preview">
                      {summary || body.split(/\r?\n/)[0]}
                    </span>
                  </span>
                  <span className="agent-interaction-right">
                    {canInspectSubagent && jumpId && onInspectSubagent && (
                      <button
                        type="button"
                        className="agent-interaction-jump"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onInspectSubagent(jumpId);
                        }}
                      >
                        {tr("查看工作流", "Workflow")}
                        <ChevronRight size={11} />
                      </button>
                    )}
                    <ChevronRight size={13} />
                  </span>
                </summary>
                {body && (
                  <div className="agent-interaction-body">
                    <MarkdownBody
                      value={body}
                      remoteHost={host}
                      remoteCwd={cwd}
                    />
                  </div>
                )}
              </details>
            );
          }

          if (xAction === "wait") {
            if (!prefs.showInteractions) return null;
            const ids = Array.isArray(toolArgs?.subagentIds)
              ? (toolArgs.subagentIds as unknown[]).map((v) => String(v || "").trim()).filter(Boolean)
              : [];
            const firstId = ids[0] || extractCrossModelSubagentIdFromText(resultText);
            const matched = firstId ? subagentLookup.byKey.get(firstId) || null : null;
            const peerLabel =
              ids.length > 1
                ? tr(`${ids.length} 个子代理`, `${ids.length} subagents`)
                : matched?.role || firstId || tr("跨模型子代理", "Cross-model subagent");
            const summaryPreview = resultText
              ? resultText.split(/\r?\n/).find((ln) => ln.trim()) || ""
              : tr("正在等待子代理完成…", "Waiting for subagents…");
            return (
              <details
                className="agent-interaction-card is-inbound"
                key={`${eventKey}:${prefs.autoExpandInteractions ? "1" : "0"}`}
                open={prefs.autoExpandInteractions}
              >
                <summary>
                  <span className="agent-interaction-badge">
                    <ArrowDownLeft size={11} />
                    {resultText
                      ? tr("子代理回传 → 主会话", "Subagent → Main")
                      : tr("等待子代理返回", "Wait subagent")}
                  </span>
                  <span className="agent-interaction-copy">
                    {matched?.provider && <AgentLogo provider={matched.provider} size={13} />}
                    <span className="agent-interaction-peer" title={peerLabel}>
                      {peerLabel}
                    </span>
                    {summaryPreview && (
                      <span className="agent-interaction-preview" title={summaryPreview}>
                        {summaryPreview}
                      </span>
                    )}
                  </span>
                  <span className="agent-interaction-right">
                    {canInspectSubagent && firstId && onInspectSubagent && (
                      <button
                        type="button"
                        className="agent-interaction-jump"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onInspectSubagent(firstId);
                        }}
                      >
                        {tr("查看工作流", "Workflow")}
                        <ChevronRight size={11} />
                      </button>
                    )}
                    <ChevronRight size={13} />
                  </span>
                </summary>
                {resultText && (
                  <div className="agent-interaction-body">
                    <MarkdownBody value={resultText} remoteHost={host} remoteCwd={cwd} />
                  </div>
                )}
              </details>
            );
          }

          if (event.name === "SubagentHandback") {
            if (!prefs.showInteractions) return null;
            const report = String(
              inp?.message ||
                inp?.report ||
                inp?.result ||
                inp?.summary ||
                "",
            ).trim();
            const firstLine =
              report.split(/\r?\n/).find((ln) => ln.trim()) || "";
            return (
              <details
                className="agent-interaction-card is-inbound"
                key={`${eventKey}:${prefs.autoExpandInteractions ? "1" : "0"}`}
                open={prefs.autoExpandInteractions}
              >
                <summary>
                  <span className="agent-interaction-badge">
                    <ArrowDownLeft size={11} />
                    {tr("子代理回传 → 主会话", "Subagent → Main")}
                  </span>
                  <span className="agent-interaction-copy">
                    {firstLine && (
                      <span
                        className="agent-interaction-preview"
                        title={firstLine}
                      >
                        {firstLine}
                      </span>
                    )}
                  </span>
                  <span className="agent-interaction-right">
                    <ChevronRight size={13} />
                  </span>
                </summary>
                {report && (
                  <div className="agent-interaction-body">
                    <MarkdownBody
                      value={report}
                      remoteHost={host}
                      remoteCwd={cwd}
                    />
                  </div>
                )}
              </details>
            );
          }

          const acpStatus = typeof inp?.status === "string" ? inp.status : "";
          const acpOutput = extractAcpOutputText(inp?.content);
          const commandStr =
            typeof toolArgs?.CommandLine === "string"
              ? toolArgs.CommandLine
              : typeof toolArgs?.command === "string"
                ? toolArgs.command
                : "";
          const isCommand = Boolean(commandStr) || inp?.kind === "execute";
          const displayInput =
            inp?.rawInput !== undefined
              ? inp.rawInput
              : inp
                ? Object.fromEntries(
                    Object.entries(inp).filter(
                      ([k]) => k !== "content" && k !== "status" && k !== "kind",
                    ),
                  )
                : event.input;
          const summaryTitle = formatToolSummaryTitle(
            event.name,
            toolArgs,
            tr("工具调用", "Tool call"),
          );
          const statusLabel =
            acpStatus === "completed"
              ? tr("已完成", "Done")
              : acpStatus === "failed" || acpStatus === "error"
                ? tr("失败", "Failed")
                : acpStatus === "in_progress" || acpStatus === "pending"
                  ? tr("执行中", "Running")
                  : "";
          const formattedInput =
            displayInput !== undefined &&
            displayInput !== null &&
            !(
              typeof displayInput === "object" &&
              !Array.isArray(displayInput) &&
              Object.keys(displayInput as Record<string, unknown>).length === 0
            )
              ? JSON.stringify(displayInput, null, 2)
              : "";

          return (
            <details className="native-tool-event" key={eventKey}>
              <summary>
                {isCommand ? <Terminal size={13} /> : <Wrench size={13} />}
                <span className="native-tool-title" title={event.name || summaryTitle}>
                  {summaryTitle}
                </span>
                {statusLabel && (
                  <span className={`native-tool-status is-${acpStatus}`}>
                    {statusLabel}
                  </span>
                )}
              </summary>
              {commandStr && (
                <CopyablePre text={commandStr} label={tr("命令", "Command")}>
                  <code>{commandStr}</code>
                </CopyablePre>
              )}
              {formattedInput && !commandStr && (
                <CopyablePre text={formattedInput} label={tr("输入", "Input")} />
              )}
              {acpOutput && (
                <CopyablePre text={acpOutput} label={tr("输出", "Output")} />
              )}
              {results.map((item, i) => (
                <CopyablePre key={i} text={item.text || ""} label={tr("输出", "Output")} />
              ))}
            </details>
          );
        }
        if (event.kind === "permission")
          return (
            <p className="native-note" key={eventKey}>
              {event.text}
            </p>
          );
        if (
          event.kind === "system_notice" ||
          event.kind === "warning" ||
          event.kind === "error"
        )
          return (
            <div
              className={`native-live-notice is-${event.kind === "error" ? "error" : "warning"}`}
              key={eventKey}
              role={event.kind === "error" ? "alert" : "status"}
            >
              <span>{event.text}</span>
              {event.detail && event.detail !== event.text && (
                <details>
                  <summary>{tr("详情", "Details")}</summary>
                  <pre>{event.detail}</pre>
                </details>
              )}
            </div>
          );
        if (event.kind === "user") {
          const peerInquiry = parsePeerInquiryEnvelope(event.text || "");
          if (peerInquiry) {
            return (
              <PeerInquiryEnvelopeCard
                key={`${eventKey}:peer-in:${prefs.autoExpandInteractions ? "1" : "0"}`}
                inquiry={peerInquiry}
                host={host}
                cwd={cwd}
                defaultOpen={prefs.autoExpandInteractions}
              />
            );
          }
        }
        return (
          <div
            key={eventKey}
            className={`native-message-block ${event.kind === "user" ? "is-user" : "is-assistant"}`}
          >
            <div
              className={`native-message ${event.kind === "user" ? "user" : "assistant"}`}
            >
              {event.kind === "user" && (
                <small>
                  {event.steered || event.delivery === "steer"
                    ? tr("实时引导 / 已发送", "Steered / Sent")
                    : tr("追加消息 / 已接收", "Follow-up / Received")}
                </small>
              )}
              {event.kind === "user" ? (
                <CollapsibleUserMessage
                  value={event.text || ""}
                  remoteHost={host}
                  remoteCwd={cwd}
                  surface="hover"
                />
              ) : (
                <MarkdownBody
                  value={event.text || ""}
                  remoteHost={host}
                  remoteCwd={cwd}
                />
              )}
            </div>
            {event.text && (
              <MessageCopyButton
                text={event.text}
                align={event.kind === "user" ? "end" : "start"}
              />
            )}
          </div>
        );
      })}
      {partial && (
        <div className="native-message assistant">
          <MarkdownBody value={partial} remoteHost={host} remoteCwd={cwd} />
        </div>
      )}
    </>
  );
});
