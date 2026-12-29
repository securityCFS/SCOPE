import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { LOCAL_HOST } from "../lib/execution-host.js";
import { normalizeAgyProfileName } from "../lib/runtime-config.js";
import { runLocalPython } from "./local/python-probe.mjs";
import { catalogKey } from "./session-catalog/catalog.mjs";
import { shellQuote } from "./transport/ssh-command.mjs";

const SAFE_GROUP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,80}$/;
const VALID_PROVIDERS = new Set(["codex", "claude", "antigravity"]);
const MAX_GROUPS = 80;
const MAX_SESSIONS_PER_GROUP = 24;
const PROVIDER_LABELS = {
  codex: "Codex",
  claude: "Claude Code",
  antigravity: "Antigravity",
};

const SKILL_FILE_URL = new URL("../skills/scope-session-handoff/SKILL.md", import.meta.url);

const WORKSPACE_AND_SKILL_PROBE_PY = `
import base64, json, os, subprocess, sys
from pathlib import Path

cfg = json.loads(base64.urlsafe_b64decode(sys.argv[1] + "==="))
op = cfg.get("op")
home = Path.home()
skill_targets = [
    home / ".claude/skills/scope-session-handoff/SKILL.md",
    home / ".codex/skills/scope-session-handoff/SKILL.md",
    home / ".gemini/config/skills/scope-session-handoff/SKILL.md",
    home / ".gemini/skills/scope-session-handoff/SKILL.md",
    home / ".agents/skills/scope-session-handoff/SKILL.md",
]

if op == "install_skill":
    content = str(cfg.get("content") or "")
    installed = []
    for target in skill_targets:
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")
            try:
                os.chmod(target, 0o644)
            except OSError:
                pass
            installed.append(str(target))
        except OSError:
            continue
    print(json.dumps({"ok": True, "installedPaths": installed}, ensure_ascii=False))
    sys.exit(0)

if op == "write_handoff":
    gid = str(cfg.get("groupId") or "").strip()
    fname = str(cfg.get("filename") or "latest.md").strip()
    content = str(cfg.get("content") or "")
    root = (home / ".local/state/scope/handoffs").resolve()
    target_dir = (root / gid).resolve()
    if root not in target_dir.parents:
        raise ValueError("Invalid handoff group path")
    target_dir.mkdir(parents=True, exist_ok=True)
    target = (target_dir / fname).resolve()
    latest = (target_dir / "latest.md").resolve()
    if target_dir not in target.parents:
        raise ValueError("Invalid handoff filename")
    target.write_text(content, encoding="utf-8")
    latest.write_text(content, encoding="utf-8")
    for p in (target, latest):
        try:
            os.chmod(p, 0o600)
        except OSError:
            pass
    print(json.dumps({"ok": True, "path": str(target), "latestPath": str(latest)}, ensure_ascii=False))
    sys.exit(0)

cwd = str(cfg.get("cwd") or "").strip()
git_info = {"isGit": False, "branch": "", "status": [], "recentCommits": []}
if cwd and os.path.isdir(cwd):
    def run_git(args):
        try:
            p = subprocess.run(["git", "-C", cwd, *args], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=4)
            return p.stdout.strip() if p.returncode == 0 else ""
        except (OSError, subprocess.SubprocessError):
            return ""
    branch = run_git(["rev-parse", "--abbrev-ref", "HEAD"])
    if branch:
        git_info["isGit"] = True
        git_info["branch"] = branch[:120]
        st_lines = [ln for ln in run_git(["status", "--short"]).splitlines() if ln.strip()]
        git_info["status"] = st_lines[:30]
        log_lines = [ln for ln in run_git(["log", "-n", "5", "--oneline"]).splitlines() if ln.strip()]
        git_info["recentCommits"] = log_lines[:5]

installed_paths = [str(p) for p in skill_targets if p.is_file()]
print(json.dumps({
    "git": git_info,
    "skillInstalled": len(installed_paths) > 0,
    "installedSkillPaths": installed_paths,
}, ensure_ascii=False))
`.trim();

