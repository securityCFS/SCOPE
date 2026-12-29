import { WebSocket } from "ws";
import {
  assertOutboundSafe,
  EgressBlockedError,
  localIdentifiers,
  scanOutbound,
} from "./egress-guard.mjs";
import { PeerRequestError } from "./peer-client.mjs";
import { isPeerHost, parsePeerHost, peerHostAlias } from "./peer-store.mjs";

/**
 * Peer federation: show the hosts of another SCOPE (a "peer") in this
 * workbench and drive their sessions through the peer's private gateway.
 *
 * Direction is strictly outbound. This bridge polls `/scope-api/api/snapshot`
 * on the peer and forwards a small allowlist of session actions; the peer
 * never gets any access to this machine. Every forwarded payload passes the
 * egress guard, and write actions are limited to the hosts and working
 * directories listed for that peer in `peers.json`.
 */

/** Session actions forwarded to peer hosts. Anything else is refused. */
export const PEER_GET_ROUTES = new Set([
  "/api/models",
  "/api/auth/quota",
  "/api/auth/profiles",
  "/api/auth/providers",
  "/api/cli-conversations/models",
  "/api/cli-conversations/commands",
  "/api/remote/directories",
  "/api/subagents",
  "/api/port-forwards",
]);
export const PEER_READ_ROUTES = new Set(["/api/dialogue", "/api/session/raw-context"]);
export const PEER_WRITE_ROUTES = new Set([
  "/api/session/create",
  "/api/session/ensure-connected",
  "/api/session/instruct",
  "/api/session/interrupt",
  "/api/session/queue/steer",
  "/api/session/queue/cancel",
  "/api/session/close",
]);
export const PEER_CLI_WRITE_ROUTES = new Set([
  "/api/cli-conversations/send",
  "/api/cli-conversations/control",
  "/api/cli-conversations/state",
]);

const CONFIG_RELOAD_MS = 30_000;
const TICK_MS = 5_000;
const PEER_CLI_KEY_PREFIX = "cli:peer:";

function rewriteHostRefs(value, from, to) {
  if (Array.isArray(value)) return value.map((item) => rewriteHostRefs(item, from, to));
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") {
      if ((key === "host" || key === "alias") && item === from) out[key] = to;
      else if (key === "id" && item.includes(`:${from}:`)) out[key] = item.replaceAll(`:${from}:`, `:${to}:`);
      else out[key] = item;
    } else {
      out[key] = rewriteHostRefs(item, from, to);
    }
  }
  return out;
}

/** Maps one host from a peer snapshot into this workbench's namespace. */
export function mapPeerHost(peer, host, { stale = false, error = null } = {}) {
  const alias = String(host?.alias || "");
  const mapped = rewriteHostRefs(host, alias, peerHostAlias(peer.id, alias));
  mapped.alias = peerHostAlias(peer.id, alias);
  mapped.peer = {
    id: peer.id,
    alias,
    writable: peer.allowedHosts.includes(alias),
  };
  if (stale) {
    mapped.stale = true;
    mapped.reachable = false;
    mapped.error = error || mapped.error || "peer 不可达";
  }
  return mapped;
}

/** Maps host references in a peer response back into the local namespace. */
export function mapPeerPayload(peerId, alias, payload) {
  return rewriteHostRefs(payload, alias, peerHostAlias(peerId, alias));
}

export function toLocalCatalogKey(peerId, alias, provider, sessionId) {
  return JSON.stringify([peerHostAlias(peerId, alias), provider, sessionId]);
}

