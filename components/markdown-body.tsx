"use client";

import { Children, isValidElement, memo, useMemo, useState, type ComponentType, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import { FormulaCodeBlock, InlineFormulaCode } from "./formula-preview";
import { MermaidDiagramBlock } from "./mermaid-diagram";
import { isInlineFormula } from "../lib/formula-preview.js";
import { copyTextToClipboard } from "@/lib/clipboard";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { isVideoSource } from "../lib/markdown-images.js";
import { openRemoteFilePreview, parentDirOfPath } from "../lib/file-preview.js";
import { markdownUrlTransform } from "../lib/markdown-url.js";
import { normalizeLatexDelimiters, normalizeMarkdownMedia } from "../lib/markdown-math.js";
import { remoteFileTargetFromMarkdownHref } from "../lib/remote-links.js";
import { remotePortTargetFromMarkdownHref } from "../lib/remote-ports.js";
import { useLocale } from "@/lib/i18n";

type RemoteLinkProps = {
  host: string; cwd: string; remotePath: string;
  line: number | null; column: number | null;
  className?: string; children: ReactNode;
};

type RemotePortLinkProps = {
  host: string; port: number; protocol: string; pathAndQuery: string;
  href: string; className?: string; children: ReactNode;
};

export function MarkdownVideo({ src, label }: { src: string; label?: ReactNode }) {
  const { tr } = useLocale();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const videoParams = src.startsWith("/scope-video-api?") ? new URLSearchParams(src.split("?")[1]) : null;
  const videoHost = videoParams?.get("host") || "";
  const videoPath = videoParams?.get("path") || "";
  const videoSrc = retry && src.startsWith("/scope-video-api?") ? `${src}&retry=${retry}` : src;
  return <span className="markdown-video">
    <video key={retry} src={videoSrc} controls preload="metadata" playsInline onError={() => setFailed(true)} aria-label={tr("视频预览", "Video preview")} />
    <span className="markdown-video-caption"><a href={src} target="_blank" rel="noreferrer">{label || tr("打开视频", "Open video")}</a>
      {failed && <button type="button" onClick={() => { setFailed(false); setRetry((count) => count + 1); }}>{tr("加载失败或编码不受支持 · 重试", "Playback failed · Retry")}</button>}
      {videoHost && videoPath && (
        <button
          type="button"
          onClick={() =>
            openRemoteFilePreview({
              host: videoHost,
              cwd: parentDirOfPath(videoPath),
              path: videoPath,
            })
          }
        >
          {tr("文件预览 / 下载", "Inspect / Download")}
        </button>
      )}
    </span>
  </span>;
}

function MarkdownImage({ src, alt, title }: { src: string; alt?: string; title?: string }) {
  const { tr } = useLocale();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const remotePath = src.startsWith("/scope-image-api?") ? new URLSearchParams(src.split("?")[1]).get("path") : src;
  const imageSrc = retry && src.startsWith("/scope-image-api?") ? `${src}&retry=${retry}` : src;
  if (!src || failed) return (
    <span className="markdown-image-error">
      <span>{alt || tr("图片", "Image")}：{tr("图片无法加载", "Failed to load image")}</span>
      {remotePath && <code>{remotePath}</code>}
      {src && <button type="button" onClick={() => { setFailed(false); setRetry(Date.now()); }}>{tr("重试", "Retry")}</button>}
    </span>
  );
  return <img className="markdown-image" src={imageSrc} alt={alt || tr("Agent 引用的图片", "Embedded image")} title={title || alt} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}

function extractNodeText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return "";
}

function MarkdownCodeBlock({
  className,
  source,
  children,
}: {
  className?: string;
  source: string;
  children: ReactNode;
}) {
  const { tr } = useLocale();
  const [copied, setCopied] = useState(false);
  const langMatch = (className || "").match(/language-([^\s]+)/i);
  const language = langMatch ? langMatch[1] : "";

  async function copyCode() {
    const text = source.replace(/\n$/, "");
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <div className="markdown-code-block">
      <div className="markdown-code-head">
        <span className="markdown-code-lang">{language || tr("代码", "code")}</span>
        <button
          type="button"
          className={`markdown-code-copy ${copied ? "is-copied" : ""}`}
          aria-label={copied ? tr("已复制代码", "Code copied") : tr("复制代码", "Copy code")}
          onClick={() => void copyCode()}
        >
          {copied ? (
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M20 6 9 17l-5-5" />
            </svg>
          ) : (
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
              <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
            </svg>
          )}
          <span>{copied ? tr("已复制", "Copied") : tr("复制", "Copy")}</span>
        </button>
      </div>
      <pre>
        <code className={className}>{children}</code>
      </pre>
    </div>
  );
}

