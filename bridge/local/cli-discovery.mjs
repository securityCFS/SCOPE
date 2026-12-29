import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

function resolveHomeDir(env = process.env, platform = process.platform) {
  const fallback = env === process.env ? os.homedir() : "";
  if (platform === "win32") {
    return env.USERPROFILE || env.HOME || fallback;
  }
  return env.HOME || env.USERPROFILE || fallback;
}

function isRegularExecutableFile(filePath, platform = process.platform) {
  try {
    if (!filePath || !path.isAbsolute(filePath)) return false;
    if (platform === "win32" && /\.(cmd|bat|ps1)$/i.test(filePath)) return false;
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function parseSemverRank(version) {
  const raw = String(version || "").trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(raw);
  if (!match) return [0, 0, 0, 0, ""];
  const major = Number(match[1]) || 0;
  const minor = Number(match[2]) || 0;
  const patch = Number(match[3]) || 0;
  const prerelease = match[4] || "";
  // Stable releases outrank pre-releases of the same major.minor.patch.
  return [major, minor, patch, prerelease ? 0 : 1, prerelease];
}

function compareSemverRank(a, b) {
  for (let i = 0; i < 4; i += 1) {
    if (a[i] !== b[i]) return b[i] - a[i];
  }
  if (a[4] !== b[4]) return String(b[4]).localeCompare(String(a[4]));
  return 0;
}

function inferPackageVersionNearBinary(filePath) {
  let current = path.dirname(filePath);
  for (let depth = 0; depth < 6; depth += 1) {
    const pkgPath = path.join(current, "package.json");
    try {
      if (existsSync(pkgPath) && statSync(pkgPath).isFile()) {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const pkgName = String(pkg?.name || "");
        if (
          pkgName.startsWith("@openai/codex") &&
          typeof pkg?.version === "string" &&
          pkg.version.trim()
        ) {
          return pkg.version.trim();
        }
      }
    } catch {
      /* ignore unreadable package.json */
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return "";
}

function pathDirectories(env = process.env, platform = process.platform) {
  const raw = env.PATH || env.Path || "";
  const sep = platform === "win32" ? ";" : ":";
  const seen = new Set();
  const out = [];
  for (const part of raw.split(sep)) {
    const clean = part.replace(/^"|"$/g, "").trim();
    if (!clean || !path.isAbsolute(clean)) continue;
    const key = platform === "win32" ? clean.toLowerCase() : clean;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function npmCodexBinaries(directory, arch = process.arch) {
  const target = { x64: "x86_64", arm64: "aarch64" }[arch];
  if (!target || !directory) return [];
  const triple = `${target}-pc-windows-msvc`;
  const packageRoot = path.join(directory, "node_modules", "@openai");
  const candidates = [];

  // 1. Try Node module resolution relative to @openai/codex/bin/codex.js if present.
  const codexEntry = path.join(packageRoot, "codex", "bin", "codex.js");
  if (existsSync(codexEntry)) {
    try {
      const req = createRequire(codexEntry);
      const platformPkgJson = req.resolve(`@openai/codex-win32-${arch}/package.json`);
      candidates.push(
        path.join(path.dirname(platformPkgJson), "vendor", triple, "bin", "codex.exe"),
      );
    } catch {
      /* fall through to filesystem layout checks */
    }
  }

  // 2. Standard global/local node_modules layouts.
  candidates.push(
    path.join(
      packageRoot,
      "codex",
      "node_modules",
      "@openai",
      `codex-win32-${arch}`,
      "vendor",
      triple,
      "bin",
      "codex.exe",
    ),
    path.join(packageRoot, `codex-win32-${arch}`, "vendor", triple, "bin", "codex.exe"),
    path.join(packageRoot, "codex", "vendor", triple, "bin", "codex.exe"),
  );

  // 3. Staged npm directories (e.g. `@openai/.codex-XXXX` left by interrupted npm global upgrades).
  try {
    if (existsSync(packageRoot) && statSync(packageRoot).isDirectory()) {
      for (const entry of readdirSync(packageRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith(".codex-") && !entry.name.startsWith(".codex-win32")) {
          candidates.push(
            path.join(
              packageRoot,
              entry.name,
              "node_modules",
              "@openai",
              `codex-win32-${arch}`,
              "vendor",
              triple,
              "bin",
              "codex.exe",
            ),
            path.join(packageRoot, entry.name, "vendor", triple, "bin", "codex.exe"),
          );
        } else if (entry.name.startsWith(`.codex-win32-${arch}`)) {
          candidates.push(
            path.join(packageRoot, entry.name, "vendor", triple, "bin", "codex.exe"),
          );
        }
      }
    }
  } catch {
    /* ignore */
  }

  return candidates;
}

function ideExtensionCodexBinaries(homeDir, platform, arch) {
  if (!homeDir) return [];
  const subDir =
    platform === "win32"
      ? `windows-${arch === "arm64" ? "aarch64" : "x86_64"}`
      : platform === "darwin"
        ? `macos-${arch === "arm64" ? "aarch64" : "x86_64"}`
        : `linux-${arch === "arm64" ? "aarch64" : "x86_64"}`;
  const exeName = platform === "win32" ? "codex.exe" : "codex";
  const found = [];
  for (const ideDir of [".vscode", ".cursor", ".windsurf"]) {
    const extRoot = path.join(homeDir, ideDir, "extensions");
    try {
      if (!existsSync(extRoot) || !statSync(extRoot).isDirectory()) continue;
      for (const entry of readdirSync(extRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.toLowerCase().startsWith("openai.chatgpt-")) {
          continue;
        }
        found.push(path.join(extRoot, entry.name, "bin", subDir, exeName));
      }
    } catch {
      /* ignore */
    }
  }
  return found;
}

/**
 * Resolve the native Codex CLI binary without ever executing a `.cmd`/`.ps1` shim.
 */
export function resolveCodexExecutable(
  env = process.env,
  platform = process.platform,
  arch = process.arch,
) {
  const explicit = String(env.SCOPE_LOCAL_CODEX || "").trim();
  if (explicit) {
    const explicitCandidates = [
      explicit,
      ...(platform === "win32" && /[\\/]codex\.(cmd|ps1|bat)$/i.test(explicit)
        ? npmCodexBinaries(path.dirname(explicit), arch)
        : []),
    ];
    return (
      explicitCandidates.find((file) => isRegularExecutableFile(file, platform)) || null
    );
  }

  const homeDir = resolveHomeDir(env, platform);
  const dirs = pathDirectories(env, platform);
  const exeName = platform === "win32" ? "codex.exe" : "codex";

  // Direct binary on PATH takes immediate precedence (preserves PATH overrides & unit test mocks).
  for (const dir of dirs) {
    const direct = path.join(dir, exeName);
    if (isRegularExecutableFile(direct, platform)) {
      return direct;
    }
  }

  if (platform !== "win32") {
    const posixFallbacks = [
      homeDir ? path.join(homeDir, ".local", "bin", "codex") : "",
      homeDir
        ? path.join(
            homeDir,
            ".codex",
            "packages",
            "app-server-daemon",
            "current",
            "bin",
            "codex",
          )
        : "",
      homeDir ? path.join(homeDir, ".npm-global", "bin", "codex") : "",
      homeDir ? path.join(homeDir, ".bun", "bin", "codex") : "",
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
    ].filter(Boolean);
    if (homeDir) {
      const nvmRoot = path.join(homeDir, ".nvm", "versions", "node");
      try {
        if (existsSync(nvmRoot) && statSync(nvmRoot).isDirectory()) {
          for (const entry of readdirSync(nvmRoot).sort().reverse()) {
            posixFallbacks.push(path.join(nvmRoot, entry, "bin", "codex"));
          }
        }
      } catch {
        /* ignore */
      }
    }
    for (const candidate of [
      ...posixFallbacks,
      ...ideExtensionCodexBinaries(homeDir, platform, arch),
    ]) {
      if (isRegularExecutableFile(candidate, platform)) return candidate;
    }
    return null;
  }

  // Windows: collect all npm / installer / tooling / extension native codex.exe binaries and pick highest version.
  const winRoots = [...dirs];
  if (env.APPDATA) winRoots.push(path.join(env.APPDATA, "npm"));
  if (env.LOCALAPPDATA) {
    winRoots.push(
      path.join(env.LOCALAPPDATA, "algorithm-ops", "acp-tooling"),
      path.join(env.LOCALAPPDATA, "pnpm", "global", "5"),
    );
  }
  if (env.NVM_SYMLINK && path.isAbsolute(env.NVM_SYMLINK)) {
    winRoots.push(env.NVM_SYMLINK);
  }

  const standaloneCandidates = [
    ...winRoots.flatMap((dir) => [
      path.join(dir, "codex.exe"),
      ...npmCodexBinaries(dir, arch),
    ]),
    ...(env.LOCALAPPDATA
      ? [
          path.join(env.LOCALAPPDATA, "OpenAI", "Codex", "bin", "codex.exe"),
          path.join(env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "codex.exe"),
        ]
      : []),
    ...(homeDir
      ? [
          path.join(
            homeDir,
            ".codex",
            "packages",
            "app-server-daemon",
            "current",
            "bin",
            "codex.exe",
          ),
          ...(() => {
            const relRoot = path.join(
              homeDir,
              ".codex",
              "packages",
              "app-server-daemon",
              "releases",
            );
            try {
              if (!existsSync(relRoot) || !statSync(relRoot).isDirectory()) return [];
              return readdirSync(relRoot, { withFileTypes: true })
                .filter((e) => e.isDirectory())
                .sort((a, b) => b.name.localeCompare(a.name))
                .map((e) => path.join(relRoot, e.name, "bin", "codex.exe"));
            } catch {
              return [];
            }
          })(),
          path.join(homeDir, ".local", "bin", "codex.exe"),
          path.join(homeDir, ".bun", "bin", "codex.exe"),
        ]
      : []),
  ];
  const extensionCandidates = ideExtensionCodexBinaries(homeDir, platform, arch);
  const rawCandidates = [
    ...standaloneCandidates.map((file) => ({ file, tier: 0 })),
    ...extensionCandidates.map((file) => ({ file, tier: 1 })),
  ];

  const valid = [];
  const seen = new Set();
  for (let index = 0; index < rawCandidates.length; index += 1) {
    const { file: candidate, tier } = rawCandidates[index];
    if (!isRegularExecutableFile(candidate, platform)) continue;
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const version = inferPackageVersionNearBinary(candidate);
    valid.push({
      file: candidate,
      tier,
      rank: parseSemverRank(version),
      index,
    });
  }
  if (!valid.length) return null;
  valid.sort(
    (a, b) =>
      a.tier - b.tier || compareSemverRank(a.rank, b.rank) || a.index - b.index,
  );
  return valid[0].file;
}

/**
 * Resolve local Claude Code CLI (`claude` / `claude.exe` or `@anthropic-ai/claude-code/cli.js`).
 */
export function resolveClaudeRuntime(
  env = process.env,
  platform = process.platform,
  { configuredExecutable = "", nodePath = process.execPath } = {},
) {
  const custom = String(env.SCOPE_LOCAL_CLAUDE || configuredExecutable || "").trim();
  const homeDir = resolveHomeDir(env, platform);
  const dirs = pathDirectories(env, platform);

  if (custom && custom !== "claude") {
    if (/\.c?js$/i.test(custom) && path.isAbsolute(custom) && existsSync(custom)) {
      return {
        available: true,
        kind: "node-script",
        executable: nodePath,
        scriptPath: custom,
        argv: [nodePath, custom],
        displayPath: custom,
      };
    }
    if (isRegularExecutableFile(custom, platform)) {
      return {
        available: true,
        kind: "binary",
        executable: custom,
        scriptPath: null,
        argv: [custom],
        displayPath: custom,
      };
    }
  }

  const exeNames = platform === "win32" ? ["claude.exe"] : ["claude"];
  const binaryCandidates = [
    ...dirs.flatMap((dir) => exeNames.map((name) => path.join(dir, name))),
    ...(homeDir
      ? exeNames.flatMap((name) => [
          path.join(homeDir, ".local", "bin", name),
          path.join(homeDir, ".npm-global", "bin", name),
          path.join(homeDir, ".bun", "bin", name),
        ])
      : []),
    ...(platform === "win32" && env.LOCALAPPDATA
      ? [
          path.join(env.LOCALAPPDATA, "Programs", "claude", "claude.exe"),
          path.join(env.LOCALAPPDATA, "AnthropicClaude", "claude.exe"),
        ]
      : [
          "/opt/homebrew/bin/claude",
          "/usr/local/bin/claude",
        ]),
  ];

  for (const candidate of binaryCandidates) {
    if (isRegularExecutableFile(candidate, platform)) {
      return {
        available: true,
        kind: "binary",
        executable: candidate,
        scriptPath: null,
        argv: [candidate],
        displayPath: candidate,
      };
    }
  }

  // npm JS fallback (@anthropic-ai/claude-code/cli.js) on Windows or custom npm prefix.
  const npmRoots = [...dirs];
  if (platform === "win32" && env.APPDATA) {
    npmRoots.push(path.join(env.APPDATA, "npm"));
  }
  if (platform === "win32" && env.LOCALAPPDATA) {
    npmRoots.push(path.join(env.LOCALAPPDATA, "algorithm-ops", "claude-tooling"));
  }
  if (homeDir) {
    npmRoots.push(path.join(homeDir, ".npm-global", "lib"));
  }
  for (const root of npmRoots) {
    const cliJs = path.join(root, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
    if (isRegularExecutableFile(cliJs, platform)) {
      return {
        available: true,
        kind: "node-script",
        executable: nodePath,
        scriptPath: cliJs,
        argv: [nodePath, cliJs],
        displayPath: cliJs,
      };
    }
  }

  return {
    available: false,
    kind: null,
    executable: null,
    scriptPath: null,
    argv: [],
    displayPath: null,
  };
}

function findGeminiCliScriptInRoot(root, platform) {
  if (!root) return null;
  const candidates = [
    path.join(root, "node_modules", "@google", "gemini-cli", "bundle", "gemini.js"),
    path.join(root, "node_modules", "@google", "gemini-cli", "dist", "index.js"),
    path.join(root, "lib", "node_modules", "@google", "gemini-cli", "bundle", "gemini.js"),
    path.join(root, "lib", "node_modules", "@google", "gemini-cli", "dist", "index.js"),
  ];
  return candidates.find((file) => isRegularExecutableFile(file, platform)) || null;
}

/**
 * Resolve local Gemini / Antigravity runtime on PC:
 * 1. `agy` CLI (`flavor: "agy"`) — Antigravity native ACP v1 CLI
 * 2. `gemini` CLI (`flavor: "gemini"`) — Google `@google/gemini-cli` native ACP v1 CLI (`gemini --acp`)
 * 3. `LocalAntigravityRuntime` (`flavor: "desktop"`) — Antigravity Desktop `ConversationService` fallback
 */
export function resolveGeminiCliRuntime(
  env = process.env,
  platform = process.platform,
  {
    configuredExecutable = "",
    localAntigravity = null,
    nodePath = process.execPath,
    preferFlavor = "",
  } = {},
) {
  const homeDir = resolveHomeDir(env, platform);
  const dirs = pathDirectories(env, platform);
  const explicitAgy = String(env.SCOPE_LOCAL_AGY || "").trim();
  const explicitGemini = String(env.SCOPE_LOCAL_GEMINI || "").trim();
  const custom = String(configuredExecutable || "").trim();
  const requestedFlavor = String(preferFlavor || "").trim().toLowerCase();
  const preferGemini =
    requestedFlavor === "gemini" ||
    (requestedFlavor !== "agy" &&
      (Boolean(explicitGemini && !explicitAgy) ||
        env.SCOPE_LOCAL_GEMINI_PREFER === "1" ||
        /(?:^|[\\/])gemini(?:\.(?:exe|cmd|js|mjs))?$/i.test(custom)));

  const probeAgy = () => {
    const directCustom =
      explicitAgy || (custom && custom !== "agy" && !preferGemini ? custom : "");
    if (directCustom && isRegularExecutableFile(directCustom, platform)) {
      return {
        available: true,
        flavor: "agy",
        label: "Antigravity CLI (agy)",
        kind: "binary",
        executable: directCustom,
        scriptPath: null,
        argv: [directCustom],
        displayPath: directCustom,
        nativeCli: true,
      };
    }
    const exeName = platform === "win32" ? "agy.exe" : "agy";
    const candidates = [
      ...dirs.map((dir) => path.join(dir, exeName)),
      ...(platform === "win32" && env.LOCALAPPDATA
        ? [
            path.join(env.LOCALAPPDATA, "agy", "bin", "agy.exe"),
            path.join(env.LOCALAPPDATA, "Programs", "Antigravity", "bin", "agy.exe"),
          ]
        : []),
      ...(homeDir
        ? [
            ...(platform === "win32"
              ? [path.join(homeDir, "AppData", "Local", "agy", "bin", "agy.exe")]
              : []),
            path.join(homeDir, ".local", "bin", exeName),
            path.join(homeDir, ".npm-global", "bin", exeName),
          ]
        : []),
      ...(platform === "win32" ? [] : ["/opt/homebrew/bin/agy", "/usr/local/bin/agy"]),
    ];
    const hit = candidates.find((file) => isRegularExecutableFile(file, platform));
    if (!hit) return null;
    return {
      available: true,
      flavor: "agy",
      label: "Antigravity CLI (agy)",
      kind: "binary",
      executable: hit,
      scriptPath: null,
      argv: [hit],
      displayPath: hit,
      nativeCli: true,
    };
  };

  const probeGemini = () => {
    const directCustom = explicitGemini || (preferGemini && custom !== "gemini" ? custom : "");
    if (directCustom) {
      if (/\.m?js$/i.test(directCustom) && isRegularExecutableFile(directCustom, platform)) {
        return {
          available: true,
          flavor: "gemini",
          label: "Gemini CLI (@google/gemini-cli)",
          kind: "node-script",
          executable: nodePath,
          scriptPath: directCustom,
          argv: [nodePath, directCustom],
          displayPath: directCustom,
          nativeCli: true,
        };
      }
      if (
        platform === "win32" &&
        /[\\/]gemini\.(cmd|ps1|bat)$/i.test(directCustom)
      ) {
        const script = findGeminiCliScriptInRoot(path.dirname(directCustom), platform);
        if (script) {
          return {
            available: true,
            flavor: "gemini",
            label: "Gemini CLI (@google/gemini-cli)",
            kind: "node-script",
            executable: nodePath,
            scriptPath: script,
            argv: [nodePath, script],
            displayPath: script,
            nativeCli: true,
          };
        }
      }
      if (isRegularExecutableFile(directCustom, platform)) {
        return {
          available: true,
          flavor: "gemini",
          label: "Gemini CLI (@google/gemini-cli)",
          kind: "binary",
          executable: directCustom,
          scriptPath: null,
          argv: [directCustom],
          displayPath: directCustom,
          nativeCli: true,
        };
      }
    }

    if (platform !== "win32") {
      const posixCandidates = [
        ...dirs.map((dir) => path.join(dir, "gemini")),
        ...(homeDir
          ? [
              path.join(homeDir, ".local", "bin", "gemini"),
              path.join(homeDir, ".npm-global", "bin", "gemini"),
              path.join(homeDir, ".bun", "bin", "gemini"),
            ]
          : []),
        "/opt/homebrew/bin/gemini",
        "/usr/local/bin/gemini",
      ];
      const posixBin = posixCandidates.find((file) =>
        isRegularExecutableFile(file, platform),
      );
      if (posixBin) {
        return {
          available: true,
          flavor: "gemini",
          label: "Gemini CLI (@google/gemini-cli)",
          kind: "binary",
          executable: posixBin,
          scriptPath: null,
          argv: [posixBin],
          displayPath: posixBin,
          nativeCli: true,
        };
      }
    } else {
      for (const dir of dirs) {
        const exeHit = path.join(dir, "gemini.exe");
        if (isRegularExecutableFile(exeHit, platform)) {
          return {
            available: true,
            flavor: "gemini",
            label: "Gemini CLI (@google/gemini-cli)",
            kind: "binary",
            executable: exeHit,
            scriptPath: null,
            argv: [exeHit],
            displayPath: exeHit,
            nativeCli: true,
          };
        }
        const jsFromDir = findGeminiCliScriptInRoot(dir, platform);
        if (jsFromDir) {
          return {
            available: true,
            flavor: "gemini",
            label: "Gemini CLI (@google/gemini-cli)",
            kind: "node-script",
            executable: nodePath,
            scriptPath: jsFromDir,
            argv: [nodePath, jsFromDir],
            displayPath: jsFromDir,
            nativeCli: true,
          };
        }
      }
    }

    const scriptRoots = [
      ...(platform === "win32" && env.APPDATA ? [path.join(env.APPDATA, "npm")] : []),
      ...(platform === "win32" && env.LOCALAPPDATA
        ? [
            path.join(env.LOCALAPPDATA, "algorithm-ops", "gemini-tooling"),
            path.join(env.LOCALAPPDATA, "pnpm", "global", "5"),
          ]
        : []),
      ...(homeDir
        ? [
            path.join(homeDir, ".npm-global"),
            path.join(homeDir, ".local", "share", "pnpm", "global", "5"),
          ]
        : []),
      "/opt/homebrew",
      "/usr/local",
    ];
    for (const root of scriptRoots) {
      const script = findGeminiCliScriptInRoot(root, platform);
      if (script) {
        return {
          available: true,
          flavor: "gemini",
          label: "Gemini CLI (@google/gemini-cli)",
          kind: "node-script",
          executable: nodePath,
          scriptPath: script,
          argv: [nodePath, script],
          displayPath: script,
          nativeCli: true,
        };
      }
    }
    return null;
  };

  if (requestedFlavor === "agy") {
    const agyHit = probeAgy();
    if (agyHit) return agyHit;
  } else if (requestedFlavor === "gemini") {
    const geminiHit = probeGemini();
    if (geminiHit) return geminiHit;
  } else {
    const ordered = preferGemini ? [probeGemini, probeAgy] : [probeAgy, probeGemini];
    for (const probe of ordered) {
      const found = probe();
      if (found) return found;
    }
  }

  const desktopAvailable = Boolean(
    typeof localAntigravity === "function"
      ? localAntigravity()
      : localAntigravity?.isAvailable?.(),
  );
  if (desktopAvailable) {
    return {
      available: true,
      flavor: "desktop",
      label: "Antigravity Desktop",
      kind: "desktop",
      executable: null,
      scriptPath: null,
      argv: [],
      displayPath: "Antigravity Desktop (ConversationService)",
      nativeCli: false,
    };
  }

  return {
    available: false,
    flavor: null,
    label: "Gemini / Antigravity CLI",
    kind: null,
    executable: null,
    scriptPath: null,
    argv: [],
    displayPath: null,
    nativeCli: false,
  };
}

/**
 * Read `~/.config/scope/agent-api.json` directly into process environment key-values
 * so Windows `@local` receives Agent API relay configurations without needing `bash`.
 */
export function readLocalAgentApiEnv(homeDir = os.homedir()) {
  const out = {};
  if (!homeDir) return out;
  const stateFile = path.join(homeDir, ".config", "scope", "agent-api.json");
  try {
    if (!existsSync(stateFile) || lstatSync(stateFile).isSymbolicLink()) return out;
    const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
    const providers = parsed?.providers;
    if (!providers || typeof providers !== "object") return out;

    const claude = providers.claude;
    if (claude && claude.enabled) {
      if (claude.apiKey) {
        const keyName =
          claude.authStyle === "bearer" ? "ANTHROPIC_AUTH_TOKEN" : "ANTHROPIC_API_KEY";
        out[keyName] = String(claude.apiKey);
      }
      if (claude.baseUrl) out.ANTHROPIC_BASE_URL = String(claude.baseUrl);
      if (claude.model) out.ANTHROPIC_MODEL = String(claude.model);
      if (claude.extraEnv && typeof claude.extraEnv === "object") {
        for (const [k, v] of Object.entries(claude.extraEnv)) {
          if (k && v !== undefined && v !== null && String(v) !== "") out[k] = String(v);
        }
      }
    }

    const codex = providers.codex;
    if (codex && codex.enabled) {
      if (codex.apiKey) {
        out.OPENAI_API_KEY = String(codex.apiKey);
        out.SCOPE_CODEX_API_KEY = String(codex.apiKey);
      }
      if (codex.baseUrl) out.OPENAI_BASE_URL = String(codex.baseUrl);
      if (codex.extraEnv && typeof codex.extraEnv === "object") {
        for (const [k, v] of Object.entries(codex.extraEnv)) {
          if (k && v !== undefined && v !== null && String(v) !== "") out[k] = String(v);
        }
      }
    }

    const agy = providers.antigravity;
    if (agy && agy.enabled) {
      if (agy.apiKey) out.GEMINI_API_KEY = String(agy.apiKey);
      if (agy.baseUrl) out.GOOGLE_GEMINI_BASE_URL = String(agy.baseUrl);
      if (agy.model) out.GEMINI_MODEL = String(agy.model);
      if (agy.extraEnv && typeof agy.extraEnv === "object") {
        for (const [k, v] of Object.entries(agy.extraEnv)) {
          if (k && v !== undefined && v !== null && String(v) !== "") out[k] = String(v);
        }
      }
    }
  } catch {
    /* ignore missing or malformed agent-api.json */
  }
  return out;
}
