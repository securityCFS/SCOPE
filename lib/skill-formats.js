/**
 * Cross-agent Skill parser, validator, format converter, and sync-matrix builder.
 *
 * Supports:
 * - canonical Open Agent Skills (`~/.agents/skills/<slug>/SKILL.md`)
 * - Claude Code Skills (`~/.claude/skills/<slug>/SKILL.md`) & legacy commands (`~/.claude/commands/<slug>.md`)
 * - Codex Skills (`~/.codex/skills/<slug>/SKILL.md` + `agents/openai.yaml`)
 * - Antigravity Skills (`~/.gemini/config/skills/<slug>/SKILL.md`, plus legacy `~/.gemini/skills/` detection)
 * - Cursor Rules (`.cursor/rules/*.mdc`) and raw Markdown prompts (`.md`)
 */

export const SKILL_TARGETS = ["agents", "claude", "codex", "antigravity"];
export const CONVERTIBLE_FORMATS = ["canonical", "claude", "codex", "antigravity"];
export const SAFE_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const CLAUDE_ONLY_KEYS = new Set([
  "allowed-tools",
  "argument-hint",
  "user-invocable",
  "disable-model-invocation",
  "context",
  "agent",
  "model",
  "hooks",
]);

const CURSOR_MDC_KEYS = new Set(["globs", "alwaysApply", "always_apply"]);

/** Normalize an arbitrary string or filename into a safe kebab-case skill slug. */
export function normalizeSkillSlug(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    .replace(/\.(?:md|mdc|markdown|txt)$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 64);
  if (!cleaned || !SAFE_SKILL_SLUG_RE.test(cleaned)) {
    return "";
  }
  return cleaned;
}

function unquoteYamlScalar(raw) {
  const s = String(raw || "").trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    const inner = s.slice(1, -1);
    return s.startsWith('"')
      ? inner
          .replace(/\\n/g, "\n")
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, "\\")
      : inner.replace(/''/g, "'");
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner
      .split(",")
      .map((part) => String(unquoteYamlScalar(part)).trim())
      .filter(Boolean);
  }
  return s;
}

function formatYamlScalar(value) {
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => formatYamlScalar(String(v))).join(", ")}]`;
  }
  const s = String(value ?? "").replace(/\r\n/g, "\n").trim();
  if (!s) return '""';
  if (s.includes("\n")) {
    const lines = s.split("\n").map((ln) => `  ${ln}`);
    return `|\n${lines.join("\n")}`;
  }
  const needsQuotes =
    /^[-?:,[\]{}#&*!|>'"%@` ]|[:#]\s|\$|\s$|^(?:true|false|null|yes|no|on|off|~)$/i.test(
      s,
    );
  if (!needsQuotes) return s;
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Extract frontmatter key/value map and Markdown body from raw text. */
export function splitFrontmatter(raw) {
  const normalized = String(raw || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n") && normalized !== "---") {
    return { hasFrontmatter: false, frontmatter: {}, rawFrontmatter: "", body: normalized };
  }
  const endMatch = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!endMatch) {
    return { hasFrontmatter: false, frontmatter: {}, rawFrontmatter: "", body: normalized };
  }
  const rawFrontmatter = endMatch[1];
  const body = normalized.slice(endMatch[0].length);
  const frontmatter = {};
  const lines = rawFrontmatter.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) {
      i += 1;
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!kv) {
      i += 1;
      continue;
    }
    const key = kv[1];
    const rest = kv[2].trim();
    if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
      const folded = rest.startsWith(">");
      const blockLines = [];
      i += 1;
      let baseIndent = null;
      while (i < lines.length) {
        const nextLine = lines[i];
        if (!nextLine.trim()) {
          blockLines.push("");
          i += 1;
          continue;
        }
        const indentMatch = nextLine.match(/^(\s+)/);
        if (!indentMatch) break;
        const indent = indentMatch[1].length;
        if (baseIndent === null) baseIndent = indent;
        if (indent < baseIndent) break;
        blockLines.push(nextLine.slice(baseIndent));
        i += 1;
      }
      frontmatter[key] = (
        folded ? blockLines.join(" ").replace(/\s+/g, " ") : blockLines.join("\n")
      ).trim();
      continue;
    }
    if (!rest) {
      const listItems = [];
      let j = i + 1;
      while (j < lines.length) {
        const listMatch = lines[j].match(/^\s*-\s+(.*)$/);
        if (!listMatch) break;
        listItems.push(String(unquoteYamlScalar(listMatch[1])).trim());
        j += 1;
      }
      if (listItems.length > 0) {
        frontmatter[key] = listItems;
        i = j;
        continue;
      }
      frontmatter[key] = "";
      i += 1;
      continue;
    }
    frontmatter[key] = unquoteYamlScalar(rest);
    i += 1;
  }
  return { hasFrontmatter: true, frontmatter, rawFrontmatter, body };
}

