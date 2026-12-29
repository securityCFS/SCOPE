import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createAppServerWakeController } from "../bridge/app-server-wake.mjs";
import { pythonExecutable } from "../bridge/local/python-probe.mjs";
import { PROFILE_DELETE_PROBE } from "../bridge/probes/profile-delete-probe.mjs";
import { authRoutes } from "../bridge/routes/accounts.mjs";
import { modelRoutes } from "../bridge/routes/models.mjs";
import { sessionLifecycleRoutes } from "../bridge/routes/session-lifecycle.mjs";
import {
  SessionProfileAssignments,
  resolveCodexLaunchProfile,
} from "../bridge/session-profiles.mjs";
import { LOCAL_HOST } from "../lib/execution-host.js";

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

test("resolveCodexLaunchProfile resolves default, __host_default__, and isolated profile slugs", async () => {
  const listAuthProfiles = async () => ({
    defaultAuthPresent: true,
    activeProfile: "work1",
    profiles: [
      {
        slug: "work1",
        name: "work1",
        ready: true,
        account: { email: "work1@example.com", planType: "pro" },
      },
      {
        slug: "pending",
        name: "pending",
        ready: false,
      },
    ],
  });
  const newSessionConnectionKey = async () => "account-work1";

  const followDefault = await resolveCodexLaunchProfile("gpu-a", "", {
    listAuthProfiles,
    newSessionConnectionKey,
  });
  assert.equal(followDefault.connectionKey, "account-work1");
  assert.equal(followDefault.boundProfile, null);

  const explicitBase = await resolveCodexLaunchProfile(
    "gpu-a",
    "__host_default__",
    {
      listAuthProfiles,
      newSessionConnectionKey,
    },
  );
  assert.equal(explicitBase.connectionKey, "active");
  assert.equal(explicitBase.explicitHostDefault, true);

  const isolated = await resolveCodexLaunchProfile("gpu-a", "work1", {
    listAuthProfiles,
    newSessionConnectionKey,
  });
  assert.equal(isolated.connectionKey, "account-work1");
  assert.equal(isolated.boundProfile?.slug, "work1");

  await assert.rejects(
    resolveCodexLaunchProfile("gpu-a", "pending", {
      listAuthProfiles,
      newSessionConnectionKey,
    }),
    (err) => err.statusCode === 400 && /尚未完成登录/.test(err.message),
  );

  await assert.rejects(
    resolveCodexLaunchProfile("gpu-a", "work1", {
      transport: "tmux",
      listAuthProfiles,
      newSessionConnectionKey,
    }),
    (err) => err.statusCode === 400 && /tmux/.test(err.message),
  );

  await assert.rejects(
    resolveCodexLaunchProfile(LOCAL_HOST, "work1", {
      localNativeCliSupported: false,
      listAuthProfiles,
      newSessionConnectionKey,
    }),
    (err) => err.statusCode === 400 && /本机/.test(err.message),
  );
});

