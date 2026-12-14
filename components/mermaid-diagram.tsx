"use client";
import { useEffect, useId, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useLocale } from "@/lib/i18n";
import { copyTextToClipboard } from "@/lib/clipboard";

function detectDiagramKind(source: string): string {
  const firstLine =
    source
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("%%")) || "";
  if (/^(flowchart|graph)\b/i.test(firstLine)) return "Flowchart";
  if (/^sequenceDiagram\b/i.test(firstLine)) return "Sequence";
  if (/^stateDiagram/i.test(firstLine)) return "State";
  if (/^classDiagram\b/i.test(firstLine)) return "Class";
  if (/^erDiagram\b/i.test(firstLine)) return "ER";
  if (/^gantt\b/i.test(firstLine)) return "Gantt";
  if (/^mindmap\b/i.test(firstLine)) return "Mindmap";
  if (/^timeline\b/i.test(firstLine)) return "Timeline";
  if (/^pie\b/i.test(firstLine)) return "Pie";
  if (/^gitGraph\b/i.test(firstLine)) return "GitGraph";
  if (/^journey\b/i.test(firstLine)) return "Journey";
  if (/^xychart/i.test(firstLine)) return "Chart";
  if (/^quadrantChart/i.test(firstLine)) return "Quadrant";
  return "Diagram";
}

