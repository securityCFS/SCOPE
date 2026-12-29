import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  LocalAntigravityRuntime,
  createRoutedAntigravityAdapter,
  parseTranscriptRows,
} from "../bridge/local/antigravity.mjs";
import { pythonExecutable } from "../bridge/local/python-probe.mjs";
import { CliConversations } from "../bridge/providers/conversations.mjs";
import { NativeModels } from "../bridge/providers/native-models.mjs";
import { WorkbenchService } from "../bridge/workbench/service.mjs";
import { WorkbenchStore } from "../bridge/workbench/store.mjs";
import { LOCAL_HOST } from "../lib/execution-host.js";

function makeFakeFetch(handlers) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = url.split("/").at(-1);
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url, method, headers: init.headers, body });
    const handler = handlers[method];
    if (!handler) {
      return {
        ok: false,
        status: 404,
        text: async () => JSON.stringify({ message: `unknown ${method}` }),
      };
    }
    const result = await handler(body, init.headers);
    return {
      ok: result.ok ?? true,
      status: result.status ?? 200,
      text: async () => JSON.stringify(result.data ?? result),
    };
  };
  return { fetchImpl, calls };
}

test("LocalAntigravityRuntime validates loopback address and rejects non-local hosts", () => {
  const ok = new LocalAntigravityRuntime({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "localhost:65319",
      ANTIGRAVITY_CSRF_TOKEN: "tok-123",
    },
  });
  assert.equal(ok.isAvailable(), true);

  const ipv4 = new LocalAntigravityRuntime({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:65319",
      ANTIGRAVITY_CSRF_TOKEN: "tok-123",
    },
  });
  assert.equal(ipv4.isAvailable(), true);

  const remote = new LocalAntigravityRuntime({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "192.168.1.10:65319",
      ANTIGRAVITY_CSRF_TOKEN: "tok-123",
    },
  });
  assert.equal(remote.isAvailable(), false);
});

