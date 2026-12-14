"use client";
import { SshTerminalPanel } from "@/app/components/ssh-terminal";
import { RemoteFilePreviewDrawer } from "@/components/remote-file-preview-drawer";
import { BridgeConnectionGate, BridgeReconnectNotice } from "@/features/workspace/BridgeConnectionGate";
import { useWorkbench } from "@/features/command-center/use-workbench";
import { useSessionArchives } from "@/features/archive/use-session-archives";
import { WorkbenchSurface } from "@/features/command-center/WorkbenchSurface";
import type { Section } from "@/features/command-center/types";
import { AccountsDialog } from "@/features/workspace/AccountsDialog";
import { HostNavigation } from "@/features/workspace/HostNavigation";
import { NewTaskDialog } from "@/features/workspace/NewTaskDialog";
import { ResearchAssistant } from "@/features/workspace/ResearchAssistant";
import { useSessionCatalog } from "@/features/conversation/use-session-catalog";
import { useConversationLocation } from "@/features/conversation/use-conversation-location";
import { NativeConversation } from "@/features/conversation/NativeConversation";
import type { HandoffTargetResult } from "@/features/conversation/TaskHandoffModal";
import type { ResearchAssistantCandidate } from "@/features/workspace/types";
import { SessionConversation } from "@/features/conversation/SessionConversation";
import { WorkspaceTools } from "@/features/conversation/WorkspaceTools";
import { SubmissionDialog } from "@/features/workspace/SubmissionDialog";
import { WorkspaceTopbar } from "@/features/workspace/WorkspaceTopbar";
import { useWorkspaceController } from "@/features/workspace/use-workspace-controller";
import { useMobileViewport } from "@/features/workspace/hooks/use-mobile-viewport";
import { LocaleProvider, type SettingsTab } from "@/lib/i18n";
import "katex/dist/katex.min.css";
import {
  AlertTriangle,
  Check,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";

const SIDEBAR_WIDTH_KEY = "scope:sidebar-width";
const DEFAULT_SIDEBAR_WIDTH = 270;
const MIN_SIDEBAR_WIDTH = 210;
const MAX_SIDEBAR_WIDTH = 420;

function clampSidebarWidth(width: number): number {
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

export default function Home() {
  return (
    <LocaleProvider>
      <HomeShell />
    </LocaleProvider>
  );
}

function HomeShell() {
  const [section, setSection] = useState<Section>("manager");
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const workspace = useWorkspaceController();
  const workbench = useWorkbench({ active: section !== "projects" });
  const catalog = useSessionCatalog(workspace);
  const archives = useSessionArchives((host, id) => {
    if (
      workspace.selectedAgent?.host === host &&
      workspace.selectedAgent.rollout?.id === id
    )
      workspace.setSelectedAgentId(null);
  });
  const [toolsOpen, setToolsOpen] = useState(false);
  const [openCodexSubagent, setOpenCodexSubagent] = useState<{
    agentId: string;
    id: string | null;
  } | null>(null);
  const [projectHost, setProjectHost] = useState("all");
  const rememberedSessions = useRef<Record<string, string>>({});
  const location = useConversationLocation({ workspace, catalog, section, setSection, projectHost, setProjectHost });
  const navigationWorkspace = {
    ...workspace,
    projects: catalog.projects,
    selectedAgentId: catalog.selected?.key || workspace.selectedAgentId,
    chooseHost: (host: string) => {
      location.cancel();
      catalog.clear();
      setSection("projects");
      workspace.chooseHost(host);
      setProjectHost(host);
      if (host !== "all" && workspace.selectedAgent?.host !== host)
        workspace.setSelectedAgentId(null);
    },
    chooseProject: (...args: Parameters<typeof workspace.chooseProject>) => {
      location.cancel();
      setSection("projects");
      workspace.chooseProject(...args);
      const project = args[0];
      const remembered = rememberedSessions.current[project.key];
      const next =
        project.sessions.find((session) => session.id === remembered) ||
        project.sessions[0];
      if (next?.catalog) void catalog.select(next.id);
      else { catalog.clear(); workspace.setSelectedAgentId(next?.id || null); }
    },
    selectProjectSession: (
      ...args: Parameters<typeof workspace.selectProjectSession>
    ) => {
      location.cancel();
      setSection("projects");
      if (args[1].catalog) void catalog.select(args[1].id);
      else { catalog.clear(); workspace.selectProjectSession(...args); }
      rememberedSessions.current[args[0].key] = args[1].id;
    },
    openNewTask: (...args: Parameters<typeof workspace.openNewTask>) => {
      location.cancel();
      setSection("projects");
      workspace.setActionNotice(null);
      workspace.openNewTask(...args);
    },
    createTask: async (...args: Parameters<typeof workspace.createTask>) => {
      if (projectHost !== "all") setProjectHost(workspace.newTaskDraft.host);
      return await workspace.createTask(...args);
    },
    focusHumanRequest: (
      ...args: Parameters<typeof workspace.focusHumanRequest>
    ) => {
      location.cancel();
      setSection("projects");
      workspace.focusHumanRequest(...args);
    },
  };
  function navigate(next: Section) {
    location.cancel();
    setSection(next);
    workspace.setMobileHostsOpen(false);
  }
  const localHostRecord = useMemo(
    () => workspace.snapshot.hosts.find((item) => item.alias === "@local"),
    [workspace.snapshot.hosts],
  );
  const localCliSupported = Boolean(localHostRecord?.nativeCliSupported);
  const localDesktopAgySupported = Boolean(
    localHostRecord?.localProviders?.antigravity,
  );
  const activeConversationHost = catalog.selected
    ? catalog.selected.host
    : workspace.selectedAgent?.host;
  const activeConversationCwd = catalog.selected
    ? catalog.selected.cwd
    : workspace.selectedAgent?.cwd;
  const candidateSessions = useMemo(
    () =>
      activeConversationHost
        ? catalog.projects
            .filter(
              (p) =>
                p.host === activeConversationHost &&
                p.cwd === activeConversationCwd,
            )
            .flatMap((p) =>
              p.sessions.map((s) => ({
                key: s.id,
                sessionId: s.sessionId || "",
                provider: (s.provider || "codex") as
                  | "codex"
                  | "claude"
                  | "antigravity",
                title: s.title,
              })),
            )
        : [],
    [catalog.projects, activeConversationHost, activeConversationCwd],
  );
  const refreshCatalog = catalog.refresh;
  const handleCatalogChanged = useCallback(() => {
    void refreshCatalog();
  }, [refreshCatalog]);
  const openTools = useCallback(() => setToolsOpen(true), []);
  const {
    bridgeState,
    copied,
    mobileHostsOpen,
    setMobileHostsOpen,
    hostSidebarCollapsed,
    toggleHostSidebar,
    uiTheme,
    sshTerminalTarget,
    setSshTerminalTarget,
    actionNotice,
    setActionNotice,
    monitorColumnsRef,
    isResizing,
    copy,
  } = workspace;
  useMobileViewport({
    mobileHostsOpen,
    setMobileHostsOpen,
    toggleHostSidebar,
  });
  const [sidebarWidth, setSidebarWidth] = useState(DEFAULT_SIDEBAR_WIDTH);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      try {
        const saved = Number(window.localStorage.getItem(SIDEBAR_WIDTH_KEY));
        if (Number.isFinite(saved) && saved >= MIN_SIDEBAR_WIDTH) {
          setSidebarWidth(clampSidebarWidth(saved));
        }
      } catch {
        /* ignore unavailable storage */
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);
  const startSidebarResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || hostSidebarCollapsed) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = sidebarWidth;
      let latest = startWidth;
      setSidebarResizing(true);
      const onMove = (moveEvent: PointerEvent) => {
        latest = clampSidebarWidth(startWidth + (moveEvent.clientX - startX));
        setSidebarWidth(latest);
      };
      const onEnd = () => {
        setSidebarResizing(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        try {
          window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(latest));
        } catch {
          /* ignore */
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    },
    [hostSidebarCollapsed, sidebarWidth],
  );
  const resetSidebarWidth = useCallback(() => {
    setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
    try {
      window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(DEFAULT_SIDEBAR_WIDTH));
    } catch {
      /* ignore */
    }
  }, []);
  if (bridgeState === "offline" && !workspace.snapshot.generatedAt) {
    return <BridgeConnectionGate theme={uiTheme} copied={copied === "scope"}
      onCopy={() => { void copy("npm run scope", "scope"); }} />;
  }

  return (
    <main
      className={`monitor-shell ${isResizing || sidebarResizing ? "is-resizing" : ""}`}
      data-ui-theme={uiTheme}
    >
      <WorkspaceTopbar
        {...navigationWorkspace}
        section={section}
        onNavigate={navigate}
        onOpenSettings={(tab = "general") => {
          setSettingsTab(tab);
          navigate("settings");
        }}
      />
      {bridgeState === "offline" && <BridgeReconnectNotice />}
      {location.message && <div className="connection-reconnect-notice" role="status">
        <span>{location.message}</span>
        <button type="button" onClick={location.retry}>重试</button>
        <button type="button" onClick={location.cancel}>关闭</button>
      </div>}

      <div
        className={`monitor-columns chat-workspace workbench-mode ${
          hostSidebarCollapsed ? "hosts-collapsed" : ""
        }`}
        style={{ "--sidebar-width": `${sidebarWidth}px` } as CSSProperties}
        ref={monitorColumnsRef}
      >
        <HostNavigation
          {...navigationWorkspace}
          workbench={workbench}
          archives={archives}
          sessionCatalog={catalog}
          projectHost={projectHost}
          section={section}
          onNavigate={navigate}
        />
        {!hostSidebarCollapsed && (
          <div
            className="sidebar-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整侧边栏宽度（双击重置）"
            title="拖动调整侧边栏宽度（双击重置）"
            onPointerDown={startSidebarResize}
            onDoubleClick={resetSidebarWidth}
          />
        )}

        {mobileHostsOpen && (
          <button
            className="mobile-backdrop"
            aria-label="关闭主机列表"
            onClick={() => setMobileHostsOpen(false)}
          />
        )}

        {section !== "projects" ? (
          <WorkbenchSurface
            client={workbench}
            section={section}
            onNavigate={navigate}
            workspace={navigationWorkspace}
            settingsTab={settingsTab}
            onSettingsTabChange={setSettingsTab}
          />
        ) : catalog.selected ? (
          <NativeConversation
            key={catalog.selected.key}
            entry={catalog.selected}
            management={workspace.snapshot.management}
            localCliSupported={localCliSupported}
            localDesktopAgySupported={localDesktopAgySupported}
            candidateSessions={candidateSessions}
            onChanged={handleCatalogChanged}
            onAccounts={() => {
              workspace.openAccountProfiles(catalog.selected?.host);
            }}
            onSwitchSession={(target: HandoffTargetResult, isNew = false) => {
              if (target.provider === "codex") {
                catalog.clear();
                workspace.setHostFilter(target.host);
                workspace.setCwdFilter(target.cwd || "all");
                if (isNew && target.sessionId) {
                  workspace.setViewMode("agents");
                  workspace.setSelectedAgentId(
                    `app-server:${target.host}:${target.sessionId}`,
                  );
                  window.setTimeout(() => void workspace.refresh(), 800);
                } else if (target.key) {
                  void catalog.select(target.key);
                }
                return;
              }
              if (isNew) {
                catalog.created({
                  key: target.key,
                  host: target.host,
                  provider: target.provider,
                  sessionId: target.sessionId || null,
                  cwd: target.cwd,
                  title: target.title || `${target.provider} 会话`,
                  model: "",
                  status: "running",
                  updatedAt: Date.now(),
                  managed: true,
                  ...(target.profile ? { profile: target.profile } : {}),
                });
              } else {
                void catalog.select(target.key);
              }
            }}
          />
        ) : (
          <SessionConversation
            key={workspace.selectedAgentId || "empty"}
            workspace={navigationWorkspace}
            onTools={openTools}
            localCliSupported={localCliSupported}
            localDesktopAgySupported={localDesktopAgySupported}
            candidateSessions={candidateSessions}
            onSwitchSession={(target: HandoffTargetResult, isNew = false) => {
              if (target.provider === "codex") {
                catalog.clear();
                workspace.setHostFilter(target.host);
                workspace.setCwdFilter(target.cwd || "all");
                if (isNew && target.sessionId) {
                  workspace.setViewMode("agents");
                  workspace.setSelectedAgentId(
                    `app-server:${target.host}:${target.sessionId}`,
                  );
                  window.setTimeout(() => void workspace.refresh(), 800);
                } else if (target.key) {
                  void catalog.select(target.key);
                }
                return;
              }
              if (isNew) {
                catalog.created({
                  key: target.key,
                  host: target.host,
                  provider: target.provider,
                  sessionId: target.sessionId || null,
                  cwd: target.cwd,
                  title: target.title || `${target.provider} 会话`,
                  model: "",
                  status: "running",
                  updatedAt: Date.now(),
                  managed: true,
                  ...(target.profile ? { profile: target.profile } : {}),
                });
              } else {
                void catalog.select(target.key);
              }
            }}
            openSubagent={
              openCodexSubagent?.agentId === (workspace.selectedAgentId || "")
                ? { open: true, id: openCodexSubagent.id }
                : { open: false, id: null }
            }
            onOpenSubagent={(next) =>
              setOpenCodexSubagent(
                next?.open
                  ? { agentId: workspace.selectedAgentId || "", id: next.id }
                  : null,
              )
            }
          />
        )}
      </div>
      {toolsOpen && (
        <WorkspaceTools
          workspace={workspace}
          onClose={() => setToolsOpen(false)}
          onInspectSubagent={(id) =>
            setOpenCodexSubagent({
              agentId: workspace.selectedAgentId || "",
              id,
            })
          }
        />
      )}
      {sshTerminalTarget && (
        <SshTerminalPanel
          target={sshTerminalTarget}
          uiTheme={uiTheme}
          onClose={() => setSshTerminalTarget(null)}
        />
      )}
      <SubmissionDialog {...workspace} />
      <AccountsDialog
        {...workspace}
        defaultProvider={
          catalog.selected?.provider === "claude" ||
          catalog.selected?.provider === "antigravity"
            ? catalog.selected.provider
            : "codex"
        }
      />
      <NewTaskDialog {...navigationWorkspace} onNativeCreated={(entry) => { if (projectHost !== "all") setProjectHost(entry.host); catalog.created(entry); setSection("projects"); }} />
      <ResearchAssistant
        {...workspace}
        projects={catalog.projects}
        onOpenProjectSession={(project, session) => {
          if (projectHost !== "all" && projectHost !== project.host) {
            setProjectHost(project.host);
          }
          navigationWorkspace.selectProjectSession(project, session);
        }}
        onOpenDeepCandidate={async (candidate: ResearchAssistantCandidate) => {
          location.cancel();
          setSection("projects");
          const provider = candidate.provider || "codex";
          if (projectHost !== "all" && projectHost !== candidate.host) {
            setProjectHost(candidate.host);
          }
          if (provider === "claude" || provider === "antigravity") {
            const targetKey =
              candidate.key ||
              JSON.stringify([candidate.host, provider, candidate.sessionId]);
            const selected = await catalog.select(targetKey);
            if (!selected) {
              catalog.openEntry({
                key: targetKey,
                host: candidate.host,
                provider,
                sessionId: candidate.sessionId || null,
                cwd: candidate.cwd || "",
                title: candidate.theme || `${provider} 会话`,
                model: "",
                status: candidate.active ? "running" : "idle",
                updatedAt: candidate.lastActivityAt || Date.now(),
                managed: false,
                ...(candidate.profile ? { profile: candidate.profile } : {}),
              });
            }
            workspace.setResearchAssistantOpen(false);
            workspace.setActionNotice({
              kind: "success",
              text: `已打开检索命中的会话：${candidate.theme}`,
            });
            return;
          }
          catalog.clear();
          workspace.openResearchAssistantCandidate(candidate);
        }}
      />
      <RemoteFilePreviewDrawer />
      {actionNotice && (
        <div
          className={`action-toast ${actionNotice.kind}`}
          role={actionNotice.kind === "error" ? "alert" : "status"}
        >
          {actionNotice.kind === "success" ? (
            <Check size={15} />
          ) : (
            <AlertTriangle size={15} />
          )}
          <span>{actionNotice.text}</span>
          <button
            type="button"
            aria-label="关闭通知"
            onClick={() => setActionNotice(null)}
          >
            <X size={14} />
          </button>
        </div>
      )}
    </main>
  );
}
