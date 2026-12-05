"use client";
import { AgentLogo } from "@/components/agent-logo";
import type {
  ProjectEntry,
  ProjectSession,
} from "@/components/project-sidebar";
import { bridgeUrl, relativeTime } from "@/features/workspace/shared";
import type {
  ResearchAssistantCandidate,
  ResearchAssistantMessage,
} from "@/features/workspace/types";
import { readJsonResponse } from "@/lib/http-json";
import { useLocale } from "@/lib/i18n";
import {
  ChevronRight,
  Clock,
  FolderOpen,
  LoaderCircle,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { WorkspaceController } from "./use-workspace-controller";

type ProviderFilter = "all" | "claude" | "antigravity" | "codex";

type FlatSessionItem = {
  project: ProjectEntry;
  session: ProjectSession;
  provider: "codex" | "claude" | "antigravity";
  haystack: string;
  score: number;
};

type DeepSearchState = {
  query: string;
  provider: ProviderFilter;
  host: string;
  loading: boolean;
  error: string;
  durationMs: number;
  candidates: ResearchAssistantCandidate[];
  scans: NonNullable<ResearchAssistantMessage["scans"]>;
};

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlightText(text: string, terms: string[]): ReactNode {
  const cleanTerms = terms
    .map((t) => t.trim())
    .filter((t) => t.length >= 1)
    .sort((a, b) => b.length - a.length)
    .slice(0, 10);
  if (!text || !cleanTerms.length) return text;
  const regex = new RegExp(`(${cleanTerms.map(escapeRegExp).join("|")})`, "gi");
  const parts = text.split(regex);
  if (parts.length <= 1) return text;
  return parts.map((part, index) =>
    index % 2 === 1 ? (
      <mark className="session-search-mark" key={index}>
        {part}
      </mark>
    ) : (
      <Fragment key={index}>{part}</Fragment>
    ),
  );
}

function providerDisplayName(provider?: string) {
  if (provider === "claude") return "Claude";
  if (provider === "antigravity") return "Antigravity";
  return "Codex";
}

function hostDisplayName(host: string, tr: (zh: string, en: string) => string) {
  return host === "@local" ? tr("本机", "Local") : host;
}

export function ResearchAssistant({
  researchAssistantOpen,
  setResearchAssistantOpen,
  openResearchAssistantCandidate,
  snapshot,
  projects = [],
  onOpenProjectSession,
  onOpenDeepCandidate,
}: Pick<
  WorkspaceController,
  | "researchAssistantOpen"
  | "setResearchAssistantOpen"
  | "openResearchAssistantCandidate"
  | "snapshot"
> & {
  projects?: ProjectEntry[];
  onOpenProjectSession?: (project: ProjectEntry, session: ProjectSession) => void;
  onOpenDeepCandidate?: (candidate: ResearchAssistantCandidate) => Promise<void> | void;
}) {
  const { tr } = useLocale();
  const [query, setQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>("all");
  const [hostFilter, setHostFilter] = useState("all");
  const [activeIndex, setActiveIndex] = useState(0);
  const [deep, setDeep] = useState<DeepSearchState | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const hosts = useMemo(
    () =>
      (snapshot.hosts || [])
        .map((h) => ({
          alias: h.alias,
          reachable: Boolean(h.reachable || h.alias === "@local"),
        }))
        .sort((a, b) => Number(b.reachable) - Number(a.reachable) || a.alias.localeCompare(b.alias)),
    [snapshot.hosts],
  );

  // Global Ctrl+K / Cmd+K shortcut + Escape close
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        setResearchAssistantOpen((open) => !open);
        return;
      }
      if (event.key === "Escape" && researchAssistantOpen) {
        event.preventDefault();
        setResearchAssistantOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [researchAssistantOpen, setResearchAssistantOpen]);

  // Focus input on open; cancel pending deep search on close
  useEffect(() => {
    if (researchAssistantOpen) {
      const frame = requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
      return () => cancelAnimationFrame(frame);
    }
    abortRef.current?.abort();
    abortRef.current = null;
  }, [researchAssistantOpen]);

  const tokens = useMemo(
    () =>
      query
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean),
    [query],
  );

  const instantMatches = useMemo<FlatSessionItem[]>(() => {
    const items: FlatSessionItem[] = [];
    const trimmed = query.trim().toLowerCase();
    for (const project of projects) {
      if (hostFilter !== "all" && project.host !== hostFilter) continue;
      for (const session of project.sessions) {
        const provider = (session.provider || "codex") as
          | "codex"
          | "claude"
          | "antigravity";
        if (providerFilter !== "all" && provider !== providerFilter) continue;
        const titleLower = (session.title || "").toLowerCase();
        const cwdLower = (project.cwd || "").toLowerCase();
        const nameLower = (project.name || "").toLowerCase();
        const sidLower = (session.sessionId || session.id || "").toLowerCase();
        const hostLower = (project.host || "").toLowerCase();
        const haystack = `${titleLower} ${nameLower} ${cwdLower} ${sidLower} ${hostLower} ${provider}`;
        let score = 0;
        if (tokens.length > 0) {
          if (!tokens.every((token) => haystack.includes(token))) continue;
          if (titleLower.includes(trimmed)) score += 60;
          if (sidLower.startsWith(trimmed)) score += 90;
          else if (sidLower.includes(trimmed)) score += 50;
          if (nameLower.includes(trimmed)) score += 35;
          if (cwdLower.includes(trimmed)) score += 25;
          for (const token of tokens) {
            if (titleLower.includes(token)) score += 15;
            if (nameLower.includes(token)) score += 8;
          }
        }
        if (session.status === "working") score += 6;
        items.push({ project, session, provider, haystack, score });
      }
    }
    items.sort(
      (a, b) =>
        b.score - a.score ||
        (b.session.lastActivityAt || 0) - (a.session.lastActivityAt || 0),
    );
    return items.slice(0, tokens.length ? 20 : 12);
  }, [projects, hostFilter, providerFilter, query, tokens]);

  const deepMatches = useMemo(() => {
    if (!deep || deep.loading || !deep.candidates.length) return [];
    const instantIds = new Set(
      instantMatches.map(
        (m) => `${m.provider}:${m.project.host}:${m.session.sessionId || m.session.id}`,
      ),
    );
    return deep.candidates.filter((c) => {
      const prov = c.provider || "codex";
      if (providerFilter !== "all" && prov !== providerFilter) return false;
      if (hostFilter !== "all" && c.host !== hostFilter) return false;
      // Keep deep matches even if in instant list when deep search found real transcript evidence!
      if (c.evidence?.length && c.evidence[0].kind !== "metadata") return true;
      return !instantIds.has(`${prov}:${c.host}:${c.sessionId}`);
    });
  }, [deep, instantMatches, providerFilter, hostFilter]);

  const totalNavigable = instantMatches.length + deepMatches.length;
  const clampedIndex = Math.min(activeIndex, Math.max(0, totalNavigable - 1));

  const runDeepSearch = useCallback(
    async (explicitQuery?: string) => {
      const q = (explicitQuery ?? query).trim();
      if (q.length < 2) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const started = performance.now();
      setDeep({
        query: q,
        provider: providerFilter,
        host: hostFilter,
        loading: true,
        error: "",
        durationMs: 0,
        candidates: [],
        scans: [],
      });
      try {
        const response = await fetch(bridgeUrl("/api/assistant/query"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            question: q,
            provider: providerFilter,
            host: hostFilter,
            useAi: false,
          }),
          signal: controller.signal,
        });
        const data = await readJsonResponse<{
          error?: string;
          candidates?: ResearchAssistantCandidate[];
          scans?: ResearchAssistantMessage["scans"];
        }>(response, tr("检索失败", "Search failed"));
        if (!response.ok) {
          throw new Error(data.error || `HTTP ${response.status}`);
        }
        if (controller.signal.aborted) return;
        setDeep({
          query: q,
          provider: providerFilter,
          host: hostFilter,
          loading: false,
          error: "",
          durationMs: Math.round(performance.now() - started),
          candidates: Array.isArray(data.candidates) ? data.candidates : [],
          scans: Array.isArray(data.scans) ? data.scans : [],
        });
        setActiveIndex(0);
      } catch (err) {
        if (controller.signal.aborted) return;
        setDeep({
          query: q,
          provider: providerFilter,
          host: hostFilter,
          loading: false,
          error: (err as Error).message || tr("全文检索失败", "Deep search failed"),
          durationMs: Math.round(performance.now() - started),
          candidates: [],
          scans: [],
        });
      }
    },
    [query, providerFilter, hostFilter, tr],
  );

  const openInstant = useCallback(
    (item: FlatSessionItem) => {
      if (onOpenProjectSession) {
        onOpenProjectSession(item.project, item.session);
      }
      setResearchAssistantOpen(false);
    },
    [onOpenProjectSession, setResearchAssistantOpen],
  );

  const openCandidate = useCallback(
    (candidate: ResearchAssistantCandidate) => {
      if (onOpenDeepCandidate) {
        void onOpenDeepCandidate(candidate);
      } else {
        openResearchAssistantCandidate(candidate);
      }
    },
    [onOpenDeepCandidate, openResearchAssistantCandidate],
  );

  if (!researchAssistantOpen) return null;

  const trimmedQuery = query.trim();
  const canDeepSearch = trimmedQuery.length >= 2 && !deep?.loading;
  const isDeepFreshForQuery =
    Boolean(deep) &&
    deep?.query === trimmedQuery &&
    deep?.provider === providerFilter &&
    deep?.host === hostFilter;

  return (
    <div
      className="session-search-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          setResearchAssistantOpen(false);
        }
      }}
    >
      <section
        className="session-search-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={tr("全局查找会话", "Global session search")}
      >
        <div className="session-search-input-row">
          <Search size={16} className="session-search-icon" />
          <input
            ref={inputRef}
            type="text"
            className="session-search-input"
            value={query}
            maxLength={400}
            placeholder={tr(
              "输入会话标题、目录、ID 或任意聊天内容关键词…",
              "Search session title, directory, ID, or transcript keywords…",
            )}
            aria-label={tr("搜索会话", "Search sessions")}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                if (totalNavigable > 0) {
                  setActiveIndex((i) => (i + 1) % totalNavigable);
                }
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                if (totalNavigable > 0) {
                  setActiveIndex((i) => (i - 1 + totalNavigable) % totalNavigable);
                }
              } else if (event.key === "Enter") {
                event.preventDefault();
                if (event.shiftKey) {
                  if (canDeepSearch) void runDeepSearch();
                  return;
                }
                if (totalNavigable > 0 && clampedIndex < instantMatches.length) {
                  openInstant(instantMatches[clampedIndex]);
                } else if (
                  totalNavigable > 0 &&
                  clampedIndex >= instantMatches.length
                ) {
                  const candidate =
                    deepMatches[clampedIndex - instantMatches.length];
                  if (candidate) openCandidate(candidate);
                } else if (canDeepSearch) {
                  void runDeepSearch();
                }
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="session-search-clear"
              aria-label={tr("清空搜索词", "Clear query")}
              onClick={() => {
                setQuery("");
                setDeep(null);
                setActiveIndex(0);
                inputRef.current?.focus();
              }}
            >
              <X size={14} />
            </button>
          )}
          <button
            type="button"
            className="session-search-deep-btn"
            disabled={!canDeepSearch}
            onClick={() => void runDeepSearch()}
            title={tr(
              "扫描本机与远程设备全部 Codex / Claude / Antigravity 聊天记录正文 (Shift+Enter)",
              "Search full chat transcripts across Codex, Claude & Antigravity on all hosts (Shift+Enter)",
            )}
          >
            {deep?.loading ? (
              <LoaderCircle size={13} className="is-spinning" />
            ) : (
              <Sparkles size={13} />
            )}
            <span>{tr("全文深搜", "Deep Search")}</span>
          </button>
          <button
            type="button"
            className="session-search-close"
            aria-label={tr("关闭查找", "Close search")}
            onClick={() => setResearchAssistantOpen(false)}
          >
            <X size={16} />
          </button>
        </div>

        <div className="session-search-filters">
          <div className="session-search-pills" role="tablist" aria-label="Agent 筛选">
            {(
              [
                { id: "all", label: tr("全部 Agent", "All Agents") },
                { id: "claude", label: "Claude" },
                { id: "antigravity", label: "Antigravity" },
                { id: "codex", label: "Codex" },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={providerFilter === tab.id}
                className={providerFilter === tab.id ? "is-active" : ""}
                onClick={() => {
                  setProviderFilter(tab.id);
                  setActiveIndex(0);
                }}
              >
                {tab.id !== "all" && <AgentLogo provider={tab.id} size={13} />}
                <span>{tab.label}</span>
              </button>
            ))}
          </div>
          {hosts.length > 1 && (
            <select
              className="session-search-host-select"
              aria-label={tr("按设备筛选", "Filter by host")}
              value={hostFilter}
              onChange={(event) => {
                setHostFilter(event.target.value);
                setActiveIndex(0);
              }}
            >
              <option value="all">{tr("全部设备", "All hosts")}</option>
              {hosts.map((h) => (
                <option key={h.alias} value={h.alias}>
                  {hostDisplayName(h.alias, tr)}
                  {h.reachable ? "" : tr("（离线）", " (offline)")}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="session-search-results">
          {instantMatches.length > 0 && (
            <div className="session-search-group">
              <div className="session-search-group-head">
                <span>
                  {trimmedQuery
                    ? tr(`快速匹配（${instantMatches.length}）`, `Instant matches (${instantMatches.length})`)
                    : tr("最近活跃会话", "Recent sessions")}
                </span>
                {trimmedQuery.length >= 2 && !isDeepFreshForQuery && !deep?.loading && (
                  <button
                    type="button"
                    className="session-search-inline-deep"
                    onClick={() => void runDeepSearch()}
                  >
                    <Sparkles size={12} />
                    {tr(`在聊天正文中深搜 “${trimmedQuery.slice(0, 20)}”`, `Search inside transcripts for "${trimmedQuery.slice(0, 20)}"`)}
                  </button>
                )}
              </div>
              <div className="session-search-list" role="listbox">
                {instantMatches.map((item, idx) => {
                  const isActive = idx === clampedIndex;
                  const shortId = (item.session.sessionId || item.session.id).slice(0, 8);
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      key={`${item.project.key}:${item.session.id}`}
                      className={`session-search-row ${isActive ? "is-selected" : ""}`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => openInstant(item)}
                    >
                      <span className="session-search-provider-icon">
                        <AgentLogo provider={item.provider} size={16} />
                      </span>
                      <span className="session-search-row-body">
                        <span className="session-search-row-top">
                          <strong>
                            {highlightText(item.session.title || shortId, tokens)}
                          </strong>
                          <span
                            className={`session-search-status is-${item.session.status}`}
                          >
                            {item.session.status === "working"
                              ? tr("运行中", "Active")
                              : item.session.status === "attention"
                                ? tr("需关注", "Attention")
                                : tr("空闲", "Idle")}
                          </span>
                        </span>
                        <span className="session-search-row-meta">
                          <span>{providerDisplayName(item.provider)}</span>
                          <span>·</span>
                          <span>{hostDisplayName(item.project.host, tr)}</span>
                          {item.project.cwd && (
                            <>
                              <span>·</span>
                              <span className="session-search-cwd" title={item.project.cwd}>
                                <FolderOpen size={11} />
                                {highlightText(item.project.name || item.project.cwd, tokens)}
                              </span>
                            </>
                          )}
                          {shortId && (
                            <>
                              <span>·</span>
                              <code>{highlightText(shortId, tokens)}</code>
                            </>
                          )}
                          {item.session.lastActivityAt ? (
                            <>
                              <span>·</span>
                              <span className="session-search-time">
                                <Clock size={11} />
                                {relativeTime(item.session.lastActivityAt)}
                              </span>
                            </>
                          ) : null}
                        </span>
                      </span>
                      <ChevronRight size={15} className="session-search-arrow" />
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {trimmedQuery.length >= 2 && instantMatches.length === 0 && !deep && (
            <div className="session-search-empty">
              <p>
                {tr(
                  `标题和目录中未直接命中 “${trimmedQuery}”，可以搜索全部设备的完整聊天正文与命令记录：`,
                  `No title/directory match for "${trimmedQuery}". Search inside full chat transcripts across all hosts:`,
                )}
              </p>
              <button
                type="button"
                className="session-search-cta"
                onClick={() => void runDeepSearch()}
              >
                <Sparkles size={14} />
                {tr(`全文深搜 “${trimmedQuery}”`, `Deep search "${trimmedQuery}"`)}
              </button>
            </div>
          )}

          {deep && (
            <div className="session-search-group">
              <div className="session-search-group-head">
                <span>
                  {deep.loading
                    ? tr("正在扫描所有设备的 Codex / Claude / Antigravity 聊天记录…", "Scanning Codex, Claude & Antigravity transcripts…")
                    : tr(
                        `聊天正文全文检索（${deepMatches.length} 条结果 · ${(deep.durationMs / 1000).toFixed(1)}s）`,
                        `Transcript search (${deepMatches.length} matches · ${(deep.durationMs / 1000).toFixed(1)}s)`,
                      )}
                </span>
                {!deep.loading && deep.scans.length > 0 && (
                  <span className="session-search-coverage-summary">
                    {tr(
                      `${deep.scans.filter((s) => !s.error).length}/${deep.scans.length} 设备 · ${deep.scans.reduce((acc, s) => acc + (s.totalFiles || 0), 0)} 记录`,
                      `${deep.scans.filter((s) => !s.error).length}/${deep.scans.length} hosts · ${deep.scans.reduce((acc, s) => acc + (s.totalFiles || 0), 0)} files`,
                    )}
                  </span>
                )}
              </div>

              {deep.loading && (
                <div className="session-search-loading">
                  <LoaderCircle size={16} className="is-spinning" />
                  <span>{tr("跨主机检索聊天正文、命令与输出中…", "Searching messages, commands, and outputs across hosts…")}</span>
                </div>
              )}

              {!deep.loading && deep.error && (
                <div className="session-search-error" role="alert">
                  {deep.error}
                </div>
              )}

              {!deep.loading && !deep.error && deepMatches.length === 0 && (
                <div className="session-search-empty">
                  <p>
                    {tr(
                      `未在各设备聊天记录中找到 “${deep.query}”。建议尝试更短的关键词、脚本名或 Session ID 前缀。`,
                      `No transcript matches found for "${deep.query}". Try shorter keywords, script names, or a session ID prefix.`,
                    )}
                  </p>
                </div>
              )}

              {!deep.loading && deepMatches.length > 0 && (
                <div className="session-search-list" role="listbox">
                  {deepMatches.map((candidate, idx) => {
                    const globalIdx = instantMatches.length + idx;
                    const isActive = globalIdx === clampedIndex;
                    const prov = candidate.provider || "codex";
                    const highlightTerms = candidate.matchedTerms?.length
                      ? candidate.matchedTerms
                      : tokens;
                    return (
                      <button
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        key={`deep:${prov}:${candidate.host}:${candidate.sessionId}`}
                        className={`session-search-row is-deep ${isActive ? "is-selected" : ""}`}
                        onMouseEnter={() => setActiveIndex(globalIdx)}
                        onClick={() => openCandidate(candidate)}
                      >
                        <span className="session-search-provider-icon">
                          <AgentLogo provider={prov} size={16} />
                        </span>
                        <span className="session-search-row-body">
                          <span className="session-search-row-top">
                            <strong>
                              {highlightText(candidate.theme, highlightTerms)}
                            </strong>
                            <span
                              className={`session-search-status ${candidate.active ? "is-working" : "is-idle"}`}
                            >
                              {candidate.active
                                ? tr("活动中", "Active")
                                : tr("历史", "History")}
                            </span>
                          </span>
                          <span className="session-search-row-meta">
                            <span>{providerDisplayName(prov)}</span>
                            <span>·</span>
                            <span>{hostDisplayName(candidate.host, tr)}</span>
                            {candidate.cwd && (
                              <>
                                <span>·</span>
                                <span className="session-search-cwd" title={candidate.cwd}>
                                  <FolderOpen size={11} />
                                  {candidate.cwd.split(/[\\/]/).filter(Boolean).at(-1) || candidate.cwd}
                                </span>
                              </>
                            )}
                            <span>·</span>
                            <code>{candidate.sessionId.slice(0, 8)}</code>
                            {candidate.matchedTerms?.length > 0 && (
                              <>
                                <span>·</span>
                                <span className="session-search-hit-tags">
                                  {tr("命中", "Hits")}: {candidate.matchedTerms.slice(0, 4).join(" / ")}
                                </span>
                              </>
                            )}
                          </span>
                          {candidate.evidence?.[0]?.text && (
                            <p className="session-search-snippet">
                              {highlightText(candidate.evidence[0].text, highlightTerms)}
                            </p>
                          )}
                        </span>
                        <ChevronRight size={15} className="session-search-arrow" />
                      </button>
                    );
                  })}
                </div>
              )}

              {!deep.loading && deep.scans.some((s) => s.error) && (
                <details className="research-search-coverage">
                  <summary>
                    {tr("部分设备扫描受限，点击查看详情", "Some hosts had scan warnings")}
                  </summary>
                  {deep.scans.map((scan) => (
                    <p key={scan.host}>
                      <strong>{hostDisplayName(scan.host, tr)}</strong> ·{" "}
                      {scan.error ||
                        `${scan.filesScanned}/${scan.totalFiles} · ${scan.matches} 命中`}
                    </p>
                  ))}
                </details>
              )}
            </div>
          )}

          {!trimmedQuery && instantMatches.length === 0 && (
            <div className="session-search-empty">
              <p>
                {tr(
                  "当前筛选条件下暂无会话；可切换 Agent 或设备筛选，或直接输入关键词全文检索。",
                  "No sessions match the current filter. Switch filters or type keywords to search.",
                )}
              </p>
            </div>
          )}
        </div>

        <footer className="session-search-footer">
          <span>
            <kbd>↑</kbd> <kbd>↓</kbd> {tr("选择", "Navigate")}
          </span>
          <span>
            <kbd>Enter</kbd> {tr("打开会话", "Open")}
          </span>
          <span>
            <kbd>Shift</kbd>+<kbd>Enter</kbd> {tr("全文深搜", "Deep search")}
          </span>
          <span>
            <kbd>Esc</kbd> {tr("关闭", "Close")}
          </span>
          <span className="session-search-readonly">
            {tr("只读检索 · 覆盖 Codex / Claude / Antigravity", "Read-only · Codex / Claude / Antigravity")}
          </span>
        </footer>
      </section>
    </div>
  );
}
