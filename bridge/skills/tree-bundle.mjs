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
  { id: "workflows", label: "Workflows", labelEn: "Workflows", parent: "root", protected: false },
  { id: "domains", label: "Domains", labelEn: "Domains", parent: "root", protected: false },
  { id: "rules", label: "Rules & Context", labelEn: "Rules & Context", parent: "root", protected: false },
  { id: "guardrails", label: "Guardrails", labelEn: "Guardrails", parent: "root", protected: true },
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
  if (process.env.SCOPE_STATE_DIR) {
    return path.join(path.resolve(process.env.SCOPE_STATE_DIR), "skill-tree.json");
  }
  return path.join(os.homedir(), ".local", "state", "scope", "skill-tree.json");
}

const treeWriteQueues = new Map();

export function withSkillTreeLock(treeFilePath, task) {
  const key = path.resolve(treeFilePath || defaultSkillTreePath());
  const prev = treeWriteQueues.get(key) || Promise.resolve();
  const next = prev.then(task, task);
  const settled = next.catch(() => {});
  treeWriteQueues.set(key, settled);
  settled.finally(() => {
    if (treeWriteQueues.get(key) === settled) {
      treeWriteQueues.delete(key);
    }
  });
  return next;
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

export function deriveBranchId(rawId, rawLabel = "") {
  const candidate = String(rawId || rawLabel || "").trim();
  if (!candidate) return "";
  const lowered = candidate.toLowerCase();
  if (lowered === "root" || lowered === "uncategorized") return lowered;
  const ascii = normalizeBranchId(candidate);
  if (ascii) return ascii;
  return `branch-${sha256Text(lowered).slice(0, 8)}`;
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
  try {
    await fs.rename(tmpPath, treeFilePath);
  } catch (err) {
    if (err && (err.code === "EPERM" || err.code === "EACCES")) {
      await fs.copyFile(tmpPath, treeFilePath);
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    } else {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }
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
    throw new Error("Select at least 1 skill to export");
  }
  if (skills.length > MAX_BUNDLE_SKILLS) {
    throw new Error(`Cannot export more than ${MAX_BUNDLE_SKILLS} skills in a single bundle`);
  }

  const normalizedSkills = [];
  const seenSlugs = new Set();
  for (const item of skills) {
    const slug = normalizeSkillSlug(item.slug);
    if (!slug || !SAFE_SKILL_SLUG_RE.test(slug)) {
      throw new Error(`Invalid skill slug: ${item.slug}`);
    }
    if (seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    const skillMd = String(item.skillMd || "");
    if (!skillMd.trim()) {
      throw new Error(`Skill "${slug}" has empty SKILL.md content and cannot be exported`);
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
      .join("; ");
    const err = new Error(`Potential secret detected; export blocked: ${sample}`);
    err.secretFindings = secretFindings;
    throw err;
  }

  const normTree = normalizeSkillTree(tree);
  const protectedIds = new Set(
    normTree.branches.filter((b) => b.protected).map((b) => b.id),
  );
  const usedBranchIds = new Set();
  const assignments = {};
  for (const s of normalizedSkills) {
    const bid = normTree.assignments[s.slug];
    if (bid && !protectedIds.has(bid)) {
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
    throw new Error("Invalid skill bundle format (expected a JSON object)");
  }
  if (raw.schema !== SKILL_BUNDLE_SCHEMA) {
    throw new Error(`Unsupported skill bundle schema: ${String(raw.schema || "unknown")} (expected ${SKILL_BUNDLE_SCHEMA})`);
  }
  if (!Array.isArray(raw.skills) || raw.skills.length === 0) {
    throw new Error("Skill bundle contains no skills");
  }
  if (raw.skills.length > MAX_BUNDLE_SKILLS) {
    throw new Error(`Skill bundle exceeds maximum of ${MAX_BUNDLE_SKILLS} skills`);
  }

  const skills = [];
  const seen = new Set();
  for (const item of raw.skills) {
    if (!item || typeof item !== "object") continue;
    const slug = normalizeSkillSlug(item.slug);
    if (!slug || !SAFE_SKILL_SLUG_RE.test(slug)) {
      throw new Error(`Invalid skill slug in bundle: ${String(item.slug || "")}`);
    }
    if (seen.has(slug)) continue;
    seen.add(slug);
    const skillMd = String(item.skillMd || "");
    if (!skillMd.trim()) {
      throw new Error(`Skill "${slug}" in bundle is missing SKILL.md content`);
    }
    const extraFiles = {};
    const scriptFiles = [];
    if (item.extraFiles && typeof item.extraFiles === "object") {
      for (const [k, v] of Object.entries(item.extraFiles)) {
        const clean = sanitizeRelPath(k);
        if (!clean) {
          throw new Error(`Unsafe file path in skill "${slug}": ${k}`);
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
    throw new Error(`Invalid share code (must start with ${SHARE_CODE_PREFIX})`);
  }
  const b64 = trimmed.slice(SHARE_CODE_PREFIX.length).replace(/\s+/g, "");
  if (!b64) throw new Error("Share code payload is empty");
  let inflated;
  try {
    const rawBuf = Buffer.from(b64, "base64url");
    inflated = zlib.inflateRawSync(rawBuf, {
      maxOutputLength: MAX_DECOMPRESSED_BUNDLE_BYTES,
    });
  } catch (err) {
    if (err && err.code === "ERR_BUFFER_TOO_LARGE") {
      throw new Error("Share code exceeds the 5 MiB decompressed size limit");
    }
    throw new Error("Share code is corrupted or cannot be decompressed");
  }
  let parsed;
  try {
    parsed = JSON.parse(inflated.toString("utf8"));
  } catch {
    throw new Error("Share code payload is not valid JSON");
  }
  return validateSkillBundle(parsed);
}

const RAW_GIST_URL_RE =
  /^https:\/\/gist\.githubusercontent\.com\/[A-Za-z0-9._-]+\/[a-f0-9]{8,64}\/raw\/[^\s?#]+$/i;

async function readBoundedResponseText(resp, maxBytes = MAX_DECOMPRESSED_BUNDLE_BYTES) {
  const declared = Number(resp.headers?.get?.("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error("Gist 内容超过 5 MiB 大小限制 (Gist content exceeds the 5 MiB size limit)");
  }
  if (resp.body && typeof resp.body[Symbol.asyncIterator] === "function") {
    const chunks = [];
    let total = 0;
    for await (const chunk of resp.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        throw new Error("Gist 内容超过 5 MiB 大小限制 (Gist content exceeds the 5 MiB size limit)");
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const bodyText = await resp.text();
  if (Buffer.byteLength(bodyText, "utf8") > maxBytes) {
    throw new Error("Gist 内容超过 5 MiB 大小限制 (Gist content exceeds the 5 MiB size limit)");
  }
  return bodyText;
}

export async function resolveSkillBundleInput(
  payload,
  { fetchImpl = globalThis.fetch, allowRemote = true } = {},
) {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return validateSkillBundle(payload);
  }
  const text = String(payload || "").trim();
  if (!text) throw new Error("请提供 scope-st1: 分享码、JSON 技能包或 GitHub Gist 链接 (Provide a scope-st1: share code, JSON skill bundle, or GitHub Gist URL)");

  if (text.startsWith(SHARE_CODE_PREFIX)) {
    return decodeSkillShareCode(text);
  }
  if (text.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("粘贴的 JSON 格式无效 (Pasted JSON is invalid)");
    }
    return validateSkillBundle(parsed);
  }

  // Support GitHub Gist URL or gist:<id> with strict host allowlist & single-hop SSRF guard
  const gistIdMatch =
    text.match(/^gist:([a-f0-9]{8,64})$/i) ||
    text.match(/^https:\/\/gist\.github\.com\/(?:[^/\s]+\/)?([a-f0-9]{8,64})(?:[/?#].*)?$/i);
  const rawGistMatch = !text.includes("..") ? text.match(RAW_GIST_URL_RE) : null;

  if (gistIdMatch || rawGistMatch) {
    if (!allowRemote) {
      throw new Error("拒绝嵌套或循环的远程 Gist 引用 (Nested remote Gist references are not allowed)");
    }
    if (typeof fetchImpl !== "function") {
      throw new Error("当前环境不支持网络拉取 (Network fetch is unavailable)");
    }
    if (rawGistMatch) {
      const resp = await fetchImpl(text, {
        headers: { accept: "application/json, text/plain" },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (!resp.ok) throw new Error(`拉取 Gist 失败 (Failed to fetch Gist, HTTP ${resp.status})`);
      const bodyText = await readBoundedResponseText(resp);
      return resolveSkillBundleInput(bodyText, { fetchImpl, allowRemote: false });
    }
    const gistId = gistIdMatch[1];
    const resp = await fetchImpl(`https://api.github.com/gists/${gistId}`, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "scope-skill-bundle",
      },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) throw new Error(`拉取 GitHub Gist 失败 (Failed to fetch GitHub Gist, HTTP ${resp.status})`);
    const gist = await resp.json();
    const files = Object.values(gist?.files || {});
    const candidate =
      files.find((f) => /\.json$/i.test(f?.filename || "")) ||
      files.find((f) => typeof f?.content === "string" && f.content.trim().startsWith(SHARE_CODE_PREFIX)) ||
      files[0];
    if (!candidate) {
      throw new Error("Gist 中未找到技能包内容 (No skill bundle content found in Gist)");
    }
    if (candidate.truncated) {
      const rawUrl = String(candidate.raw_url || "").trim();
      if (!rawUrl || rawUrl.includes("..") || !RAW_GIST_URL_RE.test(rawUrl)) {
        throw new Error("Gist 文件过大被截断且无安全 raw_url，请直接下载 JSON 导入 (Truncated Gist without valid raw_url)");
      }
      const rawResp = await fetchImpl(rawUrl, {
        headers: { accept: "application/json, text/plain" },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (!rawResp.ok) throw new Error(`拉取 Gist 原始文件失败 (HTTP ${rawResp.status})`);
      const fullText = await readBoundedResponseText(rawResp);
      return resolveSkillBundleInput(fullText, { fetchImpl, allowRemote: false });
    }
    if (!candidate.content) {
      throw new Error("Gist 中未找到技能包内容 (No skill bundle content found in Gist)");
    }
    return resolveSkillBundleInput(candidate.content, { fetchImpl, allowRemote: false });
  }

  throw new Error("无法识别的技能包输入：请提供 scope-st1: 分享码、.scope-skills.json 或 GitHub Gist 链接 (Unrecognized bundle input)");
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
