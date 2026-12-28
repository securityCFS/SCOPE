import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CliConversations,
  MAX_STORED_TURNS,
  compactSessionTurns,
} from "../bridge/providers/conversations.mjs";
import { cliConversationRoutes } from "../bridge/providers/conversation-routes.mjs";
import { jsonResponse, requestHandler } from "../bridge/http.mjs";
import { PluginEventHub } from "../bridge/plugins/event-hub.mjs";
import { agyProfileEnvPrefix, normalizeAgyProfile } from "../bridge/providers/native-models.mjs";
import { createHostCommand } from "../bridge/transport/host-command.mjs";
import { mergeCatalogEntries } from "../lib/session-catalog-merge.js";

async function service(t, overrides = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "scope-native-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const options = { filename: path.join(dir, "sessions.json"), hosts: () => [{ alias: "test-host", reachable: true }], settings: (provider, host) => ({ executable: provider === "claude" ? "claude" : "agy", preLaunchCommand: host === "test-host" ? "source ~/.env.sh" : "" }), catalog: { get: () => null, refresh: async () => {} }, adapter: {
    launch: async (task, config) => { calls.push({ task, config }); },
    poll: async () => ({ status: "completed", text: "done", sessionId: "native-id" }),
    ...overrides,
  } };
  return { client: await new CliConversations(options).load(), options, calls };
}
test("native turns persist, resume the same session, and enforce provider proxy setup", async (t) => {
  const { client, options, calls } = await service(t);
  const first = await client.send({ host: "test-host", cwd: "/workspace", provider: "claude", prompt: "one" });
  assert.equal(first.status, "running");
  await assert.rejects(client.send({ key: first.key, prompt: "duplicate" }), /上一轮/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].config.providers.claude.preLaunchCommand, "source ~/.env.sh");
  assert.equal(calls[0].task.permissionMode, "auto");
  const recovered = await new CliConversations(options).load();
  assert.equal((await recovered.read(first.key)).sessionId, "native-id");
  await recovered.send({ key: first.key, prompt: "two", model: "opus" });
  assert.equal(calls[1].task.resumeSessionId, "native-id");
  assert.equal(calls[1].config.providers.claude.model, "opus");
  const agy = await client.send({ host: "test-host", cwd: "/workspace", provider: "antigravity", prompt: "hello" });
  assert.equal(agy.provider, "antigravity");
  assert.equal(calls.at(-1).config.providers.antigravity.preLaunchCommand, "source ~/.env.sh");
});

function agyAccounts(extra = {}) {
  const account = { installed: true, loggedIn: true };
  return { antigravity: { ...account, profiles: [{ ...account, profile: "acc2", ...extra }] } };
}

async function pendingSwitch(t) {
  const { client, calls, options } = await service(t, {
    poll: async () => ({ status: "waiting_permission", sessionId: "test-native", permissions: [{ id: "ask" }] }),
  });
  options.lifecycle = client.lifecycle = async () => ({ phase: "active" });
  options.providerAuth = client.providerAuth = async () => agyAccounts({ email: "second@example.test" });
  const { key } = await client.send({ host: "test-host", cwd: "/workspace", provider: "antigravity", prompt: "one" });
  const live = await client.read(key);
  const request = { key, expectedProfile: "", profile: "acc2", defer: true };
  await assert.rejects(client.switchAgyProfile({ ...request, expectedEmail: "stale@example.test" }), /登录身份/);
  await client.switchAgyProfile(request);
  const item = { key, id: "q-followup-1", turnId: live.turns.at(-1).id, profile: "acc2", prompt: "follow up" };
  await client.queueAgyFollowup(item);
  return { item, client, options, calls, key };
}

test("a queued AGY message survives reload and dispatches once, never through the live approval", async t => {
  const { item, client, options, calls, key } = await pendingSwitch(t);
  assert.equal((await client.queueAgyFollowup(item)).agyQueued.id, item.id);
  assert.equal((await client.read(key)).permissions[0].id, "ask");
  await assert.rejects(client.send({ key, prompt: "bypass" }), /排队/);
  await client.refresh();
  assert.equal(calls.length, 1);
  const restored = await new CliConversations(options).load();
  options.adapter.poll = async () => ({ status: "completed", sessionId: "test-native" });
  await Promise.all([restored.refresh(), restored.refresh()]);
  await restored.refresh();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].task.agyProfile, "acc2");
  assert.equal(calls[1].task.agyHistoryProfile, "");
  assert.equal(calls[1].task.agyExpectedEmail, "second@example.test");
  assert.equal(calls[1].task.resumeSessionId, "test-native");
  assert.equal(calls[1].task.prompt, item.prompt);
  assert.equal((await restored.read(key)).agyQueued, undefined);
});

test("AGY queued drafts are recoverable on stop, changed login or pre-launch failure", async t => {
  for (const mode of ["stop", "change", "launch"]) {
    const { item, client, options, calls, key } = await pendingSwitch(t);
    options.adapter.poll = async () => ({ status: mode === "stop" ? "stopped" : "completed", sessionId: "test-native" });
    if (mode === "change") client.providerAuth = async () => agyAccounts({ email: "different@example.test" });
    if (mode === "launch") options.adapter.launch = async () => { throw Object.assign(new Error("offline"), { beforeLaunch: true }); };
    await client.refresh();
    await client.refresh();
    const stopped = await client.read(key);
    assert.equal(stopped.agyQueued.prompt, item.prompt);
    assert.ok(stopped.agyQueued.error);
    assert.equal(stopped.agyProfile || "", "");
    assert.equal(calls.length, 1);
    await client.queueAgyFollowup({ key, id: item.id, cancel: true });
    assert.equal((await client.read(key)).agyQueued, undefined);
  }
});