test("LocalAntigravityRuntime launches, polls live transcript, handles grace window, and updates state", async (t) => {
  const appDataDir = await mkdtemp(path.join(tmpdir(), "scope-local-agy-"));
  t.after(() => rm(appDataDir, { recursive: true, force: true }));

  let nowMs = 1_000_000;
  let runState = "RUN_STATE_IDLE";
  const convId = "11111111-2222-3333-4444-555555555555";
  const { fetchImpl, calls } = makeFakeFetch({
    CreateConversation: () => ({
      data: { conversation: { id: convId, state: { runState: "RUN_STATE_IDLE" } } },
    }),
    GetConversation: () => ({
      data: {
        id: convId,
        annotations: { archived: false },
        state: { runState, summary: "Fallback summary" },
      },
    }),
    UpdateConversation: (body) => ({
      data: { id: body.conversationId, annotations: body.annotations },
    }),
    DeleteConversation: () => ({ data: {} }),
  });

  const runtime = new LocalAntigravityRuntime({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "localhost:65319",
      ANTIGRAVITY_CSRF_TOKEN: "csrf-secret",
    },
    appDataDir,
    fetchImpl,
    now: () => nowMs,
    resolveProjectId: async (cwd) => (cwd.includes("known-proj") ? "proj-abc" : ""),
  });

  // Launching into a known project passes projectId without altering prompt
  const remote = await runtime.launch(
    { id: "task-1", host: LOCAL_HOST, cwd: "D:/known-proj", prompt: "Check build" },
    { providers: { antigravity: { model: "pro" } } },
  );
  assert.equal(remote.kind, "local-antigravity");
  assert.equal(remote.sessionId, convId);
  assert.equal(calls[0].headers["x-antigravity-csrf-token"], "csrf-secret");
  assert.equal(calls[0].headers["Connect-Protocol-Version"], "1");
  assert.equal(calls[0].body.projectId, "proj-abc");
  assert.equal(calls[0].body.model, "pro");
  assert.equal(calls[0].body.prompt[0].text, "Check build");

  // Immediately after launch, IDLE with no transcript yet stays running within grace window
  const earlyPoll = await runtime.poll({ remote });
  assert.equal(earlyPoll.status, "running");

  // While running, reads partial text and tool calls from transcript.jsonl
  runState = "RUN_STATE_RUNNING";
  const logDir = path.join(appDataDir, "brain", convId, ".system_generated", "logs");
  await mkdir(logDir, { recursive: true });
  const transcriptPath = path.join(logDir, "transcript.jsonl");
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-30T00:00:01Z",
        content: "Inspecting workspace...",
        tool_calls: [{ name: "read_file", args: { Path: '"package.json"' } }],
      }),
    ].join("\n") + "\n",
  );
  const midPoll = await runtime.poll({ remote });
  assert.equal(midPoll.status, "running");
  assert.equal(midPoll.partial, "Inspecting workspace...");
  assert.equal(midPoll.events.some((e) => e.kind === "tool" && e.name === "read_file"), true);

  // When IDLE with final assistant text, transitions to completed
  runState = "RUN_STATE_IDLE";
  nowMs += 20_000;
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-30T00:00:01Z",
        tool_calls: [{ name: "read_file", args: { Path: '"package.json"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-30T00:00:05Z",
        content: "All checks passed.",
      }),
    ].join("\n") + "\n",
  );
  const donePoll = await runtime.poll({ remote });
  assert.equal(donePoll.status, "completed");
  assert.equal(donePoll.text, "All checks passed.");

  // Launching into an unknown cwd prepends working directory context
  await runtime.launch(
    { id: "task-2", host: LOCAL_HOST, cwd: "D:/new-folder", prompt: "Inspect files" },
    {},
  );
  const secondCreate = calls.filter((c) => c.method === "CreateConversation")[1];
  assert.equal(secondCreate.body.projectId, undefined);
  assert.match(secondCreate.body.prompt[0].text, /^\[工作目录：D:\/new-folder\]/);

  // Resuming an existing conversation fails cleanly beforeLaunch
  await assert.rejects(
    runtime.launch({
      id: "task-3",
      host: LOCAL_HOST,
      cwd: "D:/known-proj",
      prompt: "follow up",
      resumeSessionId: convId,
    }),
    (err) => err.beforeLaunch === true && /新建会话派发/.test(err.message),
  );

  // Lifecycle archive / restore / delete
  assert.deepEqual(await runtime.changeState(convId, "archive"), { phase: "archived" });
  assert.deepEqual(await runtime.changeState(convId, "restore"), { phase: "active" });
  assert.deepEqual(await runtime.changeState(convId, "delete"), { phase: "deleted" });
});

test("CliConversations + NativeModels allow @local Antigravity via Desktop adapter even when allowLocal=false", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "scope-cli-local-agy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const convId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const { fetchImpl } = makeFakeFetch({
    CreateConversation: () => ({ data: { conversation: { id: convId } } }),
    GetConversation: () => ({
      data: { id: convId, state: { runState: "RUN_STATE_IDLE", summary: "Desktop reply" } },
    }),
    UpdateConversation: () => ({ data: { id: convId, annotations: { archived: true } } }),
  });
  const localAntigravity = new LocalAntigravityRuntime({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "localhost:65319",
      ANTIGRAVITY_CSRF_TOKEN: "tok-xyz",
    },
    appDataDir: dir,
    fetchImpl,
    graceIdleMs: 0,
  });

  const hosts = () => [{ alias: LOCAL_HOST, reachable: true, nativeCliSupported: false }];
  const models = new NativeModels({
    hosts,
    run: async () => {
      throw new Error("should not call bash for local Desktop AGY");
    },
    settings: () => ({}),
    allowLocal: false,
    localProviders: { antigravity: localAntigravity },
  });

  const localModels = await models.list(LOCAL_HOST, "antigravity");
  assert.deepEqual(
    localModels.map((m) => m.id),
    ["flash", "pro", "flash_lite"],
  );
  await assert.rejects(models.list(LOCAL_HOST, "claude"), /远程设备/);

  const client = new CliConversations({
    filename: path.join(dir, "cli-conversations.json"),
    adapter: {
      launch: async () => {
        throw new Error("remote adapter should not run");
      },
      poll: async () => {
        throw new Error("remote adapter should not run");
      },
      control: async () => {
        throw new Error("remote adapter should not run");
      },
    },
    localAdapters: { antigravity: localAntigravity },
    hosts,
    settings: () => ({}),
    catalog: { get: () => null, refresh: async () => {}, records: new Map() },
    models,
    commands: { validate: async () => {} },
    lifecycle: async (host, sid, action, provider) => {
      if (host === LOCAL_HOST && provider === "antigravity") {
        return localAntigravity.changeState(sid, action);
      }
      throw new Error("unexpected remote lifecycle");
    },
    allowLocal: false,
  });

  // Local Claude remains blocked on Windows mode
  await assert.rejects(
    client.send({ host: LOCAL_HOST, cwd: "D:/repo", provider: "claude", prompt: "hi" }),
    /远程设备/,
  );

  // Local Antigravity succeeds via Desktop ConversationService
  const created = await client.send({
    host: LOCAL_HOST,
    cwd: "D:/repo",
    provider: "antigravity",
    model: "flash",
    prompt: "hello desktop",
  });
  assert.equal(created.sessionId, convId);
  assert.equal(created.status, "running");
  assert.equal(created.interactive, false);
  assert.equal(created.localDesktop, true);

  const read = await client.read(created.key);
  assert.equal(read.status, "completed");
  assert.equal(read.turns[0].text, "Desktop reply");

  // Archiving routes to Desktop ConversationService
  const archived = await client.changeState({ key: created.key, action: "archive" });
  assert.equal(archived.phase, "archived");
});

