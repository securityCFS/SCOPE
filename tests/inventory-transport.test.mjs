import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { inflateSync } from "node:zlib";
import { createInventoryScanner } from "../bridge/inventory-scanner.mjs";
import { guardPersistentCodexHome } from "../bridge/persistent-home-guard.mjs";

function harness(spawn) {
  const inventoryOperations = new Map();
  const scanner = createInventoryScanner({
    spawn,
    inventoryOperations,
    guardPersistentCodexHome,
    persistentCodexHomes: { target: "/mnt/storage/scope/codex-home" },
    SSH_TIMEOUT_MS: 1000,
    INVENTORY_TIMEOUT_MS: 1000,
  });
  return { ...scanner, inventoryOperations };
}

function childMock(action) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = (script) => queueMicrotask(() => action(child, script));
  child.kill = () => child.emit("close", 1);
  return child;
}

test("fingerprints over 128 KiB stay compressed on stdin, outside SSH argv and the remote environment", async () => {
  let script, args;
  const h = harness((_exe, argv) => {
    args = argv;
    return childMock((c, s) => {
      script = s;
      c.stdout.emit("data", "META\thost\n");
      c.emit("close", 0);
    });
  });
  const sessions = Array.from({ length: 1000 }, (_, i) => ({
    path: `/mnt/storage/测试/'$HOME/.codex/sessions/2026/12/24/rollout-${"x".repeat(64)}-${i}.jsonl`,
    mtimeMs: i,
    sizeBytes: i + 100,
  }));
  const expectedMap = Object.fromEntries(
    sessions.map((s) => [s.path, [s.mtimeMs, s.sizeBytes]]),
  );
  const rawBase64Len = Buffer.from(JSON.stringify(expectedMap), "utf8").toString("base64url").length;
  assert.ok(rawBase64Len > 128 * 1024, "fixture must exceed Linux 128 KiB MAX_ARG_STRLEN");

  const result = await h.runSsh("target", { sessions });
  assert.equal(result.code, 0);
  assert.ok(args.join(" ").length < 1000);
  assert.match(args.at(-1), /readlink -f/);
  assert.ok(args.at(-1).endsWith("sh -s"));
  assert.doesNotMatch(
    script,
    /export SCOPE_SESSION_FINGERPRINTS_B64|os\.environ\.get\("SCOPE_SESSION_FINGERPRINTS_B64"/,
  );

  const python = script.indexOf("python3 - <<'PY'");
  const end = script.indexOf("def text_from_content");
  assert.ok(python > 0 && end > python);
  const init = script.slice(python, end);
  const payload = init.match(/encoded_fingerprints = "([A-Za-z0-9+/=]+)"/)?.[1];
  assert.ok(payload && payload.length < rawBase64Len / 4, "zlib compression should shrink large caches");
  const decoded = JSON.parse(
    inflateSync(Buffer.from(payload, "base64")).toString("utf8"),
  );
  assert.deepEqual(decoded, expectedMap);

  if (process.platform === "linux") {
    // Exercise exec (`hostname`) and the real Python zlib decoder without scanning the local machine.
    const prefix = script.slice(0, script.indexOf("self_mnt_ns="));
    const input = `${prefix}${init}print(len(cached_fingerprints))\nPY\n`;
    const check = spawnSync("sh", ["-s"], { input, encoding: "utf8", timeout: 5000 });
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /^META\t[^\n]+\n1000\n$/);
  }
  assert.equal(h.inventoryOperations.size, 0);
});

test("synchronous spawn failure is a failed scan, not an unhandled rejection", async () => {
  const h = harness(() => {
    throw new Error("spawn ENAMETOOLONG");
  });
  const result = await h.runSsh("target", {});
  assert.equal(result.code, 1);
  assert.match(result.stderr, /ENAMETOOLONG/);
  assert.equal(h.inventoryOperations.size, 0);
  await new Promise((resolve) => setImmediate(resolve));
});

test("early SSH stdin EPIPE and asynchronous spawn error remain scan-local", async () => {
  const h = harness(() =>
    childMock((c) => {
      c.stdin.emit("error", new Error("EPIPE"));
      c.emit("error", new Error("ENOENT"));
      c.emit("close", 255);
    }),
  );
  const result = await h.runSsh("target", {});
  assert.equal(result.code, 255);
  assert.match(result.stderr, /EPIPE/);
  assert.match(result.stderr, /ENOENT/);
  assert.equal(h.inventoryOperations.size, 0);
});
