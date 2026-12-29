import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const PACKAGE = "@godchaser/scope";
const DEFAULT_URL = "https://registry.npmjs.org/@godchaser/scope/latest";
const versionPattern = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parseVersion(value) {
  if (typeof value !== "string" || value.length > 256) return null;
  return versionPattern.exec(value.trim());
}

export function compareSemver(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (let i = 1; i <= 3; i++) {
    const diff = BigInt(left[i]) - BigInt(right[i]);
    if (diff) return diff > 0 ? 1 : -1;
  }
  if (!left[4] || !right[4]) return left[4] ? -1 : right[4] ? 1 : 0;
  const preA = left[4].split(".");
  const preB = right[4].split(".");
  for (let i = 0; i < Math.max(preA.length, preB.length); i++) {
    const x = preA[i], y = preB[i];
    if (x === y) continue;
    if (!x || !y) return x ? 1 : -1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx !== ny) return nx ? -1 : 1;
    if (!nx) return x > y ? 1 : -1;
    const diff = BigInt(x) - BigInt(y);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function validateTargetVersion(value) {
  if (value !== "latest" && (typeof value !== "string" ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value) || !parseVersion(value))) {
    throw new Error("Expected latest or a version such as 0.3.1 or 0.3.1-rc.1");
  }
  return value;
}

function manifest(root) {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
}

export function computeBuildFingerprint(packageRoot) {
  const dist = join(packageRoot, "dist");
  if (!existsSync(dist)) return "dev";
  try {
    const server = statSync(join(dist, "server/index.js"), { throwIfNoEntry: false });
    const assets = join(dist, "client/assets");
    const parts = [manifest(packageRoot).version, server?.mtimeMs, server?.size,
      existsSync(assets) ? readdirSync(assets).sort() : []];
    return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
  } catch {
    // Assets may briefly disappear during an install.
    return "dev";
  }
}

const workbenchUnit = "scope-workbench.service";
const gatewayUnit = "scope-private-gateway.service";

function active(unit) {
  return process.platform === "linux" && spawnSync("systemctl", ["--user", "is-active", unit],
    { stdio: "ignore", timeout: 1500 }).status === 0;
}

export function activeScopeUnits() {
  if (!active(workbenchUnit)) return [];
  return active(gatewayUnit) ? [workbenchUnit, gatewayUnit] : [workbenchUnit];
}

export function detectInstallInfo(packageRoot, env = process.env) {
  const pkg = manifest(packageRoot);
  const installMode = existsSync(join(packageRoot, ".git")) ? "git-checkout"
    : /(?:^|[\\/])node_modules[\\/]@godchaser[\\/]scope(?:[\\/]|$)/.test(packageRoot)
      ? "npm-global" : "standalone";
  const systemd = process.platform === "linux" && (env.INVOCATION_ID || active(workbenchUnit));
  const supervised = env.SCOPE_SUPERVISOR_PID || env.SCOPE_UI_PORT || env.SCOPE_BRIDGE_PORT;
  return {
    packageName: pkg.name || PACKAGE, currentVersion: pkg.version, installMode,
    serviceManager: systemd ? "systemd-user" : supervised ? "supervisor" : "standalone",
  };
}

