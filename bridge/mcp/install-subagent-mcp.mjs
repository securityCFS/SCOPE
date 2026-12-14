#!/usr/bin/env node
/**
 * Idempotently register/unregister `scope-subagent` MCP server across
 * Antigravity (default + all ~/.agy-profiles/*), Claude Code, and Codex CLI.
 *
 * Usage:
 *   node bridge/mcp/install-subagent-mcp.mjs --install
 *   node bridge/mcp/install-subagent-mcp.mjs --uninstall
 *   node bridge/mcp/install-subagent-mcp.mjs --status
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_NAME = "scope-subagent";
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(scriptDir, "subagent-server.mjs");
const nodeBin = process.execPath;

function run(cmd, args, env = process.env) {
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    env,
    timeout: 15_000,
    windowsHide: true,
  });
  return {
    ok: res.status === 0,
    code: res.status ?? 1,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
    missing: res.error?.code === "ENOENT",
  };
}

function agyProfileHomes() {
  const home = os.homedir();
  const list = [{ name: "default", env: { ...process.env } }];
  const profilesDir = path.join(home, ".agy-profiles");
  if (existsSync(profilesDir)) {
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(entry.name)) continue;
      const pHome = path.join(profilesDir, entry.name);
      const env = { ...process.env };
      delete env.DBUS_SESSION_BUS_ADDRESS;
      delete env.ANTIGRAVITY_APP_DATA_DIR;
      delete env.ANTIGRAVITY_AGENTAPI_EXE;
      delete env.ANTIGRAVITY_SOURCE_METADATA;
      env.HOME = pHome;
      env.XDG_CONFIG_HOME = path.join(pHome, ".config");
      env.XDG_CACHE_HOME = path.join(pHome, ".cache");
      env.AGY_PROFILE = entry.name;
      list.push({ name: entry.name, env });
    }
  }
  return list;
}

function main() {
  const mode = process.argv.includes("--uninstall")
    ? "uninstall"
    : process.argv.includes("--status")
      ? "status"
      : "install";

  const results = [];

  // 1. Antigravity (default + isolated profiles)
  for (const profile of agyProfileHomes()) {
    const label = `antigravity (${profile.name})`;
    if (mode === "status") {
      const r = run("agy", ["mcp", "list"], profile.env);
      results.push({
        target: label,
        ok: r.ok,
        configured: r.stdout.includes(SERVER_NAME),
        detail: r.missing ? "agy not installed" : r.stdout || r.stderr,
      });
    } else if (mode === "uninstall") {
      const r = run("agy", ["mcp", "remove", SERVER_NAME], profile.env);
      results.push({ target: label, ok: r.ok, detail: r.stdout || r.stderr });
    } else {
      const r = run(
        "agy",
        ["mcp", "add", "--env", `SCOPE_REAL_HOME=${os.homedir()}`, SERVER_NAME, nodeBin, serverPath],
        profile.env,
      );
      results.push({ target: label, ok: r.ok, detail: r.missing ? "agy not installed" : r.stdout || r.stderr });
    }
  }

  // 2. Claude Code (user scope)
  {
    const label = "claude (user)";
    if (mode === "status") {
      const r = run("claude", ["mcp", "get", SERVER_NAME]);
      results.push({
        target: label,
        ok: r.ok,
        configured: r.ok,
        detail: r.missing ? "claude not installed" : r.stdout || r.stderr,
      });
    } else if (mode === "uninstall") {
      const r = run("claude", ["mcp", "remove", "-s", "user", SERVER_NAME]);
      results.push({ target: label, ok: r.ok, detail: r.stdout || r.stderr });
    } else {
      run("claude", ["mcp", "remove", "-s", "user", SERVER_NAME]);
      const r = run("claude", [
        "mcp",
        "add",
        "-s",
        "user",
        SERVER_NAME,
        "-e",
        `SCOPE_REAL_HOME=${os.homedir()}`,
        "--",
        nodeBin,
        serverPath,
      ]);
      results.push({ target: label, ok: r.ok, detail: r.missing ? "claude not installed" : r.stdout || r.stderr });
    }
  }

  // 3. Codex CLI
  {
    const label = "codex";
    if (mode === "status") {
      const r = run("codex", ["mcp", "get", SERVER_NAME]);
      results.push({
        target: label,
        ok: r.ok,
        configured: r.ok,
        detail: r.missing ? "codex not installed" : r.stdout || r.stderr,
      });
    } else if (mode === "uninstall") {
      const r = run("codex", ["mcp", "remove", SERVER_NAME]);
      results.push({ target: label, ok: r.ok, detail: r.stdout || r.stderr });
    } else {
      run("codex", ["mcp", "remove", SERVER_NAME]);
      const r = run("codex", [
        "mcp",
        "add",
        SERVER_NAME,
        "--env",
        `SCOPE_REAL_HOME=${os.homedir()}`,
        "--",
        nodeBin,
        serverPath,
      ]);
      results.push({ target: label, ok: r.ok, detail: r.missing ? "codex not installed" : r.stdout || r.stderr });
    }
  }

  console.log(JSON.stringify({ mode, serverName: SERVER_NAME, serverPath, results }, null, 2));
}

main();
