export type SkillTarget = "agents" | "claude" | "codex" | "antigravity";
export type ConvertibleSkillFormat = "canonical" | "claude" | "codex" | "antigravity";

export type SkillDiagnostic = {
  level: "info" | "warn" | "error";
  code: string;
  message: string;
};

export type SkillTargetEntry = {
  present: boolean;
  path: string;
  isSymlink: boolean;
  symlinkTarget: string;
  sha256: string;
  sizeBytes: number;
  updatedAt: string | null;
  hasOpenAiYaml: boolean;
  extraFiles: string[];
  isLegacyCommand: boolean;
  detectedFormat: string;
};

export type SkillMatrixRow = {
  slug: string;
  name: string;
  description: string;
  detectedFormat: string;
  targets: {
    agents: SkillTargetEntry | null;
    claude: SkillTargetEntry | null;
    codex: SkillTargetEntry | null;
    antigravity: SkillTargetEntry | null;
    geminiLegacy: SkillTargetEntry | null;
  };
  canonicalSourceTarget: string;
  hasOpenAiYaml: boolean;
  extraFiles: string[];
  diagnostics: SkillDiagnostic[];
  status: "synced" | "partial" | "diverged" | "legacy_drift";
};

export const SKILL_TARGETS: SkillTarget[];
export const CONVERTIBLE_FORMATS: ConvertibleSkillFormat[];
export const SAFE_SKILL_SLUG_RE: RegExp;

export function normalizeSkillSlug(raw: string): string;
export function splitFrontmatter(raw: string): {
  hasFrontmatter: boolean;
  frontmatter: Record<string, unknown>;
  rawFrontmatter: string;
  body: string;
};
export function parseSkillDocument(
  raw: string,
  options?: {
    filename?: string;
    sourceFormat?: string;
    slug?: string;
    hasOpenAiYaml?: boolean;
  },
): {
  detectedFormat: string;
  hasFrontmatter: boolean;
  frontmatter: Record<string, unknown>;
  slug: string;
  name: string;
  description: string;
  body: string;
  claudeKeys: string[];
  cursorKeys: string[];
  diagnostics: SkillDiagnostic[];
};
export function buildCodexOpenAiYaml(options: {
  slug: string;
  name?: string;
  description?: string;
  allowImplicitInvocation?: boolean;
}): string;
export function convertSkillDocument(
  raw: string,
  options?: {
    targetFormat?: ConvertibleSkillFormat;
    slug?: string;
    name?: string;
    description?: string;
    filename?: string;
    sourceFormat?: string;
    includeOpenAiYaml?: boolean;
    preserveCompatibilityNotes?: boolean;
    allowedTools?: string;
  },
): {
  slug: string;
  name: string;
  description: string;
  sourceFormat: string;
  targetFormat: ConvertibleSkillFormat;
  skillMd: string;
  extraFiles: Record<string, string>;
  diagnostics: SkillDiagnostic[];
  warnings: string[];
  changed: boolean;
};
export function buildSkillSyncMatrix(rawTargets: Record<string, unknown[]>): {
  skills: SkillMatrixRow[];
  summary: {
    total: number;
    synced: number;
    partial: number;
    diverged: number;
    legacyDrift: number;
  };
};
