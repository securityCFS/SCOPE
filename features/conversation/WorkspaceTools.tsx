"use client";
import { useEffect, useRef } from "react";
import {
  Check,
  Copy,
  Cpu,
  FolderOpen,
  Gauge,
  LoaderCircle,
  MessageSquareText,
  Minimize2,
  SquareTerminal,
  Terminal,
  X,
} from "lucide-react";
import { QuotaMeterCard } from "@/components/quota-meter";
import { CodexSubagentRows } from "@/features/workspace/CodexSubagentsPanel";
import { normalizeAccountQuota } from "@/lib/account-quota";
import {
  attachCommand,
  managementKey,
  resumeInTmuxCommand,
  statusLabel,
} from "@/features/workspace/shared";
import type { WorkspaceController } from "@/features/workspace/use-workspace-controller";
import { hostLabel, isPeerHost, LOCAL_HOST } from "@/lib/execution-host";
import { openRemoteFilePreview } from "@/lib/file-preview";
import { useLocale } from "@/lib/i18n";

export function WorkspaceTools({
  workspace,
  onClose,
  onInspectSubagent,
}: {
  workspace: WorkspaceController;
  onClose: () => void;
  onInspectSubagent?: (subagentId: string) => void;
}) {
  const { tr } = useLocale();
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  const agent = workspace.selectedAgent;
  const session = workspace.selectedAppServerSession;
  // Peer-federated hosts only support session-level actions via the peer gateway.
  const peerHost = isPeerHost(agent?.host);
  const key = agent ? managementKey(agent) : "";
  const busy = workspace.busyAction;
  const hostObj = agent
    ? workspace.snapshot.hosts.find((h) => h.alias === agent.host)
    : null;
  const gpus = hostObj?.gpus || [];
  const subagents = agent?.subagents || [];
  const gpuEpisodes = workspace.selectedAgentGpuUsage || [];

  const title = agent
    ? workspace.selectedSummary?.theme || agent.title || tr("会话信息", "Session Info")
    : tr("会话信息", "Session Info");
  const activeConnKey =
    session?.profileAssignment?.status === "applied" &&
    session.profileAssignment.profile
      ? `profile:${session.profileAssignment.profile}`
      : "active";
  const sessionQuota = agent
    ? session?.rateLimits ||
      workspace.snapshot.appServer.connections.find(
        (conn) =>
          conn.host === agent.host &&
          (conn.connectionKey || "active") === activeConnKey,
      )?.rateLimits ||
      normalizeAccountQuota(agent.rollout?.account)
    : null;

  return (
    <dialog
      ref={dialog}
      className="workspace-tools-dialog"
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <header>
        <div className="session-drawer-head">
          <strong title={title}>{title}</strong>
          {agent && (
            <span className={`session-drawer-status is-${agent.status}`}>
              {statusLabel[agent.status]}
            </span>
          )}
        </div>
        <button type="button" aria-label={tr("关闭会话信息", "Close")} onClick={onClose}>
          <X size={16} />
        </button>
      </header>

      <div className="session-drawer-body">
        {!agent ? (
          <p className="session-drawer-empty">
            {tr("请先从左侧选择一条会话。", "Select a conversation from the left sidebar first.")}
          </p>
        ) : (
          <>
            <section className="session-drawer-card">
              <h3>
                <Terminal size={14} />
                {tr("位置与终端", "Location & Terminal")}
              </h3>
              <div className="session-drawer-kv">
                <div>
                  <span>{tr("运行主机", "Host")}</span>
                  <strong>
                    {hostLabel(agent.host)}
                    {agent.hostname && agent.hostname !== agent.host ? ` · ${agent.hostname}` : ""}
                  </strong>
                </div>
                <div>
                  <span>{tr("工作目录", "Directory")}</span>
                  <code title={agent.cwd}>{agent.cwd}</code>
                </div>
                {agent.rollout?.id && (
                  <div>
                    <span>Session ID</span>
                    <code>{agent.rollout.id}</code>
                  </div>
                )}
              </div>
              <div className="session-drawer-actions">
                <button
                  type="button"
                  className="inline-action"
                  onClick={() => void workspace.copy(agent.cwd, "drawer-cwd")}
                >
                  {workspace.copied === "drawer-cwd" ? <Check size={13} /> : <Copy size={13} />}
                  {tr("复制路径", "Copy path")}
                </button>
                {agent.cwd && !peerHost && (
                  <button
                    type="button"
                    className="inline-action"
                    onClick={() => {
                      onClose();
                      openRemoteFilePreview({
                        host: agent.host,
                        cwd: agent.cwd,
                        path: agent.cwd,
                      });
                    }}
                  >
                    <FolderOpen size={13} />
                    {tr("浏览文件", "Browse files")}
                  </button>
                )}
                {agent.host !== LOCAL_HOST && (
                  <button
                    type="button"
                    className="inline-action"
                    onClick={() => {
                      onClose();
                      workspace.openWebTerminal();
                    }}
                  >
                    <SquareTerminal size={13} />
                    {peerHost ? tr("Peer 终端", "Peer Terminal") : tr("SSH 终端", "SSH Terminal")}
                  </button>
                )}
                {agent.rollout?.id && agent.host !== LOCAL_HOST && !peerHost && (
                  <button
                    type="button"
                    className="inline-action"
                    onClick={() =>
                      void workspace.copy(
                        agent.pane ? attachCommand(agent) : resumeInTmuxCommand(agent),
                        "drawer-cmd",
                      )
                    }
                  >
                    {workspace.copied === "drawer-cmd" ? <Check size={13} /> : <Copy size={13} />}
                    {agent.pane
                      ? tr("复制 Attach", "Copy attach")
                      : tr("复制 Resume", "Copy resume")}
                  </button>
                )}
              </div>
            </section>

            <section className="session-drawer-card">
              <h3>
                <MessageSquareText size={14} />
                {tr("连接与会话操作", "Channel & Controls")}
              </h3>
              <p className="session-drawer-note">
                {peerHost
                  ? tr(
                      "当前通道：Peer 联邦（经对方 SCOPE 网关转发，支持发送指令、中断、关闭与 Peer 终端）",
                      "Channel: Peer federation (via the peer's SCOPE gateway; instruct, interrupt, close and peer terminal)",
                    )
                  : session
                  ? tr("当前通道：App Server 托管会话", "Channel: Managed App Server")
                  : agent.pane
                    ? tr(`当前通道：tmux (${agent.pane.session})`, `Channel: tmux (${agent.pane.session})`)
                    : workspace.selectedAgentIsExternalTerminal
                      ? tr(`当前通道：外部终端 (${agent.tty || "只读监控"})`, `Channel: External terminal (${agent.tty || "read-only"})`)
                      : tr("当前状态：后台休眠（发送消息自动唤醒）", "Status: Dormant in background (wakes automatically on message)")}
              </p>
              <div className="session-drawer-actions">
                {agent.rollout && !peerHost && (session || agent.pane) && (
                  <button
                    type="button"
                    className="inline-action"
                    disabled={busy === `compact:${key}`}
                    onClick={() => void workspace.compactSession(agent)}
                  >
                    {busy === `compact:${key}` ? (
                      <LoaderCircle size={13} className="is-spinning" />
                    ) : (
                      <Minimize2 size={13} />
                    )}
                    {tr("压缩上下文", "Compact context")}
                  </button>
                )}
                {agent.rollout && !peerHost && !agent.pane && agent.host !== LOCAL_HOST && (agent.historical || agent.appServerManaged) && (
                  <button
                    type="button"
                    className="inline-action"
                    disabled={
                      session?.status === "working" ||
                      (agent.historical && !workspace.selectedRecoveryCwd) ||
                      busy === `takeover:${key}`
                    }
                    onClick={() => void workspace.takeoverSession(agent)}
                  >
                    {busy === `takeover:${key}` ? (
                      <LoaderCircle size={13} className="is-spinning" />
                    ) : (
                      <SquareTerminal size={13} />
                    )}
                    {tr("切到 tmux", "Move to tmux")}
                  </button>
                )}
              </div>
            </section>

            {sessionQuota && (
              <section className="session-drawer-card">
                <h3>
                  <Gauge size={14} />
                  {tr("订阅账号额度", "Subscription Quota")}
                </h3>
                <QuotaMeterCard quota={sessionQuota} compact />
              </section>
            )}

            {(hostObj?.cpu || gpus.length > 0 || gpuEpisodes.length > 0 || subagents.length > 0) && (
              <section className="session-drawer-card">
                <h3>
                  <Cpu size={14} />
                  {tr("实时负载与子代理", "Host Resources & Subagents")}
                </h3>
                {hostObj?.cpu && (
                  <div className="session-drawer-gpus">
                    <div className="session-drawer-gpu">
                      <span>
                        CPU · {hostObj.cpu.cores} {tr("核", "cores")}
                        {hostObj.cpu.load1 !== null ? ` · Load ${hostObj.cpu.load1.toFixed(2)}` : ""}
                      </span>
                      <small>
                        {hostObj.cpu.utilization}%
                        {hostObj.cpu.memoryTotalMiB
                          ? ` · ${tr("内存", "RAM")} ${Math.round((hostObj.cpu.memoryUsedMiB || 0) / 1024)}/${Math.round(hostObj.cpu.memoryTotalMiB / 1024)} GiB (${hostObj.cpu.memoryPercent ?? 0}%)`
                          : ""}
                      </small>
                    </div>
                  </div>
                )}
                {gpus.length > 0 && (
                  <div className="session-drawer-gpus">
                    {gpus.map((gpu) => {
                      const vramPct =
                        typeof gpu.memoryPercent === "number"
                          ? gpu.memoryPercent
                          : gpu.memoryTotal
                            ? Math.round((gpu.memoryUsed / gpu.memoryTotal) * 100)
                            : 0;
                      return (
                        <div className="session-drawer-gpu" key={gpu.index}>
                          <span>GPU {gpu.index} · {gpu.name}</span>
                          <small>
                            {tr("计算", "GPU")} {gpu.utilization}% · {tr("显存", "VRAM")} {Math.round(gpu.memoryUsed / 1024)}/{Math.round(gpu.memoryTotal / 1024)} GiB ({vramPct}%)
                            {typeof gpu.memoryUtilization === "number"
                              ? ` · ${tr("带宽", "Mem")} ${gpu.memoryUtilization}%`
                              : ""}
                          </small>
                        </div>
                      );
                    })}
                  </div>
                )}
                {gpuEpisodes.length > 0 && (
                  <div className="session-drawer-gpus">
                    {gpuEpisodes.slice(0, 4).map((ep) => (
                      <div className="session-drawer-gpu" key={ep.id}>
                        <span>GPU {ep.gpuIndex} · {ep.kind}</span>
                        <small title={ep.command}>{ep.command}</small>
                      </div>
                    ))}
                  </div>
                )}
                {subagents.length > 0 && (
                  <div>
                    <p className="session-drawer-note">
                      {tr(
                        `当前挂载 ${subagents.length} 个子代理（点击查看工作流）`,
                        `${subagents.length} subagent(s) recorded (click to inspect)`,
                      )}
                    </p>
                    <CodexSubagentRows
                      subagents={subagents}
                      onInspect={(sub) => {
                        onClose();
                        onInspectSubagent?.(sub.id);
                      }}
                    />
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </dialog>
  );
}
