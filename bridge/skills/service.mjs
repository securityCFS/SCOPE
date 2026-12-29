import { LOCAL_HOST } from "../../lib/execution-host.js";
import {
  SKILL_TARGETS,
  buildSkillSyncMatrix,
  convertSkillDocument,
  normalizeSkillSlug,
  parseSkillDocument,
} from "../../lib/skill-formats.js";
import { runLocalPython } from "../local/python-probe.mjs";
import { shellQuote } from "../transport/ssh-command.mjs";
import {
  DEFAULT_SKILL_TREE_BRANCHES,
  analyzeBundleImport,
  buildSkillBundle,
  collectDescendantBranchIds,
  defaultSkillTreePath,
  deriveBranchId,
  encodeSkillShareCode,
  isScriptRelPath,
  normalizeBranchId,
  readSkillTree,
  resolveSkillBundleInput,
  withSkillTreeLock,
  writeSkillTree,
} from "./tree-bundle.mjs";

const VALID_TARGETS = new Set([...SKILL_TARGETS, "geminiLegacy"]);
const MAX_SKILL_FILE_BYTES = 128_000;
const MAX_TOTAL_BUNDLE_BYTES = 240_000;

export const SKILLS_PROBE_PY = String.raw`
import base64, hashlib, json, os, re, shutil, subprocess, sys, tempfile
from datetime import datetime, timezone
from pathlib import Path

cfg = json.loads(base64.urlsafe_b64decode(sys.argv[1] + "==="))
op = str(cfg.get("op") or "").strip()
home = Path.home()

ROOTS = {
    "agents": home / ".agents" / "skills",
    "claude": home / ".claude" / "skills",
    "codex": home / ".codex" / "skills",
    "antigravity": home / ".gemini" / "config" / "skills",
    "geminiLegacy": home / ".gemini" / "skills",
}
CLAUDE_COMMANDS_DIR = home / ".claude" / "commands"
IGNORED_NAMES = {".system", ".trash", ".git", "__pycache__", "node_modules"}
SAFE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")

def iso_mtime(path):
    try:
        return datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc).isoformat()
    except OSError:
        return None

def safe_rel_files(skill_dir, max_files=40):
    found = []
    try:
        for root, dirs, files in os.walk(skill_dir):
            dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d not in IGNORED_NAMES)
            for fn in sorted(files):
                if fn.startswith("."):
                    continue
                full = Path(root) / fn
                rel = full.relative_to(skill_dir).as_posix()
                if rel == "SKILL.md":
                    continue
                found.append(rel)
                if len(found) >= max_files:
                    return found
    except OSError:
        pass
    return found

def read_text_bounded(path, limit=65536):
    try:
        data = path.read_bytes()
        if b"\x00" in data[:1024]:
            return None
        return data[:limit].decode("utf-8", errors="replace")
    except OSError:
        return None

def scan_target(target_name, root_dir):
    items = []
    if root_dir.is_dir():
        for entry in sorted(root_dir.iterdir(), key=lambda p: p.name.lower()):
            name = entry.name
            if name.startswith(".") or name in IGNORED_NAMES:
                continue
            is_link = entry.is_symlink()
            link_target = ""
            if is_link:
                try:
                    link_target = os.readlink(entry)
                except OSError:
                    link_target = ""
            if not entry.is_dir():
                continue
            skill_md = entry / "SKILL.md"
            if not skill_md.is_file():
                continue
            try:
                raw = skill_md.read_bytes()
            except OSError:
                continue
            sha = hashlib.sha256(raw).hexdigest()
            head = raw[:16384].decode("utf-8", errors="replace")
            extra = safe_rel_files(entry)
            items.append({
                "slug": name,
                "path": str(entry),
                "isSymlink": is_link,
                "symlinkTarget": link_target,
                "sha256": sha,
                "sizeBytes": len(raw),
                "updatedAt": iso_mtime(skill_md),
                "hasOpenAiYaml": "agents/openai.yaml" in extra,
                "extraFiles": extra,
                "skillMdHead": head,
                "isLegacyCommand": False,
            })
    if target_name == "claude" and CLAUDE_COMMANDS_DIR.is_dir():
        seen = {item["slug"].lower() for item in items}
        for entry in sorted(CLAUDE_COMMANDS_DIR.iterdir(), key=lambda p: p.name.lower()):
            if not entry.is_file() or not entry.name.lower().endswith(".md") or entry.name.startswith("."):
                continue
            slug = entry.stem.lower()
            if slug in seen:
                continue
            try:
                raw = entry.read_bytes()
            except OSError:
                continue
            items.append({
                "slug": slug,
                "path": str(entry),
                "isSymlink": entry.is_symlink(),
                "symlinkTarget": os.readlink(entry) if entry.is_symlink() else "",
                "sha256": hashlib.sha256(raw).hexdigest(),
                "sizeBytes": len(raw),
                "updatedAt": iso_mtime(entry),
                "hasOpenAiYaml": False,
                "extraFiles": [],
                "skillMdHead": raw[:16384].decode("utf-8", errors="replace"),
                "isLegacyCommand": True,
            })
    return items

def safe_skill_dir(root_dir, slug):
    if not SAFE_SLUG_RE.match(slug):
        raise ValueError(f"Invalid skill slug: {slug}")
    root_resolved = root_dir.resolve()
    target_dir = (root_resolved / slug).resolve()
    if target_dir.parent != root_resolved:
        raise ValueError("Path escapes skill root")
    return target_dir

def safe_write_files(target_dir, files_map):
    target_dir.mkdir(parents=True, exist_ok=True)
    base_resolved = target_dir.resolve()
    written = []
    for rel, content in files_map.items():
        clean_rel = str(rel or "").replace("\\", "/").lstrip("/")
        if not clean_rel or ".." in clean_rel.split("/"):
            raise ValueError(f"Unsafe relative file path: {rel}")
        dest = (base_resolved / clean_rel).resolve()
        if base_resolved not in dest.parents:
            raise ValueError(f"Path escapes skill directory: {rel}")
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(f".{dest.name}.scope-tmp-{os.getpid()}")
        tmp.write_text(str(content), encoding="utf-8")
        try:
            os.chmod(tmp, 0o644)
        except OSError:
            pass
        os.replace(tmp, dest)
        written.append(clean_rel)
    return written

def remove_path_safely(p):
    is_junc = hasattr(os.path, "isjunction") and os.path.isjunction(str(p))
    if p.is_symlink() or p.is_file():
        p.unlink()
        return True
    if is_junc:
        os.rmdir(p)
        return True
    if p.is_dir():
        shutil.rmtree(p)
        return True
    return False

if op == "scan":
    targets = {name: scan_target(name, root) for name, root in ROOTS.items()}
    print(json.dumps({
        "ok": True,
        "platform": sys.platform,
        "home": str(home),
        "roots": {k: str(v) for k, v in ROOTS.items()},
        "targets": targets,
    }, ensure_ascii=False))
    sys.exit(0)

if op == "read":
    slug = str(cfg.get("slug") or "").strip().lower()
    req_target = str(cfg.get("target") or "").strip()
    if not SAFE_SLUG_RE.match(slug):
        raise ValueError("Invalid skill slug")
    order = [req_target] if req_target in ROOTS else ["agents", "claude", "codex", "antigravity", "geminiLegacy"]
    chosen_target = ""
    chosen_dir = None
    legacy_cmd_file = None
    for t in order:
        cand = ROOTS[t] / slug
        if (cand / "SKILL.md").is_file():
            chosen_target = t
            chosen_dir = cand
            break
        if t == "claude" and (CLAUDE_COMMANDS_DIR / f"{slug}.md").is_file():
            chosen_target = "claude"
            legacy_cmd_file = CLAUDE_COMMANDS_DIR / f"{slug}.md"
            break
    if chosen_dir is None and legacy_cmd_file is None:
        raise ValueError(f"Skill not found: {slug}")
    if legacy_cmd_file is not None:
        raw_md = read_text_bounded(legacy_cmd_file, 131072) or ""
        print(json.dumps({
            "ok": True,
            "slug": slug,
            "target": chosen_target,
            "path": str(legacy_cmd_file),
            "isLegacyCommand": True,
            "skillMd": raw_md,
            "extraFiles": {},
            "skippedFiles": [],
        }, ensure_ascii=False))
        sys.exit(0)
    skill_md = read_text_bounded(chosen_dir / "SKILL.md", 131072) or ""
    extra_map = {}
    skipped = []
    total_bytes = len(skill_md.encode("utf-8"))
    for rel in safe_rel_files(chosen_dir, max_files=40):
        fp = chosen_dir / rel
        try:
            sz = fp.stat().st_size
        except OSError:
            continue
        if sz > 65536 or total_bytes + sz > 240000:
            skipped.append(rel)
            continue
        txt = read_text_bounded(fp, 65536)
        if txt is None:
            skipped.append(rel)
            continue
        extra_map[rel] = txt
        total_bytes += sz
    print(json.dumps({
        "ok": True,
        "slug": slug,
        "target": chosen_target,
        "path": str(chosen_dir),
        "isLegacyCommand": False,
        "skillMd": skill_md,
        "extraFiles": extra_map,
        "skippedFiles": skipped,
    }, ensure_ascii=False))
    sys.exit(0)

if op == "write_bundle":
    slug = str(cfg.get("slug") or "").strip().lower()
    if not SAFE_SLUG_RE.match(slug):
        raise ValueError("Invalid skill slug")
    per_target = cfg.get("perTarget") or {}
    mode = str(cfg.get("mode") or "copy").strip().lower()
    overwrite = bool(cfg.get("overwrite", True))
    remove_legacy_gemini = bool(cfg.get("removeLegacyGemini", False))
    results = {}

    canonical_dir = None
    if "agents" in per_target:
        ROOTS["agents"].mkdir(parents=True, exist_ok=True)
        cdir = safe_skill_dir(ROOTS["agents"], slug)
        if cdir.exists() or cdir.is_symlink():
            if not overwrite:
                raise ValueError(f"Skill already exists in agents: {slug}")
            remove_path_safely(cdir)
        written = safe_write_files(cdir, per_target["agents"])
        canonical_dir = cdir
        results["agents"] = {"ok": True, "mode": "copy", "path": str(cdir), "files": written}

    for tname, files_map in per_target.items():
        if tname == "agents":
            continue
        if tname not in ROOTS:
            continue
        ROOTS[tname].mkdir(parents=True, exist_ok=True)
        tdir = safe_skill_dir(ROOTS[tname], slug)
        if tdir.exists() or tdir.is_symlink():
            if not overwrite:
                raise ValueError(f"Skill already exists in {tname}: {slug}")
            remove_path_safely(tdir)
        can_symlink = (
            mode == "symlink"
            and os.name != "nt"
            and canonical_dir is not None
            and files_map == per_target.get("agents")
        )
        if can_symlink:
            rel_target = os.path.relpath(canonical_dir, tdir.parent)
            os.symlink(rel_target, tdir)
            results[tname] = {"ok": True, "mode": "symlink", "path": str(tdir), "symlinkTarget": rel_target}
        else:
            written = safe_write_files(tdir, files_map)
            results[tname] = {"ok": True, "mode": "copy", "path": str(tdir), "files": written}

    removed_legacy = False
    if remove_legacy_gemini:
        leg = ROOTS["geminiLegacy"] / slug
        if leg.exists() or leg.is_symlink():
            removed_legacy = remove_path_safely(leg)

    print(json.dumps({
        "ok": True,
        "slug": slug,
        "results": results,
        "removedLegacyGemini": removed_legacy,
    }, ensure_ascii=False))
    sys.exit(0)

if op == "remove":
    slug = str(cfg.get("slug") or "").strip().lower()
    if not SAFE_SLUG_RE.match(slug):
        raise ValueError("Invalid skill slug")
    targets = cfg.get("targets") or []
    removed = []
    for tname in targets:
        if tname not in ROOTS:
            continue
        tdir = ROOTS[tname] / slug
        if tdir.exists() or tdir.is_symlink():
            if remove_path_safely(tdir):
                removed.append({"target": tname, "path": str(tdir)})
        if tname == "claude":
            cmd_file = CLAUDE_COMMANDS_DIR / f"{slug}.md"
            if cmd_file.exists() or cmd_file.is_symlink():
                if remove_path_safely(cmd_file):
                    removed.append({"target": "claude_command", "path": str(cmd_file)})
    print(json.dumps({"ok": True, "slug": slug, "removed": removed}, ensure_ascii=False))
    sys.exit(0)

if op == "discover_git":
    repo_url = str(cfg.get("repoUrl") or "").strip()
    branch = str(cfg.get("branch") or "").strip()
    subpath = str(cfg.get("subpath") or "").strip().strip("/")
    if not re.match(r"^(?:https://|git@)[A-Za-z0-9._:@/-]+$", repo_url):
        raise ValueError("Invalid Git repository URL (only https:// or git@ allowed)")
    tmp_dir = Path(tempfile.mkdtemp(prefix="scope-skill-git-"))
    try:
        cmd = ["git", "clone", "--depth", "1", "--single-branch"]
        if branch:
            if not re.match(r"^[A-Za-z0-9._/-]{1,120}$", branch):
                raise ValueError("Invalid branch name")
            cmd.extend(["--branch", branch])
        cmd.extend([repo_url, str(tmp_dir / "repo")])
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60)
        if proc.returncode != 0:
            raise ValueError((proc.stderr or proc.stdout or "git clone failed").strip()[-600:])
        repo_root = (tmp_dir / "repo").resolve()
        search_root = (repo_root / subpath).resolve() if subpath else repo_root
        if search_root != repo_root and repo_root not in search_root.parents:
            raise ValueError("Subpath escapes repository")
        if not search_root.exists():
            raise ValueError(f"Subpath not found in repo: {subpath}")

        discovered = []
        seen_dirs = set()

        def pack_skill_dir(sdir, default_slug):
            sdir_res = sdir.resolve()
            if str(sdir_res) in seen_dirs:
                return
            seen_dirs.add(str(sdir_res))
            md = read_text_bounded(sdir / "SKILL.md", 131072)
            if not md:
                return
            extra = {}
            total = len(md.encode("utf-8"))
            for rel in safe_rel_files(sdir, max_files=30):
                fp = sdir / rel
                try:
                    sz = fp.stat().st_size
                except OSError:
                    continue
                if sz > 65536 or total + sz > 220000:
                    continue
                txt = read_text_bounded(fp, 65536)
                if txt is not None:
                    extra[rel] = txt
                    total += sz
            discovered.append({
                "slug": default_slug,
                "filename": str((sdir / "SKILL.md").relative_to(repo_root).as_posix()),
                "skillMd": md,
                "extraFiles": extra,
            })

        if search_root.is_file() and search_root.name.lower().endswith((".md", ".mdc")):
            txt = read_text_bounded(search_root, 131072)
            if txt:
                discovered.append({
                    "slug": search_root.stem.lower(),
                    "filename": search_root.relative_to(repo_root).as_posix(),
                    "skillMd": txt,
                    "extraFiles": {},
                })
        elif (search_root / "SKILL.md").is_file():
            fallback_name = search_root.name if search_root != repo_root else Path(repo_url.rstrip("/").removesuffix(".git")).name
            pack_skill_dir(search_root, fallback_name.lower())
        else:
            for root, dirs, files in os.walk(search_root):
                dirs[:] = sorted(d for d in dirs if d not in IGNORED_NAMES and not d.startswith(".git"))
                depth = len(Path(root).relative_to(search_root).parts)
                if depth > 4:
                    dirs[:] = []
                    continue
                if "SKILL.md" in files:
                    p = Path(root)
                    pack_skill_dir(p, p.name.lower())
                    dirs[:] = []
                    continue
                for fn in sorted(files):
                    if fn.lower().endswith(".mdc") and ".cursor" in Path(root).parts:
                        fp = Path(root) / fn
                        txt = read_text_bounded(fp, 131072)
                        if txt:
                            discovered.append({
                                "slug": fp.stem.lower(),
                                "filename": fp.relative_to(repo_root).as_posix(),
                                "skillMd": txt,
                                "extraFiles": {},
                            })
                if len(discovered) >= 30:
                    break
        print(json.dumps({"ok": True, "repoUrl": repo_url, "skills": discovered}, ensure_ascii=False))
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
    sys.exit(0)

raise ValueError(f"Unsupported skills op: {op}")
`.trim();