test("a managed project relocation keeps the same native conversation and survives catalog refresh", async t => {
  const { client, calls } = await service(t);
  const { key } = await client.send({ host: "test-host", cwd: "/old", provider: "antigravity", prompt: "one" });
  await client.read(key);
  const original = client.entries()[0];
  Object.assign(client.sessions.get(key), { cwd: "/new", projectCwdPinned: true });
  const nativeKey = JSON.stringify([original.host, original.provider, original.sessionId]);
  const merged = mergeCatalogEntries([{ ...original, key: nativeKey }], client.entries());
  assert.deepEqual(merged.map(x => x.cwd), ["/new"]);
  await client.send({ key, prompt: "two" });
  assert.equal(calls[1].task.resumeSessionId, original.sessionId);
  assert.equal(calls[1].task.cwd, "/new");
});

test("AGY chat switches persist across reload, preserving the native owner, history and other chats", async t => {
  const { client, calls, options } = await service(t);
  const checks = [];
  options.lifecycle = client.lifecycle = async (...args) => { checks.push(args); return { phase: "active" }; };
  options.providerAuth = client.providerAuth = async () => agyAccounts();
  options.defaultAgyProfile = client.defaultAgyProfile = () => "acc2";
  const start = { provider: "antigravity", host: "test-host", cwd: "/workspace", prompt: "hello" };
  const { key } = await client.send({ ...start, agyProfile: "" });
  assert.equal(calls[0].task.agyProfile, "");
  const before = await client.read(key);
  const other = await client.send({ ...start, agyProfile: "" });
  const switched = await client.switchAgyProfile({ key, profile: "acc2", expectedProfile: "" });
  assert.equal(calls.length, 2);
  assert.equal(switched.key, key);
  assert.equal(switched.sessionId, before.sessionId);
  assert.deepEqual(switched.turns, before.turns);
  assert.equal(switched.agyProfile, "acc2");
  assert.equal(switched.agyHistoryProfile, "");
  assert.deepEqual(checks.at(-1)[4], { agyProfile: "", agyTargetProfile: "acc2" });
  const loaded = await new CliConversations(options).load();
  assert.equal((await loaded.read(key)).agyProfile, "acc2");
  assert.equal(loaded.entries().find(x => x.key === other.key).agyProfile, "");
  assert.equal(loaded.entries().find(x => x.key === key).profile, "");
  await assert.rejects(loaded.send({ key, prompt: "stale", agyProfile: "" }), /账号已变更/);
  await loaded.send({ key, prompt: "continue" });
  assert.equal(calls.at(-1).task.resumeSessionId, before.sessionId);
  assert.equal(calls.at(-1).task.agyProfile, "acc2");
  assert.equal(calls.at(-1).task.agyHistoryProfile, "");
  assert.equal(checks.at(-1)[4], undefined);
  await loaded.read(key);
  await loaded.switchAgyProfile({ key, profile: "", expectedProfile: "acc2" });
  await loaded.send({ key, prompt: "back" });
  assert.equal(calls.at(-1).task.agyProfile, "");
  assert.equal(calls.at(-1).task.agyHistoryProfile, undefined);
  assert.equal((await loaded.send(start)).agyProfile, "acc2");
});

test("AGY switches reject busy, stale, locked, unverified, invalid and missing profiles without sending", async t => {
  const { client, calls } = await service(t);
  const { key } = await client.send({ host: "test-host", cwd: "/w", provider: "antigravity", prompt: "hello" });
  const request = { key, profile: "acc2", expectedProfile: "" };
  client.lifecycle = async () => { throw new Error("external lock"); };
  client.providerAuth = async () => agyAccounts({ verificationRequired: true });
  for (const status of ["running", "waiting_permission", "stopping", "unknown", "launching", "finishing"]) {
    client.sessions.get(key).status = status;
    client.sessions.get(key).sessionId = "native-id";
    await assert.rejects(client.switchAgyProfile(request), /等待本轮/);
  }
  const before = await client.read(key);
  await assert.rejects(client.switchAgyProfile({ ...request, profile: "../bad" }), /无效/);
  await assert.rejects(client.switchAgyProfile({ ...request, expectedProfile: "acc2" }), /已变更/);
  await assert.rejects(client.switchAgyProfile({ ...request, profile: "missing" }), /未登录/);
  await assert.rejects(client.switchAgyProfile(request), /验证/);
  client.providerAuth = async () => agyAccounts({ loggedIn: false });
  await assert.rejects(client.switchAgyProfile(request), /未登录/);
  client.providerAuth = async () => agyAccounts();
  await assert.rejects(client.switchAgyProfile(request), /external lock/);
  client.lifecycle = async () => ({ phase: "active" });
  client.save = async () => { throw new Error("disk full"); };
  await assert.rejects(client.switchAgyProfile(request), /disk full/);
  assert.deepEqual(await client.read(key), before);
  assert.equal(calls.length, 1);
});

