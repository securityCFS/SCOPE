import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createAccountQuotaService } from "../bridge/account-quotas.mjs";
import { pythonExecutable } from "../bridge/local/python-probe.mjs";
import { LocalCodexRuntime, prepareLocalProfileHome } from "../bridge/local/runtime.mjs";
import { PROFILE_WRITE_PROBE } from "../bridge/probes/profile-write-probe.mjs";
import { authRoutes } from "../bridge/routes/accounts.mjs";
import { modelRoutes } from "../bridge/routes/models.mjs";
import { LOCAL_HOST } from "../lib/execution-host.js";
import { bridgeSource } from "./helpers/bridge-source.mjs";

class MockJsonlChild extends EventEmitter {
  constructor(handler) {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killed = false;
    this.buffer = "";
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk) => {
      this.buffer += chunk;
      let nl;
      while ((nl = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        if (!line.trim()) continue;
        handler?.(JSON.parse(line), this);
      }
    });
  }
  send(message) {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }
  kill() {
    this.killed = true;
    this.emit("exit", 0, null);
  }
}

function invokeRoute(handler, { method = "GET", path: rawPath, body = null }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const response = {
      _resolve(status, payload) {
        settled = true;
        resolve({ handled: true, status, payload });
      },
    };
    const url = new URL(`http://127.0.0.1:4815${rawPath}`);
    const request = { method, _body: body };
    Promise.resolve(handler(request, response, url))
      .then((handled) => {
        if (!settled) resolve({ handled, status: null, payload: null });
      })
      .catch(reject);
  });
}

function createAuthHandler({ localProfilesSupported }) {
  const calls = [];
  const handler = authRoutes(() => ({
    accountQuotas: {},
    appServerActiveAuthFailoverJobs: new Map(),
    assertProfileNotBound: (host, slug) => calls.push(["notBound", host, slug]),
    auditLifecycle: async () => {},
    authProfileManager: {
      start: async (opts) => {
        calls.push(["loginStart", opts.host, opts.profileName]);
        return {
          id: "job-1",
          host: opts.host,
          profile: { name: opts.profileName, slug: opts.profileName },
          status: "waiting",
          verificationUrl: "https://auth.openai.com/codex/device",
          userCode: "ABCD-EFGH",
        };
      },
      get: () => null,
      cancel: async () => ({}),
      cancelForProfile: async () => 0,
    },
    authRestartJobs: new Map(),
    checkedProfileSlug: (slug) => slug,
    deleteAuthProfile: async (host, slug) => {
      calls.push(["delete", host, slug]);
      return { ok: true, slug, removed: true };
    },
    hostCodexExecutable: () => "/usr/local/bin/codex",
    jsonResponse: (res, status, payload) => res._resolve(status, payload),
    latestAuthRestartJob: () => null,
    listAuthProfiles: async (host) => {
      calls.push(["list", host]);
      return {
        profiles: [
          {
            slug: "work",
            name: "work",
            ready: true,
            active: true,
            account: { type: "chatgpt", email: "work@example.com", planType: "pro" },
          },
          {
            slug: "backup",
            name: "backup",
            ready: true,
            active: false,
            account: { type: "chatgpt", email: "backup@example.com", planType: "plus" },
          },
        ],
        defaultAuthPresent: true,
        activeProfile: "work",
        currentAccount: { type: "chatgpt", email: "default@example.com", planType: "pro" },
      };
    },
    localProfilesSupported,
    normalizeProfileName: (name) => ({ name: String(name), slug: String(name).toLowerCase() }),
    publicAuthRestartJob: (job) => job,
    publicProfileFailoverJob: () => null,
    readJsonBody: async (req) => req._body,
    readLocalAuthProfiles: async () => {
      calls.push(["readLocal"]);
      return {
        host: LOCAL_HOST,
        local: true,
        supportsProfileManagement: false,
        profiles: [],
        defaultAuthPresent: true,
        activeProfile: null,
        currentAccount: { type: "chatgpt", email: "local@example.com", planType: "pro" },
        runningSessions: 0,
        restartJob: null,
        automaticFailover: null,
      };
    },
    runProfileWrite: async (host, action, profile) => {
      calls.push(["write", host, action, profile.slug]);
      return { ok: true, slug: profile.slug, action };
    },
    saveHostRuntimeConfig: async () => {},
    snapshot: {
      hosts: [
        {
          alias: LOCAL_HOST,
          reachable: true,
          agents: [],
        },
      ],
    },
    startAuthRestart: (host) => {
      calls.push(["restart", host]);
      return { id: "r-1", host, status: "queued" };
    },
  }));
  return { handler, calls };
}