export function parsePeerCatalogKey(rawKey) {
  if (typeof rawKey !== "string" || !rawKey.startsWith("[")) return null;
  let parsed;
  try {
    parsed = JSON.parse(rawKey);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return null;
  const [host, provider, sessionId] = parsed;
  const target = parsePeerHost(host);
  if (!target || typeof provider !== "string" || typeof sessionId !== "string") {
    return null;
  }
  return {
    peerId: target.peerId,
    alias: target.alias,
    provider,
    sessionId,
    remoteKey: JSON.stringify([target.alias, provider, sessionId]),
  };
}

export function toLocalCliKey(peerId, alias, remoteKey) {
  if (typeof remoteKey !== "string" || !remoteKey) return remoteKey;
  if (remoteKey.startsWith("[")) {
    try {
      const parsed = JSON.parse(remoteKey);
      if (Array.isArray(parsed) && parsed.length === 3 && parsed[0] === alias) {
        return toLocalCatalogKey(peerId, alias, parsed[1], parsed[2]);
      }
    } catch {
      /* fall through */
    }
  }
  const rest = remoteKey.startsWith("cli:") ? remoteKey.slice(4) : remoteKey;
  return `${PEER_CLI_KEY_PREFIX}${peerId}:${encodeURIComponent(alias)}:${rest}`;
}

export function parsePeerCliKey(rawKey) {
  if (typeof rawKey !== "string" || !rawKey) return null;
  if (rawKey.startsWith(PEER_CLI_KEY_PREFIX)) {
    const rest = rawKey.slice(PEER_CLI_KEY_PREFIX.length);
    const first = rest.indexOf(":");
    if (first <= 0) return null;
    const second = rest.indexOf(":", first + 1);
    if (second <= first + 1 || second === rest.length - 1) return null;
    const peerId = rest.slice(0, first);
    let alias = "";
    try {
      alias = decodeURIComponent(rest.slice(first + 1, second));
    } catch {
      return null;
    }
    if (!parsePeerHost(peerHostAlias(peerId, alias))) return null;
    const suffix = rest.slice(second + 1);
    return {
      peerId,
      alias,
      remoteKey: `cli:${suffix}`,
    };
  }
  return parsePeerCatalogKey(rawKey);
}

export function mapPeerCatalogEntry(peerId, entry) {
  if (!entry || typeof entry !== "object") return entry;
  const alias = String(entry.host || "@local");
  const peerHost = peerHostAlias(peerId, alias);
  const mapped = {
    ...entry,
    host: peerHost,
    key: entry.sessionId
      ? toLocalCatalogKey(peerId, alias, entry.provider, entry.sessionId)
      : toLocalCliKey(peerId, alias, entry.key || ""),
  };
  if (mapped.subagentOf && typeof mapped.subagentOf === "object" && mapped.subagentOf.parentKey) {
    mapped.subagentOf = {
      ...mapped.subagentOf,
      parentKey: toLocalCliKey(peerId, alias, mapped.subagentOf.parentKey),
    };
  }
  return mapped;
}

export function mapPeerCliPayload(peerId, alias, payload) {
  if (!payload || typeof payload !== "object") return payload;
  const mapped = rewriteHostRefs(payload, alias, peerHostAlias(peerId, alias));
  if (typeof mapped.key === "string" && mapped.key) {
    mapped.key = toLocalCliKey(peerId, alias, mapped.key);
  }
  if (mapped.subagentOf && typeof mapped.subagentOf === "object" && mapped.subagentOf.parentKey) {
    mapped.subagentOf = {
      ...mapped.subagentOf,
      parentKey: toLocalCliKey(peerId, alias, mapped.subagentOf.parentKey),
    };
  }
  return mapped;
}

export function within(cwd, prefixes) {
  const raw = String(cwd || "")
    .trim()
    .replace(/^\\\\\?\\([A-Za-z]:[\\/])/, "$1")
    .replace(/^\/\/\?\/([A-Za-z]:\/)/, "$1")
    .replaceAll("\\", "/");
  if (!raw) return false;
  const normalized = raw.replace(/\/+$/, "") + "/";
  const isWin = /^[A-Za-z]:\//.test(normalized);
  const target = isWin ? normalized.toLowerCase() : normalized;
  return (prefixes || []).some((rawPrefix) => {
    const normP = String(rawPrefix || "").replaceAll("\\", "/");
    const withSlash = normP.endsWith("/") ? normP : `${normP}/`;
    const cmpPrefix =
      isWin || /^[A-Za-z]:\//.test(withSlash) ? withSlash.toLowerCase() : withSlash;
    return target.startsWith(cmpPrefix);
  });
}

function peerGuardIdentifiers(peer, identifiers) {
  if (peer?.sameOwner) return [];
  return identifiers;
}

/**
 * Validates a forwarded body against the peer policy and returns the body to
 * send (host rewritten to the peer's own alias). Throws with statusCode set.
 */
export function preparePeerRequest(peer, route, body, { identifiers } = {}) {
  const target = parsePeerHost(body?.host);
  if (!target || target.peerId !== peer.id) {
    throw Object.assign(new Error("peer 主机无效"), { statusCode: 400 });
  }
  const write = PEER_WRITE_ROUTES.has(route);
  if (!write && !PEER_READ_ROUTES.has(route)) {
    throw Object.assign(new Error("该操作暂不支持 peer 主机"), { statusCode: 409 });
  }
  if (write && !peer.allowedHosts.includes(target.alias)) {
    throw Object.assign(
      new Error(`peer 主机 ${target.alias} 未在 allowedHosts 中，拒绝写操作`),
      { statusCode: 403 },
    );
  }
  if (Array.isArray(body.attachments) && body.attachments.length) {
    throw Object.assign(new Error("peer 主机暂不支持附件"), { statusCode: 409 });
  }
  if (route === "/api/session/create") {
    if (!peer.allowedCwdPrefixes.length || !within(body.cwd, peer.allowedCwdPrefixes)) {
      throw Object.assign(
        new Error("工作目录不在该 peer 的 allowedCwdPrefixes 内，拒绝创建"),
        { statusCode: 403 },
      );
    }
  } else if (
    (route === "/api/session/ensure-connected" || route === "/api/session/instruct") &&
    typeof body.cwd === "string" &&
    body.cwd.trim()
  ) {
    if (!peer.allowedCwdPrefixes.length || !within(body.cwd, peer.allowedCwdPrefixes)) {
      throw Object.assign(
        new Error("工作目录不在该 peer 的 allowedCwdPrefixes 内，拒绝操作"),
        { statusCode: 403 },
      );
    }
  }
  const outbound = { ...body, host: target.alias };
  if (
    route === "/api/session/close" &&
    typeof body?.sessionId === "string" &&
    body?.confirmation === `${body.host}:${body.sessionId}`
  ) {
    outbound.confirmation = `${target.alias}:${body.sessionId}`;
  }
  assertOutboundSafe(outbound, {
    denylist: peer.denylist,
    allowIps: peer.allowIps,
    identifiers: peerGuardIdentifiers(peer, identifiers),
  });
  return { alias: target.alias, body: outbound };
}

export function preparePeerCliRequest(peer, route, body, { identifiers } = {}) {
  if (!PEER_CLI_WRITE_ROUTES.has(route)) {
    throw Object.assign(new Error("该操作暂不支持 peer 主机"), { statusCode: 409 });
  }
  const parsedKey = body?.key ? parsePeerCliKey(body.key) : null;
  const parsedHost = body?.host ? parsePeerHost(body.host) : null;
  const peerId = parsedKey?.peerId || parsedHost?.peerId || "";
  const alias = parsedKey?.alias || parsedHost?.alias || "";
  if (!peerId || peerId !== peer.id || !alias) {
    throw Object.assign(new Error("peer 主机无效"), { statusCode: 400 });
  }
  if (!peer.allowedHosts.includes(alias)) {
    throw Object.assign(
      new Error(`peer 主机 ${alias} 未在 allowedHosts 中，拒绝写操作`),
      { statusCode: 403 },
    );
  }
  if (Array.isArray(body?.attachments) && body.attachments.length) {
    throw Object.assign(new Error("peer 主机暂不支持附件"), { statusCode: 409 });
  }
  if (route === "/api/cli-conversations/send") {
    const hasCwd = typeof body?.cwd === "string" && body.cwd.trim();
    if (!parsedKey || hasCwd) {
      if (!peer.allowedCwdPrefixes.length || !within(body?.cwd, peer.allowedCwdPrefixes)) {
        throw Object.assign(
          new Error("工作目录不在该 peer 的 allowedCwdPrefixes 内，拒绝发送"),
          { statusCode: 403 },
        );
      }
    }
  }
  const outbound = {
    ...body,
    ...(body?.host ? { host: alias } : {}),
    ...(parsedKey ? { key: parsedKey.remoteKey } : {}),
  };
  assertOutboundSafe(outbound, {
    denylist: peer.denylist,
    allowIps: peer.allowIps,
    identifiers: peerGuardIdentifiers(peer, identifiers),
  });
  return { alias, body: outbound };
}

/**
 * Validates a web-terminal request for a peer host. Terminals are write
 * access, so the host must be in allowedHosts; the start directory must be
 * under allowedCwdPrefixes (defaults to the first prefix).
 */
export function preparePeerTerminal(peer, target, { identifiers } = {}) {
  const parsed = parsePeerHost(target?.host);
  if (!parsed || parsed.peerId !== peer.id) {
    throw Object.assign(new Error("peer 主机无效"), { statusCode: 400 });
  }
  if (!peer.allowedHosts.includes(parsed.alias)) {
    throw Object.assign(new Error(`peer 主机 ${parsed.alias} 未在 allowedHosts 中，拒绝打开终端`), {
      statusCode: 403,
    });
  }
  if (!peer.allowedCwdPrefixes.length) {
    throw Object.assign(new Error("该 peer 未配置 allowedCwdPrefixes，拒绝打开终端"), {
      statusCode: 403,
    });
  }
  const cwd = target.cwd || peer.allowedCwdPrefixes[0].replace(/\/+$/, "") || "/";
  if (!within(cwd, peer.allowedCwdPrefixes)) {
    throw Object.assign(new Error("终端起始目录不在该 peer 的 allowedCwdPrefixes 内"), {
      statusCode: 403,
    });
  }
  const query = {
    host: parsed.alias,
    cwd,
    cols: target.cols,
    rows: target.rows,
    ...(target.tmuxSession ? { mode: "tmux", tmux: target.tmuxSession } : {}),
  };
  assertOutboundSafe(query, {
    denylist: peer.denylist,
    allowIps: peer.allowIps,
    identifiers: peerGuardIdentifiers(peer, identifiers),
  });
  return { alias: parsed.alias, query };
}

const TERMINAL_GUARD_WINDOW = 256;
const KILL_LINE = "\x15";

/**
 * Relays a browser terminal WebSocket to the peer gateway's terminal.
 * Keystrokes arrive one by one, so the guard scans a rolling window of recent
 * input: the keystroke that completes a sensitive string is dropped and the
 * partially typed line is cleared on the peer with Ctrl-U.
 */
export function relayPeerTerminal(clientSocket, upstreamSocket, guardOptions) {
  let recent = "";
  let closed = false;
  const notify = (message) => {
    if (clientSocket.readyState === WebSocket.OPEN) clientSocket.send(JSON.stringify(message));
  };
  const closeBoth = (code = 1000, reason = "") => {
    if (closed) return;
    closed = true;
    for (const socket of [clientSocket, upstreamSocket]) {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        try {
          socket.close(code, reason);
        } catch {
          socket.terminate?.();
        }
      }
    }
  };
  const pending = [];
  const sendUpstream = (data) => {
    const payload = JSON.stringify({ type: "input", data });
    if (upstreamSocket.readyState === WebSocket.OPEN) upstreamSocket.send(payload);
    else if (upstreamSocket.readyState === WebSocket.CONNECTING) pending.push(payload);
  };

  upstreamSocket.on("open", () => {
    for (const payload of pending.splice(0)) upstreamSocket.send(payload);
  });
  upstreamSocket.on("message", (payload, binary) => {
    if (!binary && clientSocket.readyState === WebSocket.OPEN) {
      clientSocket.send(payload.toString("utf8"));
    }
  });
  upstreamSocket.on("unexpected-response", (_request, response) => {
    notify({ type: "error", message: `peer 拒绝终端连接（HTTP ${response.statusCode}）` });
    closeBoth(1011, "peer rejected terminal");
  });
  upstreamSocket.on("error", (error) => {
    notify({ type: "error", message: `peer 终端连接失败：${error.message}` });
    closeBoth(1011, "peer terminal error");
  });
  upstreamSocket.on("close", (code) => closeBoth(code === 1005 ? 1000 : code, "peer closed"));

  clientSocket.on("message", (payload, binary) => {
    if (binary) return;
    let message;
    try {
      message = JSON.parse(payload.toString("utf8"));
    } catch {
      notify({ type: "error", message: "终端输入协议无效" });
      return;
    }
    if (message?.type === "resize") {
      const cols = Math.floor(Number(message.cols));
      const rows = Math.floor(Number(message.rows));
      if (Number.isFinite(cols) && Number.isFinite(rows) && upstreamSocket.readyState === WebSocket.OPEN) {
        upstreamSocket.send(JSON.stringify({ type: "resize", cols, rows }));
      }
      return;
    }
    if (message?.type !== "input" || typeof message.data !== "string") return;
    const reasons = scanOutbound(recent + message.data, guardOptions);
    if (reasons.length) {
      if (recent) sendUpstream(KILL_LINE);
      recent = "";
      notify({
        type: "error",
        message: `\r\n[SCOPE] 输入包含敏感信息，已拦截并清空当前行：${reasons.join("；")}\r\n`,
      });
      return;
    }
    sendUpstream(message.data);
    // A submitted line starts a fresh window; pasted multi-line text was
    // already scanned as a whole above.
    const combined = recent + message.data;
    const lineStart = Math.max(combined.lastIndexOf("\r"), combined.lastIndexOf("\n")) + 1;
    recent = combined.slice(lineStart).slice(-TERMINAL_GUARD_WINDOW);
  });
  clientSocket.on("close", () => closeBoth());
  clientSocket.on("error", () => closeBoth());
}