function clip(value, maxLen) {
  const s = String(value || "").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen)}\n…[已截断]`;
}

function normalizeSessionRef(raw) {
  if (!raw || typeof raw !== "object") return null;
  const provider = String(raw.provider || "").trim();
  const host = String(raw.host || "").trim();
  if (!VALID_PROVIDERS.has(provider) || !host) return null;
  const sessionId = String(raw.sessionId || "").trim().slice(0, 160);
  const key =
    String(raw.key || "").trim().slice(0, 260) ||
    (sessionId ? catalogKey(host, provider, sessionId) : "");
  if (!key && !sessionId) return null;
  const profile =
    provider === "antigravity" ? normalizeAgyProfileName(raw.profile || "") : "";
  return {
    provider,
    host,
    sessionId,
    key,
    ...(profile ? { profile } : {}),
    title: String(raw.title || "").trim().slice(0, 160),
    roleLabel: String(raw.roleLabel || "").trim().slice(0, 80),
    addedAt:
      typeof raw.addedAt === "string" && raw.addedAt
        ? raw.addedAt
        : new Date().toISOString(),
  };
}

export function normalizeTaskGroups(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const entries = [];
  for (const [id, group] of Object.entries(raw)) {
    if (!SAFE_GROUP_ID_RE.test(id) || !group || typeof group !== "object") continue;
    const host = String(group.host || "").trim();
    const cwd = String(group.cwd || "").trim();
    if (!host) continue;
    const seen = new Set();
    const sessions = [];
    for (const item of Array.isArray(group.sessions) ? group.sessions : []) {
      const normalized = normalizeSessionRef(item);
      if (!normalized) continue;
      const dedupKey = normalized.sessionId
        ? `${normalized.host}:${normalized.provider}:${normalized.sessionId}`
        : normalized.key;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      sessions.push(normalized);
    }
    if (!sessions.length) continue;
    entries.push([
      id,
      {
        id,
        title: String(group.title || "协作任务").trim().slice(0, 140),
        host,
        cwd: cwd.slice(0, 600),
        handoffPath: String(group.handoffPath || "").trim().slice(0, 600),
        createdAt:
          typeof group.createdAt === "string" && group.createdAt
            ? group.createdAt
            : new Date().toISOString(),
        updatedAt:
          typeof group.updatedAt === "string" && group.updatedAt
            ? group.updatedAt
            : new Date().toISOString(),
        sessions: sessions.slice(-MAX_SESSIONS_PER_GROUP),
      },
    ]);
  }
  entries.sort((a, b) => String(b[1].updatedAt).localeCompare(String(a[1].updatedAt)));
  return Object.fromEntries(entries.slice(0, MAX_GROUPS));
}

export function sessionMatchesRef(ref, target) {
  if (!ref || !target) return false;
  if (target.key && ref.key && target.key === ref.key) return true;
  if (
    target.host &&
    target.provider &&
    target.sessionId &&
    ref.host === target.host &&
    ref.provider === target.provider &&
    ref.sessionId === target.sessionId
  ) {
    return true;
  }
  return false;
}

export function findTaskGroupForSession(taskGroups, ref) {
  if (!taskGroups || typeof taskGroups !== "object") return null;
  for (const group of Object.values(taskGroups)) {
    if (Array.isArray(group?.sessions) && group.sessions.some((s) => sessionMatchesRef(s, ref))) {
      return group;
    }
  }
  return null;
}

export function upsertTaskGroupSession(taskGroups, { groupId, title, host, cwd, handoffPath, sessions = [] }) {
  const normalized = normalizeTaskGroups(taskGroups);
  const now = new Date().toISOString();
  const id =
    groupId && SAFE_GROUP_ID_RE.test(groupId)
      ? groupId
      : `tg-${randomUUID().slice(0, 12)}`;
  const prev = normalized[id] || {
    id,
    title: String(title || "协作任务").trim().slice(0, 140) || "协作任务",
    host,
    cwd: String(cwd || "").trim().slice(0, 600),
    handoffPath: "",
    createdAt: now,
    updatedAt: now,
    sessions: [],
  };
  const nextSessions = [...prev.sessions];
  for (const rawItem of sessions) {
    const item = normalizeSessionRef(rawItem);
    if (!item) continue;
    const idx = nextSessions.findIndex((existing) => sessionMatchesRef(existing, item));
    if (idx >= 0) {
      nextSessions[idx] = {
        ...nextSessions[idx],
        ...item,
        roleLabel: item.roleLabel || nextSessions[idx].roleLabel,
        title: item.title || nextSessions[idx].title,
        addedAt: nextSessions[idx].addedAt || item.addedAt,
      };
    } else {
      nextSessions.push(item);
    }
  }
  const updated = {
    ...prev,
    title: String(title || prev.title || "协作任务").trim().slice(0, 140),
    host: host || prev.host,
    cwd: String(cwd || prev.cwd || "").trim().slice(0, 600),
    handoffPath: String(handoffPath || prev.handoffPath || "").trim().slice(0, 600),
    updatedAt: now,
    sessions: nextSessions.slice(-MAX_SESSIONS_PER_GROUP),
  };
  return {
    group: updated,
    taskGroups: normalizeTaskGroups({ ...normalized, [id]: updated }),
  };
}

export function buildHandoffMarkdown({
  title = "",
  mode = "handoff",
  roleLabel = "",
  source = {},
  gitInfo = null,
  turns = [],
  siblingSessions = [],
  extraInstruction = "",
  maxChars = 10_000,
}) {
  const modeLabel =
    mode === "delegate"
      ? "同任务多 Agent 协同派发 (Multi-Agent Delegation)"
      : "同任务换 Session 上下文交接 (Session Handoff)";
  const lines = [
    `# SCOPE Task Handoff Capsule`,
    ``,
    `- **Task**: ${title || "当前开发任务"}`,
    `- **Mode**: ${modeLabel}`,
    ...(roleLabel ? [`- **Assigned Role**: ${roleLabel}`] : []),
    `- **Host / Workspace**: \`${source.host || ""}\` · \`${source.cwd || ""}\``,
    `- **Source Session**: ${PROVIDER_LABELS[source.provider] || source.provider || "unknown"}${source.profile ? ` (${source.profile})` : ""}${source.sessionId ? ` · \`${source.sessionId}\`` : ""}`,
    `- **Generated At**: ${new Date().toISOString()}`,
    ``,
  ];

  if (gitInfo?.isGit) {
    lines.push(`## Workspace Git Ground Truth`);
    lines.push(`- **Branch**: \`${gitInfo.branch}\``);
    if (gitInfo.recentCommits?.length) {
      lines.push(`- **Recent Commits**:`);
      for (const commit of gitInfo.recentCommits.slice(0, 5)) {
        lines.push(`  - \`${commit}\``);
      }
    }
    if (gitInfo.status?.length) {
      lines.push(`- **Working Tree Changes (${gitInfo.status.length})**:`);
      lines.push("```");
      lines.push(...gitInfo.status.slice(0, 25));
      lines.push("```");
    } else {
      lines.push(`- **Working Tree**: clean`);
    }
    lines.push(``);
  }

  if (siblingSessions.length > 0) {
    lines.push(`## Linked Task Agents`);
    for (const s of siblingSessions.slice(0, 12)) {
      const prov = PROVIDER_LABELS[s.provider] || s.provider;
      const prof = s.profile ? ` (${s.profile})` : "";
      const role = s.roleLabel ? ` · ${s.roleLabel}` : "";
      lines.push(`- **${prov}${prof}**${role}: \`${s.sessionId || s.key}\`${s.title ? ` — ${s.title}` : ""}`);
    }
    lines.push(``);
  }

  lines.push(`## Portable Conversation Context`);
  if (!turns.length) {
    lines.push(`（未读取到源会话历史文本，请直接以当前工作目录代码与 Git 状态为准。）`);
  } else {
    const budgetPerTurn = Math.max(320, Math.floor(maxChars / Math.max(1, turns.length)));
    for (const turn of turns) {
      const label = turn.role === "user" ? "User" : turn.role === "assistant" ? "Assistant" : turn.title || "Tool";
      lines.push(`### ${label}`);
      lines.push(clip(turn.text, budgetPerTurn));
      lines.push(``);
    }
  }

  lines.push(`## Next Objective / Instruction`);
  lines.push(
    String(extraInstruction || "").trim() ||
      (mode === "delegate"
        ? "请基于以上任务上下文与当前工作区真实文件状态，执行你的专项协同职责，并给出清晰、可验证的结论。"
        : "请先对照当前工作区 Git 状态与上述交接上下文核对事实，然后从当前进度无缝接力继续完成剩余工作。"),
  );
  lines.push(``);

  return clip(lines.join("\n"), maxChars + 2500);
}