export async function checkRegistryVersion(registryUrl = DEFAULT_URL, fetchImpl = fetch) {
  const response = await fetchImpl(registryUrl, {
    headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Registry HTTP ${response.status}`);
  const { version } = await response.json();
  if (!parseVersion(version)) throw new Error("Registry returned an invalid version");
  return version.trim().replace(/^v/, "");
}

// npm.cmd requires cmd.exe on Windows. Only pass fixed arguments and validated versions.
export function npmInvocation(args) {
  return process.platform === "win32"
    ? ["cmd.exe", ["/d", "/s", "/c", "npm.cmd", ...args]]
    : ["npm", args];
}

function captureLines(stream, logs) {
  if (!stream) return;
  let pending = "";
  function append(line) {
    if (!line) return;
    logs.push(line.slice(0, 2048));
    if (logs.length > 120) logs.shift();
  }
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    const lines = (pending + chunk).split(/[\r\n]/);
    pending = lines.pop().slice(0, 2048);
    for (const line of lines) append(line);
  });
  stream.on("end", () => append(pending));
}

export function createUpdateService({
  packageRoot, fetchImpl = fetch, env = process.env, spawnImpl = spawn,
  checkIntervalMs = 30 * 60_000, registryUrl, onRestart,
}) {
  const serverBootId = randomUUID();
  let installation;
  function bootInfo() {
    installation ??= detectInstallInfo(packageRoot, env);
    return { ...installation, serverBootId, distBuildId: computeBuildFingerprint(packageRoot) };
  }

  let job = null;
  let cached = { latestVersion: null, checkedAt: null, error: null };
  let pending;
  function status() {
    const info = bootInfo();
    const git = info.installMode === "git-checkout";
    return {
      ok: true, ...info, ...cached, job,
      disabled: env.SCOPE_UPDATE_CHECK === "0",
      updateAvailable: compareSemver(cached.latestVersion, info.currentVersion) > 0,
      releaseUrl: "https://github.com/securityCFS/SCOPE/releases",
      upgradeCommand: git ? "git pull && npm run build && scope service restart" : "scope update",
      npmCommand: "npm install -g @godchaser/scope@latest && scope restart",
      canSelfUpgrade: info.installMode === "npm-global",
      canSelfRestart: info.serviceManager !== "standalone",
    };
  }

  async function check({ force = false } = {}) {
    if (!force && (env.SCOPE_UPDATE_CHECK === "0" || job?.status === "running" || job?.status === "restarting")) {
      return status();
    }
    if (pending) return pending;
    if (!force && cached.checkedAt && Date.now() - Date.parse(cached.checkedAt) < checkIntervalMs) {
      return status();
    }
    pending = (async () => {
      try {
        const latestVersion = await checkRegistryVersion(registryUrl || env.SCOPE_UPDATE_REGISTRY_URL || DEFAULT_URL, fetchImpl);
        cached = { latestVersion, error: null, checkedAt: new Date().toISOString() };
      } catch (error) {
        cached = { ...cached, error: error.message, checkedAt: new Date().toISOString() };
      }
      return status();
    })();
    try { return await pending; } finally { pending = null; }
  }

  function requireIdle() {
    if (job?.status === "running" || job?.status === "restarting") {
      throw Object.assign(new Error("An update or restart is already in progress"), { statusCode: 409 });
    }
  }

  function fail(error) {
    job.status = "failed";
    job.error = error.message;
  }

  function scheduleRestart(delayMs) {
    job.status = "restarting";
    setTimeout(async () => {
      try {
        if (onRestart) return await onRestart();
        const units = bootInfo().serviceManager === "systemd-user" ? activeScopeUnits() : [];
        if (!units.length) return process.exit(0);
        const child = spawnImpl("systemctl", ["--user", "restart", ...units], {
          detached: true, stdio: "ignore",
        });
        child.once("error", fail);
        child.once("exit", (code) => {
          if (code !== 0) fail(new Error(`systemctl exited with code ${code}`));
        });
        child.unref();
      } catch (error) { fail(error); }
    }, delayMs);
    return job;
  }

  function triggerRestart({ delayMs = 600 } = {}) {
    requireIdle();
    job = { id: randomUUID(), logs: [], startedAt: new Date().toISOString() };
    return scheduleRestart(delayMs);
  }

  function startUpgrade({ targetVersion = "latest" } = {}) {
    requireIdle();
    validateTargetVersion(targetVersion);
    const info = status();
    if (!info.canSelfUpgrade) throw new Error(`Run this command manually: ${info.upgradeCommand}`);
    job = { id: randomUUID(), targetVersion, status: "running", logs: [], startedAt: new Date().toISOString() };
    try {
      const child = spawnImpl(...npmInvocation(["install", "-g", `${PACKAGE}@${targetVersion}`]), {
        stdio: ["ignore", "pipe", "pipe"],
      });
      captureLines(child.stdout, job.logs);
      captureLines(child.stderr, job.logs);
      const current = job;
      child.once("error", fail);
      child.once("close", (code) => {
        if (current !== job || current.status !== "running") return;
        if (code !== 0) return fail(new Error(`npm exited with code ${code}`));
        scheduleRestart(600);
      });
    } catch (error) { fail(error); }
    return job;
  }

  return { bootInfo, check, status, startUpgrade, triggerRestart };
}
