import { realpathSync } from "node:fs";
import path from "node:path";
import { PluginConfigStore } from "../config-store.mjs";
import { createPluginHostContext } from "../host-services.mjs";
import { manifest } from "./manifest.mjs";

const BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,120}$/;
const REF_RE = /^[a-zA-Z0-9._/^~-]{1,120}$/;
const MAX_DIFF_CHARS = 48_000;

function normalizeSlashPath(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  let resolved = raw;
  if (process.platform === "win32" && /^[a-zA-Z]:[\\/]/.test(raw)) {
    try {
      resolved = realpathSync.native(raw);
    } catch {
      resolved = raw;
    }
  }
  return resolved.replace(/\\/g, "/").replace(/\/+$/, "");
}

function samePath(a, b) {
  const na = normalizeSlashPath(a);
  const nb = normalizeSlashPath(b);
  if (!na || !nb) return false;
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function sanitizeBranch(raw, prefix = "scope/") {
  const cleanedPrefix = String(prefix || "scope/").trim().replace(/^\/+/, "");
  let value = String(raw || "").trim();
  if (!value) {
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
    const rand = Math.random().toString(36).slice(2, 6);
    value = `${cleanedPrefix || "scope/"}${stamp}-${rand}`;
  }
  if (
    !BRANCH_RE.test(value) ||
    value.includes("..") ||
    value.includes("//") ||
    value.includes("@{") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.endsWith(".lock")
  ) {
    throw new Error("分支名称格式无效（仅支持字母、数字、/、-、_、.，不能包含 .. 或以 .lock 结尾）");
  }
  return value;
}

function sanitizeBaseRef(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (
    !REF_RE.test(value) ||
    value.startsWith("-") ||
    value.includes("..") ||
    value.includes("@{")
  ) {
    throw new Error("基准分支或提交引用格式无效");
  }
  return value;
}

function branchToDirSlug(branch) {
  return branch.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 72) || "wt";
}

function joinHostPath(base, ...segments) {
  const isWinPath = /^[a-zA-Z]:[\\/]/.test(base) || base.includes("\\");
  const mod = isWinPath ? path.win32 : path.posix;
  return mod.join(base, ...segments);
}

function dirnameHostPath(p) {
  const isWinPath = /^[a-zA-Z]:[\\/]/.test(p) || p.includes("\\");
  const mod = isWinPath ? path.win32 : path.posix;
  return mod.dirname(p);
}

function basenameHostPath(p) {
  const isWinPath = /^[a-zA-Z]:[\\/]/.test(p) || p.includes("\\");
  const mod = isWinPath ? path.win32 : path.posix;
  return mod.basename(p);
}

export function parsePorcelainWorktrees(output) {
  const blocks = String(output || "")
    .replace(/\r\n/g, "\n")
    .trim()
    .split(/\n{2,}/)
    .filter(Boolean);
  return blocks
    .map((block, index) => {
      const entry = {
        path: "",
        head: "",
        branch: "",
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
        isMain: index === 0,
      };
      for (const line of block.split("\n")) {
        if (line.startsWith("worktree ")) entry.path = line.slice(9).trim();
        else if (line.startsWith("HEAD ")) entry.head = line.slice(5).trim().slice(0, 12);
        else if (line.startsWith("branch ")) {
          entry.branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
        } else if (line === "detached") entry.detached = true;
        else if (line === "bare") entry.bare = true;
        else if (line.startsWith("locked")) entry.locked = true;
        else if (line.startsWith("prunable")) entry.prunable = true;
      }
      return entry;
    })
    .filter((entry) => Boolean(entry.path));
}

function parseShortStatus(output) {
  const lines = String(output || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.trim().length > 0);
  return lines.slice(0, 80).map((line) => ({
    code: line.slice(0, 2).trim() || "M",
    file: line.slice(3).trim(),
  }));
}

