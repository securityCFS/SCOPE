import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LOCAL_HOST } from "../lib/execution-host.js";
import { runLocalPython } from "../bridge/local/python-probe.mjs";
import { LOCAL_SNAPSHOT_VERSION, remoteCliAdapter } from "../bridge/providers/remote-cli.mjs";
import { CliConversations } from "../bridge/providers/conversations.mjs";

test("runLocalPython terminates descendant process groups on timeout", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "scope-pgkill-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, "child.pid");
  const script = `
import subprocess, time
p = subprocess.Popen(["sleep", "60"])
open(${JSON.stringify(pidFile)}, "w").write(str(p.pid))
time.sleep(60)
`;
  const res = await runLocalPython(script, [], 600);
  assert.equal(res.code, 124);
  await new Promise((r) => setTimeout(r, 700));
  const cpid = Number((await readFile(pidFile, "utf8")).trim());
  assert.ok(Number.isInteger(cpid) && cpid > 0);
  let alive = true;
  try {
    process.kill(cpid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, "descendant process must not leak after runLocalPython timeout");
});

test("remoteCliAdapter caches unchanged local live snapshots and refreshes on atomic replace", { skip: process.platform === "win32" }, async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "scope-live-cache-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const id = "11111111-2222-3333-4444-555555555555";
  const runDir = path.join(base, "runs", id);
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(runDir, "status.json"), JSON.stringify({ status: "running", pid: process.pid }));
  await writeFile(path.join(runDir, "interactive.json"), JSON.stringify({ status: "running", partial: "v1", events: [] }));

  let sshCalls = 0;
  const adapter = remoteCliAdapter(async () => {
    sshCalls += 1;
    throw new Error("should not call remote runner for live local snapshot");
  }, { localSpoolDir: base });

  const task = { id, host: LOCAL_HOST, provider: "claude", interactive: true };
  const first = await adapter.poll(task);
  const second = await adapter.poll(task);
  assert.equal(sshCalls, 0);
  assert.equal(first, second, "unchanged interactive.json should return cached object");
  assert.equal(first.partial, "v1");
  assert.ok(first[LOCAL_SNAPSHOT_VERSION]);

  // Atomic replace updates inode/size/mtime and invalidates the cached snapshot immediately.
  const tmp = path.join(runDir, "interactive.tmp");
  await writeFile(tmp, JSON.stringify({ status: "running", partial: "v2-updated", events: [{ kind: "assistant", text: "ok" }] }));
  await rename(tmp, path.join(runDir, "interactive.json"));

  const third = await adapter.poll(task);
  assert.notEqual(third, first);
  assert.equal(third.partial, "v2-updated");
  assert.notEqual(third[LOCAL_SNAPSHOT_VERSION], first[LOCAL_SNAPSHOT_VERSION]);
});

test("CliConversations.save coalesces concurrent writes and persists latest state", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "scope-save-coalesce-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = path.join(dir, "cli-conversations.json");
  const convs = new CliConversations({
    filename,
    adapter: {},
    hosts: () => [],
    settings: () => ({}),
    catalog: { get: () => null, refresh: () => {} },
  });

  const promises = [];
  for (let i = 0; i < 8; i++) {
    convs.sessions.set(`k-${i}`, { key: `k-${i}`, host: LOCAL_HOST, provider: "claude", status: "completed", turns: [] });
    promises.push(convs.save());
  }
  await Promise.all(promises);

  const persisted = JSON.parse(await readFile(filename, "utf8"));
  assert.equal(persisted.length, 8);
});
