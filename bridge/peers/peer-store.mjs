import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isPeerHost, PEER_HOST_PREFIX } from "../../lib/execution-host.js";

/**
 * Peer federation config, stored next to other bridge state:
 *
 *   <state>/peers.json         peer definitions and outbound policy
 *   <state>/peers/<id>.cookie  gateway session cookie (0600)
 *
 * peers.json shape:
 * {
 *   "peers": [{
 *     "id": "lab",                         // [a-z0-9-], used in host aliases
 *     "baseUrl": "https://lab.example.ts.net",
 *     "allowedHosts": ["gpu-1"],          // required for any write action
 *     "allowedCwdPrefixes": ["/data/guest"],
 *     "denylist": ["extra-private-word"], // added to automatic identifiers
 *     "allowIps": [],
 *     "pollSeconds": 15
 *   }]
 * }
 */

export { isPeerHost, PEER_HOST_PREFIX };
export const PEER_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function peerHostAlias(peerId, alias) {
  return `${PEER_HOST_PREFIX}${peerId}/${alias}`;
}

/** Parses `peer:<id>/<alias>`; returns null for ordinary hosts. */
export function parsePeerHost(value) {
  if (typeof value !== "string" || !value.startsWith(PEER_HOST_PREFIX)) return null;
  const rest = value.slice(PEER_HOST_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;
  const peerId = rest.slice(0, slash);
  if (!PEER_ID.test(peerId)) return null;
  return { peerId, alias: rest.slice(slash + 1) };
}

function stringList(value) {
  return Array.isArray(value)
    ? value.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim())
    : [];
}

function normalizeCwdPrefix(prefix) {
  const norm = String(prefix || "")
    .trim()
    .replace(/^\\\\\?\\([A-Za-z]:[\\/])/, "$1")
    .replace(/^\/\/\?\/([A-Za-z]:\/)/, "$1")
    .replaceAll("\\", "/");
  return norm.endsWith("/") ? norm : `${norm}/`;
}

const HEADER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
const RESERVED_HEADERS = new Set([
  "cookie",
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
  "upgrade",
]);

export function sanitizePeerHeaders(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = String(key || "").trim();
    const val = typeof value === "string" ? value.trim() : "";
    if (!name || !val) continue;
    if (!HEADER_NAME_RE.test(name)) throw new Error(`peer 请求头名称无效：${name}`);
    if (RESERVED_HEADERS.has(name.toLowerCase())) {
      throw new Error(`不允许覆盖保留请求头：${name}`);
    }
    if (/[\r\n\x00-\x1f]/.test(val)) {
      throw new Error(`peer 请求头 ${name} 包含非法控制字符`);
    }
    out[name] = val;
  }
  return out;
}

export function normalizePeer(raw) {
  if (!raw || typeof raw !== "object") throw new Error("peer 配置必须是对象");
  const id = String(raw.id || "").trim();
  if (!PEER_ID.test(id)) throw new Error(`peer id 无效：${id || "(空)"}`);
  let base;
  try {
    base = new URL(String(raw.baseUrl || ""));
  } catch {
    throw new Error(`peer ${id} 的 baseUrl 无效`);
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  if (base.protocol !== "https:" && !(base.protocol === "http:" && loopback)) {
    throw new Error(`peer ${id} 必须使用 https（仅本机回环允许 http）`);
  }
  if (base.username || base.password || base.search || base.hash) {
    throw new Error(`peer ${id} 的 baseUrl 不能包含凭据、查询或片段`);
  }
  const pollSeconds = Number(raw.pollSeconds);
  return {
    id,
    baseUrl: base.origin,
    visibleHosts: stringList(raw.visibleHosts),
    allowedHosts: stringList(raw.allowedHosts),
    allowedCwdPrefixes: stringList(raw.allowedCwdPrefixes).map(normalizeCwdPrefix),
    denylist: stringList(raw.denylist),
    allowIps: stringList(raw.allowIps),
    sameOwner: Boolean(raw.sameOwner),
    pollSeconds: Number.isFinite(pollSeconds) ? Math.min(300, Math.max(5, pollSeconds)) : 15,
  };
}

export function createPeerStore(stateDir) {
  const configFile = path.join(stateDir, "peers.json");
  const cookieDir = path.join(stateDir, "peers");
  const cookieFile = (id) => {
    if (!PEER_ID.test(id)) throw new Error(`peer id 无效：${id}`);
    return path.join(cookieDir, `${id}.cookie`);
  };
  const headersFile = (id) => {
    if (!PEER_ID.test(id)) throw new Error(`peer id 无效：${id}`);
    return path.join(cookieDir, `${id}.headers.json`);
  };

  async function readConfig() {
    let raw;
    try {
      raw = JSON.parse(await readFile(configFile, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return { peers: [] };
      throw new Error(`无法读取 ${configFile}：${error.message}`);
    }
    const peers = (Array.isArray(raw?.peers) ? raw.peers : []).map(normalizePeer);
    const ids = new Set();
    for (const peer of peers) {
      if (ids.has(peer.id)) throw new Error(`peer id 重复：${peer.id}`);
      ids.add(peer.id);
    }
    return { peers };
  }

  async function writeConfig(config) {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await chmod(configFile, 0o600);
  }

  return {
    configFile,
    readConfig,
    writeConfig,
    async upsertPeer(raw) {
      const peer = normalizePeer(raw);
      const { peers } = await readConfig();
      const next = peers.filter((item) => item.id !== peer.id);
      next.push(peer);
      await writeConfig({ peers: next });
      return peer;
    },
    async removePeer(id) {
      const { peers } = await readConfig();
      await writeConfig({ peers: peers.filter((item) => item.id !== id) });
      await rm(cookieFile(id), { force: true });
      await rm(headersFile(id), { force: true });
    },
    async readCookie(id) {
      try {
        return (await readFile(cookieFile(id), "utf8")).trim();
      } catch (error) {
        if (error.code === "ENOENT") return "";
        throw error;
      }
    },
    async writeCookie(id, value) {
      await mkdir(cookieDir, { recursive: true, mode: 0o700 });
      await chmod(cookieDir, 0o700);
      await writeFile(cookieFile(id), `${value}\n`, { mode: 0o600 });
      await chmod(cookieFile(id), 0o600);
    },
    async clearCookie(id) {
      await rm(cookieFile(id), { force: true });
    },
    async readHeaders(id) {
      try {
        const raw = JSON.parse(await readFile(headersFile(id), "utf8"));
        return sanitizePeerHeaders(raw);
      } catch (error) {
        if (error.code === "ENOENT") return {};
        throw error;
      }
    },
    async writeHeaders(id, rawHeaders) {
      const sanitized = sanitizePeerHeaders(rawHeaders);
      if (!Object.keys(sanitized).length) {
        await rm(headersFile(id), { force: true });
        return {};
      }
      await mkdir(cookieDir, { recursive: true, mode: 0o700 });
      await chmod(cookieDir, 0o700);
      await writeFile(
        headersFile(id),
        `${JSON.stringify(sanitized, null, 2)}\n`,
        { mode: 0o600 },
      );
      await chmod(headersFile(id), 0o600);
      return sanitized;
    },
    async clearHeaders(id) {
      await rm(headersFile(id), { force: true });
    },
  };
}
