"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronRight,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileText,
  FileVideo,
  Folder,
  FolderUp,
  LoaderCircle,
  Maximize2,
  Minimize2,
  RefreshCw,
  Search,
  WrapText,
  X,
} from "lucide-react";
import {
  buildRemoteFileUrl,
  formatFileSize,
  parentDirOfPath,
  splitPathBreadcrumbs,
  subscribeRemoteFilePreview,
  type RemoteFilePreviewRequest,
} from "@/lib/file-preview";
import { hostLabel, LOCAL_HOST } from "@/lib/execution-host";
import { useLocale } from "@/lib/i18n";
import { DEFAULT_LAYOUT_PREFS, useLayoutPrefs } from "@/lib/layout-prefs";
import { isRemoteBrowserLocation } from "@/lib/remote-ports";
import { readJsonResponse } from "@/lib/http-json";
import {
  bridgeUrl,
  MarkdownBody,
  requestVscodeOpen,
} from "@/features/workspace/shared";
import "./remote-file-preview-drawer.css";

type DirectoryEntry = {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  mtimeMs: number;
};

type RemoteFilePayload = {
  host: string;
  kind:
    | "directory"
    | "markdown"
    | "text"
    | "image"
    | "pdf"
    | "video"
    | "audio"
    | "binary";
  path: string;
  name: string;
  parent: string | null;
  ext?: string;
  size: number;
  mtimeMs: number;
  mime?: string;
  language?: string;
  text?: string | null;
  truncated?: boolean;
  previewBytes?: number;
  maxRawBytes?: number;
  entries?: DirectoryEntry[];
  totalEntries?: number;
};

const noopSubscribe = () => () => {};
const MAX_HISTORY = 50;
const EXPANDED_PREVIEW_BYTES = 4 * 1024 * 1024;