export const MarkdownContent = memo(function MarkdownContent({
  value, className = "", remoteHost, remoteCwd, RemoteFileLink, RemotePortLink,
}: {
  value: string; className?: string; remoteHost?: string; remoteCwd?: string;
  RemoteFileLink: ComponentType<RemoteLinkProps>;
  RemotePortLink?: ComponentType<RemotePortLinkProps>;
}) {
  // ReactMarkdown treats these callbacks as component TYPES. Recreating them
  // on snapshot/clock updates unmounts <video>, resetting playback and requests.
  // Keep types stable even when the text grows during a streamed reply.
  const components = useMemo<Components>(() => ({
    pre: ({ children, node: _node }) => {
      const child = Children.toArray(children)[0];
      if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
        const source = extractNodeText(child.props.children);
        const langClass = child.props.className || "";
        if (/^language-(?:tex|latex|math|katex)$/i.test(langClass)) {
          return <FormulaCodeBlock source={source} />;
        }
        if (/^language-mermaid$/i.test(langClass)) {
          return <MermaidDiagramBlock source={source} />;
        }
        // Code blocks never pass through the inline formula heuristic.
        return (
          <MarkdownCodeBlock className={child.props.className} source={source}>
            {child.props.children}
          </MarkdownCodeBlock>
        );
      }
      const fallbackSource = extractNodeText(children);
      return (
        <MarkdownCodeBlock source={fallbackSource}>
          {children}
        </MarkdownCodeBlock>
      );
    },
    code: ({ children, node: _node, ...props }) => {
      const source = String(children ?? "");
      return !props.className && isInlineFormula(source) ? <InlineFormulaCode source={source} /> : <code {...props}>{children}</code>;
    },
    img: ({ src, alt, title }) => isVideoSource(src)
      ? <MarkdownVideo key={String(src)} src={String(src)} label={alt} />
      : <MarkdownImage key={String(src)} src={typeof src === "string" ? src : ""} alt={alt} title={title} />,
    a: ({ href, children, node: _node, className: linkClassName, ...props }) => {
      if (href && isVideoSource(href)) return <MarkdownVideo key={href} src={href} label={children} />;
      if (remoteHost && RemotePortLink) {
        const portTarget = remotePortTargetFromMarkdownHref(href);
        if (portTarget) {
          return (
            <RemotePortLink
              className={linkClassName}
              host={remoteHost}
              port={portTarget.port}
              protocol={portTarget.protocol}
              pathAndQuery={portTarget.pathAndQuery}
              href={href || ""}
            >
              {children}
            </RemotePortLink>
          );
        }
      }
      const target = remoteFileTargetFromMarkdownHref(href, remoteCwd);
      if (remoteHost && target) {
        const parent = target.path.slice(0, target.path.lastIndexOf("/")) || "/";
        return <RemoteFileLink className={linkClassName} host={remoteHost} cwd={remoteCwd || parent} remotePath={target.path} line={target.line} column={target.column}>{children}</RemoteFileLink>;
      }
      return <a {...props} className={linkClassName} href={href}>{children}</a>;
    },
  }), [remoteHost, remoteCwd, RemoteFileLink, RemotePortLink]);
  const urlTransform = useMemo(() => (url: string, key: string) =>
    markdownUrlTransform(url, key, remoteHost, remoteCwd), [remoteHost, remoteCwd]);
  return <div className={`markdown-body ${className}`.trim()}>
    <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]} urlTransform={urlTransform} components={components}>
      {normalizeMarkdownMedia(normalizeLatexDelimiters(value))}
    </ReactMarkdown>
  </div>;
});
