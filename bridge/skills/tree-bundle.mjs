import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { SAFE_SKILL_SLUG_RE, normalizeSkillSlug } from "../../lib/skill-formats.js";

export const SKILL_BUNDLE_SCHEMA = "scope.skill_tree.v1";
export const SHARE_CODE_PREFIX = "scope-st1:";
export const MAX_DECOMPRESSED_BUNDLE_BYTES = 5 * 1024 * 1024; // 5 MiB zip-bomb guard
export const MAX_BUNDLE_SKILLS = 60;

export const DEFAULT_SKILL_TREE_BRANCHES = [
  { id: "workflows", label: "工作流", labelEn: "Workflows", parent: "root", protected: false },
  { id: "domains", label: "领域技能", labelEn: "Domains", parent: "root", protected: false },
  { id: "rules", label: "规范与上下文", labelEn: "Rules & Context", parent: "root", protected: false },
  { id: "guardrails", label: "安全红线", labelEn: "Guardrails", parent: "root", protected: true },
];

const SAFE_BRANCH_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

const SECRET_RULES = [
  { id: "anthropic_key", label: "Anthropic API Key", re: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
  { id: "openai_key", label: "OpenAI / Relay API Key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g },
  { id: "github_token", label: "GitHub Token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { id: "google_api_key", label: "Google API Key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: "aws_access_key", label: "AWS Access Key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: "private_key", label: "Private Key Block", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { id: "proxy_credentials", label: "URL with Embedded Password", re: /\bhttps?:\/\/[^\s:/@'"]+?:[^\s/@'"]+?@[^\s/'"]+/g },
];

const SCRIPT_EXT_RE = /\.(?:sh|bash|zsh|py|mjs|cjs|js|ts|ps1|bat|cmd|rb|pl)$/i;

export function defaultSkillTreePath() {
  return path.join(os.homedir(), ".local", "state", "scope", "skill-tree.json");
}

export function createDefaultSkillTree() {
  return {
    version: 1,
    updatedAt: null,
    branches: DEFAULT_SKILL_TREE_BRANCHES.map((b) => ({ ...b })),
    assignments: {},
  };
}

export function normalizeBranchId(raw) {
  const clean = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return SAFE_BRANCH_ID_RE.test(clean) ? clean : "";
}

export function isScriptRelPath(relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm) return false;
  if (norm === "SKILL.md" || norm === "agents/openai.yaml") return false;
  if (norm.startsWith("scripts/")) return true;
  return SCRIPT_EXT_RE.test(norm);
}

export function sanitizeRelPath(raw) {
  const norm = String(raw || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm || norm.includes("\0")) return "";
  const parts = norm.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return "";
  return parts.join("/");
}

export function sha256Text(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function maskSecretMatch(raw) {
  const s = String(raw || "");
  if (s.length <= 10) return "••••";
  return `${s.slice(0, 6)}••••${s.slice(-4)}`;
}

export function scanTextForSecrets(text, { slug = "", file = "SKILL.md" } = {}) {
  const findings = [];
  const lines = String(text || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const rule of SECRET_RULES) {
      rule.re.lastIndex = 0;
      const match = rule.re.exec(line);
      if (match) {
        findings.push({
          slug,
          file,
          line: i + 1,
          rule: rule.id,
          label: rule.label,
          preview: maskSecretMatch(match[0]),
        });
      }
    }
  }
  return findings;
}

export function scanSkillsForSecrets(skills) {
  const findings = [];
  for (const item of skills || []) {
    findings.push(...scanTextForSecrets(item.skillMd || "", { slug: item.slug, file: "SKILL.md" }));
    for (const [rel, content] of Object.entries(item.extraFiles || {})) {
      findings.push(...scanTextForSecrets(content, { slug: item.slug, file: rel }));
    }
  }
  return findings;
}

export function normalizeSkillTree(raw) {
  const base = createDefaultSkillTree();
  if (!raw || typeof raw !== "object") return base;
  const seen = new Map();
  for (const b of base.branches) {
    seen.set(b.id, { ...b });
  }
  if (Array.isArray(raw.branches)) {
    for (const entry of raw.branches) {
      if (!entry || typeof entry !== "object") continue;
      const id = normalizeBranchId(entry.id);
      if (!id || id === "root" || id === "uncategorized") continue;
      const label = String(entry.label || id).trim().slice(0, 64) || id;
      const labelEn = String(entry.labelEn || label).trim().slice(0, 64) || label;
      const parentRaw = String(entry.parent || "root").trim();
      const parent = parentRaw === "root" ? "root" : normalizeBranchId(parentRaw) || "root";
      const existing = seen.get(id);
      seen.set(id, {
        id,
        label,
        labelEn,
        parent: parent === id ? "root" : parent,
        protected: existing?.protected ? true : Boolean(entry.protected),
      });
    }
  }
  // Ensure parent references exist and avoid cycles
  const branches = [...seen.values()].map((b) => {
    if (b.parent !== "root" && !seen.has(b.parent)) {
      return { ...b, parent: "root" };
    }
    return b;
  });
  const branchIds = new Set(branches.map((b) => b.id));
  const assignments = {};
  if (raw.assignments && typeof raw.assignments === "object") {
    for (const [k, v] of Object.entries(raw.assignments)) {
      const slug = normalizeSkillSlug(k);
      const bid = normalizeBranchId(v);
      if (slug && bid && branchIds.has(bid)) {
        assignments[slug] = bid;
      }
    }
  }
  return {
    version: 1,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
    branches,
    assignments,
  };
}

export async function readSkillTree(treeFilePath = defaultSkillTreePath()) {
  try {
    const raw = await fs.readFile(treeFilePath, "utf8");
    return normalizeSkillTree(JSON.parse(raw));
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.name === "SyntaxError")) {
      return createDefaultSkillTree();
    }
    throw err;
  }
}

