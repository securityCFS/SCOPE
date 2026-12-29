import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LOCAL_HOST } from "../../lib/execution-host.js";
import { LocalSystemMetrics } from "./system-metrics.mjs";
import { prepareProfileHome } from "../remote-profile-home.mjs";
import { LocalJsonlChild } from "./transport.mjs";
import {
  readLocalAgentApiEnv,
  resolveClaudeRuntime,
  resolveCodexExecutable,
  resolveGeminiCliRuntime,
} from "./executable.mjs";
export {
  resolveClaudeRuntime,
  resolveCodexExecutable,
  resolveGeminiCliRuntime,
} from "./executable.mjs";

const PROFILE_SLUG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

function validateProfileSlug(slug) {
  const value = typeof slug === "string" ? slug.trim() : "";
  if (!PROFILE_SLUG_PATTERN.test(value)) {
    throw new Error("Profile 标识无效");
  }
  return value;
}

async function prepareWindowsProfileHome(validated, { env = process.env } = {}) {
  const homeDir = env.USERPROFILE || env.HOME || os.homedir();
  const codexRoot = path.join(homeDir, ".codex");
  const profileHome = path.join(
    codexRoot,
    "scope-auth-profiles",
    validated,
    "home",
  );
  const sharedLocks = path.join(codexRoot, "thread-writer-locks");
  await mkdir(profileHome, { recursive: true });
  await mkdir(sharedLocks, { recursive: true });

  const profileLocks = path.join(profileHome, "thread-writer-locks");
  const existingLocks = await lstat(profileLocks).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existingLocks && !existingLocks.isSymbolicLink()) {
    await rmdir(profileLocks).catch(() => {
      throw new Error("Profile has private writer locks; refusing unsafe history sharing");
    });
  }
  if (!existsSync(profileLocks)) {
    await symlink(sharedLocks, profileLocks, "junction").catch(() => {});
  }
  const [resolvedProfileLocks, resolvedSharedLocks] = await Promise.all([
    realpath(profileLocks),
    realpath(sharedLocks),
  ]);
  if (resolvedProfileLocks.toLowerCase() !== resolvedSharedLocks.toLowerCase()) {
    throw new Error("Profile writer lock directory mismatch");
  }

  for (const sharedDir of ["skills", "memories", "sessions", "archived_sessions"]) {
    const src = path.join(codexRoot, sharedDir);
    const dest = path.join(profileHome, sharedDir);
    const srcStat = await lstat(src).catch(() => null);
    if (!srcStat || (!srcStat.isDirectory() && !srcStat.isSymbolicLink())) continue;
    const destStat = await lstat(dest).catch(() => null);
    if (!destStat) {
      await symlink(src, dest, "junction").catch(() => {});
    }
  }

  for (const sharedFile of ["config.toml", "AGENTS.md"]) {
    const src = path.join(codexRoot, sharedFile);
    const dest = path.join(profileHome, sharedFile);
    const srcStat = await lstat(src).catch(() => null);
    if (!srcStat || !srcStat.isFile()) continue;
    const destStat = await lstat(dest).catch(() => null);
    if (!destStat) {
      await symlink(src, dest, "file")
        .catch(() => link(src, dest))
        .catch(() => copyFile(src, dest))
        .catch(() => {});
    }
  }

  return profileHome;
}