export function buildHandoffPrompt({
  handoffPath = "",
  markdown = "",
  mode = "handoff",
  roleLabel = "",
  extraInstruction = "",
  skillInstalled = false,
}) {
  const header =
    mode === "delegate"
      ? `[SCOPE 同任务多 Agent 协同 · ${roleLabel || "协同 Agent"}]`
      : `[SCOPE 同任务换 Session 上下文交接 · scope-session-handoff]`;
  const protocolLines = [
    header,
    ...(skillInstalled
      ? [
          `请遵循已安装的 \`scope-session-handoff\` Skill 规范：先核对工作区真实 Git 与文件状态，再基于交接上下文执行任务。`,
        ]
      : []),
    ...(handoffPath
      ? [`完整交接上下文文件已保存至：\`${handoffPath}\`（如后续需要继续转交给其他 Agent，请同步更新该目录的 \`latest.md\`）。`]
      : []),
  ];
  const inlineSummary = clip(markdown, 8000);
  const directOrder = String(extraInstruction || "").trim();
  return [
    protocolLines.join("\n"),
    "",
    inlineSummary,
    ...(directOrder
      ? ["", "## 本轮明确指令", directOrder]
      : []),
  ].join("\n");
}

function summarizeDialogueMessages(messages, limit = 12) {
  const picked = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== "object") continue;
    const role = m.role || m.kind || "";
    const text = String(m.text || m.output || "").trim();
    if (!text) continue;
    if (role === "user" || role === "assistant") {
      picked.push({ role, text: clip(text, 1400) });
    } else if (role === "agent_interaction" && m.interactionKind === "handback") {
      picked.push({
        role: "activity",
        title: `Subagent Handback (${m.peerName || m.peerId || "subagent"})`,
        text: clip(text, 900),
      });
    }
  }
  return picked.slice(-limit);
}

