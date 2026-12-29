import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  activeScopeUnits, checkRegistryVersion, compareSemver, npmInvocation, validateTargetVersion,
} from "../bridge/updates/service.mjs";

export { checkRegistryVersion };

export function parseUpdateArgs(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: {
    check: { type: "boolean" },
    version: { type: "string", default: "latest" },
    "no-restart": { type: "boolean" },
    "restart-only": { type: "boolean" },
    registry: { type: "string" },
    json: { type: "boolean" },
  } });
  if (values["restart-only"] && (values.check || values["no-restart"])) {
    throw new Error("--restart-only cannot be used with --check or --no-restart");
  }
  return {
    check: Boolean(values.check), version: validateTargetVersion(values.version),
    noRestart: Boolean(values["no-restart"]), restartOnly: Boolean(values["restart-only"]),
    registry: values.registry, json: Boolean(values.json),
  };
}

async function restart() {
  const units = activeScopeUnits();
  if (!units.length) {
    return { restarted: false, message: "No active systemd user service. Stop the running SCOPE process and start it again with scope start." };
  }
  execFileSync("systemctl", ["--user", "restart", ...units], { stdio: "inherit" });
  const port = Number(process.env.SCOPE_BRIDGE_PORT || 4815);
  const url = `http://127.0.0.1:${port}/api/health`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const timeout = Math.max(1, Math.min(1500, deadline - Date.now()));
      const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
      if (response.ok && (await response.json()).ok === true) {
        return { restarted: true, message: "SCOPE restarted and healthy." };
      }
    } catch {
      // The bridge may not be listening yet.
    }
    await sleep(Math.min(500, deadline - Date.now()));
  }
  throw new Error(`Bridge did not become healthy within 20 seconds at ${url}`);
}

async function main() {
  const options = parseUpdateArgs();
  const result = { ok: true };
  if (!options.restartOnly) {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const latestVersion = await checkRegistryVersion(options.registry || process.env.SCOPE_UPDATE_REGISTRY_URL || undefined);
    Object.assign(result, {
      packageName: pkg.name, currentVersion: pkg.version, latestVersion,
      updateAvailable: compareSemver(latestVersion, pkg.version) > 0,
    });
    if (!options.json) console.log(`${pkg.name} ${pkg.version} → ${latestVersion} (latest)`);
    if (!options.check) {
      const target = options.version;
      const expected = target === "latest" ? latestVersion : target;
      execFileSync(...npmInvocation(["install", "-g", `@godchaser/scope@${target}`]), {
        stdio: options.json ? ["inherit", 2, 2] : "inherit",
      });
      const root = execFileSync(...npmInvocation(["root", "-g"]), { encoding: "utf8" }).trim();
      const installed = JSON.parse(readFileSync(join(root, "@godchaser/scope/package.json"), "utf8"));
      if (installed.name !== "@godchaser/scope" || installed.version !== expected) {
        throw new Error(`Expected @godchaser/scope@${expected}, found ${installed.name}@${installed.version}`);
      }
      result.installedVersion = installed.version;
      if (!options.json) console.log(`Verified installation of ${installed.name}@${installed.version}`);
    }
  }
  if (!options.check && !options.noRestart) {
    Object.assign(result, await restart());
    if (!options.json) console.log(result.message);
  }
  if (options.json) console.log(JSON.stringify(result));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    if (process.argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: error.message }));
    else console.error(error.message);
    process.exitCode = 1;
  });
}
