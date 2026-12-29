import { type ProjectEntry } from "@/components/project-sidebar";
import {
  clearCodexAttachments,
  codexDraftKey,
  getCodexAttachments,
  getSessionDraft,
  removeCodexAttachment,
  setCodexAttachments,
  setSessionDraft,
} from "@/features/conversation/use-session-draft";
import { readJsonResponse, readJsonResponseSafe } from "@/lib/http-json";
import {
  MAX_INSTRUCTION_ATTACHMENTS,
  MAX_INSTRUCTION_ATTACHMENTS_TOTAL_BYTES,
  MAX_INSTRUCTION_ATTACHMENT_BYTES,
  bridgeUrl,
  hostRuntimeConfig,
  managementKey,
} from "@/features/workspace/shared";
import type {
  Agent,
  InstructionAttachment,
  DialogueSnapshot,
  PendingInstruction,
  RemoteDirectoryListing,
  Snapshot,
} from "@/features/workspace/types";
import type { Dispatch, RefObject, SetStateAction } from "react";

export function openNewTask(
  {
    snapshot,
    hostFilter,
    setNewTaskDraft,
    setNewTaskDirectoryBrowser,
    setNewTaskOpen,
  }: {
    snapshot: Snapshot;
    hostFilter: string;
    setNewTaskDraft: Dispatch<
      SetStateAction<{
        host: string;
        cwd: string;
        prompt: string;
        profile: string;
        model: string;
        effort: string;
        preLaunchCommand: string;
        yolo: boolean;
        transport: "app-server" | "tmux";
      }>
    >;
    setNewTaskDirectoryBrowser: Dispatch<
      SetStateAction<{
        open: boolean;
        loading: boolean;
        error: string;
        listing: RemoteDirectoryListing | null;
      }>
    >;
    setNewTaskOpen: Dispatch<SetStateAction<boolean>>;
  },
  project?: ProjectEntry,
) {
  const preferredHost =
    snapshot.hosts.find(
      (host) => host.alias === (project?.host || hostFilter) && host.reachable,
    ) || (!project ? snapshot.hosts.find((host) => host.reachable) : undefined);
  const preferredCwd =
    project?.cwd ||
    (preferredHost &&
      (preferredHost.defaultCwd || preferredHost.agents.find((agent) => agent.cwd)?.cwd ||
        preferredHost.sessions.find((session) => session.cwd)?.cwd)) ||
    "";
  const runtime = hostRuntimeConfig(
    snapshot.management,
    project?.host || preferredHost?.alias || "",
  );
  setNewTaskDraft({
    host: project?.host || preferredHost?.alias || "",
    cwd: preferredCwd,
    prompt: "",
    profile: "",
    model: "",
    effort: "",
    preLaunchCommand: runtime.preLaunchCommand,
    yolo: runtime.yolo,
    transport: "app-server",
  });
  setNewTaskDirectoryBrowser({
    open: false,
    loading: false,
    error: "",
    listing: null,
  });
  setNewTaskOpen(true);
}

export async function browseNewTaskDirectory(
  {
    newTaskDraft,
    setNewTaskDirectoryBrowser,
  }: {
    newTaskDraft: {
      host: string;
      cwd: string;
      prompt: string;
      profile: string;
      model: string;
      effort: string;
      preLaunchCommand: string;
      yolo: boolean;
      transport: "app-server" | "tmux";
    };
    setNewTaskDirectoryBrowser: Dispatch<
      SetStateAction<{
        open: boolean;
        loading: boolean;
        error: string;
        listing: RemoteDirectoryListing | null;
      }>
    >;
  },
  pathOverride?: string,
) {
  const requestedPath = pathOverride || newTaskDraft.cwd.trim() || "";
  if (!newTaskDraft.host) {
    setNewTaskDirectoryBrowser({
      open: true,
      loading: false,
      error: "请先选择 SSH 主机。",
      listing: null,
    });
    return;
  }
  setNewTaskDirectoryBrowser((current) => ({
    ...current,
    open: true,
    loading: true,
    error: "",
  }));
  try {
    const response = await fetch(
      bridgeUrl(`/api/remote/directories?host=${encodeURIComponent(
        newTaskDraft.host,
      )}&path=${encodeURIComponent(requestedPath)}`),
      { cache: "no-store" },
    );
    const listing = await readJsonResponse<
      RemoteDirectoryListing & { error?: string }
    >(response);
    if (!response.ok) {
      throw new Error(listing.error || `HTTP ${response.status}`);
    }
    setNewTaskDirectoryBrowser({
      open: true,
      loading: false,
      error: "",
      listing,
    });
  } catch (error) {
    setNewTaskDirectoryBrowser((current) => ({
      ...current,
      open: true,
      loading: false,
      error: (error as Error).message,
    }));
  }
}

