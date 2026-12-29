#!/usr/bin/env node
import {
  inspectLocalPcClis,
  unifyLocalPcClis,
} from "../bridge/local/cli-unification.mjs";
import { syncLocalSubagentMcp } from "../bridge/mcp/install-subagent-mcp.mjs";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const statusOnly = args.includes("--status") || args.includes("--check");
const uninstall = args.includes("--uninstall");
const nameIdx = args.indexOf("--operator");
const operatorName =
  nameIdx >= 0 && nameIdx + 1 < args.length ? args[nameIdx + 1] : "";

async function main() {
  if (uninstall) {
    const removed = syncLocalSubagentMcp({ mode: "uninstall" });
    if (asJson) {
      console.log(JSON.stringify(removed, null, 2));
    } else {
      console.log("[scope unify] Removed scope-subagent MCP registration and subagent instructions.");
    }
    return;
  }

  const report = statusOnly
    ? inspectLocalPcClis({ probeVersions: true })
    : await unifyLocalPcClis({ operatorName });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(
    statusOnly
      ? `[scope unify] Local PC 3-CLI Status (${report.platform}):`
      : `[scope unify] Unified Local PC 3-CLI Ecosystem (${report.platform}):`,
  );
  for (const item of [report.clis.codex, report.clis.claude, report.clis.gemini]) {
    const bin = item.installed
      ? `${item.version || "installed"} (${item.executable})`
      : "NOT INSTALLED";
    const auth = item.loggedIn
      ? `auth: ${item.email || item.authMethod || "ready"}`
      : "auth: not logged in";
    const mcp = item.mcpConfigured ? "MCP: ok" : "MCP: missing";
    const proto = item.protocolConfigured ? "Protocol: ok" : "Protocol: missing";
    console.log(`  - ${item.name}: ${bin} | ${auth} | ${mcp} | ${proto}`);
  }
}

main().catch((error) => {
  console.error(`[scope unify] Failed: ${error?.message || error}`);
  process.exit(1);
});