export async function writeSkillTree(tree, treeFilePath = defaultSkillTreePath()) {
  const normalized = normalizeSkillTree({
    ...tree,
    updatedAt: new Date().toISOString(),
  });
  const dir = path.dirname(treeFilePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.skill-tree.tmp-${process.pid}-${Date.now()}`);
  await fs.writeFile(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o644,
  });
  await fs.rename(tmpPath, treeFilePath);
  return normalized;
}

export function collectDescendantBranchIds(tree, rootBranchId) {
  const result = new Set([rootBranchId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const b of tree.branches || []) {
      if (result.has(b.parent) && !result.has(b.id)) {
        result.add(b.id);
        changed = true;
      }
    }
  }
  return result;
}

export function buildSkillBundle({
  skills,
  tree = null,
  title = "",
  sourceHost = "",
}) {
  if (!Array.isArray(skills) || skills.length === 0) {
    throw new Error("请至少选择 1 个 Skill 进行导出");
  }
  if (skills.length > MAX_BUNDLE_SKILLS) {
    throw new Error(`单次最多导出 ${MAX_BUNDLE_SKILLS} 个 Skill`);
  }

  const normalizedSkills = [];
  const seenSlugs = new Set();
  for (const item of skills) {
    const slug = normalizeSkillSlug(item.slug);
    if (!slug || !SAFE_SKILL_SLUG_RE.test(slug)) {
      throw new Error(`无效的 Skill 标识：${item.slug}`);
    }
    if (seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    const skillMd = String(item.skillMd || "");
    if (!skillMd.trim()) {
      throw new Error(`Skill「${slug}」内容为空，无法导出`);
    }
    const cleanExtras = {};
    const scriptFiles = [];
    for (const [rawRel, val] of Object.entries(item.extraFiles || {})) {
      const rel = sanitizeRelPath(rawRel);
      if (!rel || rel === "SKILL.md") continue;
      cleanExtras[rel] = String(val ?? "");
      if (isScriptRelPath(rel)) scriptFiles.push(rel);
    }
    normalizedSkills.push({
      slug,
      name: String(item.name || slug).trim(),
      description: String(item.description || "").trim(),
      sourceFormat: String(item.sourceFormat || "canonical").trim(),
      skillMd,
      extraFiles: cleanExtras,
      scriptFiles,
      sha256: sha256Text(skillMd),
    });
  }

  const secretFindings = scanSkillsForSecrets(normalizedSkills);
  if (secretFindings.length > 0) {
    const sample = secretFindings
      .slice(0, 3)
      .map((f) => `${f.slug}/${f.file}:${f.line} (${f.label}: ${f.preview})`)
      .join("；");
    const err = new Error(`检测到疑似敏感凭据，已阻断导出：${sample}`);
    err.secretFindings = secretFindings;
    throw err;
  }

  const normTree = normalizeSkillTree(tree);
  const usedBranchIds = new Set();
  const assignments = {};
  for (const s of normalizedSkills) {
    const bid = normTree.assignments[s.slug];
    if (bid) {
      assignments[s.slug] = bid;
      usedBranchIds.add(bid);
    }
  }
  // Include ancestor branches of used branches
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const b of normTree.branches) {
      if (usedBranchIds.has(b.id) && b.parent !== "root" && !usedBranchIds.has(b.parent)) {
        usedBranchIds.add(b.parent);
        expanded = true;
      }
    }
  }
  const exportedBranches = normTree.branches
    .filter((b) => usedBranchIds.has(b.id) && !b.protected)
    .map(({ id, label, labelEn, parent }) => ({ id, label, labelEn, parent }));

  return {
    schema: SKILL_BUNDLE_SCHEMA,
    exportedAt: new Date().toISOString(),
    title: String(title || "").trim() || `SCOPE Skill Bundle (${normalizedSkills.length})`,
    sourceHost: String(sourceHost || "").trim(),
    tree: {
      branches: exportedBranches,
      assignments,
    },
    skills: normalizedSkills,
  };
}

export function encodeSkillShareCode(bundle) {
  const json = JSON.stringify(bundle);
  const compressed = zlib.deflateRawSync(Buffer.from(json, "utf8"), { level: 9 });
  return `${SHARE_CODE_PREFIX}${compressed.toString("base64url")}`;
}

export function validateSkillBundle(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("无效的技能包格式（必须是 JSON 对象）");
  }
  if (raw.schema !== SKILL_BUNDLE_SCHEMA) {
    throw new Error(`不支持的技能包版本：${String(raw.schema || "unknown")}（期望 ${SKILL_BUNDLE_SCHEMA}）`);
  }
  if (!Array.isArray(raw.skills) || raw.skills.length === 0) {
    throw new Error("技能包中不包含任何 Skill");
  }
  if (raw.skills.length > MAX_BUNDLE_SKILLS) {
    throw new Error(`技能包包含过多 Skill（上限 ${MAX_BUNDLE_SKILLS}）`);
  }

  const skills = [];
  const seen = new Set();
  for (const item of raw.skills) {
    if (!item || typeof item !== "object") continue;
    const slug = normalizeSkillSlug(item.slug);
    if (!slug || !SAFE_SKILL_SLUG_RE.test(slug)) {
      throw new Error(`技能包内存在非法 slug：${String(item.slug || "")}`);
    }
    if (seen.has(slug)) continue;
    seen.add(slug);
    const skillMd = String(item.skillMd || "");
    if (!skillMd.trim()) {
      throw new Error(`技能包内「${slug}」缺少 SKILL.md 内容`);
    }
    const extraFiles = {};
    const scriptFiles = [];
    if (item.extraFiles && typeof item.extraFiles === "object") {
      for (const [k, v] of Object.entries(item.extraFiles)) {
        const clean = sanitizeRelPath(k);
        if (!clean) {
          throw new Error(`技能包内「${slug}」包含非法文件路径：${k}`);
        }
        if (clean === "SKILL.md") continue;
        extraFiles[clean] = String(v ?? "");
        if (isScriptRelPath(clean)) scriptFiles.push(clean);
      }
    }
    skills.push({
      slug,
      name: String(item.name || slug).trim(),
      description: String(item.description || "").trim(),
      sourceFormat: String(item.sourceFormat || "canonical").trim(),
      skillMd,
      extraFiles,
      scriptFiles,
      sha256: sha256Text(skillMd),
    });
  }

  const branches = [];
  if (Array.isArray(raw.tree?.branches)) {
    for (const b of raw.tree.branches) {
      const id = normalizeBranchId(b?.id);
      if (!id || id === "root" || id === "guardrails") continue;
      branches.push({
        id,
        label: String(b?.label || id).trim().slice(0, 64) || id,
        labelEn: String(b?.labelEn || b?.label || id).trim().slice(0, 64) || id,
        parent: b?.parent === "root" ? "root" : normalizeBranchId(b?.parent) || "root",
      });
    }
  }
  const assignments = {};
  if (raw.tree?.assignments && typeof raw.tree.assignments === "object") {
    for (const [k, v] of Object.entries(raw.tree.assignments)) {
      const slug = normalizeSkillSlug(k);
      const bid = normalizeBranchId(v);
      if (slug && bid && bid !== "guardrails") {
        assignments[slug] = bid;
      }
    }
  }

  return {
    schema: SKILL_BUNDLE_SCHEMA,
    exportedAt: typeof raw.exportedAt === "string" ? raw.exportedAt : null,
    title: String(raw.title || `Imported Skill Bundle (${skills.length})`).trim(),
    sourceHost: String(raw.sourceHost || "").trim(),
    tree: { branches, assignments },
    skills,
  };
}

export function decodeSkillShareCode(code) {
  const trimmed = String(code || "").trim();
  if (!trimmed.startsWith(SHARE_CODE_PREFIX)) {
    throw new Error(`无效的分享码（需以 ${SHARE_CODE_PREFIX} 开头）`);
  }
  const b64 = trimmed.slice(SHARE_CODE_PREFIX.length).replace(/\s+/g, "");
  if (!b64) throw new Error("分享码内容为空");
  let inflated;
  try {
    const rawBuf = Buffer.from(b64, "base64url");
    inflated = zlib.inflateRawSync(rawBuf, {
      maxOutputLength: MAX_DECOMPRESSED_BUNDLE_BYTES,
    });
  } catch (err) {
    if (err && err.code === "ERR_BUFFER_TOO_LARGE") {
      throw new Error("分享码解压体积超过 5 MiB 安全上限，已拒绝解析");
    }
    throw new Error("分享码损坏或无法解压");
  }
  let parsed;
  try {
    parsed = JSON.parse(inflated.toString("utf8"));
  } catch {
    throw new Error("分享码内容不是有效的 JSON");
  }
  return validateSkillBundle(parsed);
}

export async function resolveSkillBundleInput(payload, { fetchImpl = globalThis.fetch } = {}) {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return validateSkillBundle(payload);
  }
  const text = String(payload || "").trim();
  if (!text) throw new Error("请粘贴 scope-st1: 分享码、JSON 技能包或 GitHub Gist 链接");

  if (text.startsWith(SHARE_CODE_PREFIX)) {
    return decodeSkillShareCode(text);
  }
  if (text.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("粘贴的 JSON 格式无效");
    }
    return validateSkillBundle(parsed);
  }

  // Support GitHub Gist URL or gist:<id> with strict host allowlist (SSRF guard)
  const gistIdMatch =
    text.match(/^gist:([a-f0-9]{8,64})$/i) ||
    text.match(/^https:\/\/gist\.github\.com\/(?:[^/\s]+\/)?([a-f0-9]{8,64})(?:[/?#].*)?$/i);
  const rawGistMatch = text.match(
    /^https:\/\/gist\.githubusercontent\.com\/[A-Za-z0-9._-]+\/[a-f0-9]{8,64}\/raw\/.+$/i,
  );

  if (gistIdMatch || rawGistMatch) {
    if (typeof fetchImpl !== "function") {
      throw new Error("当前环境不支持网络拉取 Gist");
    }
    if (rawGistMatch) {
      const resp = await fetchImpl(text, {
        headers: { accept: "application/json, text/plain" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!resp.ok) throw new Error(`拉取 Gist 失败（HTTP ${resp.status}）`);
      const bodyText = await resp.text();
      if (Buffer.byteLength(bodyText, "utf8") > MAX_DECOMPRESSED_BUNDLE_BYTES) {
        throw new Error("Gist 文件体积超过 5 MiB 安全上限");
      }
      return resolveSkillBundleInput(bodyText, { fetchImpl });
    }
    const gistId = gistIdMatch[1];
    const resp = await fetchImpl(`https://api.github.com/gists/${gistId}`, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "scope-skill-bundle",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) throw new Error(`读取 GitHub Gist 失败（HTTP ${resp.status}）`);
    const gist = await resp.json();
    const files = Object.values(gist?.files || {});
    const candidate =
      files.find((f) => /\.json$/i.test(f?.filename || "")) ||
      files.find((f) => typeof f?.content === "string" && f.content.trim().startsWith(SHARE_CODE_PREFIX)) ||
      files[0];
    if (!candidate?.content) {
      throw new Error("Gist 中未找到技能包内容");
    }
    return resolveSkillBundleInput(candidate.content, { fetchImpl });
  }

  throw new Error("无法识别的导入内容：支持 scope-st1: 分享码、.scope-skills.json 或 GitHub Gist 链接");
}

