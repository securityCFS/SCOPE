"use client";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileCode2,
  FolderOpen,
  FolderTree,
  GitBranch,
  Layers,
  Link2,
  LoaderCircle,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Send,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import { AgentLogo } from "@/components/agent-logo";
import { ChoiceMenu, type ChoiceOption } from "@/components/choice-menu";
import { bridgeUrl } from "@/features/workspace/shared";
import type { Host } from "@/features/workspace/types";
import { LOCAL_HOST, hostLabel } from "@/lib/execution-host";
import { readJsonResponse } from "@/lib/http-json";
import { useLocale } from "@/lib/i18n";
import type {
  ConvertibleSkillFormat,
  SkillDiagnostic,
  SkillMatrixRow,
  SkillTarget,
} from "@/lib/skill-formats";

type ScanResponse = {
  ok: boolean;
  host: string;
  platform: string;
  home: string;
  roots: Record<string, string>;
  skills: SkillMatrixRow[];
  summary: {
    total: number;
    synced: number;
    partial: number;
    diverged: number;
    legacyDrift: number;
  };
};

type ConvertPreview = {
  slug: string;
  name: string;
  description: string;
  sourceFormat: string;
  targetFormat: ConvertibleSkillFormat;
  skillMd: string;
  extraFiles: Record<string, string>;
  diagnostics: SkillDiagnostic[];
  changed: boolean;
};

type DiscoveredGitSkill = {
  slug: string;
  name: string;
  description: string;
  detectedFormat: string;
  filename: string;
  extraFiles: string[];
  diagnostics: SkillDiagnostic[];
};

type SkillTreeBranch = {
  id: string;
  label: string;
  labelEn: string;
  parent: string;
  protected?: boolean;
};

type SkillTreeData = {
  version: number;
  updatedAt: string | null;
  branches: SkillTreeBranch[];
  assignments: Record<string, string>;
};

type ExportBundleResult = {
  ok: boolean;
  host: string;
  scopeKey?: string;
  bundle: {
    title?: string;
    exportedAt?: string;
    skills?: Array<{ slug: string; scriptFiles?: string[]; extraFiles?: Record<string, string> }>;
    tree?: { branches?: SkillTreeBranch[]; assignments?: Record<string, string> };
  } & Record<string, unknown>;
  shareCode: string;
  shareCodeLength: number;
  stats: {
    totalSkills: number;
    scriptSkillCount: number;
    extraFileCount: number;
  };
};

type ImportPreviewItem = {
  slug: string;
  targetSlug: string;
  name: string;
  description: string;
  sourceFormat: string;
  branchId: string;
  extraFiles: string[];
  scriptFiles: string[];
  conflict: "none" | "duplicate" | "name";
  action: string;
};

type ImportPreviewResult = {
  title: string;
  exportedAt: string | null;
  sourceHost: string;
  totalSkills: number;
  conflictCount: number;
  duplicateCount: number;
  scriptSkillCount: number;
  branches: SkillTreeBranch[];
  items: ImportPreviewItem[];
};

type StatusFilter = "all" | "synced" | "partial" | "diverged" | "legacy_drift";

const TARGET_META: Array<{
  id: SkillTarget;
  shortZh: string;
  shortEn: string;
  labelZh: string;
  labelEn: string;
  pathHint: string;
}> = [
  {
    id: "agents",
    shortZh: "标准库",
    shortEn: ".agents",
    labelZh: "标准库 (.agents)",
    labelEn: "Canonical (.agents)",
    pathHint: "~/.agents/skills",
  },
  {
    id: "claude",
    shortZh: "Claude",
    shortEn: "Claude",
    labelZh: "Claude Code",
    labelEn: "Claude Code",
    pathHint: "~/.claude/skills",
  },
  {
    id: "codex",
    shortZh: "Codex",
    shortEn: "Codex",
    labelZh: "Codex",
    labelEn: "Codex",
    pathHint: "~/.codex/skills",
  },
  {
    id: "antigravity",
    shortZh: "Antigravity",
    shortEn: "Antigravity",
    labelZh: "Antigravity",
    labelEn: "Antigravity",
    pathHint: "~/.gemini/config/skills",
  },
];

function SkillTargetIcon({
  target,
  size = 13,
  muted = false,
}: {
  target: SkillTarget | "geminiLegacy";
  size?: number;
  muted?: boolean;
}) {
  return (
    <span className={`skills-target-icon${muted ? " is-muted" : ""}`} aria-hidden="true">
      {target === "agents" ? (
        <Layers size={size} />
      ) : target === "geminiLegacy" ? (
        <AlertTriangle size={size} />
      ) : (
        <AgentLogo provider={target} size={size} />
      )}
    </span>
  );
}

/** Accessible 15px checkbox: never a native input, so global label/input rules cannot restyle it. */
function SkillCheckbox({
  checked,
  onToggle,
  label,
  title,
  disabled = false,
}: {
  checked: boolean;
  onToggle: () => void;
  label: string;
  title?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      title={title}
      disabled={disabled}
      onClick={onToggle}
      className={`skills-checkbox${checked ? " is-checked" : ""}`}
    >
      {checked ? <Check size={10} strokeWidth={3} aria-hidden="true" /> : null}
    </button>
  );
}

/** `chip` selects a member of a set (agents, hosts); `switch` flips a policy on or off. */
function SkillTogglePill({
  checked,
  onToggle,
  children,
  icon,
  title,
  disabled = false,
  variant = "chip",
}: {
  checked: boolean;
  onToggle: () => void;
  children: ReactNode;
  icon?: ReactNode;
  title?: string;
  disabled?: boolean;
  variant?: "chip" | "switch";
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      title={title}
      onClick={onToggle}
      className={`skills-toggle-pill is-${variant}${checked ? " is-checked" : ""}`}
    >
      {variant === "switch" ? (
        <span className="skills-toggle-track" aria-hidden="true" />
      ) : (
        <span className="skills-toggle-box" aria-hidden="true">
          {checked ? <Check size={9} strokeWidth={3} /> : null}
        </span>
      )}
      {icon}
      <span className="skills-toggle-text">{children}</span>
    </button>
  );
}

type SkillTone = "ok" | "warn" | "danger" | "neutral";

/** The single status indicator a row is allowed to carry: semantic dot plus label. */
function SkillStatusPill({
  tone,
  children,
  title,
}: {
  tone: SkillTone;
  children: ReactNode;
  title?: string;
}) {
  return (
    <span className={`skills-status is-${tone}`} title={title}>
      <span className="skills-status-dot" aria-hidden="true" />
      {children}
    </span>
  );
}

function pickClientRenamedSlug(baseSlug: string, takenSet: Set<string>): string {
  const clean = baseSlug.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  let idx = 2;
  while (idx < 1000) {
    const candidate = `${clean}-${idx}`;
    if (!takenSet.has(candidate)) {
      takenSet.add(candidate);
      return candidate;
    }
    idx += 1;
  }
  return `${clean}-copy`;
}

