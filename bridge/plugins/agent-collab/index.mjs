import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PluginConfigStore } from "../config-store.mjs";
import { createPluginHostContext } from "../host-services.mjs";
import { manifest } from "./manifest.mjs";

const VALID_PROVIDERS = ["claude", "codex", "antigravity"];
const PROVIDER_LABELS = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};

function readLineage(filename) {
  try {
    const parsed = JSON.parse(readFileSync(filename, "utf8"));
    return Array.isArray(parsed?.links) ? parsed.links : [];
  } catch {
    return [];
  }
}

function writeLineage(filename, links) {
  mkdirSync(path.dirname(filename), { recursive: true });
  const trimmed = links.slice(-200);
  const tmp = `${filename}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, links: trimmed }, null, 2) + "\n", {
    mode: 0o600,
  });
  renameSync(tmp, filename);
  return trimmed;
}

function clip(value, maxLen) {
  const s = String(value || "").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen)}\n…[已截断]`;
}

function buildHandoffPrompt({ sourceSummary, sourceProvider, sourceCwd, sourceKey, note, maxChars }) {
  const header = [
    `[SCOPE 跨 Agent 交接上下文]`,
    `来源 Agent：${PROVIDER_LABELS[sourceProvider] || sourceProvider || "unknown"}`,
    sourceCwd ? `工作目录：${sourceCwd}` : "",
    sourceKey ? `来源会话：${sourceKey}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const digest = clip(sourceSummary || "（未读取到历史文本摘要，请先检查当前目录 git status 与文件现状。）", maxChars);
  const taskLine = note?.trim()
    ? `请基于以上上下文继续执行以下任务：\n${note.trim()}`
    : "请基于以上上下文先核对当前代码与进展，然后继续完成未竟步骤或进行独立评审。";
  return `${header}\n\n## 最近上下文摘要\n${digest}\n\n## 交接指令\n${taskLine}`;
}

export function createAgentCollabPlugin({ stateDirectory, hostServices }) {
  const lineageFile = path.join(stateDirectory, "plugin-data", manifest.id, "lineage.json");
  const store = new PluginConfigStore({
    filename: path.join(stateDirectory, "plugins", `${manifest.id}.json`),
    migrate: () => ({
      enabled: false,
      config: { defaultUseWorktree: "false", handoffMaxChars: "4000" },
    }),
    validate(value) {
      if (
        typeof value.enabled !== "boolean" ||
        !value.config ||
        Array.isArray(value.config) ||
        typeof value.config !== "object"
      ) {
        throw new Error("无效的多 Agent 协同插件设置");
      }
      const allowed = new Set(["defaultUseWorktree", "handoffMaxChars"]);
      if (Object.keys(value.config).some((k) => !allowed.has(k))) {
        throw new Error("未知的多 Agent 协同插件设置");
      }
      const defaultUseWorktree = String(value.config.defaultUseWorktree ?? "false");
      if (defaultUseWorktree !== "true" && defaultUseWorktree !== "false") {
        throw new Error("defaultUseWorktree 设置无效");
      }
      const maxRaw = String(value.config.handoffMaxChars ?? "4000").trim();
      const maxNum = Number(maxRaw);
      if (!Number.isFinite(maxNum) || maxNum < 500 || maxNum > 20_000) {
        throw new Error("交接摘要最大字符数需在 500 到 20000 之间");
      }
      return {
        enabled: value.enabled,
        config: {
          defaultUseWorktree,
          handoffMaxChars: String(Math.round(maxNum)),
        },
      };
    },
  });

  const hostCtx = createPluginHostContext(manifest, hostServices);
  let started = false;
  let activeCount = 0;
  let serialRunning = 0;
  let lastError = null;

  function worktreeAvailable() {
    return Boolean(hostCtx.plugins?.isEnabled("git-worktree"));
  }

  async function maybePrepareWorktree({ host, cwd, useWorktree, branchHint }) {
    const wants =
      useWorktree === true ||
      useWorktree === "true" ||
      (useWorktree === undefined && store.read().config.defaultUseWorktree === "true");
    if (!wants) return { cwd, worktreePath: "", branch: "", worktreeSkippedReason: "" };
    if (!worktreeAvailable()) {
      return {
        cwd,
        worktreePath: "",
        branch: "",
        worktreeSkippedReason: "未启用 git-worktree 插件，已在当前目录启动",
      };
    }
    const prepared = await hostCtx.plugins.invoke("git-worktree", "prepare-session", {
      host,
      cwd,
      ...(branchHint ? { branch: branchHint } : {}),
    });
    return {
      cwd: prepared.cwd || prepared.worktreePath || cwd,
      worktreePath: prepared.worktreePath || prepared.cwd || "",
      branch: prepared.branch || "",
      worktreeSkippedReason: "",
    };
  }

  function recordLink(link) {
    const links = readLineage(lineageFile);
    const next = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      ...link,
    };
    writeLineage(lineageFile, [...links, next]);
    return next;
  }

  async function listPeersData({ host = "", cwd = "", key = "", limit = 24 } = {}) {
    const sessions = (await hostCtx.sessions?.list({ host, limit: Math.max(limit, 30) })) || [];
    const links = readLineage(lineageFile);
    const relatedLinks = key
      ? links.filter((l) => l.parentKey === key || l.childKey === key)
      : links.slice(-20);
    const siblings = sessions
      .filter((s) => !key || s.key !== key)
      .filter((s) => !cwd || !s.cwd || s.cwd === cwd || s.cwd.includes(path.basename(cwd)))
      .slice(0, limit);
    return {
      host,
      cwd,
      worktreePluginEnabled: worktreeAvailable(),
      relatedLinks: relatedLinks.slice(-15).reverse(),
      siblings,
    };
  }

  function renderPanel(context, data, extra = {}) {
    const { host, cwd, provider, key } = context;
    const wtEnabled = data.worktreePluginEnabled;
    const otherProviders = VALID_PROVIDERS.filter((p) => p !== provider);
    const defaultTarget = otherProviders[0] || "codex";

    const sections = [];
    if (extra.peerDetailSection) {
      sections.push(extra.peerDetailSection);
    }
    sections.push({
      title: `当前会话协同谱系（${data.relatedLinks.length}）`,
      emptyText: "尚未从此会话交接或派发跨 Agent 协同任务",
      items: data.relatedLinks.map((lnk) => {
        const isChild = lnk.parentKey === key;
        const targetKey = isChild ? lnk.childKey : lnk.parentKey;
        return {
          id: lnk.id,
          title: `${PROVIDER_LABELS[lnk.provider] || lnk.provider} · ${lnk.promptPreview || targetKey}`,
          subtitle: lnk.worktreePath ? `Worktree: ${lnk.branch || lnk.worktreePath}` : lnk.cwd || lnk.host,
          badge: lnk.mode === "handoff" ? "交接" : lnk.mode === "fanout" ? "并行" : isChild ? "子协同" : "来源会话",
          badgeTone: lnk.mode === "handoff" ? "accent" : "success",
          meta: lnk.createdAt ? lnk.createdAt.slice(11, 19) : "",
          actions: targetKey
            ? [
                {
                  id: "read-peer",
                  label: "读取进展摘要",
                  input: { host, cwd, provider, key, targetKey, targetHost: lnk.host, targetProvider: lnk.provider, targetSessionId: lnk.sessionId },
                },
              ]
            : [],
        };
      }),
    });
    sections.push({
      title: `同设备其他 Agent 会话（${data.siblings.length}）`,
      emptyText: "当前设备暂无其他活跃或历史 Agent 会话",
      items: data.siblings.slice(0, 10).map((s) => ({
        id: s.key,
        title: s.title || s.sessionId || s.key,
        subtitle: s.cwd || s.host,
        badge: PROVIDER_LABELS[s.provider] || s.provider,
        badgeTone: s.status === "running" ? "accent" : "neutral",
        meta: s.status || "",
        actions: [
          {
            id: "read-peer",
            label: "读取摘要",
            input: {
              host,
              cwd,
              provider,
              key,
              targetKey: s.key,
              targetHost: s.host,
              targetProvider: s.provider,
              targetSessionId: s.sessionId,
            },
          },
        ],
      })),
    });

    return {
      resultType: "panel/v1",
      summary: `跨 Claude Code / Codex / Antigravity 协同${wtEnabled ? "（已联动 Git Worktree 隔离）" : "（未启用 Worktree 隔离，将在同目录启动）"}`,
      badges: [
        { label: `当前 ${PROVIDER_LABELS[provider] || provider || "Agent"}`, tone: "accent" },
        {
          label: wtEnabled ? "Worktree 联动就绪" : "Worktree 未开启",
          tone: wtEnabled ? "success" : "neutral",
        },
      ],
      ...(extra.notice ? { notice: extra.notice } : {}),
      sections,
      forms: [
        {
          id: "handoff-form",
          title: "带摘要交接给另一 Agent（保留原原生会话）",
          action: "handoff",
          submitLabel: "生成摘要并交接",
          fields: [
            {
              key: "targetProvider",
              label: "目标 Agent",
              type: "select",
              default: defaultTarget,
              options: VALID_PROVIDERS.map((p) => ({ value: p, label: PROVIDER_LABELS[p] })),
            },
            {
              key: "note",
              label: "补充交接指令（可选）",
              type: "textarea",
              placeholder: "例如：请独立审查上面改动的边界条件并补单测",
            },
            ...(wtEnabled
              ? [
                  {
                    key: "useWorktree",
                    label: "为交接会话创建独立 Git Worktree",
                    type: "checkbox",
                    default: store.read().config.defaultUseWorktree,
                  },
                ]
              : []),
          ],
        },
        {
          id: "fanout-form",
          title: "并行派发给多个 Agent（同题对比/交叉评审）",
          action: "fanout",
          submitLabel: "并行派发任务",
          fields: [
            {
              key: "targets",
              label: "目标组合",
              type: "select",
              default: "claude,codex",
              options: [
                { value: "claude,codex", label: "Claude Code + Codex" },
                { value: "claude,antigravity", label: "Claude Code + Antigravity" },
                { value: "codex,antigravity", label: "Codex + Antigravity" },
                { value: "claude,codex,antigravity", label: "三端同时派发（CC + Codex + AGY）" },
              ],
            },
            {
              key: "prompt",
              label: "派发任务提示词",
              type: "textarea",
              required: true,
              placeholder: "输入想同时交给多个 Agent 并行分析或实现的任务…",
            },
            ...(wtEnabled
              ? [
                  {
                    key: "useWorktree",
                    label: "为每个 Agent 分别创建独立 Git Worktree",
                    type: "checkbox",
                    default: "true",
                  },
                ]
              : []),
          ],
        },
      ],
      data: {
        ...data,
        ...(extra.data || {}),
      },
    };
  }

  async function spawnOne({
    host,
    cwd,
    provider,
    prompt,
    model = "",
    effort = "",
    permissionMode = "",
    parentKey = "",
    mode = "peer",
    useWorktree,
    branchHint = "",
  }) {
    if (!VALID_PROVIDERS.includes(provider)) {
      throw new Error(`不支持的目标 Agent：${provider}`);
    }
    if (!host) throw new Error("请指定目标主机（host）");
    if (!cwd) throw new Error("请指定工作目录（cwd）");
    if (!String(prompt || "").trim()) throw new Error("请填写任务提示词（prompt）");

    const wt = await maybePrepareWorktree({ host, cwd, useWorktree, branchHint });
    const created = await hostCtx.sessions.spawn({
      host,
      provider,
      cwd: wt.cwd,
      prompt: String(prompt).trim(),
      model,
      effort,
      permissionMode: permissionMode || (provider === "claude" ? "auto" : "default"),
    });
    const link = recordLink({
      parentKey: parentKey || "",
      childKey: created.key,
      sessionId: created.sessionId || "",
      host,
      provider,
      cwd: wt.cwd,
      worktreePath: wt.worktreePath,
      branch: wt.branch,
      mode,
      promptPreview: String(prompt).trim().split(/\r?\n/)[0].slice(0, 120),
    });
    return { created, worktree: wt, link };
  }

  async function handleAction(action, input = {}) {
    const context = {
      host: String(input.host || "").trim(),
      cwd: String(input.cwd || "").trim(),
      provider: String(input.provider || "").trim(),
      key: String(input.key || "").trim(),
      sessionId: String(input.sessionId || "").trim(),
    };

    if (action === "list-peers") {
      return listPeersData({
        host: context.host,
        cwd: context.cwd,
        key: context.key,
        limit: Number(input.limit) || 24,
      });
    }

    if (action === "inspect") {
      const data = await listPeersData(context);
      return renderPanel(context, data);
    }

    if (action === "read-peer") {
      const targetKey = String(input.targetKey || input.key || "").trim();
      const targetHost = String(input.targetHost || context.host || "").trim();
      const targetProvider = String(input.targetProvider || "").trim();
      const targetSessionId = String(input.targetSessionId || "").trim();
      const summaryObj = await hostCtx.sessions.read({
        key: targetKey,
        host: targetHost,
        provider: targetProvider,
        sessionId: targetSessionId,
      });
      if (!summaryObj) {
        throw new Error(`未找到目标会话：${targetKey || targetSessionId}`);
      }
      const data = await listPeersData(context);
      return renderPanel(context, data, {
        data: { peer: summaryObj },
        peerDetailSection: {
          title: `会话摘要 · ${PROVIDER_LABELS[summaryObj.provider] || summaryObj.provider}`,
          items: [
            {
              id: `summary-${summaryObj.key}`,
              title: summaryObj.title || summaryObj.sessionId || summaryObj.key,
              subtitle: `${summaryObj.host} · ${summaryObj.cwd || ""}`,
              badge: summaryObj.status || "ready",
              badgeTone: summaryObj.status === "failed" ? "danger" : summaryObj.status === "running" ? "accent" : "success",
              code: summaryObj.summary || "（该会话尚无可读取的文本输出）",
            },
          ],
        },
      });
    }

    if (action === "spawn-peer") {
      const targetProvider = String(input.targetProvider || input.provider || "").trim();
      const res = await spawnOne({
        host: context.host,
        cwd: context.cwd,
        provider: targetProvider,
        prompt: input.prompt,
        model: input.model || "",
        effort: input.effort || "",
        permissionMode: input.permissionMode || "",
        parentKey: String(input.parentKey || context.key || ""),
        mode: "peer",
        useWorktree: input.useWorktree,
        branchHint: input.branch || "",
      });
      const data = await listPeersData(context);
      return renderPanel(context, data, {
        data: { spawned: res },
        notice: {
          tone: "success",
          text: `已派发 ${PROVIDER_LABELS[targetProvider]} 会话（${res.created.key}）${res.worktree.branch ? `，独立分支 ${res.worktree.branch}` : ""}`,
        },
      });
    }

    if (action === "handoff") {
      const targetProvider = String(input.targetProvider || "").trim();
      if (!VALID_PROVIDERS.includes(targetProvider)) {
        throw new Error("请选择有效的目标 Agent（claude / codex / antigravity）");
      }
      const sourceRead = await hostCtx.sessions.read({
        key: String(input.sourceKey || context.key || ""),
        host: context.host,
        provider: context.provider,
        sessionId: context.sessionId,
      });
      const maxChars = Number(store.read().config.handoffMaxChars) || 4000;
      const handoffPrompt = buildHandoffPrompt({
        sourceSummary: sourceRead?.summary || "",
        sourceProvider: context.provider || sourceRead?.provider || "",
        sourceCwd: context.cwd || sourceRead?.cwd || "",
        sourceKey: context.key || sourceRead?.key || "",
        note: String(input.note || ""),
        maxChars,
      });
      const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(4, 12);
      const res = await spawnOne({
        host: context.host,
        cwd: context.cwd,
        provider: targetProvider,
        prompt: handoffPrompt,
        parentKey: context.key,
        mode: "handoff",
        useWorktree: input.useWorktree,
        branchHint: `scope/handoff-${targetProvider}-${stamp}`,
      });
      const data = await listPeersData(context);
      return renderPanel(context, data, {
        data: { handoff: res },
        notice: {
          tone: "success",
          text: `已带摘要交接给 ${PROVIDER_LABELS[targetProvider]}（新会话 ${res.created.key}）${res.worktree.branch ? `，分支 ${res.worktree.branch}` : ""}`,
        },
      });
    }

    if (action === "fanout") {
      const rawTargets = Array.isArray(input.targets)
        ? input.targets
        : String(input.targets || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
      const targets = [...new Set(rawTargets)].filter((p) => VALID_PROVIDERS.includes(p));
      if (!targets.length) throw new Error("请至少选择一个目标 Agent");
      const prompt = String(input.prompt || "").trim();
      if (!prompt) throw new Error("请填写并行派发的任务提示词");
      const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(4, 12);
      const results = [];
      const errors = [];
      for (const target of targets) {
        try {
          const item = await spawnOne({
            host: context.host,
            cwd: context.cwd,
            provider: target,
            prompt,
            parentKey: context.key,
            mode: "fanout",
            useWorktree: input.useWorktree,
            branchHint: `scope/fanout-${target}-${stamp}`,
          });
          results.push(item);
        } catch (err) {
          errors.push(`${PROVIDER_LABELS[target]}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (!results.length) {
        throw new Error(`并行派发全部失败：${errors.join("；")}`);
      }
      const data = await listPeersData(context);
      return renderPanel(context, data, {
        data: { fanout: results, errors },
        notice: {
          tone: errors.length ? "warning" : "success",
          text:
            `已并行派发 ${results.length} 个 Agent（${results.map((r) => PROVIDER_LABELS[r.link.provider]).join(" / ")}）` +
            (errors.length ? `；部分失败：${errors.join("；")}` : ""),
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
        throw Object.assign(new Error("正在执行协同派发操作，请稍候"), { statusCode: 409 });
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
