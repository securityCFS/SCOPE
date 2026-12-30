import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SCOPE_SUBAGENT_PROMPT_BEGIN,
  SCOPE_SUBAGENT_PROMPT_END,
  syncClaudeMcpConfig,
  syncCodexMcpConfig,
  syncGeminiCliMcpConfig,
  syncLocalSubagentMcp,
} from "../mcp/install-subagent-mcp.mjs";
import {
  SCOPE_PROTOCOL_BEGIN,
  SCOPE_PROTOCOL_END,
  syncLocalScopeProtocol,
} from "../remote-bootstrap/scope-protocol.mjs";
import {
  readLocalAgentApiEnv,
  resolveClaudeRuntime,
  resolveCodexExecutable,
  resolveGeminiCliRuntime,
} from "./cli-discovery.mjs";

const versionCache = new Map();

function probeCliVersionCached(argv, displayPath) {
  if (!Array.isArray(argv) || !argv.length || !displayPath) return null;
  let mtimeKey = displayPath;
  try {
    const st = lstatSync(displayPath);
    mtimeKey = `${displayPath}:${st.mtimeMs}:${st.size}`;
  } catch {
    /* ignore */
  }
  if (versionCache.has(mtimeKey)) {
    return versionCache.get(mtimeKey);
  }
  try {
    const res = spawnSync(argv[0], [...argv.slice(1), "--version"], {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    });
    const text = `${res.stdout || ""}\n${res.stderr || ""}`
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    const ver = text ? text.slice(0, 120) : null;
    versionCache.set(mtimeKey, ver);
    return ver;
  } catch {
    return null;
  }
}

function decodeJwtEmail(token) {
  if (typeof token !== "string") return "";
  const parts = token.split(".");
  if (parts.length < 2) return "";
  try {
    const seg = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = seg + "=".repeat((4 - (seg.length % 4)) % 4);
    const claims = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    const authClaims =
      claims?.["https://api.openai.com/auth"] &&
      typeof claims["https://api.openai.com/auth"] === "object"
        ? claims["https://api.openai.com/auth"]
        : {};
    return String(claims?.email || authClaims?.email || "").trim().slice(0, 320);
  } catch {
    return "";
  }
}

function hasBothProtocolBlocks(filePath) {
  try {
    if (!existsSync(filePath)) return { exists: false, scopeProtocol: false, subagentMcp: false };
    const text = readFileSync(filePath, "utf8");
    return {
      exists: true,
      scopeProtocol:
        text.includes(SCOPE_PROTOCOL_BEGIN) && text.includes(SCOPE_PROTOCOL_END),
      subagentMcp:
        text.includes(SCOPE_SUBAGENT_PROMPT_BEGIN) &&
        text.includes(SCOPE_SUBAGENT_PROMPT_END),
    };
  } catch {
    return { exists: false, scopeProtocol: false, subagentMcp: false };
  }
}

