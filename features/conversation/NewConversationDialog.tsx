"use client";
import { maskAgyEmail, useAgyAccountName } from "./agy-accounts";
import { useEffect, useRef, useState } from "react";
import { LoaderCircle, X } from "lucide-react";
import { ChoiceMenu } from "@/components/choice-menu";
import { bridgeUrl, hostRuntimeConfig } from "@/features/workspace/shared";
import type { AntigravityAuthStatus, ProviderAuthStatusesResponse } from "@/features/workspace/types";
import type { WorkspaceController } from "@/features/workspace/use-workspace-controller";
import { DirectoryPicker } from "./DirectoryPicker";
import { NewSessionSettings } from "./NewSessionSettings";
import { LOCAL_HOST, hostLabel } from "@/lib/execution-host";
import { readJsonResponse } from "@/lib/http-json";

import { NativeModelControl } from "./NativeModelControl";
import { NativePermissionControl, type NativePermission } from "./NativePermissionControl";
import { NewAgentChoice, type NewAgent } from "./NewAgentChoice";
import { conversationRequest, type CatalogEntry } from "./use-session-catalog";
import {
  ComposerAttachmentButton,
  ComposerAttachmentInput,
  ComposerAttachmentList,
  useComposerAttachments,
} from "./use-composer-attachments";
import { useLocale } from "@/lib/i18n";
import { usePluginSlots } from "@/features/plugins/use-plugin-slots";
import "@/features/plugins/plugin-slots.css";
type Props = WorkspaceController & { onNativeCreated?: (entry: CatalogEntry) => void };

