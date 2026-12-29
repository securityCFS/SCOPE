import { spawn as spawnProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { LOCAL_HOST } from "../../lib/execution-host.js";
import { readLocalAgentApiEnv } from "../local/cli-discovery.mjs";
import { pythonExecutable } from "../local/python-probe.mjs";

export function localCommandEnv(baseEnv = process.env) {
  const homeDir =
    process.platform === "win32"
      ? baseEnv.USERPROFILE || baseEnv.HOME || os.homedir()
      : baseEnv.HOME || baseEnv.USERPROFILE || os.homedir();
  const apiEnv = readLocalAgentApiEnv(homeDir);
  const env = { ...apiEnv, ...baseEnv };
  // Prevent ambient Antigravity Desktop IDE child-process variables from
  // hijacking standalone `agy` CLI invocations into Desktop's appDataDir.
  delete env.ANTIGRAVITY_APP_DATA_DIR;
  delete env.ANTIGRAVITY_AGENTAPI_EXE;
  delete env.ANTIGRAVITY_SOURCE_METADATA;
  delete env.ANTIGRAVITY_PROJECT_ID;
  // Apply enabled Agent API overrides on top of ambient shell defaults unless tests explicitly set empty overrides.
  for (const [key, value] of Object.entries(apiEnv)) {
    env[key] = value;
  }
  const extraBins = [
    path.join(homeDir, ".local", "bin"),
    ...(process.platform === "win32"
      ? [
          baseEnv.APPDATA ? path.join(baseEnv.APPDATA, "npm") : "",
          path.join(
            baseEnv.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"),
            "agy",
            "bin",
          ),
          baseEnv.LOCALAPPDATA
            ? path.join(baseEnv.LOCALAPPDATA, "OpenAI", "Codex", "bin")
            : "",
          path.join(homeDir, ".bun", "bin"),
        ]
      : []),
  ].filter(Boolean);

  const pathKey =
    process.platform === "win32" && !("PATH" in env) && "Path" in env
      ? "Path"
      : "PATH";
  const current = env[pathKey] || env.PATH || env.Path || "";
  const existing = new Set(
    current
      .split(path.delimiter)
      .filter(Boolean)
      .map((entry) =>
        process.platform === "win32" ? entry.toLowerCase() : entry,
      ),
  );
  const prepend = [];
  for (const candidate of extraBins) {
    const key =
      process.platform === "win32" ? candidate.toLowerCase() : candidate;
    if (!existing.has(key)) {
      existing.add(key);
      prepend.push(candidate);
    }
  }
  if (prepend.length) {
    env[pathKey] = current
      ? `${prepend.join(path.delimiter)}${path.delimiter}${current}`
      : prepend.join(path.delimiter);
  }
  return env;
}

/**
 * Parse a simple single- or double-quoted POSIX command line (such as
 * `python3 - 'arg1' 'arg2'` or `python3 -c 'code' 'arg'`) into argv tokens
 * so Windows `@local` can execute Python probes directly without WSL/bash.
 */
export function parsePosixSimpleArgv(command) {
  const text = String(command || "").trim();
  if (!text || /[\r\n]/.test(text)) return null;
  const tokens = [];
  let current = "";
  let inToken = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      i += 1;
      continue;
    }
    if (ch === "|" || ch === "&" || ch === ";" || ch === "`" || ch === "<" || ch === ">") {
      return null;
    }
    inToken = true;
    if (ch === "'") {
      i += 1;
      const close = text.indexOf("'", i);
      if (close < 0) return null;
      current += text.slice(i, close);
      i = close + 1;
    } else if (ch === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < text.length) {
          i += 1;
        }
        current += text[i];
        i += 1;
      }
      if (i >= text.length) return null;
      i += 1;
    } else {
      current += ch;
      i += 1;
    }
  }
  if (inToken) tokens.push(current);
  return tokens.length ? tokens : null;
}