export async function prepareLocalProfileHome(
  slug,
  { env = process.env, platform = process.platform } = {},
) {
  const validated = validateProfileSlug(slug);
  if (platform === "win32") {
    return prepareWindowsProfileHome(validated, { env });
  }
  const script = [
    "set -eu",
    ...prepareProfileHome(validated),
    'mkdir -p "$HOME/.codex/thread-writer-locks"',
    'if test -d "$app_codex_home/thread-writer-locks" && test ! -L "$app_codex_home/thread-writer-locks"; then',
    '  rmdir "$app_codex_home/thread-writer-locks" 2>/dev/null || { echo "Profile has private writer locks; refusing unsafe history sharing" >&2; exit 77; }',
    "fi",
    'if test ! -L "$app_codex_home/thread-writer-locks"; then ln -s "$HOME/.codex/thread-writer-locks" "$app_codex_home/thread-writer-locks" 2>/dev/null || test -L "$app_codex_home/thread-writer-locks"; fi',
    'test "$(readlink -f "$app_codex_home/thread-writer-locks")" = "$(readlink -f "$HOME/.codex/thread-writer-locks")" || { echo "Profile writer lock directory mismatch" >&2; exit 77; }',
    "for scope_shared in config.toml AGENTS.md skills memories sessions archived_sessions; do",
    '  if test ! -e "$app_codex_home/$scope_shared" && test ! -L "$app_codex_home/$scope_shared" && test -e "$HOME/.codex/$scope_shared"; then',
    '    ln -s "$HOME/.codex/$scope_shared" "$app_codex_home/$scope_shared" 2>/dev/null || test -e "$app_codex_home/$scope_shared"',
    "  fi",
    "done",
    'printf "%s" "$app_codex_home"',
  ].join("\n");
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", script], {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    child.on("error", (error) => reject(error));
    child.on("close", (code) => {
      const out = Buffer.concat(stdout).toString("utf8").trim();
      const err = Buffer.concat(stderr).toString("utf8").trim();
      if (code !== 0 || !out) {
        reject(new Error(err || `准备本机 Profile 目录失败 (exit ${code ?? 1})`));
        return;
      }
      resolve(out);
    });
  });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function ready(url) {
  try {
    return (
      await fetch(url.replace("ws:", "http:") + "/readyz", {
        signal: AbortSignal.timeout(700),
      })
    ).ok;
  } catch {
    return false;
  }
}