test("POST /api/session/create launches Codex directly on the selected GPT profile and binds session profile", async () => {
  const createdCalls = [];
  const boundCalls = [];
  const handler = sessionLifecycleRoutes(() => ({
    getSnapshot: () => ({
      hosts: [{ alias: "gpu-a", reachable: true, agents: [], panes: [] }],
    }),
    getManagementState: () => ({ sessions: {} }),
    readJsonBody: async (req) => req._body,
    jsonResponse: (res, status, payload) => res._resolve(status, payload),
    resolveUploadedAttachments: () => [],
    runSshCommand: async () => ({
      code: 0,
      stdout: JSON.stringify({ cwd: "/home/user/proj" }),
      stderr: "",
    }),
    cleanSshError: (s) => s,
    shellQuote: (s) => `'${s}'`,
    localNativeCliSupported: false,
    listAuthProfiles: async () => ({
      defaultAuthPresent: true,
      activeProfile: "default-prof",
      profiles: [
        {
          slug: "work1",
          name: "work1",
          ready: true,
          account: { email: "work1@example.com", planType: "pro" },
        },
      ],
    }),
    checkedProfileSlug: (s) => s,
    newSessionConnectionKey: async () => "account-default-prof",
    saveHostRuntimeConfig: async (_host, cfg) => ({
      preLaunchCommand: cfg.preLaunchCommand || "",
      yolo: cfg.yolo !== false,
    }),
    appServerManager: {
      createSession: async (opts) => {
        createdCalls.push(opts);
        return {
          sessionId: `sess-${createdCalls.length}`,
          cwd: opts.cwd,
          connectionKey: opts.connectionKey,
          path: "/home/user/.codex/sessions/sess.jsonl",
          model: opts.model,
          effort: opts.effort,
          yolo: opts.yolo,
        };
      },
    },
    bindLaunchedSessionProfile: async (host, sessionId, profile) => {
      boundCalls.push({ host, sessionId, slug: profile?.slug || null });
    },
    scanAll: async () => {},
  }));

  const withIsolated = await invokeRoute(handler, {
    method: "POST",
    path: "/api/session/create",
    body: {
      host: "gpu-a",
      cwd: "/home/user/proj",
      prompt: "Run benchmark",
      profile: "work1",
      model: "gpt-5.4",
      effort: "high",
      yolo: true,
    },
  });
  assert.equal(withIsolated.status, 201);
  assert.equal(createdCalls[0].connectionKey, "account-work1");
  assert.deepEqual(boundCalls, [
    { host: "gpu-a", sessionId: "sess-1", slug: "work1" },
  ]);

  const withHostBase = await invokeRoute(handler, {
    method: "POST",
    path: "/api/session/create",
    body: {
      host: "gpu-a",
      cwd: "/home/user/proj",
      prompt: "Use base auth.json",
      profile: "__host_default__",
      yolo: true,
    },
  });
  assert.equal(withHostBase.status, 201);
  assert.equal(createdCalls[1].connectionKey, "active");
  assert.equal(boundCalls.length, 1);
});

test("modelRoutes supports profile-scoped model queries, dormant pre-wake profile binding/unbinding, and wake honors bound profile", async () => {
  const modelCalls = [];
  const bindings = new Map();
  const handler = modelRoutes(() => ({
    appServerManager: {
      sessionRecords: () => [],
      isConnected: () => false,
    },
    auditLifecycle: async () => {},
    bindLaunchedSessionProfile: async (host, sessionId, matched) => {
      const key = `${host}:${sessionId}`;
      if (!matched) {
        bindings.delete(key);
        return null;
      }
      const assignment = {
        profile: matched.slug,
        desiredProfile: matched.slug,
        status: "applied",
        account: matched.account,
        verifiedAt: "2026-12-29T07:20:00.000Z",
        error: null,
      };
      bindings.set(key, assignment);
      return assignment;
    },
    checkedProfileSlug: (s) => s,
    findAgent: () => null,
    getManagementState: () => ({ sessions: {} }),
    hostRuntimeConfig: () => ({ yolo: true }),
    jsonResponse: (res, status, payload) => res._resolve(status, payload),
    listAuthProfiles: async () => ({
      activeProfile: null,
      profiles: [
        {
          slug: "work1",
          name: "work1",
          ready: true,
          account: { email: "work1@example.com", planType: "pro" },
        },
      ],
    }),
    localProfilesSupported: true,
    persistAppServerSessions: async () => {},
    readInstalledModels: async (_host, _refresh, connKey) => {
      modelCalls.push(connKey);
      return { models: [{ id: `model-for-${connKey}` }] };
    },
    readJsonBody: async (req) => req._body,
    resolveCatalogCodex: (host, sessionId) => ({
      host,
      cwd: "/repo",
      rollout: { id: sessionId, path: "/repo/rollout.jsonl" },
    }),
    selectTmuxModel: async () => {},
    sessionProfileAssignment: (host, sessionId) =>
      bindings.get(`${host}:${sessionId}`) || null,
    sessionProfiles: new SessionProfileAssignments({
      read: (h, id) => bindings.get(`${h}:${id}`) || null,
      write: async (h, id, v) => {
        if (v) bindings.set(`${h}:${id}`, v);
        else bindings.delete(`${h}:${id}`);
      },
      session: () => null,
      blocked: () => false,
      verify: async () => ({}),
      migrate: async () => {},
    }),
    sessionYolo: () => true,
    snapshot: { hosts: [{ alias: "gpu-a", reachable: true, agents: [] }] },
  }));

  const modelsRes = await invokeRoute(handler, {
    method: "GET",
    path: "/api/models?host=gpu-a&profile=work1",
  });
  assert.equal(modelsRes.status, 200);
  assert.equal(modelCalls[0], "account-work1");

  const bindRes = await invokeRoute(handler, {
    method: "POST",
    path: "/api/session/profile",
    body: { host: "gpu-a", sessionId: "dormant-1", slug: "work1" },
  });
  assert.equal(bindRes.status, 200);
  assert.equal(bindRes.payload.assignment?.profile, "work1");

  // Wake controller must wake dormant-1 on account-work1!
  let wokenConnKey = "";
  const wake = createAppServerWakeController(() => ({
    findLiveAgent: () => null,
    historicalSessions: new Map(),
    resolveCatalogCodex: (host, sessionId) => ({
      host,
      cwd: "/repo",
      appServerManaged: true,
      executable: "codex",
      rollout: { id: sessionId, path: "/repo/rollout.jsonl", cwd: "/repo" },
    }),
    getManagementState: () => ({ sessions: {} }),
    sessionProfileAssignment: (host, sessionId) =>
      bindings.get(`${host}:${sessionId}`) || null,
    sessionKey: (h, id) => `${h}:${id}`,
    appServerManager: {
      isConnected: () => false,
      prepareHost: async () => {},
    },
    codexExecutable: (e) => e || "codex",
    detectRemoteSessionWriter: async () => null,
    hostRuntimeConfig: () => ({ yolo: true }),
    newSessionConnectionKey: async () => "active",
    recoveryAgent: async (a) => a,
    resumeManagedAppServerSession: async (opts) => {
      wokenConnKey = opts.connectionKey;
      return opts;
    },
    sessionYolo: () => true,
  }));
  await wake.ensureConnected({ host: "gpu-a", sessionId: "dormant-1" });
  assert.equal(wokenConnKey, "account-work1");

  const unbindRes = await invokeRoute(handler, {
    method: "POST",
    path: "/api/session/profile",
    body: { host: "gpu-a", sessionId: "dormant-1", action: "unbind" },
  });
  assert.equal(unbindRes.status, 200);
  assert.equal(unbindRes.payload.assignment, null);
});