/** Parse shorthand GitHub URLs like `owner/repo`, `https://github.com/o/r/tree/main/skills/foo`, or plain git URLs. */
export function parseGitSkillSource(rawUrl, explicitBranch = "", explicitSubpath = "") {
  const input = String(rawUrl || "").trim();
  if (!input) throw new Error("请提供 Git 仓库地址（如 https://github.com/owner/repo 或 owner/repo）");
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/.+)?$/.test(input)) {
    const parts = input.split("/");
    const repoUrl = `https://github.com/${parts[0]}/${parts[1]}.git`;
    const subpath = explicitSubpath || parts.slice(2).join("/");
    return { repoUrl, branch: explicitBranch, subpath };
  }
  const treeMatch = input.match(
    /^(https:\/\/github\.com\/[^/]+\/[^/]+?)(?:\.git)?\/(?:tree|blob)\/([^/]+)\/(.+?)\/?$/i,
  );
  if (treeMatch) {
    return {
      repoUrl: `${treeMatch[1]}.git`,
      branch: explicitBranch || treeMatch[2],
      subpath: explicitSubpath || treeMatch[3],
    };
  }
  if (/^(?:https:\/\/|git@)[A-Za-z0-9._:@/-]+$/.test(input)) {
    return { repoUrl: input, branch: explicitBranch, subpath: explicitSubpath };
  }
  throw new Error("不支持的 Git 地址格式，仅允许 https://、git@ 或 owner/repo");
}

