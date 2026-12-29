import { lstat, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LOCAL_HOST } from "../../lib/execution-host.js";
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

export const LOCAL_SNAPSHOT_VERSION = Symbol("scope.localSnapshotVersion");
const LOCAL_SNAPSHOT_CACHE_MAX = 256;

// Both files are atomically replaced by the local workers. Only handle the
// common live case here. The spool remains authoritative for startup, archives,
// worker exits, final timestamps and any ambiguous state.
async function readLocalLiveSnapshot(base, id, cache = null) {
  if (!base || typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) return null;
  const dir = path.join(base, "runs", id);
  const receipt = path.join(dir, "status.json");
  const snapshot = path.join(dir, "interactive.json");
  const cacheKey = cache ? `${base}:${id}` : "";
  try {
    const archived = await lstat(path.join(base, "archives", id)).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (archived) {
      if (cache) cache.delete(cacheKey);
      return null;
    }
    const [statusInfo, snapshotInfo] = await Promise.all([lstat(receipt), lstat(snapshot)]);
    if (!statusInfo.isFile() || statusInfo.size > 4096 ||
        !snapshotInfo.isFile() || snapshotInfo.size > 7_000_000) {
      if (cache) cache.delete(cacheKey);
      return null;
    }
    const cached = cache?.get(cacheKey);
    let pid;
    if (
      cached &&
      cached.statusIno === statusInfo.ino &&
      cached.statusMtimeMs === statusInfo.mtimeMs &&
      cached.statusSize === statusInfo.size
    ) {
      pid = cached.pid;
    } else {
      const status = JSON.parse(await readFile(receipt, "utf8"));
      if (status.status !== "running" || !Number.isSafeInteger(status.pid) || status.pid <= 0) {
        if (cache) cache.delete(cacheKey);
        return null;
      }
      pid = status.pid;
    }
    process.kill(pid, 0); // Same liveness check as remote-job.py, no signal sent.
    if (
      cached &&
      cached.pid === pid &&
      cached.snapIno === snapshotInfo.ino &&
      cached.snapMtimeMs === snapshotInfo.mtimeMs &&
      cached.snapSize === snapshotInfo.size
    ) {
      return cached.live;
    }
    const live = JSON.parse(await readFile(snapshot, "utf8"));
    if (["running", "waiting_permission", "stopping", "finishing"].includes(live.status)) {
      const version = `${snapshotInfo.ino}:${snapshotInfo.mtimeMs}:${snapshotInfo.size}`;
      Object.defineProperty(live, LOCAL_SNAPSHOT_VERSION, { value: version, enumerable: false });
      if (cache) {
        if (cache.size >= LOCAL_SNAPSHOT_CACHE_MAX && !cache.has(cacheKey)) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey !== undefined) cache.delete(oldestKey);
        }
        cache.set(cacheKey, {
          statusIno: statusInfo.ino,
          statusMtimeMs: statusInfo.mtimeMs,
          statusSize: statusInfo.size,
          pid,
          snapIno: snapshotInfo.ino,
          snapMtimeMs: snapshotInfo.mtimeMs,
          snapSize: snapshotInfo.size,
          live,
        });
      }
      return live;
    }
    if (cache) cache.delete(cacheKey);
  } catch {
    if (cache) cache.delete(cacheKey);
    // Missing/transitional files or a dead supervisor require the normal poll.
  }
  return null;
}

export function remoteCliAdapter(runSsh, {
  hostPreLaunch,
  defaultAgyProfile,
  localSpoolDir = process.platform === "win32" ? null : path.join(os.homedir(), ".local", "state", "scope"),
} = {}) {
  const script = readFile(new URL("./remote-job.py", import.meta.url), "utf8");
  const localLiveCache = new Map();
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
          // The native presence lock lives next to the original conversation.
          agyProfile: effectiveTask.agyHistoryProfile ?? effectiveTask.agyProfile,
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
        if (task.host === LOCAL_HOST) {
          const live = await readLocalLiveSnapshot(localSpoolDir, task.id, localLiveCache);
          if (live) return live;
        }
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