export function createTaskHandoffService({
  getSnapshot,
  getManagementState,
  setManagementState,
  persistManagementState,
  notifyClients,
  runSshCommand,
  localPython = runLocalPython,
  sessionCatalog,
  cliConversations,
  findAgent,
  historicalSessions,
  sessionKey,
  localDialogue,
  DIALOGUE_PROBE,
  DIALOGUE_TIMEOUT_MS = 12_000,
  spawnSession,
  sendToSession,
  hostRuntimeConfig,
}) {
  async function runHostPy(host, payload, timeoutMs = 12_000) {
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const result =
      host === LOCAL_HOST
        ? await localPython(WORKSPACE_AND_SKILL_PROBE_PY, [encoded], timeoutMs, 1_000_000)
        : await runSshCommand(
            host,
            `python3 - ${shellQuote(encoded)}`,
            WORKSPACE_AND_SKILL_PROBE_PY,
            timeoutMs,
            1_000_000,
          );
    if (result.code !== 0) {
      throw new Error(result.stderr || "远端交接辅助探测失败");
    }
    return JSON.parse(String(result.stdout || "{}").trim());
  }

  function assertReachableHost(host) {
    const snap = getSnapshot?.() || { hosts: [] };
    const found = (snap.hosts || []).find((h) => h.alias === host);
    if (!found?.reachable) {
      throw new Error(`主机 ${host || "（未选择）"} 当前不可连接`);
    }
    return found;
  }

  async function installSkill(host) {
    assertReachableHost(host);
    const content = await readFile(SKILL_FILE_URL, "utf8");
    const res = await runHostPy(host, { op: "install_skill", content }, 15_000);
    return {
      ok: true,
      host,
      skillName: "scope-session-handoff",
      installedPaths: res.installedPaths || [],
    };
  }

  async function probeWorkspaceAndSkill(host, cwd) {
    assertReachableHost(host);
    return runHostPy(host, { op: "probe", cwd: cwd || "" }, 10_000);
  }

  async function readSourceTurns({ host, provider, sessionId, key }) {
    if (provider === "claude" || provider === "antigravity") {
      const resolvedKey =
        key && !key.startsWith("cli:")
          ? key
          : sessionId
            ? catalogKey(host, provider, sessionId)
            : key;
      if (resolvedKey && sessionCatalog?.dialogue) {
        try {
          const dlg = await sessionCatalog.dialogue(resolvedKey);
          const summarized = summarizeDialogueMessages(dlg?.messages, 12);
          if (summarized.length) return summarized;
        } catch {
          /* fall back to live cliConversations turns */
        }
      }
      const live = key ? await cliConversations?.read?.(key) : null;
      if (live?.turns?.length) {
        const items = [];
        for (const t of live.turns.slice(-6)) {
          if (t.prompt) items.push({ role: "user", text: clip(t.prompt, 1200) });
          if (t.text) items.push({ role: "assistant", text: clip(t.text, 1400) });
        }
        return items;
      }
      return [];
    }

    if (provider === "codex" && sessionId) {
      const agent =
        findAgent?.(host, sessionId) ||
        historicalSessions?.get?.(sessionKey(host, sessionId));
      if (host === LOCAL_HOST && localDialogue) {
        try {
          const dlg = await localDialogue({ host, sessionId, limit: 24 });
          const summarized = summarizeDialogueMessages(dlg?.events, 12);
          if (summarized.length) return summarized;
        } catch {
          /* fall through */
        }
      } else if (agent?.rollout?.path && DIALOGUE_PROBE && runSshCommand) {
        try {
          const raw = await runSshCommand(
            host,
            `python3 - ${shellQuote(agent.rollout.path)} '24'`,
            DIALOGUE_PROBE,
            DIALOGUE_TIMEOUT_MS,
            2_000_000,
          );
          if (raw.code === 0 && raw.stdout) {
            const parsed = JSON.parse(raw.stdout);
            const summarized = summarizeDialogueMessages(parsed?.events, 12);
            if (summarized.length) return summarized;
          }
        } catch {
          /* fall through */
        }
      }
      const fallback = [];
      for (const u of (agent?.rollout?.userMessages || []).slice(-4)) {
        if (u) fallback.push({ role: "user", text: clip(u, 1000) });
      }
      if (agent?.rollout?.lastAssistant) {
        fallback.push({ role: "assistant", text: clip(agent.rollout.lastAssistant, 1400) });
      }
      return fallback;
    }
    return [];
  }

  async function preview(body = {}) {
    const host = String(body.host || "").trim();
    const cwd = String(body.cwd || "").trim();
    const provider = String(body.provider || "").trim();
    const sessionId = String(body.sessionId || "").trim();
    const key = String(body.key || "").trim();
    const profile = String(body.profile || "").trim();
    const title = String(body.title || "").trim();
    const mode = body.mode === "delegate" ? "delegate" : "handoff";
    const roleLabel = String(body.roleLabel || "").trim();
    const extraInstruction = String(body.extraInstruction || "").trim();

    assertReachableHost(host);
    const [probe, turns] = await Promise.all([
      probeWorkspaceAndSkill(host, cwd).catch(() => ({
        git: { isGit: false, branch: "", status: [], recentCommits: [] },
        skillInstalled: false,
        installedSkillPaths: [],
      })),
      readSourceTurns({ host, provider, sessionId, key }),
    ]);

    const management = getManagementState();
    const existingGroup =
      (body.groupId && management.taskGroups?.[body.groupId]) ||
      findTaskGroupForSession(management.taskGroups, { host, provider, sessionId, key });

    const suggestedTitle =
      existingGroup?.title ||
      title ||
      (cwd ? cwd.split(/[\\/]/).filter(Boolean).at(-1) : "") ||
      "协作任务";

    const markdown = buildHandoffMarkdown({
      title: suggestedTitle,
      mode,
      roleLabel,
      source: { host, cwd, provider, sessionId, profile },
      gitInfo: probe.git,
      turns,
      siblingSessions: existingGroup?.sessions || [],
      extraInstruction,
    });

    return {
      ok: true,
      taskGroup: existingGroup || null,
      git: probe.git,
      skillInstalled: Boolean(probe.skillInstalled),
      installedSkillPaths: probe.installedSkillPaths || [],
      turnsCount: turns.length,
      suggestedTitle,
      markdown,
    };
  }

  async function dispatch(body = {}) {
    const host = String(body.host || "").trim();
    const cwd = String(body.cwd || "").trim();
    const targetProvider = String(body.targetProvider || "").trim();
    const mode = body.mode === "delegate" ? "delegate" : "handoff";
    if (!VALID_PROVIDERS.has(targetProvider)) {
      throw new Error(`不支持的目标 Agent：${targetProvider || "未指定"}`);
    }
    if (!cwd) {
      throw new Error("缺少工作目录，无法交接或派发任务");
    }
    assertReachableHost(host);

    const source = {
      host,
      cwd,
      provider: String(body.sourceProvider || "").trim(),
      sessionId: String(body.sourceSessionId || "").trim(),
      key: String(body.sourceKey || "").trim(),
      profile: String(body.sourceProfile || "").trim(),
      title: String(body.sourceTitle || "").trim(),
    };
    const roleLabel =
      String(body.roleLabel || "").trim().slice(0, 80) ||
      (mode === "delegate" ? "协同 Agent" : "接力 Session");
    const extraInstruction = String(body.extraInstruction || "").trim();
    const management = getManagementState();
    const existingGroup =
      (body.groupId && management.taskGroups?.[body.groupId]) ||
      (source.provider
        ? findTaskGroupForSession(management.taskGroups, source)
        : null);
    const groupId = existingGroup?.id || `tg-${randomUUID().slice(0, 12)}`;
    const taskTitle =
      String(body.taskTitle || existingGroup?.title || source.title || "").trim().slice(0, 140) ||
      "协作任务";

    let skillInstalled = Boolean(body.skillInstalled);
    if (body.installSkill === true) {
      const installed = await installSkill(host);
      skillInstalled = (installed.installedPaths || []).length > 0;
    }

    let markdown = String(body.markdown || "").trim();
    if (!markdown) {
      const prev = await preview({
        host,
        cwd,
        provider: source.provider,
        sessionId: source.sessionId,
        key: source.key,
        profile: source.profile,
        title: taskTitle,
        mode,
        roleLabel,
        extraInstruction,
        groupId,
      });
      markdown = prev.markdown;
      skillInstalled = skillInstalled || prev.skillInstalled;
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const written = await runHostPy(
      host,
      {
        op: "write_handoff",
        groupId,
        filename: `${stamp}-${targetProvider}.md`,
        content: markdown,
      },
      12_000,
    );
    const handoffPath = written.path || written.latestPath || "";

    const prompt = buildHandoffPrompt({
      handoffPath,
      markdown,
      mode,
      roleLabel,
      extraInstruction,
      skillInstalled,
    });

    const targetAgyProfile =
      targetProvider === "antigravity"
        ? body.targetAgyProfile !== undefined
          ? normalizeAgyProfileName(body.targetAgyProfile)
          : String(hostRuntimeConfig?.(host)?.defaultAgyProfile || "")
        : "";
    const targetCodexProfile =
      targetProvider === "codex" && typeof body.targetCodexProfile === "string"
        ? body.targetCodexProfile.trim().slice(0, 64)
        : "";
    const recordedTargetProfile =
      targetProvider === "antigravity"
        ? targetAgyProfile
        : targetProvider === "codex"
          ? targetCodexProfile === "__host_default__"
            ? "default"
            : targetCodexProfile
          : "";

    const spawned = await spawnSession({
      host,
      provider: targetProvider,
      cwd,
      prompt,
      model: String(body.model || "").trim(),
      effort: String(body.effort || "").trim(),
      permissionMode: String(body.permissionMode || "").trim(),
      ...(targetProvider === "antigravity" ? { agyProfile: targetAgyProfile } : {}),
      ...(targetProvider === "codex" && targetCodexProfile
        ? { codexProfile: targetCodexProfile }
        : {}),
    });

    const sessionsToRecord = [];
    if (VALID_PROVIDERS.has(source.provider) && (source.sessionId || source.key)) {
      sessionsToRecord.push({
        provider: source.provider,
        host,
        sessionId: source.sessionId,
        key: source.key || catalogKey(host, source.provider, source.sessionId),
        profile: source.profile,
        title: source.title || taskTitle,
        roleLabel: existingGroup ? "" : "来源会话",
      });
    }
    sessionsToRecord.push({
      provider: targetProvider,
      host,
      sessionId: spawned.sessionId || "",
      key: spawned.key,
      profile: recordedTargetProfile,
      title: `${roleLabel} · ${taskTitle}`.slice(0, 140),
      roleLabel,
    });

    const latestManagement = getManagementState();
    const { group, taskGroups } = upsertTaskGroupSession(latestManagement.taskGroups, {
      groupId,
      title: taskTitle,
      host,
      cwd,
      handoffPath,
      sessions: sessionsToRecord,
    });
    setManagementState({ ...latestManagement, taskGroups });
    await persistManagementState();
    notifyClients?.();

    return {
      ok: true,
      taskGroup: group,
      target: {
        ...spawned,
        profile: recordedTargetProfile,
        roleLabel,
      },
      handoffPath,
      skillInstalled,
    };
  }

  async function linkSession(body = {}) {
    const action = body.action === "unlink" ? "unlink" : "link";
    const management = getManagementState();
    const normalized = normalizeTaskGroups(management.taskGroups);

    if (action === "unlink") {
      const group = normalized[body.groupId];
      if (!group) throw new Error("未找到对应的任务组");
      const target = {
        host: String(body.host || group.host || ""),
        provider: String(body.provider || ""),
        sessionId: String(body.sessionId || ""),
        key: String(body.key || ""),
      };
      const remaining = group.sessions.filter((item) => !sessionMatchesRef(item, target));
      const nextGroups = { ...normalized };
      if (remaining.length === 0) {
        delete nextGroups[group.id];
      } else {
        nextGroups[group.id] = {
          ...group,
          sessions: remaining,
          updatedAt: new Date().toISOString(),
        };
      }
      setManagementState({ ...management, taskGroups: normalizeTaskGroups(nextGroups) });
      await persistManagementState();
      notifyClients?.();
      return { ok: true, taskGroup: nextGroups[group.id] || null };
    }

    const host = String(body.host || "").trim();
    const cwd = String(body.cwd || "").trim();
    const sessions = Array.isArray(body.sessions) ? body.sessions : [body.session].filter(Boolean);
    if (!host || !sessions.length) {
      throw new Error("请提供主机与至少一个待关联会话");
    }
    const { group, taskGroups } = upsertTaskGroupSession(normalized, {
      groupId: body.groupId,
      title: body.title,
      host,
      cwd,
      sessions,
    });
    setManagementState({ ...management, taskGroups });
    await persistManagementState();
    notifyClients?.();
    return { ok: true, taskGroup: group };
  }

  async function messageSibling(body = {}) {
    const prompt = String(body.prompt || "").trim();
    if (!prompt) throw new Error("请输入要发送给关联 Agent 的指令");
    return sendToSession({
      key: String(body.key || ""),
      host: String(body.host || ""),
      provider: String(body.provider || ""),
      sessionId: String(body.sessionId || ""),
      cwd: String(body.cwd || ""),
      agyProfile: String(body.profile || ""),
      deliveryMode: String(body.deliveryMode || "auto"),
      prompt,
    });
  }

  function listGroups({ host = "", cwd = "" } = {}) {
    const groups = Object.values(normalizeTaskGroups(getManagementState()?.taskGroups));
    return groups.filter((g) => {
      if (host && g.host !== host) return false;
      if (cwd && g.cwd && g.cwd !== cwd) return false;
      return true;
    });
  }

  return {
    installSkill,
    preview,
    dispatch,
    linkSession,
    messageSibling,
    listGroups,
  };
}