test("a deferred AGY switch preserves live permissions, rechecks verification and applies only to the next ACP process", async t => {
  const permission = { id: "p1", kind: "acp-permission" };
  const controls = [];
  const { client, calls, options } = await service(t, {
    poll: async () => ({ status: "waiting_permission", sessionId: "live", permissions: [permission] }),
    control: async (job, action) => { controls.push({ job, action }); return {}; },
  });
  const checks = [];
  client.lifecycle = options.lifecycle = async (...args) => { checks.push(args); return { phase: "active" }; };
  client.providerAuth = options.providerAuth = async () => agyAccounts({ verificationRequired: true });
  const { key } = await client.send({ host: "test-host", cwd: "/w", provider: "antigravity", prompt: "hello" });
  await client.read(key);
  const job = client.sessions.get(key).job;
  const request = { key, expectedProfile: "", profile: "acc2", defer: true };
  const next = await client.switchAgyProfile(request);
  assert.equal(next.agyNextProfile, "acc2");
  assert.equal(next.status, "waiting_permission");
  assert.deepEqual(next.permissions, [permission]);
  assert.equal(client.sessions.get(key).job, job);
  assert.equal(job.agyProfile, "");
  assert.equal(controls.length, 0);
  assert.equal(checks.length, 0);
  await assert.rejects(client.control({ key, action: "message", prompt: "do not queue" }), /下一轮账号/);
  await client.switchAgyProfile({ ...request, expectedProfile: "acc2", profile: "" });
  assert.equal((await client.read(key)).agyNextProfile, undefined);
  await client.switchAgyProfile(request);
  const reloaded = await new CliConversations(options).load();
  assert.equal((await reloaded.read(key)).agyNextProfile, "acc2");
  await reloaded.control({ key, action: "permission", requestId: "p1", decision: "deny" });
  assert.equal(controls.length, 1);
  assert.equal(controls[0].job.id, job.id);
  reloaded.adapter.poll = async () => ({ status: "completed", sessionId: "live" });
  await reloaded.read(key);
  await assert.rejects(reloaded.send({ key, prompt: "resume" }), /验证/);
  assert.equal(calls.length, 1);
  assert.equal((await reloaded.read(key)).agyNextProfile, "acc2");
  reloaded.providerAuth = async () => agyAccounts();
  const resumed = await reloaded.send({ key, prompt: "resume", agyProfile: "acc2" });
  assert.equal(resumed.agyNextProfile, undefined);
  assert.equal(resumed.agyProfile, "acc2");
  assert.equal(calls[1].task.agyHistoryProfile, "");
  assert.equal(calls[1].task.resumeSessionId, "live");
  assert.deepEqual(checks.at(-1)[4], { agyProfile: "", agyTargetProfile: "acc2" });
});

test("AGY switch locks both aliases and restores the last account if ACP fails before sending", async t => {
  const { client, calls } = await service(t);
  const { key } = await client.send({ host: "test-host", cwd: "/w", provider: "antigravity", prompt: "hello" });
  const before = await client.read(key);
  client.catalog.get = () => ({ ...before, key: "alias" });
  client.lifecycle = async () => ({ phase: "active" });
  let release;
  client.providerAuth = () => new Promise(resolve => { release = resolve; });
  const switching = client.switchAgyProfile({ key: "alias", profile: "acc2", expectedProfile: "" });
  await assert.rejects(client.send({ key, prompt: "race" }), /启动/);
  await assert.rejects(client.send({ key: "alias", prompt: "race" }), /启动/);
  await assert.rejects(client.switchAgyProfile({ key, profile: "acc2", expectedProfile: "" }), /等待本轮/);
  release(agyAccounts());
  assert.equal((await switching).key, key);
  client.providerAuth = async () => agyAccounts();
  client.adapter.poll = async () => ({ status: "failed", agyResumeFailed: true, error: "load failed" });
  await client.send({ key, prompt: "one follow up" });
  const failed = await client.read(key);
  assert.equal(failed.agyProfile, "");
  assert.equal(failed.sessionId, before.sessionId);
  assert.match(failed.turns.at(-1).error, /恢复原账号/);
  assert.equal(failed.turns.at(-1).notLaunched, true);
  assert.equal(calls.length, 2);
});

test("external AGY sessions accept only a SCOPE preference and remain protected by the native writer lock", async t => {
  const { client, calls } = await service(t);
  client.catalog.get = key => ({ key, host: "test-host", cwd: "/w", provider: "antigravity", sessionId: "external", externalLock: { locked: true } });
  client.providerAuth = async () => agyAccounts();
  let checks = 0;
  client.lifecycle = async () => { checks++; throw new Error("native writer"); };
  const request = { key: "external", profile: "acc2", expectedProfile: "" };
  await assert.rejects(client.switchAgyProfile(request), /等待本轮/);
  const staged = await client.switchAgyProfile({ ...request, defer: true });
  assert.equal(staged.agyNextProfile, "acc2");
  assert.equal(staged.agyHistoryProfile, "");
  assert.equal(checks, 0);
  await assert.rejects(client.send({ key: "external", prompt: "later" }), /native writer/);
  assert.equal(checks, 1);
  assert.equal(calls.length, 0);
});

test("POST agy-profile adopts scanned AGY history and keeps lock and model probes on their respective profiles", async t => {
  const { client, calls } = await service(t);
  client.catalog.get = key => ({ key, host: "test-host", cwd: "/w", provider: "antigravity", sessionId: "scanned", profile: "acc2" });
  client.providerAuth = async () => agyAccounts();
  const checks = [];
  client.lifecycle = async (...args) => { checks.push(args); return { phase: "active" }; };
  const probes = [];
  client.models = { validate: async (...args) => { probes.push(args); } };
  const route = cliConversationRoutes(client, {
    readJsonBody: async () => ({ key: "history", profile: "", expectedProfile: "acc2" }),
    jsonResponse: (res, status, body) => Object.assign(res, { status, body }),
  });
  const result = { setHeader() {} };
  await route({ method: "POST" }, result, new URL("http://localhost/api/cli-conversations/agy-profile"));
  assert.equal(result.status, 200);
  assert.equal(result.body.agyProfile, "");
  assert.equal(result.body.agyHistoryProfile, "acc2");
  assert.equal(calls.length, 0);
  await client.send({ key: "history", prompt: "next", model: "pro" });
  assert.equal(calls[0].task.resumeSessionId, "scanned");
  assert.equal(calls[0].task.agyHistoryProfile, "acc2");
  assert.equal(calls[0].task.agyProfile, "");
  assert.equal(checks.at(-1)[4].agyProfile, "acc2");
  assert.equal(probes[0][3], undefined);
});

test("native messages preserve the full accepted prompt and attachment paths", async t => {
  const { client, calls } = await service(t);
  const prompt = "x".repeat(59_980) + "TAIL_INSTRUCTION";
  await client.send({ host: "test-host", cwd: "/workspace", provider: "claude", prompt });
  assert.equal(calls[0].task.prompt, prompt);
  const attachment = { name: "notes.txt", remotePath: "/tmp/notes.txt", kind: "file", size: 1, mimeType: "text/plain" };
  await client.send({ host: "test-host", cwd: "/other", provider: "antigravity", prompt, attachments: [attachment] });
  assert.ok(calls[1].task.prompt.startsWith(prompt));
  assert.ok(calls[1].task.prompt.includes(attachment.remotePath));
});

