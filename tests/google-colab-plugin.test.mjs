import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { PluginRegistry } from "../bridge/plugins/registry.mjs";
import {
  buildColabPanelPayload,
  buildColabTopbarBadge,
  createGoogleColabPlugin,
  mergeColabSessions,
  parseColabSessions,
  parseColabStatus,
  parseColabUsage,
  parseColabVersion,
} from "../bridge/plugins/google-colab/index.mjs";

test("Colab CLI parsers handle idle balance, active GPU sessions, status details, and topbar badges", () => {
  assert.equal(parseColabVersion("Version: 0.8.0\n"), "0.8.0");

  const idleUsage = parseColabUsage(
    "Current balance: 5246.02 compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n",
  );
  assert.equal(idleUsage.parsed, true);
  assert.equal(idleUsage.balance, 5246.02);
  assert.equal(idleUsage.rateHourly, 0);
  assert.equal(idleUsage.activeAssignments, 0);

  assert.deepEqual(
    parseColabSessions("[colab] No active sessions found on server.\n"),
    [],
  );

  const serverSessions = parseColabSessions(
    "[train-a100] m-s-abc123 | Hardware: A100 | Shape: High-RAM | Variant: GPU\n" +
      "[?] m-s-def456 | Hardware: L4 | Shape: Standard | Variant: GPU\n",
  );
  assert.equal(serverSessions.length, 2);
  assert.equal(serverSessions[0].name, "train-a100");
  assert.equal(serverSessions[0].hardware, "A100");
  assert.equal(serverSessions[0].shape, "High-RAM");
  assert.equal(serverSessions[0].variant, "GPU");

  const statusSessions = parseColabStatus(
    "[train-a100] m-s-abc123 | Hardware: A100 | Shape: High-RAM | Variant: GPU | Status: BUSY (train.py)\n" +
      "  Last Execution: train.py | Cell: 3 at 2026-12-01 08:10:00\n",
  );
  const merged = mergeColabSessions(serverSessions, statusSessions);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].status, "BUSY (train.py)");
  assert.equal(merged[0].lastExecution, "train.py | Cell: 3 at 2026-12-01 08:10:00");

  assert.deepEqual(
    buildColabTopbarBadge({ usage: idleUsage, sessions: [], authRequired: false, error: null }),
    { text: "5246.0 CU", tone: "success" },
  );
  assert.deepEqual(
    buildColabTopbarBadge({
      usage: { parsed: true, balance: 5246.02, rateHourly: 13.08, activeAssignments: 1 },
      sessions: [merged[0]],
      authRequired: false,
      error: null,
    }),
    { text: "5246.0 CU · 1×A100", tone: "accent" },
  );
  assert.deepEqual(
    buildColabTopbarBadge({
      usage: { parsed: true, balance: 8.5, rateHourly: 0, activeAssignments: 0 },
      sessions: [],
      authRequired: false,
      error: null,
    }),
    { text: "8.50 CU", tone: "danger" },
  );
  assert.deepEqual(
    buildColabTopbarBadge({ usage: { parsed: false, balance: null }, authRequired: true }),
    { text: "需重登", tone: "warning" },
  );

  const panel = buildColabPanelPayload(
    {
      host: "gpu-box-1",
      binaryPath: "/home/u/.local/bin/colab",
      version: "0.8.0",
      scannedAt: "2026-12-01T08:15:00Z",
      authRequired: false,
      error: null,
      usage: { parsed: true, balance: 5246.02, rateHourly: 13.08, activeAssignments: 1, raw: "Current balance: 5246.02 compute units" },
      sessions: [merged[0]],
    },
    { host: "gpu-box-1", binaryPath: "colab", refreshIntervalSec: "120" },
  );
  assert.equal(panel.resultType, "panel/v1");
  assert.ok(panel.badges.some((b) => b.label.includes("5246.0 CU")));
  assert.ok(panel.badges.some((b) => b.label.includes("13.08 CU/hr")));
  assert.equal(panel.sections[1].items.length, 1);
  assert.equal(panel.sections[1].items[0].actions[0].id, "stop-session");
  assert.equal(panel.sections[1].items[0].actions[0].input.sessionName, "train-a100");
});

