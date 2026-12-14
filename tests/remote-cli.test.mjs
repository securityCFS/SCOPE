import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("remote spool claims a durable receipt, rejects reuse and only observes on poll", () => {
  const python =
    process.env.SCOPE_TEST_PYTHON ||
    (process.platform === "win32" ? "python" : "python3");
  const result = spawnSync(
    python,
    [
      fileURLToPath(new URL("./remote-job-probe.py", import.meta.url)),
      fileURLToPath(
        new URL("../bridge/providers/remote-job.py", import.meta.url),
      ),
    ],
    {
      encoding: "utf8",
      timeout: 15000,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
    },
  );
  assert.equal(
    result.status,
    0,
    result.stderr || String(result.error || "Python 3 is required"),
  );
});

import {
  isPreLaunchSshFailure,
  remoteCliAdapter,
} from "../bridge/providers/remote-cli.mjs";
test("long resumed Claude launch payload travels on stdin, not the Windows command line", async () => {
  const calls = [];
  const adapter = remoteCliAdapter(async (...args) => { calls.push(args); return {code:0, stdout:JSON.stringify({remotePath:"/test/run"})}; });
  const task = {id:"00000000-1111-2222-3333-444444444444", host:"test", provider:"claude", interactive:true, cwd:"/test", permissionMode:"default", prompt:"a".repeat(60000), resumeSessionId:"00000000-1111-2222-3333-555555555555"};
  await adapter.launch(task, {providers:{claude:{executable:"claude"}}});
  assert.equal(calls[0][1], "python3 -");
  assert.ok(calls[0][2].length > 60000);
  const encoded = calls[0][2].match(/sys\.argv\.append\("([^"]+)"\)/)[1];
  const request = JSON.parse(Buffer.from(encoded,"base64url").toString());
  assert.equal(request.operation, "launch");
  assert.equal(request.id, task.id);
  assert.equal(request.interactiveConfig.prompt, task.prompt);
  assert.ok(request.command.length < 30000);
});

test("remoteCliAdapter flags pre-auth SSH handshake failures as beforeLaunch while keeping ambiguous timeouts unknown", async () => {
  assert.equal(isPreLaunchSshFailure("kex_exchange_identification: Connection closed by remote host"), true);
  assert.equal(isPreLaunchSshFailure("Connection closed by 10.0.0.1 port 22\r\n"), true);
  assert.equal(isPreLaunchSshFailure("Connection timed out during banner exchange"), true);
  assert.equal(isPreLaunchSshFailure("ssh: connect to host 10.0.0.1 port 22: Connection refused"), true);
  assert.equal(isPreLaunchSshFailure("Connection to 10.0.0.1 closed by remote host."), false);
  assert.equal(isPreLaunchSshFailure("远端命令超过 20 秒"), false);

  const task = {
    id: "00000000-1111-2222-3333-444444444445",
    host: "gpu-box",
    provider: "antigravity",
    interactive: true,
    cwd: "/work",
    permissionMode: "full",
    prompt: "hello",
  };
  const preAuthAdapter = remoteCliAdapter(async () => ({
    code: 255,
    stdout: "",
    stderr: "Connection closed by 10.0.0.1 port 22\r\n",
  }));
  await assert.rejects(
    preAuthAdapter.launch(task, { providers: { antigravity: { executable: "agy" } } }),
    (err) => err?.beforeLaunch === true && /启动前中断/.test(err.message),
  );

  const timeoutAdapter = remoteCliAdapter(async () => ({
    code: 124,
    stdout: "",
    stderr: "远端命令超过 20 秒",
  }));
  await assert.rejects(
    timeoutAdapter.launch(task, { providers: { antigravity: { executable: "agy" } } }),
    (err) => err?.beforeLaunch !== true && /超过 20 秒/.test(err.message),
  );
});