export function createGitWorktreePlugin({ stateDirectory, hostServices }) {
  const store = new PluginConfigStore({
    filename: path.join(stateDirectory, "plugins", `${manifest.id}.json`),
    migrate: () => ({
      enabled: false,
      config: { baseDir: "", branchPrefix: "scope/", autoPrune: "true" },
    }),
    validate(value) {
      if (
        typeof value.enabled !== "boolean" ||
        !value.config ||
        Array.isArray(value.config) ||
        typeof value.config !== "object"
      ) {
        throw new Error("无效的 Git Worktree 插件设置");
      }
      const allowed = new Set(["baseDir", "branchPrefix", "autoPrune"]);
      if (Object.keys(value.config).some((k) => !allowed.has(k))) {
        throw new Error("未知的 Git Worktree 插件设置");
      }
      const baseDir = String(value.config.baseDir || "").trim();
      if (baseDir.length > 512 || /[\x00-\x1f]/.test(baseDir)) {
        throw new Error("工作树根目录格式无效");
      }
      const branchPrefix = String(value.config.branchPrefix ?? "scope/").trim();
      if (
        branchPrefix &&
        (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,40}$/.test(branchPrefix) ||
          branchPrefix.includes(".."))
      ) {
        throw new Error("默认分支前缀格式无效");
      }
      const autoPrune = String(value.config.autoPrune ?? "true");
      if (autoPrune !== "true" && autoPrune !== "false") {
        throw new Error("autoPrune 设置无效");
      }
      return {
        enabled: value.enabled,
        config: { baseDir, branchPrefix, autoPrune },
      };
    },
  });

  const hostCtx = createPluginHostContext(manifest, hostServices);
  let started = false;
  let activeCount = 0;
  let serialRunning = 0;
  let lastError = null;

  async function runGitOrThrow(host, cwd, args, options = {}) {
    if (!hostCtx.ssh?.runGit) {
      throw new Error("当前 Bridge 未注入 Git 执行通道");
    }
    const res = await hostCtx.ssh.runGit(host, cwd, args, options);
    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout || `git 退出码 ${res.code}`).trim();
      throw new Error(detail.slice(0, 600));
    }
    return res.stdout || "";
  }

  async function resolveRepo(host, cwd) {
    if (!host) throw new Error("请提供目标主机（host）");
    if (!cwd) throw new Error("当前会话缺少工作目录（cwd）");
    try {
      const top = (await runGitOrThrow(host, cwd, ["rev-parse", "--show-toplevel"])).trim();
      const currentBranch = (
        await runGitOrThrow(host, cwd, ["rev-parse", "--abbrev-ref", "HEAD"])
      ).trim();
      return { repoRoot: top, currentBranch };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/not a git repository/i.test(msg)) {
        throw new Error(`目录 ${cwd} 不是 Git 仓库，无法使用 Git Worktree`);
      }
      throw error;
    }
  }

  async function listWorktreesData(host, cwd) {
    const { repoRoot, currentBranch } = await resolveRepo(host, cwd);
    const [porcelain, statusOut] = await Promise.all([
      runGitOrThrow(host, repoRoot, ["worktree", "list", "--porcelain"]),
      runGitOrThrow(host, cwd, ["status", "--short"]),
    ]);
    const worktrees = parsePorcelainWorktrees(porcelain).map((wt) => ({
      ...wt,
      isCurrent: samePath(wt.path, cwd) || samePath(wt.path, repoRoot),
    }));
    const changedFiles = parseShortStatus(statusOut);
    return { repoRoot, currentBranch, worktrees, changedFiles };
  }

  function renderPanel(host, cwd, data, extra = {}) {
    const { repoRoot, currentBranch, worktrees, changedFiles } = data;
    const sections = [
      {
        title: `仓库工作树（${worktrees.length}）`,
        emptyText: "暂无工作树",
        items: worktrees.map((wt) => {
          const actions = [
            {
              id: "diff",
              label: "查看 Diff",
              input: { host, cwd: wt.path, targetPath: wt.path },
            },
          ];
          if (!wt.isMain && !samePath(wt.path, cwd)) {
            actions.push({
              id: "remove",
              label: "安全移除",
              tone: "danger",
              confirm: `确定安全移除工作树 ${wt.path}？（若含未提交改动会被 git 拒绝）`,
              input: { host, cwd, targetPath: wt.path },
            });
          }
          return {
            id: wt.path,
            title: wt.branch || (wt.detached ? `detached @ ${wt.head}` : wt.head || "HEAD"),
            subtitle: wt.path,
            badge: wt.isMain ? "主仓库" : wt.isCurrent ? "当前会话" : wt.prunable ? "已失效" : "隔离树",
            badgeTone: wt.isCurrent ? "accent" : wt.isMain ? "neutral" : wt.prunable ? "warning" : "success",
            meta: wt.head ? `HEAD ${wt.head}` : "",
            actions,
          };
        }),
      },
      {
        title: `当前工作区变更（${changedFiles.length}）`,
        emptyText: "工作区干净，没有未提交变更",
        items: changedFiles.slice(0, 30).map((f, idx) => ({
          id: `chg-${idx}-${f.file}`,
          title: f.file,
          badge: f.code,
          badgeTone: f.code.includes("?") ? "neutral" : f.code.includes("D") ? "danger" : "warning",
        })),
      },
    ];
    if (extra.diffSection) {
      sections.unshift(extra.diffSection);
    }
    return {
      resultType: "panel/v1",
      summary: `仓库 ${basenameHostPath(repoRoot)} 当前分支 ${currentBranch}`,
      badges: [
        { label: currentBranch, tone: "accent" },
        {
          label: changedFiles.length ? `${changedFiles.length} 个变更文件` : "工作区干净",
          tone: changedFiles.length ? "warning" : "success",
        },
      ],
      ...(extra.notice ? { notice: extra.notice } : {}),
      sections,
      forms: [
        {
          id: "create-worktree",
          title: "新建隔离 Worktree",
          action: "create",
          submitLabel: "创建工作树",
          fields: [
            {
              key: "branch",
              label: "分支名（留空自动生成）",
              type: "text",
              placeholder: `${store.read().config.branchPrefix || "scope/"}exp-1`,
            },
            {
              key: "baseRef",
              label: "基准分支/提交（可选）",
              type: "text",
              placeholder: "默认当前 HEAD",
            },
          ],
        },
      ],
      data: {
        repoRoot,
        currentBranch,
        worktrees,
        changedFiles,
        ...(extra.created ? { created: extra.created } : {}),
      },
    };
  }

  async function createWorktreeCore(input) {
    const host = String(input.host || "").trim();
    const cwd = String(input.cwd || "").trim();
    const cfg = store.read().config;
    const { repoRoot } = await resolveRepo(host, cwd);
    const branch = sanitizeBranch(input.branch, cfg.branchPrefix || "scope/");
    const baseRef = sanitizeBaseRef(input.baseRef);
    const repoName = basenameHostPath(repoRoot) || "repo";
    const baseRoot = cfg.baseDir
      ? cfg.baseDir
      : joinHostPath(dirnameHostPath(repoRoot), ".scope-worktrees");
    const targetPath = joinHostPath(baseRoot, `${repoName}-${branchToDirSlug(branch)}`);

    // Check if branch already exists locally
    const check = await hostCtx.ssh.runGit(host, repoRoot, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);
    const addArgs =
      check.code === 0
        ? ["worktree", "add", targetPath, branch]
        : baseRef
          ? ["worktree", "add", "-b", branch, targetPath, baseRef]
          : ["worktree", "add", "-b", branch, targetPath];
    await runGitOrThrow(host, repoRoot, addArgs, { timeoutMs: 30_000 });
    return {
      host,
      repoRoot,
      cwd: targetPath,
      worktreePath: targetPath,
      branch,
      baseRef: baseRef || "HEAD",
      created: true,
    };
  }

  async function removeWorktreeCore(input) {
    const host = String(input.host || "").trim();
    const cwd = String(input.cwd || "").trim();
    const targetPath = String(input.targetPath || input.path || "").trim();
    if (!targetPath) throw new Error("请指定要移除的 worktree 路径");
    const data = await listWorktreesData(host, cwd);
    const matched = data.worktrees.find((wt) => samePath(wt.path, targetPath));
    if (!matched) {
      throw new Error("目标路径不在当前仓库的 git worktree 列表中，已拒绝操作");
    }
    if (matched.isMain) {
      throw new Error("不能移除主仓库工作目录");
    }
    if (samePath(matched.path, cwd)) {
      throw new Error("不能移除当前会话正在使用的工作树目录");
    }
    const args = input.force === true
      ? ["worktree", "remove", "--force", matched.path]
      : ["worktree", "remove", matched.path];
    await runGitOrThrow(host, data.repoRoot, args, { timeoutMs: 20_000 });
    if (store.read().config.autoPrune === "true") {
      await hostCtx.ssh.runGit(host, data.repoRoot, ["worktree", "prune"]).catch(() => {});
    }
    return { removed: matched.path, branch: matched.branch };
  }

  async function handleAction(action, input = {}) {
    const host = String(input.host || "").trim();
    const cwd = String(input.cwd || "").trim();
    if (action === "list") {
      return listWorktreesData(host, cwd);
    }
    if (action === "prepare-session") {
      return createWorktreeCore(input);
    }
    if (action === "inspect") {
      const data = await listWorktreesData(host, cwd);
      return renderPanel(host, cwd, data);
    }
    if (action === "diff") {
      const target = String(input.targetPath || cwd).trim();
      const [data, statOut, diffOut, stagedOut] = await Promise.all([
        listWorktreesData(host, cwd),
        runGitOrThrow(host, target, ["diff", "--stat"]),
        runGitOrThrow(host, target, ["diff", "--no-color"]),
        runGitOrThrow(host, target, ["diff", "--cached", "--no-color"]),
      ]);
      const combined = [
        statOut.trim() ? `# Diff Stat\n${statOut.trim()}` : "",
        stagedOut.trim() ? `# Staged Changes\n${stagedOut.trim()}` : "",
        diffOut.trim() ? `# Unstaged Changes\n${diffOut.trim()}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const clipped =
        combined.length > MAX_DIFF_CHARS
          ? `${combined.slice(0, MAX_DIFF_CHARS)}\n\n... [Diff 已截断至 ${MAX_DIFF_CHARS} 字符]`
          : combined || "当前目录没有已追踪文件的未提交 Diff（若有新文件请查看下方未追踪列表）。";
      return renderPanel(host, cwd, data, {
        diffSection: {
          title: `Git Diff (${basenameHostPath(target)})`,
          items: [
            {
              id: `diff-${target}`,
              title: target,
              code: clipped,
            },
          ],
        },
      });
    }
    if (action === "create") {
      const created = await createWorktreeCore(input);
      const data = await listWorktreesData(host, cwd);
      return renderPanel(host, cwd, data, {
        created,
        notice: {
          tone: "success",
          text: `已创建隔离工作树 ${created.branch} → ${created.worktreePath}`,
        },
      });
    }
    if (action === "remove") {
      const removed = await removeWorktreeCore(input);
      const data = await listWorktreesData(host, cwd);
      return renderPanel(host, cwd, data, {
        notice: {
          tone: "success",
          text: `已安全移除工作树：${removed.removed}`,
        },
      });
    }
    throw new Error(`未知操作：${action}`);
  }

  const actionMeta = new Map(manifest.actions.map((a) => [a.id, a]));

  return {
    manifest,
    store,
    source: "builtin",
    busy: () => activeCount > 0,
    status: () => ({
      state: !store.read().enabled
        ? "disabled"
        : activeCount > 0
          ? "running"
          : lastError
            ? "error"
            : "idle",
      result: { error: lastError },
    }),
    configure() {
      lastError = null;
    },
    start() {
      started = true;
    },
    stop() {
      started = false;
    },
    async invoke(action, input = {}) {
      if (!started) throw Object.assign(new Error("插件服务尚未启动"), { statusCode: 409 });
      const meta = actionMeta.get(action);
      const isParallel = meta?.concurrency === "parallel";
      if (!isParallel && serialRunning > 0) {
        throw Object.assign(new Error("正在执行 Git Worktree 变更操作，请稍候"), { statusCode: 409 });
      }
      activeCount++;
      if (!isParallel) serialRunning++;
      try {
        const res = await handleAction(action, input);
        lastError = null;
        return res;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        activeCount--;
        if (!isParallel) serialRunning--;
      }
    },
  };
}
