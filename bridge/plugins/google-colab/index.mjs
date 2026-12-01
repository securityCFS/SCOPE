import path from "node:path";
import { LOCAL_HOST } from "../../../lib/execution-host.js";
import { shellQuote } from "../../transport/ssh-command.mjs";
import { PluginConfigStore } from "../config-store.mjs";
import { createPluginHostContext } from "../host-services.mjs";
import { manifest } from "./manifest.mjs";

const SAFE_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_BINARY_RE = /^[a-zA-Z0-9._/~:-]{1,200}$/;
const SAFE_SESSION_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const MARK_BIN = "===SCOPE_COLAB_BIN===";
const MARK_VER = "===SCOPE_COLAB_VERSION===";
const MARK_USAGE = "===SCOPE_COLAB_USAGE===";
const MARK_SESSIONS = "===SCOPE_COLAB_SESSIONS===";
const MARK_STATUS = "===SCOPE_COLAB_STATUS===";
const MARK_END = "===SCOPE_COLAB_END===";

function stripAnsi(raw) {
  return String(raw || "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function sanitizeBinaryPath(raw) {
  const value = String(raw || "colab").trim() || "colab";
  if (!SAFE_BINARY_RE.test(value) || value.includes("..")) {
    throw new Error("colab 命令路径格式无效（不能包含空格、引号、.. 或控制字符）");
  }
  return value;
}

function normalizeRefreshIntervalSec(raw) {
  const text = String(raw ?? "120").trim();
  if (text === "" || text === "0") return 0;
  const num = Number(text);
  if (!Number.isFinite(num) || num < 0 || num > 3600) {
    throw new Error("后台刷新间隔须为 0 或 30–3600 之间的秒数");
  }
  if (num > 0 && num < 30) {
    throw new Error("后台刷新间隔不能小于 30 秒（填 0 可关闭后台轮询）");
  }
  return Math.round(num);
}

function resolveTargetHost(config) {
  const host = String(config?.host || "").trim();
  return host || LOCAL_HOST;
}

export function detectColabAuthIssue(text) {
  const blob = stripAnsi(text);
  return /401|403|unauthorized|forbidden|sign[\s-]?in|accounts\.google\.com|RefreshError|reauthenticate|invalid_grant|expired|oauth.*error|Please open the following URL/i.test(
    blob,
  );
}

export function parseColabVersion(raw) {
  const clean = stripAnsi(raw).trim();
  const match = clean.match(/Version:\s*([^\r\n]+)/i);
  if (match) return match[1].trim();
  const bare = clean.match(/\b(\d+\.\d+\.\d+(?:[-+.\w]+)?)\b/);
  return bare ? bare[1] : "";
}

export function parseColabUsage(raw) {
  const clean = stripAnsi(raw);
  const balanceMatch = clean.match(
    /Current balance:\s*([0-9,]+(?:\.[0-9]+)?)\s*compute\s+units?/i,
  );
  const rateMatch = clean.match(/Usage rate:\s*([0-9,]+(?:\.[0-9]+)?)\s*\/\s*hr/i);
  const assignMatch = clean.match(/Active assignments:\s*([0-9,]+)/i);
  const balance = balanceMatch ? Number(balanceMatch[1].replace(/,/g, "")) : null;
  const rateHourly = rateMatch ? Number(rateMatch[1].replace(/,/g, "")) : null;
  const activeAssignments = assignMatch
    ? Number(assignMatch[1].replace(/,/g, ""))
    : null;
  const parsed =
    Number.isFinite(balance) ||
    Number.isFinite(rateHourly) ||
    Number.isFinite(activeAssignments);
  return {
    parsed,
    balance: Number.isFinite(balance) ? balance : null,
    rateHourly: Number.isFinite(rateHourly) ? rateHourly : null,
    activeAssignments: Number.isFinite(activeAssignments) ? activeAssignments : null,
    raw: clean.trim(),
  };
}

function parseSessionLine(line) {
  const m = line.match(/^\[([^\]]+)\]\s+(\S+)\s*\|\s*(.+)$/);
  if (!m) return null;
  const [, name, endpoint, rest] = m;
  const fields = {};
  for (const part of rest.split("|")) {
    const idx = part.indexOf(":");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim().toLowerCase();
    const val = part.slice(idx + 1).trim();
    if (key) fields[key] = val;
  }
  return {
    name: name.trim(),
    endpoint: endpoint.trim(),
    hardware: fields.hardware || "",
    shape: fields.shape || "",
    variant: fields.variant || "",
    status: fields.status || "",
    lastExecution: "",
  };
}