function resolveWindowsLocalCommand(command, env) {
  const trimmed = String(command || "").trim();

  // 1. `umask 077; mkdir -p "$HOME/.codex/scope-auth-profiles/<slug>/home"`
  const mkdirMatch =
    /^umask\s+077;\s*mkdir\s+-p\s+"\$HOME\/\.codex\/scope-auth-profiles\/([a-zA-Z0-9._-]+)\/home"$/.exec(
      trimmed,
    );
  if (mkdirMatch) {
    const homeDir = env.USERPROFILE || env.HOME || os.homedir();
    const targetDir = path.join(
      homeDir,
      ".codex",
      "scope-auth-profiles",
      mkdirMatch[1],
      "home",
    );
    return {
      inline: () => {
        mkdirSync(targetDir, { recursive: true, mode: 0o700 });
        return { code: 0, stdout: "", stderr: "" };
      },
    };
  }

  // 2. Remote tmux/unix-socket app-server retirement snippets are no-ops on Windows @local
  //    (LocalCodexRuntime manages local WebSocket daemons in `.scope/local-codex`).
  if (
    trimmed.includes("scope-app-server-") &&
    (trimmed.includes("tmux ") || trimmed.includes(".sock"))
  ) {
    return {
      inline: () => ({ code: 0, stdout: "", stderr: "" }),
    };
  }

  // 3. Direct `python3 ...` / `python ...` invocations.
  const argv = parsePosixSimpleArgv(trimmed);
  if (argv && (argv[0] === "python3" || argv[0] === "python")) {
    return {
      file: pythonExecutable(),
      args: argv.slice(1),
    };
  }

  return null;
}

/**
 * Host command runner supporting remote SSH hosts and the local PC (`@local`)
 * across Windows, macOS, and Linux. Preserves `{ code, stdout, stderr }`.
 */
export function createHostCommand(
  runSshCommand,
  { allowLocal = true, spawn = spawnProcess, platform = process.platform } = {},
) {
  return async function runHostCommand(
    alias,
    command,
    input = "",
    timeoutMs = 20000,
    maxStdout = 2000000,
  ) {
    if (alias !== LOCAL_HOST) {
      return runSshCommand(alias, command, input, timeoutMs, maxStdout);
    }
    if (!allowLocal) {
      throw new Error("此操作仅适用于远端 SSH 主机");
    }
    const env = localCommandEnv();
    let spawnFile = "bash";
    let spawnArgs = ["-c", command];
    if (platform === "win32") {
      const winResolved = resolveWindowsLocalCommand(command, env);
      if (winResolved?.inline) {
        try {
          return winResolved.inline();
        } catch (error) {
          return { code: 1, stdout: "", stderr: String(error?.message || error) };
        }
      }
      if (!winResolved) {
        return {
          code: 1,
          stdout: "",
          stderr: `Windows 本机不支持直接执行 POSIX Shell 脚本：${String(command).slice(0, 160)}`,
        };
      }
      spawnFile = winResolved.file;
      spawnArgs = winResolved.args;
      env.PYTHONIOENCODING = "utf-8";
    }
    return new Promise((resolve) => {
      let child;
      let timer;
      let settled = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdout = [];
      const stderr = [];
      const stopChild = () => {
        try {
          child?.kill();
        } catch {
          /* already exited */
        }
      };
      const finish = (code, message = "") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          code,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8") + message,
        });
      };
      try {
        child = spawn(spawnFile, spawnArgs, {
          env,
          windowsHide: true,
        });
        timer = setTimeout(() => {
          finish(124, `\n本机命令超过 ${Math.round(timeoutMs / 1000)} 秒`);
          stopChild();
        }, timeoutMs);
        child.stdout.on("data", (chunk) => {
          if (settled) return;
          const bytes = Buffer.from(chunk);
          const available = Math.max(0, maxStdout - stdoutBytes);
          stdout.push(bytes.subarray(0, available));
          stdoutBytes += bytes.length;
          if (stdoutBytes > maxStdout) {
            finish(125, "\n本机输出超过大小限制；未将截断数据当作成功结果");
            stopChild();
          }
        });
        child.stderr.on("data", (chunk) => {
          if (settled || stderrBytes >= 200000) return;
          const bytes = Buffer.from(chunk).subarray(0, 200000 - stderrBytes);
          stderr.push(bytes);
          stderrBytes += bytes.length;
        });
        child.stdin.on("error", (error) => {
          if (!settled) stderr.push(Buffer.from(`\n${error.message}`));
        });
        child.on("error", (error) => finish(1, `\n${error.message}`));
        child.on("close", (code) => finish(code ?? 1));
        child.stdin.end(input);
      } catch (error) {
        finish(1, `\n${error.message}`);
        stopChild();
      }
    });
  };
}