test("authRoutes exposes full profile management and Device Auth on @local when POSIX profiles are supported", async () => {
  const { handler, calls } = createAuthHandler({ localProfilesSupported: true });

  const listed = await invokeRoute(handler, {
    method: "GET",
    path: `/api/auth/profiles?host=${encodeURIComponent(LOCAL_HOST)}`,
  });
  assert.equal(listed.status, 200);
  assert.equal(listed.payload.local, true);
  assert.equal(listed.payload.supportsProfileManagement, true);
  assert.equal(listed.payload.profiles.length, 2);
  assert.equal(listed.payload.activeProfile, "work");

  const started = await invokeRoute(handler, {
    method: "POST",
    path: "/api/auth/login/start",
    body: { host: LOCAL_HOST, profileName: "backup" },
  });
  assert.equal(started.status, 201);
  assert.equal(started.payload.userCode, "ABCD-EFGH");

  const saved = await invokeRoute(handler, {
    method: "POST",
    path: "/api/auth/profiles/save",
    body: { host: LOCAL_HOST, profileName: "primary" },
  });
  assert.equal(saved.status, 201);

  const activated = await invokeRoute(handler, {
    method: "POST",
    path: "/api/auth/profiles/activate",
    body: { host: LOCAL_HOST, slug: "backup", name: "backup" },
  });
  assert.equal(activated.status, 200);
  assert.equal(activated.payload.activeProfile, "backup");
  assert.equal(activated.payload.restartRequired, false);

  const clearedDefault = await invokeRoute(handler, {
    method: "POST",
    path: "/api/auth/profiles/activate",
    body: { host: LOCAL_HOST, slug: "" },
  });
  assert.equal(clearedDefault.status, 200);
  assert.equal(clearedDefault.payload.activeProfile, null);
  assert.equal(clearedDefault.payload.restartRequired, false);

  const deleted = await invokeRoute(handler, {
    method: "POST",
    path: "/api/auth/profiles/delete",
    body: {
      host: LOCAL_HOST,
      slug: "backup",
      confirmation: `${LOCAL_HOST}:backup`,
    },
  });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.payload.removed, true);

  assert.ok(calls.some((entry) => entry[0] === "list" && entry[1] === LOCAL_HOST));
  assert.ok(calls.some((entry) => entry[0] === "loginStart" && entry[1] === LOCAL_HOST));
  assert.ok(calls.some((entry) => entry[0] === "write" && entry[1] === LOCAL_HOST && entry[2] === "select-default"));
  assert.ok(calls.some((entry) => entry[0] === "write" && entry[1] === LOCAL_HOST && entry[2] === "clear-default"));
  assert.ok(calls.some((entry) => entry[0] === "delete" && entry[1] === LOCAL_HOST && entry[2] === "backup"));
});

test("authRoutes keeps @local read-only when localProfilesSupported is false", async () => {
  const { handler, calls } = createAuthHandler({ localProfilesSupported: false });

  const listed = await invokeRoute(handler, {
    method: "GET",
    path: `/api/auth/profiles?host=${encodeURIComponent(LOCAL_HOST)}`,
  });
  assert.equal(listed.status, 200);
  assert.equal(listed.payload.local, true);
  assert.equal(listed.payload.supportsProfileManagement, false);
  assert.deepEqual(listed.payload.profiles, []);
  assert.ok(calls.some((entry) => entry[0] === "readLocal"));

  for (const [pathname, body] of [
    ["/api/auth/login/start", { host: LOCAL_HOST, profileName: "work" }],
    ["/api/auth/profiles/save", { host: LOCAL_HOST, profileName: "work" }],
    ["/api/auth/profiles/activate", { host: LOCAL_HOST, slug: "work", name: "work" }],
    ["/api/auth/profiles/delete", { host: LOCAL_HOST, slug: "work", confirmation: `${LOCAL_HOST}:work` }],
    ["/api/auth/restart", { host: LOCAL_HOST, confirmation: LOCAL_HOST }],
  ]) {
    const res = await invokeRoute(handler, { method: "POST", path: pathname, body });
    assert.equal(res.status, 502, `expected 502 for ${pathname}`);
    assert.match(res.payload.error, /暂不支持/);
  }
});