export function parseColabSessions(raw) {
  const clean = stripAnsi(raw);
  const sessions = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /No active sessions/i.test(line)) continue;
    const item = parseSessionLine(line);
    if (item) sessions.push(item);
  }
  return sessions;
}

export function parseColabStatus(raw) {
  const clean = stripAnsi(raw);
  const statuses = [];
  let current = null;
  for (const rawLine of clean.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /No active sessions|No sessions/i.test(trimmed)) continue;
    const parsed = parseSessionLine(trimmed);
    if (parsed) {
      current = parsed;
      statuses.push(parsed);
      continue;
    }
    if (current && /^Last Execution:/i.test(trimmed)) {
      current.lastExecution = trimmed.replace(/^Last Execution:\s*/i, "").trim();
    }
  }
  return statuses;
}

export function mergeColabSessions(serverSessions = [], statusSessions = []) {
  const byEndpoint = new Map();
  const byName = new Map();
  const merged = [];
  for (const s of serverSessions) {
    const copy = { ...s };
    merged.push(copy);
    if (copy.endpoint) byEndpoint.set(copy.endpoint, copy);
    if (copy.name && copy.name !== "?") byName.set(copy.name, copy);
  }
  for (const st of statusSessions) {
    const existing =
      (st.endpoint && byEndpoint.get(st.endpoint)) ||
      (st.name && st.name !== "?" && byName.get(st.name)) ||
      null;
    if (existing) {
      if (st.status) existing.status = st.status;
      if (st.lastExecution) existing.lastExecution = st.lastExecution;
      if (st.name && st.name !== "?" && existing.name === "?") existing.name = st.name;
    } else {
      merged.push({ ...st });
    }
  }
  return merged;
}

function extractMarkedSection(output, startMark, endMark) {
  const text = String(output || "");
  const s = text.indexOf(startMark);
  if (s < 0) return "";
  const after = s + startMark.length;
  const e = endMark ? text.indexOf(endMark, after) : -1;
  return (e >= 0 ? text.slice(after, e) : text.slice(after)).trim();
}

function buildProbeShellCommand(binaryPath) {
  const binExpr =
    binaryPath.startsWith("~/")
      ? `"$HOME/${binaryPath.slice(2)}"`
      : shellQuote(binaryPath);
  return [
    'export PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:$PATH"',
    "export CLICOLOR=0 NO_COLOR=1 COLUMNS=200",
    `BIN_PATH=${binExpr}`,
    'case "$BIN_PATH" in */*) RESOLVED="$BIN_PATH" ;; *) RESOLVED=$(command -v "$BIN_PATH" 2>/dev/null || true) ;; esac',
    `printf '%s\\n' '${MARK_BIN}'`,
    'printf \'%s\\n\' "$RESOLVED"',
    'if [ -z "$RESOLVED" ] || [ ! -x "$RESOLVED" ]; then exit 127; fi',
    `printf '%s\\n' '${MARK_VER}'`,
    '"$RESOLVED" version </dev/null 2>&1 || true',
    `printf '%s\\n' '${MARK_USAGE}'`,
    '"$RESOLVED" usage </dev/null 2>&1; USAGE_RC=$?',
    `printf '\\nUSAGE_RC=%s\\n' "$USAGE_RC"`,
    `printf '%s\\n' '${MARK_SESSIONS}'`,
    '"$RESOLVED" sessions </dev/null 2>&1 || true',
    `printf '%s\\n' '${MARK_STATUS}'`,
    '"$RESOLVED" status </dev/null 2>&1 || true',
    `printf '%s\\n' '${MARK_END}'`,
  ].join("\n");
}