function formatMtime(ms: number) {
  if (!ms) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

function entryIcon(entry: DirectoryEntry) {
  if (entry.isDir) return <Folder size={15} className="file-preview-dir-icon is-dir" />;
  const ext = entry.name.toLowerCase();
  if (/\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/.test(ext)) {
    return <FileImage size={15} className="file-preview-dir-icon" />;
  }
  if (/\.(mp4|m4v|webm|ogv|mov)$/.test(ext)) {
    return <FileVideo size={15} className="file-preview-dir-icon" />;
  }
  if (/\.(mp3|wav|ogg|m4a|flac)$/.test(ext)) {
    return <FileAudio size={15} className="file-preview-dir-icon" />;
  }
  if (/\.(zip|tar|gz|tgz|bz2|xz|7z|rar)$/.test(ext)) {
    return <FileArchive size={15} className="file-preview-dir-icon" />;
  }
  if (/\.(md|mdx|markdown|txt|log|pdf|tex)$/.test(ext)) {
    return <FileText size={15} className="file-preview-dir-icon" />;
  }
  if (/\.(py|ts|tsx|js|mjs|cjs|jsx|json|yaml|yml|toml|sh|css|html|rs|go|c|cpp|h|java|sql)$/.test(ext)) {
    return <FileCode2 size={15} className="file-preview-dir-icon" />;
  }
  return <FileIcon size={15} className="file-preview-dir-icon" />;
}

export function RemoteFilePreviewDrawer() {
  const { tr } = useLocale();
  const isRemoteView = useSyncExternalStore(
    noopSubscribe,
    () => isRemoteBrowserLocation(),
    () => false,
  );

  const [nav, setNav] = useState<{
    items: RemoteFilePreviewRequest[];
    index: number;
    nonce: number;
  }>({ items: [], index: -1, nonce: 0 });
  const [requestedMaxBytes, setRequestedMaxBytes] = useState<number | null>(null);

  const [fetchState, setFetchState] = useState<{
    key: string;
    payload: RemoteFilePayload | null;
    error: string;
  }>({ key: "", payload: null, error: "" });

  const [blobState, setBlobState] = useState<{
    key: string;
    url: string;
    error: string;
  }>({ key: "", url: "", error: "" });

  const [markdownMode, setMarkdownMode] = useState<"rendered" | "source">("rendered");
  const [wrapLines, setWrapLines] = useState(false);
  const [imageActualSize, setImageActualSize] = useState(false);
  const [dirFilter, setDirFilter] = useState("");
  const [copiedKey, setCopiedKey] = useState<"" | "path" | "content">("");
  const [vscodeBusy, setVscodeBusy] = useState(false);
  const [vscodeError, setVscodeError] = useState("");
  const { prefs: layoutPrefs, update: updateLayoutPrefs } = useLayoutPrefs();

  const highlightedLineRef = useRef<HTMLTableRowElement | null>(null);
  const current = nav.index >= 0 ? nav.items[nav.index] || null : null;
  const requestKey = current
    ? `${current.host}\0${current.path}\0${requestedMaxBytes ?? ""}\0${nav.nonce}`
    : "";

  const loading = Boolean(requestKey && fetchState.key !== requestKey);
  const payload = requestKey && fetchState.key === requestKey ? fetchState.payload : null;
  const error = requestKey && fetchState.key === requestKey ? fetchState.error : "";

  const isBlobKind = payload?.kind === "image" || payload?.kind === "pdf";
  const maxRawBytes = payload?.maxRawBytes || 50 * 1024 * 1024;
  const blobTooLarge = Boolean(isBlobKind && payload && payload.size > maxRawBytes);
  const blobKey =
    current && payload && isBlobKind && !blobTooLarge
      ? `${requestKey}\0${payload.path}\0${payload.size}`
      : "";
  const blobLoading = Boolean(blobKey && blobState.key !== blobKey);
  const blobUrl = blobKey && blobState.key === blobKey ? blobState.url : "";
  const blobError = blobTooLarge && payload
    ? tr(
        `文件大小 (${formatFileSize(payload.size)}) 超过在线预览上限 (${formatFileSize(maxRawBytes)})`,
        `File size (${formatFileSize(payload.size)}) exceeds inline preview limit (${formatFileSize(maxRawBytes)})`,
      )
    : blobKey && blobState.key === blobKey
      ? blobState.error
      : "";

  const navigateTo = useCallback((next: RemoteFilePreviewRequest) => {
    setRequestedMaxBytes(null);
    setDirFilter("");
    setImageActualSize(false);
    setVscodeError("");
    setMarkdownMode(next.line ? "source" : "rendered");
    setNav((prev) => {
      const active = prev.index >= 0 ? prev.items[prev.index] : null;
      if (
        active &&
        active.host === next.host &&
        active.path === next.path &&
        (active.line ?? null) === (next.line ?? null) &&
        (active.column ?? null) === (next.column ?? null)
      ) {
        return { ...prev, nonce: prev.nonce + 1 };
      }
      const base = prev.items.slice(0, prev.index + 1);
      const updated = [...base, next].slice(-MAX_HISTORY);
      return { items: updated, index: updated.length - 1, nonce: prev.nonce + 1 };
    });
  }, []);

  const closeDrawer = useCallback(() => {
    setNav({ items: [], index: -1, nonce: 0 });
    setVscodeError("");
  }, []);

  useEffect(() => {
    return subscribeRemoteFilePreview((target) => {
      navigateTo(target);
    });
  }, [navigateTo]);

  useEffect(() => {
    if (!current) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeDrawer();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [current, closeDrawer]);

  // Fetch JSON metadata & text/directory preview
  useEffect(() => {
    if (!current || !requestKey) return;
    const controller = new AbortController();
    const url = buildRemoteFileUrl(bridgeUrl, {
      host: current.host,
      path: current.path,
      maxBytes: requestedMaxBytes,
    });
    fetch(url, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        const data = await readJsonResponse<RemoteFilePayload & { error?: string }>(
          response,
          tr("读取文件失败", "Failed to load file"),
        );
        if (!response.ok) {
          throw new Error(data.error || `HTTP ${response.status}`);
        }
        setFetchState({ key: requestKey, payload: data, error: "" });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setFetchState({
          key: requestKey,
          payload: null,
          error: err instanceof Error ? err.message : tr("读取文件失败", "Failed to load file"),
        });
      });
    return () => controller.abort();
  }, [current, requestKey, requestedMaxBytes, tr]);

  // Fetch binary blob URL for image & pdf inline preview
  useEffect(() => {
    if (!current || !payload || !blobKey) return;
    let revokedUrl = "";
    const controller = new AbortController();
    const rawUrl = buildRemoteFileUrl(bridgeUrl, {
      host: current.host,
      path: payload.path,
      raw: true,
    });
    fetch(rawUrl, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          let message = `HTTP ${response.status}`;
          try {
            const parsed = JSON.parse(text);
            if (parsed?.error) message = parsed.error;
          } catch {
            if (text.trim()) message = text.trim().slice(0, 200);
          }
          throw new Error(message);
        }
        const blob = await response.blob();
        const typedBlob =
          payload.kind === "pdf" && blob.type !== "application/pdf"
            ? new Blob([blob], { type: "application/pdf" })
            : blob;
        const objectUrl = URL.createObjectURL(typedBlob);
        revokedUrl = objectUrl;
        setBlobState({ key: blobKey, url: objectUrl, error: "" });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setBlobState({
          key: blobKey,
          url: "",
          error: err instanceof Error ? err.message : tr("预览加载失败", "Preview load failed"),
        });
      });
    return () => {
      controller.abort();
      if (revokedUrl) URL.revokeObjectURL(revokedUrl);
    };
  }, [current, payload, blobKey, tr]);

  const lines = useMemo(() => {
    if (!payload || typeof payload.text !== "string") return [];
    return payload.text.split(/\r\n|\n/);
  }, [payload]);

  const showSourceView =
    payload?.kind === "text" ||
    (payload?.kind === "markdown" && markdownMode === "source");

  // Auto-scroll to highlighted line once source lines mount
  useEffect(() => {
    if (!showSourceView || !current?.line || !highlightedLineRef.current) return;
    highlightedLineRef.current.scrollIntoView({
      block: "center",
      behavior: "smooth",
    });
  }, [showSourceView, current?.line, lines.length]);

  const filteredEntries = useMemo(() => {
    if (!payload?.entries) return [];
    const q = dirFilter.trim().toLowerCase();
    if (!q) return payload.entries;
    return payload.entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [payload, dirFilter]);

  const breadcrumbs = useMemo(
    () => splitPathBreadcrumbs(payload?.path || current?.path || ""),
    [payload, current],
  );

  if (!current) return null;

  const activePath = payload?.path || current.path;
  const activeName = payload?.name || activePath.split("/").pop() || activePath;
  const downloadUrl = buildRemoteFileUrl(bridgeUrl, {
    host: current.host,
    path: activePath,
    raw: true,
    download: true,
  });
  const streamUrl = buildRemoteFileUrl(bridgeUrl, {
    host: current.host,
    path: activePath,
    raw: true,
  });
  const canDownload =
    payload &&
    payload.kind !== "directory" &&
    payload.size <= (payload.maxRawBytes || 50 * 1024 * 1024);

  async function copyText(text: string, key: "path" | "content") {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? "" : prev));
      }, 1800);
    } catch {
      /* clipboard blocked */
    }
  }

  async function handleOpenVscode() {
    if (!current || vscodeBusy) return;
    setVscodeBusy(true);
    setVscodeError("");
    try {
      const isDir = payload?.kind === "directory";
      await requestVscodeOpen({
        host: current.host,
        cwd: isDir ? activePath : current.cwd || parentDirOfPath(activePath),
        file: isDir ? undefined : activePath,
        line: isDir ? null : current.line ?? null,
        column: isDir ? null : current.column ?? null,
      });
    } catch (err) {
      setVscodeError(
        err instanceof Error ? err.message : tr("无法打开 VS Code", "Failed to open VS Code"),
      );
    } finally {
      setVscodeBusy(false);
    }
  }

  const canGoBack = nav.index > 0;
  const canGoForward = nav.index >= 0 && nav.index < nav.items.length - 1;
  const startDrawerResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = layoutPrefs.drawerWidth;
    const onMove = (moveEvent: PointerEvent) => {
      updateLayoutPrefs({ drawerWidth: startWidth + (startX - moveEvent.clientX) });
    };
    const onEnd = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  };

  return (
    <div
      className="file-preview-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) closeDrawer();
      }}
    >
      <aside
        className="file-preview-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={tr(`文件预览：${activeName}`, `File preview: ${activeName}`)}
      >
        <div
          className="drawer-edge-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label={tr("拖动调整预览抽屉宽度（双击重置）", "Resize preview drawer (double-click to reset)")}
          title={tr("左右拖动调整抽屉宽度（双击重置）", "Drag to resize drawer width")}
          onPointerDown={startDrawerResize}
          onDoubleClick={() =>
            updateLayoutPrefs({ drawerWidth: DEFAULT_LAYOUT_PREFS.drawerWidth })
          }
        />
        <header className="file-preview-header">
          <div className="file-preview-header-top">
            <div className="file-preview-title-group">
              <div className="file-preview-nav-btns">
                <button
                  type="button"
                  className="file-preview-btn is-icon"
                  disabled={!canGoBack}
                  title={tr("后退", "Back")}
                  aria-label={tr("后退", "Back")}
                  onClick={() => {
                    if (!canGoBack) return;
                    const prevReq = nav.items[nav.index - 1];
                    setRequestedMaxBytes(null);
                    setDirFilter("");
                    setMarkdownMode(prevReq?.line ? "source" : "rendered");
                    setNav((prev) => ({
                      ...prev,
                      index: Math.max(0, prev.index - 1),
                      nonce: prev.nonce + 1,
                    }));
                  }}
                >
                  <ArrowLeft size={14} />
                </button>
                <button
                  type="button"
                  className="file-preview-btn is-icon"
                  disabled={!canGoForward}
                  title={tr("前进", "Forward")}
                  aria-label={tr("前进", "Forward")}
                  onClick={() => {
                    if (!canGoForward) return;
                    const nextReq = nav.items[nav.index + 1];
                    setRequestedMaxBytes(null);
                    setDirFilter("");
                    setMarkdownMode(nextReq?.line ? "source" : "rendered");
                    setNav((prev) => ({
                      ...prev,
                      index: Math.min(prev.items.length - 1, prev.index + 1),
                      nonce: prev.nonce + 1,
                    }));
                  }}
                >
                  <ArrowRight size={14} />
                </button>
              </div>
              <h3 className="file-preview-title" title={activePath}>
                {activeName}
              </h3>
              <span className="file-preview-pill">{hostLabel(current.host)}</span>
              {current.line && payload?.kind !== "directory" && (
                <span className="file-preview-pill is-accent">
                  L{current.line}
                  {current.column ? `:${current.column}` : ""}
                </span>
              )}
            </div>

            <div className="file-preview-actions">
              {payload?.kind === "markdown" && (
                <button
                  type="button"
                  className={`file-preview-btn ${markdownMode === "rendered" ? "is-active" : ""}`}
                  onClick={() =>
                    setMarkdownMode((m) => (m === "rendered" ? "source" : "rendered"))
                  }
                >
                  {markdownMode === "rendered" ? <Code2 size={13} /> : <Eye size={13} />}
                  {markdownMode === "rendered"
                    ? tr("源码", "Source")
                    : tr("渲染", "Preview")}
                </button>
              )}

              {showSourceView && (
                <button
                  type="button"
                  className={`file-preview-btn ${wrapLines ? "is-active" : ""}`}
                  title={tr("切换自动换行", "Toggle line wrap")}
                  onClick={() => setWrapLines((w) => !w)}
                >
                  <WrapText size={13} />
                  {tr("换行", "Wrap")}
                </button>
              )}

              {payload?.kind === "image" && blobUrl && (
                <button
                  type="button"
                  className={`file-preview-btn ${imageActualSize ? "is-active" : ""}`}
                  onClick={() => setImageActualSize((v) => !v)}
                >
                  {imageActualSize ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                  {imageActualSize ? tr("适应窗口", "Fit") : "100%"}
                </button>
              )}

              {typeof payload?.text === "string" && (
                <button
                  type="button"
                  className="file-preview-btn"
                  onClick={() => void copyText(payload.text || "", "content")}
                >
                  {copiedKey === "content" ? <Check size={13} /> : <Copy size={13} />}
                  {copiedKey === "content"
                    ? tr("已复制", "Copied")
                    : tr("复制内容", "Copy")}
                </button>
              )}

              <button
                type="button"
                className="file-preview-btn"
                title={tr("复制完整路径", "Copy full path")}
                onClick={() => void copyText(activePath, "path")}
              >
                {copiedKey === "path" ? <Check size={13} /> : <Copy size={13} />}
                {copiedKey === "path"
                  ? tr("已复制路径", "Copied")
                  : tr("路径", "Path")}
              </button>

              {(payload?.kind === "pdf" || payload?.kind === "image") && blobUrl && (
                <a
                  className="file-preview-btn"
                  href={blobUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink size={13} />
                  {tr("新标签", "New tab")}
                </a>
              )}

              {canDownload && (
                <a
                  className="file-preview-btn is-primary"
                  href={downloadUrl}
                  download={activeName}
                >
                  <Download size={13} />
                  {tr("下载", "Download")}
                </a>
              )}

              {!isRemoteView && current.host !== LOCAL_HOST && (
                <button
                  type="button"
                  className="file-preview-btn"
                  disabled={vscodeBusy}
                  title={vscodeError || tr("在本机 VS Code Remote SSH 中打开", "Open in local VS Code Remote SSH")}
                  onClick={() => void handleOpenVscode()}
                >
                  {vscodeBusy ? (
                    <LoaderCircle size={13} className="is-spinning" />
                  ) : (
                    <ExternalLink size={13} />
                  )}
                  VS Code
                </button>
              )}

              <button
                type="button"
                className="file-preview-btn is-icon"
                title={tr("重新加载", "Reload")}
                aria-label={tr("重新加载", "Reload")}
                onClick={() => setNav((prev) => ({ ...prev, nonce: prev.nonce + 1 }))}
              >
                <RefreshCw size={13} />
              </button>

              <button
                type="button"
                className="file-preview-btn is-icon"
                title={tr("关闭 (Esc)", "Close (Esc)")}
                aria-label={tr("关闭文件预览", "Close file preview")}
                onClick={closeDrawer}
              >
                <X size={15} />
              </button>
            </div>
          </div>

          <nav
            className="file-preview-breadcrumbs"
            aria-label={tr("文件路径导航", "File path breadcrumbs")}
          >
            {breadcrumbs.map((crumb, idx) => {
              const isLast = idx === breadcrumbs.length - 1;
              return (
                <span key={crumb.path} style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
                  {idx > 0 && <ChevronRight size={11} aria-hidden="true" />}
                  <button
                    type="button"
                    className={`file-preview-crumb ${isLast ? "is-current" : ""}`}
                    title={crumb.path}
                    onClick={() =>
                      navigateTo({
                        host: current.host,
                        cwd: current.cwd,
                        path: crumb.path,
                      })
                    }
                  >
                    {crumb.label}
                  </button>
                </span>
              );
            })}
          </nav>
        </header>

        {payload && (
          <div className="file-preview-meta-bar">
            <div className="file-preview-meta-left">
              {payload.kind === "directory" ? (
                <span>
                  {tr(
                    `目录 · ${payload.totalEntries ?? payload.entries?.length ?? 0} 项`,
                    `Directory · ${payload.totalEntries ?? payload.entries?.length ?? 0} items`,
                  )}
                </span>
              ) : (
                <>
                  <span>{formatFileSize(payload.size)}</span>
                  {payload.language && <span>{payload.language}</span>}
                  {typeof payload.text === "string" && (
                    <span>{tr(`${lines.length} 行`, `${lines.length} lines`)}</span>
                  )}
                  {payload.mime && <span>{payload.mime.split(";")[0]}</span>}
                </>
              )}
            </div>
            <div className="file-preview-meta-right">
              {payload.mtimeMs > 0 && <span>{formatMtime(payload.mtimeMs)}</span>}
              {vscodeError && (
                <span style={{ color: "var(--red, #e5484d)" }}>{vscodeError}</span>
              )}
            </div>
          </div>
        )}

        {payload?.truncated && payload.kind !== "directory" && (
          <div className="file-preview-banner">
            <span>
              {tr(
                `文件较大，当前仅预览前 ${formatFileSize(payload.previewBytes || 0)}（总计 ${formatFileSize(payload.size)}）。`,
                `Large file: showing first ${formatFileSize(payload.previewBytes || 0)} of ${formatFileSize(payload.size)}.`,
              )}
            </span>
            <div className="file-preview-actions">
              {(requestedMaxBytes || 0) < EXPANDED_PREVIEW_BYTES &&
                payload.size > (payload.previewBytes || 0) && (
                  <button
                    type="button"
                    className="file-preview-btn"
                    onClick={() => setRequestedMaxBytes(EXPANDED_PREVIEW_BYTES)}
                  >
                    {tr("加载更多 (最高 4 MiB)", "Load more (up to 4 MiB)")}
                  </button>
                )}
              {canDownload && (
                <a className="file-preview-btn" href={downloadUrl} download={activeName}>
                  <Download size={13} />
                  {tr("下载完整文件", "Download full file")}
                </a>
              )}
            </div>
          </div>
        )}

        <div className="file-preview-body">
          {loading && (
            <div className="file-preview-state">
              <LoaderCircle size={22} className="is-spinning" />
              <span>{tr("正在读取远端文件…", "Loading remote file…")}</span>
            </div>
          )}

          {!loading && error && (
            <div className="file-preview-state is-error">
              <AlertTriangle size={24} />
              <strong>{tr("无法打开此文件", "Unable to open file")}</strong>
              <p className="file-preview-error-detail">{error}</p>
              <div className="file-preview-actions">
                <button
                  type="button"
                  className="file-preview-btn"
                  onClick={() => setNav((prev) => ({ ...prev, nonce: prev.nonce + 1 }))}
                >
                  <RefreshCw size={13} />
                  {tr("重试", "Retry")}
                </button>
                {parentDirOfPath(activePath) !== activePath && (
                  <button
                    type="button"
                    className="file-preview-btn"
                    onClick={() =>
                      navigateTo({
                        host: current.host,
                        cwd: current.cwd,
                        path: parentDirOfPath(activePath),
                      })
                    }
                  >
                    <FolderUp size={13} />
                    {tr("打开上级目录", "Open parent folder")}
                  </button>
                )}
              </div>
            </div>
          )}

          {!loading && !error && payload?.kind === "directory" && (
            <div className="file-preview-dir">
              <div className="file-preview-dir-toolbar">
                {payload.parent && (
                  <button
                    type="button"
                    className="file-preview-btn"
                    onClick={() =>
                      navigateTo({
                        host: current.host,
                        cwd: payload.parent || current.cwd,
                        path: payload.parent!,
                      })
                    }
                  >
                    <FolderUp size={13} />
                    {tr("上一级", "Up")}
                  </button>
                )}
                <label className="file-preview-dir-search">
                  <Search size={14} aria-hidden="true" />
                  <input
                    type="search"
                    value={dirFilter}
                    placeholder={tr("筛选当前目录中的文件或文件夹…", "Filter files and folders…")}
                    onChange={(event) => setDirFilter(event.target.value)}
                  />
                </label>
              </div>
              {payload.truncated && (
                <div className="file-preview-banner">
                  <span>
                    {tr(
                      `当前目录包含 ${payload.totalEntries} 项，仅显示前 ${payload.entries?.length || 0} 项。`,
                      `Directory contains ${payload.totalEntries} items; showing first ${payload.entries?.length || 0}.`,
                    )}
                  </span>
                </div>
              )}
              <ul className="file-preview-dir-list">
                {filteredEntries.length === 0 ? (
                  <li className="file-preview-state">
                    <span>
                      {dirFilter.trim()
                        ? tr("没有匹配的文件或目录", "No matching files or folders")
                        : tr("空目录", "Empty directory")}
                    </span>
                  </li>
                ) : (
                  filteredEntries.map((entry) => (
                    <li className="file-preview-dir-item" key={entry.path}>
                      <button
                        type="button"
                        className="file-preview-dir-row"
                        onClick={() =>
                          navigateTo({
                            host: current.host,
                            cwd: payload.path,
                            path: entry.path,
                          })
                        }
                      >
                        {entryIcon(entry)}
                        <span className="file-preview-dir-name" title={entry.name}>
                          {entry.name}
                          {entry.isDir ? "/" : ""}
                        </span>
                        {!entry.isDir && (
                          <span className="file-preview-dir-size">
                            {formatFileSize(entry.size)}
                          </span>
                        )}
                        {entry.mtimeMs > 0 && (
                          <span className="file-preview-dir-time">
                            {formatMtime(entry.mtimeMs)}
                          </span>
                        )}
                      </button>
                      {!entry.isDir && entry.size <= (payload.maxRawBytes || 50 * 1024 * 1024) && (
                        <a
                          className="file-preview-btn is-icon file-preview-dir-dl"
                          href={buildRemoteFileUrl(bridgeUrl, {
                            host: current.host,
                            path: entry.path,
                            raw: true,
                            download: true,
                          })}
                          download={entry.name}
                          title={tr(`下载 ${entry.name}`, `Download ${entry.name}`)}
                          aria-label={tr(`下载 ${entry.name}`, `Download ${entry.name}`)}
                          onClick={(event) => event.stopPropagation()}
                        >
                          <Download size={13} />
                        </a>
                      )}
                    </li>
                  ))
                )}
              </ul>
            </div>
          )}

          {!loading && !error && payload?.kind === "markdown" && markdownMode === "rendered" && (
            <div className="file-preview-markdown">
              <MarkdownBody
                value={payload.text || ""}
                remoteHost={current.host}
                remoteCwd={parentDirOfPath(payload.path)}
              />
            </div>
          )}

          {!loading && !error && showSourceView && (
            <div className="file-preview-code-wrap">
              <table className={`file-preview-code-table ${wrapLines ? "is-wrapped" : ""}`}>
                <tbody>
                  {lines.map((lineText, idx) => {
                    const lineNumber = idx + 1;
                    const isHighlighted = current.line === lineNumber;
                    return (
                      <tr
                        key={lineNumber}
                        ref={isHighlighted ? highlightedLineRef : undefined}
                        className={`file-preview-code-row ${isHighlighted ? "is-highlighted" : ""}`}
                      >
                        <td className="file-preview-line-no">{lineNumber}</td>
                        <td className="file-preview-line-text">{lineText || " "}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {!loading && !error && payload?.kind === "image" && (
            blobLoading ? (
              <div className="file-preview-state">
                <LoaderCircle size={22} className="is-spinning" />
                <span>{tr("正在加载图片…", "Loading image…")}</span>
              </div>
            ) : blobError ? (
              <div className="file-preview-state is-error">
                <AlertTriangle size={22} />
                <p className="file-preview-error-detail">{blobError}</p>
              </div>
            ) : (
              <div className={`file-preview-image-stage ${imageActualSize ? "is-actual" : ""}`}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={blobUrl} alt={activeName} />
              </div>
            )
          )}

          {!loading && !error && payload?.kind === "pdf" && (
            blobLoading ? (
              <div className="file-preview-state">
                <LoaderCircle size={22} className="is-spinning" />
                <span>{tr("正在加载 PDF 文档…", "Loading PDF document…")}</span>
              </div>
            ) : blobError ? (
              <div className="file-preview-state is-error">
                <AlertTriangle size={22} />
                <p className="file-preview-error-detail">{blobError}</p>
              </div>
            ) : (
              <iframe
                className="file-preview-pdf-frame"
                src={blobUrl}
                title={activeName}
              />
            )
          )}

          {!loading && !error && payload?.kind === "video" && (
            <div className="file-preview-media-stage">
              <video src={streamUrl} controls playsInline preload="metadata" />
            </div>
          )}

          {!loading && !error && payload?.kind === "audio" && (
            <div className="file-preview-media-stage">
              <FileAudio size={40} style={{ color: "var(--muted)" }} />
              <strong>{activeName}</strong>
              <audio src={streamUrl} controls preload="metadata" />
            </div>
          )}

          {!loading && !error && payload?.kind === "binary" && (
            <div className="file-preview-state">
              <div className="file-preview-binary-card">
                <FileIcon size={34} style={{ color: "var(--muted)" }} />
                <h4>{activeName}</h4>
                <div className="file-preview-binary-kv">
                  <div>
                    <span>{tr("主机", "Host")}</span>
                    <code>{hostLabel(current.host)}</code>
                  </div>
                  <div>
                    <span>{tr("路径", "Path")}</span>
                    <code>{payload.path}</code>
                  </div>
                  <div>
                    <span>{tr("大小", "Size")}</span>
                    <code>{formatFileSize(payload.size)}</code>
                  </div>
                  <div>
                    <span>{tr("类型", "MIME")}</span>
                    <code>{payload.mime || "application/octet-stream"}</code>
                  </div>
                </div>
                {canDownload ? (
                  <a
                    className="file-preview-btn is-primary"
                    href={downloadUrl}
                    download={activeName}
                  >
                    <Download size={14} />
                    {tr("下载文件", "Download file")}
                  </a>
                ) : (
                  <p className="file-preview-error-detail">
                    {tr(
                      `文件超过网页下载上限 (${formatFileSize(payload.maxRawBytes || 50 * 1024 * 1024)})，请通过 SSH / scp 获取。`,
                      `File exceeds web download limit (${formatFileSize(payload.maxRawBytes || 50 * 1024 * 1024)}); please fetch via SSH / scp.`,
                    )}
                  </p>
                )}
              </div>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
