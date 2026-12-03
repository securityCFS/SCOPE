import { assertOutboundSafe, EgressBlockedError, localIdentifiers } from "./egress-guard.mjs";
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
export const PEER_READ_ROUTES = new Set(["/api/dialogue", "/api/session/raw-context"]);
export const PEER_WRITE_ROUTES = new Set([
  "/api/session/create",
  "/api/session/instruct",
  "/api/session/interrupt",
  "/api/session/queue/steer",
  "/api/session/queue/cancel",
  "/api/session/close",
]);

const CONFIG_RELOAD_MS = 30_000;
const TICK_MS = 5_000;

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

function within(cwd, prefixes) {
  const normalized = String(cwd || "").replace(/\/+$/, "") + "/";
  return prefixes.some((prefix) => normalized.startsWith(prefix));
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
  }
  const outbound = { ...body, host: target.alias };
  assertOutboundSafe(outbound, {
    denylist: peer.denylist,
    allowIps: peer.allowIps,
    identifiers,
  });
  return { alias: target.alias, body: outbound };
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
      else peers.set(peer.id, { peer, hosts: [], error: null, authRequired: false, fetchedAt: 0, nextAt: 0, inFlight: null });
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

  async function pollPeer(entry) {
    if (entry.inFlight) return entry.inFlight;
    entry.inFlight = (async () => {
      const { peer } = entry;
      const before = JSON.stringify([entry.hosts, entry.error]);
      try {
        const cookie = await store.readCookie(peer.id);
        const { status, payload } = await client.request(peer, cookie, "GET", "/api/snapshot");
        if (status !== 200 || !Array.isArray(payload?.hosts)) {
          throw new PeerRequestError(`peer ${peer.id} 快照异常（HTTP ${status}）`);
        }
        entry.hosts = payload.hosts;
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
      if (JSON.stringify([entry.hosts, entry.error]) !== before) onChange();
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
        const cookie = await client.login(entry.peer, body.link);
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
        entry.error = "已退出登录";
        entry.authRequired = true;
        onChange();
        jsonResponse(response, 200, { ok: true });
      } catch (error) {
        sendError(response, error);
      }
      return true;
    }

    // Any GET that names a peer host is refused unless explicitly federated.
    if (request.method === "GET" && isPeerHost(url.searchParams.get("host"))) {
      jsonResponse(response, 409, { error: "该操作暂不支持 peer 主机" });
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
      const cookie = await store.readCookie(entry.peer.id);
      const { status: peerStatus, payload } = await client.request(
        entry.peer,
        cookie,
        "POST",
        url.pathname,
        { body: prepared.body, timeoutMs: 120_000 },
      );
      if (PEER_WRITE_ROUTES.has(url.pathname)) {
        entry.nextAt = 0;
        void pollPeer(entry);
      }
      jsonResponse(response, peerStatus, mapPeerPayload(entry.peer.id, prepared.alias, payload));
    } catch (error) {
      sendError(response, error);
    }
    return true;
  }

  return {
    handle,
    decorateHosts,
    status,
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