export function NewConversationDialog(w: Props) {
  return w.newTaskOpen ? (
    <Dialog workspace={w} />
  ) : null;
}
function Dialog({ workspace: w }: { workspace: Props }) {
  const { tr } = useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  const [provider, setProvider] = useState<NewAgent>("codex");
  const [nativeBusy, setNativeBusy] = useState(false);
  const [nativeModel, setNativeModel] = useState("");
  const [nativeEffort, setNativeEffort] = useState("");
  const defaultHostAgyProfile =
    hostRuntimeConfig(w.snapshot.management, w.newTaskDraft.host).defaultAgyProfile || "";
  const [agyProfile, setAgyProfile] = useState(defaultHostAgyProfile);
  const [agyAuthCache, setAgyAuthCache] = useState<{
    host: string;
    auth: AntigravityAuthStatus | null;
  } | null>(null);
  const [autoSupported, setAutoSupported] = useState<boolean | null>(null);
  const [permissionMode, setPermissionMode] = useState<NativePermission>("default");
  const { newSession: newSessionSlots } = usePluginSlots();
  const [slotEnabled, setSlotEnabled] = useState<Record<string, boolean>>({});
  const [slotFields, setSlotFields] = useState<Record<string, Record<string, string>>>({});
  const selectedHostEntry = w.snapshot.hosts.find(
    (item) => item.alias === w.newTaskDraft.host,
  );
  const localHostEntry = w.snapshot.hosts.find(
    (item) => item.alias === LOCAL_HOST,
  );
  const targetLocalEntry =
    selectedHostEntry?.kind === "local" ? selectedHostEntry : localHostEntry;
  const localProviderSupported =
    provider === "codex"
      ? Boolean(targetLocalEntry?.localProviders?.codex ?? targetLocalEntry?.reachable)
      : Boolean(
          targetLocalEntry?.localProviders?.[provider] ??
            targetLocalEntry?.nativeCliSupported,
        );
  const hostBlockedForCli =
    (w.newTaskDraft.host === LOCAL_HOST || selectedHostEntry?.kind === "local") &&
    !localProviderSupported;
  const antigravityChoiceLabel =
    (w.newTaskDraft.host === LOCAL_HOST || selectedHostEntry?.kind === "local") &&
    targetLocalEntry?.localCliFlavors?.antigravity === "gemini"
      ? "Gemini CLI"
      : "Antigravity";
  const agyName = useAgyAccountName(w.newTaskDraft.host || "");
  const activeAgyAuth =
    agyAuthCache?.host === w.newTaskDraft.host ? agyAuthCache.auth : null;
  const extraAgyProfiles = activeAgyAuth?.profiles || [];
  useEffect(() => {
    if (provider !== "antigravity" || !w.newTaskDraft.host || hostBlockedForCli) {
      return;
    }
    const host = w.newTaskDraft.host;
    const controller = new AbortController();
    fetch(bridgeUrl(`/api/auth/providers?host=${encodeURIComponent(host)}`), {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) return;
        const data = await readJsonResponse<ProviderAuthStatusesResponse>(res);
        if (!controller.signal.aborted) {
          setAgyAuthCache({ host, auth: data.antigravity || null });
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [provider, w.newTaskDraft.host, hostBlockedForCli]);
  const attach = useComposerAttachments({
    host: w.newTaskDraft.host,
    scope: "new-session",
    onError: (text) => w.setActionNotice({ kind: "error", text }),
  });
  const busy = w.busyAction === "create-task" || nativeBusy;
  const createLockRef = useRef(false);
  const createAttemptRef = useRef<{ signature: string; id: string } | null>(null);
  async function create() {
    if (createLockRef.current || busy || attach.hasUnready) return;
    createLockRef.current = true;
    try {
    let effectiveCwd = w.newTaskDraft.cwd;
    const enabledSlots = newSessionSlots.filter(
      (slot) => slotEnabled[`${slot.pluginId}:${slot.id}`],
    );
    if (enabledSlots.length > 0) {
      setNativeBusy(true);
      w.setActionNotice(null);
      try {
        for (const slot of enabledSlots) {
          const slotKey = `${slot.pluginId}:${slot.id}`;
          const extraFields = slotFields[slotKey] || {};
          const res = await fetch(
            bridgeUrl(
              `/api/plugins/${encodeURIComponent(slot.pluginId)}/actions/${encodeURIComponent(slot.action)}`,
            ),
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                host: w.newTaskDraft.host,
                cwd: effectiveCwd,
                provider,
                ...extraFields,
              }),
            },
          );
          const body = await readJsonResponse(res, `${slot.pluginName} 准备失败`);
          if (!res.ok) {
            throw new Error(body?.error || `${slot.pluginName} 准备失败`);
          }
          if (typeof body?.cwd === "string" && body.cwd.trim()) {
            effectiveCwd = body.cwd.trim();
          }
        }
      } catch (cause) {
        w.setActionNotice({ kind: "error", text: (cause as Error).message });
        setNativeBusy(false);
        return;
      }
    }
    if (provider === "codex") {
      setNativeBusy(false);
      const ok = await w.createTask(
        attach.readyTokens,
        effectiveCwd !== w.newTaskDraft.cwd ? { cwd: effectiveCwd } : undefined,
      );
      if (ok) attach.clear();
      return;
    }
    const sig = JSON.stringify({
      host: w.newTaskDraft.host,
      cwd: effectiveCwd,
      prompt: w.newTaskDraft.prompt.trim(),
      provider,
      tokens: attach.readyTokens.map((t) => t.token),
    });
    if (createAttemptRef.current?.signature !== sig) {
      createAttemptRef.current = { signature: sig, id: crypto.randomUUID() };
    }
    const requestId = createAttemptRef.current.id;
    setNativeBusy(true); w.setActionNotice(null);
    try {
      const entry = await conversationRequest<CatalogEntry>("/api/cli-conversations/send", {
        host: w.newTaskDraft.host,
        cwd: effectiveCwd,
        requestId,
        prompt: w.newTaskDraft.prompt,
        attachments: attach.readyTokens,
        attachmentScope: "new-session",
        provider,
        model: nativeModel,
        effort: nativeEffort,
        permissionMode,
        ...(provider === "antigravity" ? {
          agyProfile,
          expectedEmail: agyProfile ? extraAgyProfiles.find(p => p.profile === agyProfile)?.email : activeAgyAuth?.email,
        } : {}),
      });
      createAttemptRef.current = null;
      attach.clear();
      w.onNativeCreated?.(entry); w.setNewTaskOpen(false);
    } catch (cause) { w.setActionNotice({ kind: "error", text: (cause as Error).message }); }
    finally { setNativeBusy(false); }
    } finally {
      createLockRef.current = false;
    }
  }
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  function close() {
    if (!busy) w.setNewTaskOpen(false);
  }
  return (
    <dialog
      ref={dialog}
      className="new-conversation-dialog"
      aria-labelledby="new-conversation-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <form
        onDragOver={attach.onDragOver}
        onDrop={(e) => {
          if (hostBlockedForCli) return;
          attach.onDrop(e);
        }}
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void create();
        }}
      >
        <header>
          <h2 id="new-conversation-title">新建会话</h2>
          <button
            type="button"
            aria-label="关闭新建会话"
            disabled={busy}
            onClick={close}
          >
            <X size={18} />
          </button>
        </header>
        <fieldset disabled={busy} className="new-conversation-fields">
          <NewAgentChoice antigravityLabel={antigravityChoiceLabel} value={provider} onChange={(next) => { setProvider(next); setNativeModel(""); setNativeEffort(""); setAgyProfile(next === "antigravity" ? (hostRuntimeConfig(w.snapshot.management, w.newTaskDraft.host).defaultAgyProfile || "") : ""); setPermissionMode(next === "claude" ? "auto" : "default"); }} />
          <ChoiceMenu
            label={tr("设备", "Device")}
            fieldLabel={tr("设备", "Device")}
            value={w.newTaskDraft.host}
            options={[
              { value: "", label: tr("选择设备", "Select host") },
              ...w.snapshot.hosts.map((host) => {
                const localReady =
                  host.alias === LOCAL_HOST || host.kind === "local"
                    ? provider === "codex"
                      ? Boolean(host.localProviders?.codex ?? host.reachable)
                      : Boolean(
                          host.localProviders?.[provider] ??
                            host.nativeCliSupported,
                        )
                    : Boolean(host.reachable);
                return {
                  value: host.alias,
                  label: hostLabel(host.alias),
                  description: localReady ? tr("在线", "Online") : tr("离线", "Offline"),
                  disabled: !localReady,
                };
              }),
            ]}
            onChange={(nextHost) => {
              const host = w.snapshot.hosts.find((item) => item.alias === nextHost);
              const runtime = hostRuntimeConfig(w.snapshot.management, nextHost);
              setAgyProfile(runtime.defaultAgyProfile || "");
              setNativeModel("");
              setNativeEffort("");
              w.setNewTaskDraft((value) => ({
                ...value,
                host: nextHost,
                cwd: host?.defaultCwd || host?.agents.find((a) => a.cwd)?.cwd || "",
                transport: "app-server",
                profile: "",
                model: "",
                effort: "",
                preLaunchCommand: runtime.preLaunchCommand,
                yolo: runtime.yolo,
              }));
              w.setNewTaskDirectoryBrowser({
                open: false,
                loading: false,
                error: "",
                listing: null,
              });
            }}
          />
          <DirectoryPicker workspace={w} />
          {newSessionSlots.map((slot) => {
            const slotKey = `${slot.pluginId}:${slot.id}`;
            const checked = Boolean(slotEnabled[slotKey]);
            const fields = slotFields[slotKey] || {};
            return (
              <div className="new-session-plugin-slot" key={slotKey}>
                <label className="new-session-plugin-toggle">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) =>
                      setSlotEnabled((prev) => ({ ...prev, [slotKey]: e.target.checked }))
                    }
                  />
                  <span>{slot.label}</span>
                </label>
                {slot.description && (
                  <p className="new-session-plugin-desc">{slot.description}</p>
                )}
                {checked && slot.fields && slot.fields.length > 0 && (
                  <div className="new-session-plugin-fields">
                    {slot.fields.map((field) => (
                      <label key={field.key}>
                        {field.label}
                        <input
                          type="text"
                          placeholder={field.placeholder}
                          value={fields[field.key] || ""}
                          onChange={(e) =>
                            setSlotFields((prev) => ({
                              ...prev,
                              [slotKey]: {
                                ...(prev[slotKey] || {}),
                                [field.key]: e.target.value,
                              },
                            }))
                          }
                        />
                      </label>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          {provider === "codex" ? (
            <NewSessionSettings workspace={w} />
          ) : (
            <div className="new-session-cli-settings">
              {provider === "antigravity" && extraAgyProfiles.length > 0 && (
                <ChoiceMenu
                  label={tr("Antigravity 账号", "Antigravity account")}
                  fieldLabel={tr("账号", "Account")}
                  value={agyProfile}
                  onChange={(next) => {
                    setAgyProfile(next);
                    setNativeModel("");
                    setNativeEffort("");
                  }}
                  options={[
                    {
                      value: "",
                      label: agyName(activeAgyAuth) + (!defaultHostAgyProfile ? tr(" · 默认", " · Default") : ""),
                      description: maskAgyEmail(activeAgyAuth?.email) || undefined,
                    },
                    ...extraAgyProfiles.map((p, index) => ({
                      value: p.profile || "",
                      label: agyName(p, index + 1) + (defaultHostAgyProfile === p.profile ? tr(" · 默认", " · Default") : ""),
                      description: maskAgyEmail(p.email) || (p.loggedIn ? tr("已登录", "Signed in") : tr("未登录", "Signed out")),
                    })),
                  ]}
                />
              )}
              <NativeModelControl onAutoSupportChange={setAutoSupported} allowLocal={localProviderSupported} agyProfile={agyProfile} host={w.newTaskDraft.host} provider={provider} value={nativeModel} onChange={setNativeModel} effort={nativeEffort} onEffortChange={setNativeEffort} />
              <NativePermissionControl autoSupported={autoSupported} provider={provider} value={permissionMode} onChange={setPermissionMode} />
              <p className="native-note">
                {permissionMode === "auto" ? "自动评估工具权限" : permissionMode === "plan" ? "先调查并生成计划" : permissionMode === "workspace" ? "允许工作区编辑；其他操作按 CLI 策略处理" : "沿用 CLI 默认权限"} · 实时流式输出与交互审批 ·{" "}
                {hostRuntimeConfig(w.snapshot.management, w.newTaskDraft.host).preLaunchCommand
                  ? "已配置主机启动前命令"
                  : "直连启动（可在「设置 → 远程主机」自定义启动前命令）"}
              </p>
              {hostBlockedForCli && (
                <p className="form-error" role="alert">
                  请选择远程设备运行{" "}
                  {provider === "claude" ? "Claude" : "Antigravity"}。
                </p>
              )}
            </div>
          )}
          <label>
            {tr("开始聊什么？", "What do you want to work on?")}
            <textarea
              required={attach.attachments.length === 0}
              rows={3}
              placeholder={tr("描述你想完成的工作…（支持拖拽或粘贴附件）", "Describe the task… (drop or paste files)")}
              value={w.newTaskDraft.prompt}
              onPaste={(e) => {
                if (hostBlockedForCli) return;
                attach.onPaste(e);
              }}
              onChange={(e) =>
                w.setNewTaskDraft((value) => ({
                  ...value,
                  prompt: e.target.value,
                }))
              }
            />
          </label>
          <ComposerAttachmentList
            attachments={attach.attachments}
            onRemove={attach.remove}
          />
          <ComposerAttachmentInput
            inputRef={attach.inputRef}
            onFiles={attach.uploadFiles}
          />
          <div className="composer-attach-bar">
            <ComposerAttachmentButton
              uploading={attach.uploading}
              disabled={!w.newTaskDraft.host || hostBlockedForCli}
              onClick={attach.openPicker}
            />
            <small>
              {tr("支持点击选择、拖拽或 Ctrl+V 粘贴图片/文件", "Click, drag & drop, or paste images/files")}
            </small>
          </div>
          {provider === "codex" && w.newTaskDraft.host !== LOCAL_HOST && <details className="new-conversation-advanced">
            <summary>{tr("高级设置", "Advanced settings")}</summary>
            <ChoiceMenu
              label={tr("运行方式", "Transport")}
              fieldLabel={tr("运行方式", "Transport")}
              value={w.newTaskDraft.transport}
              options={[
                { value: "app-server", label: tr("网页会话", "Web session (App Server)") },
                { value: "tmux", label: tr("终端会话（tmux）", "Terminal session (tmux)") },
              ]}
              onChange={(next) =>
                w.setNewTaskDraft((value) => ({
                  ...value,
                  transport: next as "app-server" | "tmux",
                  ...(next === "tmux" ? { profile: "" } : {}),
                }))
              }
            />
            {w.newTaskDraft.transport === "tmux" && (
              <small>
                {tr(
                  "终端会话（tmux）沿用设备默认 Codex 登录；如需指定独立 GPT 账号请选「网页会话」。",
                  "Terminal (tmux) sessions use the host default Codex login; choose Web session for per-session GPT accounts.",
                )}
              </small>
            )}
            <label>
              启动前命令
              <textarea
                rows={2}
                value={w.newTaskDraft.preLaunchCommand}
                onChange={(e) =>
                  w.setNewTaskDraft((value) => ({
                    ...value,
                    preLaunchCommand: e.target.value,
                  }))
                }
              />
            </label>
            <small>启动新连接时执行；不会自动重启已有连接。</small>
            <button
              type="button"
              disabled={!w.newTaskDraft.host || Boolean(w.busyAction)}
              onClick={() => void w.saveNewTaskRuntimeConfig()}
            >
              保存为设备默认
            </button>
          </details>}
        </fieldset>
        {w.actionNotice && (
          <p className="form-error" role="status">
            {w.actionNotice.text}
          </p>
        )}
        <footer>
          <button type="button" disabled={busy} onClick={close}>
            取消
          </button>
          <button
            type="submit"
            className="new-conversation-submit"
            disabled={
              busy ||
              attach.hasUnready ||
              hostBlockedForCli ||
              !w.newTaskDraft.host ||
              !w.newTaskDraft.cwd.trim() ||
              (!w.newTaskDraft.prompt.trim() && attach.attachments.length === 0)
            }
          >
            {busy ? <LoaderCircle size={15} className="is-spinning" /> : null}
            {busy ? "正在创建…" : "开始会话"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