export function chooseNewTaskDirectory(
  {
    setNewTaskDraft,
    setNewTaskDirectoryBrowser,
  }: {
    setNewTaskDraft: Dispatch<
      SetStateAction<{
        host: string;
        cwd: string;
        prompt: string;
        profile: string;
        model: string;
        effort: string;
        preLaunchCommand: string;
        yolo: boolean;
        transport: "app-server" | "tmux";
      }>
    >;
    setNewTaskDirectoryBrowser: Dispatch<
      SetStateAction<{
        open: boolean;
        loading: boolean;
        error: string;
        listing: RemoteDirectoryListing | null;
      }>
    >;
  },
  cwd: string,
) {
  setNewTaskDraft((current) => ({ ...current, cwd }));
  setNewTaskDirectoryBrowser((current) => ({
    ...current,
    open: false,
    error: "",
  }));
}

export async function createTask(
  {
    setBusyAction,
    setActionNotice,
    postJson,
    newTaskDraft,
    setNewTaskOpen,
    setViewMode,
    setHostFilter,
    setCwdFilter,
    setSelectedAgentId,
    refresh,
  }: {
    setBusyAction: Dispatch<SetStateAction<string>>;
    setActionNotice: Dispatch<
      SetStateAction<{ kind: "success" | "error"; text: string } | null>
    >;
    postJson: <T>(
      path: string,
      body: unknown,
    ) => Promise<T & { error?: string | undefined }>;
    newTaskDraft: {
      host: string;
      cwd: string;
      prompt: string;
      profile: string;
      model: string;
      effort: string;
      preLaunchCommand: string;
      yolo: boolean;
      transport: "app-server" | "tmux";
    };
    setNewTaskOpen: Dispatch<SetStateAction<boolean>>;
    setViewMode: Dispatch<SetStateAction<"agents" | "history" | "experiments">>;
    setHostFilter: Dispatch<SetStateAction<string>>;
    setCwdFilter: Dispatch<SetStateAction<string>>;
    setSelectedAgentId: Dispatch<SetStateAction<string | null>>;
    refresh: () => Promise<void>;
  },
  attachments: Array<{ token: string }> = [],
  overrides?: { cwd?: string },
): Promise<boolean> {
  const action = "create-task";
  setBusyAction(action);
  setActionNotice(null);
  try {
    const effectiveDraft = overrides?.cwd
      ? { ...newTaskDraft, cwd: overrides.cwd }
      : newTaskDraft;
    const result = await postJson<{
      transport: "app-server" | "tmux";
      session: { sessionId: string; cwd: string };
      tmux?: { target: string };
    }>("/api/session/create", {
      ...effectiveDraft,
      ...(attachments.length ? { attachments } : {}),
    });
    setNewTaskOpen(false);
    setViewMode("agents");
    setHostFilter(newTaskDraft.host);
    setCwdFilter(result.session.cwd);
    if (result.transport === "app-server")
      setSelectedAgentId(
        `app-server:${newTaskDraft.host}:${result.session.sessionId}`,
      );
    setActionNotice({ kind: "success", text: "会话已创建。" });
    window.setTimeout(() => refresh(), 900);
    return true;
  } catch (error) {
    setActionNotice({ kind: "error", text: (error as Error).message });
    return false;
  } finally {
    setBusyAction("");
  }
}

export async function saveNewTaskRuntimeConfig({
  newTaskDraft,
  setBusyAction,
  setActionNotice,
  postJson,
  refresh,
}: {
  newTaskDraft: {
    host: string;
    cwd: string;
    prompt: string;
    profile: string;
    model: string;
    effort: string;
    preLaunchCommand: string;
    yolo: boolean;
    transport: "app-server" | "tmux";
  };
  setBusyAction: Dispatch<SetStateAction<string>>;
  setActionNotice: Dispatch<
    SetStateAction<{ kind: "success" | "error"; text: string } | null>
  >;
  postJson: <T>(
    path: string,
    body: unknown,
  ) => Promise<T & { error?: string | undefined }>;
  refresh: () => Promise<void>;
}) {
  if (!newTaskDraft.host) return;
  const action = `runtime-config:${newTaskDraft.host}`;
  setBusyAction(action);
  setActionNotice(null);
  try {
    await postJson("/api/runtime/config", {
      host: newTaskDraft.host,
      preLaunchCommand: newTaskDraft.preLaunchCommand,
      yolo: newTaskDraft.yolo,
    });
    setActionNotice({
      kind: "success",
      text: `已保存 ${newTaskDraft.host} 的启动配置；没有重启或终止任何现有进程。`,
    });
    window.setTimeout(() => refresh(), 500);
  } catch (error) {
    setActionNotice({ kind: "error", text: (error as Error).message });
  } finally {
    setBusyAction("");
  }
}