test("AGY full permission is explicit, persists for continuation, and is not accepted for Claude", async t => {
  const { client, options, calls } = await service(t);
  const session = await client.send({ host: "test-host", cwd: "/workspace", provider: "antigravity", prompt: "one", permissionMode: "full" });
  assert.equal(calls[0].task.permissionMode, "full");
  const recovered = await new CliConversations(options).load();
  await recovered.read(session.key);
  await recovered.send({ key: session.key, prompt: "two" });
  assert.equal(calls[1].task.permissionMode, "full");
  assert.equal(calls[1].task.resumeSessionId, "native-id");
  assert.equal(calls[1].config.providers.antigravity.preLaunchCommand, "source ~/.env.sh");
  await assert.rejects(client.send({ host: "test-host", cwd: "/workspace", provider: "claude", prompt: "test", permissionMode: "full" }), /不支持此权限/);
  assert.equal(calls.length, 2);
});

test("Claude effort persists across reload and busy external writers block resume and archive", async t => {
  const { client, options, calls } = await service(t);
  const first = await client.send({ host: "test-host", cwd: "/workspace", provider: "claude", prompt: "one", effort: "high" });
  await client.read(first.key);
  const recovered = await new CliConversations(options).load();
  await recovered.send({ key: first.key, prompt: "two", model: "opus", effort: "low", permissionMode: "auto" });
  assert.equal(calls.at(-1).task.effort, "low");
  await recovered.read(first.key);
  recovered.lifecycle = async () => { throw new Error("terminal writer active"); };
  await assert.rejects(recovered.send({ key: first.key, prompt: "three" }), /writer/);
  await assert.rejects(recovered.changeState({ key: first.key, action: "archive" }), /writer/);
  assert.equal(calls.length, 2);
  recovered.lifecycle = async (_host, _id, action) => ({ phase: action === "archive" ? "archived" : action === "delete" ? "deleted" : "active" });
  await recovered.changeState({ key: first.key, action: "archive" });
  assert.equal(recovered.entries()[0].phase, "archived");
  await recovered.changeState({ key: first.key, action: "delete" });
  assert.equal(recovered.entries()[0].phase, "deleted");
  await recovered.changeState({ key: first.key, action: "restore" });
  assert.equal(recovered.entries()[0].phase, "active");
});
test("ambiguous launch is polled without launching a second agent", async (t) => {
  let launches = 0;
  const { client } = await service(t, { launch: async () => { launches++; throw new Error("connection lost"); } });
  const first = await client.send({ host: "test-host", cwd: "/workspace", provider: "antigravity", prompt: "one" });
  assert.equal(first.status, "unknown");
  await assert.rejects(client.send({ key: first.key, prompt: "retry" }), /上一轮/);
  assert.equal((await client.read(first.key)).status, "completed");
  assert.equal(launches, 1);
});

test("background refresh completes a native turn even when its conversation is not open", async (t) => {
  const { client } = await service(t);
  await client.send({ host: "test-host", cwd: "/workspace", provider: "claude", prompt: "one" });
  await client.refresh();
  assert.equal(client.entries()[0].status, "completed");
  assert.equal(client.entries()[0].sessionId, "native-id");
});
test("native conversations reject offline/local hosts and invalid identity instead of starting fresh", async (t) => {
  const { client, calls } = await service(t);
  for (const body of [{ host: "@local" }, { host: "missing" }, { key: "unknown", host: "test-host" }]) {
    await assert.rejects(client.send({ provider: "claude", cwd: "/workspace", prompt: "test", ...body }));
  }
  assert.equal(calls.length, 0);
});

test("historical AGY resumes its native identity and concurrent discovery cannot duplicate a turn", async (t) => {
  const { client, calls } = await service(t);
  client.catalog.get = () => ({ key: "history", host: "test-host", cwd: "/workspace", provider: "antigravity", sessionId: "original-native" });
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  client.models = { validate: async () => barrier };
  const first = client.send({ key: "history", prompt: "continue", model: "supported", permissionMode: "workspace" });
  const second = client.send({ key: "history", prompt: "duplicate", model: "supported" });
  release();
  const results = await Promise.allSettled([first, second]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].task.resumeSessionId, "original-native");
  assert.equal(calls[0].task.permissionMode, "workspace");
});

test("unsupported AGY model is rejected before any session or remote launch is created", async t => {
  const { client, calls } = await service(t);
  client.models = { validate: async () => { throw new Error("unsupported model"); } };
  await assert.rejects(client.send({ host: "test-host", cwd: "/workspace", provider: "antigravity", prompt: "hi", model: "invented" }), /unsupported/);
  assert.equal(calls.length, 0);
  assert.equal(client.entries().length, 0);
});

test("AGY lifecycle passes provider identity and persists reversible archive state", async t => {
  const { client, calls } = await service(t);
  const actions = [];
  client.lifecycle = async (host, id, action, provider) => { actions.push({ host, id, action, provider }); return { phase: action === "archive" ? "archived" : action === "delete" ? "deleted" : "active" }; };
  client.models = { validate: async () => {}, validateAgyOptions: async () => "model-pro-high" };
  const first = await client.send({ host: "test-host", cwd: "/workspace", provider: "antigravity", prompt: "one", model: "model-pro-low", effort: "high" });
  assert.equal(first.model, "model-pro-high");
  assert.equal(calls[0].task.permissionMode, "default");
  assert.equal(calls[0].task.effort, "high");
  await client.read(first.key);
  for (const [action, phase] of [["archive", "archived"], ["delete", "deleted"], ["restore", "active"]]) {
    await client.changeState({ key: first.key, action });
    assert.equal(client.entries()[0].phase, phase);
    assert.equal(actions.at(-1).provider, "antigravity");
  }
  client.lifecycle = async () => { throw new Error("native presence lock"); };
  await assert.rejects(client.send({ key: first.key, prompt: "resume" }), /presence/);
  await assert.rejects(client.changeState({ key: first.key, action: "archive" }), /presence/);
  assert.equal(calls.length, 1);
});

