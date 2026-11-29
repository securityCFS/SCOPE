import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { LOCAL_HOST } from "../../lib/execution-host.js";
import { shellQuote } from "../providers/cli-command.mjs";

const execFileAsync = promisify(execFile);

/**
 * Execute `git -C <cwd> <args...>` safely on either `@local` (Windows/POSIX, no shell)
 * or a remote SSH host (strictly single-quoted argv over SSH).
 */
export function createGitRunner({ runSshCommand, localRunner = null } = {}) {
  return async function runGit(
    host,
    cwd,
    gitArgs,
    { timeoutMs = 15_000, maxStdout = 512_000 } = {},
  ) {
    if (!cwd || typeof cwd !== "string" || !cwd.trim()) {
      throw new Error("缺少 Git 工作目录");
    }
    if (!Array.isArray(gitArgs) || !gitArgs.length || gitArgs.some((a) => typeof a !== "string")) {
      throw new Error("无效的 git 参数");
    }
    if (host === LOCAL_HOST) {
      if (typeof localRunner === "function") {
        return localRunner(cwd, gitArgs, { timeoutMs, maxStdout });
      }
      try {
        const { stdout, stderr } = await execFileAsync(
          "git",
          ["-C", cwd, ...gitArgs],
          {
            timeout: timeoutMs,
            maxBuffer: Math.max(maxStdout, 256_000),
            windowsHide: true,
            encoding: "utf8",
          },
        );
        return { code: 0, stdout: stdout || "", stderr: stderr || "" };
      } catch (error) {
        return {
          code: typeof error.code === "number" ? error.code : 1,
          stdout: typeof error.stdout === "string" ? error.stdout : "",
          stderr: typeof error.stderr === "string" ? error.stderr : error.message,
        };
      }
    }
    if (typeof runSshCommand !== "function") {
      throw new Error("当前环境未配置远端 SSH 执行通道");
    }
    const remoteCmd = [
      "git",
      "-C",
      shellQuote(cwd),
      ...gitArgs.map((arg) => shellQuote(arg)),
    ].join(" ");
    return runSshCommand(host, remoteCmd, "", timeoutMs, maxStdout);
  };
}
