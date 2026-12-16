// SCOPE plugin (protocol v2) bridging xmaild (scope-mail daemon) into SCOPE.
//
// - Read-only inbox access through xmaild's loopback API.
// - When `dispatch` is on and xmaild runs with runner = "scope", pending agent tasks are
//   claimed, spawned as SCOPE sessions via ctx.host.sessions.spawn, polled until the
//   session settles, and the final assistant text is handed back to xmaild, which emails
//   it to the owner.

import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const ACTIVE = new Set(["launching", "running", "waiting_permission", "stopping", "finishing"]);
const TERMINAL = new Set(["completed", "failed", "stopped", "error", "cancelled"]);
const BRIDGE_MESSAGE_CAP = 1200; // bridge-services.mjs truncates each summary message
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function expandHome(p) {
  return p === "~" ? os.homedir() : p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

// Extract the final assistant reply from a bridge session summary
// ("[User]\n...\n\n[Assistant]\n..." blocks, codex uses "[Latest Assistant]").
export function lastAssistantReply(summary) {
  const blocks = String(summary || "")
    .split(/\n\n(?=\[(?:User|Assistant|Error|Latest User|Latest Assistant)\]\n)/)
    .map((block) => {
      const m = /^\[(User|Assistant|Error|Latest User|Latest Assistant)\]\n([\s\S]*)$/.exec(block.trim());
      return m ? { role: m[1].replace("Latest ", "").toLowerCase(), text: m[2].trim() } : null;
    })
    .filter(Boolean);
  const last = blocks.at(-1);
  if (!last) return null;
  if (last.role === "error") return { error: last.text };
  if (last.role !== "assistant" || !last.text) return null;
  return { text: last.text, truncated: last.text.length >= BRIDGE_MESSAGE_CAP - 1 };
}

export function apply(ctx) {
  const cfg = ctx.config;
  const apiUrl = String(cfg.apiUrl || "http://127.0.0.1:8026").replace(/\/+$/, "");
  if (!LOOPBACK.has(new URL(apiUrl).hostname)) throw new Error("apiUrl 必须是回环地址");
  const tokenFile = expandHome(String(cfg.tokenFile || "~/.config/scope-mail/api-token"));
  const dispatchEnabled = cfg.dispatch === "true";
  const provider = cfg.provider || "claude";
  const host = String(cfg.host || "@local").trim();
  const cwdSetting = String(cfg.cwd || "~/mail-agent/workspace").trim();
  const cwd = host === "@local" ? expandHome(cwdSetting) : cwdSetting;
  const permissionMode = cfg.permissionMode === "plan" ? "plan" : "default";
  const pollMs = clampNumber(cfg.pollSeconds, 20, 5, 600) * 1000;
  const timeoutMs = clampNumber(cfg.timeoutMinutes, 60, 1, 1440) * 60_000;

  if (dispatchEnabled && typeof ctx.host?.sessions?.spawn !== "function") {
    throw new Error("派发需要协议 v2 的 sessions:spawn 能力");
  }
  if (dispatchEnabled && provider === "codex" && cfg.allowCodex !== "true") {
    throw new Error("Codex 会话不受只读约束；如确需使用请先勾选“允许派发给 Codex”");
  }

  let token = "";
  let disposed = false;
  let ticking = false;
  const state = { lastTickAt: null, lastError: "", dispatched: 0, completed: 0 };
  const startedAt = new Map(); // taskId -> ms timestamp (best effort, survives only this mount)

  async function api(method, pathname, body) {
    if (!token) token = (await readFile(tokenFile, "utf8")).trim();
    const response = await fetch(apiUrl + pathname, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) token = ""; // re-read the token file next time
    if (!response.ok) {
      throw Object.assign(new Error(data.error || `xmaild HTTP ${response.status}`), { status: response.status });
    }
    return data;
  }

  const complete = (taskId, ok, replyText, note = "") =>
    api("POST", `/v1/tasks/${taskId}/complete`, { ok, reply_text: replyText, note });

  async function dispatchPending() {
    const { runner, tasks } = await api("GET", "/v1/tasks?status=pending&limit=5");
    if (runner !== "scope") return [{ skipped: `xmaild runner = ${runner}` }];
    const results = [];
    for (const task of tasks) {
      if (disposed) break;
      let claim;
      try {
        claim = await api("POST", `/v1/tasks/${task.id}/claim`, { claimant: "scope" });
      } catch (error) {
        if (error.status === 409) continue; // someone else got it
        throw error;
      }
      try {
        const created = await ctx.host.sessions.spawn({
          host,
          provider,
          cwd,
          prompt: claim.prompt,
          model: cfg.model || "",
          permissionMode: provider === "codex" ? "" : permissionMode,
        });
        await api("POST", `/v1/tasks/${task.id}/session`, { session_ref: created.key, provider });
        startedAt.set(task.id, Date.now());
        state.dispatched++;
        results.push({ task: task.id, session: created.key, provider, host });
      } catch (error) {
        await complete(task.id, false, "", `SCOPE 未能创建会话：${error.message}`).catch(() => {});
        results.push({ task: task.id, error: error.message });
      }
    }
    return results;
  }

  async function collectFinished() {
    const { tasks } = await api("GET", "/v1/tasks?status=claimed&limit=50");
    const results = [];
    for (const task of tasks) {
      if (disposed) break;
      if (task.claimant !== "scope") continue;
      const since = startedAt.get(task.id) ?? (Date.parse(task.updated_at) || Date.now());
      const age = Date.now() - since;
      if (!task.session_ref) {
        if (age > 5 * 60_000) {
          await complete(task.id, false, "", "SCOPE 会话未能启动（可能 Bridge 在派发中途重启）");
          results.push({ task: task.id, status: "failed", reason: "no session" });
        }
        continue;
      }
      const session = await ctx.host.sessions.read({ key: task.session_ref }).catch(() => null);
      const status = session?.status || "";
      const reply = session ? lastAssistantReply(session.summary) : null;
      const settled = TERMINAL.has(status) || (!ACTIVE.has(status) && Boolean(reply?.text));
      if (!settled) {
        if (age > timeoutMs) {
          await complete(task.id, false, reply?.text || "",
            `等待超过 ${Math.round(timeoutMs / 60_000)} 分钟（会话状态：${status || "未知"}），会话仍保留在 SCOPE 中。`);
          results.push({ task: task.id, status: "timeout" });
        }
        continue;
      }
      if (reply?.text && status !== "failed" && status !== "error") {
        const text = reply.truncated
          ? `${reply.text}\n\n[回复较长已被截断，完整内容请在 SCOPE 会话中查看]`
          : reply.text;
        await complete(task.id, true, text);
        state.completed++;
        results.push({ task: task.id, status: "replied" });
      } else {
        await complete(task.id, false, "", reply?.error || `会话结束但没有可用回复（状态：${status || "未知"}）`);
        results.push({ task: task.id, status: "failed" });
      }
      startedAt.delete(task.id);
    }
    return results;
  }

  async function tick() {
    if (ticking || disposed) return { busy: true };
    ticking = true;
    try {
      const collected = await collectFinished();
      const dispatched = dispatchEnabled ? await dispatchPending() : [];
      state.lastTickAt = new Date().toISOString();
      state.lastError = "";
      return { collected, dispatched };
    } catch (error) {
      state.lastError = error.message;
      throw error;
    } finally {
      ticking = false;
    }
  }

  if (dispatchEnabled) {
    const timer = setInterval(() => void tick().catch(() => {}), pollMs);
    timer.unref?.();
    ctx.onDispose(() => {
      disposed = true;
      clearInterval(timer);
    });
  } else {
    ctx.onDispose(() => {
      disposed = true;
    });
  }

  ctx.action("health", async () => ({
    plugin: {
      dispatch: dispatchEnabled,
      provider,
      host,
      cwd,
      permissionMode,
      pollSeconds: pollMs / 1000,
      ...state,
    },
    xmaild: await api("GET", "/v1/health"),
  }));

  ctx.action("inbox", async (input) => {
    const limit = clampNumber(input?.limit, 20, 1, 100);
    const q = encodeURIComponent(String(input?.q || "").slice(0, 200));
    const { messages } = await api("GET", `/v1/messages?limit=${limit}&q=${q}`);
    return messages.map((m) => ({
      id: m.id,
      direction: m.direction,
      received: m.received_at,
      from: m.msg_from,
      to: m.envelope_to,
      subject: m.subject,
      trusted: m.trusted,
      snippet: m.snippet,
    }));
  });

  ctx.action("read", async (input) => {
    const id = String(input?.id || "");
    if (!/^[\w-]{6,64}$/.test(id)) throw new Error("请提供邮件 id");
    return api("GET", `/v1/messages/${id}`);
  });

  ctx.action("tasks", async () => api("GET", "/v1/tasks?limit=50"));

  ctx.action("approve", async (input) => {
    const id = String(input?.task || "");
    if (!/^t[\w-]{6,64}$/.test(id)) throw new Error("请提供任务 id");
    return api("POST", `/v1/tasks/${id}/approve`, {});
  });

  ctx.action("send", async (input) => {
    const subject = String(input?.subject || "").trim();
    const text = String(input?.text || "").trim();
    const to = String(input?.to || "").trim();
    if (!subject) throw new Error("请提供邮件主题 subject");
    if (!text) throw new Error("请提供邮件正文 text");
    return api("POST", "/v1/send", { ...(to ? { to } : {}), subject, text });
  });

  ctx.action("dispatch-now", async () => tick());
}