test("interactive controls keep the same job and survive bridge reload with visible approvals", async t => {
  const controls = [];
  let snapshot = {status: "waiting_permission", sessionId: "native-id", permissions: [{id: "approval", tool: "Write", input: {file_path: "/workspace/a"}}], events: [{kind: "assistant", text: "Working"}], partial: "Next"};
  const {client, options, calls} = await service(t, {poll: async () => snapshot, control: async (task, control) => controls.push({task, control})});
  const first = await client.send({host: "test-host", cwd: "/workspace", provider: "claude", prompt: "one"});
  assert.equal(first.interactive, true);
  const recovered = await new CliConversations(options).load();
  const live = await recovered.read(first.key);
  assert.equal(live.permissions[0].tool, "Write");
  assert.equal(live.turns[0].partial, "Next");
  await recovered.control({key: first.key, action: "message", prompt: "follow up"});
  await recovered.control({key: first.key, action: "permission", requestId: "approval", decision: "deny"});
  await recovered.control({key: first.key, action: "stop"});
  assert.equal(calls.length, 1);
  assert.ok(controls.every(c => c.task.id === calls[0].task.id));
  await assert.rejects(recovered.changeState({key:first.key, action:"archive"}), /仍在运行/);
  snapshot = {status: "stopped", sessionId: "native-id", permissions: [], events: live.turns[0].events};
  assert.equal((await recovered.read(first.key)).status, "stopped");
  await assert.rejects(recovered.control({key: first.key, action: "stop"}), /未在运行/);
  const final = await new CliConversations(options).load();
  assert.equal((await final.read(first.key)).turns[0].events[0].text, "Working");
});

test("controls reject unsupported agents and malformed or offline requests", async t => {
  const controls = [];
  const {client} = await service(t, {control: async (...args) => controls.push(args)});
  const agy = await client.send({host:"test-host", cwd:"/workspace", provider:"antigravity", prompt:"hi"});
  client.sessions.get(agy.key).job.interactive = false; // Legacy print jobs cannot be upgraded in flight.
  await assert.rejects(client.control({key:agy.key, action:"stop"}), /没有可用交互通道/);
  const claude = await client.send({host:"test-host", cwd:"/workspace", provider:"claude", prompt:"hi"});
  for (const body of [{action:"unknown"}, {action:"message", prompt:""}, {action:"message", prompt:"x".repeat(60001)}, {action:"permission", decision:"always"}, {action:"permission", decision:"allow", answers:{q:{}}}, {action:"stop", id:"../evil"}]) {
    await assert.rejects(client.control({key:claude.key, ...body}));
  }
  client.hosts = () => [];
  await assert.rejects(client.control({key:claude.key, action:"stop"}), /离线/);
  assert.equal(controls.length, 0);
});

test("AGY ACP form values and permission options round trip unchanged", async t => {
  const controls=[];
  const {client}=await service(t,{control:async(_task,control)=>controls.push(control)});
  const agy=await client.send({host:"test-host",cwd:"/workspace",provider:"antigravity",prompt:"hi"});
  assert.equal(agy.interactive,true);
  await client.control({key:agy.key,action:"permission",requestId:"3",decision:"allow",content:{q1:["1","3"],enabled:false,count:2}});
  assert.deepEqual(controls[0].content,{q1:["1","3"],enabled:false,count:2});
  await client.control({key:agy.key,action:"permission",requestId:"4",decision:"allow",optionId:"allow-once"});
  assert.equal(controls[1].optionId,"allow-once");
});


test("native conversations accept attachment-only sends and mid-turn message attachments", async t => {
  const controls = [];
  const { client, options, calls } = await service(t, {
    control: async (_task, control) => controls.push(control),
  });
  client.resolveAttachments = (items, host, expected) =>
    items.map((item) => ({
      name: `${host}-${expected.scope}-${item.token}.png`,
      mimeType: "image/png",
      size: 123,
      kind: "image",
      remotePath: `/home/dev/.codex/scope-attachments/${item.token}.png`,
    }));
  const created = await client.send({
    host: "test-host",
    cwd: "/workspace",
    provider: "claude",
    prompt: "",
    attachments: [{ token: "tok1" }],
    attachmentScope: "new-session",
  });
  assert.equal(created.turns[0].prompt, "[附件: test-host-new-session-tok1.png]");
  assert.match(calls[0].task.prompt, /\/home\/dev\/\.codex\/scope-attachments\/tok1\.png/);

  const recovered = await new CliConversations({
    ...options,
    resolveAttachments: client.resolveAttachments,
  }).load();
  await recovered.control({
    key: created.key,
    action: "message",
    prompt: "结合图片分析",
    attachments: [{ token: "tok2" }],
  });
  assert.match(controls[0].prompt, /结合图片分析/);
  assert.match(controls[0].prompt, /tok2\.png/);
});

test("native conversations track active and finished background subagents", async (t) => {
  let snapshot = {
    status: "running",
    sessionId: "claude-parent-1",
    permissions: [],
    events: [{ kind: "tool", id: "t1", name: "Agent", input: { description: "Run checks", run_in_background: true } }],
    subagents: [
      { id: "t1", taskId: "bg-1", role: "Run checks", typeName: "local_agent", background: true, status: "working", lastAction: "Bash", updatedAt: 1000 },
    ],
  };
  const { client } = await service(t, { poll: async () => snapshot });
  const conv = await client.send({ host: "test-host", cwd: "/workspace", provider: "claude", prompt: "delegate" });
  const running = await client.read(conv.key);
  assert.equal(running.subagents.length, 1);
  assert.equal(running.subagents[0].status, "working");
  assert.equal(client.entries()[0].activeSubagents, 1);

  snapshot = {
    status: "completed",
    sessionId: "claude-parent-1",
    permissions: [],
    events: snapshot.events,
    text: "All done",
    subagents: [
      { id: "t1", taskId: "bg-1", role: "Run checks", typeName: "local_agent", background: true, status: "completed", lastAction: "Checks passed", updatedAt: 2000 },
    ],
  };
  const completed = await client.read(conv.key);
  assert.equal(completed.subagents[0].status, "completed");
  assert.equal(client.entries()[0].activeSubagents, 0);
});