export class LocalCodexRuntime {
  constructor(
    stateDir,
    options = {},
  ) {
    const {
      defaultCwd = process.cwd(),
      localAntigravityAvailable = null,
    } = options;
    this.directory = path.join(stateDir, "local-codex");
    this.explicitExecutable = Object.prototype.hasOwnProperty.call(
      options,
      "executable",
    );
    this.executable = this.explicitExecutable
      ? options.executable
      : resolveCodexExecutable();
    this.defaultCwd = defaultCwd;
    this.localAntigravityAvailable = localAntigravityAvailable;
    this.startingByKey = new Map();
    this.systemMetrics = new LocalSystemMetrics();
  }
  resolveExecutable() {
    if (this.explicitExecutable) return this.executable;
    if (this.executable && existsSync(this.executable)) return this.executable;
    this.executable = resolveCodexExecutable();
    return this.executable;
  }
  async refreshMetrics(options) {
    try {
      await this.systemMetrics.refresh(options);
    } catch {
      // Keep local host healthy even if local metrics probing fails.
    }
  }
  host() {
    const codexExe = this.resolveExecutable();
    const localAntigravity = Boolean(
      typeof this.localAntigravityAvailable === "function"
        ? this.localAntigravityAvailable()
        : this.localAntigravityAvailable,
    );
    const claudeRuntime = resolveClaudeRuntime();
    const geminiRuntime = resolveGeminiCliRuntime(process.env, process.platform, {
      localAntigravity: () => localAntigravity,
    });
    const codexAvailable = Boolean(codexExe);
    const claudeAvailable =
      process.platform !== "win32" ? true : Boolean(claudeRuntime.available);
    const antigravityAvailable =
      process.platform !== "win32"
        ? true
        : Boolean(geminiRuntime.available || localAntigravity);
    const anyLocalCliAvailable = this.explicitExecutable
      ? codexAvailable
      : codexAvailable || Boolean(claudeRuntime.available) || Boolean(geminiRuntime.available);

    return {
      alias: LOCAL_HOST,
      label: "本机",
      kind: "local",
      defaultCwd: this.defaultCwd,
      reachable: anyLocalCliAvailable,
      nativeCliSupported: true,
      localProviders: {
        codex: codexAvailable,
        claude: claudeAvailable,
        antigravity: antigravityAvailable,
      },
      localCliFlavors: {
        codex: codexAvailable ? "codex" : null,
        claude: claudeRuntime.available ? claudeRuntime.kind : null,
        antigravity: geminiRuntime.flavor,
      },
      hostname: os.hostname(),
      latencyMs: 0,
      error: anyLocalCliAvailable
        ? null
        : "未找到本机 Codex / Claude / Gemini CLI，请安装 CLI 或设置 SCOPE_LOCAL_CODEX / SCOPE_LOCAL_CLAUDE / SCOPE_LOCAL_GEMINI",
      processes: [],
      panes: [],
      sessions: [],
      agents: [],
      gpus: this.systemMetrics.gpus(),
      cpu: this.systemMetrics.cpu(),
      stale: false,
      inventoryUpdatedAt: new Date().toISOString(),
    };
  }
  probe({ profile = "", codexHome = "", forceFileAuth = false } = {}) {
    const exe = this.resolveExecutable();
    if (!exe) {
      throw new Error(
        "未找到本机 Codex，请安装 CLI 或设置 SCOPE_LOCAL_CODEX 为可执行文件路径",
      );
    }
    const validatedProfile = profile ? validateProfileSlug(profile) : "";
    const resolvedHome =
      codexHome ||
      (validatedProfile
        ? path.join(
            os.homedir(),
            ".codex",
            "scope-auth-profiles",
            validatedProfile,
            "home",
          )
        : "");
    const args = [
      ...(forceFileAuth || validatedProfile
        ? ["-c", "cli_auth_credentials_store=file"]
        : []),
      "app-server",
      "--listen",
      "stdio://",
    ];
    const baseEnv = { ...process.env, ...readLocalAgentApiEnv() };
    return spawn(exe, args, {
      cwd: this.defaultCwd,
      env: resolvedHome
        ? { ...baseEnv, CODEX_HOME: resolvedHome }
        : baseEnv,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }
  connect({ profile = "" } = {}) {
    const validatedProfile = profile ? validateProfileSlug(profile) : "";
    return new LocalJsonlChild(() => this.endpoint({ profile: validatedProfile }));
  }
  async activePids() {
    const pids = new Set();
    const readRuntimePid = async (file) => {
      try {
        const parsed = JSON.parse(await readFile(file, "utf8"));
        const pid = Number(parsed?.pid) || 0;
        if (pid > 0 && alive(pid)) pids.add(pid);
      } catch {
        // Runtime file absent or unreadable.
      }
    };
    await readRuntimePid(path.join(this.directory, "runtime.json"));
    try {
      const entries = await readdir(path.join(this.directory, "profiles"), {
        withFileTypes: true,
      });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        await readRuntimePid(
          path.join(this.directory, "profiles", entry.name, "runtime.json"),
        );
      }
    } catch {
      // No isolated local profiles yet.
    }
    return Array.from(pids);
  }
  async retireProfile(slug = "") {
    const validated = slug ? validateProfileSlug(slug) : "";
    const runtimeDir = validated
      ? path.join(this.directory, "profiles", validated)
      : this.directory;
    const metadataFile = path.join(runtimeDir, "runtime.json");
    try {
      const saved = JSON.parse(await readFile(metadataFile, "utf8"));
      const pid = Number(saved?.pid) || 0;
      if (pid > 0 && alive(pid)) {
        try {
          process.kill(pid);
        } catch {
          /* ignore */
        }
      }
      await unlink(metadataFile).catch(() => {});
    } catch {
      /* no running profile metadata */
    }
  }
  async endpoint({ profile = "" } = {}) {
    const exe = this.resolveExecutable();
    if (!exe) {
      throw new Error(
        "未找到本机 Codex，请安装 CLI 或设置 SCOPE_LOCAL_CODEX 为可执行文件路径",
      );
    }
    const validatedProfile = profile ? validateProfileSlug(profile) : "";
    const key = validatedProfile ? `profile:${validatedProfile}` : "active";
    const pending = this.startingByKey.get(key);
    if (pending) return pending;
    const job = this.ensureEndpoint({ profile: validatedProfile, executable: exe }).finally(() => {
      this.startingByKey.delete(key);
    });
    this.startingByKey.set(key, job);
    return job;
  }
  async ensureEndpoint({ profile = "", executable = null } = {}) {
    const exe = executable || this.resolveExecutable();
    if (!exe) {
      throw new Error(
        "未找到本机 Codex，请安装 CLI 或设置 SCOPE_LOCAL_CODEX 为可执行文件路径",
      );
    }
    const validatedProfile = profile ? validateProfileSlug(profile) : "";
    const runtimeDir = validatedProfile
      ? path.join(this.directory, "profiles", validatedProfile)
      : this.directory;
    const preparedCodexHome = validatedProfile
      ? await prepareLocalProfileHome(validatedProfile)
      : "";
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const lock = path.join(runtimeDir, "startup.lock");
    let handle;
    for (let i = 0; i < 100; i++) {
      try {
        handle = await open(lock, "wx", 0o600);
        await handle.writeFile(String(process.pid));
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const owner = Number(await readFile(lock, "utf8").catch(() => ""));
        if (owner && !alive(owner)) await unlink(lock).catch(() => {});
        else await delay(200);
      }
    }
    if (!handle) throw new Error("本机 Codex 正在启动，请稍后重试");
    try {
      const metadataFile = path.join(runtimeDir, "runtime.json");
      const saved = JSON.parse(
        await readFile(metadataFile, "utf8").catch((e) => {
          if (e.code === "ENOENT") return "null";
          throw e;
        }),
      );
      if (saved && alive(saved.pid)) {
        if (!/^ws:\/\/127\.0\.0\.1:\d+$/.test(saved.url) || !saved.token)
          throw new Error("本机 Codex 运行记录无效");
        if (!(await ready(saved.url)))
          throw new Error(
            "已有本机 Codex 进程尚未就绪；保留运行中的会话，请稍后重试",
          );
        return saved;
      }
      const token = randomBytes(32).toString("hex");
      const url = `ws://127.0.0.1:${await freePort()}`;
      const log = openSync(
        path.join(runtimeDir, "app-server.log"),
        "a",
        0o600,
      );
      const args = [
        ...(validatedProfile ? ["-c", "cli_auth_credentials_store=file"] : []),
        "app-server",
        "--listen",
        url,
        "--ws-auth",
        "capability-token",
        "--ws-token-sha256",
        createHash("sha256").update(token).digest("hex"),
      ];
      const baseEnv = { ...process.env, ...readLocalAgentApiEnv() };
      let child;
      try {
        child = spawn(exe, args, {
          cwd: this.defaultCwd,
          env: preparedCodexHome
            ? { ...baseEnv, CODEX_HOME: preparedCodexHome }
            : baseEnv,
          windowsHide: true,
          detached: true,
          stdio: ["ignore", log, log],
        });
      } finally {
        closeSync(log);
      }
      let startupError;
      child.once("error", (error) => {
        startupError = error;
      });
      child.unref();
      if (!child.pid) {
        await delay(10);
        throw startupError || new Error("本机 Codex 启动失败");
      }
      const record = {
        pid: child.pid,
        url,
        token,
        executable: exe,
        ...(validatedProfile
          ? { profile: validatedProfile, codexHome: preparedCodexHome }
          : {}),
      };
      await writeFile(metadataFile, JSON.stringify(record), { mode: 0o600 });
      for (let i = 0; i < 60; i++) {
        if (startupError || !alive(child.pid))
          throw (
            startupError ||
            new Error("本机 Codex 启动失败，请查看 local-codex/app-server.log")
          );
        if (await ready(url)) return record;
        await delay(200);
      }
      throw new Error("本机 Codex 启动超时；进程已保留，请稍后重试");
    } finally {
      await handle.close();
      await unlink(lock);
    }
  }
}