test("WorkbenchService schedules and polls @local Antigravity tasks via routed Desktop adapter", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "scope-wb-local-agy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const convId = "99999999-8888-7777-6666-555555555555";
  const { fetchImpl } = makeFakeFetch({
    CreateConversation: () => ({ data: { conversation: { id: convId } } }),
    GetConversation: () => ({
      data: { id: convId, state: { runState: "RUN_STATE_IDLE", summary: "Workbench done" } },
    }),
    UpdateConversation: () => ({ data: { id: convId } }),
  });
  const localAntigravity = new LocalAntigravityRuntime({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "localhost:65319",
      ANTIGRAVITY_CSRF_TOKEN: "tok-wb",
    },
    appDataDir: dir,
    fetchImpl,
    graceIdleMs: 0,
  });

  const store = await new WorkbenchStore(path.join(dir, "workbench.json")).load();
  await store.update((s) => {
    s.config.providers.antigravity.enabled = true;
  });

  const service = new WorkbenchService({
    store,
    snapshot: () => ({
      generatedAt: new Date().toISOString(),
      hosts: [{ alias: LOCAL_HOST, reachable: true, agents: [], gpus: [] }],
    }),
    allowedLocalProviders: ["codex", "antigravity"],
    adapters: {
      codex: { launch: async () => ({}), poll: async () => ({ status: "completed" }) },
      claude: { launch: async () => ({}), poll: async () => ({ status: "completed" }) },
      antigravity: createRoutedAntigravityAdapter({
        local: localAntigravity,
        remote: {
          launch: async () => {
            throw new Error("should not call remote");
          },
          poll: async () => {
            throw new Error("should not call remote");
          },
        },
        preferLocal: true,
      }),
      dsh: { launch: async () => ({}), poll: async () => ({ status: "completed" }) },
    },
  });

  const task = await service.enqueue({
    requestId: "req-local-agy-001",
    host: LOCAL_HOST,
    provider: "antigravity",
    cwd: "D:/repo",
    prompt: "Run local AGY workbench task",
  });
  assert.equal(task.status, "queued");

  await service.tick();
  for (let i = 0; i < 100 && service.launching.size; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  await service.tick();
  const finalTask = service.state().tasks.find((item) => item.id === task.id);
  assert.equal(finalTask.status, "completed");
  assert.equal(finalTask.remote.conversationId, convId);
  assert.equal(finalTask.result.text, "Workbench done");
});