test("native conversations allow @local when allowLocal is enabled and propagate isolated agyProfile", async (t) => {
  const { client, calls } = await service(t);
  client.allowLocal = true;
  client.hosts = () => [{ alias: "@local", reachable: true }, { alias: "test-host", reachable: true }];
  const localClaude = await client.send({
    host: "@local",
    cwd: "/home/user/project",
    provider: "claude",
    prompt: "check local status",
  });
  assert.equal(localClaude.host, "@local");
  assert.equal(calls[0].task.host, "@local");
  assert.equal(calls[0].task.provider, "claude");

  const localAgy2 = await client.send({
    host: "@local",
    cwd: "/home/user/project",
    provider: "antigravity",
    agyProfile: "acc2",
    prompt: "hello agy2",
  });
  assert.equal(localAgy2.agyProfile, "acc2");
  assert.equal(calls[1].task.agyProfile, "acc2");
  assert.equal(client.entries().find((e) => e.key === localAgy2.key)?.profile, "acc2");

  await assert.rejects(
    client.send({ host: "@local", cwd: "/home/user/project", provider: "antigravity", agyProfile: "../bad", prompt: "x" }),
    /无效/,
  );
  assert.equal(normalizeAgyProfile("default"), "");
  assert.equal(normalizeAgyProfile("acc2"), "acc2");
  assert.match(agyProfileEnvPrefix("acc2"), /AGY_PROFILE='acc2'/);
  assert.ok(!agyProfileEnvPrefix("acc2").includes(";"));

  const remoteSeen = [];
  const runner = createHostCommand(
    async (alias, cmd) => {
      remoteSeen.push([alias, cmd]);
      return { code: 0, stdout: "ok", stderr: "" };
    },
    { allowLocal: false },
  );
  await runner("gpu-1", "echo hi");
  assert.deepEqual(remoteSeen, [["gpu-1", "echo hi"]]);
  await assert.rejects(runner("@local", "echo hi"), /远端/);
});

test("native controls support steer vs queue, queue promotion/cancel, and fast default AGY sends", async (t) => {
  const controls = [];
  let modelProbeCalls = 0;
  const queueId = "11111111-1111-4111-8111-111111111111";
  let snapshot = {
    status: "running",
    sessionId: "agy-live-1",
    permissions: [],
    events: [],
    queue: [{ id: queueId, prompt: "queued msg", createdAt: 1000 }],
    steering: null,
  };
  const { client } = await service(t, {
    poll: async () => snapshot,
    control: async (_task, control) => controls.push(control),
  });
  client.models = {
    validate: async () => { modelProbeCalls++; },
    validateAgyOptions: async (_h, m) => { modelProbeCalls++; return m; },
  };
  // Default AGY send (no explicit model/effort/auto/plan) skips blocking model probe.
  const conv = await client.send({
    host: "test-host",
    cwd: "/workspace",
    provider: "antigravity",
    prompt: "fast default start",
  });
  assert.equal(modelProbeCalls, 0);

  const live = await client.read(conv.key);
  assert.equal(live.queue.length, 1);
  assert.equal(live.queue[0].id, queueId);

  const defaultSteerRes = await client.control({
    key: conv.key,
    action: "message",
    prompt: "default direct steer",
  });
  assert.equal(defaultSteerRes.status, "steering");
  assert.equal(controls.at(-1).mode, "steer");

  const qRes = await client.control({
    key: conv.key,
    action: "message",
    mode: "queue",
    prompt: "wait in queue",
  });
  assert.equal(qRes.status, "queued");
  assert.equal(controls.at(-1).mode, "queue");
  assert.equal(controls.at(-1).displayPrompt, "wait in queue");

  const sRes = await client.control({
    key: conv.key,
    action: "message",
    mode: "steer",
    prompt: "steer immediately",
  });
  assert.equal(sRes.status, "steering");
  assert.equal(controls.at(-1).mode, "steer");

  const promoteRes = await client.control({
    key: conv.key,
    action: "steer",
    queueId,
  });
  assert.equal(promoteRes.status, "steering");
  assert.equal(controls.at(-1).action, "steer");
  assert.equal(controls.at(-1).queueId, queueId);

  await client.control({
    key: conv.key,
    action: "cancel_queued",
    queueId,
  });
  assert.equal(controls.at(-1).action, "cancel_queued");
  assert.equal(controls.at(-1).queueId, queueId);

  await assert.rejects(
    client.control({ key: conv.key, action: "message", mode: "bogus", prompt: "x" }),
    /模式/,
  );
  await assert.rejects(
    client.control({ key: conv.key, action: "steer", queueId: "../bad" }),
    /标识无效/,
  );
  await assert.rejects(
    client.control({ key: conv.key, action: "cancel_queued", queueId: "bad" }),
    /标识无效/,
  );

  snapshot = { status: "completed", sessionId: "agy-live-1", permissions: [], events: [], text: "done" };
  const done = await client.read(conv.key);
  assert.deepEqual(done.queue, []);
  assert.equal(done.steering, null);
});

