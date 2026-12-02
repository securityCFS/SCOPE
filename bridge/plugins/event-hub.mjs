const EVENT_NAME_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const DEFAULT_MAX_BUFFER = 100;
const DEFAULT_MAX_SUBSCRIBERS = 32;
const DEFAULT_MAX_EVENT_BYTES = 64 * 1024;
const DEFAULT_HEARTBEAT_MS = 25_000;

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

function formatSseFrame(entry) {
  return `id: ${entry.seq}\nevent: ${entry.event}\ndata: ${entry.payloadJson}\n\n`;
}

function parseSince(value) {
  if (value === undefined || value === null || value === "") return null;
  const raw = String(value).trim();
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Per-plugin bounded SSE event hub for Protocol v3 live plugins.
 * Keeps zero timers when idle and cleanly tears down subscribers on disable/reload/stop.
 */
export class PluginEventHub {
  constructor({
    maxBuffer = DEFAULT_MAX_BUFFER,
    maxSubscribers = DEFAULT_MAX_SUBSCRIBERS,
    maxEventBytes = DEFAULT_MAX_EVENT_BYTES,
    heartbeatMs = DEFAULT_HEARTBEAT_MS,
  } = {}) {
    this.maxBuffer = maxBuffer;
    this.maxSubscribers = maxSubscribers;
    this.maxEventBytes = maxEventBytes;
    this.heartbeatMs = heartbeatMs;
    this.channels = new Map();
  }

  _channel(pluginId) {
    let ch = this.channels.get(pluginId);
    if (!ch) {
      ch = {
        seq: 0,
        buffer: [],
        subscribers: new Set(),
        heartbeat: null,
      };
      this.channels.set(pluginId, ch);
    }
    return ch;
  }

  _ensureHeartbeat(ch) {
    if (ch.heartbeat || !ch.subscribers.size || this.heartbeatMs <= 0) return;
    ch.heartbeat = setInterval(() => {
      for (const client of [...ch.subscribers]) {
        this._writeSafe(ch, client, ": ping\n\n");
      }
    }, this.heartbeatMs);
    ch.heartbeat.unref?.();
  }

  _stopHeartbeatIfIdle(ch) {
    if (ch.heartbeat && ch.subscribers.size === 0) {
      clearInterval(ch.heartbeat);
      ch.heartbeat = null;
    }
  }

  _removeSubscriber(ch, client) {
    if (!ch.subscribers.delete(client)) return;
    try {
      client.cleanup?.();
    } catch {
      /* ignore listener cleanup error */
    }
    this._stopHeartbeatIfIdle(ch);
  }

  _writeSafe(ch, client, chunk) {
    if (client.response.writableEnded || client.response.destroyed) {
      this._removeSubscriber(ch, client);
      return false;
    }
    try {
      client.response.write(chunk);
      return true;
    } catch {
      this._removeSubscriber(ch, client);
      return false;
    }
  }

  publish(pluginId, eventName, data = {}) {
    if (typeof eventName !== "string" || !EVENT_NAME_RE.test(eventName)) {
      throw fail("无效的插件事件名称");
    }
    let payloadJson;
    try {
      payloadJson = JSON.stringify(data === undefined ? null : data);
    } catch {
      throw fail("插件事件数据必须可序列化为 JSON");
    }
    if (payloadJson === undefined) payloadJson = "null";
    if (Buffer.byteLength(payloadJson, "utf8") > this.maxEventBytes) {
      throw fail(`插件事件负载超过上限（${this.maxEventBytes} 字节）`);
    }
    const ch = this._channel(pluginId);
    const entry = {
      seq: ++ch.seq,
      event: eventName,
      timestamp: new Date().toISOString(),
      payloadJson,
    };
    ch.buffer.push(entry);
    if (ch.buffer.length > this.maxBuffer) {
      ch.buffer.splice(0, ch.buffer.length - this.maxBuffer);
    }
    const frame = formatSseFrame(entry);
    for (const client of [...ch.subscribers]) {
      this._writeSafe(ch, client, frame);
    }
    return {
      seq: entry.seq,
      event: entry.event,
      timestamp: entry.timestamp,
      subscribers: ch.subscribers.size,
    };
  }

  subscribe(pluginId, request, response, { since = null, replay = false } = {}) {
    const ch = this._channel(pluginId);
    if (ch.subscribers.size >= this.maxSubscribers) {
      throw fail("插件实时订阅连接数已达上限", 429);
    }
    request?.socket?.setTimeout?.(0);
    response?.socket?.setTimeout?.(0);
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders?.();

    const client = { response, cleanup: null };
    const onClose = () => this._removeSubscriber(ch, client);
    request?.once?.("close", onClose);
    response?.once?.("close", onClose);
    client.cleanup = () => {
      request?.off?.("close", onClose);
      response?.off?.("close", onClose);
    };

    ch.subscribers.add(client);
    if (!this._writeSafe(ch, client, ": connected\n\n")) {
      return;
    }

    const sinceSeq = parseSince(since);
    const replayFrom = sinceSeq !== null ? sinceSeq : replay ? 0 : null;
    if (replayFrom !== null) {
      for (const entry of ch.buffer) {
        if (entry.seq > replayFrom) {
          if (!this._writeSafe(ch, client, formatSseFrame(entry))) return;
        }
      }
    }
    this._ensureHeartbeat(ch);
  }

  clearBuffer(pluginId) {
    const ch = this.channels.get(pluginId);
    if (!ch) return;
    ch.buffer.length = 0;
  }

  reset(pluginId) {
    const ch = this.channels.get(pluginId);
    if (!ch) return;
    ch.buffer.length = 0;
    for (const client of [...ch.subscribers]) {
      try {
        if (!client.response.writableEnded && !client.response.destroyed) {
          client.response.write("event: reset\ndata: {}\n\n");
          client.response.end();
        }
      } catch {
        /* ignore close errors */
      }
      this._removeSubscriber(ch, client);
    }
    this._stopHeartbeatIfIdle(ch);
  }

  closeAll() {
    for (const pluginId of [...this.channels.keys()]) {
      this.reset(pluginId);
    }
    this.channels.clear();
  }

  subscriberCount(pluginId) {
    return this.channels.get(pluginId)?.subscribers.size || 0;
  }

  bufferedCount(pluginId) {
    return this.channels.get(pluginId)?.buffer.length || 0;
  }
}

const VALID_BADGE_TONES = new Set(["neutral", "accent", "success", "warning", "danger"]);

export function createPluginEventsApi(eventHub, pluginId, isAlive = () => true) {
  const ensureAlive = () => {
    if (typeof isAlive === "function" && !isAlive()) {
      throw fail("插件已卸载或停用，不能继续推送事件", 409);
    }
  };
  return Object.freeze({
    publish(eventName, data = {}) {
      ensureAlive();
      return eventHub.publish(pluginId, eventName, data);
    },
    publishPanel(panel) {
      ensureAlive();
      if (!panel || typeof panel !== "object" || Array.isArray(panel)) {
        throw fail("panel 事件负载必须是对象");
      }
      return eventHub.publish(pluginId, "panel", {
        resultType: "panel/v1",
        ...panel,
      });
    },
    publishBadge(badge) {
      ensureAlive();
      if (!badge || typeof badge !== "object" || Array.isArray(badge)) {
        throw fail("badge 事件负载必须是对象");
      }
      const text = String(badge.text ?? "").trim();
      if (!text || text.length > 64) {
        throw fail("badge.text 必须为 1–64 字符的非空字符串");
      }
      const tone = VALID_BADGE_TONES.has(badge.tone) ? badge.tone : "neutral";
      return eventHub.publish(pluginId, "badge", { text, tone });
    },
    invalidate(detail = {}) {
      ensureAlive();
      return eventHub.publish(pluginId, "invalidate", detail || {});
    },
    clear() {
      ensureAlive();
      eventHub.clearBuffer(pluginId);
    },
  });
}
