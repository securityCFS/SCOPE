"use client";
import type { WorkspaceController } from "@/features/workspace/use-workspace-controller";
import type { UpdateController } from "@/features/updates/use-update-status";
import { bridgeUrl } from "@/features/workspace/shared";
import { readJsonResponse } from "@/lib/http-json";
import type { SettingsTab } from "@/lib/i18n";
import { useLocale } from "@/lib/i18n";
import { DEFAULT_LAYOUT_PREFS, useLayoutPrefs } from "@/lib/layout-prefs";
import { LoaderCircle } from "lucide-react";
import { useCallback, useState, type PointerEvent as ReactPointerEvent } from "react";
import { ManagerChat } from "./ManagerChat";
import { ResourceOverview } from "./ResourceOverview";
import { ScheduleSurface } from "@/features/schedules/ScheduleSurface";
import { TaskComposer } from "./TaskComposer";
import { TaskQueue } from "./TaskQueue";
import type { Section, TaskDraft } from "./types";
import type { WorkbenchClient } from "./use-workbench";
import { WorkbenchSettings } from "./WorkbenchSettings";

export function WorkbenchSurface({
  client,
  section,
  onNavigate,
  workspace,
  settingsTab,
  onSettingsTabChange,
  updates,
  onOpenScheduleSession,
}: {
  client: WorkbenchClient;
  section: Section;
  onNavigate: (section: Section) => void;
  workspace: WorkspaceController;
  settingsTab?: SettingsTab;
  onSettingsTabChange?: (next: SettingsTab) => void;
  updates?: UpdateController;
  onOpenScheduleSession?: (
    host: string,
    sessionId: string,
    sessionKey?: string | null,
  ) => void;
}) {
  const { tr } = useLocale();
  const { prefs: layoutPrefs, update: updateLayoutPrefs } = useLayoutPrefs();
  const [taskDraft, setTaskDraft] = useState<TaskDraft | null>(null);
  const startActivityResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = layoutPrefs.workbenchActivityWidth;
      const onMove = (moveEvent: PointerEvent) => {
        updateLayoutPrefs({
          workbenchActivityWidth: startWidth + (startX - moveEvent.clientX),
        });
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
    [layoutPrefs.workbenchActivityWidth, updateLayoutPrefs],
  );
  const { state } = client;
  const taskQueueEnabled = state?.features?.taskQueue !== false;

  function openSession(host: string, id: string) {
    const agent = [...workspace.allAgents, ...workspace.inactiveAgents].find(
      (a) => a.host === host && a.rollout?.id === id,
    );
    onNavigate("projects");
    workspace.chooseHost(host);
    if (agent) workspace.selectAgentAndReveal(agent.id);
    else {
      workspace.setQuery(id);
      workspace.setActionNotice({
        kind: "success",
        text: tr(
          "已定位执行主机；等待会话同步，或在历史中按会话 ID 查找。",
          "Located host; waiting for session sync or search by session ID in history.",
        ),
      });
    }
  }

  async function saveOperatorNameFromSettings(name: string) {
    const response = await fetch(bridgeUrl("/api/operator"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    const result = await readJsonResponse(response, tr("保存失败", "Save failed"));
    if (!response.ok) throw new Error(result.error || tr("保存失败", "Save failed"));
    workspace.setOperatorNameDraft(result.operatorName || name);
    await workspace.refresh();
  }

  return (
    <div className={`workbench-surface surface-${section}`}>
      {(client.error || state?.error) && (
        <div className="workbench-notice" role="alert">
          {client.error || state?.error}
        </div>
      )}
      {section === "schedules" ? (
        <ScheduleSurface
          hosts={workspace.snapshot.hosts}
          projects={workspace.projects}
          defaultHost={
            workspace.selectedProject?.host ||
            state?.config?.manager?.host ||
            workspace.snapshot.hosts[0]?.alias
          }
          defaultCwd={workspace.selectedProject?.cwd || ""}
          onOpenSession={onOpenScheduleSession || openSession}
        />
      ) : !state ? (
        <div className="center-loading">
          <LoaderCircle size={20} className="is-spinning" />
          <p>{tr("正在连接工作台…", "Connecting to workbench…")}</p>
        </div>
      ) : (
        <>
          {section === "settings" ? (
            <WorkbenchSettings
              key="settings"
              {...client}
              state={state}
              hosts={workspace.snapshot.hosts}
              onAccounts={workspace.openAccountProfiles}
              tab={settingsTab}
              onTabChange={onSettingsTabChange}
              operatorName={workspace.operatorName}
              onSaveOperatorName={saveOperatorNameFromSettings}
              updates={updates}
            />
          ) : (
            <>
              <div className="workbench-primary">
                {taskQueueEnabled && taskDraft && (
                  <TaskComposer
                    key={JSON.stringify(taskDraft)}
                    {...client}
                    initial={taskDraft}
                    state={state}
                    hosts={workspace.snapshot.hosts}
                    projects={workspace.projects}
                    onClose={() => setTaskDraft(null)}
                  />
                )}
                {section === "manager" ? (
                  <ManagerChat
                    hosts={workspace.snapshot.hosts}
                    {...client}
                    state={state}
                    onSettings={() => onNavigate("settings")}
                    onDraft={taskQueueEnabled ? setTaskDraft : undefined}
                  />
                ) : (
                  <ResourceOverview
                    hosts={workspace.snapshot.hosts}
                    tasks={state.tasks.filter((t) => !t.archivedAt)}
                    onSelectHost={(alias) => workspace.chooseHost(alias)}
                  />
                )}
              </div>
              {section === "resources" && (
                <>
                  <div
                    className="workbench-activity-resizer"
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={tr("拖动调整任务栏宽度（双击重置）", "Resize task panel (double-click to reset)")}
                    title={tr("左右拖动调整任务栏宽度（双击重置）", "Drag to resize task panel (double-click to reset)")}
                    onPointerDown={startActivityResize}
                    onDoubleClick={() =>
                      updateLayoutPrefs({
                        workbenchActivityWidth:
                          DEFAULT_LAYOUT_PREFS.workbenchActivityWidth,
                      })
                    }
                  />
                  <aside className="workbench-activity">
                  <TaskQueue
                    {...client}
                    tasks={state.tasks.filter((t) => !t.archivedAt)}
                    onOpenSession={openSession}
                    onNew={taskQueueEnabled ? () =>
                      setTaskDraft({
                        provider: "codex",
                        host:
                          workspace.selectedProject?.host ||
                          state.config.manager.host ||
                          workspace.snapshot.hosts[0]?.alias ||
                          "",
                        cwd: workspace.selectedProject?.cwd || "",
                        prompt: "",
                        gpuCount: 0,
                        minMemoryMiB: 0,
                      }) : undefined
                    }
                  />
                  {!taskQueueEnabled && (
                    <p className="queue-paused">
                      {tr("实验任务队列未启用", "Experimental task queue is disabled")}
                    </p>
                  )}
                  {state.config.scheduler.paused && (
                    <p className="queue-paused">
                      {tr("调度已暂停 · 可在设置中恢复", "Queue paused · resume in Settings")}
                    </p>
                  )}
                </aside>
                </>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