test("CliConversations deduplicates concurrent sends, control retries, and send-to-control race retries by requestId", async (t) => {
  let launches = 0;
  let controlCalls = 0;
  const { client } = await service(t, {
    launch: async (task) => {
      launches += 1;
      await new Promise((r) => setTimeout(r, 30));
      return { sessionId: `sess-${task.id}` };
    },
    control: async () => {
      controlCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
    },
  });

  const reqId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  // 1. Concurrent duplicate /send with same requestId only launches once.
  const [first, second] = await Promise.all([
    client.send({
      host: "test-host",
      cwd: "/workspace",
      provider: "antigravity",
      prompt: "run once",
      requestId: reqId,
    }),
    client.send({
      host: "test-host",
      cwd: "/workspace",
      provider: "antigravity",
      prompt: "run once",
      requestId: reqId,
    }),
  ]);
  assert.equal(launches, 1);
  assert.equal(first.key, second.key);
  assert.equal(first.turns.length, 1);

  // 2. Retry arriving via /control with the same id after /send transitioned to running is deduplicated.
  const retryAsControl = await client.control({
    key: first.key,
    id: reqId,
    action: "message",
    mode: "queue",
    prompt: "run once",
  });
  assert.equal(retryAsControl.deduplicated, true);
  assert.equal(retryAsControl.status, "deduplicated");
  assert.equal(controlCalls, 0);

  // 3. Concurrent duplicate /control with same id only forwards once.
  const ctrlId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const [c1, c2] = await Promise.all([
    client.control({
      key: first.key,
      id: ctrlId,
      action: "message",
      mode: "queue",
      prompt: "follow-up once",
    }),
    client.control({
      key: first.key,
      id: ctrlId,
      action: "message",
      mode: "queue",
      prompt: "follow-up once",
    }),
  ]);
  assert.equal(controlCalls, 1);
  assert.equal(c1.controlId, ctrlId);
  assert.equal(c2.controlId, ctrlId);
});

test("compactSessionTurns and CliConversations.load shrink bloated multi-turn payloads while preserving follow-up user events", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "scope-compact-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = path.join(dir, "sessions.json");

  const hugeInput = { content: "A".repeat(60_000) };
  const bloatedTurns = Array.from({ length: 30 }, (_, idx) => ({
    id: `turn-${idx}`,
    prompt: `prompt ${idx}`,
    text: `reply ${idx}`,
    status: idx === 29 ? "running" : "completed",
    createdAt: 1_700_000_000_000 + idx * 1000,
    events: [
      { kind: "tool", at: idx, name: "File", input: hugeInput },
      { kind: "user", at: idx + 1, text: `follow-up ${idx}` },
      { kind: "thinking", at: idx + 2, text: "B".repeat(30_000) },
    ],
  }));

  await writeFile(
    filename,
    JSON.stringify([
      {
        key: '["@local","antigravity","bloated-session"]',
        host: "@local",
        cwd: "/work",
        provider: "antigravity",
        sessionId: "bloated-session",
        title: "Bloated",
        status: "running",
        updatedAt: Date.now(),
        turns: bloatedTurns,
      },
    ]),
    "utf8",
  );

  const client = await new CliConversations({
    filename,
    hosts: () => [{ alias: "@local", reachable: true }],
    settings: () => ({ executable: "agy" }),
    catalog: { get: () => null, refresh: async () => {} },
    adapter: { launch: async () => {}, poll: async () => ({ status: "running", events: [] }) },
    allowLocal: true,
  }).load();

  const view = client.view(client.sessions.get('["@local","antigravity","bloated-session"]'));
  assert.equal(view.turns.length, MAX_STORED_TURNS);
  // Older completed turns (before last 2) strip bulky tool/thinking events but retain user follow-ups
  assert.deepEqual(
    view.turns[0].events.map((e) => e.kind),
    ["user"],
  );
  // Latest active turn retains events with truncated oversized input
  const latestTool = view.turns.at(-1).events.find((e) => e.kind === "tool");
  assert.equal(latestTool.input.truncated, true);
  assert.ok(latestTool.input.preview.length <= 16_000);
  // Overall serialized payload drops from >2.5 MB to well under 150 KB
  assert.ok(Buffer.byteLength(JSON.stringify(view), "utf8") < 150_000);
  assert.equal(compactSessionTurns(view), false);
});

test("cliConversationRoutes supports ETag 304 and jsonResponse gzips large payloads", async (t) => {
  const { client } = await service(t, {
    poll: async () => ({
      status: "running",
      sessionId: "native-id",
      events: [{ kind: "assistant", at: 1, text: "x".repeat(12_000) }],
    }),
  });
  const sent = await client.send({
    host: "test-host",
    cwd: "/workspace",
    provider: "claude",
    prompt: "hello",
  });
  await client.read(sent.key);

  const route = cliConversationRoutes(client, {
    readJsonBody: async () => ({}),
    jsonResponse,
    models: { list: async () => [] },
    commands: { list: async () => [] },
  });
  const server = http.createServer(
    requestHandler(
      async (req, res, url) => {
        if (!(await route(req, res, url))) jsonResponse(res, 404, { error: "not found" });
      },
      { host: "127.0.0.1", trustedOrigins: new Set(["http://localhost:3000"]) },
    ),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  // Raw http.request so we can inspect Content-Encoding: gzip and ETag directly
  const get = (headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: `/api/cli-conversations?key=${encodeURIComponent(sent.key)}`,
          method: "GET",
          headers,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () =>
            resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });

  const first = await get({ "Accept-Encoding": "gzip", Origin: "http://localhost:3000" });
  assert.equal(first.status, 200);
  assert.equal(first.headers["content-encoding"], "gzip");
  assert.match(first.headers["vary"] || "", /Accept-Encoding/i);
  assert.match(first.headers["access-control-expose-headers"] || "", /ETag/);
  const etag = first.headers.etag;
  assert.ok(etag);
  const decoded = JSON.parse(gunzipSync(first.body).toString("utf8"));
  assert.equal(decoded.key, sent.key);
  assert.ok(first.body.length < 1000, "gzipped 12KB repetitive JSON should be tiny");

  const second = await get({ "Accept-Encoding": "gzip", "If-None-Match": etag });
  assert.equal(second.status, 304);
  assert.equal(second.body.length, 0);
});

