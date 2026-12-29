import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { promisify } from "node:util";
import { jsonResponse, readJsonBody } from "../bridge/http.mjs";
import { updateRoutes } from "../bridge/updates/routes.mjs";
import {
  compareSemver, computeBuildFingerprint, createUpdateService, detectInstallInfo,
} from "../bridge/updates/service.mjs";
import { checkRegistryVersion, parseUpdateArgs } from "../scripts/update-cli.mjs";

const env = { INVOCATION_ID: "test", SCOPE_UI_PORT: "3000" };
const cli = resolve("scripts/update-cli.mjs");
const exec = promisify(execFile);

function fixture(t, mode = "standalone") {
  const home = mkdtempSync(join(tmpdir(), "scope-updates-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const root = mode === "npm-global" ? join(home, "node_modules/@godchaser/scope") : home;
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@godchaser/scope", version: "0.3.0" }));
  if (mode === "git-checkout") writeFileSync(join(root, ".git"), "gitdir: test");
  return root;
}

async function serve(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function registry(t) {
  const mock = { hits: 0, version: "0.3.1", code: 200 };
  mock.url = await serve(t, (req, res) => {
    mock.hits++;
    assert.equal(req.headers.accept, "application/json");
    jsonResponse(res, mock.code, { version: mock.version });
  });
  return mock;
}

async function api(t, service) {
  const handler = updateRoutes(service, {
    readJsonBody, jsonResponse, trustedOrigins: new Set(["http://localhost:3000"]),
    verifyToken: (value) => value === "valid",
  });
  const base = await serve(t, async (req, res) => {
    if (!await handler(req, res, new URL(req.url, "http://localhost"))) res.writeHead(404).end();
  });
  return async (path, headers = {}, body = {}) => {
    const options = path.startsWith("status") ? {} : { method: "POST", headers, body: JSON.stringify(body) };
    const response = await fetch(`${base}/api/updates/${path}`, options);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return { code: response.status, data: await response.json() };
  };
}

test("semver compares core and prerelease fields and ignores metadata", () => {
  const ordered = ["0.3.0-alpha", "0.3.0-alpha.1", "0.3.0-alpha.beta", "0.3.0-beta",
    "0.3.0-beta.2", "0.3.0-beta.11", "0.3.0-rc.1", "v0.3.0", "0.3.1", "0.11.0", "1.0.0"];
  for (let i = 1; i < ordered.length; i++) {
    assert.equal(compareSemver(ordered[i - 1], ordered[i]), -1);
    assert.equal(compareSemver(ordered[i], ordered[i - 1]), 1);
  }
  assert.equal(compareSemver("v1.0.0+build", "1.0.0"), 0);
  assert.equal(compareSemver("1.0.0-rc", "1.0.0-rc"), 0);
  assert.equal(compareSemver("bad", "0.1.0"), 0);
});

test("install modes, build identity and independent boot IDs", (t) => {
  for (const mode of ["standalone", "git-checkout", "npm-global"]) {
    const root = fixture(t, mode);
    const info = detectInstallInfo(root, env);
    assert.equal(info.installMode, mode);
    assert.equal(info.serviceManager, process.platform === "linux" ? "systemd-user" : "supervisor");
  }
  const root = fixture(t);
  assert.equal(computeBuildFingerprint(root), "dev");
  mkdirSync(join(root, "dist/client/assets"), { recursive: true });
  mkdirSync(join(root, "dist/server"));
  writeFileSync(join(root, "dist/server/index.js"), "x");
  const first = computeBuildFingerprint(root);
  assert.equal(first, computeBuildFingerprint(root));
  writeFileSync(join(root, "dist/client/assets/app.js"), "");
  const second = computeBuildFingerprint(root);
  assert.notEqual(first, second);
  writeFileSync(join(root, "dist/server/index.js"), "changed");
  assert.notEqual(second, computeBuildFingerprint(root));
  const make = () => createUpdateService({ packageRoot: root, env }).bootInfo();
  assert.notEqual(make().serverBootId, make().serverBootId);
});

test("registry cache coalesces checks, handles opt-out, refresh, errors and recovery", async (t) => {
  const mock = await registry(t);
  const settings = { ...env, SCOPE_UPDATE_CHECK: "0", SCOPE_UPDATE_REGISTRY_URL: mock.url };
  const service = createUpdateService({ packageRoot: fixture(t), env: settings });
  assert.equal((await service.check()).disabled, true);
  assert.equal(mock.hits, 0);
  assert.equal((await service.check({ force: true })).updateAvailable, true);
  settings.SCOPE_UPDATE_CHECK = "1";
  assert.equal((await service.check()).latestVersion, "0.3.1");
  assert.equal(mock.hits, 1);
  mock.version = "0.3.0";
  const results = await Promise.all(Array.from({ length: 10 }, () => service.check({ force: true })));
  assert.ok(results.every((item) => !item.updateAvailable && item.checkedAt));
  assert.equal(mock.hits, 2);
  mock.code = 503;
  assert.match((await service.check({ force: true })).error, /503/);
  mock.code = 200;
  mock.version = "bad";
  assert.match((await service.check({ force: true })).error, /invalid version/);
  mock.version = "0.4.0";
  assert.equal((await service.check({ force: true })).error, null);
  assert.equal(service.status().latestVersion, "0.4.0");
});

test("routes force refresh, reject untrusted origins and invalid tokens, guard git installs and restart once", async (t) => {
  const mock = await registry(t);
  const restarted = Promise.withResolvers();
  const service = createUpdateService({
    packageRoot: fixture(t, "git-checkout"), env, registryUrl: mock.url, onRestart: restarted.resolve,
  });
  const call = await api(t, service);
  const { data } = await call("status");
  assert.equal(data.updateAvailable, true);
  assert.equal(data.canSelfUpgrade, false);
  assert.equal(data.upgradeCommand, "git pull && npm run build && scope service restart");
  await call("status");
  await call("status?refresh=1");
  assert.equal((await call("check", { origin: "http://localhost:3000" })).code, 200);
  assert.equal(mock.hits, 3);
  for (const action of ["apply", "restart", "check"]) {
    assert.equal((await call(action, { origin: "https://evil.invalid", "x-scope-update-token": "valid" })).code, 403);
    assert.equal((await call(action, { "x-scope-update-token": "invalid" })).code, 403);
  }
  const rejected = await call("apply");
  assert.equal(rejected.code, 400);
  assert.match(rejected.data.error, /git pull/);
  const result = await call("restart", { "x-scope-update-token": "valid" });
  assert.equal(result.code, 202);
  assert.equal(result.data.serverBootId, data.serverBootId);
  assert.equal(result.data.job.status, "restarting");
  assert.equal((await call("restart")).code, 409);
  await restarted.promise;
});

test("non-loopback writes without credentials are forbidden", async () => {
  const handler = updateRoutes({}, { jsonResponse: (res, code) => { res.code = code; } });
  const res = { setHeader() {} };
  const req = { method: "POST", headers: {}, socket: { remoteAddress: "192.0.2.1" } };
  assert.equal(await handler(req, res, new URL("http://localhost/api/updates/apply")), true);
  assert.equal(res.code, 403);
  assert.equal(await handler(req, res, new URL("http://localhost/api/health")), false);
});

test("mock npm job validates inputs, bounds logs, rejects overlap, and restarts only on success", async (t) => {
  const restarted = Promise.withResolvers();
  const commands = [];
  let child;
  const service = createUpdateService({
    packageRoot: fixture(t, "npm-global"), env: { ...env, SCOPE_UPDATE_CHECK: "0" },
    onRestart: restarted.resolve,
    spawnImpl(command, args) {
      commands.push([command, ...args]);
      child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      return child;
    },
  });
  const call = await api(t, service);
  for (const targetVersion of ["1", "latest; exit", "--help", "1.2.3-.", null]) {
    assert.equal((await call("apply", {}, { targetVersion })).code, 400);
  }
  assert.equal(commands.length, 0);
  const { code, data } = await call("apply", {}, { targetVersion: "0.4.0-beta.1" });
  assert.equal(code, 202);
  assert.equal(data.job.status, "running");
  assert.equal(data.status.canSelfUpgrade, true);
  assert.deepEqual(commands[0].slice(-3), ["install", "-g", "@godchaser/scope@0.4.0-beta.1"]);
  assert.equal((await call("apply")).code, 409);
  assert.equal((await call("restart")).code, 409);
  child.stdout.write(Array.from({ length: 150 }, (_, i) => `line ${i}\n`).join(""));
  child.stderr.write("war");
  child.stderr.end("ning\n");
  const logs = (await call("status")).data.job.logs;
  assert.equal(logs.length, 120);
  assert.equal(logs.at(-1), "warning");
  child.emit("close", 1);
  assert.equal(service.status().job.status, "failed");
  assert.equal((await call("apply")).code, 202);
  assert.equal(commands[1].at(-1), "@godchaser/scope@latest");
  child.emit("close", 0);
  assert.equal(service.status().job.status, "restarting");
  await restarted.promise;
});

test("CLI argument validation and --check --registry with JSON output", async (t) => {
  const mock = await registry(t);
  assert.equal(parseUpdateArgs([]).version, "latest");
  assert.equal(parseUpdateArgs(["--restart-only"]).restartOnly, true);
  assert.equal(parseUpdateArgs(["--no-restart", "--version", "0.3.1"]).noRestart, true);
  assert.throws(() => parseUpdateArgs(["--version", "1.2.3 && bad"]));
  assert.throws(() => parseUpdateArgs(["--restart-only", "--check"]));
  assert.throws(() => parseUpdateArgs(["--registry"]));
  assert.equal(await checkRegistryVersion(mock.url), "0.3.1");
  const { stdout, stderr } = await exec(process.execPath, [cli, "--check", "--registry", mock.url, "--json"]);
  assert.equal(stderr, "");
  const result = JSON.parse(stdout);
  assert.equal(result.packageName, "@godchaser/scope");
  assert.equal(result.latestVersion, "0.3.1");
  assert.equal(mock.hits, 2);
});

test("CLI verifies npm install, restarts active units and waits for a healthy bridge", {
  skip: process.platform !== "linux",
}, async (t) => {
  const mock = await registry(t);
  mock.version = "0.3.0";
  const root = fixture(t, "npm-global");
  let attempts = 0;
  const url = await serve(t, (req, res) => {
    assert.equal(req.url, "/api/health");
    jsonResponse(res, 200, { ok: ++attempts > 1 });
  });
  const commands = join(root, "commands");
  writeFileSync(join(root, "npm"), '#!/bin/sh\necho "npm $*" >> "$COMMANDS"\nif [ "$1" = root ]; then echo "$GLOBAL_ROOT"; fi\n', { mode: 0o755 });
  writeFileSync(join(root, "systemctl"), '#!/bin/sh\necho "systemctl $*" >> "$COMMANDS"\n', { mode: 0o755 });
  const options = { env: {
    ...process.env, PATH: root, GLOBAL_ROOT: join(root, "../.."), COMMANDS: commands,
    SCOPE_BRIDGE_PORT: new URL(url).port,
  } };
  const args = [cli, "--registry", mock.url, "--json"];
  const { stdout, stderr } = await exec(process.execPath, args, options);
  assert.equal(stderr, "");
  assert.equal(JSON.parse(stdout).restarted, true);
  assert.equal(attempts, 2);
  assert.match(readFileSync(commands, "utf8"), /npm install -g @godchaser\/scope@latest\nnpm root -g/);
  assert.match(readFileSync(commands, "utf8"), /systemctl --user restart scope-workbench.service scope-private-gateway.service/);
  await assert.rejects(exec(process.execPath, [...args, "--version", "0.4.0"], options),
    (error) => JSON.parse(error.stdout).error.includes("Expected @godchaser/scope@0.4.0"));
  assert.equal(attempts, 2);
});