function readActiveTheme(): "dark" | "light" {
  if (typeof document === "undefined") return "light";
  const shell = document.querySelector<HTMLElement>("[data-ui-theme]");
  if (shell?.dataset.uiTheme === "dark") return "dark";
  if (shell?.dataset.uiTheme === "light") return "light";
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

let mermaidLoader: Promise<typeof import("mermaid")["default"]> | null = null;
function loadMermaid() {
  if (!mermaidLoader) {
    mermaidLoader = import("mermaid").then((mod) => mod.default);
  }
  return mermaidLoader;
}

export function MermaidDiagramBlock({ source }: { source: string }) {
  const { tr } = useLocale();
  const rawId = useId();
  const cleanSource = useMemo(() => source.replace(/\n$/, "").trim(), [source]);
  const kind = useMemo(() => detectDiagramKind(cleanSource), [cleanSource]);
  const [theme, setTheme] = useState<"dark" | "light">(() => readActiveTheme());
  const [renderState, setRenderState] = useState<{
    source: string;
    theme: "dark" | "light";
    svg: string;
    error: string;
  } | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [expanded, setExpanded] = useState(false);
  const [modalZoom, setModalZoom] = useState(1);
  const [copied, setCopied] = useState(false);

  const isCurrent =
    renderState !== null &&
    renderState.source === cleanSource &&
    renderState.theme === theme;
  const svg = renderState?.svg || "";
  const error = isCurrent ? renderState.error : "";
  const rendering = Boolean(cleanSource) && !isCurrent;

  // Sync automatically with SCOPE light/dark theme toggle
  useEffect(() => {
    if (typeof document === "undefined") return;
    const target = document.querySelector<HTMLElement>("[data-ui-theme]");
    if (!target || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      setTheme(readActiveTheme());
    });
    observer.observe(target, {
      attributes: true,
      attributeFilter: ["data-ui-theme"],
    });
    return () => observer.disconnect();
  }, []);

  // Debounced client-side render so live streaming never flashes broken SVG errors
  useEffect(() => {
    if (!cleanSource) return;
    let cancelled = false;
    const renderId = `scope_mermaid_${rawId.replace(/[^a-zA-Z0-9_]/g, "")}_${Date.now()}`;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const mermaid = await loadMermaid();
          if (cancelled) return;
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            suppressErrorRendering: true,
            theme: theme === "dark" ? "dark" : "default",
            fontFamily: "var(--font-geist-sans), system-ui, -apple-system, sans-serif",
            flowchart: {
              useMaxWidth: true,
              htmlLabels: true,
              curve: "basis",
            },
            sequence: {
              useMaxWidth: true,
            },
            themeVariables:
              theme === "dark"
                ? {
                    background: "#252525",
                    primaryColor: "#2e3545",
                    primaryBorderColor: "#5b6d8a",
                    primaryTextColor: "#ececea",
                    lineColor: "#8b9ab2",
                    secondaryColor: "#2a2d34",
                    tertiaryColor: "#23262c",
                  }
                : {
                    background: "#ffffff",
                    primaryColor: "#eef3fa",
                    primaryBorderColor: "#7892b5",
                    primaryTextColor: "#242424",
                    lineColor: "#637286",
                    secondaryColor: "#f5f6f4",
                    tertiaryColor: "#fafafa",
                  },
          });
          const rendered = await mermaid.render(renderId, cleanSource);
          if (cancelled) return;
          setRenderState({
            source: cleanSource,
            theme,
            svg: rendered.svg,
            error: "",
          });
        } catch (err) {
          if (cancelled) return;
          const msg =
            err instanceof Error
              ? err.message
              : String(err || tr("Mermaid 语法解析失败", "Failed to parse Mermaid diagram"));
          setRenderState((prev) => ({
            source: cleanSource,
            theme,
            svg: prev?.svg && prev.source === cleanSource ? prev.svg : "",
            error: msg.split(/\r?\n/)[0].slice(0, 180),
          }));
        } finally {
          // Clean up any temporary error SVG node mermaid may have appended to body
          const stray = document.getElementById(`d${renderId}`);
          stray?.remove();
        }
      })();
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [cleanSource, theme, rawId, tr]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

  async function handleCopy() {
    const ok = await copyTextToClipboard(cleanSource);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  function handleDownloadSvg() {
    if (!svg) return;
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `mermaid-${kind.toLowerCase()}.svg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const portalRoot =
    typeof document !== "undefined"
      ? document.querySelector(".monitor-shell") || document.body
      : null;

  return (
    <div className="mermaid-block">
      <div className="mermaid-toolbar">
        <span className="mermaid-badge">
          Mermaid · {kind}
        </span>
        <div className="mermaid-toolbar-actions">
          {svg && !showSource && (
            <div className="mermaid-zoom-group" role="group" aria-label={tr("缩放图表", "Zoom diagram")}>
              <button
                type="button"
                className="mermaid-btn"
                title={tr("缩小", "Zoom out")}
                onClick={() => setZoom((z) => Math.max(0.5, Math.round((z - 0.15) * 100) / 100))}
              >
                −
              </button>
              <button
                type="button"
                className="mermaid-btn mermaid-zoom-readout"
                title={tr("重置缩放", "Reset zoom")}
                onClick={() => setZoom(1)}
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                className="mermaid-btn"
                title={tr("放大", "Zoom in")}
                onClick={() => setZoom((z) => Math.min(2.5, Math.round((z + 0.15) * 100) / 100))}
              >
                +
              </button>
            </div>
          )}
          {svg && (
            <button
              type="button"
              className="mermaid-btn"
              onClick={() => {
                setModalZoom(1);
                setExpanded(true);
              }}
              title={tr("全屏查看流程图", "Inspect fullscreen")}
            >
              {tr("大图", "Expand")}
            </button>
          )}
          {svg && (
            <button
              type="button"
              className="mermaid-btn"
              onClick={handleDownloadSvg}
              title={tr("导出 SVG 图片", "Download SVG")}
            >
              SVG
            </button>
          )}
          <button
            type="button"
            className="mermaid-btn"
            aria-pressed={showSource}
            onClick={() => setShowSource((v) => !v)}
          >
            {showSource ? tr("图表", "Preview") : tr("源码", "Source")}
          </button>
          <button
            type="button"
            className={`mermaid-btn ${copied ? "is-copied" : ""}`}
            onClick={() => void handleCopy()}
          >
            {copied ? tr("已复制", "Copied") : tr("复制", "Copy")}
          </button>
        </div>
      </div>

      {showSource || (!svg && !rendering) ? (
        <pre className="mermaid-source-pre">
          <code className="language-mermaid">{cleanSource}</code>
        </pre>
      ) : (
        <div className="mermaid-stage">
          {!svg && rendering ? (
            <div className="mermaid-loading">
              {tr("正在渲染 Mermaid 流程图…", "Rendering Mermaid diagram…")}
            </div>
          ) : (
            <div
              className="mermaid-svg-host"
              style={
                zoom !== 1
                  ? {
                      width: `${Math.round(zoom * 100)}%`,
                      minWidth: zoom > 1 ? `${Math.round(zoom * 100)}%` : undefined,
                    }
                  : undefined
              }
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          )}
        </div>
      )}

      {error && (
        <div className="mermaid-error-note">
          {tr("Mermaid 渲染提示：", "Mermaid notice: ")}
          {error}
        </div>
      )}

      {expanded &&
        svg &&
        portalRoot &&
        createPortal(
          <div
            className="mermaid-lightbox-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={tr("Mermaid 流程图大图", "Mermaid diagram fullscreen")}
            onClick={(event) => {
              if (event.target === event.currentTarget) setExpanded(false);
            }}
          >
            <div className="mermaid-lightbox">
              <header className="mermaid-lightbox-head">
                <strong>Mermaid · {kind}</strong>
                <div className="mermaid-toolbar-actions">
                  <button
                    type="button"
                    className="mermaid-btn"
                    onClick={() =>
                      setModalZoom((z) => Math.max(0.4, Math.round((z - 0.2) * 100) / 100))
                    }
                  >
                    −
                  </button>
                  <button
                    type="button"
                    className="mermaid-btn mermaid-zoom-readout"
                    onClick={() => setModalZoom(1)}
                  >
                    {Math.round(modalZoom * 100)}%
                  </button>
                  <button
                    type="button"
                    className="mermaid-btn"
                    onClick={() =>
                      setModalZoom((z) => Math.min(3.5, Math.round((z + 0.2) * 100) / 100))
                    }
                  >
                    +
                  </button>
                  <button type="button" className="mermaid-btn" onClick={handleDownloadSvg}>
                    SVG
                  </button>
                  <button
                    type="button"
                    className={`mermaid-btn ${copied ? "is-copied" : ""}`}
                    onClick={() => void handleCopy()}
                  >
                    {copied ? tr("已复制", "Copied") : tr("复制", "Copy")}
                  </button>
                  <button
                    type="button"
                    className="mermaid-btn"
                    onClick={() => setExpanded(false)}
                  >
                    {tr("关闭", "Close")}
                  </button>
                </div>
              </header>
              <div className="mermaid-lightbox-stage">
                <div
                  className="mermaid-svg-host"
                  style={{
                    width: `${Math.round(modalZoom * 100)}%`,
                    minWidth: modalZoom > 1 ? `${Math.round(modalZoom * 100)}%` : undefined,
                  }}
                  dangerouslySetInnerHTML={{ __html: svg }}
                />
              </div>
            </div>
          </div>,
          portalRoot,
        )}
    </div>
  );
}