function normalizeTargets(rawTargets, fallback = SKILL_TARGETS) {
  const arr = Array.isArray(rawTargets) ? rawTargets : fallback;
  const clean = [...new Set(arr.map((t) => String(t || "").trim()).filter((t) => VALID_TARGETS.has(t)))];
  return clean.length > 0 ? clean : [...fallback];
}

function preparePerTargetBundles({
  skillMd,
  extraFiles = {},
  slug,
  targets,
  autoConvert = true,
  includeOpenAiYaml = true,
  sourceFormat = "auto",
  filename = "",
}) {
  const perTarget = {};
  const baseExtras = {};
  let totalBytes = 0;
  for (const [k, v] of Object.entries(extraFiles || {})) {
    const clean = String(k || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!clean || clean === "SKILL.md" || clean.split("/").includes("..")) continue;
    const text = String(v ?? "");
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > MAX_SKILL_FILE_BYTES || totalBytes + bytes > MAX_TOTAL_BUNDLE_BYTES) continue;
    baseExtras[clean] = text;
    totalBytes += bytes;
  }

  for (const target of targets) {
    if (target === "geminiLegacy") continue;
    const targetFormat = target === "agents" ? "canonical" : target;
    if (autoConvert) {
      const converted = convertSkillDocument(skillMd, {
        targetFormat,
        slug,
        sourceFormat,
        filename,
        includeOpenAiYaml: target === "codex" ? includeOpenAiYaml : false,
      });
      const files = { ...baseExtras, "SKILL.md": converted.skillMd };
      if (target !== "codex") {
        delete files["agents/openai.yaml"];
      }
      for (const [ek, ev] of Object.entries(converted.extraFiles)) {
        if (!files[ek]) files[ek] = ev;
      }
      perTarget[target] = files;
    } else {
      const files = { ...baseExtras, "SKILL.md": String(skillMd) };
      if (target === "codex" && includeOpenAiYaml && !files["agents/openai.yaml"]) {
        const converted = convertSkillDocument(skillMd, {
          targetFormat: "codex",
          slug,
          sourceFormat,
          filename,
          includeOpenAiYaml: true,
        });
        Object.assign(files, converted.extraFiles);
      }
      perTarget[target] = files;
    }
  }
  return perTarget;
}