test("probe.py and agy-history.py discover and read Antigravity Desktop conversations", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "scope-desktop-agy-catalog-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const desktopDir = path.join(home, ".gemini", "antigravity");
  const sid = "desktop-conv-001";
  const childSid = "desktop-subagent-002";
  const logDir = path.join(desktopDir, "brain", sid, ".system_generated", "logs");
  await mkdir(logDir, { recursive: true });
  await writeFile(
    path.join(logDir, "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-30T00:00:00Z",
        content: "<USER_REQUEST>\nHello Desktop AGY\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-30T00:00:02Z",
        content: "Hi from Desktop AGY!",
      }),
    ].join("\n") + "\n",
  );

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    SCOPE_ANTIGRAVITY_APP_DATA_DIR: desktopDir,
    CODEX_HOME: path.join(home, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    PYTHONIOENCODING: "utf-8",
  };
  const seed = spawnSync(
    pythonExecutable(),
    [
      "-c",
      `import sqlite3,sys
c = sqlite3.connect(sys.argv[1])
c.execute('CREATE TABLE conversation_summaries(conversation_id,title,preview,workspace_uris,last_modified_time,project_id,parent_conversation_id)')
c.execute("INSERT INTO conversation_summaries VALUES ('desktop-conv-001','Desktop Title','preview','[\\"file:///d%3A/codespace/demo\\"]','2026-11-30 01:00:00','proj-123','')")
c.execute("INSERT INTO conversation_summaries VALUES ('desktop-subagent-002','Subagent','preview','[\\"file:///d%3A/codespace/demo\\"]','2026-11-30 01:01:00','proj-123','desktop-conv-001')")
c.commit()`,
      path.join(desktopDir, "conversation_summaries.db"),
    ],
    { env, encoding: "utf8" },
  );
  assert.equal(seed.status, 0, seed.stderr);

  const probeScript = await readFile(
    new URL("../bridge/session-catalog/probe.py", import.meta.url),
    "utf8",
  );
  const scanRes = spawnSync(
    pythonExecutable(),
    ["-", Buffer.from(JSON.stringify({ operation: "scan" })).toString("base64url")],
    { input: probeScript, env, encoding: "utf8" },
  );
  assert.equal(scanRes.status, 0, scanRes.stderr);
  const scan = JSON.parse(scanRes.stdout);
  assert.equal(scan.entries.length, 1);
  assert.equal(scan.entries[0].sessionId, sid);
  assert.equal(scan.entries[0].projectId, "proj-123");
  assert.equal(scan.entries[0].desktop, true);
  assert.ok(scan.entries[0].historyVersion);
  assert.equal(scan.entries.some((e) => e.sessionId === childSid), false);

  const histScript = await readFile(
    new URL("../bridge/session-catalog/agy-history.py", import.meta.url),
    "utf8",
  );
  const histRes = spawnSync(
    pythonExecutable(),
    ["-", Buffer.from(JSON.stringify({ sessionId: sid })).toString("base64url")],
    { input: histScript, env, encoding: "utf8" },
  );
  assert.equal(histRes.status, 0, histRes.stderr);
  const hist = JSON.parse(histRes.stdout);
  assert.equal(hist.summaryOnly, false);
  assert.deepEqual(
    hist.messages.map((m) => [m.role, m.text]),
    [
      ["user", "Hello Desktop AGY"],
      ["assistant", "Hi from Desktop AGY!"],
    ],
  );
});

test("parseTranscriptRows extracts thinking, paired tool_result, and subagents for local Desktop AGY", () => {
  const parsed = parseTranscriptRows([
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-01T00:00:01Z",
      thinking: "Inspecting local build before delegating",
      tool_calls: [
        { name: "read_file", args: { Path: '"/repo/package.json"' } },
        {
          name: "invoke_subagent",
          args: { Role: '"Test Runner"', TypeName: '"research"', Prompt: '"Run checks"' },
        },
      ],
    },
    {
      step_index: 2,
      type: "GENERIC",
      created_at: "2026-12-01T00:00:02Z",
      content: "Created At: 2026-12-01T00:00:01Z\nCompleted At: 2026-12-01T00:00:02Z\n{\"name\":\"scope\"}",
    },
    {
      step_index: 3,
      type: "GENERIC",
      created_at: "2026-12-01T00:00:03Z",
      content: 'Created the following subagent:\n{\n  "conversationId": "desktop-child-1"\n}',
    },
    {
      step_index: 4,
      type: "SYSTEM_MESSAGE",
      created_at: "2026-12-01T00:00:04Z",
      content:
        "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-01T00:00:04Z sender=desktop-child-1 priority=MESSAGE_PRIORITY_HIGH content=All green\n</SYSTEM_MESSAGE>",
    },
  ]);

  assert.equal(parsed.sawPlannerResponse, true);
  assert.equal(parsed.events[0].kind, "thinking");
  assert.equal(parsed.events[0].text, "Inspecting local build before delegating");
  assert.equal(parsed.events[1].kind, "tool");
  assert.equal(parsed.events[1].name, "read_file");
  assert.equal(parsed.events[2].kind, "tool");
  assert.equal(parsed.events[2].childId, "desktop-child-1");
  assert.equal(parsed.events[3].kind, "tool_result");
  assert.equal(parsed.events[3].id, parsed.events[1].id);
  assert.equal(parsed.events[3].text, '{"name":"scope"}');
  assert.equal(parsed.subagents.length, 1);
  assert.equal(parsed.subagents[0].childId, "desktop-child-1");
  assert.equal(parsed.subagents[0].role, "Test Runner");
  assert.equal(parsed.subagents[0].status, "completed");
});

