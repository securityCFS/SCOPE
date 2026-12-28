"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  Check,
  Download,
  FileCode2,
  GitBranch,
  Link2,
  LoaderCircle,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  Wand2,
} from "lucide-react";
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

const TARGET_META: Array<{ id: SkillTarget; labelZh: string; labelEn: string; pathHint: string }> = [
  { id: "agents", labelZh: "标准库 (.agents)", labelEn: "Canonical (.agents)", pathHint: "~/.agents/skills" },
  { id: "claude", labelZh: "Claude Code", labelEn: "Claude Code", pathHint: "~/.claude/skills" },
  { id: "codex", labelZh: "Codex", labelEn: "Codex", pathHint: "~/.codex/skills" },
  { id: "antigravity", labelZh: "Antigravity", labelEn: "Antigravity", pathHint: "~/.gemini/config/skills" },
];

export function SkillsSettingsTab({ hosts }: { hosts: Host[] }) {
  const { tr } = useLocale();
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

  const [scan, setScan] = useState<ScanResponse | null>(null);
  const [loadedHost, setLoadedHost] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const loading = refreshing || loadedHost !== activeHost;
  const [busyKey, setBusyKey] = useState("");
  const [notice, setNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);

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

  // Inspector / editor / converter modal-free inline panel
  const [inspectSlug, setInspectSlug] = useState<string | null>(null);
  const [inspectContent, setInspectContent] = useState("");
  const [inspectExtras, setInspectExtras] = useState<Record<string, string>>({});
  const [inspectFormat, setInspectFormat] = useState<ConvertibleSkillFormat>("canonical");
  const [inspectSourceFormat, setInspectSourceFormat] = useState("auto");
  const [inspectPreview, setInspectPreview] = useState<ConvertPreview | null>(null);

  // Installer panel
  const [installerTab, setInstallerTab] = useState<"none" | "git" | "paste">("none");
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

  const loadHostSkills = useCallback(async (hostAlias: string) => {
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
      setScan(data);
    } catch (error) {
      setScan(null);
      setNotice({ kind: "error", text: (error as Error).message });
    } finally {
      setLoadedHost(hostAlias);
      setRefreshing(false);
    }
  }, [tr]);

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
        setScan(data);
        setNotice(null);
      })
      .catch((error) => {
        if (cancelled || controller.signal.aborted) return;
        setScan(null);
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

  function statusBadge(status: SkillMatrixRow["status"]) {
    if (status === "synced") {
      return <span className="settings-badge ok">{tr("已全端同步", "Synced")}</span>;
    }
    if (status === "legacy_drift") {
      return <span className="settings-badge warn">{tr("旧路径待迁移", "Legacy path")}</span>;
    }
    if (status === "diverged") {
      return <span className="settings-badge warn">{tr("版本不一致", "Diverged")}</span>;
    }
    return <span className="settings-badge">{tr("部分安装", "Partial")}</span>;
  }

  const otherReachableHosts = selectableHosts.filter(
    (h) => h.alias !== activeHost && h.reachable,
  );

  return (
    <div className="settings-hub-body" data-testid="skills-settings-tab">
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <h2>
              <Sparkles size={16} />
              {tr("Skills 统一整理、格式转换与跨端同步", "Unified Skills Manager, Converter & Sync")}
            </h2>
            <p>
              {tr(
                "一站式扫描、安装、转换并同步 Claude Code、Codex、Antigravity 与标准库（~/.agents/skills）中的全部 Skill；支持 Cursor .mdc / Claude 旧命令 / 原生 Markdown 自动互转、Codex agents/openai.yaml 生成及跨主机分发。",
                "Scan, install, convert, and sync Skills across Claude Code, Codex, Antigravity, and canonical ~/.agents/skills. Supports Cursor .mdc, Claude commands, Markdown conversion, Codex agents/openai.yaml generation, and cross-host distribution.",
              )}
            </p>
          </div>
          <div className="trusted-devices-head-actions">
            <button
              type="button"
              className="center-secondary"
              onClick={() => setInstallerTab(installerTab === "git" ? "none" : "git")}
            >
              <GitBranch size={14} />
              {tr("Git 安装", "Install from Git")}
            </button>
            <button
              type="button"
              className="center-secondary"
              onClick={() => setInstallerTab(installerTab === "paste" ? "none" : "paste")}
            >
              <Plus size={14} />
              {tr("新建 / 格式转换", "New / Convert")}
            </button>
            <button
              type="button"
              className="center-secondary"
              disabled={loading}
              onClick={() => void loadHostSkills(activeHost)}
            >
              <RefreshCw size={14} className={loading ? "is-spinning" : ""} />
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
              onClick={() => {
                setSelectedHost(h.alias);
                setInspectSlug(null);
                setInspectPreview(null);
              }}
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

        <div className="skills-toolbar">
          <div className="skills-target-group">
            <span className="skills-toolbar-label">{tr("同步目标 Agent：", "Target Agents:")}</span>
            {TARGET_META.map((t) => (
              <label key={t.id} className="skills-check-pill" title={t.pathHint}>
                <input
                  type="checkbox"
                  checked={syncTargets.includes(t.id)}
                  onChange={() => toggleTarget(t.id)}
                />
                <span>{tr(t.labelZh, t.labelEn)}</span>
              </label>
            ))}
          </div>
          <div className="skills-option-group">
            <label className="skills-check-pill" title={tr("写入各端时自动按目标格式规范 Frontmatter", "Auto-convert frontmatter per target agent")}>
              <input
                type="checkbox"
                checked={autoConvert}
                onChange={(e) => setAutoConvert(e.target.checked)}
              />
              <span>{tr("自动转换格式", "Auto-convert")}</span>
            </label>
            <label className="skills-check-pill" title={tr("为 Codex 自动生成 agents/openai.yaml 元数据", "Generate agents/openai.yaml for Codex")}>
              <input
                type="checkbox"
                checked={includeOpenAiYaml}
                onChange={(e) => setIncludeOpenAiYaml(e.target.checked)}
              />
              <span>{tr("生成 openai.yaml", "Generate openai.yaml")}</span>
            </label>
            <label className="skills-check-pill" title={tr("同步后自动清理旧目录 ~/.gemini/skills/", "Clean legacy ~/.gemini/skills/ after migrating to ~/.gemini/config/skills/")}>
              <input
                type="checkbox"
                checked={migrateLegacyGemini}
                onChange={(e) => setMigrateLegacyGemini(e.target.checked)}
              />
              <span>{tr("迁移旧 Gemini 路径", "Migrate legacy Gemini")}</span>
            </label>
            <label className="skills-select-inline">
              <span>{tr("写入方式", "Mode")}</span>
              <select
                value={syncMode}
                onChange={(e) => setSyncMode(e.target.value === "symlink" ? "symlink" : "copy")}
              >
                <option value="copy">{tr("独立副本（跨格式兼容）", "Copy (per-agent format)")}</option>
                <option value="symlink">{tr("软链优先（Linux/macOS）", "Symlink (POSIX)")}</option>
              </select>
            </label>
          </div>
        </div>

        {scan && (
          <div className="skills-summary-bar">
            <div className="skills-summary-badges">
              <span className="settings-badge">
                {tr(`共 ${scan.summary.total} 个 Skill`, `${scan.summary.total} skills`)}
              </span>
              <span className="settings-badge ok">
                {tr(`已全端同步 ${scan.summary.synced}`, `${scan.summary.synced} synced`)}
              </span>
              {scan.summary.partial > 0 && (
                <span className="settings-badge">
                  {tr(`部分安装 ${scan.summary.partial}`, `${scan.summary.partial} partial`)}
                </span>
              )}
              {scan.summary.diverged > 0 && (
                <span className="settings-badge warn">
                  {tr(`内容差异 ${scan.summary.diverged}`, `${scan.summary.diverged} diverged`)}
                </span>
              )}
              {scan.summary.legacyDrift > 0 && (
                <span className="settings-badge warn">
                  {tr(`旧路径 ${scan.summary.legacyDrift}`, `${scan.summary.legacyDrift} legacy`)}
                </span>
              )}
            </div>
            <button
              type="button"
              className="center-primary"
              disabled={!scan.skills.length || Boolean(busyKey) || !activeHostInfo?.reachable}
              onClick={() => void syncSelected(scan.skills.map((s) => s.slug))}
            >
              {busyKey === "sync:all" ? (
                <LoaderCircle size={14} className="is-spinning" />
              ) : (
                <ArrowRightLeft size={14} />
              )}
              {tr("一键整理并同步全部 Skill", "Reconcile & Sync All")}
            </button>
          </div>
        )}
      </div>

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
          </div>
          <div className="settings-inline-row">
            <label>
              {tr("Git 仓库地址", "Git Repository URL")}
              <input
                value={gitUrl}
                onChange={(e) => setGitUrl(e.target.value)}
                placeholder="https://github.com/owner/repo 或 owner/repo"
              />
            </label>
            <label style={{ maxWidth: 160 }}>
              {tr("分支（可选）", "Branch (optional)")}
              <input
                value={gitBranch}
                onChange={(e) => setGitBranch(e.target.value)}
                placeholder="main"
              />
            </label>
            <label style={{ maxWidth: 220 }}>
              {tr("子目录（可选）", "Subpath (optional)")}
              <input
                value={gitSubpath}
                onChange={(e) => setGitSubpath(e.target.value)}
                placeholder="skills/"
              />
            </label>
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
            <div className="skills-list">
              {gitDiscovered.map((item) => {
                const checked = gitSelectedSlugs.includes(item.slug);
                return (
                  <label key={item.slug} className="skills-discovered-row">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setGitSelectedSlugs((prev) =>
                          checked ? prev.filter((s) => s !== item.slug) : [...prev, item.slug],
                        )
                      }
                    />
                    <div className="skills-row-main">
                      <strong>{item.slug}</strong>
                      <span className="settings-badge">{item.detectedFormat}</span>
                      <small>{item.filename}</small>
                      <p>{item.description}</p>
                    </div>
                  </label>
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
          </div>
          <div className="settings-inline-row">
            <label style={{ maxWidth: 220 }}>
              {tr("Skill 标识 (slug，可选)", "Skill slug (optional)")}
              <input
                value={pasteSlug}
                onChange={(e) => setPasteSlug(e.target.value)}
                placeholder="my-workflow-skill"
              />
            </label>
            <label style={{ maxWidth: 200 }}>
              {tr("源文件名提示", "Source filename hint")}
              <input
                value={pasteFilename}
                onChange={(e) => setPasteFilename(e.target.value)}
                placeholder="SKILL.md / rule.mdc"
              />
            </label>
            <label style={{ maxWidth: 220 }}>
              {tr("预览转换目标格式", "Preview target format")}
              <select
                value={pasteTargetFormat}
                onChange={(e) =>
                  setPasteTargetFormat(e.target.value as ConvertibleSkillFormat)
                }
              >
                <option value="canonical">{tr("标准 Open Agent Skill", "Canonical Open Agent Skill")}</option>
                <option value="claude">Claude Code Skill</option>
                <option value="codex">{tr("Codex Skill (+ openai.yaml)", "Codex Skill (+ openai.yaml)")}</option>
                <option value="antigravity">Antigravity (AGY) Skill</option>
              </select>
            </label>
          </div>
          <label>
            {tr("源 Skill / 规则文本", "Source Skill / Rule Content")}
            <textarea
              rows={8}
              className="skills-code-editor"
              value={pasteContent}
              onChange={(e) => setPasteContent(e.target.value)}
              placeholder={"---\nname: my-skill\ndescription: When to trigger this skill...\n---\n\n# Instructions\n..."}
            />
          </label>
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
              {tr(`安装到 ${hostLabel(activeHost)} 所选 Agent`, `Install to Selected Agents`)}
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

      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <h3>
              <FileCode2 size={15} />
              {tr(`${hostLabel(activeHost)} 已安装 Skills 矩阵`, `Installed Skills Matrix (${hostLabel(activeHost)})`)}
            </h3>
            {scan?.roots && (
              <p>
                {tr(
                  `扫描目录：.agents (${scan.roots.agents}) · Claude (${scan.roots.claude}) · Codex (${scan.roots.codex}) · Antigravity (${scan.roots.antigravity})`,
                  `Roots: .agents (${scan.roots.agents}) · Claude (${scan.roots.claude}) · Codex (${scan.roots.codex}) · Antigravity (${scan.roots.antigravity})`,
                )}
              </p>
            )}
          </div>
        </div>

        {loading && !scan ? (
          <p className="trusted-devices-empty">
            <LoaderCircle size={14} className="is-spinning" /> {tr("正在扫描各 Agent Skill 目录…", "Scanning agent skill directories…")}
          </p>
        ) : !scan?.skills.length ? (
          <p className="trusted-devices-empty">
            {tr("该主机尚未发现自定义 Skill，可点击上方「Git 安装」或「新建 / 格式转换」快速添加。", "No custom skills found on this host yet.")}
          </p>
        ) : (
          <div className="skills-list">
            {scan.skills.map((skill) => {
              const isOpen = inspectSlug === skill.slug;
              return (
                <div key={skill.slug} className="skills-row-card">
                  <div className="skills-row-top">
                    <div className="skills-row-main">
                      <div className="skills-row-title">
                        <strong>{skill.slug}</strong>
                        {statusBadge(skill.status)}
                        <span className="settings-badge">{skill.detectedFormat}</span>
                        {skill.hasOpenAiYaml && (
                          <span className="settings-badge ok">openai.yaml</span>
                        )}
                        {skill.extraFiles.length > 0 && (
                          <span className="settings-badge">
                            +{skill.extraFiles.length} {tr("附件", "files")}
                          </span>
                        )}
                      </div>
                      {skill.description && <p className="skills-row-desc">{skill.description}</p>}
                      <div className="skills-target-pills">
                        {TARGET_META.map((t) => {
                          const entry = skill.targets[t.id];
                          return (
                            <span
                              key={t.id}
                              className={`skills-target-chip ${entry?.present ? "is-present" : "is-missing"}`}
                              title={entry?.path || t.pathHint}
                            >
                              {entry?.present ? <Check size={11} /> : null}
                              {entry?.isSymlink ? <Link2 size={11} /> : null}
                              <span>{t.id}</span>
                              {entry?.isLegacyCommand ? <em>(cmd)</em> : null}
                            </span>
                          );
                        })}
                        {skill.targets.geminiLegacy?.present && (
                          <span className="skills-target-chip is-legacy" title={skill.targets.geminiLegacy.path}>
                            ~/.gemini/skills ({tr("旧", "legacy")})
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
                    <div className="trusted-device-actions">
                      <button
                        type="button"
                        className="center-secondary"
                        disabled={Boolean(busyKey)}
                        onClick={() => void openInspector(skill)}
                      >
                        {busyKey === `read:${skill.slug}` ? (
                          <LoaderCircle size={13} className="is-spinning" />
                        ) : (
                          <Wand2 size={13} />
                        )}
                        {isOpen ? tr("收起", "Close") : tr("查看 / 转换", "Inspect / Convert")}
                      </button>
                      <button
                        type="button"
                        className="center-secondary"
                        disabled={Boolean(busyKey)}
                        onClick={() => void syncSelected([skill.slug])}
                      >
                        {busyKey === `sync:${skill.slug}` ? (
                          <LoaderCircle size={13} className="is-spinning" />
                        ) : (
                          <ArrowRightLeft size={13} />
                        )}
                        {tr("全端同步", "Sync")}
                      </button>
                      <button
                        type="button"
                        className="center-secondary"
                        disabled={Boolean(busyKey)}
                        onClick={() => void removeSkill(skill.slug)}
                        title={tr("卸载 Skill", "Remove skill")}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  {isOpen && (
                    <div className="skills-inspector">
                      <div className="settings-inline-row">
                        <label style={{ maxWidth: 260 }}>
                          {tr("目标格式转换预览", "Convert to target format")}
                          <select
                            value={inspectFormat}
                            onChange={(e) =>
                              setInspectFormat(e.target.value as ConvertibleSkillFormat)
                            }
                          >
                            <option value="canonical">{tr("标准 Open Agent Skill", "Canonical")}</option>
                            <option value="claude">Claude Code Skill</option>
                            <option value="codex">{tr("Codex (+ agents/openai.yaml)", "Codex (+ openai.yaml)")}</option>
                            <option value="antigravity">Antigravity (AGY)</option>
                          </select>
                        </label>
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
                  `将 ${hostLabel(activeHost)} 上的全部 Skill（含 references/、scripts/ 附件）自动转换并同步到其他在线服务器。`,
                  `Distribute skills (including companion references/ and scripts/) from ${hostLabel(activeHost)} to other online hosts.`,
                )}
              </p>
            </div>
          </div>
          <div className="skills-target-group">
            {otherReachableHosts.map((h) => (
              <label key={h.alias} className="skills-check-pill">
                <input
                  type="checkbox"
                  checked={crossTargetHosts.includes(h.alias)}
                  onChange={() => toggleCrossHost(h.alias)}
                />
                <span>{hostLabel(h.alias)}</span>
              </label>
            ))}
          </div>
          <div className="trusted-devices-footer">
            <button
              type="button"
              className="center-primary"
              disabled={!crossTargetHosts.length || Boolean(busyKey)}
              onClick={() =>
                void syncSelected(
                  scan.skills.map((s) => s.slug),
                  crossTargetHosts,
                )
              }
            >
              <Send size={14} />
              {tr(
                `同步全部 ${scan.skills.length} 个 Skill 到所选 ${crossTargetHosts.length} 台主机`,
                `Sync ${scan.skills.length} skill(s) to ${crossTargetHosts.length} host(s)`,
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