function countSkillsInDir(dirPath) {
  try {
    if (!existsSync(dirPath)) return 0;
    let count = 0;
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      if (existsSync(path.join(dirPath, entry.name, "SKILL.md"))) {
        count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

function detectCodexAuth(homeDir, apiEnv) {
  if (apiEnv.OPENAI_API_KEY || apiEnv.SCOPE_CODEX_API_KEY) {
    return { loggedIn: true, authMethod: "API Key (SCOPE)", email: "" };
  }
  const authFile = path.join(homeDir, ".codex", "auth.json");
  try {
    if (existsSync(authFile)) {
      const data = JSON.parse(readFileSync(authFile, "utf8"));
      const tokens = data?.tokens && typeof data.tokens === "object" ? data.tokens : {};
      const email =
        decodeJwtEmail(tokens.id_token) ||
        decodeJwtEmail(data?.id_token) ||
        decodeJwtEmail(tokens.access_token);
      const hasApiKey = typeof data?.OPENAI_API_KEY === "string" && Boolean(data.OPENAI_API_KEY.trim());
      if (email || tokens.access_token || tokens.refresh_token || hasApiKey) {
        return {
          loggedIn: true,
          authMethod: hasApiKey && !email ? "API Key" : "ChatGPT OAuth",
          email,
        };
      }
    }
  } catch {
    /* ignore */
  }
  return { loggedIn: false, authMethod: "", email: "" };
}

function detectClaudeAuth(homeDir, apiEnv) {
  if (apiEnv.ANTHROPIC_API_KEY || apiEnv.ANTHROPIC_AUTH_TOKEN) {
    return { loggedIn: true, authMethod: "API Key (SCOPE)", email: "" };
  }
  const claudeJson = path.join(homeDir, ".claude.json");
  try {
    if (existsSync(claudeJson)) {
      const parsed = JSON.parse(readFileSync(claudeJson, "utf8"));
      const acct = parsed?.oauthAccount;
      if (acct && typeof acct === "object" && (acct.emailAddress || acct.accountUuid)) {
        return {
          loggedIn: true,
          authMethod: "Claude OAuth",
          email: String(acct.emailAddress || "").trim().slice(0, 320),
        };
      }
    }
  } catch {
    /* ignore */
  }
  const settingsJson = path.join(homeDir, ".claude", "settings.json");
  try {
    if (existsSync(settingsJson)) {
      const parsed = JSON.parse(readFileSync(settingsJson, "utf8"));
      if (parsed?.env?.ANTHROPIC_API_KEY || parsed?.env?.ANTHROPIC_AUTH_TOKEN) {
        return { loggedIn: true, authMethod: "API Key (settings.json)", email: "" };
      }
    }
  } catch {
    /* ignore */
  }
  return { loggedIn: false, authMethod: "", email: "" };
}

export function detectGeminiOrAgyAuth(
  homeDir,
  flavor,
  apiEnv = {},
  env = process.env,
  { agyArgv = null, probeCli = false } = {},
) {
  if (apiEnv.GEMINI_API_KEY || env.GEMINI_API_KEY) {
    return { loggedIn: true, authMethod: "GEMINI_API_KEY", email: "" };
  }
  if (flavor === "agy") {
    const agyDir = path.join(homeDir, ".gemini", "antigravity-cli");
    const unified = path.join(agyDir, "antigravity-oauth-token-unified");
    const legacy = path.join(agyDir, "antigravity-oauth-token");
    if (existsSync(unified)) {
      return { loggedIn: true, authMethod: "Google OAuth (AGY)", email: "" };
    }
    try {
      if (existsSync(legacy)) {
        const parsed = JSON.parse(readFileSync(legacy, "utf8"));
        const email = String(parsed?.id_token_email || parsed?.email || "").trim();
        return { loggedIn: true, authMethod: "Google OAuth (AGY)", email };
      }
    } catch {
      /* ignore */
    }
    if (probeCli && Array.isArray(agyArgv) && agyArgv.length > 0) {
      try {
        const res = spawnSync(agyArgv[0], [...agyArgv.slice(1), "login", "--status"], {
          encoding: "utf8",
          timeout: 5_000,
          windowsHide: true,
        });
        const out = `${res.stdout || ""}\n${res.stderr || ""}`;
        if (res.status === 0 && !/not\s+(?:logged|signed)\s+in/i.test(out)) {
          const emailMatch = /([a-zA-Z0-9_.+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]+)/.exec(out);
          return {
            loggedIn: true,
            authMethod: "Google OAuth (AGY)",
            email: emailMatch ? emailMatch[1].slice(0, 320) : "",
          };
        }
      } catch {
        /* ignore */
      }
    }
  }
  // Check @google/gemini-cli auth indicators without reading raw OAuth secrets.
  const accountsFile = path.join(homeDir, ".gemini", "google_accounts.json");
  try {
    if (existsSync(accountsFile)) {
      const parsed = JSON.parse(readFileSync(accountsFile, "utf8"));
      const activeEmail =
        typeof parsed?.active === "string"
          ? parsed.active.trim()
          : Array.isArray(parsed?.accounts) && typeof parsed.accounts[0] === "string"
            ? parsed.accounts[0].trim()
            : "";
      if (activeEmail) {
        return {
          loggedIn: true,
          authMethod: "Google OAuth (Gemini CLI)",
          email: activeEmail.slice(0, 320),
        };
      }
    }
  } catch {
    /* ignore */
  }
  const oauthCreds = path.join(homeDir, ".gemini", "oauth_creds.json");
  if (existsSync(oauthCreds)) {
    return { loggedIn: true, authMethod: "Google OAuth (Gemini CLI)", email: "" };
  }
  const geminiEnv = path.join(homeDir, ".gemini", ".env");
  try {
    if (existsSync(geminiEnv)) {
      const raw = readFileSync(geminiEnv, "utf8");
      if (/^\s*GEMINI_API_KEY\s*=\s*\S+/m.test(raw)) {
        return { loggedIn: true, authMethod: "API Key (~/.gemini/.env)", email: "" };
      }
    }
  } catch {
    /* ignore */
  }
  if (flavor === "desktop") {
    return { loggedIn: true, authMethod: "Antigravity Desktop", email: "" };
  }
  return { loggedIn: false, authMethod: "", email: "" };
}

export function inspectLocalPcClis({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  localAntigravity = null,
  probeVersions = true,
} = {}) {
  const apiEnv = readLocalAgentApiEnv(homeDir);
  const codexExe = resolveCodexExecutable(env, platform, arch);
  const claudeRt = resolveClaudeRuntime(env, platform);
  const geminiRt = resolveGeminiCliRuntime(env, platform, { localAntigravity });

  const codexMcp = syncCodexMcpConfig({ homeDir, mode: "status" });
  const claudeMcp = syncClaudeMcpConfig({ homeDir, mode: "status" });
  const geminiMcp = syncGeminiCliMcpConfig({ homeDir, mode: "status" });

  const codexPrompt = hasBothProtocolBlocks(path.join(homeDir, ".codex", "AGENTS.md"));
  const claudePrompt = hasBothProtocolBlocks(path.join(homeDir, ".claude", "CLAUDE.md"));
  const geminiPrompt = hasBothProtocolBlocks(path.join(homeDir, ".gemini", "GEMINI.md"));
  const agyPrompt = hasBothProtocolBlocks(path.join(homeDir, ".gemini", "config", "GEMINI.md"));

  const codexAuth = detectCodexAuth(homeDir, apiEnv);
  const claudeAuth = detectClaudeAuth(homeDir, apiEnv);
  const geminiAuth = detectGeminiOrAgyAuth(homeDir, geminiRt.flavor, apiEnv, env, {
    agyArgv: geminiRt.argv,
    probeCli: probeVersions,
  });

  const canonicalSkillsDir = path.join(homeDir, ".agents", "skills");
  const codexSkillsDir = path.join(homeDir, ".codex", "skills");
  const claudeSkillsDir = path.join(homeDir, ".claude", "skills");
  const agySkillsDir = path.join(homeDir, ".gemini", "config", "skills");
  const geminiSkillsDir = path.join(homeDir, ".gemini", "skills");

  const clis = {
    codex: {
      id: "codex",
      name: "Codex CLI",
      installed: Boolean(codexExe),
      flavor: codexExe ? "codex" : null,
      executable: codexExe,
      version:
        probeVersions && codexExe
          ? probeCliVersionCached([codexExe], codexExe)
          : null,
      loggedIn: codexAuth.loggedIn,
      authMethod: codexAuth.authMethod,
      email: codexAuth.email,
      mcpConfigured: Boolean(codexMcp.configured),
      mcpConfigPath: codexMcp.path,
      protocolConfigured: codexPrompt.scopeProtocol && codexPrompt.subagentMcp,
      instructionPath: path.join(homeDir, ".codex", "AGENTS.md"),
      skillsDir: codexSkillsDir,
      skillsCount: countSkillsInDir(codexSkillsDir) || countSkillsInDir(canonicalSkillsDir),
    },
    claude: {
      id: "claude",
      name: "Claude Code CLI",
      installed: Boolean(claudeRt.available),
      flavor: claudeRt.kind,
      executable: claudeRt.displayPath,
      version:
        probeVersions && claudeRt.available
          ? probeCliVersionCached(claudeRt.argv, claudeRt.displayPath)
          : null,
      loggedIn: claudeAuth.loggedIn,
      authMethod: claudeAuth.authMethod,
      email: claudeAuth.email,
      mcpConfigured: Boolean(claudeMcp.configured),
      mcpConfigPath: claudeMcp.path,
      protocolConfigured: claudePrompt.scopeProtocol && claudePrompt.subagentMcp,
      instructionPath: path.join(homeDir, ".claude", "CLAUDE.md"),
      skillsDir: claudeSkillsDir,
      skillsCount: countSkillsInDir(claudeSkillsDir),
    },
    gemini: {
      id: "antigravity",
      name:
        geminiRt.flavor === "agy"
          ? "Antigravity CLI (agy)"
          : geminiRt.flavor === "gemini"
            ? "Gemini CLI (@google/gemini-cli)"
            : geminiRt.flavor === "desktop"
              ? "Antigravity Desktop"
              : "Gemini / Antigravity CLI",
      installed: Boolean(geminiRt.available),
      flavor: geminiRt.flavor,
      nativeCli: Boolean(geminiRt.nativeCli),
      executable: geminiRt.displayPath,
      version:
        probeVersions && geminiRt.nativeCli
          ? probeCliVersionCached(geminiRt.argv, geminiRt.displayPath)
          : null,
      loggedIn: geminiAuth.loggedIn,
      authMethod: geminiAuth.authMethod,
      email: geminiAuth.email,
      mcpConfigured: Boolean(geminiMcp.configured),
      mcpConfigPath: geminiMcp.path,
      protocolConfigured:
        geminiPrompt.scopeProtocol &&
        geminiPrompt.subagentMcp &&
        agyPrompt.scopeProtocol &&
        agyPrompt.subagentMcp,
      instructionPath:
        geminiRt.flavor === "agy"
          ? path.join(homeDir, ".gemini", "config", "GEMINI.md")
          : path.join(homeDir, ".gemini", "GEMINI.md"),
      skillsDir: geminiRt.flavor === "agy" ? agySkillsDir : canonicalSkillsDir,
      skillsCount:
        countSkillsInDir(agySkillsDir) ||
        countSkillsInDir(geminiSkillsDir) ||
        countSkillsInDir(canonicalSkillsDir),
    },
  };

  const allUnified =
    clis.codex.mcpConfigured &&
    clis.codex.protocolConfigured &&
    clis.claude.mcpConfigured &&
    clis.claude.protocolConfigured &&
    clis.gemini.mcpConfigured &&
    clis.gemini.protocolConfigured;

  return {
    ok: true,
    platform,
    homeDir,
    allUnified,
    canonicalSkillsDir,
    canonicalSkillsCount: countSkillsInDir(canonicalSkillsDir),
    clis,
  };
}

const BUNDLED_SKILLS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "skills",
);

export function seedBundledScopeSkills(homeDir, bundledDir = BUNDLED_SKILLS_DIR) {
  if (!existsSync(bundledDir)) return [];
  const canonicalDir = path.join(homeDir, ".agents", "skills");
  mkdirSync(canonicalDir, { recursive: true });
  const seeded = [];
  for (const entry of readdirSync(bundledDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const srcDir = path.join(bundledDir, entry.name);
    if (!existsSync(path.join(srcDir, "SKILL.md"))) continue;
    const destDir = path.join(canonicalDir, entry.name);
    try {
      cpSync(srcDir, destDir, { recursive: true, force: true });
      seeded.push(entry.name);
    } catch {
      /* ignore read-only or custom symlinked destination */
    }
  }
  return seeded;
}

function mirrorCanonicalSkills(homeDir, platform = process.platform) {
  const canonicalDir = path.join(homeDir, ".agents", "skills");
  const targetRoots = [
    path.join(homeDir, ".codex", "skills"),
    path.join(homeDir, ".claude", "skills"),
    path.join(homeDir, ".gemini", "config", "skills"),
  ];
  mkdirSync(canonicalDir, { recursive: true });
  for (const root of targetRoots) {
    mkdirSync(root, { recursive: true });
  }
  let mirrored = 0;
  for (const entry of readdirSync(canonicalDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const srcSkillDir = path.join(canonicalDir, entry.name);
    if (!existsSync(path.join(srcSkillDir, "SKILL.md"))) continue;
    for (const root of targetRoots) {
      const destSkillDir = path.join(root, entry.name);
      if (existsSync(destSkillDir)) continue;
      try {
        if (platform === "win32") {
          symlinkSync(srcSkillDir, destSkillDir, "junction");
        } else {
          symlinkSync(path.relative(root, srcSkillDir), destSkillDir, "dir");
        }
        mirrored += 1;
      } catch {
        try {
          cpSync(srcSkillDir, destSkillDir, { recursive: true });
          mirrored += 1;
        } catch {
          /* ignore */
        }
      }
    }
  }
  return mirrored;
}

export async function unifyLocalPcClis({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  operatorName = "",
  localAntigravity = null,
} = {}) {
  const mcpSync = syncLocalSubagentMcp({
    homeDir,
    mode: "install",
    env,
    platform,
  });
  const protocolSync = await syncLocalScopeProtocol(homeDir, {
    operatorName,
    includeGeminiCli: true,
  });
  const seededSkills = seedBundledScopeSkills(homeDir);
  const mirroredSkills = mirrorCanonicalSkills(homeDir, platform);
  const status = inspectLocalPcClis({
    homeDir,
    env,
    platform,
    arch,
    localAntigravity,
    probeVersions: true,
  });
  return {
    ...status,
    syncedAt: new Date().toISOString(),
    mcpSync,
    protocolSync,
    seededSkills,
    mirroredSkills,
  };
}

export function localCliRoutes({
  inspect,
  unify,
  readJsonBody,
  jsonResponse,
  onSynced = null,
}) {
  return async function handleLocalClis(request, response, url) {
    if (request.method === "GET" && url.pathname === "/api/local-clis") {
      try {
        if (url.searchParams.get("refresh") === "1") {
          versionCache.clear();
        }
        const report = await inspect();
        jsonResponse(response, 200, report);
      } catch (error) {
        jsonResponse(response, 500, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return true;
    }

    if (request.method === "POST" && url.pathname === "/api/local-clis/sync") {
      try {
        const body = await readJsonBody(request).catch(() => ({}));
        const report = await unify(body || {});
        if (typeof onSynced === "function") {
          void Promise.resolve(onSynced()).catch(() => {});
        }
        jsonResponse(response, 200, report);
      } catch (error) {
        jsonResponse(response, 500, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return true;
    }

    return false;
  };
}