export function createPeerFederation({
  store,
  client,
  peekJsonBody,
  jsonResponse,
  onChange = () => {},
  identifiers = localIdentifiers(),
  now = () => Date.now(),
  log = (message) => console.error(message),
  createWebSocket = (url, options) => new WebSocket(url, options),
}) {
  /** peerId -> { peer, hosts, error, authRequired, fetchedAt, nextAt, inFlight } */
  const peers = new Map();
  let configLoadedAt = 0;
  let configError = null;
  let ticker = null;

  async function reloadConfig(force = false) {
    if (!force && now() - configLoadedAt < CONFIG_RELOAD_MS) return;
    configLoadedAt = now();
    let config;
    try {
      config = await store.readConfig();
      configError = null;
    } catch (error) {
      configError = error.message;
      log(`peer 配置无效：${error.message}`);
      return;
    }
    const seen = new Set();
    for (const peer of config.peers) {
      seen.add(peer.id);
      const current = peers.get(peer.id);
      if (current) current.peer = peer;
      else
        peers.set(peer.id, {
          peer,
          hosts: [],
          catalogEntries: [],
          catalogScans: [],
          cliEntries: [],
          error: null,
          authRequired: false,
          fetchedAt: 0,
          nextAt: 0,
          inFlight: null,
        });
    }
    let removed = false;
    for (const id of [...peers.keys()]) {
      if (!seen.has(id)) {
        peers.delete(id);
        removed = true;
      }
    }
    if (removed) onChange();
  }

  async function readPeerHeaders(peerId) {
    if (typeof store.readHeaders !== "function") return {};
    try {
      return (await store.readHeaders(peerId)) || {};
    } catch {
      return {};
    }
  }

  async function pollPeer(entry) {
    if (entry.inFlight) return entry.inFlight;
    entry.inFlight = (async () => {
      const { peer } = entry;
      const before = JSON.stringify([
        entry.hosts,
        entry.catalogEntries.length,
        entry.cliEntries,
        entry.error,
      ]);
      try {
        const [cookie, headers] = await Promise.all([
          store.readCookie(peer.id),
          readPeerHeaders(peer.id),
        ]);
        const visibleList = Array.isArray(peer.visibleHosts) ? peer.visibleHosts : [];
        const visibleSet = visibleList.length ? new Set(visibleList) : null;
        const hostsQuery = visibleList.length ? { hosts: visibleList.join(",") } : undefined;
        const snapRes = await client.request(peer, cookie, "GET", "/api/snapshot", {
          query: hostsQuery,
          headers,
        });
        if (snapRes.status !== 200 || !Array.isArray(snapRes.payload?.hosts)) {
          throw new PeerRequestError(`peer ${peer.id} 快照异常（HTTP ${snapRes.status}）`);
        }
        // Only poll session-catalog & cli-conversations when the peer exports a full
        // SCOPE bridge snapshot (generatedAt present); minimal mock peers stay 1-request.
        if (snapRes.payload?.generatedAt !== undefined) {
          const [catRes, cliRes] = await Promise.all([
            client
              .request(peer, cookie, "GET", "/api/session-catalog", {
                query: hostsQuery,
                headers,
              })
              .catch(() => null),
            client
              .request(peer, cookie, "GET", "/api/cli-conversations", {
                query: hostsQuery,
                headers,
              })
              .catch(() => null),
          ]);
          if (catRes?.status === 200 && Array.isArray(catRes.payload?.entries)) {
            entry.catalogEntries = visibleSet
              ? catRes.payload.entries.filter((item) => visibleSet.has(item?.host))
              : catRes.payload.entries;
            const rawScans = Array.isArray(catRes.payload.scans)
              ? catRes.payload.scans
              : [];
            entry.catalogScans = visibleSet
              ? rawScans.filter((item) => visibleSet.has(item?.host))
              : rawScans;
          }
          if (cliRes?.status === 200 && Array.isArray(cliRes.payload?.entries)) {
            entry.cliEntries = visibleSet
              ? cliRes.payload.entries.filter((item) => visibleSet.has(item?.host))
              : cliRes.payload.entries;
          }
        }
        entry.hosts = visibleSet
          ? snapRes.payload.hosts.filter((item) => visibleSet.has(item?.alias))
          : snapRes.payload.hosts;
        entry.error = null;
        entry.authRequired = false;
        entry.fetchedAt = now();
      } catch (error) {
        entry.error = error.message;
        entry.authRequired = Boolean(error.authRequired);
      } finally {
        entry.nextAt = now() + entry.peer.pollSeconds * 1000;
        entry.inFlight = null;
      }
      if (
        JSON.stringify([
          entry.hosts,
          entry.catalogEntries.length,
          entry.cliEntries,
          entry.error,
        ]) !== before
      ) {
        onChange();
      }
    })();
    return entry.inFlight;
  }

  async function tick() {
    await reloadConfig();
    await Promise.all(
      [...peers.values()].filter((entry) => entry.nextAt <= now()).map(pollPeer),
    );
  }

  function status() {
    return {
      configError,
      peers: [...peers.values()].map(({ peer, hosts, error, authRequired, fetchedAt }) => ({
        id: peer.id,
        baseUrl: peer.baseUrl,
        allowedHosts: peer.allowedHosts,
        allowedCwdPrefixes: peer.allowedCwdPrefixes,
        hosts: hosts.map((host) => host.alias),
        error,
        authRequired,
        fetchedAt: fetchedAt ? new Date(fetchedAt).toISOString() : null,
      })),
    };
  }

  /** Appends federated hosts to a public snapshot host list. */
  function decorateHosts(hosts) {
    const extra = [];
    for (const { peer, hosts: peerHosts, error } of peers.values()) {
      for (const host of peerHosts) {
        extra.push(mapPeerHost(peer, host, { stale: Boolean(error), error }));
      }
    }
    return extra.length ? [...hosts, ...extra] : hosts;
  }

  /** Appends federated session-catalog entries and scans. */
  function decorateCatalogState(state) {
    if (!state || typeof state !== "object") return state;
    const extraEntries = [];
    const extraScans = [];
    for (const { peer, catalogEntries, catalogScans, error } of peers.values()) {
      for (const item of catalogEntries || []) {
        extraEntries.push(mapPeerCatalogEntry(peer.id, item));
      }
      for (const scan of catalogScans || []) {
        extraScans.push({
          ...scan,
          host: peerHostAlias(peer.id, String(scan.host || "@local")),
          ...(error ? { stale: true, errors: [...(scan.errors || []), error] } : {}),
        });
      }
    }
    if (!extraEntries.length && !extraScans.length) return state;
    return {
      ...state,
      entries: [...(state.entries || []), ...extraEntries],
      scans: [...(state.scans || []), ...extraScans],
    };
  }

  /** Appends federated managed CLI conversation summaries. */
  function decorateCliEntries(entries) {
    const base = Array.isArray(entries) ? entries : [];
    const extra = [];
    for (const { peer, cliEntries } of peers.values()) {
      for (const item of cliEntries || []) {
        const alias = String(item.host || "@local");
        extra.push(mapPeerCliPayload(peer.id, alias, item));
      }
    }
    return extra.length ? [...base, ...extra] : base;
  }

  /** Resolves a federated Codex catalog key into a selectable Agent record. */
  function resolveCatalogCodex(rawKey) {
    const parsed = parsePeerCatalogKey(rawKey);
    if (!parsed || parsed.provider !== "codex") return null;
    const entry = peers.get(parsed.peerId);
    if (!entry) return null;
    const peerHost = peerHostAlias(entry.peer.id, parsed.alias);
    const hostObj = entry.hosts.find((h) => h.alias === parsed.alias);
    if (hostObj) {
      const mappedHost = mapPeerHost(entry.peer, hostObj, {
        stale: Boolean(entry.error),
        error: entry.error,
      });
      const liveAgent = (mappedHost.agents || []).find(
        (a) => a.rollout?.id === parsed.sessionId,
      );
      if (liveAgent) return liveAgent;
    }
    const catItem = (entry.catalogEntries || []).find(
      (item) =>
        item.provider === "codex" &&
        item.sessionId === parsed.sessionId &&
        String(item.host || "@local") === parsed.alias,
    );
    if (!catItem) return null;
    const mtimeMs = Number(catItem.updatedAt) || Date.parse(String(catItem.updatedAt || "")) || now();
    const title = String(catItem.title || parsed.sessionId);
    return {
      id: `history:${peerHost}:${parsed.sessionId}`,
      host: peerHost,
      hostname: hostObj?.hostname || parsed.alias,
      pid: 0,
      tty: "history",
      cwd: catItem.cwd || "",
      executable: "codex",
      elapsedSeconds: 0,
      status: "idle",
      pane: null,
      historical: true,
      appServerManaged: false,
      transport: "app-server",
      lastActivityAt: mtimeMs,
      title,
      suggestedSummary: {
        theme: title.slice(0, 80),
        category: "other",
      },
      mapping: { rollout: "catalog", tmux: "unmatched" },
      subagents: [],
      rollout: {
        id: parsed.sessionId,
        rootSessionId: parsed.sessionId,
        cwd: catItem.cwd || "",
        path: null,
        model: catItem.model || "",
        reasoningEffort: "",
        mtimeMs,
        startedAt: new Date(mtimeMs).toISOString(),
        lastEventAt: new Date(mtimeMs).toISOString(),
        firstUser: title,
        lastUser: title,
        lastAssistant: catItem.preview || "",
        lastAction: "",
        lastError: "",
        userMessages: title ? [title] : [],
        assistantMessages: catItem.preview ? [catItem.preview] : [],
        launches: [],
        turnState: "idle",
      },
    };
  }

  function sendError(response, error) {
    const statusCode =
      error instanceof EgressBlockedError || error instanceof PeerRequestError
        ? error.statusCode
        : error.statusCode || 500;
    jsonResponse(response, statusCode, {
      error: error.message,
      ...(error.reasons ? { egressBlocked: error.reasons } : {}),
      ...(error.authRequired ? { peerAuthRequired: true } : {}),
    });
  }

  async function handle(request, response, url) {
    if (url.pathname === "/api/peers" && request.method === "GET") {
      await reloadConfig(true);
      jsonResponse(response, 200, status());
      return true;
    }
    if (url.pathname === "/api/peers/login" && request.method === "POST") {
      try {
        const body = await peekJsonBody(request);
        await reloadConfig(true);
        const entry = peers.get(String(body.id || ""));
        if (!entry) throw Object.assign(new Error("未知 peer"), { statusCode: 404 });
        const headers = await readPeerHeaders(entry.peer.id);
        const cookie = await client.login(entry.peer, body.link, { headers });
        await store.writeCookie(entry.peer.id, cookie);
        entry.nextAt = 0;
        await pollPeer(entry);
        jsonResponse(response, 200, { ok: !entry.error, error: entry.error });
      } catch (error) {
        sendError(response, error);
      }
      return true;
    }
    if (url.pathname === "/api/peers/logout" && request.method === "POST") {
      try {
        const body = await peekJsonBody(request);
        const entry = peers.get(String(body.id || ""));
        if (!entry) throw Object.assign(new Error("未知 peer"), { statusCode: 404 });
        await store.clearCookie(entry.peer.id);
        entry.hosts = [];
        entry.catalogEntries = [];
        entry.catalogScans = [];
        entry.cliEntries = [];
        entry.error = "已退出登录";
        entry.authRequired = true;
        onChange();
        jsonResponse(response, 200, { ok: true });
      } catch (error) {
        sendError(response, error);
      }
      return true;
    }

    // Federated GET routes keyed by catalog/cli key (`?key=...`).
    if (
      request.method === "GET" &&
      (url.pathname === "/api/session-catalog/dialogue" ||
        url.pathname === "/api/session-catalog/subagent-workflow")
    ) {
      const parsed = parsePeerCatalogKey(url.searchParams.get("key"));
      if (parsed) {
        try {
          const entry = peers.get(parsed.peerId);
          if (!entry) throw Object.assign(new Error("未知 peer"), { statusCode: 404 });
          const [cookie, headers] = await Promise.all([
            store.readCookie(entry.peer.id),
            readPeerHeaders(entry.peer.id),
          ]);
          const query = Object.fromEntries(url.searchParams);
          query.key = parsed.remoteKey;
          const { status: peerStatus, payload } = await client.request(
            entry.peer,
            cookie,
            "GET",
            url.pathname,
            { query, headers, timeoutMs: 60_000 },
          );
          jsonResponse(response, peerStatus, mapPeerPayload(entry.peer.id, parsed.alias, payload));
        } catch (error) {
          sendError(response, error);
        }
        return true;
      }
    }

    if (request.method === "GET" && url.pathname === "/api/cli-conversations") {
      const rawKey = url.searchParams.get("key");
      const parsed = rawKey ? parsePeerCliKey(rawKey) : null;
      if (parsed) {
        try {
          const entry = peers.get(parsed.peerId);
          if (!entry) throw Object.assign(new Error("未知 peer"), { statusCode: 404 });
          const [cookie, headers] = await Promise.all([
            store.readCookie(entry.peer.id),
            readPeerHeaders(entry.peer.id),
          ]);
          const { status: peerStatus, payload } = await client.request(
            entry.peer,
            cookie,
            "GET",
            "/api/cli-conversations",
            { query: { key: parsed.remoteKey }, headers, timeoutMs: 45_000 },
          );
          jsonResponse(
            response,
            peerStatus,
            mapPeerCliPayload(entry.peer.id, parsed.alias, payload),
          );
        } catch (error) {
          sendError(response, error);
        }
        return true;
      }
    }

    // Federated read-only GET routes naming `?host=peer:<id>/<alias>`.
    if (request.method === "GET" && isPeerHost(url.searchParams.get("host"))) {
      if (!PEER_GET_ROUTES.has(url.pathname)) {
        jsonResponse(response, 409, { error: "该操作暂不支持 peer 主机" });
        return true;
      }
      try {
        const target = parsePeerHost(url.searchParams.get("host"));
        const entry = target && peers.get(target.peerId);
        if (!entry) throw Object.assign(new Error("未知 peer"), { statusCode: 404 });
        const query = Object.fromEntries(url.searchParams);
        query.host = target.alias;
        if (url.pathname === "/api/remote/directories") {
          const requestedPath = String(query.path || "").trim();
          const defaultDir = entry.peer.allowedCwdPrefixes[0]?.replace(/\/+$/, "") || "";
          const effectivePath = requestedPath || defaultDir;
          if (
            entry.peer.allowedCwdPrefixes.length &&
            effectivePath &&
            !within(effectivePath, entry.peer.allowedCwdPrefixes)
          ) {
            throw Object.assign(
              new Error("请求的目录不在该 peer 的 allowedCwdPrefixes 内"),
              { statusCode: 403 },
            );
          }
          query.path = effectivePath;
        }
        const [cookie, headers] = await Promise.all([
          store.readCookie(entry.peer.id),
          readPeerHeaders(entry.peer.id),
        ]);
        const { status: peerStatus, payload } = await client.request(
          entry.peer,
          cookie,
          "GET",
          url.pathname,
          { query, headers, timeoutMs: 45_000 },
        );
        jsonResponse(response, peerStatus, mapPeerPayload(entry.peer.id, target.alias, payload));
      } catch (error) {
        sendError(response, error);
      }
      return true;
    }

    // Federated POST routes for Claude / Antigravity / Gemini CLI conversations.
    if (request.method === "POST" && PEER_CLI_WRITE_ROUTES.has(url.pathname)) {
      const body = await peekJsonBody(request);
      const parsedKey = body?.key ? parsePeerCliKey(body.key) : null;
      const parsedHost = isPeerHost(body?.host) ? parsePeerHost(body.host) : null;
      if (!parsedKey && !parsedHost) return false;
      try {
        const peerId = parsedKey?.peerId || parsedHost?.peerId || "";
        const entry = peers.get(peerId);
        if (!entry) throw Object.assign(new Error("未知 peer"), { statusCode: 404 });
        const prepared = preparePeerCliRequest(entry.peer, url.pathname, body, { identifiers });
        const [cookie, headers] = await Promise.all([
          store.readCookie(entry.peer.id),
          readPeerHeaders(entry.peer.id),
        ]);
        const { status: peerStatus, payload } = await client.request(
          entry.peer,
          cookie,
          "POST",
          url.pathname,
          { body: prepared.body, headers, timeoutMs: 120_000 },
        );
        entry.nextAt = 0;
        await pollPeer(entry).catch(() => {});
        jsonResponse(
          response,
          peerStatus,
          mapPeerCliPayload(entry.peer.id, prepared.alias, payload),
        );
      } catch (error) {
        sendError(response, error);
      }
      return true;
    }

    if (
      request.method !== "POST" ||
      !(PEER_READ_ROUTES.has(url.pathname) || PEER_WRITE_ROUTES.has(url.pathname))
    ) {
      return false;
    }
    const body = await peekJsonBody(request);
    if (!isPeerHost(body?.host)) return false; // local/SSH host: normal handler

    try {
      const target = parsePeerHost(body.host);
      const entry = target && peers.get(target.peerId);
      if (!entry) throw Object.assign(new Error("未知 peer"), { statusCode: 404 });
      const prepared = preparePeerRequest(entry.peer, url.pathname, body, { identifiers });
      const [cookie, headers] = await Promise.all([
        store.readCookie(entry.peer.id),
        readPeerHeaders(entry.peer.id),
      ]);
      const { status: peerStatus, payload } = await client.request(
        entry.peer,
        cookie,
        "POST",
        url.pathname,
        { body: prepared.body, headers, timeoutMs: 120_000 },
      );
      if (PEER_WRITE_ROUTES.has(url.pathname)) {
        entry.nextAt = 0;
        await pollPeer(entry).catch(() => {});
      }
      jsonResponse(response, peerStatus, mapPeerPayload(entry.peer.id, prepared.alias, payload));
    } catch (error) {
      sendError(response, error);
    }
    return true;
  }

  /** Validates a terminal request; throws with statusCode on refusal. */
  async function prepareTerminal(target) {
    await reloadConfig();
    const parsed = parsePeerHost(target?.host);
    const entry = parsed && peers.get(parsed.peerId);
    if (!entry) throw Object.assign(new Error("未知 peer"), { statusCode: 404 });
    const prepared = preparePeerTerminal(entry.peer, target, { identifiers });
    const [cookie, headers] = await Promise.all([
      store.readCookie(entry.peer.id),
      readPeerHeaders(entry.peer.id),
    ]);
    if (!cookie) throw Object.assign(new Error(`peer ${entry.peer.id} 尚未登录`), { statusCode: 401 });
    const url = new URL("/scope-api/terminal", entry.peer.baseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    for (const [key, value] of Object.entries(prepared.query)) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }
    return {
      peerId: entry.peer.id,
      alias: prepared.alias,
      url,
      cookie,
      headers,
      guard: {
        denylist: entry.peer.denylist,
        allowIps: entry.peer.allowIps,
        identifiers: peerGuardIdentifiers(entry.peer, identifiers),
      },
    };
  }

  function connectTerminal(clientSocket, session) {
    const upstream = createWebSocket(session.url, {
      headers: { ...(session.headers || {}), Cookie: `scope_private=${session.cookie}` },
      followRedirects: false,
      handshakeTimeout: 20_000,
      perMessageDeflate: false,
      maxPayload: 4 * 1024 * 1024,
    });
    relayPeerTerminal(clientSocket, upstream, session.guard);
    return upstream;
  }

  return {
    handle,
    decorateHosts,
    decorateCatalogState,
    decorateCliEntries,
    resolveCatalogCodex,
    status,
    prepareTerminal,
    connectTerminal,
    async start() {
      await reloadConfig(true);
      await tick().catch(() => {});
      ticker = setInterval(() => tick().catch(() => {}), TICK_MS);
      ticker.unref?.();
    },
    stop() {
      if (ticker) clearInterval(ticker);
      ticker = null;
    },
    tick,
  };
}
