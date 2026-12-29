"use client";
import { ArchiveSidebar } from "@/features/archive/ArchiveSidebar";
import type { CatalogEntry } from "@/features/conversation/use-session-catalog";
import { useLocale } from "@/lib/i18n";
import { DEFAULT_LAYOUT_PREFS, useLayoutPrefs } from "@/lib/layout-prefs";
import type { ArchiveClient } from "@/features/archive/use-session-archives";
import type { WorkbenchClient } from "@/features/command-center/use-workbench";
import { ProjectSidebar } from "@/components/project-sidebar";
import type { Section } from "@/features/command-center/types";
import {
  Bot,
  CalendarDays,
  Cpu,
  MessageSquare,
  PanelLeft,
  Settings2,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useCallback, useMemo, type PointerEvent as ReactPointerEvent } from "react";
import type { WorkspaceController } from "./use-workspace-controller";

export function HostNavigation({
  archives,
  sessionCatalog,
  workbench,
  section,
  onNavigate,
  hostSidebarCollapsed,
  mobileHostsOpen,
  snapshot,
  toggleHostSidebar,
  setMobileHostsOpen,
  projects,
  selectedProjectKey,
  selectedAgentId,
  projectBusyKey,
  chooseProject,
  toggleProjectPin,
  selectProjectSession,
  openNewTask,
  loadHistoryCache,
  projectHost,
  chooseHost,
  onOpenLayoutPrefs,
}: Pick<
  WorkspaceController,
  | "hostSidebarCollapsed"
  | "mobileHostsOpen"
  | "snapshot"
  | "toggleHostSidebar"
  | "setMobileHostsOpen"
  | "projects"
  | "selectedProjectKey"
  | "selectedAgentId"
  | "projectBusyKey"
  | "chooseProject"
  | "toggleProjectPin"
  | "selectProjectSession"
  | "openNewTask"
  | "loadHistoryCache"
  | "chooseHost"
> & {
  sessionCatalog?: { scanning: boolean; error: string; scans: { host: string; count?: number; errors: string[] }[]; scan: () => Promise<void>; archiveNative: (key: string, action: string) => Promise<void>; archiveBusy: boolean; nativeArchives: CatalogEntry[] };
  archives: ArchiveClient;
  workbench: WorkbenchClient;
  projectHost: string;
  section: Section;
  onNavigate: (section: Section) => void;
  onOpenLayoutPrefs?: () => void;
}) {
  const { tr } = useLocale();
  const { prefs: layoutPrefs, update: updateLayoutPrefs } = useLayoutPrefs();
  const startMobileSidebarResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      const startX = event.clientX;
      const vw = Math.max(window.innerWidth || 390, 320);
      const startWidthPx = (layoutPrefs.mobileSidebarVw / 100) * vw;
      const onMove = (moveEvent: PointerEvent) => {
        const nextPx = startWidthPx + (moveEvent.clientX - startX);
        updateLayoutPrefs({ mobileSidebarVw: Math.round((nextPx / vw) * 100) });
      };
      const onEnd = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    },
    [layoutPrefs.mobileSidebarVw, updateLayoutPrefs],
  );
  const startArchiveResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startY = event.clientY;
      const vh = Math.max(window.innerHeight || 800, 480);
      const startVh = layoutPrefs.sidebarArchiveVh;
      const onMove = (moveEvent: PointerEvent) => {
        const deltaVh = ((startY - moveEvent.clientY) / vh) * 100;
        updateLayoutPrefs({ sidebarArchiveVh: Math.round(startVh + deltaVh) });
      };
      const onEnd = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    },
    [layoutPrefs.sidebarArchiveVh, updateLayoutPrefs],
  );
  const hostPriorityCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const host of snapshot.hosts) {
      if (host.agents.length > 0) {
        counts[host.alias] = (counts[host.alias] || 0) + host.agents.length * 10;
      }
    }
    for (const project of projects) {
      counts[project.host] =
        (counts[project.host] || 0) + Math.max(1, project.sessions.length);
    }
    return counts;
  }, [projects, snapshot.hosts]);
  const filteredProjects = useMemo(
    () =>
      projects.filter(
        (project) => projectHost === "all" || project.host === projectHost,
      ),
    [projects, projectHost],
  );
  const archiveRecords = useMemo(
    () =>
      Object.values(snapshot.management.sessions).flatMap((value) =>
        value.archive ? [value.archive] : [],
      ),
    [snapshot.management.sessions],
  );
  const filteredNativeArchives = useMemo(
    () =>
      sessionCatalog?.nativeArchives.filter(
        (e) => projectHost === "all" || e.host === projectHost,
      ) || [],
    [sessionCatalog?.nativeArchives, projectHost],
  );
  return (
    <aside
      className={`host-sidebar ${
        hostSidebarCollapsed ? "collapsed" : ""
      } ${mobileHostsOpen ? "mobile-open" : ""}`}
    >
      <div className="host-sidebar-head">
        <div>
          <span>{tr("工作区", "Workspace")}</span>
          <strong>
            {snapshot.summary.online} / {snapshot.summary.hosts}
          </strong>
        </div>
        {onOpenLayoutPrefs && (
          <button
            type="button"
            className="sidebar-layout-btn"
            aria-label={tr("调整页面模块比例", "Adjust layout proportions")}
            title={tr("调整页面模块比例", "Adjust layout proportions")}
            onClick={() => {
              setMobileHostsOpen(false);
              onOpenLayoutPrefs();
            }}
          >
            <SlidersHorizontal size={15} />
          </button>
        )}
        <button
          type="button"
          className="host-sidebar-collapse"
          aria-label={
            hostSidebarCollapsed ? "展开 SSH 主机栏" : "折叠 SSH 主机栏"
          }
          title={hostSidebarCollapsed ? "展开 SSH 主机栏" : "折叠 SSH 主机栏"}
          onClick={toggleHostSidebar}
        >
          <PanelLeft size={17} />
        </button>
        <button
          className="close-hosts"
          aria-label="关闭主机列表"
          onClick={() => setMobileHostsOpen(false)}
        >
          <X size={17} />
        </button>
      </div>
      <nav className="workspace-primary-nav" aria-label={tr("工作台导航", "Workspace navigation")}>
        {(
          [
            { id: "projects", label: tr("项目会话", "Sessions"), icon: MessageSquare },
            { id: "manager", label: tr("总调度", "Coordinator"), icon: Bot },
            { id: "resources", label: tr("资源与任务", "Resources"), icon: Cpu },
            { id: "schedules", label: tr("日程", "Calendar"), icon: CalendarDays },
            { id: "settings", label: tr("设置", "Settings"), icon: Settings2 },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            title={item.label}
            aria-label={item.id === "settings" ? tr("打开设置", "Open settings") : undefined}
            className={section === item.id ? "active" : ""}
            aria-current={section === item.id ? "page" : undefined}
            onClick={() => onNavigate(item.id)}
          >
            <item.icon size={17} />
            <span>{item.label}</span>
          </button>
        ))}
      </nav>
      <ProjectSidebar
        projects={filteredProjects}
        hostFilter={projectHost}
        hosts={snapshot.hosts}
        hostPriorityCounts={hostPriorityCounts}
        onHostChange={chooseHost}
        selectedKey={selectedProjectKey}
        selectedSessionId={selectedAgentId}
        busyKey={projectBusyKey}
        onSelect={(project) => chooseProject(project)}
        onTogglePin={(project) => void toggleProjectPin(project)}
        onSelectSession={(project, session) => {
          selectProjectSession(project, session);
          setMobileHostsOpen(false);
        }}
        archiveBusy={!!archives.busy || !!sessionCatalog?.archiveBusy}
        onArchive={(project, session) =>
          ["claude", "antigravity"].includes(session.provider || "") ? void sessionCatalog?.archiveNative(session.id, "archive") : void archives.change(project.host, session.sessionId, "archive")
        }
        onNewTask={(project) => {
          chooseProject(project);
          setMobileHostsOpen(false);
          openNewTask(project);
        }}
        onHistory={(project) => {
          chooseProject(project, "history");
          setMobileHostsOpen(false);
          void loadHistoryCache(undefined, project.host);
        }}
        scanning={Boolean(sessionCatalog?.scanning)}
        onRescan={
          sessionCatalog
            ? () => void sessionCatalog.scan().catch(() => {})
            : undefined
        }
      />
      <div
        className="sidebar-archive-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label={tr("拖动调整归档区占比（双击重置）", "Resize archive section (double-click to reset)")}
        title={tr("上下拖动调整项目列表与归档区比例（双击重置）", "Drag vertically to resize projects vs archive (double-click to reset)")}
        onPointerDown={startArchiveResize}
        onDoubleClick={() =>
          updateLayoutPrefs({
            sidebarArchiveVh: DEFAULT_LAYOUT_PREFS.sidebarArchiveVh,
          })
        }
      />
      <ArchiveSidebar
        client={workbench}
        archives={archives}
        host={projectHost}
        records={archiveRecords}
        nativeArchives={filteredNativeArchives}
        nativeBusy={Boolean(sessionCatalog?.archiveBusy)}
        onNativeChange={sessionCatalog?.archiveNative}
        onTasks={() => onNavigate("resources")}
      />
      <div
        className="mobile-sidebar-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label={tr("拖动调整手机侧边栏宽度（双击重置）", "Resize mobile sidebar width (double-click to reset)")}
        title={tr("左右拖动调整侧边栏占比（双击重置）", "Drag to resize mobile sidebar width")}
        onPointerDown={startMobileSidebarResize}
        onDoubleClick={() =>
          updateLayoutPrefs({
            mobileSidebarVw: DEFAULT_LAYOUT_PREFS.mobileSidebarVw,
          })
        }
      />
    </aside>
  );
}