test("PluginEventHub.subscribe disables socket idle timeout and flushes SSE headers", () => {
  const hub = new PluginEventHub({ heartbeatMs: 0 });
  let reqTimeout = -1;
  let resTimeout = -1;
  let flushed = false;
  const req = { socket: { setTimeout: (ms) => { reqTimeout = ms; } }, once() {}, off() {} };
  const res = {
    socket: { setTimeout: (ms) => { resTimeout = ms; } },
    writeHead() {},
    flushHeaders() { flushed = true; },
    write() {},
    once() {},
    off() {},
    writableEnded: false,
    destroyed: false,
  };
  hub.subscribe("demo", req, res);
  assert.equal(reqTimeout, 0);
  assert.equal(resTimeout, 0);
  assert.equal(flushed, true);
  hub.closeAll();
});

test("AGY session commands are never wiped by empty snapshots and commands route prefers non-empty AGY sessions", async (t) => {
  let pollSnapshot = {
    status: "running",
    sessionId: "agy-1",
    commands: [{ name: "compact", description: "Compact conversation" }],
    events: [],
  };
  const controls = [];
  const validateCalls = [];
  const { client } = await service(t, {
    poll: async () => pollSnapshot,
    control: async (_task, control) => controls.push(control),
  });
  client.commands = {
    validate: async (_host, _provider, _cwd, prompt, live) => {
      validateCalls.push({ prompt, live });
      if (Array.isArray(live) && !live.some((c) => c.name === "compact")) {
        throw new Error("rejected against empty live catalog");
      }
    },
  };

  // Start AGY session and populate its command catalog from a live poll.
  const first = await client.send({ host: "test-host", cwd: "/workspace", provider: "antigravity", prompt: "hello" });
  await client.read(first.key);
  assert.equal(client.sessions.get(first.key).commands.length, 1);

  // Subsequent poll with empty commands: [] (startup snapshot of a new turn) must NOT wipe existing commands.
  pollSnapshot = { status: "running", sessionId: "agy-1", commands: [], events: [] };
  await client.read(first.key);
  assert.equal(client.sessions.get(first.key).commands.length, 1);

  // Mid-turn queued /compact on an unpopulated AGY session passes live=undefined (delegated to ACP), not [].
  const second = await client.send({ host: "test-host", cwd: "/other", provider: "antigravity", prompt: "start" });
  client.sessions.get(second.key).commands = [];
  await client.control({ key: second.key, action: "message", prompt: "/compact" });
  assert.equal(validateCalls.at(-1).live, undefined);
  assert.equal(controls.at(-1).prompt, "/compact");

  // Add a Claude session in /other to verify AGY command lookup never returns Claude's commands.
  const claudeSess = await client.send({ host: "test-host", cwd: "/other", provider: "claude", prompt: "hi" });
  client.sessions.get(claudeSess.key).commands = [{ name: "claude-only", description: "Claude command" }];

  // Route GET /api/cli-conversations/commands for AGY in /other skips empty AGY & Claude sessions and falls back to same-host AGY commands.
  const route = cliConversationRoutes(client, {
    readJsonBody: async () => ({}),
    jsonResponse,
    models: { list: async () => [] },
    commands: { list: async () => [] },
  });
  const server = http.createServer(
    requestHandler(
      async (req, res, url) => {
        if (!(await route(req, res, url))) jsonResponse(res, 404, { error: "not found" });
      },
      { host: "127.0.0.1", trustedOrigins: new Set(["http://localhost:3000"]) },
    ),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  const res = await fetch(
    `http://127.0.0.1:${port}/api/cli-conversations/commands?host=test-host&provider=antigravity&cwd=${encodeURIComponent("/other")}`,
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.commands.map((c) => c.name), ["compact"]);
  assert.equal(body.commands[0].kind, "native");
});

test("ambiguous launch self-heals on remote not_found poll and persisted pre-auth SSH failures recover on load", async (t) => {
  let launchCount = 0;
  let pollResult = { status: "not_found", notFound: true, error: "远端未收到启动请求（任务未创建，可安全重试）" };
  const { client, options } = await service(t, {
    launch: async () => {
      launchCount += 1;
      if (launchCount === 1) throw new Error("远端命令超过 20 秒");
      return { sessionId: "recovered-sid" };
    },
    poll: async () => pollResult,
  });

  // 1. Ambiguous timeout initially locks as "unknown", then authoritative remote not_found heals it to failed (notLaunched).
  const first = await client.send({ host: "test-host", cwd: "/workspace", provider: "antigravity", prompt: "try once" });
  assert.equal(first.status, "unknown");
  const healed = await client.read(first.key);
  assert.equal(healed.status, "failed");
  assert.equal(healed.turns[0].status, "failed");
  assert.equal(healed.turns[0].notLaunched, true);
  assert.match(healed.turns[0].error, /远端命令超过 20 秒/);

  // 2. Retrying inside the same session succeeds without hitting "上一轮未返回可续接的会话标识".
  pollResult = { status: "completed", text: "ok", sessionId: "recovered-sid" };
  const retried = await client.send({ key: first.key, prompt: "try again" });
  assert.equal(retried.status, "running");
  assert.equal(launchCount, 2);

  // 3. A persisted zombie session whose launch died during pre-auth SSH handshake self-heals immediately on load().
  await writeFile(
    options.filename,
    JSON.stringify([
      {
        key: "cli:zombie-preauth",
        host: "test-host",
        cwd: "/workspace",
        provider: "antigravity",
        sessionId: null,
        title: "Stuck task",
        status: "unknown",
        updatedAt: Date.now() - 60_000,
        turns: [
          {
            id: "11111111-1111-4111-8111-111111111112",
            prompt: "stuck prompt",
            text: "",
            status: "launching",
            createdAt: Date.now() - 60_000,
            error: "Connection closed by 10.0.0.1 port 22\r\n",
          },
        ],
      },
    ]),
    "utf8",
  );
  const reloaded = await new CliConversations(options).load();
  const fixed = reloaded.view(reloaded.sessions.get("cli:zombie-preauth"));
  assert.equal(fixed.status, "failed");
  assert.equal(fixed.turns[0].status, "failed");
  assert.equal(fixed.turns[0].notLaunched, true);
  assert.match(fixed.turns[0].error, /启动前中断/);
});
