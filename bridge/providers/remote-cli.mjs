import { readFile } from "node:fs/promises";
import { renderInstructionWithAttachments } from "../session-attachments.mjs";
import { cliCommand, parseCliResult } from "./cli-command.mjs";
import { nativeGuardCommand } from "./native-session-state.mjs";
import { claudeInteractiveCommand } from "./claude-interactive.mjs";
import { antigravityInteractiveCommand } from "./antigravity-interactive.mjs";

const PRE_LAUNCH_SSH_RE =
  /(?:kex_exchange_identification|connection timed out during banner exchange|connection closed by [^\r\n]+ port \d+|connection refused|could not resolve hostname|no route to host|network is unreachable|permission denied|host key verification failed|ssh:\s*connect to host [^\r\n]+:\s*(?:connection|operation) timed out)/i;

/**
 * True only when OpenSSH failed before authenticating or invoking the remote
 * command (e.g. banner exchange timeout / pre-auth closed / DNS / refused).
 * Post-auth drops ("Connection to <host> closed by remote host") and command
 * timeouts remain ambiguous so SCOPE never risks launching a duplicate agent.
 */
export function isPreLaunchSshFailure(message = "") {
  return PRE_LAUNCH_SSH_RE.test(String(message || ""));
}

export function remoteCliAdapter(runSsh, { hostPreLaunch, defaultAgyProfile } = {}) {
  const script = readFile(new URL("./remote-job.py", import.meta.url), "utf8");
  async function call(host, payload) {
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const result = await runSsh(
      host,
      "python3 -",
      `import sys\nsys.argv.append(${JSON.stringify(encoded)})\n${await script}`,
      20000,
      7_000_000, // JSON escaping may expand the two bounded 512 KB output streams.
    );
    if (result.code !== 0)
      throw new Error(result.stderr || "远端 Agent 连接失败");
    return JSON.parse(result.stdout.trim());
  }
  return {
    async archive(task) {
      return call(task.host, { operation: "archive", id: task.id });
    },
    async restore(task) {
      return call(task.host, { operation: "restore", id: task.id });
    },
    async launch(task, config) {
      const baseProvider = config?.providers?.[task.provider] || {};
      const preLaunchCommand = String(
        baseProvider.preLaunchCommand || hostPreLaunch?.(task.host) || "",
      ).trim();
      const effectiveProvider = { ...baseProvider, preLaunchCommand };
      const resolvedAgyProfile =
        task.provider === "antigravity"
          ? task.agyProfile !== undefined
            ? String(task.agyProfile || "").trim()
            : !task.resumeSessionId
              ? String(defaultAgyProfile?.(task.host) || "").trim()
              : ""
          : "";
      const baseTask =
        resolvedAgyProfile && task.agyProfile === undefined
          ? { ...task, agyProfile: resolvedAgyProfile }
          : task;
      const effectiveTask =
        Array.isArray(baseTask.attachments) && baseTask.attachments.length
          ? {
              ...baseTask,
              prompt: renderInstructionWithAttachments(baseTask.prompt, baseTask.attachments),
            }
          : baseTask;
      let command = effectiveTask.interactive
        ? await (effectiveTask.provider === "antigravity"
            ? antigravityInteractiveCommand(effectiveTask, effectiveProvider)
            : claudeInteractiveCommand(effectiveTask, effectiveProvider))
        : cliCommand(effectiveTask, effectiveProvider);
      if (["claude", "antigravity"].includes(effectiveTask.provider) && effectiveTask.resumeSessionId) {
        command = await nativeGuardCommand({
          action: "run",
          provider: effectiveTask.provider,
          sessionId: effectiveTask.resumeSessionId,
          command,
          ...(effectiveTask.agyProfile ? { agyProfile: effectiveTask.agyProfile } : {}),
        });
      }
      let result;
      try {
        result = await call(effectiveTask.host, {
          operation: "launch",
          id: effectiveTask.id,
          command,
          ...(effectiveTask.interactive ? { interactiveConfig: { ...effectiveTask, executable: effectiveProvider.executable || (effectiveTask.provider === "antigravity" ? "agy" : "claude"), model: effectiveProvider.model } } : {}),
          // Interactive shell startup may spawn zsh and consume stdin before the
          // agent starts. Pass the quoted prompt in the command, never shell stdin.
          input: "",
        });
      } catch (error) {
        if (isPreLaunchSshFailure(error?.message)) {
          const wrapped = new Error(
            `SSH 连接在启动前中断（远端任务未创建，可安全重试）：${String(error.message || "").trim()}`,
          );
          wrapped.beforeLaunch = true;
          throw wrapped;
        }
        throw error;
      }
      return { kind: "remote-cli", id: task.id, remotePath: result.remotePath };
    },
    async poll(task) {
      if (task.interactive) {
        const result = await call(task.host, { operation: "status", id: task.id });
        if (result.interactive) {
          return {
            ...result.interactive,
            ...(Number.isFinite(result.endedAt) ? { endedAt: result.endedAt } : {}),
          };
        }
        return { ...result, error: result.stderr || result.error };
      }
      const raw = await call(task.host, { operation: "status", id: task.id });
      const parsed = parseCliResult(task.provider, raw);
      return Number.isFinite(raw?.endedAt) ? { ...parsed, endedAt: raw.endedAt } : parsed;
    },
    async control(task, control) {
      if (!task.interactive) throw new Error("此旧任务没有交互通道；请等待结束后开始新一轮");
      return call(task.host, { operation: "control", id: task.id, control });
    },
  };
}