export function removeInstructionAttachment(
  {
    selectedAgent,
  }: {
    selectedAgent: Agent | null;
  },
  localId: string,
  agent?: Agent | null,
) {
  const scopeKey = codexDraftKey(agent || selectedAgent);
  removeCodexAttachment(scopeKey, localId);
}

export function clearInstructionAttachments(
  {
    selectedAgent,
    instructionFileInputRef,
  }: {
    selectedAgent: Agent | null;
    instructionFileInputRef: RefObject<HTMLInputElement | null>;
  },
  agent?: Agent | null,
) {
  const scopeKey = codexDraftKey(agent || selectedAgent);
  clearCodexAttachments(scopeKey);
  if (instructionFileInputRef.current) {
    instructionFileInputRef.current.value = "";
  }
}

export async function uploadInstructionFiles(
  {
    setActionNotice,
    instructionFileInputRef,
  }: {
    setActionNotice: Dispatch<
      SetStateAction<{ kind: "success" | "error"; text: string } | null>
    >;
    instructionFileInputRef: RefObject<HTMLInputElement | null>;
  },
  agent: Agent,
  selectedFiles: File[],
) {
  if (!agent.rollout || !selectedFiles.length) return;
  const scopeKey = codexDraftKey(agent);
  if (!scopeKey) return;
  const currentAttachments = getCodexAttachments(scopeKey);
  if (
    currentAttachments.some(
      (attachment) => attachment.status === "uploading",
    )
  ) {
    setActionNotice({ kind: "error", text: "上一批附件仍在上传，请稍候。" });
    return;
  }
  let totalBytes = currentAttachments.reduce(
    (sum, attachment) => sum + attachment.size,
    0,
  );
  let remainingSlots = Math.max(
    0,
    MAX_INSTRUCTION_ATTACHMENTS - currentAttachments.length,
  );
  const accepted: Array<{ file: File; attachment: InstructionAttachment }> = [];
  const rejected: string[] = [];
  for (const file of selectedFiles) {
    if (!remainingSlots) {
      rejected.push(
        `${file.name}：每条消息最多 ${MAX_INSTRUCTION_ATTACHMENTS} 个附件`,
      );
      continue;
    }
    if (file.size > MAX_INSTRUCTION_ATTACHMENT_BYTES) {
      rejected.push(`${file.name}：单个文件不能超过 50 MiB`);
      continue;
    }
    if (totalBytes + file.size > MAX_INSTRUCTION_ATTACHMENTS_TOTAL_BYTES) {
      rejected.push(`${file.name}：附件总大小不能超过 100 MiB`);
      continue;
    }
    const localId =
      globalThis.crypto?.randomUUID?.() ||
      `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const previewUrl = file.type.startsWith("image/")
      ? URL.createObjectURL(file)
      : "";
    const attachment: InstructionAttachment = {
      localId,
      name: file.name || "attachment",
      mimeType: file.type || "application/octet-stream",
      size: file.size,
      kind: file.type.startsWith("image/") ? "image" : "file",
      status: "uploading",
      token: "",
      remotePath: "",
      previewUrl,
      error: "",
    };
    accepted.push({ file, attachment });
    totalBytes += file.size;
    remainingSlots -= 1;
  }
  if (accepted.length) {
    setCodexAttachments(scopeKey, (current) => [
      ...current,
      ...accepted.map(({ attachment }) => attachment),
    ]);
  }
  if (rejected.length) {
    setActionNotice({ kind: "error", text: rejected.join("；") });
  } else {
    setActionNotice(null);
  }

  for (const { file, attachment } of accepted) {
    try {
      const parameters = new URLSearchParams({
        host: agent.host,
        sessionId: agent.rollout.id,
        name: file.name || "attachment",
        mimeType: file.type || "application/octet-stream",
      });
      const response = await fetch(
        bridgeUrl(`/api/session/attachment?${parameters.toString()}`),
        {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: file,
        },
      );
      const result = await readJsonResponseSafe<{
        error?: string;
        attachment?: {
          token: string;
          name: string;
          mimeType: string;
          kind: "image" | "file";
          size: number;
          remotePath: string;
        };
      }>(response, {});
      if (!response.ok || !result.attachment) {
        throw new Error(result.error || `HTTP ${response.status}`);
      }
      setCodexAttachments(scopeKey, (current) =>
        current.map((item) =>
          item.localId === attachment.localId
            ? {
                ...item,
                ...result.attachment!,
                status: "ready",
                error: "",
              }
            : item,
        ),
      );
    } catch (error) {
      setCodexAttachments(scopeKey, (current) =>
        current.map((item) =>
          item.localId === attachment.localId
            ? { ...item, status: "error", error: (error as Error).message }
            : item,
        ),
      );
    }
  }
  if (instructionFileInputRef.current) {
    instructionFileInputRef.current.value = "";
  }
}

export async function sendInstruction(
  {
    selectedDialogue,
    snapshot,
    modelDrafts,
    effortDrafts,
    yoloDrafts,
    recoveryYoloDrafts,
    recoveryCwdFor,
    refresh,
    setSelectedAgentId,
    setViewMode,
    setActionNotice,
    instructionAttemptRef,
    setBusyAction,
    postJson,
    instructionFileInputRef,
    setPendingInstruction,
    setDialogueRefresh,
  }: {
    selectedDialogue: DialogueSnapshot | null;
    snapshot?: Snapshot;
    modelDrafts?: Record<string, string>;
    effortDrafts?: Record<string, string>;
    yoloDrafts?: Record<string, boolean>;
    recoveryYoloDrafts?: Record<string, boolean>;
    recoveryCwdFor?: (agent: Agent) => string;
    refresh?: () => Promise<void>;
    setSelectedAgentId?: Dispatch<SetStateAction<string | null>>;
    setViewMode?: Dispatch<
      SetStateAction<"agents" | "history" | "experiments">
    >;
    setActionNotice: Dispatch<
      SetStateAction<{ kind: "success" | "error"; text: string } | null>
    >;
    instructionAttemptRef: RefObject<{
      key: string;
      signature: string;
      deliveryId: string;
      inFlight?: boolean;
    } | null>;
    setBusyAction: Dispatch<SetStateAction<string>>;
    postJson: <T>(
      path: string,
      body: unknown,
    ) => Promise<T & { error?: string | undefined }>;
    instructionFileInputRef: RefObject<HTMLInputElement | null>;
    setPendingInstruction: Dispatch<SetStateAction<PendingInstruction | null>>;
    setDialogueRefresh?: Dispatch<SetStateAction<number>>;
  },
  agent: Agent,
  options?: { deliveryMode?: "queue" | "steer"; draft?: string },
) {
  if (!agent.rollout) return;
  if (instructionAttemptRef.current?.inFlight) return;
  const key = managementKey(agent);
  const scopeKey = codexDraftKey(agent);
  const prevDraft = options?.draft ?? getSessionDraft(scopeKey);
  const text = prevDraft.trim();
  if (!agent.pane && /^\/[\w:-]+(?:\s|$)/.test(text)) {
    setActionNotice({kind:"error",text:"请从 / 菜单选择网页命令；项目技能使用 $技能名，终端专用命令请在原终端执行。"});
    return;
  }
  const currentAttachments = getCodexAttachments(scopeKey);
  const blockedAttachment = currentAttachments.find(
    (attachment) => attachment.status !== "ready",
  );
  if (blockedAttachment) {
    setActionNotice({
      kind: "error",
      text:
        blockedAttachment.status === "uploading"
          ? `附件 ${blockedAttachment.name} 仍在上传。`
          : `附件 ${blockedAttachment.name} 上传失败，请移除后重试。`,
    });
    return;
  }
  if (!text && !currentAttachments.length) return;
  const attachmentNames = currentAttachments.map((item) => item.name).filter(Boolean);
  const displayPreview = attachmentNames.length
    ? text
      ? `${text}\n[附件: ${attachmentNames.join(", ")}]`
      : `[附件: ${attachmentNames.join(", ")}]`
    : text;
  const attachmentTokens = currentAttachments.map((attachment) => ({
    token: attachment.token,
  }));
  const action = `instruct:${key}`;
  const signature = JSON.stringify({
    text,
    attachments: attachmentTokens.map((attachment) => attachment.token),
  });
  const previousAttempt = instructionAttemptRef.current;
  const deliveryId =
    previousAttempt?.key === key && previousAttempt.signature === signature
      ? previousAttempt.deliveryId
      : globalThis.crypto?.randomUUID?.() ||
        `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  instructionAttemptRef.current = { key, signature, deliveryId, inFlight: true };
  const isQueueMode = options?.deliveryMode === "queue";
  const sentAt = Date.now();
  const baselineLoaded = Boolean(selectedDialogue);
  const baselineAssistantEvent = selectedDialogue?.events.findLast(
    (event) =>
      event.kind === "assistant" &&
      event.category === "dialogue" &&
      Boolean(event.text),
  );
  const baselineAssistant =
    baselineAssistantEvent?.text || agent.rollout.lastAssistant || "";
  const baselineAssistantId = baselineAssistantEvent?.id || "";
  const baselineUserId =
    selectedDialogue?.events.findLast(
      (event) => event.kind === "user" && Boolean(event.text?.trim()),
    )?.id || "";
  setBusyAction(action);
  setActionNotice(null);
  // Instant mobile feedback: clear input and display user bubble before network roundtrip.
  setSessionDraft(scopeKey, "");
  clearCodexAttachments(scopeKey);
  if (instructionFileInputRef.current) {
    instructionFileInputRef.current.value = "";
  }
  if (!isQueueMode) {
    setPendingInstruction({
      key,
      sentAt,
      prompt: displayPreview,
      sending: true,
      baselineAssistant,
      baselineAssistantId,
      baselineUserId,
      baselineLoaded,
      transport: agent.pane ? "tmux" : "app-server",
      target: agent.pane ? agent.pane.pane : "app-server",
    });
  }
  try {
    const isConnectedAppServer = Boolean(
      snapshot?.appServer?.sessions?.some(
        (session) =>
          session.host === agent.host &&
          session.sessionId === agent.rollout?.id &&
          session.status !== "offline",
      ),
    );
    const needsWakeOptions = !agent.pane && !isConnectedAppServer;
    const wakeCwd =
      needsWakeOptions && recoveryCwdFor ? recoveryCwdFor(agent).trim() : "";
    const draftedModel = needsWakeOptions ? modelDrafts?.[key]?.trim() : "";
    const draftedEffort = needsWakeOptions ? effortDrafts?.[key]?.trim() : "";
    const draftedYolo = needsWakeOptions
      ? (yoloDrafts?.[key] ?? recoveryYoloDrafts?.[key])
      : undefined;
    const result = await postJson<{
      transport: "app-server" | "tmux";
      deliveryMode?: string;
      woken?: boolean;
      queueItem?: { id: string; prompt: string; createdAt?: number };
      target?: string;
      acknowledged?: boolean;
      deduplicated?: boolean;
      deliveryId?: string;
      paneCommand?: string;
      panePid?: number;
    }>("/api/session/instruct", {
      host: agent.host,
      sessionId: agent.rollout.id,
      prompt: text,
      attachments: attachmentTokens,
      deliveryId,
      ...(options?.deliveryMode ? { deliveryMode: options.deliveryMode } : {}),
      ...(wakeCwd ? { cwd: wakeCwd } : {}),
      ...(draftedModel ? { model: draftedModel } : {}),
      ...(draftedEffort ? { effort: draftedEffort } : {}),
      ...(typeof draftedYolo === "boolean" ? { yolo: draftedYolo } : {}),
    });
    instructionAttemptRef.current = null;
    if (
      result.transport === "app-server" &&
      (agent.historical || result.woken)
    ) {
      setViewMode?.("agents");
      setSelectedAgentId?.(`app-server:${agent.host}:${agent.rollout.id}`);
      void refresh?.();
    }
    if (result.deliveryMode !== "queue") {
      setPendingInstruction({
        key,
        sentAt,
        prompt: displayPreview,
        sending: false,
        baselineAssistant,
        baselineAssistantId,
        baselineUserId,
        baselineLoaded,
        transport: result.transport,
        target: result.target || result.transport,
      });
      setDialogueRefresh?.((value) => value + 1);
      if (typeof window !== "undefined" && setDialogueRefresh) {
        window.setTimeout(() => setDialogueRefresh((value) => value + 1), 900);
      }
    }
    return result;
  } catch (error) {
    if (instructionAttemptRef.current?.deliveryId === deliveryId) {
      instructionAttemptRef.current = {
        ...instructionAttemptRef.current,
        inFlight: false,
      };
    }
    if (!isQueueMode) {
      setPendingInstruction((current) =>
        current?.key === key && current.sentAt === sentAt ? null : current,
      );
    }
    if (prevDraft) {
      setSessionDraft(scopeKey, (current) => (current ? current : prevDraft));
    }
    setActionNotice({ kind: "error", text: (error as Error).message });
    return null;
  } finally {
    setBusyAction("");
  }
}