function inferHeadingAndDescription(body, fallbackSlug) {
  const lines = String(body || "").replace(/\r\n/g, "\n").split("\n");
  let heading = "";
  let firstPara = "";
  let inCode = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith("```")) {
      inCode = !inCode;
      continue;
    }
    if (inCode || !line) continue;
    if (!heading && /^#{1,3}\s+/.test(line)) {
      heading = line.replace(/^#{1,3}\s+/, "").trim();
      continue;
    }
    if (!firstPara && !line.startsWith("#") && !line.startsWith("---") && !line.startsWith(">")) {
      firstPara = line.replace(/^[-*+]\s+/, "").trim();
      if (firstPara) break;
    }
  }
  const name = normalizeSkillSlug(fallbackSlug || heading) || "custom-skill";
  const description = (
    firstPara ||
    (heading ? `${heading} workflow skill.` : `Skill instructions for ${name}.`)
  ).slice(0, 260);
  return { heading, name, description };
}

function humanizeSlug(slug) {
  return String(slug || "Custom Skill")
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Parse a raw skill or rule document, auto-detect its source format, and return
 * structured metadata plus compatibility diagnostics.
 */
export function parseSkillDocument(
  raw,
  { filename = "", sourceFormat = "", slug = "", hasOpenAiYaml = false } = {},
) {
  const text = String(raw || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const { hasFrontmatter, frontmatter, body } = splitFrontmatter(text);
  const fmKeys = Object.keys(frontmatter);
  const lowerFilename = String(filename || "").toLowerCase();
  const hasClaudeKeys = fmKeys.some((k) => CLAUDE_ONLY_KEYS.has(k));
  const hasCursorKeys = fmKeys.some((k) => CURSOR_MDC_KEYS.has(k));

  let detectedFormat = String(sourceFormat || "").trim().toLowerCase();
  if (!detectedFormat || detectedFormat === "auto") {
    if (lowerFilename.endsWith(".mdc") || hasCursorKeys) {
      detectedFormat = "cursor-mdc";
    } else if (!hasFrontmatter) {
      detectedFormat = "raw-markdown";
    } else if (
      lowerFilename.includes("/commands/") ||
      lowerFilename.includes("\\commands\\") ||
      (hasClaudeKeys && !frontmatter.name)
    ) {
      detectedFormat = "claude-command";
    } else if (hasClaudeKeys) {
      detectedFormat = "claude";
    } else if (hasOpenAiYaml) {
      detectedFormat = "codex";
    } else {
      detectedFormat = "canonical";
    }
  }

  const inferred = inferHeadingAndDescription(body, slug || filename);
  const resolvedName = String(frontmatter.name || "").trim();
  const resolvedSlug =
    normalizeSkillSlug(slug) ||
    normalizeSkillSlug(resolvedName) ||
    normalizeSkillSlug(filename) ||
    inferred.name;
  const resolvedDescription = String(frontmatter.description || "").trim();

  const diagnostics = [];
  if (!hasFrontmatter) {
    diagnostics.push({
      level: "warn",
      code: "missing_frontmatter",
      message: "缺少 YAML Frontmatter（name / description），建议转换补齐标准头部。",
    });
  } else {
    if (!resolvedName) {
      diagnostics.push({
        level: "warn",
        code: "missing_name",
        message: "Frontmatter 缺少 name 字段，将自动使用目录 slug 作为技能名称。",
      });
    }
    if (!resolvedDescription) {
      diagnostics.push({
        level: "warn",
        code: "missing_description",
        message: "Frontmatter 缺少 description 字段，Agent 可能难以按需触发此 Skill。",
      });
    }
    if (
      slug &&
      resolvedName &&
      normalizeSkillSlug(resolvedName) !== normalizeSkillSlug(slug)
    ) {
      diagnostics.push({
        level: "info",
        code: "name_slug_mismatch",
        message: `Frontmatter name (${resolvedName}) 与目录名 (${slug}) 不一致，同步时可自动对齐。`,
      });
    }
  }
  if (hasClaudeKeys) {
    const keys = fmKeys.filter((k) => CLAUDE_ONLY_KEYS.has(k));
    diagnostics.push({
      level: "info",
      code: "claude_specific_fields",
      message: `包含 Claude Code 专属字段 (${keys.join(", ")})；同步到 Codex / Antigravity 时会自动剥离或转为正文说明。`,
    });
  }
  if (hasCursorKeys) {
    diagnostics.push({
      level: "info",
      code: "cursor_mdc_fields",
      message: "检测到 Cursor .mdc 规则格式（globs / alwaysApply），转换后将自动规范为跨 Agent 的 SKILL.md。",
    });
  }
  if (Buffer.byteLength(text, "utf8") > 24_000) {
    diagnostics.push({
      level: "warn",
      code: "large_skill_body",
      message: "SKILL.md 体积超过 24 KB，建议将长参考资料拆入 references/ 目录以节省上下文 Token。",
    });
  }

  return {
    detectedFormat,
    hasFrontmatter,
    frontmatter,
    slug: resolvedSlug,
    name: resolvedName || resolvedSlug,
    description: resolvedDescription || inferred.description,
    body: body.trimStart(),
    claudeKeys: fmKeys.filter((k) => CLAUDE_ONLY_KEYS.has(k)),
    cursorKeys: fmKeys.filter((k) => CURSOR_MDC_KEYS.has(k)),
    diagnostics,
  };
}

/** Generate Codex-native `agents/openai.yaml` metadata for a skill. */
export function buildCodexOpenAiYaml({
  slug,
  name,
  description,
  allowImplicitInvocation = true,
}) {
  const displayName = humanizeSlug(name || slug);
  const shortDesc = String(description || `${displayName} workflow skill`)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
  const defaultPrompt = `Use $${slug} to handle this task following the skill instructions.`;
  return [
    "interface:",
    `  display_name: ${formatYamlScalar(displayName)}`,
    `  short_description: ${formatYamlScalar(shortDesc)}`,
    `  default_prompt: ${formatYamlScalar(defaultPrompt)}`,
    "policy:",
    `  allow_implicit_invocation: ${allowImplicitInvocation ? "true" : "false"}`,
    "",
  ].join("\n");
}

/**
 * Convert a skill/rule document from any supported source format into a target
 * agent format (`canonical` | `claude` | `codex` | `antigravity`).
 */
export function convertSkillDocument(
  raw,
  {
    targetFormat = "canonical",
    slug = "",
    name = "",
    description = "",
    filename = "",
    sourceFormat = "auto",
    includeOpenAiYaml = true,
    preserveCompatibilityNotes = true,
    allowedTools = "",
  } = {},
) {
  const target = CONVERTIBLE_FORMATS.includes(targetFormat)
    ? targetFormat
    : "canonical";
  const parsed = parseSkillDocument(raw, { filename, sourceFormat, slug });
  const finalSlug = normalizeSkillSlug(slug || name || parsed.slug) || "custom-skill";
  const finalName = finalSlug;
  const finalDescription = String(description || parsed.description || "").trim() || `Skill instructions for ${finalSlug}.`;

  const outFrontmatter = {
    name: finalName,
    description: finalDescription,
  };

  const compatibilityNotes = [];
  const fm = parsed.frontmatter || {};

  // Handle Cursor .mdc scope metadata cleanly
  if (fm.globs || fm.alwaysApply === true || fm.always_apply === true) {
    const globsText = Array.isArray(fm.globs)
      ? fm.globs.join(", ")
      : String(fm.globs || "").trim();
    if (globsText) {
      compatibilityNotes.push(`- **Applicable File Globs (migrated from Cursor .mdc)**: \`${globsText}\``);
    }
    if (fm.alwaysApply === true || fm.always_apply === true) {
      compatibilityNotes.push("- **Original Cursor Mode**: `alwaysApply: true`");
    }
  }

  if (target === "claude") {
    const tools = String(allowedTools || fm["allowed-tools"] || "").trim();
    if (tools) outFrontmatter["allowed-tools"] = tools;
    for (const key of [
      "argument-hint",
      "user-invocable",
      "disable-model-invocation",
      "context",
      "agent",
      "model",
    ]) {
      if (fm[key] !== undefined && fm[key] !== "") {
        outFrontmatter[key] = fm[key];
      }
    }
  } else {
    // Non-Claude targets (canonical / codex / antigravity): strip Claude-only keys
    // so strict frontmatter parsers never reject unknown keys, optionally preserving
    // tool/invocation hints in a clean compatibility block.
    if (preserveCompatibilityNotes) {
      if (fm["allowed-tools"]) {
        const val = Array.isArray(fm["allowed-tools"])
          ? fm["allowed-tools"].join(", ")
          : String(fm["allowed-tools"]);
        compatibilityNotes.push(`- **Preferred Tools (from Claude skill)**: \`${val}\``);
      }
      if (fm["argument-hint"]) {
        compatibilityNotes.push(`- **Argument Hint**: \`${String(fm["argument-hint"])}\``);
      }
      if (fm.context && String(fm.context) !== "inline") {
        compatibilityNotes.push(`- **Original Execution Context**: \`${String(fm.context)}\``);
      }
    }
  }

  const fmLines = ["---"];
  for (const [k, v] of Object.entries(outFrontmatter)) {
    fmLines.push(`${k}: ${formatYamlScalar(v)}`);
  }
  fmLines.push("---");

  let body = String(parsed.body || "").trim();
  if (!body) {
    body = `# ${humanizeSlug(finalSlug)}\n\n${finalDescription}`;
  }
  if (
    preserveCompatibilityNotes &&
    compatibilityNotes.length > 0 &&
    !body.includes("<!-- scope-skill-compat -->")
  ) {
    body = [
      "<!-- scope-skill-compat -->",
      "> **Compatibility Notes**",
      ...compatibilityNotes.map((ln) => `> ${ln}`),
      "",
      body,
    ].join("\n");
  }

  const skillMd = `${fmLines.join("\n")}\n\n${body}\n`;
  const extraFiles = {};
  if (target === "codex" && includeOpenAiYaml) {
    const implicit = fm["disable-model-invocation"] === true ? false : true;
    extraFiles["agents/openai.yaml"] = buildCodexOpenAiYaml({
      slug: finalSlug,
      name: finalName,
      description: finalDescription,
      allowImplicitInvocation: implicit,
    });
  }

  const normalizedInput = String(raw || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
  const changed =
    normalizedInput !== skillMd.trim() || Object.keys(extraFiles).length > 0;

  return {
    slug: finalSlug,
    name: finalName,
    description: finalDescription,
    sourceFormat: parsed.detectedFormat,
    targetFormat: target,
    skillMd,
    extraFiles,
    diagnostics: parsed.diagnostics,
    warnings: parsed.diagnostics
      .filter((d) => d.level !== "info")
      .map((d) => d.message),
    changed,
  };
}

/**
 * Build a unified per-host Skill sync matrix from raw per-target scan records.
 */
export function buildSkillSyncMatrix(rawTargets = {}) {
  const bySlug = new Map();
  const targetKeys = ["agents", "claude", "codex", "antigravity", "geminiLegacy"];

  for (const target of targetKeys) {
    const list = Array.isArray(rawTargets[target]) ? rawTargets[target] : [];
    for (const item of list) {
      const slug = normalizeSkillSlug(item.slug || item.name);
      if (!slug) continue;
      let row = bySlug.get(slug);
      if (!row) {
        row = {
          slug,
          name: slug,
          description: "",
          detectedFormat: "canonical",
          targets: {
            agents: null,
            claude: null,
            codex: null,
            antigravity: null,
            geminiLegacy: null,
          },
          canonicalSourceTarget: "",
          hasOpenAiYaml: false,
          extraFiles: [],
          diagnostics: [],
          status: "partial",
        };
        bySlug.set(slug, row);
      }
      const parsed = item.skillMdHead
        ? parseSkillDocument(item.skillMdHead, {
            slug,
            sourceFormat: target === "geminiLegacy" ? "antigravity" : target === "agents" ? "canonical" : target,
            hasOpenAiYaml: Boolean(item.hasOpenAiYaml),
          })
        : null;
      row.targets[target] = {
        present: true,
        path: item.path || "",
        isSymlink: Boolean(item.isSymlink),
        symlinkTarget: item.symlinkTarget || "",
        sha256: item.sha256 || "",
        sizeBytes: Number(item.sizeBytes || 0),
        updatedAt: item.updatedAt || null,
        hasOpenAiYaml: Boolean(item.hasOpenAiYaml),
        extraFiles: Array.isArray(item.extraFiles) ? item.extraFiles : [],
        isLegacyCommand: Boolean(item.isLegacyCommand),
        detectedFormat: parsed?.detectedFormat || "canonical",
      };
      if (item.hasOpenAiYaml) row.hasOpenAiYaml = true;
      if (Array.isArray(item.extraFiles)) {
        for (const f of item.extraFiles) {
          if (!row.extraFiles.includes(f)) row.extraFiles.push(f);
        }
      }
      if (parsed) {
        if (
          !row.canonicalSourceTarget ||
          target === "agents" ||
          (row.canonicalSourceTarget === "geminiLegacy" && target !== "geminiLegacy")
        ) {
          row.canonicalSourceTarget = target;
          row.name = parsed.name || slug;
          row.description = parsed.description || "";
          row.detectedFormat = parsed.detectedFormat;
          row.diagnostics = parsed.diagnostics;
        }
      }
    }
  }

  const skills = Array.from(bySlug.values()).map((row) => {
    const coreTargets = ["claude", "codex", "antigravity"];
    const presentCore = coreTargets.filter((t) => row.targets[t]?.present);
    const hashes = new Set(
      [...coreTargets, "agents"]
        .map((t) => row.targets[t]?.sha256)
        .filter(Boolean),
    );
    if (row.targets.geminiLegacy?.present && !row.targets.antigravity?.present) {
      row.status = "legacy_drift";
      row.diagnostics = [
        ...row.diagnostics,
        {
          level: "warn",
          code: "legacy_gemini_path",
          message:
            "位于旧路径 ~/.gemini/skills/，Antigravity CLI 实际读取 ~/.gemini/config/skills/，建议一键迁移同步。",
        },
      ];
    } else if (hashes.size > 1) {
      row.status = "diverged";
    } else if (presentCore.length === coreTargets.length) {
      row.status = "synced";
    } else {
      row.status = "partial";
    }
    if (!row.canonicalSourceTarget) {
      row.canonicalSourceTarget =
        ["agents", "claude", "codex", "antigravity", "geminiLegacy"].find(
          (t) => row.targets[t]?.present,
        ) || "";
    }
    return row;
  });

  skills.sort((a, b) => a.slug.localeCompare(b.slug));
  return {
    skills,
    summary: {
      total: skills.length,
      synced: skills.filter((s) => s.status === "synced").length,
      partial: skills.filter((s) => s.status === "partial").length,
      diverged: skills.filter((s) => s.status === "diverged").length,
      legacyDrift: skills.filter((s) => s.status === "legacy_drift").length,
    },
  };
}
