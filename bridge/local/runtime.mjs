import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile, open, unlink } from "node:fs/promises";
import { randomBytes, createHash } from "node:crypto";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LOCAL_HOST } from "../../lib/execution-host.js";
import { LocalSystemMetrics } from "./system-metrics.mjs";
import { prepareProfileHome } from "../remote-profile-home.mjs";
import { LocalJsonlChild } from "./transport.mjs";
import { resolveCodexExecutable } from "./executable.mjs";
export { resolveCodexExecutable } from "./executable.mjs";

const PROFILE_SLUG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

function validateProfileSlug(slug) {
  const value = typeof slug === "string" ? slug.trim() : "";
  if (!PROFILE_SLUG_PATTERN.test(value)) {
    throw new Error("Profile 标识无效");
  }
  return value;
}

export async function prepareLocalProfileHome(
  slug,
  { env = process.env, platform = process.platform } = {},
) {
  const validated = validateProfileSlug(slug);
  if (platform === "win32") {
    throw new Error("本机 Windows 暂不支持独立账号 Profile");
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
    {
      defaultCwd = process.cwd(),
      executable = resolveCodexExecutable(),
      localAntigravityAvailable = null,
    } = {},
  ) {
    this.directory = path.join(stateDir, "local-codex");
    this.executable = executable;
    this.defaultCwd = defaultCwd;
    this.localAntigravityAvailable = localAntigravityAvailable;
    this.startingByKey = new Map();
    this.systemMetrics = new LocalSystemMetrics();
  }
  async refreshMetrics(options) {
    try {
      await this.systemMetrics.refresh(options);
    } catch {
      // Keep local host healthy even if local metrics probing fails.
    }
  }
  host() {
    const nativeCliSupported = process.platform !== "win32";
    const localAntigravity = Boolean(
      typeof this.localAntigravityAvailable === "function"
        ? this.localAntigravityAvailable()
        : this.localAntigravityAvailable,
    );
    return {
      alias: LOCAL_HOST,
      label: "本机",
      kind: "local",
      defaultCwd: this.defaultCwd,
      reachable: !!this.executable,
      nativeCliSupported,
      localProviders: {
        codex: !!this.executable,
        claude: nativeCliSupported,
        antigravity: nativeCliSupported || localAntigravity,
      },
      hostname: os.hostname(),
      latencyMs: 0,
      error: this.executable
        ? null
        : "未找到本机 Codex，请安装 CLI 或设置 SCOPE_LOCAL_CODEX 为可执行文件路径",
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
    if (!this.executable) throw new Error(this.host().error);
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
    return spawn(this.executable, args, {
      cwd: this.defaultCwd,
      env: resolvedHome
        ? { ...process.env, CODEX_HOME: resolvedHome }
        : process.env,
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
  async endpoint({ profile = "" } = {}) {
    if (!this.executable) throw new Error(this.host().error);
    const validatedProfile = profile ? validateProfileSlug(profile) : "";
    const key = validatedProfile ? `profile:${validatedProfile}` : "active";
    const pending = this.startingByKey.get(key);
    if (pending) return pending;
    const job = this.ensureEndpoint({ profile: validatedProfile }).finally(() => {
      this.startingByKey.delete(key);
    });
    this.startingByKey.set(key, job);
    return job;
  }
  async ensureEndpoint({ profile = "" } = {}) {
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
      let child;
      try {
        child = spawn(this.executable, args, {
          cwd: this.defaultCwd,
          env: preparedCodexHome
            ? { ...process.env, CODEX_HOME: preparedCodexHome }
            : process.env,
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
        executable: this.executable,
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
