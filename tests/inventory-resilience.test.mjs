import { bridgeSource } from "./helpers/bridge-source.mjs";
import { REMOTE_PROBE } from "../bridge/probes/remote-probe.mjs";
import { createInventoryScanner } from "../bridge/inventory-scanner.mjs";
import assert from "node:assert/strict";
import test from "node:test";

function remoteProbe() { return REMOTE_PROBE; }

test("remote inventory reuses unchanged rollout summaries and bounds changed reads", async () => {
  const source = await bridgeSource();
  const probe = remoteProbe(source);

  assert.match(probe, /all_paths\[:10\]/);
  assert.match(probe, /encoded_fingerprints = "/);
  assert.match(probe, /zlib\.decompress/);
  assert.match(probe, /SESSION_REF\\t/);
  assert.match(probe, /"sizeBytes": size_bytes/);
  assert.match(probe, /def bounded_session_lines/);
  assert.match(probe, /handle\.read\(head_bytes\)/);
  assert.match(probe, /handle\.seek\(max\(0, size - tail_bytes\)\)/);
  assert.doesNotMatch(probe, /for raw in handle/);

  assert.match(source, /buildRemoteProbe\(fingerprints\)/);
  assert.match(source, /inventoryProbe\(previous\)/);
  assert.match(source, /previousSessions\.get\(decodeBase64Url\(fields\[1\]\)\)/);
});

test("inventory timeout is distinct from SSH connect timeout and keeps live app-server hosts", async () => {
  const source = await bridgeSource();

  assert.match(source, /SCOPE_INVENTORY_TIMEOUT_MS \|\| 20_000/);
  assert.match(source, /timedOut = true;\s*\n\s*child\.kill\(\)/);
  assert.match(source, /result\.timedOut\s*\n\s*\? "资源扫描超时"/);
  assert.match(source, /function hasConnectedAppServer/);
  assert.match(
    source,
    /appServerConnected \|\| \(previous\.reachable && withinStaleGrace\)/,
  );
  assert.match(source, /inventoryError: scanned\.error/);
  assert.match(source, /error: null,\s*\n\s*inventoryError/);
  assert.match(source, /!item\.startsWith\("META\\t"\)/);
});

test("inventory surfaces actively working remote codex app-server sessions and skips idle ones", () => {
  const { parseHost } = createInventoryScanner({
    REMOTE_PROBE,
    shellQuote: (s) => s,
    guardPersistentCodexHome: "",
    persistentCodexHomes: new Map(),
    SSH_TIMEOUT_MS: 5_000,
    INVENTORY_TIMEOUT_MS: 20_000,
    inventoryOperations: new Map(),
    spawn: () => {
      throw new Error("unused");
    },
    heuristicSummary: (session) => ({ theme: session.lastUser || "Codex", category: "other" }),
    preserveHostSessions: (_prev, host) => ({ sessions: host.sessions }),
  });

  const now = Date.now();
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const activePath = "/home/dev/.codex/sessions/2026/12/13/rollout-active.jsonl";
  const idlePath = "/home/dev/.codex/sessions/2026/12/13/rollout-idle.jsonl";
  const stdout = [
    "META\tgpu-box",
    "PROC\t5001\t120\tSsl\t?\tcodex\t/home/dev/work",
    "PROCESS_META\t" +
      b64({
        pid: 5001,
        cmdline: "codex app-server --listen ws://127.0.0.1:4999",
        sessionPaths: [activePath, idlePath],
      }),
    "SESSION\t" +
      b64({
        id: "codex-active-1",
        path: activePath,
        cwd: "/home/dev/work",
        mtimeMs: now - 5_000,
        sizeBytes: 4096,
        turnState: "working",
        lastUser: "Run remote benchmark",
        isSubagent: false,
      }),
    "SESSION\t" +
      b64({
        id: "codex-idle-1",
        path: idlePath,
        cwd: "/home/dev/work",
        mtimeMs: now - 300_000,
        sizeBytes: 2048,
        turnState: "completed",
        lastUser: "Old finished job",
        isSubagent: false,
      }),
  ].join("\n");

  const host = parseHost(
    "gpu-box",
    { code: 0, stdout, stderr: "", latencyMs: 12 },
    null,
  );
  assert.equal(host.agents.length, 1);
  const agent = host.agents[0];
  assert.equal(agent.id, "remote-app-server:gpu-box:codex-active-1");
  assert.equal(agent.status, "working");
  assert.equal(agent.historical, false);
  assert.equal(agent.remoteAppServer, true);
  assert.equal(agent.appServerManaged, false);
  assert.equal(agent.rollout?.id, "codex-active-1");
});