test("LocalAntigravityRuntime auto-discovers daemon/hub_*.json and syncs multi-turn Desktop replies", async (t) => {
  const appDataDir = await mkdtemp(path.join(tmpdir(), "scope-agy-hub-sync-"));
  t.after(() => rm(appDataDir, { recursive: true, force: true }));

  const daemonDir = path.join(appDataDir, "daemon");
  await mkdir(daemonDir, { recursive: true });
  await writeFile(
    path.join(daemonDir, "hub_58192.json"),
    JSON.stringify({
      pid: process.pid,
      httpPort: 58192,
      httpsPort: 58193,
      csrfToken: "hub-discovered-csrf",
      subclientType: "hub",
    }),
  );

  const convId = "22222222-3333-4444-5555-666666666666";
  const logDir = path.join(appDataDir, "brain", convId, ".system_generated", "logs");
  await mkdir(logDir, { recursive: true });
  const transcriptPath = path.join(logDir, "transcript.jsonl");
  await writeFile(
    transcriptPath,
    [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-29T10:00:01Z",
        content: "TURN_1_OLD_REPLY",
      }),
    ].join("\n") + "\n",
  );

  let runState = "RUN_STATE_IDLE";
  const { fetchImpl, calls } = makeFakeFetch({
    GetConversation: () => ({
      data: {
        id: convId,
        metadata: { projectId: "proj-sync-001" },
        state: { runState, summary: "Old summary" },
      },
    }),
  });

  const sentMessages = [];
  let nowMs = 5_000_000;
  const runtime = new LocalAntigravityRuntime({
    env: {},
    appDataDir,
    fetchImpl,
    now: () => nowMs,
    sendDesktopMessage: async (payload) => {
      sentMessages.push(payload);
      runState = "RUN_STATE_RUNNING";
    },
  });

  assert.equal(runtime.isAvailable(), true);
  assert.equal(runtime.supportsResume, true);

  const resumed = await runtime.launch({
    id: "task-resume-1",
    host: LOCAL_HOST,
    cwd: "D:/repo",
    prompt: "Follow-up turn 2 prompt",
    resumeSessionId: convId,
  });

  assert.equal(resumed.resumed, true);
  assert.equal(calls[0].headers["x-antigravity-csrf-token"], "hub-discovered-csrf");
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].address, "127.0.0.1:58192");
  assert.equal(sentMessages[0].projectId, "proj-sync-001");
  assert.equal(sentMessages[0].conversationId, convId);
  assert.equal(sentMessages[0].prompt, "Follow-up turn 2 prompt");

  // Before Turn 2 appends to transcript.jsonl, Turn 1's old reply is NOT leaked
  const midPoll = await runtime.poll({ remote: resumed });
  assert.equal(midPoll.status, "running");
  assert.equal(midPoll.partial, "");

  // Append Turn 2 response and transition Desktop to IDLE
  const prevContent = await readFile(transcriptPath, "utf8");
  await writeFile(
    transcriptPath,
    prevContent +
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-29T10:00:05Z",
        content: "TURN_2_FRESH_DESKTOP_REPLY",
      }) +
      "\n",
  );
  runState = "RUN_STATE_IDLE";
  nowMs += 15_000;

  const donePoll = await runtime.poll({ remote: resumed });
  assert.equal(donePoll.status, "completed");
  assert.equal(donePoll.text, "TURN_2_FRESH_DESKTOP_REPLY");
});