export function createSkillsService({
  getSnapshot,
  runSshCommand,
  hostRuntimeConfig = null,
  treeFilePath = null,
  fetchImpl = globalThis.fetch,
}) {
  const resolvedTreePath = () => treeFilePath || defaultSkillTreePath();
  async function execProbe(hostAlias, payload, { timeoutMs = 45_000, usePreLaunch = false } = {}) {
    const host = String(hostAlias || "").trim();
    if (!host) throw new Error("请指定目标主机");
    const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    let result;
    if (host === LOCAL_HOST) {
      result = await runLocalPython(SKILLS_PROBE_PY, [b64], timeoutMs, 8_000_000);
    } else {
      const hostObj = getSnapshot().hosts.find((h) => h.alias === host);
      if (!hostObj) throw new Error(`找不到主机：${host}`);
      if (!hostObj.reachable) throw new Error(`主机 ${host} 当前离线，无法操作 Skills`);
      const pre = usePreLaunch
        ? String(hostRuntimeConfig?.(host)?.preLaunchCommand || "").trim()
        : "";
      const pyCmd = `python3 - ${shellQuote(b64)}`;
      const remoteCmd = pre ? `{\n${pre}\n} >/dev/null 2>&1 || true\n${pyCmd}` : pyCmd;
      result = await runSshCommand(
        host,
        remoteCmd,
        SKILLS_PROBE_PY,
        timeoutMs,
        8_000_000,
      );
    }
    if (result.code !== 0) {
      const msg = (result.stderr || result.stdout || `退出码 ${result.code}`).trim();
      throw new Error(msg.split(/\r?\n/).slice(-4).join(" ").slice(0, 400));
    }
    try {
      return JSON.parse((result.stdout || "").trim());
    } catch {
      throw new Error("Skill 探测返回了无效 JSON");
    }
  }

  async function scanHost(host) {
    const raw = await execProbe(host, { op: "scan" });
    const matrix = buildSkillSyncMatrix(raw.targets || {});
    return {
      ok: true,
      host,
      platform: raw.platform || "",
      home: raw.home || "",
      roots: raw.roots || {},
      ...matrix,
    };
  }

  async function readSkill({ host, slug, target = "" }) {
    const cleanSlug = normalizeSkillSlug(slug);
    if (!cleanSlug) throw new Error("无效的 Skill 名称（slug）");
    const raw = await execProbe(host, { op: "read", slug: cleanSlug, target });
    const parsed = parseSkillDocument(raw.skillMd || "", {
      slug: cleanSlug,
      filename: raw.path || "",
      sourceFormat: raw.isLegacyCommand
        ? "claude-command"
        : raw.target === "agents"
          ? "canonical"
          : raw.target === "geminiLegacy"
            ? "antigravity"
            : raw.target,
      hasOpenAiYaml: Boolean(raw.extraFiles?.["agents/openai.yaml"]),
    });
    return {
      ok: true,
      host,
      slug: cleanSlug,
      target: raw.target,
      path: raw.path,
      isLegacyCommand: Boolean(raw.isLegacyCommand),
      skillMd: raw.skillMd || "",
      extraFiles: raw.extraFiles || {},
      skippedFiles: raw.skippedFiles || [],
      parsed,
    };
  }

  function convertSkill(body = {}) {
    const content = String(body.content || "");
    if (!content.trim()) throw new Error("请提供需要转换的 Skill 或规则文本");
    return {
      ok: true,
      ...convertSkillDocument(content, {
        targetFormat: body.targetFormat || "canonical",
        slug: body.slug || "",
        name: body.name || "",
        description: body.description || "",
        filename: body.filename || "",
        sourceFormat: body.sourceFormat || "auto",
        includeOpenAiYaml: body.includeOpenAiYaml !== false,
        preserveCompatibilityNotes: body.preserveCompatibilityNotes !== false,
        allowedTools: body.allowedTools || "",
      }),
    };
  }

  async function installSkill(body = {}) {
    const host = String(body.host || "").trim();
    const source = String(body.source || "content").trim().toLowerCase();
    const targets = normalizeTargets(body.targets, SKILL_TARGETS);
    const mode = body.mode === "symlink" ? "symlink" : "copy";
    const autoConvert = body.autoConvert !== false;
    const includeOpenAiYaml = body.includeOpenAiYaml !== false;
    const overwrite = body.overwrite !== false;

    if (source === "git") {
      const { repoUrl, branch, subpath } = parseGitSkillSource(
        body.repoUrl || body.url,
        body.branch || "",
        body.subpath || "",
      );
      const discovered = await execProbe(
        host,
        { op: "discover_git", repoUrl, branch, subpath },
        { timeoutMs: 75_000, usePreLaunch: true },
      );
      const found = Array.isArray(discovered.skills) ? discovered.skills : [];
      if (found.length === 0) {
        throw new Error("仓库中未发现 SKILL.md 或 .cursor/rules/*.mdc 文件");
      }
      if (body.dryRun) {
        return {
          ok: true,
          host,
          repoUrl,
          dryRun: true,
          discovered: found.map((item) => {
            const parsed = parseSkillDocument(item.skillMd, {
              slug: item.slug,
              filename: item.filename,
            });
            return {
              slug: parsed.slug,
              name: parsed.name,
              description: parsed.description,
              detectedFormat: parsed.detectedFormat,
              filename: item.filename,
              extraFiles: Object.keys(item.extraFiles || {}),
              diagnostics: parsed.diagnostics,
            };
          }),
        };
      }
      const wanted = Array.isArray(body.selectedSlugs) && body.selectedSlugs.length > 0
        ? new Set(body.selectedSlugs.map((s) => normalizeSkillSlug(s)).filter(Boolean))
        : null;
      const installed = [];
      for (const item of found) {
        const parsed = parseSkillDocument(item.skillMd, {
          slug: body.slug && found.length === 1 ? body.slug : item.slug,
          filename: item.filename,
        });
        if (wanted && !wanted.has(parsed.slug)) continue;
        const perTarget = preparePerTargetBundles({
          skillMd: item.skillMd,
          extraFiles: item.extraFiles,
          slug: parsed.slug,
          targets,
          autoConvert,
          includeOpenAiYaml,
          sourceFormat: parsed.detectedFormat,
          filename: item.filename,
        });
        const res = await execProbe(host, {
          op: "write_bundle",
          slug: parsed.slug,
          perTarget,
          mode,
          overwrite,
        });
        installed.push({
          slug: parsed.slug,
          sourceFormat: parsed.detectedFormat,
          results: res.results,
        });
      }
      if (installed.length === 0) {
        throw new Error("未匹配到需要安装的 Skill");
      }
      return { ok: true, host, source: "git", repoUrl, installed };
    }

    const rawContent = String(body.content || "");
    if (!rawContent.trim()) throw new Error("Skill 内容不能为空");
    const parsed = parseSkillDocument(rawContent, {
      slug: body.slug || "",
      filename: body.filename || "",
      sourceFormat: body.sourceFormat || "auto",
    });
    const finalSlug = normalizeSkillSlug(body.slug || parsed.slug);
    if (!finalSlug) throw new Error("无法推导合法的 Skill 名称（仅允许字母、数字、连字符和下划线）");
    const perTarget = preparePerTargetBundles({
      skillMd: rawContent,
      extraFiles: body.extraFiles || {},
      slug: finalSlug,
      targets,
      autoConvert,
      includeOpenAiYaml,
      sourceFormat: body.sourceFormat || parsed.detectedFormat,
      filename: body.filename || "",
    });
    const writeRes = await execProbe(host, {
      op: "write_bundle",
      slug: finalSlug,
      perTarget,
      mode,
      overwrite,
    });
    return {
      ok: true,
      host,
      source: "content",
      slug: finalSlug,
      sourceFormat: parsed.detectedFormat,
      results: writeRes.results,
    };
  }

  async function syncSkills(body = {}) {
    const sourceHost = String(body.sourceHost || body.host || "").trim();
    if (!sourceHost) throw new Error("请指定源主机");
    const targetHosts = Array.isArray(body.targetHosts) && body.targetHosts.length > 0
      ? [...new Set(body.targetHosts.map((h) => String(h || "").trim()).filter(Boolean))]
      : [sourceHost];
    const targets = normalizeTargets(body.targets, SKILL_TARGETS);
    const mode = body.mode === "symlink" ? "symlink" : "copy";
    const autoConvert = body.autoConvert !== false;
    const includeOpenAiYaml = body.includeOpenAiYaml !== false;
    const migrateLegacyGemini = Boolean(body.migrateLegacyGemini);
    const sourceTarget = String(body.sourceTarget || "").trim();

    let slugs = Array.isArray(body.slugs)
      ? body.slugs.map((s) => normalizeSkillSlug(s)).filter(Boolean)
      : body.slug
        ? [normalizeSkillSlug(body.slug)].filter(Boolean)
        : [];

    if (slugs.length === 0) {
      const scanned = await scanHost(sourceHost);
      slugs = scanned.skills.map((s) => s.slug);
    }
    if (slugs.length === 0) {
      return { ok: true, sourceHost, targetHosts, synced: [] };
    }

    const synced = [];
    for (const slug of slugs) {
      const readRes = await readSkill({ host: sourceHost, slug, target: sourceTarget });
      const perTarget = preparePerTargetBundles({
        skillMd: readRes.skillMd,
        extraFiles: readRes.extraFiles,
        slug,
        targets,
        autoConvert,
        includeOpenAiYaml,
        sourceFormat: readRes.parsed.detectedFormat,
        filename: readRes.path,
      });
      const hostResults = {};
      for (const th of targetHosts) {
        try {
          const wr = await execProbe(th, {
            op: "write_bundle",
            slug,
            perTarget,
            mode,
            overwrite: true,
            removeLegacyGemini: migrateLegacyGemini && th === sourceHost && targets.includes("antigravity"),
          });
          hostResults[th] = { ok: true, results: wr.results, removedLegacyGemini: wr.removedLegacyGemini };
        } catch (err) {
          hostResults[th] = { ok: false, error: err.message };
        }
      }
      synced.push({
        slug,
        sourceTarget: readRes.target,
        hostResults,
      });
    }
    return {
      ok: true,
      sourceHost,
      targetHosts,
      targets,
      syncedCount: synced.length,
      synced,
    };
  }

  async function removeSkill(body = {}) {
    const host = String(body.host || "").trim();
    const slug = normalizeSkillSlug(body.slug);
    if (!slug) throw new Error("无效的 Skill 名称（slug）");
    const targets = normalizeTargets(body.targets, [...SKILL_TARGETS, "geminiLegacy"]);
    const res = await execProbe(host, { op: "remove", slug, targets });
    return { ok: true, host, slug, removed: res.removed || [] };
  }

  async function getSkillTree() {
    const tree = await readSkillTree(resolvedTreePath());
    return { ok: true, tree };
  }

  async function mutateSkillTree(body = {}) {
    const treePath = resolvedTreePath();
    return withSkillTreeLock(treePath, async () => {
      const op = String(body.op || "").trim().toLowerCase();
      const tree = await readSkillTree(treePath);
      const defaultIds = new Set(DEFAULT_SKILL_TREE_BRANCHES.map((b) => b.id));

      if (op === "upsert_branch") {
        const id = deriveBranchId(body.id, body.label);
        if (!id || id === "root" || id === "uncategorized") {
          throw new Error("无效的分支名称（不能为空或使用保留名 root / uncategorized）");
        }
        const label = String(body.label || id).trim().slice(0, 64) || id;
        const labelEn = String(body.labelEn || label).trim().slice(0, 64) || label;
        const parentRaw = String(body.parent || "root").trim();
        const parent = parentRaw === "root" ? "root" : normalizeBranchId(parentRaw) || "root";
        if (parent === id) throw new Error("分支不能将自身设为父分支 (A branch cannot be its own parent)");
        if (parent !== "root") {
          const parentObj = tree.branches.find((b) => b.id === parent);
          if (!parentObj) throw new Error(`找不到父分支 (Parent branch not found): ${parent}`);
          if (parentObj.protected) throw new Error("不能在受保护的红线分支下挂载子分支 (Cannot mount custom branches under protected guardrails)");
          const descendants = collectDescendantBranchIds(tree, id);
          if (descendants.has(parent)) throw new Error("不能将子孙分支设为父分支 (Cycle detected)");
        }
        const existingIdx = tree.branches.findIndex((b) => b.id === id);
        if (existingIdx >= 0) {
          tree.branches[existingIdx] = {
            ...tree.branches[existingIdx],
            label,
            labelEn,
            parent: tree.branches[existingIdx].protected ? "root" : parent,
          };
        } else {
          tree.branches.push({ id, label, labelEn, parent, protected: false });
        }
        const saved = await writeSkillTree(tree, treePath);
        return { ok: true, tree: saved };
      }

      if (op === "delete_branch") {
        const id = normalizeBranchId(body.id);
        if (!id) throw new Error("请指定要删除的分支 ID (Branch ID is required)");
        if (defaultIds.has(id)) throw new Error("内置顶层分支不可删除 (Built-in top-level branches cannot be deleted)");
        const target = tree.branches.find((b) => b.id === id);
        if (!target) throw new Error(`分支不存在 (Branch not found): ${id}`);
        if (target.protected) throw new Error("受保护的红线分支不可删除 (Protected guardrails branch cannot be deleted)");
        tree.branches = tree.branches
          .filter((b) => b.id !== id)
          .map((b) => (b.parent === id ? { ...b, parent: target.parent || "root" } : b));
        for (const [slug, bid] of Object.entries(tree.assignments)) {
          if (bid === id) delete tree.assignments[slug];
        }
        const saved = await writeSkillTree(tree, treePath);
        return { ok: true, tree: saved };
      }

      if (op === "assign") {
        const rawSlugs = Array.isArray(body.slugs)
          ? body.slugs
          : body.slug
            ? [body.slug]
            : [];
        const slugs = [...new Set(rawSlugs.map((s) => normalizeSkillSlug(s)).filter(Boolean))];
        if (slugs.length === 0) throw new Error("请至少指定 1 个 Skill (Specify at least 1 skill slug)");
        const rawBranch = String(body.branchId ?? "").trim();
        const branchId = rawBranch === "" || rawBranch === "uncategorized"
          ? ""
          : normalizeBranchId(rawBranch);
        if (branchId && !tree.branches.some((b) => b.id === branchId)) {
          throw new Error(`目标分支不存在 (Target branch not found): ${branchId}`);
        }
        for (const slug of slugs) {
          if (!branchId) delete tree.assignments[slug];
          else tree.assignments[slug] = branchId;
        }
        const saved = await writeSkillTree(tree, treePath);
        return { ok: true, tree: saved };
      }

      throw new Error(`不支持的技能树操作 (Unsupported skill tree operation): ${op}`);
    });
  }

  async function exportSkillBundle(body = {}) {
    const host = String(body.host || "").trim();
    if (!host) throw new Error("Source host is required for export");
    const tree = await readSkillTree(resolvedTreePath());
    const explicitSlugs = Array.isArray(body.slugs)
      ? [...new Set(body.slugs.map((s) => normalizeSkillSlug(s)).filter(Boolean))]
      : [];
    const branchId = normalizeBranchId(body.branchId || "");

    let slugs = explicitSlugs;
    if (slugs.length === 0) {
      const protectedBranches = new Set(
        tree.branches.filter((b) => b.protected).map((b) => b.id),
      );
      const scanned = await scanHost(host);
      if (branchId) {
        if (protectedBranches.has(branchId)) {
          throw new Error(
            "红线保护分支默认不可整支导出，请在列表中单独勾选确认不含敏感信息的 Skill (Protected guardrails branch cannot be bulk-exported; explicitly select individual skills)",
          );
        }
        const branchSet = collectDescendantBranchIds(tree, branchId);
        slugs = scanned.skills
          .map((s) => s.slug)
          .filter(
            (slug) =>
              branchSet.has(tree.assignments[slug]) &&
              !protectedBranches.has(tree.assignments[slug]),
          );
      } else {
        // Default export excludes protected guardrail skills unless explicitly chosen
        slugs = scanned.skills
          .map((s) => s.slug)
          .filter((slug) => !protectedBranches.has(tree.assignments[slug]));
      }
    }
    if (slugs.length === 0) {
      throw new Error("No exportable skills found (select skills or pick a non-empty branch)");
    }

    const packed = [];
    for (const slug of slugs) {
      const readRes = await readSkill({ host, slug });
      packed.push({
        slug: readRes.slug,
        name: readRes.parsed?.name || readRes.slug,
        description: readRes.parsed?.description || "",
        sourceFormat: readRes.parsed?.detectedFormat || "canonical",
        skillMd: readRes.skillMd,
        extraFiles: readRes.extraFiles || {},
      });
    }

    const bundle = buildSkillBundle({
      skills: packed,
      tree,
      title: body.title || (branchId ? `SCOPE Branch: ${branchId}` : ""),
      sourceHost: host,
    });
    const shareCode = encodeSkillShareCode(bundle);
    const scriptSkillCount = bundle.skills.filter((s) => s.scriptFiles.length > 0).length;
    const extraFileCount = bundle.skills.reduce(
      (sum, s) => sum + Object.keys(s.extraFiles || {}).length,
      0,
    );

    return {
      ok: true,
      host,
      bundle,
      shareCode,
      shareCodeLength: shareCode.length,
      stats: {
        totalSkills: bundle.skills.length,
        scriptSkillCount,
        extraFileCount,
      },
    };
  }

  async function importSkillBundle(body = {}) {
    const primaryHost = String(
      body.host || (Array.isArray(body.targetHosts) ? body.targetHosts[0] : "") || "",
    ).trim();
    if (!primaryHost) throw new Error("Target host is required for import");
    const targetHosts = Array.isArray(body.targetHosts) && body.targetHosts.length > 0
      ? [...new Set(body.targetHosts.map((h) => String(h || "").trim()).filter(Boolean))]
      : [primaryHost];
    const targets = normalizeTargets(body.targets, SKILL_TARGETS);
    const mode = body.mode === "symlink" ? "symlink" : "copy";
    const autoConvert = body.autoConvert !== false;
    const includeOpenAiYaml = body.includeOpenAiYaml !== false;
    const onConflict = ["rename", "skip", "overwrite"].includes(body.onConflict)
      ? body.onConflict
      : "rename";
    const includeScripts = Boolean(body.includeScripts);
    const mergeTree = body.mergeTree !== false;
    const dryRun = Boolean(body.dryRun);

    const bundle = await resolveSkillBundleInput(body.payload, { fetchImpl });
    const scanned = await scanHost(primaryHost);
    const preview = analyzeBundleImport(bundle, scanned.skills, { onConflict });

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        host: primaryHost,
        targetHosts,
        preview,
      };
    }

    const hasExplicitSelection = Array.isArray(body.selectedSlugs);
    const selectedSet = hasExplicitSelection
      ? new Set(body.selectedSlugs.map((s) => normalizeSkillSlug(s)).filter(Boolean))
      : null;

    const skillBySlug = new Map(bundle.skills.map((s) => [s.slug, s]));
    const imported = [];
    const skipped = [];
    const failed = [];
    const hostErrors = [];
    const treeAssignmentsToMerge = {};

    for (const item of preview.items) {
      if (selectedSet && !selectedSet.has(item.slug)) continue;
      if (item.action === "skip") {
        skipped.push({ slug: item.slug, reason: item.conflict });
        continue;
      }
      const rawSkill = skillBySlug.get(item.slug);
      if (!rawSkill) continue;

      const filteredExtras = {};
      const strippedScripts = [];
      for (const [rel, content] of Object.entries(rawSkill.extraFiles || {})) {
        if (!includeScripts && isScriptRelPath(rel)) {
          strippedScripts.push(rel);
          continue;
        }
        filteredExtras[rel] = content;
      }

      const perTarget = preparePerTargetBundles({
        skillMd: rawSkill.skillMd,
        extraFiles: filteredExtras,
        slug: item.targetSlug,
        targets,
        autoConvert,
        includeOpenAiYaml,
        sourceFormat: rawSkill.sourceFormat,
        filename: "SKILL.md",
      });

      const hostResults = {};
      let succeededHostCount = 0;
      for (const th of targetHosts) {
        try {
          const wr = await execProbe(th, {
            op: "write_bundle",
            slug: item.targetSlug,
            perTarget,
            mode,
            overwrite: true,
          });
          hostResults[th] = { ok: true, results: wr.results };
          succeededHostCount += 1;
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          hostResults[th] = { ok: false, error: errMsg };
          hostErrors.push(`${th} (${item.targetSlug}): ${errMsg}`);
        }
      }
      if (succeededHostCount === 0) {
        failed.push({
          sourceSlug: item.slug,
          slug: item.targetSlug,
          hostResults,
        });
        continue;
      }
      imported.push({
        sourceSlug: item.slug,
        slug: item.targetSlug,
        action: item.action,
        strippedScripts,
        hostResults,
      });
      if (item.branchId) {
        treeAssignmentsToMerge[item.targetSlug] = item.branchId;
      }
    }

    let updatedTree = null;
    if (mergeTree && imported.length > 0) {
      const treePath = resolvedTreePath();
      updatedTree = await withSkillTreeLock(treePath, async () => {
        const tree = await readSkillTree(treePath);
        const protectedIds = new Set(
          tree.branches.filter((b) => b.protected).map((b) => b.id),
        );
        const existingBranchIds = new Set(tree.branches.map((b) => b.id));
        const newlyAdded = [];
        // Pass 1: register all new non-protected branch IDs regardless of order
        for (const b of bundle.tree?.branches || []) {
          if (!existingBranchIds.has(b.id) && !protectedIds.has(b.id) && b.id !== "guardrails") {
            const node = {
              id: b.id,
              label: b.label,
              labelEn: b.labelEn || b.label,
              parent: "root",
              protected: false,
              _desiredParent: b.parent || "root",
            };
            tree.branches.push(node);
            existingBranchIds.add(b.id);
            newlyAdded.push(node);
          }
        }
        // Pass 2: resolve valid non-protected, cycle-free parent links
        for (const node of newlyAdded) {
          const desired = node._desiredParent;
          delete node._desiredParent;
          if (
            desired &&
            desired !== "root" &&
            desired !== node.id &&
            existingBranchIds.has(desired) &&
            !protectedIds.has(desired) &&
            desired !== "guardrails"
          ) {
            node.parent = desired;
            if (collectDescendantBranchIds(tree, node.id).has(desired) && desired === node.id) {
              node.parent = "root";
            }
          }
        }
        // Guard against cycles across multiple newly added branches
        for (const node of newlyAdded) {
          let cur = node.parent;
          const visited = new Set([node.id]);
          while (cur && cur !== "root") {
            if (visited.has(cur)) {
              node.parent = "root";
              break;
            }
            visited.add(cur);
            const parentNode = tree.branches.find((b) => b.id === cur);
            cur = parentNode?.parent || "root";
          }
        }
        for (const [slug, bid] of Object.entries(treeAssignmentsToMerge)) {
          if (existingBranchIds.has(bid) && !protectedIds.has(bid) && bid !== "guardrails") {
            tree.assignments[slug] = bid;
          }
        }
        return writeSkillTree(tree, treePath);
      });
    }

    return {
      ok: failed.length === 0 || imported.length > 0,
      dryRun: false,
      host: primaryHost,
      targetHosts,
      targets,
      importedCount: imported.length,
      skippedCount: skipped.length,
      failedCount: failed.length,
      imported,
      skipped,
      failed,
      hostErrors,
      tree: updatedTree,
    };
  }

  return {
    scanHost,
    readSkill,
    convertSkill,
    installSkill,
    syncSkills,
    removeSkill,
    getSkillTree,
    mutateSkillTree,
    exportSkillBundle,
    importSkillBundle,
  };
}