test("PROFILE_DELETE_PROBE deletes active profiles, clears or promotes active marker, and supports __host_default__", () => {
  const tempHome = mkdtempSync(path.join(tmpdir(), "scope-del-prof-"));
  try {
    const codexDir = path.join(tempHome, ".codex");
    const profilesRoot = path.join(codexDir, "scope-auth-profiles");
    const work1Home = path.join(profilesRoot, "work1", "home");
    const work2Home = path.join(profilesRoot, "work2", "home");
    mkdirSync(work1Home, { recursive: true });
    mkdirSync(work2Home, { recursive: true });
    writeFileSync(path.join(codexDir, "auth.json"), '{"base":true}\n');
    writeFileSync(path.join(work1Home, "auth.json"), '{"work1":true}\n');
    writeFileSync(path.join(work2Home, "auth.json"), '{"work2":true}\n');
    writeFileSync(path.join(profilesRoot, "active"), "work1\n");

    const runDelete = (slug) =>
      spawnSync(pythonExecutable(), ["-", slug, slug], {
        input: PROFILE_DELETE_PROBE,
        env: {
          ...process.env,
          HOME: tempHome,
          USERPROFILE: tempHome,
          PYTHONIOENCODING: "utf-8",
        },
        encoding: "utf8",
      });

    // 1. Delete currently active profile `work1` when base auth.json exists -> removes work1 & clears active marker
    const delWork1 = runDelete("work1");
    assert.equal(delWork1.status, 0, delWork1.stderr);
    const parsed1 = JSON.parse(delWork1.stdout.trim());
    assert.equal(parsed1.removed, true);
    assert.equal(parsed1.clearedActive, true);
    assert.equal(parsed1.promotedProfile, null);
    assert.equal(existsSync(path.join(profilesRoot, "work1")), false);
    assert.equal(existsSync(path.join(profilesRoot, "active")), false);
    assert.equal(existsSync(path.join(codexDir, "auth.json")), true);

    // 2. Delete __host_default__ (base auth.json) -> removes base auth.json and promotes remaining ready `work2`!
    const delBase = runDelete("__host_default__");
    assert.equal(delBase.status, 0, delBase.stderr);
    const parsedBase = JSON.parse(delBase.stdout.trim());
    assert.equal(parsedBase.removed, true);
    assert.equal(parsedBase.promotedProfile, "work2");
    assert.equal(existsSync(path.join(codexDir, "auth.json")), false);
    assert.equal(
      readFileSync(path.join(profilesRoot, "active"), "utf8").trim(),
      "work2",
    );

    // 3. Delete last remaining active profile `work2` when base auth.json is absent -> removes work2 & clears active marker cleanly
    const delWork2 = runDelete("work2");
    assert.equal(delWork2.status, 0, delWork2.stderr);
    const parsed2 = JSON.parse(delWork2.stdout.trim());
    assert.equal(parsed2.removed, true);
    assert.equal(parsed2.clearedActive, true);
    assert.equal(parsed2.promotedProfile, null);
    assert.equal(existsSync(path.join(profilesRoot, "work2")), false);
    assert.equal(existsSync(path.join(profilesRoot, "active")), false);
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("authRoutes allows deleting active or bound-idle profiles via prepareProfileDeletion and avoids window.confirm in UI", async () => {
  const prepCalls = [];
  const delCalls = [];
  const handler = authRoutes(() => ({
    accountQuotas: {},
    appServerActiveAuthFailoverJobs: new Map(),
    auditLifecycle: async () => {},
    authProfileManager: {
      cancelForProfile: async () => 0,
    },
    authRestartJobs: new Map(),
    checkedProfileSlug: (s) => s,
    deleteAuthProfile: async (host, slug) => {
      delCalls.push([host, slug]);
      return { ok: true, slug, removed: true, clearedActive: true };
    },
    hostCodexExecutable: () => "codex",
    jsonResponse: (res, status, payload) => res._resolve(status, payload),
    latestAuthRestartJob: () => null,
    listAuthProfiles: async () => ({
      defaultAuthPresent: true,
      activeProfile: "work1",
      profiles: [{ slug: "work1", name: "work1", ready: true, active: true }],
    }),
    localProfilesSupported: true,
    normalizeProfileName: (s) => ({ name: s, slug: s }),
    prepareProfileDeletion: async (host, slug) => {
      prepCalls.push([host, slug]);
      return { unboundSessions: 2, releasedSessions: 1 };
    },
    publicAuthRestartJob: (j) => j,
    publicProfileFailoverJob: () => null,
    readJsonBody: async (req) => req._body,
    readLocalAuthProfiles: async () => ({}),
    runProfileWrite: async () => ({}),
    saveHostRuntimeConfig: async () => {},
    snapshot: { hosts: [{ alias: "yifei-google", reachable: true, agents: [] }] },
    startAuthRestart: () => ({}),
  }));

  const res = await invokeRoute(handler, {
    method: "POST",
    path: "/api/auth/profiles/delete",
    body: {
      host: "yifei-google",
      slug: "work1",
      confirmation: "yifei-google:work1",
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.payload.removed, true);
  assert.equal(res.payload.clearedActive, true);
  assert.equal(res.payload.unboundSessions, 2);
  assert.deepEqual(prepCalls, [["yifei-google", "work1"]]);
  assert.deepEqual(delCalls, [["yifei-google", "work1"]]);

  const accountActions = readFileSync(
    new URL("../features/workspace/actions/account-actions.ts", import.meta.url),
    "utf8",
  );
  const deleteFn = accountActions
    .split("export async function deleteAuthProfile(")[1]
    .split("export async function activateAuthProfile(")[0];
  assert.doesNotMatch(deleteFn, /window\.confirm/);
  assert.doesNotMatch(deleteFn, /profile\.active/);

  const profileList = readFileSync(
    new URL("../features/accounts/AccountProfileList.tsx", import.meta.url),
    "utf8",
  );
  assert.match(profileList, /confirmingSlug/);
});