function pickRenamedSlug(baseSlug, takenSet) {
  let idx = 2;
  while (idx < 1000) {
    const candidate = normalizeSkillSlug(`${baseSlug}-${idx}`);
    if (candidate && !takenSet.has(candidate)) {
      takenSet.add(candidate);
      return candidate;
    }
    idx += 1;
  }
  return normalizeSkillSlug(`${baseSlug}-${Date.now().toString(36).slice(-4)}`);
}

export function analyzeBundleImport(bundle, existingSkills = [], { onConflict = "rename" } = {}) {
  const existingMap = new Map();
  const takenSlugs = new Set();
  for (const row of existingSkills || []) {
    const slug = normalizeSkillSlug(row.slug);
    if (!slug) continue;
    existingMap.set(slug, row);
    takenSlugs.add(slug);
  }

  const items = [];
  let conflictCount = 0;
  let duplicateCount = 0;
  let scriptSkillCount = 0;

  for (const skill of bundle.skills) {
    const existing = existingMap.get(skill.slug);
    let conflict = "none";
    if (existing) {
      const existingHashes = Object.values(existing.targets || {})
        .map((t) => t?.sha256)
        .filter(Boolean);
      if (existingHashes.includes(skill.sha256)) {
        conflict = "duplicate";
        duplicateCount += 1;
      } else {
        conflict = "name";
        conflictCount += 1;
      }
    }
    const targetSlug =
      conflict === "name" && onConflict === "rename"
        ? pickRenamedSlug(skill.slug, takenSlugs)
        : skill.slug;
    if (skill.scriptFiles.length > 0) scriptSkillCount += 1;
    items.push({
      slug: skill.slug,
      targetSlug,
      name: skill.name,
      description: skill.description,
      sourceFormat: skill.sourceFormat,
      branchId: bundle.tree?.assignments?.[skill.slug] || "",
      extraFiles: Object.keys(skill.extraFiles || {}),
      scriptFiles: skill.scriptFiles,
      conflict,
      action:
        conflict === "duplicate" && onConflict !== "overwrite"
          ? "skip"
          : conflict === "name"
            ? onConflict
            : "install",
    });
  }

  return {
    title: bundle.title,
    exportedAt: bundle.exportedAt,
    sourceHost: bundle.sourceHost,
    totalSkills: items.length,
    conflictCount,
    duplicateCount,
    scriptSkillCount,
    branches: bundle.tree?.branches || [],
    items,
  };
}