export function SkillsSettingsTab({ hosts }: { hosts: Host[] }) {
  const { tr } = useLocale();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const newBranchInputRef = useRef<HTMLInputElement>(null);

  const selectableHosts = useMemo(() => {
    const online = hosts.filter((h) => h.reachable);
    const offline = hosts.filter((h) => !h.reachable);
    return [...online, ...offline];
  }, [hosts]);

  const [selectedHost, setSelectedHost] = useState(
    () => selectableHosts.find((h) => h.reachable)?.alias || LOCAL_HOST,
  );
  const activeHost = selectableHosts.some((h) => h.alias === selectedHost)
    ? selectedHost
    : selectableHosts[0]?.alias || LOCAL_HOST;
  const activeHostInfo = selectableHosts.find((h) => h.alias === activeHost);

  const [rawScan, setRawScan] = useState<ScanResponse | null>(null);
  const scan = rawScan && rawScan.host === activeHost ? rawScan : null;
  const [loadedHost, setLoadedHost] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const loading = refreshing || loadedHost !== activeHost;
  const [busyKey, setBusyKey] = useState("");
  const [notice, setNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [copiedRootKey, setCopiedRootKey] = useState("");

  // Sync preferences
  const [syncTargets, setSyncTargets] = useState<SkillTarget[]>([
    "agents",
    "claude",
    "codex",
    "antigravity",
  ]);
  const [syncMode, setSyncMode] = useState<"copy" | "symlink">("copy");
  const [autoConvert, setAutoConvert] = useState(true);
  const [includeOpenAiYaml, setIncludeOpenAiYaml] = useState(true);
  const [migrateLegacyGemini, setMigrateLegacyGemini] = useState(true);
  const [crossTargetHosts, setCrossTargetHosts] = useState<string[]>([]);

  // Search & status filtering
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");

  // Inspector / editor / converter inline panel
  const [inspectSlug, setInspectSlug] = useState<string | null>(null);
  const [inspectContent, setInspectContent] = useState("");
  const [inspectExtras, setInspectExtras] = useState<Record<string, string>>({});
  const [inspectFormat, setInspectFormat] = useState<ConvertibleSkillFormat>("canonical");
  const [inspectSourceFormat, setInspectSourceFormat] = useState("auto");
  const [inspectPreview, setInspectPreview] = useState<ConvertPreview | null>(null);

  // Installer / share panel
  const [installerTab, setInstallerTab] = useState<
    "none" | "git" | "paste" | "export" | "import"
  >("none");
  const [gitUrl, setGitUrl] = useState("");
  const [gitBranch, setGitBranch] = useState("");
  const [gitSubpath, setGitSubpath] = useState("");
  const [gitDiscovered, setGitDiscovered] = useState<DiscoveredGitSkill[]>([]);
  const [gitSelectedSlugs, setGitSelectedSlugs] = useState<string[]>([]);

  const [pasteSlug, setPasteSlug] = useState("");
  const [pasteFilename, setPasteFilename] = useState("SKILL.md");
  const [pasteContent, setPasteContent] = useState("");
  const [pasteTargetFormat, setPasteTargetFormat] =
    useState<ConvertibleSkillFormat>("canonical");
  const [pastePreview, setPastePreview] = useState<ConvertPreview | null>(null);

  // Skill Tree & Portable Sharing state
  const [skillTree, setSkillTree] = useState<SkillTreeData | null>(null);
  const [activeBranchFilter, setActiveBranchFilter] = useState<string>("all");
  const [collapsedBranches, setCollapsedBranches] = useState<string[]>([]);
  const [selectedSlugs, setSelectedSlugs] = useState<string[]>([]);
  const [newBranchLabel, setNewBranchLabel] = useState("");
  const [newBranchParent, setNewBranchParent] = useState("root");
  const [addingBranch, setAddingBranch] = useState(false);

  const [exportTitle, setExportTitle] = useState("");
  const [exportResult, setExportResult] = useState<ExportBundleResult | null>(null);
  const [copiedShareCode, setCopiedShareCode] = useState(false);

  const [importPayload, setImportPayload] = useState("");
  const [importOnConflict, setImportOnConflict] = useState<"rename" | "skip" | "overwrite">("rename");
  const [importIncludeScripts, setImportIncludeScripts] = useState(false);
  const [importMergeTree, setImportMergeTree] = useState(true);
  const [importExtraHosts, setImportExtraHosts] = useState<string[]>([]);
  const [importPreviewBase, setImportPreviewBase] = useState<ImportPreviewResult | null>(null);
  const [importSelectedSlugs, setImportSelectedSlugs] = useState<string[]>([]);

  useEffect(() => {
    if (addingBranch) {
      requestAnimationFrame(() => newBranchInputRef.current?.focus({ preventScroll: true }));
    }
  }, [addingBranch]);

  const currentExportScopeKey = useMemo(
    () => `${activeHost}|${activeBranchFilter}|${[...selectedSlugs].sort().join(",")}`,
    [activeHost, activeBranchFilter, selectedSlugs],
  );
  const activeExportResult =
    exportResult && exportResult.scopeKey === currentExportScopeKey ? exportResult : null;

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    fetch(bridgeUrl("/api/skills/tree"), {
      cache: "no-store",
      signal: controller.signal,
    })
      .then((response) =>
        response.ok
          ? readJsonResponse<{ ok?: boolean; tree?: SkillTreeData }>(
              response,
              tr("读取技能树失败", "Failed to load skill tree"),
            )
          : null,
      )
      .then((data) => {
        if (!cancelled && data?.tree) setSkillTree(data.tree);
      })
      .catch(() => {
        // Tree is optional metadata; keep matrix usable even if unavailable.
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [tr]);

  const loadHostSkills = useCallback(
    async (hostAlias: string) => {
      setRefreshing(true);
      setNotice(null);
      try {
        const response = await fetch(
          bridgeUrl(`/api/skills?host=${encodeURIComponent(hostAlias)}`),
          { cache: "no-store" },
        );
        const data = await readJsonResponse<ScanResponse & { error?: string }>(
          response,
          tr("读取 Skills 列表失败", "Failed to scan skills"),
        );
        if (!response.ok) throw new Error(data.error || tr("读取失败", "Scan failed"));
        setRawScan(data);
      } catch (error) {
        setRawScan(null);
        setNotice({ kind: "error", text: (error as Error).message });
      } finally {
        setLoadedHost(hostAlias);
        setRefreshing(false);
      }
    },
    [tr],
  );

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    fetch(bridgeUrl(`/api/skills?host=${encodeURIComponent(activeHost)}`), {
      cache: "no-store",
      signal: controller.signal,
    })
      .then((response) =>
        readJsonResponse<ScanResponse & { error?: string }>(
          response,
          tr("读取 Skills 列表失败", "Failed to scan skills"),
        ).then((data) => ({ ok: response.ok, data })),
      )
      .then(({ ok, data }) => {
        if (cancelled) return;
        if (!ok) throw new Error(data.error || tr("读取失败", "Scan failed"));
        setRawScan(data);
        setNotice(null);
      })
      .catch((error) => {
        if (cancelled || controller.signal.aborted) return;
        setRawScan(null);
        setNotice({ kind: "error", text: (error as Error).message });
      })
      .finally(() => {
        if (!cancelled) setLoadedHost(activeHost);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeHost, tr]);

  function handleSelectHost(alias: string) {
    if (alias === activeHost) return;
    setSelectedHost(alias);
    setSelectedSlugs([]);
    setInspectSlug(null);
    setInspectPreview(null);
    setExportResult(null);
    setImportPreviewBase(null);
    setImportSelectedSlugs([]);
    setImportExtraHosts([]);
    setCrossTargetHosts((prev) => prev.filter((item) => item !== alias));
    setSearchQuery("");
    setStatusFilter("all");
  }

  function toggleTarget(target: SkillTarget) {
    setSyncTargets((prev) =>
      prev.includes(target)
        ? prev.length > 1
          ? prev.filter((item) => item !== target)
          : prev
        : [...prev, target],
    );
  }

  function toggleCrossHost(alias: string) {
    setCrossTargetHosts((prev) =>
      prev.includes(alias) ? prev.filter((item) => item !== alias) : [...prev, alias],
    );
  }

  function toggleImportExtraHost(alias: string) {
    setImportExtraHosts((prev) =>
      prev.includes(alias) ? prev.filter((item) => item !== alias) : [...prev, alias],
    );
  }

  async function copyRootPath(key: string, value: string) {
    if (!value || typeof navigator === "undefined") return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedRootKey(key);
      setTimeout(() => setCopiedRootKey((curr) => (curr === key ? "" : curr)), 1600);
    } catch {
      // Ignore clipboard failure on non-secure origin
    }
  }

  async function openInspector(skill: SkillMatrixRow) {
    if (inspectSlug === skill.slug) {
      setInspectSlug(null);
      setInspectPreview(null);
      return;
    }
    setBusyKey(`read:${skill.slug}`);
    setNotice(null);
    try {
      const response = await fetch(
        bridgeUrl(
          `/api/skills/read?host=${encodeURIComponent(activeHost)}&slug=${encodeURIComponent(skill.slug)}&target=${encodeURIComponent(skill.canonicalSourceTarget || "")}`,
        ),
        { cache: "no-store" },
      );
      const data = await readJsonResponse<{
        skillMd: string;
        extraFiles: Record<string, string>;
        parsed?: { detectedFormat?: string };
        error?: string;
      }>(response, tr("读取 Skill 详情失败", "Failed to read skill"));
      if (!response.ok) throw new Error(data.error || tr("读取失败", "Read failed"));
      setInspectSlug(skill.slug);
      setInspectContent(data.skillMd || "");
      setInspectExtras(data.extraFiles || {});
      setInspectSourceFormat(data.parsed?.detectedFormat || "auto");
      setInspectFormat("canonical");
      setInspectPreview(null);
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusyKey("");
    }
  }

  async function previewConvert(
    content: string,
    targetFormat: ConvertibleSkillFormat,
    slug: string,
    filename: string,
    sourceFormat: string,
    setter: (value: ConvertPreview | null) => void,
    busyId: string,
  ) {
    setBusyKey(busyId);
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/skills/convert"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content,
          targetFormat,
          slug,
          filename,
          sourceFormat,
          includeOpenAiYaml,
        }),
      });
      const data = await readJsonResponse<ConvertPreview & { error?: string }>(
        response,
        tr("格式转换失败", "Format conversion failed"),
      );
      if (!response.ok) throw new Error(data.error || tr("格式转换失败", "Conversion failed"));
      setter(data);
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusyKey("");
    }
  }

  async function saveInspectedSkill() {
    if (!inspectSlug) return;
    setBusyKey(`save:${inspectSlug}`);
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/skills/install"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: activeHost,
          source: "content",
          slug: inspectSlug,
          content: inspectPreview ? inspectPreview.skillMd : inspectContent,
          extraFiles: {
            ...inspectExtras,
            ...(inspectPreview?.extraFiles || {}),
          },
          targets: syncTargets,
          mode: syncMode,
          autoConvert,
          includeOpenAiYaml,
          overwrite: true,
        }),
      });
      const data = await readJsonResponse<{ slug?: string; error?: string }>(
        response,
        tr("保存 Skill 失败", "Failed to save skill"),
      );
      if (!response.ok) throw new Error(data.error || tr("保存失败", "Save failed"));
      setNotice({
        kind: "success",
        text: tr(
          `已保存并同步 Skill「${data.slug || inspectSlug}」到 ${syncTargets.join(", ")}。`,
          `Saved and synced skill "${data.slug || inspectSlug}" to ${syncTargets.join(", ")}.`,
        ),
      });
      await loadHostSkills(activeHost);
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusyKey("");
    }
  }

  async function syncSelected(slugs: string[], targetHostsOverride?: string[]) {
    const targetHosts = targetHostsOverride?.length ? targetHostsOverride : [activeHost];
    const key = slugs.length === 1 ? `sync:${slugs[0]}` : "sync:all";
    setBusyKey(key);
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/skills/sync"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sourceHost: activeHost,
          targetHosts,
          slugs,
          targets: syncTargets,
          mode: syncMode,
          autoConvert,
          includeOpenAiYaml,
          migrateLegacyGemini,
        }),
      });
      const data = await readJsonResponse<{ syncedCount?: number; error?: string }>(
        response,
        tr("同步 Skills 失败", "Failed to sync skills"),
      );
      if (!response.ok) throw new Error(data.error || tr("同步失败", "Sync failed"));
      setNotice({
        kind: "success",
        text: tr(
          `已完成 ${data.syncedCount ?? slugs.length} 个 Skill 的格式转换与同步（目标主机：${targetHosts.map((h) => hostLabel(h)).join(", ")}）。`,
          `Converted and synced ${data.syncedCount ?? slugs.length} skill(s) to ${targetHosts.map((h) => hostLabel(h)).join(", ")}.`,
        ),
      });
      await loadHostSkills(activeHost);
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusyKey("");
    }
  }

  async function removeSkill(slug: string) {
    if (
      typeof window !== "undefined" &&
      !window.confirm(
        tr(
          `确定从 ${hostLabel(activeHost)} 的所有选中 Agent 目录卸载 Skill「${slug}」吗？`,
          `Remove skill "${slug}" from selected targets on ${hostLabel(activeHost)}?`,
        ),
      )
    ) {
      return;
    }
    setBusyKey(`remove:${slug}`);
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/skills/remove"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: activeHost,
          slug,
          targets: [...syncTargets, "geminiLegacy"],
        }),
      });
      const data = await readJsonResponse<{ removed?: unknown[]; error?: string }>(
        response,
        tr("卸载 Skill 失败", "Failed to remove skill"),
      );
      if (!response.ok) throw new Error(data.error || tr("卸载失败", "Remove failed"));
      if (inspectSlug === slug) setInspectSlug(null);
      setSelectedSlugs((prev) => prev.filter((item) => item !== slug));
      setNotice({
        kind: "success",
        text: tr(
          `已从 ${hostLabel(activeHost)} 卸载 Skill「${slug}」（清理 ${data.removed?.length || 0} 处路径）。`,
          `Removed skill "${slug}" from ${hostLabel(activeHost)} (${data.removed?.length || 0} path(s)).`,
        ),
      });
      await loadHostSkills(activeHost);
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusyKey("");
    }
  }

  async function runGitInstall(dryRun: boolean) {
    if (!gitUrl.trim()) return;
    setBusyKey(dryRun ? "git:scan" : "git:install");
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/skills/install"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: activeHost,
          source: "git",
          repoUrl: gitUrl.trim(),
          branch: gitBranch.trim(),
          subpath: gitSubpath.trim(),
          targets: syncTargets,
          mode: syncMode,
          autoConvert,
          includeOpenAiYaml,
          overwrite: true,
          dryRun,
          ...(!dryRun && gitSelectedSlugs.length > 0
            ? { selectedSlugs: gitSelectedSlugs }
            : {}),
        }),
      });
      const data = await readJsonResponse<{
        discovered?: DiscoveredGitSkill[];
        installed?: Array<{ slug: string }>;
        error?: string;
      }>(response, tr("Git 安装失败", "Git install failed"));
      if (!response.ok) throw new Error(data.error || tr("操作失败", "Failed"));
      if (dryRun) {
        const list = data.discovered || [];
        setGitDiscovered(list);
        setGitSelectedSlugs(list.map((s) => s.slug));
        setNotice({
          kind: "success",
          text: tr(
            `扫描完成：在仓库中发现 ${list.length} 个 Skill / 规则文件，勾选后即可安装。`,
            `Discovered ${list.length} skill(s) in repository.`,
          ),
        });
      } else {
        setNotice({
          kind: "success",
          text: tr(
            `已成功安装 ${data.installed?.length || 0} 个 Skill（${(data.installed || []).map((x) => x.slug).join(", ")}）。`,
            `Installed ${data.installed?.length || 0} skill(s).`,
          ),
        });
        setGitDiscovered([]);
        await loadHostSkills(activeHost);
      }
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusyKey("");
    }
  }

  async function runPasteInstall() {
    if (!pasteContent.trim()) return;
    setBusyKey("paste:install");
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/skills/install"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: activeHost,
          source: "content",
          slug: pasteSlug.trim(),
          filename: pasteFilename.trim(),
          content: pasteContent,
          targets: syncTargets,
          mode: syncMode,
          autoConvert,
          includeOpenAiYaml,
          overwrite: true,
        }),
      });
      const data = await readJsonResponse<{ slug?: string; error?: string }>(
        response,
        tr("安装失败", "Install failed"),
      );
      if (!response.ok) throw new Error(data.error || tr("安装失败", "Install failed"));
      setNotice({
        kind: "success",
        text: tr(
          `已转换并安装 Skill「${data.slug}」到 ${syncTargets.join(", ")}。`,
          `Converted and installed skill "${data.slug}".`,
        ),
      });
      setPasteContent("");
      setPasteSlug("");
      setPastePreview(null);
      await loadHostSkills(activeHost);
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusyKey("");
    }
  }

  const builtinBranchIds = useMemo(
    () => new Set(["workflows", "domains", "rules", "guardrails"]),
    [],
  );

  const branchById = useMemo(() => {
    const map = new Map<string, SkillTreeBranch>();
    for (const b of skillTree?.branches || []) {
      map.set(b.id, b);
    }
    return map;
  }, [skillTree]);

  const protectedBranchIds = useMemo(() => {
    const set = new Set<string>();
    for (const b of skillTree?.branches || []) {
      if (b.protected) set.add(b.id);
    }
    return set;
  }, [skillTree]);

  const childrenByParent = useMemo(() => {
    const map = new Map<string, SkillTreeBranch[]>();
    for (const b of skillTree?.branches || []) {
      const parentKey = b.parent && branchById.has(b.parent) ? b.parent : "root";
      const arr = map.get(parentKey) || [];
      arr.push(b);
      map.set(parentKey, arr);
    }
    return map;
  }, [skillTree, branchById]);

  const subtreeByBranch = useMemo(() => {
    const branches = skillTree?.branches || [];
    const map = new Map<string, Set<string>>();
    for (const b of branches) {
      const set = new Set<string>([b.id]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const child of branches) {
          if (set.has(child.parent) && !set.has(child.id)) {
            set.add(child.id);
            changed = true;
          }
        }
      }
      map.set(b.id, set);
    }
    return map;
  }, [skillTree]);

  const branchBreadcrumb = useCallback(
    (branchId: string) => {
      if (!branchId) return "";
      const parts: string[] = [];
      const visited = new Set<string>();
      let curr: string | undefined = branchId;
      while (curr && curr !== "root" && !visited.has(curr)) {
        visited.add(curr);
        const node = branchById.get(curr);
        if (!node) {
          parts.unshift(curr);
          break;
        }
        parts.unshift(tr(node.label, node.labelEn));
        curr = node.parent;
      }
      return parts.join(" › ");
    },
    [branchById, tr],
  );

  const rootCategoryOfBranch = useCallback(
    (branchId: string): string => {
      if (!branchId) return "uncategorized";
      const visited = new Set<string>();
      let curr = branchId;
      while (curr && !visited.has(curr)) {
        visited.add(curr);
        const node = branchById.get(curr);
        if (!node || !node.parent || node.parent === "root" || !branchById.has(node.parent)) {
          return node?.id || curr;
        }
        curr = node.parent;
      }
      return branchId;
    },
    [branchById],
  );

  const branchCounts = useMemo(() => {
    const counts: Record<string, number> = { all: 0, uncategorized: 0 };
    const assignments = skillTree?.assignments || {};
    const skillsList = scan?.skills || [];
    for (const s of skillsList) {
      counts.all += 1;
      if (!assignments[s.slug] || !branchById.has(assignments[s.slug])) {
        counts.uncategorized += 1;
      }
    }
    for (const b of skillTree?.branches || []) {
      const subtree = subtreeByBranch.get(b.id);
      counts[b.id] = subtree
        ? skillsList.filter((s) => {
            const bid = assignments[s.slug];
            return Boolean(bid && subtree.has(bid));
          }).length
        : 0;
    }
    return counts;
  }, [scan, skillTree, subtreeByBranch, branchById]);

  const distributionSegments = useMemo(() => {
    const total = scan?.skills.length || 0;
    const rootNodes = childrenByParent.get("root") || [];
    const segments: Array<{
      id: string;
      label: string;
      count: number;
      tone: "workflows" | "domains" | "rules" | "guardrails" | "custom" | "uncategorized";
      protected?: boolean;
    }> = [];
    for (const node of rootNodes) {
      const count = branchCounts[node.id] || 0;
      const tone =
        node.id === "workflows"
          ? "workflows"
          : node.id === "domains"
            ? "domains"
            : node.id === "rules"
              ? "rules"
              : node.protected || node.id === "guardrails"
                ? "guardrails"
                : "custom";
      segments.push({
        id: node.id,
        label: tr(node.label, node.labelEn),
        count,
        tone,
        protected: node.protected,
      });
    }
    segments.push({
      id: "uncategorized",
      label: tr("未分组", "Uncategorized"),
      count: branchCounts.uncategorized || 0,
      tone: "uncategorized",
    });
    return { total, segments };
  }, [scan, childrenByParent, branchCounts, tr]);

  const filteredSkills = useMemo(() => {
    const list = scan?.skills || [];
    const assignments = skillTree?.assignments || {};
    const q = searchQuery.trim().toLocaleLowerCase();

    return list.filter((s) => {
      if (statusFilter !== "all" && s.status !== statusFilter) return false;

      if (activeBranchFilter === "uncategorized") {
        const bid = assignments[s.slug];
        if (bid && branchById.has(bid)) return false;
      } else if (activeBranchFilter !== "all") {
        const subtree = subtreeByBranch.get(activeBranchFilter);
        const bid = assignments[s.slug];
        if (subtree) {
          if (!bid || !subtree.has(bid)) return false;
        } else if (bid !== activeBranchFilter) {
          return false;
        }
      }

      if (q) {
        const haystack = [
          s.slug,
          s.name,
          s.description,
          s.detectedFormat,
          assignments[s.slug] || "",
          ...s.extraFiles,
        ]
          .join(" ")
          .toLocaleLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [scan, skillTree, activeBranchFilter, subtreeByBranch, branchById, statusFilter, searchQuery]);

  // Live pre-export manifest analysis
  const exportPlan = useMemo(() => {
    const allSkills = scan?.skills || [];
    const assignments = skillTree?.assignments || {};
    if (selectedSlugs.length > 0) {
      const selectedSet = new Set(selectedSlugs);
      const included = allSkills.filter((s) => selectedSet.has(s.slug));
      const guardrailIncluded = included.filter((s) => protectedBranchIds.has(assignments[s.slug]));
      return {
        mode: "selected" as const,
        blockedReason: "",
        included,
        excludedGuardrailCount: 0,
        guardrailExplicitCount: guardrailIncluded.length,
        scriptCount: included.filter((s) =>
          s.extraFiles.some((f) => f.startsWith("scripts/") || /\.(sh|py|ps1|bat|mjs|js)$/i.test(f)),
        ).length,
      };
    }
    if (activeBranchFilter === "uncategorized") {
      const included = allSkills.filter((s) => {
        const bid = assignments[s.slug];
        return !bid || !branchById.has(bid);
      });
      return {
        mode: "uncategorized" as const,
        blockedReason: "",
        included,
        excludedGuardrailCount: 0,
        guardrailExplicitCount: 0,
        scriptCount: included.filter((s) =>
          s.extraFiles.some((f) => f.startsWith("scripts/") || /\.(sh|py|ps1|bat|mjs|js)$/i.test(f)),
        ).length,
      };
    }
    if (activeBranchFilter !== "all") {
      if (protectedBranchIds.has(activeBranchFilter)) {
        return {
          mode: "branch" as const,
          blockedReason: tr(
            "当前选中的是「红线保护 (Guardrails)」分支，默认禁止整支导出以防泄露私密规则；如确需导出其中某项，请在列表中单独勾选。",
            "Guardrails branch cannot be bulk-exported. Explicitly check individual non-sensitive skills to export.",
          ),
          included: [] as SkillMatrixRow[],
          excludedGuardrailCount: branchCounts[activeBranchFilter] || 0,
          guardrailExplicitCount: 0,
          scriptCount: 0,
        };
      }
      const subtree = subtreeByBranch.get(activeBranchFilter);
      const included = allSkills.filter((s) => {
        const bid = assignments[s.slug];
        return Boolean(bid && subtree?.has(bid) && !protectedBranchIds.has(bid));
      });
      return {
        mode: "branch" as const,
        blockedReason: "",
        included,
        excludedGuardrailCount: 0,
        guardrailExplicitCount: 0,
        scriptCount: included.filter((s) =>
          s.extraFiles.some((f) => f.startsWith("scripts/") || /\.(sh|py|ps1|bat|mjs|js)$/i.test(f)),
        ).length,
      };
    }
    const included = allSkills.filter((s) => !protectedBranchIds.has(assignments[s.slug]));
    const excludedGuardrailCount = allSkills.length - included.length;
    return {
      mode: "all" as const,
      blockedReason: "",
      included,
      excludedGuardrailCount,
      guardrailExplicitCount: 0,
      scriptCount: included.filter((s) =>
        s.extraFiles.some((f) => f.startsWith("scripts/") || /\.(sh|py|ps1|bat|mjs|js)$/i.test(f)),
      ).length,
    };
  }, [
    scan,
    skillTree,
    selectedSlugs,
    activeBranchFilter,
    protectedBranchIds,
    branchById,
    subtreeByBranch,
    branchCounts,
    tr,
  ]);

  // 0ms live client-side recomputation of import conflict actions & target slugs
  const importPreview = useMemo<ImportPreviewResult | null>(() => {
    if (!importPreviewBase) return null;
    const takenSlugs = new Set<string>((scan?.skills || []).map((s) => s.slug.toLowerCase()));
    const items = importPreviewBase.items.map((item) => {
      const targetSlug =
        item.conflict === "name" && importOnConflict === "rename"
          ? pickClientRenamedSlug(item.slug, takenSlugs)
          : item.slug;
      const action =
        item.conflict === "duplicate" && importOnConflict !== "overwrite"
          ? "skip"
          : item.conflict === "name"
            ? importOnConflict
            : "install";
      return {
        ...item,
        targetSlug,
        action,
      };
    });
    return {
      ...importPreviewBase,
      items,
    };
  }, [importPreviewBase, importOnConflict, scan]);

  // ChoiceMenu options
  const syncModeOptions = useMemo<ChoiceOption[]>(
    () => [
      {
        value: "copy",
        label: tr("独立副本（跨格式兼容）", "Copy (per-agent format)"),
        description: tr("按各 Agent 规范分别生成最优 Frontmatter 与 openai.yaml", "Formats frontmatter and openai.yaml per target agent"),
      },
      {
        value: "symlink",
        label: tr("软链优先（Linux / macOS）", "Symlink (POSIX)"),
        description: tr("与标准库 ~/.agents/skills 建立符号链接保持单一真源", "Symlinks targets to ~/.agents/skills when content matches"),
      },
    ],
    [tr],
  );

  const conflictPolicyOptions = useMemo<ChoiceOption[]>(
    () => [
      {
        value: "rename",
        label: tr("自动重命名并存（推荐）", "Rename & keep both"),
        description: tr("自动追加 -2 后缀，保留本地修改版本与同事分享版本", "Appends -2 suffix so neither version is lost"),
      },
      {
        value: "skip",
        label: tr("跳过同名已有 Skill", "Skip existing"),
        description: tr("仅安装本地不存在的新 Skill", "Only installs brand-new skills"),
      },
      {
        value: "overwrite",
        label: tr("覆盖本地同名 Skill", "Overwrite existing"),
        description: tr("使用分享包中的最新版本替换本地同名 Skill", "Replaces local skill with bundle version"),
      },
    ],
    [tr],
  );

  const formatOptions = useMemo<ChoiceOption[]>(
    () => [
      { value: "canonical", label: tr("标准 Open Agent Skill", "Canonical Open Agent Skill") },
      { value: "claude", label: "Claude Code Skill" },
      { value: "codex", label: tr("Codex (+ agents/openai.yaml)", "Codex (+ openai.yaml)") },
      { value: "antigravity", label: "Antigravity (AGY) Skill" },
    ],
    [tr],
  );

  const branchAssignOptions = useMemo<ChoiceOption[]>(() => {
    const opts: ChoiceOption[] = [
      { value: "", label: tr("未分组", "Uncategorized") },
    ];
    const walk = (parentId: string, depth: number) => {
      const children = childrenByParent.get(parentId) || [];
      for (const child of children) {
        const prefix = depth > 0 ? `${"  ".repeat(depth)}↳ ` : "";
        opts.push({
          value: child.id,
          label: `${prefix}${tr(child.label, child.labelEn)}${child.protected ? tr(" (红线保护)", " (Protected)") : ""}`,
          description: depth > 0 ? branchBreadcrumb(child.id) : undefined,
        });
        walk(child.id, depth + 1);
      }
    };
    walk("root", 0);
    return opts;
  }, [childrenByParent, branchBreadcrumb, tr]);

  const parentBranchOptions = useMemo<ChoiceOption[]>(() => {
    const opts: ChoiceOption[] = [
      { value: "root", label: tr("顶级分支 (Root)", "Top-level (Root)") },
    ];
    const walk = (parentId: string) => {
      const children = childrenByParent.get(parentId) || [];
      for (const child of children) {
        if (child.protected) continue;
        opts.push({
          value: child.id,
          label: branchBreadcrumb(child.id),
        });
        walk(child.id);
      }
    };
    walk("root");
    return opts;
  }, [childrenByParent, branchBreadcrumb, tr]);

  function toggleSelectedSlug(slug: string) {
    setSelectedSlugs((prev) =>
      prev.includes(slug) ? prev.filter((s) => s !== slug) : [...prev, slug],
    );
  }

  function toggleCollapseBranch(branchId: string) {
    setCollapsedBranches((prev) =>
      prev.includes(branchId) ? prev.filter((id) => id !== branchId) : [...prev, branchId],
    );
  }

  function openNewBranchComposer(defaultParent?: string) {
    const candidateParent =
      defaultParent ??
      (activeBranchFilter !== "all" &&
      activeBranchFilter !== "uncategorized" &&
      !protectedBranchIds.has(activeBranchFilter)
        ? activeBranchFilter
        : "root");
    setNewBranchParent(candidateParent);
    setAddingBranch(true);
  }

  async function assignSkillsBranch(slugs: string[], branchId: string) {
    if (!slugs.length) return;
    setBusyKey(slugs.length === 1 ? `tree:assign:${slugs[0]}` : "tree:assign:bulk");
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/skills/tree"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "assign", slugs, branchId }),
      });
      const data = await readJsonResponse<{ tree?: SkillTreeData; error?: string }>(
        response,
        tr("更新技能分支失败", "Failed to update skill branch"),
      );
      if (!response.ok) throw new Error(data.error || tr("更新失败", "Update failed"));
      if (data.tree) setSkillTree(data.tree);
      if (slugs.length > 1) {
        const targetLabel = branchId ? branchBreadcrumb(branchId) : tr("未分组", "Uncategorized");
        setNotice({
          kind: "success",
          text: tr(
            `已将 ${slugs.length} 个 Skill 归类至「${targetLabel}」。`,
            `Assigned ${slugs.length} skill(s) to "${targetLabel}".`,
          ),
        });
      }
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusyKey("");
    }
  }

  async function createTreeBranch() {
    const label = newBranchLabel.trim();
    if (!label) return;
    setBusyKey("tree:create");
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/skills/tree"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          op: "upsert_branch",
          id: label,
          label,
          parent: newBranchParent || "root",
        }),
      });
      const data = await readJsonResponse<{ tree?: SkillTreeData; error?: string }>(
        response,
        tr("创建技能分支失败", "Failed to create branch"),
      );
      if (!response.ok) throw new Error(data.error || tr("创建失败", "Create failed"));
      if (data.tree) {
        setSkillTree(data.tree);
        if (newBranchParent && newBranchParent !== "root") {
          setCollapsedBranches((prev) => prev.filter((id) => id !== newBranchParent));
        }
      }
      setNewBranchLabel("");
      setAddingBranch(false);
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusyKey("");
    }
  }

  async function deleteTreeBranch(branchId: string) {
    setBusyKey(`tree:delete:${branchId}`);
    setNotice(null);
    try {
      const response = await fetch(bridgeUrl("/api/skills/tree"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "delete_branch", id: branchId }),
      });
      const data = await readJsonResponse<{ tree?: SkillTreeData; error?: string }>(
        response,
        tr("删除技能分支失败", "Failed to delete branch"),
      );
      if (!response.ok) throw new Error(data.error || tr("删除失败", "Delete failed"));
      if (data.tree) setSkillTree(data.tree);
      if (activeBranchFilter === branchId) setActiveBranchFilter("all");
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusyKey("");
    }
  }

  async function runBundleExport(overrideBranchId?: string) {
    setBusyKey("bundle:export");
    setNotice(null);
    setCopiedShareCode(false);
    try {
      const branchId =
        overrideBranchId ??
        (selectedSlugs.length === 0 &&
        activeBranchFilter !== "all" &&
        activeBranchFilter !== "uncategorized"
          ? activeBranchFilter
          : "");
      const slugsToExport = overrideBranchId
        ? []
        : selectedSlugs.length > 0
          ? selectedSlugs
          : activeBranchFilter === "uncategorized"
            ? exportPlan.included.map((s) => s.slug)
            : [];
      const response = await fetch(bridgeUrl("/api/skills/bundle/export"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: activeHost,
          slugs: slugsToExport,
          branchId,
          title: exportTitle.trim(),
        }),
      });
      const data = await readJsonResponse<ExportBundleResult & { error?: string }>(
        response,
        tr("导出技能包失败", "Failed to export skill bundle"),
      );
      if (!response.ok) throw new Error(data.error || tr("导出失败", "Export failed"));
      setExportResult({ ...data, scopeKey: currentExportScopeKey });
      setInstallerTab("export");
      setNotice({
        kind: "success",
        text: tr(
          `已安全打包 ${data.stats.totalSkills} 个 Skill（7 类凭据防泄密扫描通过），复制分享码或下载 JSON 即可发给同事一键导入。`,
          `Packaged ${data.stats.totalSkills} skill(s) safely. Copy the share code or download JSON to share.`,
        ),
      });
    } catch (error) {
      setExportResult(null);
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusyKey("");
    }
  }

  async function copyShareCode() {
    if (!activeExportResult?.shareCode || typeof navigator === "undefined") return;
    try {
      await navigator.clipboard.writeText(activeExportResult.shareCode);
      setCopiedShareCode(true);
      setTimeout(() => setCopiedShareCode(false), 2000);
    } catch {
      setNotice({
        kind: "error",
        text: tr("浏览器剪贴板写入失败，请手动复制下方分享码。", "Clipboard write failed; please copy manually."),
      });
    }
  }

  function downloadBundleJson() {
    if (!activeExportResult?.bundle || typeof window === "undefined") return;
    const blob = new Blob([`${JSON.stringify(activeExportResult.bundle, null, 2)}\n`], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `scope-skills-${activeHost.replace(/[^a-z0-9_-]+/gi, "-")}.scope-skills.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function runBundleImport(dryRun: boolean) {
    if (!importPayload.trim()) return;
    setBusyKey(dryRun ? "bundle:preview" : "bundle:import");
    setNotice(null);
    const importHosts = [activeHost, ...importExtraHosts];
    try {
      const response = await fetch(bridgeUrl("/api/skills/bundle/import"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: activeHost,
          targetHosts: importHosts,
          payload: importPayload.trim(),
          targets: syncTargets,
          mode: syncMode,
          autoConvert,
          includeOpenAiYaml,
          onConflict: importOnConflict,
          includeScripts: importIncludeScripts,
          mergeTree: importMergeTree,
          dryRun,
          ...(!dryRun && importPreview
            ? { selectedSlugs: importSelectedSlugs }
            : {}),
        }),
      });
      const data = await readJsonResponse<{
        preview?: ImportPreviewResult;
        importedCount?: number;
        skippedCount?: number;
        failedCount?: number;
        hostErrors?: string[];
        tree?: SkillTreeData | null;
        error?: string;
      }>(response, tr("导入技能包失败", "Failed to import skill bundle"));
      if (!response.ok) throw new Error(data.error || tr("导入失败", "Import failed"));
      if (dryRun && data.preview) {
        setImportPreviewBase(data.preview);
        setImportSelectedSlugs(data.preview.items.map((i) => i.slug));
        setNotice({
          kind: "success",
          text: tr(
            `预检完成：共解析 ${data.preview.totalSkills} 个 Skill（同名冲突 ${data.preview.conflictCount}，一致跳过 ${data.preview.duplicateCount}，含脚本 ${data.preview.scriptSkillCount}）。`,
            `Flight-check ready: ${data.preview.totalSkills} skill(s) (${data.preview.conflictCount} conflict(s), ${data.preview.scriptSkillCount} with scripts).`,
          ),
        });
      } else {
        if (data.tree) setSkillTree(data.tree);
        const importedCount = data.importedCount ?? 0;
        const skippedCount = data.skippedCount ?? 0;
        const failedCount = data.failedCount ?? 0;
        const hostErrSample = (data.hostErrors || []).slice(0, 2).join("；");
        if (importedCount === 0 && failedCount > 0) {
          setNotice({
            kind: "error",
            text: tr(
              `导入失败：${failedCount} 个 Skill 未能写入目标主机${hostErrSample ? `（${hostErrSample}）` : ""}。`,
              `Import failed: ${failedCount} skill(s) failed to write${hostErrSample ? ` (${hostErrSample})` : ""}.`,
            ),
          });
        } else {
          setImportPreviewBase(null);
          setImportPayload("");
          setImportSelectedSlugs([]);
          setNotice({
            kind: hostErrSample ? "error" : "success",
            text: hostErrSample
              ? tr(
                  `已导入 ${importedCount} 个 Skill（跳过 ${skippedCount}，失败 ${failedCount}），但部分目标主机同步出错：${hostErrSample}`,
                  `Imported ${importedCount} skill(s) (skipped ${skippedCount}, failed ${failedCount}), with host errors: ${hostErrSample}`,
                )
              : tr(
                  `已一键导入并同步 ${importedCount} 个 Skill（跳过 ${skippedCount} 个），立即可在 ${syncTargets.join(", ")} 中使用。`,
                  `Imported and synced ${importedCount} skill(s) (skipped ${skippedCount}).`,
                ),
          });
        }
        await loadHostSkills(activeHost);
      }
    } catch (error) {
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setBusyKey("");
    }
  }

  function handleBundleFileUpload(file: File | null) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setImportPayload(String(reader.result || ""));
      setImportPreviewBase(null);
      setImportSelectedSlugs([]);
    };
    reader.readAsText(file);
  }

  function statusBadge(status: SkillMatrixRow["status"]) {
    if (status === "synced") {
      return <SkillStatusPill tone="ok">{tr("已全端同步", "Synced")}</SkillStatusPill>;
    }
    if (status === "legacy_drift") {
      return <SkillStatusPill tone="warn">{tr("旧路径待迁移", "Legacy path")}</SkillStatusPill>;
    }
    if (status === "diverged") {
      return <SkillStatusPill tone="warn">{tr("版本不一致", "Diverged")}</SkillStatusPill>;
    }
    return <SkillStatusPill tone="neutral">{tr("部分安装", "Partial")}</SkillStatusPill>;
  }

  function importActionBadge(item: ImportPreviewItem) {
    if (item.action === "skip") {
      return (
        <SkillStatusPill tone="neutral">
          {item.conflict === "duplicate"
            ? tr("内容一致 · 跳过", "Identical · Skip")
            : tr("同名冲突 · 跳过", "Conflict · Skip")}
        </SkillStatusPill>
      );
    }
    if (item.action === "rename") {
      return <SkillStatusPill tone="warn">{tr("重命名并存", "Rename")}</SkillStatusPill>;
    }
    if (item.action === "overwrite") {
      return <SkillStatusPill tone="warn">{tr("覆盖本地", "Overwrite")}</SkillStatusPill>;
    }
    // Under the overwrite policy an identical skill is rewritten in place, not newly installed.
    if (item.conflict === "duplicate") {
      return <SkillStatusPill tone="neutral">{tr("覆盖一致项", "Overwrite")}</SkillStatusPill>;
    }
    return <SkillStatusPill tone="ok">{tr("新增安装", "Install")}</SkillStatusPill>;
  }

  function renderBranchIcon(branch: SkillTreeBranch) {
    if (branch.protected || branch.id === "guardrails") {
      return <ShieldAlert size={13} className="skills-tree-icon is-guardrails" />;
    }
    if (branch.id === "workflows") {
      return <GitBranch size={13} className="skills-tree-icon is-workflows" />;
    }
    if (branch.id === "domains") {
      return <Layers size={13} className="skills-tree-icon is-domains" />;
    }
    if (branch.id === "rules") {
      return <BookOpen size={13} className="skills-tree-icon is-rules" />;
    }
    return <FolderTree size={13} className="skills-tree-icon" />;
  }

  function renderTreeBranchNodes(parentId: string, depth = 0): ReactNode {
    const nodes = childrenByParent.get(parentId) || [];
    if (!nodes.length) return null;
    return (
      <ul className={`skills-tree-list${depth > 0 ? " is-nested" : ""}`} role={depth === 0 ? "tree" : "group"}>
        {nodes.map((branch) => {
          const children = childrenByParent.get(branch.id) || [];
          const hasChildren = children.length > 0;
          const isCollapsed = collapsedBranches.includes(branch.id);
          const isActive = activeBranchFilter === branch.id;
          const isCustom = !branch.protected && !builtinBranchIds.has(branch.id);
          const count = branchCounts[branch.id] || 0;

          return (
            <li key={branch.id} className="skills-tree-item" role="treeitem" aria-selected={isActive} aria-expanded={hasChildren ? !isCollapsed : undefined}>
              <div
                className={`skills-tree-node${isActive ? " is-active" : ""}${branch.protected ? " is-protected" : ""}`}
              >
                {hasChildren ? (
                  <button
                    type="button"
                    className="skills-tree-twist"
                    aria-label={isCollapsed ? tr("展开子分支", "Expand") : tr("折叠子分支", "Collapse")}
                    onClick={() => toggleCollapseBranch(branch.id)}
                  >
                    {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                  </button>
                ) : (
                  <span className="skills-tree-twist is-leaf" aria-hidden="true" />
                )}

                <button
                  type="button"
                  className="skills-tree-select"
                  onClick={() => setActiveBranchFilter(branch.id)}
                  title={branchBreadcrumb(branch.id)}
                >
                  {renderBranchIcon(branch)}
                  <span className="skills-tree-label">{tr(branch.label, branch.labelEn)}</span>
                  {branch.protected && (
                    <span
                      className="skills-tree-lock-tag"
                      title={tr("红线保护分支：默认导出时自动隔离不外发", "Protected branch: excluded from default bundle export")}
                    >
                      <Lock size={9} />
                      {tr("红线", "Guard")}
                    </span>
                  )}
                </button>

                <div className={`skills-tree-node-meta${branch.protected ? "" : " has-actions"}`}>
                  <span className="skills-tree-count">{count}</span>
                  {!branch.protected && (
                    <span className="skills-tree-node-actions">
                      <button
                        type="button"
                        className="skills-tree-mini-btn"
                        disabled={Boolean(busyKey)}
                        aria-label={tr(`在「${branch.label}」下新建子分支`, `Add child branch under ${branch.labelEn}`)}
                        title={tr(`在「${branch.label}」下新建子分支`, `Add child branch under ${branch.labelEn}`)}
                        onClick={() => openNewBranchComposer(branch.id)}
                      >
                        <Plus size={12} />
                      </button>
                      {isCustom && (
                        <button
                          type="button"
                          className="skills-tree-mini-btn is-danger"
                          disabled={Boolean(busyKey)}
                          aria-label={tr(`删除分支「${branch.label}」`, `Delete branch ${branch.labelEn}`)}
                          title={tr("删除此自定义分支（保留已安装的 Skill）", "Delete branch (keeps installed skills)")}
                          onClick={() => void deleteTreeBranch(branch.id)}
                        >
                          <Trash2 size={11} />
                        </button>
                      )}
                    </span>
                  )}
                </div>
              </div>
              {hasChildren && !isCollapsed && renderTreeBranchNodes(branch.id, depth + 1)}
            </li>
          );
        })}
      </ul>
    );
  }

  const otherReachableHosts = selectableHosts.filter(
    (h) => h.alias !== activeHost && h.reachable,
  );

  const activeBranchLabel =
    activeBranchFilter === "all"
      ? tr("全部 Skills", "All Skills")
      : activeBranchFilter === "uncategorized"
        ? tr("未分组", "Uncategorized")
        : branchBreadcrumb(activeBranchFilter);

  const allVisibleSelected =
    filteredSkills.length > 0 && filteredSkills.every((s) => selectedSlugs.includes(s.slug));

  const importWillWriteCount = importPreview
    ? importPreview.items.filter(
        (item) => importSelectedSlugs.includes(item.slug) && item.action !== "skip",
      ).length
    : 0;

  const receiptGuardrailCount = (activeExportResult?.bundle.skills || []).filter((s) =>
    protectedBranchIds.has(skillTree?.assignments?.[s.slug] || ""),
  ).length;

  const panelTabs = [
    {
      id: "export" as const,
      icon: <Share2 size={13} />,
      label:
        selectedSlugs.length > 0
          ? tr(`导出分享 (${selectedSlugs.length})`, `Export (${selectedSlugs.length})`)
          : tr("导出分享", "Export"),
    },
    { id: "import" as const, icon: <Upload size={13} />, label: tr("导入技能包", "Import") },
    { id: "git" as const, icon: <GitBranch size={13} />, label: tr("Git 安装", "From Git") },
    { id: "paste" as const, icon: <Wand2 size={13} />, label: tr("新建 / 转换", "New / Convert") },
  ];

  const statusFilters: Array<{ id: StatusFilter; label: string; count: number; tone?: SkillTone }> =
    scan
      ? [
          { id: "all", label: tr("全部", "All"), count: scan.summary.total },
          { id: "synced", label: tr("已同步", "Synced"), count: scan.summary.synced, tone: "ok" },
          { id: "partial", label: tr("部分安装", "Partial"), count: scan.summary.partial, tone: "neutral" },
          { id: "diverged", label: tr("版本不一致", "Diverged"), count: scan.summary.diverged, tone: "warn" },
          { id: "legacy_drift", label: tr("旧路径", "Legacy"), count: scan.summary.legacyDrift, tone: "warn" },
        ]
      : [];

  return (
    <div className="settings-hub-body skills-settings" data-testid="skills-settings-tab">
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <h2>
              <Sparkles size={16} />
              {tr("Skills 技能库", "Skill Library")}
            </h2>
            <p>
              {tr(
                "统一整理 Claude Code、Codex、Antigravity 与标准库中的 Skill：归类、格式互转、四端同步与安全分享。",
                "Organize, convert, sync, and safely share Skills across Claude Code, Codex, Antigravity, and the canonical library.",
              )}
            </p>
          </div>
          <div className="skills-actionbar">
            <div className="skills-segmented" role="group" aria-label={tr("技能库操作面板", "Library panels")}>
              {panelTabs.map((tab) => {
                const isActive = installerTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    aria-expanded={isActive}
                    className={`skills-segment-btn${isActive ? " is-active" : ""}`}
                    onClick={() => setInstallerTab(isActive ? "none" : tab.id)}
                  >
                    {tab.icon}
                    {tab.label}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="skills-ghost-btn"
              disabled={loading}
              onClick={() => void loadHostSkills(activeHost)}
            >
              <RefreshCw size={13} className={loading ? "is-spinning" : ""} />
              {tr("重新扫描", "Rescan")}
            </button>
          </div>
        </div>

        <div className="settings-host-pills">
          {selectableHosts.map((h) => (
            <button
              key={h.alias}
              type="button"
              className={`settings-host-pill ${activeHost === h.alias ? "active" : ""}`}
              onClick={() => handleSelectHost(h.alias)}
            >
              <span className={`dot ${h.reachable ? "online" : ""}`} />
              <span>{hostLabel(h.alias)}</span>
            </button>
          ))}
        </div>

        {notice && (
          <div
            className={`skills-notice ${notice.kind === "success" ? "is-success" : "is-error"}`}
            role={notice.kind === "error" ? "alert" : "status"}
          >
            {notice.kind === "success" ? <Check size={14} /> : <AlertTriangle size={14} />}
            <span>{notice.text}</span>
          </div>
        )}

        <div className="skills-policy">
          <div className="skills-policy-row">
            <span className="skills-policy-label">{tr("同步目标", "Targets")}</span>
            <div className="skills-policy-controls" role="group" aria-label={tr("同步目标 Agent", "Target agents")}>
              {TARGET_META.map((t) => (
                <SkillTogglePill
                  key={t.id}
                  checked={syncTargets.includes(t.id)}
                  onToggle={() => toggleTarget(t.id)}
                  icon={<SkillTargetIcon target={t.id} size={13} muted={!syncTargets.includes(t.id)} />}
                  title={t.pathHint}
                >
                  {tr(t.labelZh, t.labelEn)}
                </SkillTogglePill>
              ))}
            </div>
          </div>

          <div className="skills-policy-row">
            <span className="skills-policy-label">{tr("同步策略", "Policy")}</span>
            <div className="skills-policy-controls is-switches">
              <SkillTogglePill
                variant="switch"
                checked={autoConvert}
                onToggle={() => setAutoConvert((v) => !v)}
                title={tr("写入各端时自动按目标格式规范 Frontmatter", "Auto-convert frontmatter per target agent")}
              >
                {tr("自动转换格式", "Auto-convert")}
              </SkillTogglePill>
              <SkillTogglePill
                variant="switch"
                checked={includeOpenAiYaml}
                onToggle={() => setIncludeOpenAiYaml((v) => !v)}
                title={tr("为 Codex 自动生成 agents/openai.yaml 元数据", "Generate agents/openai.yaml for Codex")}
              >
                {tr("生成 openai.yaml", "Generate openai.yaml")}
              </SkillTogglePill>
              <SkillTogglePill
                variant="switch"
                checked={migrateLegacyGemini}
                onToggle={() => setMigrateLegacyGemini((v) => !v)}
                title={tr("同步后自动清理旧目录 ~/.gemini/skills/", "Clean legacy ~/.gemini/skills/ after migrating")}
              >
                {tr("迁移旧 Gemini 路径", "Migrate legacy Gemini")}
              </SkillTogglePill>
              <div className="skills-inline-choice is-trailing">
                <span className="skills-inline-label">{tr("写入方式", "Write mode")}</span>
                <ChoiceMenu
                  compact
                  className="skills-choice-pill"
                  label={tr("选择写入方式", "Select write mode")}
                  value={syncMode}
                  options={syncModeOptions}
                  onChange={(val) => setSyncMode(val === "symlink" ? "symlink" : "copy")}
                />
              </div>
            </div>
          </div>
        </div>

        {scan && (
          <div className="skills-reconcile-bar">
            <div className="skills-segmented" role="group" aria-label={tr("按同步状态筛选", "Filter by sync status")}>
              {statusFilters.map((filter) => {
                const isActive = statusFilter === filter.id;
                return (
                  <button
                    key={filter.id}
                    type="button"
                    aria-pressed={isActive}
                    className={`skills-segment-btn${isActive ? " is-active" : ""}${filter.count === 0 ? " is-zero" : ""}`}
                    onClick={() => setStatusFilter(isActive ? "all" : filter.id)}
                  >
                    {filter.tone && (
                      <span className={`skills-status-dot is-${filter.tone}`} aria-hidden="true" />
                    )}
                    {filter.label}
                    <span className="skills-segment-count">{filter.count}</span>
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="center-primary skills-compact-btn"
              disabled={!scan.skills.length || Boolean(busyKey) || !activeHostInfo?.reachable}
              onClick={() => void syncSelected(scan.skills.map((s) => s.slug))}
            >
              {busyKey === "sync:all" ? (
                <LoaderCircle size={13} className="is-spinning" />
              ) : (
                <ArrowRightLeft size={13} />
              )}
              {tr("一键整理并同步全部 Skill", "Reconcile & Sync All")}
            </button>
          </div>
        )}
      </div>

      {installerTab === "export" && (
        <div className="settings-card" data-testid="skills-export-card">
          <div className="settings-card-head">
            <div>
              <h3>
                <Share2 size={15} />
                {tr("导出技能包", "Export Skill Bundle")}
              </h3>
              <p>
                {tr(
                  "打包所选 Skill、附件与分支拓扑，通过凭据扫描后生成 scope-st1: 分享码与 .scope-skills.json。",
                  "Packages selected skills, companion files, and branch topology into a scope-st1: code after a credential scan.",
                )}
              </p>
            </div>
            <button
              type="button"
              className="skills-panel-close"
              aria-label={tr("关闭面板", "Close panel")}
              onClick={() => setInstallerTab("none")}
            >
              <X size={14} />
            </button>
          </div>

          <div className="skills-export-manifest">
            <div className="skills-export-manifest-head">
              <div className="skills-export-scope-title">
                <FolderTree size={13} />
                <strong>
                  {exportPlan.mode === "selected"
                    ? tr(`导出范围：已手动勾选 ${exportPlan.included.length} 个 Skill`, `Scope: ${exportPlan.included.length} selected skill(s)`)
                    : exportPlan.mode === "branch"
                      ? tr(`导出范围：分支「${activeBranchLabel}」 (${exportPlan.included.length})`, `Scope: Branch "${activeBranchLabel}" (${exportPlan.included.length})`)
                      : exportPlan.mode === "uncategorized"
                        ? tr(`导出范围：未分组 (${exportPlan.included.length})`, `Scope: Uncategorized (${exportPlan.included.length})`)
                        : tr(`导出范围：当前主机全部非红线 Skill (${exportPlan.included.length})`, `Scope: All non-guardrail skills (${exportPlan.included.length})`)}
                </strong>
              </div>
              <div className="skills-export-badges">
                {exportPlan.excludedGuardrailCount > 0 && !exportPlan.blockedReason && (
                  <span className="skills-redline-note">
                    <Lock size={11} />
                    {tr(`已隔离 ${exportPlan.excludedGuardrailCount} 个红线 Skill`, `${exportPlan.excludedGuardrailCount} guardrail skill(s) isolated`)}
                  </span>
                )}
                {exportPlan.guardrailExplicitCount > 0 && (
                  <SkillStatusPill tone="danger">
                    {tr(`含 ${exportPlan.guardrailExplicitCount} 个手动勾选的红线 Skill`, `${exportPlan.guardrailExplicitCount} guardrail skill(s) explicitly included`)}
                  </SkillStatusPill>
                )}
                {exportPlan.scriptCount > 0 && (
                  <SkillStatusPill tone="warn">
                    {tr(`含 ${exportPlan.scriptCount} 个脚本技能`, `${exportPlan.scriptCount} with scripts/`)}
                  </SkillStatusPill>
                )}
              </div>
            </div>

            {exportPlan.blockedReason ? (
              <div className="skills-diag is-warn">
                <Lock size={13} />
                <span>{exportPlan.blockedReason}</span>
              </div>
            ) : exportPlan.included.length > 0 ? (
              <div className="skills-manifest-chips">
                {exportPlan.included.slice(0, 18).map((item) => {
                  const bid = skillTree?.assignments?.[item.slug] || "";
                  return (
                    <span key={item.slug} className="skills-manifest-chip">
                      <code>{item.slug}</code>
                      {bid && branchById.has(bid) && <small>{bid}</small>}
                    </span>
                  );
                })}
                {exportPlan.included.length > 18 && (
                  <span className="skills-manifest-more">+{exportPlan.included.length - 18}</span>
                )}
              </div>
            ) : (
              <p className="trusted-devices-empty">
                {tr("当前导出范围内没有可打包的 Skill，请切换分支或在下方勾选。", "No exportable skills in current scope.")}
              </p>
            )}
          </div>

          <div className="skills-export-form-row">
            <div className="settings-field skills-export-title-field">
              <span className="settings-field-label">
                {tr("分享包标题（可选）", "Bundle Title (optional)")}
              </span>
              <input
                value={exportTitle}
                onChange={(e) => setExportTitle(e.target.value)}
                placeholder={tr("例如：团队 GPU 训练与 NCCL 排障技能包", "e.g. Team GPU Training & NCCL Triage Kit")}
              />
            </div>
            <button
              type="button"
              className="center-primary"
              disabled={!exportPlan.included.length || Boolean(exportPlan.blockedReason) || Boolean(busyKey)}
              onClick={() => void runBundleExport()}
            >
              {busyKey === "bundle:export" ? (
                <LoaderCircle size={14} className="is-spinning" />
              ) : (
                <Share2 size={14} />
              )}
              {tr("安全扫描并生成分享包", "Scan & Generate Share Bundle")}
            </button>
          </div>

          {activeExportResult && (
            <div className="skills-receipt-card" data-testid="skills-export-receipt">
              <div className="skills-receipt-head">
                <div className="skills-receipt-title">
                  <ShieldCheck size={16} className="skills-receipt-shield" />
                  <div>
                    <strong>
                      {String(activeExportResult.bundle.title || tr("SCOPE 便携技能包", "SCOPE Portable Skill Bundle"))}
                    </strong>
                    <small>
                      {tr(
                        `共 ${activeExportResult.stats.totalSkills} 个 Skill · ${activeExportResult.stats.extraFileCount} 个附件 · 压缩分享码 ${(activeExportResult.shareCodeLength / 1024).toFixed(1)} KB`,
                        `${activeExportResult.stats.totalSkills} skill(s) · ${activeExportResult.stats.extraFileCount} companion file(s) · ${(activeExportResult.shareCodeLength / 1024).toFixed(1)} KB share code`,
                      )}
                    </small>
                  </div>
                </div>
                <button type="button" className="center-secondary skills-compact-btn" onClick={downloadBundleJson}>
                  <Download size={13} />
                  {tr("下载 .json", "Download .json")}
                </button>
              </div>

              <ul className="skills-security-checks">
                <li className="is-ok">
                  <Check size={13} strokeWidth={2.5} />
                  <span>
                    <strong>{tr("凭据扫描通过", "Secret scan passed")}</strong>
                    <small>{tr("7 类 API Key、私钥与代理口令", "7 API key, private key & proxy patterns")}</small>
                  </span>
                </li>
                <li className={receiptGuardrailCount > 0 ? "is-warn" : "is-ok"}>
                  {receiptGuardrailCount > 0 ? <AlertTriangle size={13} /> : <Check size={13} strokeWidth={2.5} />}
                  <span>
                    <strong>
                      {receiptGuardrailCount > 0
                        ? tr(`含 ${receiptGuardrailCount} 个红线 Skill`, `${receiptGuardrailCount} guardrail skill(s) included`)
                        : tr("红线分支已隔离", "Guardrails isolated")}
                    </strong>
                    <small>
                      {receiptGuardrailCount > 0
                        ? tr("由你手动勾选，发送前请复核内容", "Explicitly selected; review before sharing")
                        : tr("内容与分支拓扑均未外发", "Neither content nor topology is shared")}
                    </small>
                  </span>
                </li>
                <li className={activeExportResult.stats.scriptSkillCount > 0 ? "is-warn" : "is-ok"}>
                  {activeExportResult.stats.scriptSkillCount > 0 ? (
                    <ShieldAlert size={13} />
                  ) : (
                    <Check size={13} strokeWidth={2.5} />
                  )}
                  <span>
                    <strong>
                      {activeExportResult.stats.scriptSkillCount > 0
                        ? tr(`${activeExportResult.stats.scriptSkillCount} 个 Skill 含脚本`, `${activeExportResult.stats.scriptSkillCount} skill(s) with scripts/`)
                        : tr("无可执行脚本", "No executable scripts")}
                    </strong>
                    <small>
                      {activeExportResult.stats.scriptSkillCount > 0
                        ? tr("接收方导入时默认隔离", "Quarantined by default on import")
                        : tr("仅文档与规则附件", "Markdown & reference files only")}
                    </small>
                  </span>
                </li>
              </ul>

              <div className="skills-sharecode-bar">
                <input
                  readOnly
                  aria-label={tr("便携分享码", "Portable share code")}
                  value={activeExportResult.shareCode}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <button type="button" className="center-primary skills-compact-btn" onClick={() => void copyShareCode()}>
                  {copiedShareCode ? <Check size={13} /> : <Copy size={13} />}
                  {copiedShareCode ? tr("已复制", "Copied") : tr("复制分享码", "Copy code")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {installerTab === "import" && (
        <div className="settings-card" data-testid="skills-import-card">
          <div className="settings-card-head">
            <div>
              <h3>
                <Upload size={15} />
                {tr(`导入分享技能包到 ${hostLabel(activeHost)}`, `Import Skill Bundle to ${hostLabel(activeHost)}`)}
              </h3>
              <p>
                {tr(
                  "粘贴 scope-st1: 分享码、GitHub Gist 链接或上传 .scope-skills.json；写入前可预检冲突，脚本默认隔离。",
                  "Paste a scope-st1: code or Gist URL, or upload .scope-skills.json. Preview conflicts first; scripts are quarantined by default.",
                )}
              </p>
            </div>
            <div className="trusted-device-actions">
              <input
                ref={fileInputRef}
                type="file"
                hidden
                accept=".json,.txt,application/json"
                onChange={(e) => {
                  handleBundleFileUpload(e.target.files?.[0] || null);
                  e.currentTarget.value = "";
                }}
              />
              <button
                type="button"
                className="center-secondary"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={14} />
                {tr("选择 JSON 文件", "Load JSON File")}
              </button>
              <button
                type="button"
                className="skills-panel-close"
                aria-label={tr("关闭面板", "Close panel")}
                onClick={() => setInstallerTab("none")}
              >
                <X size={14} />
              </button>
            </div>
          </div>

          <div className="settings-field">
            <span className="settings-field-label">
              {tr("分享码 / JSON / GitHub Gist URL", "Share Code / JSON / GitHub Gist URL")}
            </span>
            <textarea
              rows={3}
              className="skills-code-editor"
              value={importPayload}
              onChange={(e) => {
                setImportPayload(e.target.value);
                setImportPreviewBase(null);
                setImportSelectedSlugs([]);
              }}
              placeholder={tr(
                "scope-st1:eJz... 或 https://gist.github.com/... 或粘贴 .scope-skills.json 内容",
                "scope-st1:eJz... or https://gist.github.com/... or paste .scope-skills.json",
              )}
            />
          </div>

          <div className="skills-policy">
            <div className="skills-import-controls" data-testid="skills-import-controls">
              <div className="skills-inline-choice">
                <span className="skills-inline-label">{tr("同名冲突策略", "On conflict")}</span>
                <ChoiceMenu
                  compact
                  className="skills-choice-pill"
                  label={tr("同名冲突策略", "Conflict resolution strategy")}
                  value={importOnConflict}
                  options={conflictPolicyOptions}
                  onChange={(val) => setImportOnConflict(val as "rename" | "skip" | "overwrite")}
                />
              </div>

              <div className="skills-segmented" role="group" aria-label={tr("可执行脚本策略", "Executable script policy")}>
                <button
                  type="button"
                  aria-pressed={!importIncludeScripts}
                  className={`skills-segment-btn${!importIncludeScripts ? " is-active is-safe" : ""}`}
                  onClick={() => setImportIncludeScripts(false)}
                  title={tr("默认安全策略：仅导入 SKILL.md 与 references/，自动剥离 scripts/ 可执行文件", "Safe default: strips scripts/ executable files")}
                >
                  <ShieldCheck size={13} />
                  {tr("隔离可执行脚本（推荐）", "Quarantine scripts/")}
                </button>
                <button
                  type="button"
                  aria-pressed={importIncludeScripts}
                  className={`skills-segment-btn${importIncludeScripts ? " is-active is-warn" : ""}`}
                  onClick={() => setImportIncludeScripts(true)}
                  title={tr("信任此分享包来源，一并写入 scripts/ 目录中的脚本文件", "Trust source and write scripts/ files")}
                >
                  <ShieldAlert size={13} />
                  {tr("允许导入 scripts/", "Allow scripts/")}
                </button>
              </div>

              <SkillTogglePill
                checked={importMergeTree}
                onToggle={() => setImportMergeTree((v) => !v)}
                icon={<FolderTree size={12} />}
              >
                {tr("合并技能树分支", "Merge tree branches")}
              </SkillTogglePill>
            </div>

            <div className="skills-destination-bar">
              <div className="skills-destination-targets">
                <span className="skills-inline-label">{tr("写入目标", "Destination")}</span>
                <span className="skills-dest-host-badge">
                  <span className="dot online" />
                  {hostLabel(activeHost)}
                </span>
                {otherReachableHosts.map((h) => (
                  <SkillTogglePill
                    key={h.alias}
                    checked={importExtraHosts.includes(h.alias)}
                    onToggle={() => toggleImportExtraHost(h.alias)}
                    title={tr(`同时分发到此在线主机：${hostLabel(h.alias)}`, `Also import to ${hostLabel(h.alias)}`)}
                  >
                    +{hostLabel(h.alias)}
                  </SkillTogglePill>
                ))}
              </div>
              <div className="skills-destination-agents">
                {TARGET_META.filter((t) => syncTargets.includes(t.id)).map((t) => (
                  <span key={t.id} className="skills-dest-agent">
                    <SkillTargetIcon target={t.id} size={12} />
                    {tr(t.shortZh, t.shortEn)}
                  </span>
                ))}
              </div>
            </div>
          </div>

          <div className="trusted-devices-footer">
            <button
              type="button"
              className="center-secondary"
              disabled={!importPayload.trim() || Boolean(busyKey)}
              onClick={() => void runBundleImport(true)}
            >
              {busyKey === "bundle:preview" ? (
                <LoaderCircle size={14} className="is-spinning" />
              ) : (
                <FileCode2 size={14} />
              )}
              {tr("预检冲突与脚本清单", "Preview Conflicts & Scripts")}
            </button>
            <button
              type="button"
              className="center-primary"
              disabled={
                !importPayload.trim() ||
                Boolean(busyKey) ||
                Boolean(importPreview && importWillWriteCount === 0)
              }
              onClick={() => void runBundleImport(false)}
            >
              {busyKey === "bundle:import" ? (
                <LoaderCircle size={14} className="is-spinning" />
              ) : (
                <Download size={14} />
              )}
              {importPreview
                ? tr(`确认导入 (${importWillWriteCount}) 并同步`, `Import (${importWillWriteCount}) & Sync`)
                : tr("直接导入并同步到所选 Agent", "Import & Sync to Selected Agents")}
            </button>
          </div>

          {importPreview && (
            <div className="skills-flightcheck" data-testid="skills-import-flightcheck">
              <div className="skills-kpi-ledger">
                <div className="skills-kpi-cell">
                  <span>{tr("解析总技能", "Bundle skills")}</span>
                  <strong>{importPreview.totalSkills}</strong>
                  <small title={importPreview.title}>{importPreview.title || tr("便携技能包", "Portable bundle")}</small>
                </div>
                <div className={`skills-kpi-cell${importWillWriteCount > 0 ? " is-ok" : ""}`}>
                  <span>{tr("预计写入", "Will write")}</span>
                  <strong>{importWillWriteCount}</strong>
                  <small>
                    {importOnConflict === "overwrite"
                      ? tr(`含一致项 ${importPreview.duplicateCount}`, `${importPreview.duplicateCount} identical in bundle`)
                      : tr(`一致自动跳过 ${importPreview.duplicateCount}`, `${importPreview.duplicateCount} identical skipped`)}
                  </small>
                </div>
                <div className={`skills-kpi-cell${importPreview.conflictCount > 0 ? " is-warn" : ""}`}>
                  <span>{tr("同名冲突", "Name conflicts")}</span>
                  <strong>{importPreview.conflictCount}</strong>
                  <small>
                    {importOnConflict === "rename"
                      ? tr("自动重命名并存", "Rename & keep both")
                      : importOnConflict === "overwrite"
                        ? tr("覆盖本地版本", "Overwrite local")
                        : tr("跳过冲突项", "Skip conflicts")}
                  </small>
                </div>
                <div className={`skills-kpi-cell${importPreview.scriptSkillCount > 0 ? " is-warn" : ""}`}>
                  <span>{tr("含可执行脚本", "With scripts")}</span>
                  <strong>{importPreview.scriptSkillCount}</strong>
                  <small>
                    {importPreview.scriptSkillCount === 0
                      ? tr("无可执行脚本", "No executable scripts")
                      : importIncludeScripts
                        ? tr("将写入 scripts/", "scripts/ will be written")
                        : tr("已隔离，不写入", "Quarantined, not written")}
                  </small>
                </div>
              </div>

              <div className="skills-preview-list">
                {importPreview.items.map((item) => {
                  const checked = importSelectedSlugs.includes(item.slug);
                  const isSkipped = !checked || item.action === "skip";
                  const bundleBranch = importPreview.branches.find((b) => b.id === item.branchId);
                  return (
                    <div
                      key={item.slug}
                      className={`skills-import-item${isSkipped ? " is-skipped" : ""}`}
                    >
                      <SkillCheckbox
                        checked={checked}
                        label={item.slug}
                        onToggle={() =>
                          setImportSelectedSlugs((prev) =>
                            checked ? prev.filter((s) => s !== item.slug) : [...prev, item.slug],
                          )
                        }
                      />
                      <div className="skills-row-main">
                        <div className="skills-row-title">
                          {item.targetSlug !== item.slug ? (
                            <span className="skills-slug-diff">
                              <del>{item.slug}</del>
                              <span>→</span>
                              <strong>{item.targetSlug}</strong>
                            </span>
                          ) : (
                            <strong className="skills-row-slug">{item.slug}</strong>
                          )}

                          {importActionBadge(item)}

                          {(item.branchId || item.extraFiles.length > 0) && (
                            <span className="skills-row-meta">
                              {item.branchId && (
                                <span>
                                  {bundleBranch ? tr(bundleBranch.label, bundleBranch.labelEn) : item.branchId}
                                </span>
                              )}
                              {item.extraFiles.length > 0 && (
                                <span title={item.extraFiles.join(", ")}>
                                  +{item.extraFiles.length} {tr("附件", "files")}
                                </span>
                              )}
                            </span>
                          )}
                        </div>
                        {item.description && <p className="skills-row-desc">{item.description}</p>}
                        {item.scriptFiles.length > 0 && (
                          <div className="skills-script-chips">
                            {item.scriptFiles.map((sf) => (
                              <span
                                key={sf}
                                className={`skills-script-chip ${importIncludeScripts ? "is-allowed" : "is-quarantined"}`}
                              >
                                {importIncludeScripts ? <ShieldAlert size={11} /> : <Lock size={11} />}
                                <code>{sf}</code>
                                <em>
                                  {importIncludeScripts
                                    ? tr("将写入", "included")
                                    : tr("已隔离", "stripped")}
                                </em>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {installerTab === "git" && (
        <div className="settings-card">
          <div className="settings-card-head">
            <div>
              <h3>
                <GitBranch size={15} />
                {tr(`从 Git / GitHub 安装到 ${hostLabel(activeHost)}`, `Install from Git / GitHub to ${hostLabel(activeHost)}`)}
              </h3>
              <p>
                {tr(
                  "支持 owner/repo、完整 GitHub 仓库或 /tree/<branch>/<subpath> 链接，自动扫描仓库内的 SKILL.md 与 .cursor/rules/*.mdc 并按目标 Agent 转换安装（远端主机自动复用代理设置）。",
                  "Accepts owner/repo, full HTTPS/SSH repo URLs, or /tree/<branch>/<subpath>. Automatically discovers SKILL.md and .cursor/rules/*.mdc files.",
                )}
              </p>
            </div>
            <button
              type="button"
              className="skills-panel-close"
              aria-label={tr("关闭面板", "Close panel")}
              onClick={() => setInstallerTab("none")}
            >
              <X size={14} />
            </button>
          </div>
          <div className="settings-inline-row">
            <div className="settings-field" style={{ flex: "1 1 260px" }}>
              <span className="settings-field-label">{tr("Git 仓库地址", "Git Repository URL")}</span>
              <input
                value={gitUrl}
                onChange={(e) => setGitUrl(e.target.value)}
                placeholder="https://github.com/owner/repo 或 owner/repo"
              />
            </div>
            <div className="settings-field" style={{ flex: "0 1 160px" }}>
              <span className="settings-field-label">{tr("分支（可选）", "Branch (optional)")}</span>
              <input
                value={gitBranch}
                onChange={(e) => setGitBranch(e.target.value)}
                placeholder="main"
              />
            </div>
            <div className="settings-field" style={{ flex: "0 1 220px" }}>
              <span className="settings-field-label">{tr("子目录（可选）", "Subpath (optional)")}</span>
              <input
                value={gitSubpath}
                onChange={(e) => setGitSubpath(e.target.value)}
                placeholder="skills/"
              />
            </div>
          </div>
          <div className="trusted-devices-footer">
            <button
              type="button"
              className="center-secondary"
              disabled={!gitUrl.trim() || Boolean(busyKey)}
              onClick={() => void runGitInstall(true)}
            >
              {busyKey === "git:scan" ? <LoaderCircle size={14} className="is-spinning" /> : <FileCode2 size={14} />}
              {tr("扫描仓库预览", "Scan & Preview")}
            </button>
            <button
              type="button"
              className="center-primary"
              disabled={!gitUrl.trim() || Boolean(busyKey)}
              onClick={() => void runGitInstall(false)}
            >
              {busyKey === "git:install" ? <LoaderCircle size={14} className="is-spinning" /> : <Download size={14} />}
              {gitDiscovered.length > 0
                ? tr(`安装已选 (${gitSelectedSlugs.length})`, `Install Selected (${gitSelectedSlugs.length})`)
                : tr("直接安装全部发现的 Skill", "Install Discovered Skills")}
            </button>
          </div>
          {gitDiscovered.length > 0 && (
            <div className="skills-preview-list">
              {gitDiscovered.map((item) => {
                const checked = gitSelectedSlugs.includes(item.slug);
                return (
                  <div key={item.slug} className="skills-import-item">
                    <SkillCheckbox
                      checked={checked}
                      label={item.slug}
                      onToggle={() =>
                        setGitSelectedSlugs((prev) =>
                          checked ? prev.filter((s) => s !== item.slug) : [...prev, item.slug],
                        )
                      }
                    />
                    <div className="skills-row-main">
                      <div className="skills-row-title">
                        <strong className="skills-row-slug">{item.slug}</strong>
                        <span className="skills-row-meta">
                          <span>{item.detectedFormat}</span>
                          <span>{item.filename}</span>
                        </span>
                      </div>
                      {item.description && <p className="skills-row-desc">{item.description}</p>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {installerTab === "paste" && (
        <div className="settings-card">
          <div className="settings-card-head">
            <div>
              <h3>
                <Wand2 size={15} />
                {tr("新建 Skill / 多格式导入转换器", "New Skill / Multi-Format Converter")}
              </h3>
              <p>
                {tr(
                  "粘贴 SKILL.md、Cursor .mdc 规则、Claude 旧斜杠命令或普通 Markdown，一键预览转为 Claude / Codex（含 openai.yaml）/ Antigravity / 标准库格式后直接安装。",
                  "Paste SKILL.md, Cursor .mdc rules, Claude slash commands, or plain Markdown. Preview conversion to any target format and install.",
                )}
              </p>
            </div>
            <button
              type="button"
              className="skills-panel-close"
              aria-label={tr("关闭面板", "Close panel")}
              onClick={() => setInstallerTab("none")}
            >
              <X size={14} />
            </button>
          </div>
          <div className="settings-inline-row">
            <div className="settings-field" style={{ flex: "1 1 200px" }}>
              <span className="settings-field-label">{tr("Skill 标识 (slug，可选)", "Skill slug (optional)")}</span>
              <input
                value={pasteSlug}
                onChange={(e) => setPasteSlug(e.target.value)}
                placeholder="my-workflow-skill"
              />
            </div>
            <div className="settings-field" style={{ flex: "1 1 180px" }}>
              <span className="settings-field-label">{tr("源文件名提示", "Source filename hint")}</span>
              <input
                value={pasteFilename}
                onChange={(e) => setPasteFilename(e.target.value)}
                placeholder="SKILL.md / rule.mdc"
              />
            </div>
            <div className="settings-field" style={{ flex: "1 1 230px" }}>
              <ChoiceMenu
                fieldLabel={tr("预览转换目标格式", "Preview target format")}
                label={tr("预览转换目标格式", "Preview target format")}
                value={pasteTargetFormat}
                options={formatOptions}
                onChange={(val) => setPasteTargetFormat(val as ConvertibleSkillFormat)}
              />
            </div>
          </div>
          <div className="settings-field">
            <span className="settings-field-label">{tr("源 Skill / 规则文本", "Source Skill / Rule Content")}</span>
            <textarea
              rows={8}
              className="skills-code-editor"
              value={pasteContent}
              onChange={(e) => setPasteContent(e.target.value)}
              placeholder={"---\nname: my-skill\ndescription: When to trigger this skill...\n---\n\n# Instructions\n..."}
            />
          </div>
          <div className="trusted-devices-footer">
            <button
              type="button"
              className="center-secondary"
              disabled={!pasteContent.trim() || Boolean(busyKey)}
              onClick={() =>
                void previewConvert(
                  pasteContent,
                  pasteTargetFormat,
                  pasteSlug,
                  pasteFilename,
                  "auto",
                  setPastePreview,
                  "paste:convert",
                )
              }
            >
              {busyKey === "paste:convert" ? <LoaderCircle size={14} className="is-spinning" /> : <Wand2 size={14} />}
              {tr("预览格式转换与检查", "Preview Conversion & Lint")}
            </button>
            <button
              type="button"
              className="center-primary"
              disabled={!pasteContent.trim() || Boolean(busyKey)}
              onClick={() => void runPasteInstall()}
            >
              {busyKey === "paste:install" ? <LoaderCircle size={14} className="is-spinning" /> : <Download size={14} />}
              {tr(`安装到 ${hostLabel(activeHost)} 所选 Agent`, "Install to Selected Agents")}
            </button>
          </div>
          {pastePreview && (
            <div className="skills-preview-box">
              <div className="skills-preview-head">
                <strong>
                  {tr("转换预览：", "Converted Preview: ")}
                  <code>{pastePreview.slug}</code>
                </strong>
                <span className="settings-badge">
                  {pastePreview.sourceFormat} → {pastePreview.targetFormat}
                </span>
              </div>
              {pastePreview.diagnostics.map((d, i) => (
                <div key={i} className={`skills-diag is-${d.level}`}>
                  {d.message}
                </div>
              ))}
              <pre className="skills-preview-pre">{pastePreview.skillMd}</pre>
              {pastePreview.extraFiles["agents/openai.yaml"] && (
                <>
                  <small>{tr("自动生成的 Codex agents/openai.yaml：", "Generated Codex agents/openai.yaml:")}</small>
                  <pre className="skills-preview-pre">
                    {pastePreview.extraFiles["agents/openai.yaml"]}
                  </pre>
                </>
              )}
            </div>
          )}
        </div>
      )}

      <div className="settings-card" data-testid="skills-explorer-card">
        <div className="settings-card-head">
          <div>
            <h3>
              <FolderTree size={15} />
              {tr("技能树与四端同步矩阵", "Skill Tree & 4-Agent Sync Matrix")}
              <span className="skills-head-host">{hostLabel(activeHost)}</span>
            </h3>
          </div>
          {scan?.roots && (
            <details className="skills-roots-disclosure">
              <summary>
                <Layers size={13} />
                <span>{tr("4 个扫描目录", "4 Scan Paths")}</span>
                <ChevronDown size={12} className="skills-roots-chevron" aria-hidden="true" />
              </summary>
              <div className="skills-roots-popover">
                {TARGET_META.map((t) => {
                  const fullPath = scan.roots[t.id] || t.pathHint;
                  return (
                    <div key={t.id} className="skills-root-row">
                      <div className="skills-root-head">
                        <SkillTargetIcon target={t.id} size={13} />
                        <strong>{tr(t.labelZh, t.labelEn)}</strong>
                        <button
                          type="button"
                          className="skills-root-copy"
                          onClick={() => void copyRootPath(t.id, fullPath)}
                          title={tr("复制路径", "Copy path")}
                          aria-label={tr(`复制 ${t.labelZh} 路径`, `Copy ${t.labelEn} path`)}
                        >
                          {copiedRootKey === t.id ? <Check size={11} /> : <Copy size={11} />}
                        </button>
                      </div>
                      <code>{fullPath}</code>
                    </div>
                  );
                })}
              </div>
            </details>
          )}
        </div>

        <div className="skills-workbench-frame">
          {/* Proportional distribution telemetry */}
          {scan && scan.skills.length > 0 && (
            <div className="skills-meter-strip" data-testid="skills-distribution-meter">
              <div className="skills-meter-track" aria-hidden="true">
                {distributionSegments.segments
                  .filter((seg) => seg.count > 0)
                  .map((seg) => (
                    <button
                      key={seg.id}
                      type="button"
                      tabIndex={-1}
                      style={{ flexGrow: seg.count }}
                      className={`skills-meter-seg is-${seg.tone}${activeBranchFilter !== "all" && rootCategoryOfBranch(activeBranchFilter) !== seg.id ? " is-dimmed" : ""}`}
                      title={`${seg.label}: ${seg.count}`}
                      onClick={() =>
                        setActiveBranchFilter(activeBranchFilter === seg.id ? "all" : seg.id)
                      }
                    />
                  ))}
              </div>
              <div className="skills-meter-legend">
                {distributionSegments.segments.map((seg) => (
                  <button
                    key={seg.id}
                    type="button"
                    aria-pressed={activeBranchFilter === seg.id}
                    className={`skills-legend-item${activeBranchFilter === seg.id ? " is-active" : ""}${seg.count === 0 ? " is-zero" : ""}`}
                    onClick={() =>
                      setActiveBranchFilter(activeBranchFilter === seg.id ? "all" : seg.id)
                    }
                  >
                    <span className={`skills-legend-dot is-${seg.tone}`} />
                    <span>{seg.label}</span>
                    <strong>{seg.count}</strong>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="skills-workbench-body">
            <aside className="skills-tree-rail" aria-label={tr("技能树目录", "Skill Tree Navigation")}>
              <div className="skills-tree-rail-head">
                <span>{tr("技能树拓扑", "Skill tree")}</span>
                <button
                  type="button"
                  className="skills-tree-add-btn"
                  aria-expanded={addingBranch}
                  onClick={() => (addingBranch ? setAddingBranch(false) : openNewBranchComposer())}
                >
                  <Plus size={12} />
                  {tr("新建分支", "New Branch")}
                </button>
              </div>

              {addingBranch && (
                <div className="skills-branch-composer" data-testid="skills-branch-composer">
                  <ChoiceMenu
                    compact
                    className="skills-composer-parent"
                    label={tr("选择父分支", "Select parent branch")}
                    value={newBranchParent}
                    options={parentBranchOptions}
                    onChange={setNewBranchParent}
                  />
                  <input
                    ref={newBranchInputRef}
                    value={newBranchLabel}
                    onChange={(e) => setNewBranchLabel(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void createTreeBranch();
                      if (e.key === "Escape") setAddingBranch(false);
                    }}
                    placeholder={tr("子分支名，如 gpu-ops", "Branch name, e.g. gpu-ops")}
                  />
                  <div className="skills-composer-actions">
                    <button
                      type="button"
                      className="center-primary skills-compact-btn"
                      disabled={!newBranchLabel.trim() || Boolean(busyKey)}
                      onClick={() => void createTreeBranch()}
                    >
                      <Check size={12} />
                      {tr("创建", "Create")}
                    </button>
                    <button
                      type="button"
                      className="center-secondary skills-compact-btn"
                      onClick={() => setAddingBranch(false)}
                    >
                      {tr("取消", "Cancel")}
                    </button>
                  </div>
                </div>
              )}

              <div className="skills-tree-nav">
                <div
                  className={`skills-tree-node is-root${activeBranchFilter === "all" ? " is-active" : ""}`}
                >
                  <span className="skills-tree-twist is-leaf" aria-hidden="true" />
                  <button
                    type="button"
                    className="skills-tree-select"
                    onClick={() => setActiveBranchFilter("all")}
                  >
                    <Sparkles size={13} className="skills-tree-icon is-all" />
                    <span className="skills-tree-label">{tr("全部 Skills", "All Skills")}</span>
                  </button>
                  <div className="skills-tree-node-meta">
                    <span className="skills-tree-count">{branchCounts.all}</span>
                  </div>
                </div>

                {renderTreeBranchNodes("root", 0)}

                <div
                  className={`skills-tree-node is-uncategorized${activeBranchFilter === "uncategorized" ? " is-active" : ""}`}
                >
                  <span className="skills-tree-twist is-leaf" aria-hidden="true" />
                  <button
                    type="button"
                    className="skills-tree-select"
                    onClick={() => setActiveBranchFilter("uncategorized")}
                  >
                    <FolderOpen size={13} className="skills-tree-icon is-muted" />
                    <span className="skills-tree-label">{tr("未分组", "Uncategorized")}</span>
                  </button>
                  <div className="skills-tree-node-meta">
                    <span className="skills-tree-count">{branchCounts.uncategorized}</span>
                  </div>
                </div>
              </div>
            </aside>

            <div className="skills-matrix-pane">
              <div className="skills-matrix-topbar">
                <div className="skills-matrix-breadcrumb">
                  <strong>{activeBranchLabel}</strong>
                  <span className="skills-matrix-count">{filteredSkills.length}</span>
                  {protectedBranchIds.has(activeBranchFilter) && (
                    <span className="skills-redline-note">
                      <Lock size={11} />
                      {tr("红线保护 · 默认不导出", "Protected · Excluded from bulk export")}
                    </span>
                  )}
                </div>

                <div className="skills-matrix-tools">
                  <div className="skills-search-box">
                    <Search size={13} />
                    <input
                      type="search"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder={tr("搜索 Skill / 描述 / 附件…", "Search skills, format, files…")}
                      aria-label={tr("搜索 Skill", "Search skills")}
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        className="skills-search-clear"
                        aria-label={tr("清空搜索", "Clear search")}
                        onClick={() => setSearchQuery("")}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>

                  {filteredSkills.length > 0 && (
                    <button
                      type="button"
                      className="skills-ghost-btn"
                      onClick={() => {
                        const visibleSlugs = filteredSkills.map((s) => s.slug);
                        setSelectedSlugs(
                          allVisibleSelected
                            ? selectedSlugs.filter((s) => !visibleSlugs.includes(s))
                            : [...new Set([...selectedSlugs, ...visibleSlugs])],
                        );
                      }}
                    >
                      {allVisibleSelected
                        ? tr("取消全选", "Deselect View")
                        : tr("全选视图", "Select View")}
                    </button>
                  )}

                  {activeBranchFilter !== "all" &&
                    activeBranchFilter !== "uncategorized" &&
                    !protectedBranchIds.has(activeBranchFilter) &&
                    filteredSkills.length > 0 && (
                      <button
                        type="button"
                        className="skills-ghost-btn"
                        disabled={Boolean(busyKey)}
                        onClick={() => void runBundleExport(activeBranchFilter)}
                      >
                        <Share2 size={13} />
                        {tr("导出此分支", "Export Branch")}
                      </button>
                    )}
                </div>
              </div>

              {selectedSlugs.length > 0 && (
                <div className="skills-bulk-bar" data-testid="skills-bulk-bar">
                  <span className="skills-bulk-count">
                    {tr(`已选 ${selectedSlugs.length} 项`, `${selectedSlugs.length} selected`)}
                  </span>
                  <div className="skills-bulk-actions">
                    <ChoiceMenu
                      compact
                      className="skills-choice-pill"
                      icon={<FolderTree size={12} />}
                      label={tr("批量归类到分支", "Move selected to branch")}
                      value="__bulk_placeholder__"
                      options={[
                        {
                          value: "__bulk_placeholder__",
                          label: tr("批量归类分支…", "Move to branch…"),
                          disabled: true,
                        },
                        ...branchAssignOptions,
                      ]}
                      disabled={Boolean(busyKey)}
                      onChange={(val) => {
                        if (val === "__bulk_placeholder__") return;
                        void assignSkillsBranch(selectedSlugs, val);
                      }}
                    />
                    <button
                      type="button"
                      className="center-secondary skills-compact-btn"
                      disabled={Boolean(busyKey)}
                      onClick={() => void syncSelected(selectedSlugs)}
                    >
                      <ArrowRightLeft size={12} />
                      {tr("同步已选", "Sync selected")}
                    </button>
                    <button
                      type="button"
                      className="center-primary skills-compact-btn"
                      disabled={Boolean(busyKey)}
                      onClick={() => void runBundleExport()}
                    >
                      <Share2 size={12} />
                      {tr("导出分享", "Export")}
                    </button>
                    <button
                      type="button"
                      className="skills-ghost-btn"
                      onClick={() => setSelectedSlugs([])}
                    >
                      {tr("清空", "Clear")}
                    </button>
                  </div>
                </div>
              )}

              {loading && !scan ? (
                <div className="skills-empty-state" role="status">
                  <LoaderCircle size={18} className="is-spinning" />
                  <p>{tr("正在扫描各 Agent Skill 目录…", "Scanning agent skill directories…")}</p>
                </div>
              ) : !filteredSkills.length ? (
                <div className="skills-empty-state">
                  <FolderOpen size={20} />
                  <p>
                    {scan?.skills.length
                      ? searchQuery || statusFilter !== "all"
                        ? tr("没有匹配当前筛选条件的 Skill。", "No skills match the active search or status filter.")
                        : tr("当前分支下暂无 Skill，可在「全部 Skills」中将已有 Skill 归类到此分支。", "No skills assigned to this branch yet.")
                      : tr("该主机尚未发现自定义 Skill，可点击上方「导入技能包」「Git 安装」或「新建 / 转换」快速添加。", "No custom skills found on this host yet.")}
                  </p>
                  {(searchQuery || statusFilter !== "all" || activeBranchFilter !== "all") &&
                    Boolean(scan?.skills.length) && (
                      <button
                        type="button"
                        className="center-secondary skills-compact-btn"
                        onClick={() => {
                          setSearchQuery("");
                          setStatusFilter("all");
                          setActiveBranchFilter("all");
                        }}
                      >
                        {tr("重置筛选查看全部", "Reset filters")}
                      </button>
                    )}
                </div>
              ) : (
                <div className="skills-list">
                  {filteredSkills.map((skill) => {
                    const isOpen = inspectSlug === skill.slug;
                    const isSelected = selectedSlugs.includes(skill.slug);
                    const rawAssigned = skillTree?.assignments?.[skill.slug] || "";
                    const assignedBranch = branchById.has(rawAssigned) ? rawAssigned : "";
                    const assignedPath = assignedBranch ? branchBreadcrumb(assignedBranch) : "";
                    const rootCat = rootCategoryOfBranch(assignedBranch);
                    const isGuardrailSkill = protectedBranchIds.has(assignedBranch);
                    const canonicalEntry =
                      (skill.canonicalSourceTarget
                        ? skill.targets[skill.canonicalSourceTarget as SkillTarget]
                        : null) ||
                      skill.targets.agents ||
                      skill.targets.claude ||
                      skill.targets.codex ||
                      skill.targets.antigravity;
                    const canonicalSha = canonicalEntry?.sha256 || "";

                    return (
                      <div
                        key={skill.slug}
                        className={`skills-row-card${isSelected ? " is-selected" : ""}${isGuardrailSkill ? " is-guardrail-row" : ""}`}
                      >
                        <div className="skills-row-head">
                          <SkillCheckbox
                            checked={isSelected}
                            onToggle={() => toggleSelectedSlug(skill.slug)}
                            label={skill.slug}
                            title={tr("勾选用于批量操作或导出分享", "Select for bulk action or export")}
                          />
                          <div className="skills-row-title">
                            <strong className="skills-row-slug">{skill.slug}</strong>
                            {statusBadge(skill.status)}
                          </div>

                          <div className="skills-row-actions">
                            <ChoiceMenu
                              compact
                              className="skills-branch-choice"
                              icon={isGuardrailSkill ? <Lock size={12} /> : <FolderTree size={12} />}
                              label={tr("归类到技能树分支", "Assign to skill tree branch")}
                              value={assignedBranch}
                              options={branchAssignOptions}
                              disabled={Boolean(busyKey)}
                              onChange={(val) => void assignSkillsBranch([skill.slug], val)}
                            />
                            <button
                              type="button"
                              className="skills-row-btn"
                              aria-expanded={isOpen}
                              disabled={Boolean(busyKey)}
                              onClick={() => void openInspector(skill)}
                            >
                              {busyKey === `read:${skill.slug}` ? (
                                <LoaderCircle size={12} className="is-spinning" />
                              ) : (
                                <Wand2 size={12} />
                              )}
                              {isOpen ? tr("收起", "Close") : tr("查看 / 转换", "Inspect")}
                            </button>
                            <button
                              type="button"
                              className="skills-row-btn"
                              disabled={Boolean(busyKey)}
                              onClick={() => void syncSelected([skill.slug])}
                            >
                              {busyKey === `sync:${skill.slug}` ? (
                                <LoaderCircle size={12} className="is-spinning" />
                              ) : (
                                <ArrowRightLeft size={12} />
                              )}
                              {tr("全端同步", "Sync")}
                            </button>
                            <button
                              type="button"
                              className="skills-row-btn is-icon-only is-danger"
                              disabled={Boolean(busyKey)}
                              onClick={() => void removeSkill(skill.slug)}
                              title={tr("卸载 Skill", "Remove skill")}
                              aria-label={tr(`卸载 ${skill.slug}`, `Remove ${skill.slug}`)}
                            >
                              {busyKey === `remove:${skill.slug}` ? (
                                <LoaderCircle size={12} className="is-spinning" />
                              ) : (
                                <Trash2 size={12} />
                              )}
                            </button>
                          </div>
                        </div>

                        <div className="skills-row-body">
                          <div className="skills-row-subline">
                            <span className="skills-row-meta">
                              <span>{skill.detectedFormat}</span>
                              {skill.hasOpenAiYaml && <span>openai.yaml</span>}
                              {skill.extraFiles.length > 0 && (
                                <span title={skill.extraFiles.join(", ")}>
                                  +{skill.extraFiles.length} {tr("附件", "files")}
                                </span>
                              )}
                            </span>
                            {assignedBranch && (
                              <button
                                type="button"
                                className={`skills-branch-crumb is-${rootCat}`}
                                onClick={() => setActiveBranchFilter(assignedBranch)}
                                title={tr(`点击筛选分支：${assignedPath}`, `Filter branch: ${assignedPath}`)}
                              >
                                {isGuardrailSkill ? <Lock size={10} /> : <FolderTree size={11} />}
                                <span>{assignedPath}</span>
                              </button>
                            )}
                          </div>
                          {skill.description && <p className="skills-row-desc">{skill.description}</p>}

                          <div className="skills-agent-matrix">
                            {TARGET_META.map((t) => {
                              const entry = skill.targets[t.id];
                              const isPresent = Boolean(entry?.present);
                              const isDiverged =
                                isPresent &&
                                skill.status === "diverged" &&
                                Boolean(canonicalSha && entry?.sha256 && entry.sha256 !== canonicalSha);
                              const stateLabel = isDiverged
                                ? tr("版本不一致", "diverged")
                                : isPresent
                                  ? tr("已安装", "installed")
                                  : tr("未安装", "Not installed");

                              return (
                                <span
                                  key={t.id}
                                  className={`skills-agent-cell ${
                                    isDiverged ? "is-diverged" : isPresent ? "is-present" : "is-missing"
                                  }`}
                                  title={
                                    isPresent
                                      ? `${entry?.path || t.pathHint}${entry?.sha256 ? `\nSHA-256: ${entry.sha256.slice(0, 12)}` : ""}${entry?.isSymlink ? `\nSymlink → ${entry.symlinkTarget}` : ""}`
                                      : `${t.pathHint} (${stateLabel})`
                                  }
                                >
                                  <SkillTargetIcon target={t.id} size={13} />
                                  <span>{tr(t.shortZh, t.shortEn)}</span>
                                  <span className="skills-sr-only">{stateLabel}</span>
                                  {isDiverged ? (
                                    <AlertTriangle size={11} className="skills-cell-state" aria-hidden="true" />
                                  ) : isPresent ? (
                                    <Check size={11} strokeWidth={2.5} className="skills-cell-state" aria-hidden="true" />
                                  ) : null}
                                  {entry?.isSymlink ? <Link2 size={10} aria-hidden="true" /> : null}
                                  {t.id === "codex" && entry?.hasOpenAiYaml ? (
                                    <em className="skills-micro-tag">yaml</em>
                                  ) : null}
                                  {entry?.isLegacyCommand ? (
                                    <em className="skills-micro-tag is-warn">cmd</em>
                                  ) : null}
                                </span>
                              );
                            })}
                            {skill.targets.geminiLegacy?.present && (
                              <span className="skills-agent-cell is-legacy" title={skill.targets.geminiLegacy.path}>
                                <SkillTargetIcon target="geminiLegacy" size={11} />
                                <span>~/.gemini/skills</span>
                                <em className="skills-micro-tag is-warn">{tr("旧", "legacy")}</em>
                              </span>
                            )}
                          </div>

                          {skill.diagnostics.length > 0 && (
                            <div className="skills-diag-inline">
                              {skill.diagnostics.map((d, idx) => (
                                <span key={idx} className={`skills-diag is-${d.level}`}>
                                  {d.message}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        {isOpen && (
                          <div className="skills-inspector">
                            <div className="settings-inline-row">
                              <div className="settings-field" style={{ flex: "0 1 250px" }}>
                                <ChoiceMenu
                                  fieldLabel={tr("目标格式转换预览", "Convert to target format")}
                                  label={tr("目标格式转换预览", "Convert to target format")}
                                  value={inspectFormat}
                                  options={formatOptions}
                                  onChange={(val) => setInspectFormat(val as ConvertibleSkillFormat)}
                                />
                              </div>
                              <button
                                type="button"
                                className="center-secondary"
                                disabled={Boolean(busyKey)}
                                onClick={() =>
                                  void previewConvert(
                                    inspectContent,
                                    inspectFormat,
                                    skill.slug,
                                    "SKILL.md",
                                    inspectSourceFormat,
                                    setInspectPreview,
                                    `conv:${skill.slug}`,
                                  )
                                }
                              >
                                <Wand2 size={13} />
                                {tr("执行格式转换预览", "Preview Format Conversion")}
                              </button>
                              <button
                                type="button"
                                className="center-primary"
                                disabled={Boolean(busyKey)}
                                onClick={() => void saveInspectedSkill()}
                              >
                                {busyKey === `save:${skill.slug}` ? (
                                  <LoaderCircle size={13} className="is-spinning" />
                                ) : (
                                  <Check size={13} />
                                )}
                                {tr("保存并同步到选中 Agent", "Save & Sync")}
                              </button>
                            </div>
                            <textarea
                              rows={10}
                              className="skills-code-editor"
                              value={inspectContent}
                              onChange={(e) => {
                                setInspectContent(e.target.value);
                                setInspectPreview(null);
                              }}
                            />
                            {inspectPreview && (
                              <div className="skills-preview-box">
                                <div className="skills-preview-head">
                                  <strong>
                                    {tr("转换结果预览", "Converted Output")} ({inspectPreview.sourceFormat} → {inspectPreview.targetFormat})
                                  </strong>
                                </div>
                                <pre className="skills-preview-pre">{inspectPreview.skillMd}</pre>
                                {inspectPreview.extraFiles["agents/openai.yaml"] && (
                                  <>
                                    <small>agents/openai.yaml</small>
                                    <pre className="skills-preview-pre">
                                      {inspectPreview.extraFiles["agents/openai.yaml"]}
                                    </pre>
                                  </>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {otherReachableHosts.length > 0 && scan && scan.skills.length > 0 && (
        <div className="settings-card">
          <div className="settings-card-head">
            <div>
              <h3>
                <Send size={15} />
                {tr("跨主机分发 Skills", "Cross-Host Skill Distribution")}
              </h3>
              <p>
                {tr(
                  `将 ${hostLabel(activeHost)} 上的全部或已勾选 Skill（含 references/、scripts/ 附件）自动转换并同步到其他在线服务器。`,
                  `Distribute skills (including companion references/ and scripts/) from ${hostLabel(activeHost)} to other online hosts.`,
                )}
              </p>
            </div>
          </div>
          <div className="skills-target-group">
            {otherReachableHosts.map((h) => (
              <SkillTogglePill
                key={h.alias}
                checked={crossTargetHosts.includes(h.alias)}
                onToggle={() => toggleCrossHost(h.alias)}
              >
                {hostLabel(h.alias)}
              </SkillTogglePill>
            ))}
          </div>
          <div className="trusted-devices-footer">
            <button
              type="button"
              className="center-primary"
              disabled={!crossTargetHosts.length || Boolean(busyKey)}
              onClick={() =>
                void syncSelected(
                  selectedSlugs.length > 0
                    ? selectedSlugs
                    : scan.skills.map((s) => s.slug),
                  crossTargetHosts,
                )
              }
            >
              <Send size={14} />
              {selectedSlugs.length > 0
                ? tr(
                    `同步已勾选 ${selectedSlugs.length} 个 Skill 到所选 ${crossTargetHosts.length} 台主机`,
                    `Sync ${selectedSlugs.length} selected skill(s) to ${crossTargetHosts.length} host(s)`,
                  )
                : tr(
                    `同步全部 ${scan.skills.length} 个 Skill 到所选 ${crossTargetHosts.length} 台主机`,
                    `Sync all ${scan.skills.length} skill(s) to ${crossTargetHosts.length} host(s)`,
                  )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