test("google-colab Protocol v3 plugin registers, probes host, updates live topbar badge & SSE, and validates stop-session", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "scope-colab-plugin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const commands = [];
  let activeMode = true;
  const registry = new PluginRegistry();
  const plugin = createGoogleColabPlugin({
    stateDirectory: dir,
    hostServices: {
      registry,
      listHosts: () => [{ alias: "gpu-box-1", reachable: true }],
      runCommand: async (hostAlias, command) => {
        commands.push({ hostAlias, command });
        if (command.includes(" stop -s ")) {
          activeMode = false;
          return { code: 0, stdout: "Stopped session train-a100\n", stderr: "" };
        }
        return {
          code: 0,
          stdout: [
            "===SCOPE_COLAB_BIN===",
            "/home/u/.local/bin/colab",
            "===SCOPE_COLAB_VERSION===",
            "Version: 0.8.0",
            "===SCOPE_COLAB_USAGE===",
            activeMode
              ? "Current balance: 5246.02 compute units\nUsage rate: 13.08/hr\nActive assignments: 1"
              : "Current balance: 5245.80 compute units\nUsage rate: 0.00/hr\nActive assignments: 0",
            "USAGE_RC=0",
            "===SCOPE_COLAB_SESSIONS===",
            activeMode
              ? "[train-a100] m-s-abc123 | Hardware: A100 | Shape: High-RAM | Variant: GPU"
              : "[colab] No active sessions found on server.",
            "===SCOPE_COLAB_STATUS===",
            activeMode
              ? "[train-a100] m-s-abc123 | Hardware: A100 | Shape: High-RAM | Variant: GPU | Status: IDLE"
              : "[colab] No active sessions found on server.",
            "===SCOPE_COLAB_END===",
          ].join("\n"),
          stderr: "",
        };
      },
    },
  });

  registry.register(plugin);
  t.after(() => registry.stop());

  // Disabled by default -> no topbarPanel slot
  assert.equal(registry.activeSlots().topbarPanels.length, 0);

  // Enable and target gpu-box-1 with polling disabled (0) for deterministic test
  const desc = registry.configure(
    "google-colab",
    {
      enabled: true,
      config: { host: "gpu-box-1", binaryPath: "colab", refreshIntervalSec: "0" },
    },
    0,
  );
  assert.equal(desc.enabled, true);

  // Inspect fetches usage + sessions and populates topbar badge
  const inspected = await registry.invoke("google-colab", "inspect", {});
  assert.equal(inspected.resultType, "panel/v1");
  assert.equal(inspected.data.usage.balance, 5246.02);
  assert.equal(inspected.data.sessions.length, 1);

  const slots = registry.activeSlots();
  assert.equal(slots.topbarPanels.length, 1);
  assert.equal(slots.topbarPanels[0].pluginId, "google-colab");
  assert.equal(slots.topbarPanels[0].live, true);
  assert.equal(slots.topbarPanels[0].badge, "5246.0 CU · 1×A100");
  assert.equal(slots.topbarPanels[0].badgeTone, "accent");

  // Invalid sessionName is rejected
  await assert.rejects(
    () => registry.invoke("google-colab", "stop-session", { sessionName: "bad;rm -rf" }),
    /无效的 Colab 实例名称/,
  );

  // Valid stop-session stops the runtime and refreshes balance & badge
  const stopped = await registry.invoke("google-colab", "stop-session", {
    sessionName: "train-a100",
  });
  assert.equal(stopped.data.usage.activeAssignments, 0);
  assert.equal(stopped.data.sessions.length, 0);
  assert.equal(registry.activeSlots().topbarPanels[0].badge, "5245.8 CU");
  assert.equal(registry.activeSlots().topbarPanels[0].badgeTone, "success");
  assert.ok(commands.some((c) => c.hostAlias === "gpu-box-1" && c.command.includes("stop -s 'train-a100'")));
});