test("modelRoutes allows per-session profile assignment on @local only when supported", async () => {
  const makeHandler = (localProfilesSupported) =>
    modelRoutes(() => ({
      appServerManager: {
        sessionRecords: () => [{ host: LOCAL_HOST, sessionId: "sess-1", connectionKey: "active", executable: "codex" }],
        isConnected: () => false,
      },
      auditLifecycle: async () => {},
      checkedProfileSlug: (slug) => slug,
      findAgent: () => null,
      hostRuntimeConfig: () => ({}),
      jsonResponse: (res, status, payload) => res._resolve(status, payload),
      listAuthProfiles: async () => ({ profiles: [], activeProfile: null }),
      localProfilesSupported,
      persistAppServerSessions: async () => {},
      readInstalledModels: async () => ({ models: [] }),
      readJsonBody: async (req) => req._body,
      selectTmuxModel: async () => {},
      sessionProfileAssignment: () => null,
      sessionProfiles: {
        assign: async (_h, _s, slug) => ({ desiredProfile: slug, status: "applied" }),
        cancel: async () => null,
      },
      sessionYolo: () => true,
      snapshot: { hosts: [{ alias: LOCAL_HOST, reachable: true, agents: [] }] },
    }));

  const blocked = await invokeRoute(makeHandler(false), {
    method: "POST",
    path: "/api/session/profile",
    body: { host: LOCAL_HOST, sessionId: "sess-1", slug: "work" },
  });
  assert.equal(blocked.status, 409);
  assert.match(blocked.payload.error, /暂不支持/);

  const allowed = await invokeRoute(makeHandler(true), {
    method: "POST",
    path: "/api/session/profile",
    body: { host: LOCAL_HOST, sessionId: "sess-1", slug: "work" },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.payload.assignment.desiredProfile, "work");
});

test("createAccountQuotaService probes per-profile quotas on @local when localProfilesSupported is true and never mixes mismatched active profile quota", async () => {
  const futureReset = Math.floor(Date.now() / 1000) + 3600;
  const probedProfiles = [];
  const service = createAccountQuotaService({
    appServerManager: { publicState: () => ({ connections: [] }) },
    localCodex: {
      executable: "/usr/local/bin/codex",
      host: () => ({ agents: [] }),
      probe(opts = {}) {
        const label = opts.profile || "active";
        probedProfiles.push(label);
        const usedByLabel = { active: 10, work: 60, backup: 25 };
        const emailByLabel = {
          active: "default@example.com",
          work: "work@example.com",
          backup: "backup@example.com",
        };
        return new MockJsonlChild((msg, child) => {
          if (msg.method === "initialize") {
            child.send({ id: msg.id, result: { userAgent: "codex-local" } });
          } else if (msg.method === "account/read") {
            child.send({
              id: msg.id,
              result: { account: { type: "chatgpt", email: emailByLabel[label], planType: "pro" } },
            });
          } else if (msg.method === "account/rateLimits/read") {
            child.send({
              id: msg.id,
              result: {
                rateLimits: {
                  planType: "pro",
                  primary: {
                    usedPercent: usedByLabel[label],
                    windowDurationMins: 300,
                    resetsAt: futureReset,
                  },
                },
              },
            });
          }
        });
      },
    },
    localProfilesSupported: true,
    listAuthProfiles: async () => ({
      defaultAuthPresent: true,
      activeProfile: "work",
      currentAccount: { type: "chatgpt", email: "default@example.com", planType: "pro" },
      profiles: [
        {
          slug: "work",
          name: "work",
          ready: true,
          active: true,
          account: { type: "chatgpt", email: "work@example.com", planType: "pro" },
        },
        {
          slug: "backup",
          name: "backup",
          ready: true,
          active: false,
          account: { type: "chatgpt", email: "backup@example.com", planType: "plus" },
        },
      ],
    }),
    hostCodexExecutable: () => "/usr/local/bin/codex",
    hostRuntimeConfig: () => ({}),
    wrapBootstrapAppServer: (cmd) => cmd,
    shellQuote: (s) => `'${s}'`,
    mapLimit: async (items, _limit, fn) => Promise.all(items.map(fn)),
    sshTimeoutMs: 5000,
    getSnapshot: () => ({ hosts: [{ alias: LOCAL_HOST, reachable: true }] }),
  });

  const quotas = await service.readHostQuotas(LOCAL_HOST);
  assert.equal(quotas.local, true);
  assert.equal(quotas.supportsProfileManagement, true);
  assert.equal(quotas.currentQuota?.primary?.remainingPercent, 90);
  // Active profile `work` has a different email from `~/.codex/auth.json` (`default@example.com`),
  // so it MUST probe `work` independently rather than reusing the 90% default quota!
  assert.equal(quotas.profileQuotas.work?.quota?.primary?.remainingPercent, 40);
  assert.equal(quotas.profileQuotas.backup?.quota?.primary?.remainingPercent, 75);
  assert.deepEqual(probedProfiles.sort(), ["active", "backup", "work"]);

  // readSingleQuota must also resolve AppServerManager's `account-<slug>` connectionKey to the matching profile
  const byAccountKey = await service.readSingleQuota(LOCAL_HOST, {
    connectionKey: "account-work",
    force: true,
  });
  assert.equal(byAccountKey.quota?.primary?.remainingPercent, 40);
  assert.equal(byAccountKey.account?.email, "work@example.com");
});

test("LocalCodexRuntime validates profile slugs and prepares POSIX isolated profile home safely", async () => {
  const runtime = new LocalCodexRuntime(path.join(tmpdir(), "scope-rt-check"), {
    executable: null,
  });
  assert.throws(() => runtime.connect({ profile: "../escape" }), /Profile 标识无效/);

  if (process.platform !== "win32") {
    const tempHome = mkdtempSync(path.join(tmpdir(), "scope-local-prof-"));
    try {
      const profileHome = path.join(tempHome, ".codex", "scope-auth-profiles", "work", "home");
      const sessionsDir = path.join(tempHome, ".codex", "sessions");
      mkdirSync(profileHome, { recursive: true });
      mkdirSync(sessionsDir, { recursive: true });
      writeFileSync(path.join(profileHome, "auth.json"), "{}");
      const prepared = await prepareLocalProfileHome("work", {
        env: { ...process.env, HOME: tempHome },
      });
      assert.equal(realpathSync(prepared), realpathSync(profileHome));
      assert.equal(
        realpathSync(path.join(prepared, "thread-writer-locks")),
        realpathSync(path.join(tempHome, ".codex", "thread-writer-locks")),
      );
      assert.equal(
        realpathSync(path.join(prepared, "sessions")),
        realpathSync(sessionsDir),
      );
      assert.equal(existsSync(path.join(prepared, "auth.json")), true);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  }
});

test("bridge and AccountsDialog wire POSIX @local through runHostCommand and supportsProfileManagement", () => {
  const server = bridgeSource();
  const spawnProfileFn = server
    .split("function spawnRemoteProfileAppServer(")[1]
    .split("function profilePayload(")[0];
  assert.match(spawnProfileFn, /if \(host === LOCAL_HOST\)/);
  assert.match(spawnProfileFn, /localCommandEnv\(\)/);

  const listFn = server
    .split("async function listAuthProfiles(")[1]
    .split("function failedProfilesForHost(")[0];
  assert.match(listFn, /LOCAL_NATIVE_CLI_SUPPORTED/);
  assert.match(listFn, /runHostCommand\(/);
  assert.doesNotMatch(listFn, /runSshCommand\(/);

  const dialog = readFileSync(
    new URL("../features/workspace/AccountsDialog.tsx", import.meta.url),
    "utf8",
  );
  assert.match(dialog, /supportsProfileManagement/);
  assert.match(dialog, /reauthAuthProfile/);
  assert.match(dialog, /activateAuthProfile\(null\)/);
  assert.match(dialog, /actionNotice/);
  assert.doesNotMatch(dialog, /\{isLocalHost \?\s*\(\s*<p className="account-local-note">/);

  const composer = readFileSync(
    new URL("../features/conversation/ComposerControls.tsx", import.meta.url),
    "utf8",
  );
  assert.match(composer, /supportsPerSessionProfile/);
  assert.match(composer, /nativeCliSupported/);
  assert.doesNotMatch(composer, /agent\.host !== LOCAL_HOST &&\s*\(\s*<SessionProfileControl/);
  assert.doesNotMatch(composer, /`profile:\$\{/);
});

test("PROFILE_WRITE_PROBE clear-default clears active marker without touching auth.json or creating default dir", () => {
  const tempHome = mkdtempSync(path.join(tmpdir(), "scope-clear-default-"));
  try {
    const codexDir = path.join(tempHome, ".codex");
    const profilesRoot = path.join(codexDir, "scope-auth-profiles");
    const workHome = path.join(profilesRoot, "work1", "home");
    mkdirSync(workHome, { recursive: true });
    writeFileSync(path.join(codexDir, "auth.json"), '{"default":true}\n');
    writeFileSync(path.join(workHome, "auth.json"), '{"work1":true}\n');
    writeFileSync(path.join(profilesRoot, "active"), "work1\n");

    const payload = Buffer.from(JSON.stringify({ name: "default", account: null }), "utf8").toString("base64");
    const res = spawnSync(
      pythonExecutable(),
      ["-", "clear-default", "default", payload],
      {
        input: PROFILE_WRITE_PROBE,
        env: { ...process.env, HOME: tempHome, USERPROFILE: tempHome, PYTHONIOENCODING: "utf-8" },
        encoding: "utf8",
      },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout.trim()), { ok: true, slug: "", action: "clear-default" });
    assert.equal(existsSync(path.join(profilesRoot, "active")), false);
    assert.equal(existsSync(path.join(profilesRoot, "default")), false);
    assert.equal(readFileSync(path.join(codexDir, "auth.json"), "utf8"), '{"default":true}\n');
    assert.equal(readFileSync(path.join(workHome, "auth.json"), "utf8"), '{"work1":true}\n');
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});
