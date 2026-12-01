import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { normalizeHostRuntimeConfig } from "../lib/runtime-config.js";
import { authRoutes } from "../bridge/routes/accounts.mjs";
import { CliConversations } from "../bridge/providers/conversations.mjs";

test("normalizeHostRuntimeConfig validates and preserves defaultAgyProfile", () => {
  assert.equal(normalizeHostRuntimeConfig({ defaultAgyProfile: "acc2" }).defaultAgyProfile, "acc2");
  assert.equal(normalizeHostRuntimeConfig({ defaultAgyProfile: "" }).defaultAgyProfile, "");
  assert.equal(normalizeHostRuntimeConfig({ defaultAgyProfile: "../escape" }).defaultAgyProfile, "");
  assert.equal(
    normalizeHostRuntimeConfig({ yolo: false }, { defaultAgyProfile: "acc2" }).defaultAgyProfile,
    "acc2",
  );
});

test("POST /api/auth/agy-profiles/activate validates profile, persists defaultAgyProfile, and switches cleanly", async () => {
  let saved = null;
  let lastResp = null;
  let nextBody = {};
  const route = authRoutes(() => ({
    snapshot: { hosts: [{ alias: "gpu-box-1", reachable: true, agents: [] }] },
    accountQuotas: {
      readProviderAuthStatuses: async () => ({
        host: "gpu-box-1",
        antigravity: {
          installed: true,
          loggedIn: true,
          email: "main@example.com",
          profiles: [
            { profile: "acc2", installed: true, loggedIn: true, email: "second@example.com" },
          ],
        },
      }),
    },
    saveHostRuntimeConfig: async (host, patch) => {
      saved = { host, patch };
      return patch;
    },
    auditLifecycle: async () => {},
    readJsonBody: async () => nextBody,
    jsonResponse: (_res, status, value) => {
      lastResp = { status, value };
    },
  }));

  // 1. Activate detected isolated profile acc2
  nextBody = { host: "gpu-box-1", profile: "acc2" };
  await route({ method: "POST" }, {}, new URL("http://localhost/api/auth/agy-profiles/activate"));
  assert.equal(lastResp.status, 200);
  assert.equal(lastResp.value.activeProfile, "acc2");
  assert.deepEqual(saved, { host: "gpu-box-1", patch: { defaultAgyProfile: "acc2" } });

  // 2. Switch back to default ("")
  nextBody = { host: "gpu-box-1", profile: "" };
  await route({ method: "POST" }, {}, new URL("http://localhost/api/auth/agy-profiles/activate"));
  assert.equal(lastResp.status, 200);
  assert.equal(lastResp.value.activeProfile, "");
  assert.deepEqual(saved, { host: "gpu-box-1", patch: { defaultAgyProfile: "" } });

  // 3. Reject unknown profile with 404
  nextBody = { host: "gpu-box-1", profile: "missing-profile" };
  await route({ method: "POST" }, {}, new URL("http://localhost/api/auth/agy-profiles/activate"));
  assert.equal(lastResp.status, 404);

  // 4. Reject invalid traversal profile name with 400
  nextBody = { host: "gpu-box-1", profile: "../bad" };
  await route({ method: "POST" }, {}, new URL("http://localhost/api/auth/agy-profiles/activate"));
  assert.equal(lastResp.status, 400);
});

test("CliConversations applies host defaultAgyProfile to new AGY sessions without mutating existing ones", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "scope-agy-prof-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const launched = [];
  const service = new CliConversations({
    filename: path.join(dir, "cli.json"),
    hosts: () => [{ alias: "gpu-box-1", reachable: true }],
    settings: () => ({ executable: "agy" }),
    catalog: {
      get: (key) =>
        key === '["gpu-box-1","antigravity","existing-default"]'
          ? { key, host: "gpu-box-1", provider: "antigravity", sessionId: "existing-default", cwd: "/work" }
          : null,
    },
    defaultAgyProfile: () => "acc2",
    adapter: {
      launch: async (task) => {
        launched.push(task);
        return { kind: "remote-cli", id: task.id };
      },
      poll: async () => ({ status: "running", events: [] }),
    },
  });

  // New AGY session without explicit agyProfile inherits host default "acc2"
  await service.send({
    host: "gpu-box-1",
    provider: "antigravity",
    cwd: "/work",
    prompt: "hello from default active acc2",
  });
  assert.equal(launched[0].agyProfile, "acc2");

  // Existing default-profile session preserves empty profile (does not switch its profile unexpectedly)
  await service.send({
    key: '["gpu-box-1","antigravity","existing-default"]',
    prompt: "continue existing default session",
  });
  assert.equal(launched[1].agyProfile, undefined);
});