function buildStopShellCommand(binaryPath, sessionName) {
  const binExpr =
    binaryPath.startsWith("~/")
      ? `"$HOME/${binaryPath.slice(2)}"`
      : shellQuote(binaryPath);
  return [
    'export PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:$PATH"',
    "export CLICOLOR=0 NO_COLOR=1",
    `BIN_PATH=${binExpr}`,
    'case "$BIN_PATH" in */*) RESOLVED="$BIN_PATH" ;; *) RESOLVED=$(command -v "$BIN_PATH" 2>/dev/null || true) ;; esac',
    'if [ -z "$RESOLVED" ] || [ ! -x "$RESOLVED" ]; then echo "colab CLI 未找到" >&2; exit 127; fi',
    `"$RESOLVED" stop -s ${shellQuote(sessionName)} </dev/null 2>&1`,
  ].join("\n");
}

function formatCuShort(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  if (value >= 1000) return `${value.toFixed(1)} CU`;
  if (value >= 100) return `${value.toFixed(1)} CU`;
  return `${value.toFixed(2)} CU`;
}

function formatCuFull(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} compute units`;
}

function formatRemainingHours(balance, rateHourly) {
  if (
    typeof balance !== "number" ||
    typeof rateHourly !== "number" ||
    !Number.isFinite(balance) ||
    !Number.isFinite(rateHourly) ||
    rateHourly <= 0
  ) {
    return "";
  }
  const hours = balance / rateHourly;
  if (hours >= 48) return `约 ${(hours / 24).toFixed(1)} 天 (${hours.toFixed(1)} 小时)`;
  return `约 ${hours.toFixed(1)} 小时`;
}

export function buildColabTopbarBadge(snapshot, { busy = false } = {}) {
  if (!snapshot) {
    return busy ? { text: "探测中", tone: "neutral" } : null;
  }
  if (snapshot.authRequired) {
    return { text: "需重登", tone: "warning" };
  }
  if (snapshot.error && snapshot.usage?.balance === null) {
    return { text: "异常", tone: "warning" };
  }
  const balance = snapshot.usage?.balance;
  if (typeof balance !== "number" || !Number.isFinite(balance)) {
    return busy ? { text: "探测中", tone: "neutral" } : null;
  }
  const cuText = formatCuShort(balance);
  const activeCount = Math.max(
    Number(snapshot.usage?.activeAssignments || 0),
    Array.isArray(snapshot.sessions) ? snapshot.sessions.length : 0,
  );
  let text = cuText;
  if (activeCount > 0) {
    const hwList = (snapshot.sessions || [])
      .map((s) => s.hardware)
      .filter((hw) => hw && hw !== "CPU");
    const suffix =
      activeCount === 1 && hwList[0] ? `1×${hwList[0]}` : `${activeCount} 活跃`;
    text = `${cuText} · ${suffix}`;
  }
  const tone =
    balance < 10
      ? "danger"
      : balance < 50
        ? "warning"
        : activeCount > 0
          ? "accent"
          : "success";
  return { text, tone };
}

export function buildColabPanelPayload(snapshot, config = {}, { notice = null } = {}) {
  const host = snapshot?.host || resolveTargetHost(config);
  const usage = snapshot?.usage || {
    parsed: false,
    balance: null,
    rateHourly: null,
    activeAssignments: null,
    raw: "",
  };
  const sessions = Array.isArray(snapshot?.sessions) ? snapshot.sessions : [];
  const activeCount = Math.max(
    Number(usage.activeAssignments || 0),
    sessions.length,
  );
  const balance = usage.balance;
  const rate = usage.rateHourly;
  const balanceTone =
    balance === null
      ? "neutral"
      : balance < 10
        ? "danger"
        : balance < 50
          ? "warning"
          : "success";
  const rateTone =
    rate === null ? "neutral" : rate > 0 ? "accent" : "neutral";
  const activeTone = activeCount > 0 ? "accent" : "neutral";

  const badges = [];
  if (balance !== null) {
    badges.push({ label: `余额 ${formatCuShort(balance)}`, tone: balanceTone });
  }
  if (rate !== null) {
    badges.push({ label: `消耗 ${rate.toFixed(2)} CU/hr`, tone: rateTone });
  }
  badges.push({
    label: activeCount > 0 ? `活跃实例 ${activeCount}` : "活跃实例 0",
    tone: activeTone,
  });
  if (snapshot?.version) {
    badges.push({ label: `CLI v${snapshot.version}`, tone: "neutral" });
  }
  badges.push({
    label: host === LOCAL_HOST ? "本机 (@local)" : `主机 ${host}`,
    tone: "neutral",
  });

  let effectiveNotice = notice;
  if (!effectiveNotice && snapshot?.authRequired) {
    effectiveNotice = {
      tone: "warning",
      text: `Colab CLI 认证已失效或未登录，请登录主机 ${host} 的终端执行 \`colab sessions\` 完成授权后刷新。`,
    };
  } else if (!effectiveNotice && snapshot?.error) {
    effectiveNotice = {
      tone: "error",
      text: snapshot.error,
    };
  }

  const remainingText = formatRemainingHours(balance, rate);
  const scannedLabel = snapshot?.scannedAt
    ? new Date(snapshot.scannedAt).toLocaleString("zh-CN", { hour12: false })
    : "尚未刷新";

  const creditItems = [
    {
      id: "colab-balance",
      title: "剩余 Compute Units (Credit)",
      subtitle: balance !== null ? formatCuFull(balance) : "暂无数据",
      badge: balance !== null ? formatCuShort(balance) : "未读取",
      badgeTone: balanceTone,
      meta: remainingText
        ? `按当前速率预计可用：${remainingText}`
        : rate === 0
          ? "当前无计费消耗，余额静止"
          : `最近刷新：${scannedLabel}`,
      actions: [
        {
          id: "refresh",
          label: "立即刷新",
          tone: "accent",
        },
      ],
    },
    {
      id: "colab-rate",
      title: "实时消耗速率与计费状态",
      subtitle:
        rate !== null
          ? `${rate.toFixed(2)} compute units / hr · 活跃计费实例 ${usage.activeAssignments ?? activeCount}`
          : "暂无消耗速率数据",
      badge: rate !== null && rate > 0 ? "计费中" : "空闲",
      badgeTone: rate !== null && rate > 0 ? "warning" : "success",
      meta: `上次更新：${scannedLabel}`,
    },
  ];

  const sessionItems = sessions.map((s, idx) => {
    const isBusy = /^BUSY/i.test(s.status || "");
    const hwLabel = [s.hardware || "CPU", s.shape, s.variant]
      .filter(Boolean)
      .join(" · ");
    const canStop = Boolean(s.name && s.name !== "?" && SAFE_SESSION_RE.test(s.name));
    return {
      id: `colab-session-${s.endpoint || s.name || idx}`,
      title: s.name && s.name !== "?" ? `${s.name} · ${s.hardware || "CPU"}` : `${s.hardware || "Runtime"} (${s.endpoint})`,
      subtitle: hwLabel,
      badge: s.status || "RUNNING",
      badgeTone: isBusy ? "warning" : "accent",
      meta: [
        s.endpoint ? `Endpoint: ${s.endpoint}` : "",
        s.lastExecution ? `最近执行: ${s.lastExecution}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
      actions: canStop
        ? [
            {
              id: "stop-session",
              label: "停止释放",
              tone: "danger",
              confirm: `确认停止并释放 Colab 实例 "${s.name}"（${s.hardware || "CPU"}）？释放后将停止计费，未保存到 Drive/本地的临时文件会丢失。`,
              input: { sessionName: s.name },
            },
          ]
        : [],
    };
  });

  const envItems = [
    {
      id: "colab-host-env",
      title: host === LOCAL_HOST ? "运行主机：本机 (@local)" : `运行主机：${host}`,
      subtitle: snapshot?.binaryPath
        ? `CLI 路径：${snapshot.binaryPath}${snapshot.version ? ` (v${snapshot.version})` : ""}`
        : `目标命令：${config.binaryPath || "colab"}`,
      badge: snapshot?.error ? "异常" : snapshot?.authRequired ? "需登录" : "已就绪",
      badgeTone: snapshot?.error || snapshot?.authRequired ? "warning" : "success",
      meta:
        Number(config.refreshIntervalSec || 0) > 0
          ? `后台自动刷新：每 ${config.refreshIntervalSec} 秒`
          : "后台自动刷新：已关闭（仅手动刷新）",
      ...(usage.raw ? { code: usage.raw } : {}),
    },
  ];

  return {
    resultType: "panel/v1",
    summary: `Google Colab · ${host === LOCAL_HOST ? "本机" : host}${snapshot?.version ? ` · CLI v${snapshot.version}` : ""}`,
    badges,
    ...(effectiveNotice ? { notice: effectiveNotice } : {}),
    sections: [
      {
        title: "Compute Units 额度与消耗",
        items: creditItems,
      },
      {
        title: `活跃 Colab 实例（${activeCount}）`,
        emptyText: "当前没有正在运行或计费的 Colab GPU/TPU/CPU 实例。",
        items: sessionItems,
      },
      {
        title: "主机与 CLI 配置",
        items: envItems,
      },
    ],
    data: {
      host,
      version: snapshot?.version || "",
      binaryPath: snapshot?.binaryPath || "",
      scannedAt: snapshot?.scannedAt || null,
      authRequired: Boolean(snapshot?.authRequired),
      error: snapshot?.error || null,
      usage,
      sessions,
    },
  };
}

export function createGoogleColabPlugin({ stateDirectory, hostServices, notify }) {
  const store = new PluginConfigStore({
    filename: path.join(stateDirectory, "plugins", `${manifest.id}.json`),
    migrate: () => ({
      enabled: false,
      config: {
        host: LOCAL_HOST,
        binaryPath: "colab",
        refreshIntervalSec: "120",
      },
    }),
    validate(value) {
      if (
        typeof value.enabled !== "boolean" ||
        !value.config ||
        Array.isArray(value.config) ||
        typeof value.config !== "object"
      ) {
        throw new Error("无效的 Google Colab 插件设置");
      }
      const allowed = new Set(["host", "binaryPath", "refreshIntervalSec"]);
      if (Object.keys(value.config).some((k) => !allowed.has(k))) {
        throw new Error("未知的 Google Colab 插件设置");
      }
      const host = String(value.config.host || "").trim();
      if (host && host !== LOCAL_HOST && !SAFE_HOST_RE.test(host)) {
        throw new Error("无效的目标 SSH 主机别名");
      }
      const binaryPath = sanitizeBinaryPath(value.config.binaryPath);
      const refreshIntervalSec = String(
        normalizeRefreshIntervalSec(value.config.refreshIntervalSec),
      );
      return {
        enabled: value.enabled,
        config: {
          host: host || LOCAL_HOST,
          binaryPath,
          refreshIntervalSec,
        },
      };
    },
  });

  let alive = false;
  let started = false;
  let probing = false;
  let inflightProbe = null;
  let latestSnapshot = null;
  let initialTimer = null;
  let intervalTimer = null;

  const host = createPluginHostContext(manifest, hostServices, {
    isAlive: () => alive && store.read().enabled,
  });

  function clearTimers() {
    if (initialTimer) clearTimeout(initialTimer);
    if (intervalTimer) clearInterval(intervalTimer);
    initialTimer = null;
    intervalTimer = null;
  }

  function emitLiveUpdates(notice = null) {
    if (!alive || !store.read().enabled || !host.events) return;
    const cfg = store.read().config;
    const panel = buildColabPanelPayload(latestSnapshot, cfg, { notice });
    const badge = buildColabTopbarBadge(latestSnapshot, { busy: probing });
    host.events.publishPanel(panel);
    if (badge) {
      host.events.publish("badge", badge);
    }
  }

  async function probe(force = false) {
    if (inflightProbe) return inflightProbe;
    const stored = store.read();
    const cfg = stored.config;
    const targetHost = resolveTargetHost(cfg);
    if (
      !force &&
      latestSnapshot &&
      latestSnapshot.host === targetHost &&
      latestSnapshot.scannedAt &&
      Date.now() - Date.parse(latestSnapshot.scannedAt) < 15_000
    ) {
      return latestSnapshot;
    }

    const task = (async () => {
      probing = true;
      const scannedAt = new Date().toISOString();
      try {
        const knownHosts = host.hosts?.list?.() || [];
        const matchedHost = knownHosts.find((h) => h.alias === targetHost);
        if (knownHosts.length > 0 && matchedHost && !matchedHost.reachable) {
          latestSnapshot = {
            host: targetHost,
            binaryPath: "",
            version: "",
            scannedAt,
            authRequired: false,
            error: `目标主机 ${targetHost} 当前离线或不可连接`,
            usage: { parsed: false, balance: null, rateHourly: null, activeAssignments: null, raw: "" },
            sessions: [],
          };
          return latestSnapshot;
        }

        if (targetHost === LOCAL_HOST && process.platform === "win32") {
          latestSnapshot = {
            host: targetHost,
            binaryPath: "",
            version: "",
            scannedAt,
            authRequired: false,
            error:
              "当前本机为 Windows；如 colab CLI 配置在远程 Linux 主机，请在「设置 → 插件 → Google Colab 算力与额度」中将主机设为对应 SSH 别名。",
            usage: { parsed: false, balance: null, rateHourly: null, activeAssignments: null, raw: "" },
            sessions: [],
          };
          return latestSnapshot;
        }

        const cmd = buildProbeShellCommand(cfg.binaryPath || "colab");
        const res = await host.ssh.run(targetHost, cmd, {
          timeoutMs: 25_000,
          maxStdout: 256_000,
        });
        const stdout = String(res?.stdout || "");
        const stderr = String(res?.stderr || "");
        const binaryPath = extractMarkedSection(stdout, MARK_BIN, MARK_VER);

        if (res?.code === 127 || (!binaryPath && !stdout.includes(MARK_USAGE))) {
          latestSnapshot = {
            host: targetHost,
            binaryPath: "",
            version: "",
            scannedAt,
            authRequired: false,
            error: `在主机 ${targetHost} 上未检测到可执行文件 \`${cfg.binaryPath || "colab"}\`（请确认已安装 google-colab-cli 并在 PATH 或设置中指定正确路径）。`,
            usage: { parsed: false, balance: null, rateHourly: null, activeAssignments: null, raw: "" },
            sessions: [],
          };
          return latestSnapshot;
        }

        const versionRaw = extractMarkedSection(stdout, MARK_VER, MARK_USAGE);
        const usageSection = extractMarkedSection(stdout, MARK_USAGE, MARK_SESSIONS);
        const sessionsRaw = extractMarkedSection(stdout, MARK_SESSIONS, MARK_STATUS);
        const statusRaw = extractMarkedSection(stdout, MARK_STATUS, MARK_END);

        const usageRcMatch = usageSection.match(/USAGE_RC=(\d+)/);
        const usageRc = usageRcMatch ? Number(usageRcMatch[1]) : 0;
        const usageRaw = usageSection.replace(/\n?USAGE_RC=\d+\s*$/, "").trim();

        const version = parseColabVersion(versionRaw);
        const usage = parseColabUsage(usageRaw);
        const serverSessions = parseColabSessions(sessionsRaw);
        const statusSessions = parseColabStatus(statusRaw);
        const sessions = mergeColabSessions(serverSessions, statusSessions);
        const combinedErrBlob = `${usageRaw}\n${sessionsRaw}\n${stderr}`;
        const authRequired = !usage.parsed && detectColabAuthIssue(combinedErrBlob);

        let error = null;
        if (!usage.parsed) {
          error = authRequired
            ? "Colab CLI 认证已失效或需要重新登录"
            : usageRaw || stderr.trim() || `colab usage 执行失败（exit ${usageRc}）`;
        }

        latestSnapshot = {
          host: targetHost,
          binaryPath,
          version,
          scannedAt,
          authRequired,
          error,
          usage,
          sessions,
        };
        return latestSnapshot;
      } catch (err) {
        latestSnapshot = {
          host: targetHost,
          binaryPath: latestSnapshot?.binaryPath || "",
          version: latestSnapshot?.version || "",
          scannedAt,
          authRequired: detectColabAuthIssue(err?.message || ""),
          error: err instanceof Error ? err.message : String(err),
          usage: latestSnapshot?.usage || {
            parsed: false,
            balance: null,
            rateHourly: null,
            activeAssignments: null,
            raw: "",
          },
          sessions: latestSnapshot?.sessions || [],
        };
        return latestSnapshot;
      } finally {
        probing = false;
        inflightProbe = null;
        emitLiveUpdates();
        notify?.();
      }
    })();

    inflightProbe = task;
    return task;
  }

  function schedule(initial = false) {
    clearTimers();
    const stored = store.read();
    if (!started || !stored.enabled) return;
    const sec = normalizeRefreshIntervalSec(stored.config.refreshIntervalSec);
    if (initial) {
      initialTimer = setTimeout(() => {
        void probe(true);
      }, 3000);
      initialTimer.unref?.();
    }
    if (sec > 0) {
      intervalTimer = setInterval(() => {
        void probe(true);
      }, sec * 1000);
      intervalTimer.unref?.();
    }
  }

  return {
    manifest,
    store,
    busy: () => probing,
    topbarBadge: () =>
      store.read().enabled
        ? buildColabTopbarBadge(latestSnapshot, { busy: probing })
        : null,
    status: () => ({
      state: !store.read().enabled ? "disabled" : probing ? "running" : "idle",
      resultType: "panel/v1",
      result: {
        scannedAt: latestSnapshot?.scannedAt || null,
        error: latestSnapshot?.error || null,
      },
    }),
    configure() {
      latestSnapshot = null;
      alive = store.read().enabled;
      schedule(true);
      notify?.();
    },
    start() {
      if (started) return;
      started = true;
      alive = store.read().enabled;
      schedule(true);
    },
    stop() {
      started = false;
      alive = false;
      clearTimers();
    },
    async invoke(action, input = {}) {
      const stored = store.read();
      const cfg = stored.config;
      if (action === "inspect") {
        const snap = await probe(false);
        return buildColabPanelPayload(snap, cfg);
      }
      if (action === "refresh") {
        const snap = await probe(true);
        return buildColabPanelPayload(snap, cfg, {
          notice: snap.error
            ? null
            : { tone: "success", text: "已刷新 Google Colab 最新额度与活跃实例。" },
        });
      }
      if (action === "usage") {
        const snap = await probe(Boolean(input?.force));
        return {
          resultType: "json/v1",
          ...snap,
        };
      }
      if (action === "stop-session") {
        const sessionName = String(input?.sessionName || "").trim();
        if (!SAFE_SESSION_RE.test(sessionName)) {
          throw new Error("无效的 Colab 实例名称");
        }
        const targetHost = resolveTargetHost(cfg);
        const res = await host.ssh.run(
          targetHost,
          buildStopShellCommand(cfg.binaryPath || "colab", sessionName),
          { timeoutMs: 25_000, maxStdout: 64_000 },
        );
        if (res?.code !== 0) {
          throw new Error(
            stripAnsi(res?.stderr || res?.stdout || `停止 Colab 实例 ${sessionName} 失败`).trim(),
          );
        }
        const snap = await probe(true);
        const notice = {
          tone: "success",
          text: `已停止并释放 Colab 实例 "${sessionName}"。`,
        };
        emitLiveUpdates(notice);
        return buildColabPanelPayload(snap, cfg, { notice });
      }
      throw new Error(`未知的 Google Colab 插件操作：${action}`);
    },
  };
}
