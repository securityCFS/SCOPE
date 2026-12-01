import { gunzipSync } from "node:zlib";
import WebSocket from "ws";
import {
  FRAME_METHOD_CONTROL,
  FRAME_METHOD_DATA,
  FrameAssembler,
  buildDataAckFrame,
  buildPingFrame,
  buildPongFrame,
  decodeFrame,
  getHeader,
} from "./pbbp2.mjs";

export const FEISHU_DOMAINS = Object.freeze({
  feishu: "https://open.feishu.cn",
  lark: "https://open.larksuite.com",
});

const TOKEN_EXPIRED_CODES = new Set([99991663, 99991668, 99991664]);

export function resolveFeishuBaseUrl(domain = "feishu") {
  return FEISHU_DOMAINS[domain] || FEISHU_DOMAINS.feishu;
}

export function normalizeMeetingNo(raw) {
  const digits = String(raw || "").replace(/[\s-]+/g, "").trim();
  if (!/^\d{9}$/.test(digits)) {
    throw new Error("请输入有效的 9 位飞书会议号（例如 123456789）");
  }
  return digits;
}

function formatFeishuApiError(endpoint, code, msg) {
  const detail = msg || `错误码 ${code}`;
  if (code === 121016) {
    return `飞书拒绝机器人入会（${code}）：请确认该会议已开启「AI 摘要」并允许「AI 代理/机器人加入会议」（${detail}）`;
  }
  if (code === 10003 || code === 10014) {
    return `飞书应用凭据无效（${code}）：请检查 App ID 与 App Secret（${detail}）`;
  }
  if (code === 99991672) {
    return `飞书应用缺少接口权限（${code}）：请在飞书开放平台开通 vc:meeting.bot.join:write / vc:meeting.message:write 并发布新版本（${detail}）`;
  }
  return `飞书接口 ${endpoint} 失败（${code}）：${detail}`;
}

/**
 * Feishu / Lark Open Platform REST client for VC Meeting Bot operations.
 */
export class FeishuApiClient {
  constructor({ appId, appSecret, domain = "feishu", fetchImpl = globalThis.fetch } = {}) {
    this.appId = String(appId || "").trim();
    this.appSecret = String(appSecret || "").trim();
    this.domain = domain;
    this.baseUrl = resolveFeishuBaseUrl(domain);
    this.fetchImpl = fetchImpl;
    this._token = "";
    this._tokenExpiresAt = 0;
    this._tokenInflight = null;
  }

  async _fetchJson(url, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs || 15_000);
    timeout.unref?.();
    try {
      const response = await this.fetchImpl(url, {
        ...options,
        signal: controller.signal,
      });
      const text = await response.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        throw new Error(`飞书接口返回非 JSON 响应（HTTP ${response.status}）`);
      }
      if (!response.ok && parsed?.code === undefined) {
        throw new Error(`飞书接口请求失败（HTTP ${response.status}）：${text.slice(0, 200)}`);
      }
      return parsed;
    } finally {
      clearTimeout(timeout);
    }
  }

  async getTenantAccessToken({ forceRefresh = false } = {}) {
    if (!this.appId || !this.appSecret) {
      throw new Error("请先在设置 → 插件中配置飞书 App ID 与 App Secret");
    }
    const now = Date.now();
    if (!forceRefresh && this._token && now < this._tokenExpiresAt) {
      return this._token;
    }
    if (this._tokenInflight) {
      return this._tokenInflight;
    }
    this._tokenInflight = (async () => {
      const body = await this._fetchJson(
        `${this.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
        },
      );
      if (body.code !== 0 || !body.tenant_access_token) {
        throw new Error(formatFeishuApiError("tenant_access_token", body.code, body.msg));
      }
      const expireSec = Math.max(60, Number(body.expire || 7200) - 120);
      this._token = body.tenant_access_token;
      this._tokenExpiresAt = Date.now() + expireSec * 1000;
      return this._token;
    })();
    try {
      return await this._tokenInflight;
    } finally {
      this._tokenInflight = null;
    }
  }

  async request(method, pathname, { query = null, body = null } = {}, retryToken = true) {
    const token = await this.getTenantAccessToken();
    const url = new URL(`${this.baseUrl}${pathname}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }
    const res = await this._fetchJson(url.toString(), {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
    });
    if (retryToken && TOKEN_EXPIRED_CODES.has(res?.code)) {
      this._token = "";
      this._tokenExpiresAt = 0;
      return this.request(method, pathname, { query, body }, false);
    }
    if (res?.code !== 0) {
      throw new Error(formatFeishuApiError(pathname, res?.code, res?.msg));
    }
    return res.data ?? {};
  }

  async fetchWsEndpoint() {
    if (!this.appId || !this.appSecret) {
      throw new Error("请先配置飞书 App ID 与 App Secret");
    }
    const res = await this._fetchJson(`${this.baseUrl}/callback/ws/endpoint`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        locale: "zh",
      },
      body: JSON.stringify({
        AppID: this.appId,
        AppSecret: this.appSecret,
      }),
    });
    if (res?.code !== 0 || !res?.data?.URL) {
      throw new Error(formatFeishuApiError("/callback/ws/endpoint", res?.code, res?.msg));
    }
    return {
      url: res.data.URL,
      clientConfig: res.data.ClientConfig || {},
    };
  }

  async joinMeeting({ meetingNo, password = "" }) {
    const cleanNo = normalizeMeetingNo(meetingNo);
    const payload = {
      join_type: 1,
      join_identify: { meeting_no: cleanNo },
      ...(String(password || "").trim() ? { password: String(password).trim() } : {}),
    };
    const data = await this.request("POST", "/open-apis/vc/v1/bots/join", { body: payload });
    const meetingId = String(
      data?.meeting_id || data?.meeting?.id || data?.id || "",
    ).trim();
    return {
      meetingId,
      meetingNo: cleanNo,
      topic: String(data?.meeting?.topic || data?.topic || "").trim(),
      raw: data,
    };
  }

  async leaveMeeting({ meetingId }) {
    const id = String(meetingId || "").trim();
    if (!id) throw new Error("缺少有效的 meeting_id");
    return this.request("POST", "/open-apis/vc/v1/bots/leave", {
      body: { meeting_id: id },
    });
  }

  async sendMeetingMessage({ meetingId, text }) {
    const id = String(meetingId || "").trim();
    const contentText = String(text || "").trim();
    if (!id) throw new Error("当前没有已加入的飞书会议（缺少 meeting_id）");
    if (!contentText) throw new Error("发送内容不能为空");
    const clipped =
      contentText.length > 2000 ? `${contentText.slice(0, 1990)}…[已截断]` : contentText;
    return this.request("POST", "/open-apis/vc/v1/bots/message", {
      body: {
        meeting_id: id,
        msg_type: "text",
        content: { text: clipped },
      },
    });
  }

  async listMeetingEvents({ meetingId, startTime = "", endTime = "", pageToken = "", pageSize = 50 }) {
    const id = String(meetingId || "").trim();
    if (!id) throw new Error("缺少有效的 meeting_id");
    return this.request("GET", "/open-apis/vc/v1/bots/events", {
      query: {
        meeting_id: id,
        ...(startTime ? { start_time: startTime } : {}),
        ...(endTime ? { end_time: endTime } : {}),
        ...(pageToken ? { page_token: pageToken } : {}),
        page_size: Math.max(10, Math.min(100, Number(pageSize) || 50)),
      },
    });
  }
}

/**
 * Feishu WebSocket Long Connection client using pbbp2 binary framing over ws.
 * Automatically acknowledges DATA events within milliseconds to satisfy Feishu's 3s ACK SLA.
 */
export class FeishuWsClient {
  constructor({
    apiClient,
    WebSocketImpl = WebSocket,
    onEvent = () => {},
    onStatusChange = () => {},
    minReconnectMs = 2_000,
    maxReconnectMs = 60_000,
  }) {
    this.apiClient = apiClient;
    this.WebSocketImpl = WebSocketImpl;
    this.onEvent = onEvent;
    this.onStatusChange = onStatusChange;
    this.minReconnectMs = minReconnectMs;
    this.maxReconnectMs = maxReconnectMs;

    this.state = "disconnected";
    this.lastError = null;
    this.lastConnectedAt = null;
    this.lastEventAt = null;
    this.eventCount = 0;

    this._running = false;
    this._ws = null;
    this._pingTimer = null;
    this._reconnectTimer = null;
    this._pingIntervalSec = 120;
    this._serviceId = 0;
    this._seq = 1n;
    this._attempt = 0;
    this._assembler = new FrameAssembler();
  }

  getState() {
    return {
      state: this.state,
      lastError: this.lastError,
      lastConnectedAt: this.lastConnectedAt,
      lastEventAt: this.lastEventAt,
      eventCount: this.eventCount,
    };
  }

  _setState(nextState, error = null) {
    this.state = nextState;
    this.lastError = error;
    try {
      this.onStatusChange(this.getState());
    } catch {
      /* ignore listener errors */
    }
  }

  _clearTimers() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _closeSocket() {
    const ws = this._ws;
    this._ws = null;
    if (!ws) return;
    try {
      ws.removeAllListeners?.();
    } catch {
      /* ignore */
    }
    try {
      if (ws.readyState === 1 || ws.readyState === 0) {
        ws.close();
      }
    } catch {
      try {
        ws.terminate?.();
      } catch {
        /* ignore */
      }
    }
  }

  _startPing() {
    if (this._pingTimer) clearInterval(this._pingTimer);
    const ms = Math.max(15, Number(this._pingIntervalSec) || 120) * 1000;
    this._pingTimer = setInterval(() => {
      if (this._ws && this._ws.readyState === 1) {
        try {
          this._ws.send(buildPingFrame(this._serviceId, this._seq++));
        } catch {
          /* socket close event will schedule reconnect */
        }
      }
    }, ms);
    this._pingTimer.unref?.();
  }

  _scheduleReconnect(reason) {
    if (!this._running) return;
    this._clearTimers();
    this._closeSocket();
    const delay = Math.min(
      this.maxReconnectMs,
      Math.round(this.minReconnectMs * Math.pow(2, Math.min(this._attempt, 5))),
    );
    this._attempt++;
    this._setState("reconnecting", reason || this.lastError);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._running) {
        void this._connect();
      }
    }, delay);
    this._reconnectTimer.unref?.();
  }

  _handleBinaryMessage(rawData) {
    const startedAt = Date.now();
    let frame;
    try {
      const buf = Buffer.isBuffer(rawData)
        ? rawData
        : Array.isArray(rawData)
          ? Buffer.concat(rawData)
          : Buffer.from(rawData);
      frame = decodeFrame(buf);
    } catch (err) {
      this.lastError = `pbbp2 帧解析失败：${err.message}`;
      return;
    }

    const msgType = getHeader(frame, "type");
    if (frame.method === FRAME_METHOD_CONTROL) {
      if (msgType === "ping" && this._ws?.readyState === 1) {
        try {
          this._ws.send(buildPongFrame(frame));
        } catch {
          /* ignore */
        }
      } else if (msgType === "pong" && frame.payload?.length) {
        try {
          const cfg = JSON.parse(frame.payload.toString("utf8"));
          if (Number.isFinite(cfg?.PingInterval) && cfg.PingInterval >= 15) {
            const changed = cfg.PingInterval !== this._pingIntervalSec;
            this._pingIntervalSec = cfg.PingInterval;
            if (changed) this._startPing();
          }
        } catch {
          /* ignore non-json pong */
        }
      }
      return;
    }

    if (frame.method !== FRAME_METHOD_DATA) {
      return;
    }

    let assembled;
    try {
      assembled = this._assembler.push(frame);
    } catch (err) {
      this.lastError = err.message;
      return;
    }
    if (assembled === null) {
      // Waiting for remaining chunks
      return;
    }

    let payloadBuf = assembled;
    if (frame.payloadEncoding === "gzip" && payloadBuf.length > 0) {
      try {
        payloadBuf = gunzipSync(payloadBuf);
      } catch (err) {
        this.lastError = `pbbp2 gzip 解压失败：${err.message}`;
        return;
      }
    }

    let parsed = null;
    try {
      parsed = payloadBuf.length ? JSON.parse(payloadBuf.toString("utf8")) : {};
    } catch (err) {
      this.lastError = `飞书事件 JSON 解析失败：${err.message}`;
      return;
    }

    // Immediately ACK within Feishu's 3-second SLA before running downstream handlers
    if (this._ws?.readyState === 1) {
      try {
        const ack = buildDataAckFrame(frame, {
          code: 200,
          bizRtMs: Math.max(1, Date.now() - startedAt),
        });
        this._ws.send(ack);
      } catch {
        /* ignore send failure */
      }
    }

    this.eventCount++;
    this.lastEventAt = new Date().toISOString();
    Promise.resolve(
      this.onEvent(parsed, {
        type: msgType,
        messageId: getHeader(frame, "message_id"),
        traceId: getHeader(frame, "trace_id"),
      }),
    ).catch((err) => {
      this.lastError = err instanceof Error ? err.message : String(err);
    });
  }

  async _connect() {
    if (!this._running) return;
    this._clearTimers();
    this._closeSocket();
    this._setState("connecting", null);

    let endpoint;
    try {
      endpoint = await this.apiClient.fetchWsEndpoint();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this._scheduleReconnect(msg);
      return;
    }
    if (!this._running) return;

    try {
      const parsedUrl = new URL(endpoint.url);
      this._serviceId = Number.parseInt(parsedUrl.searchParams.get("service_id") || "0", 10) || 0;
    } catch {
      this._serviceId = 0;
    }
    if (Number.isFinite(endpoint.clientConfig?.PingInterval) && endpoint.clientConfig.PingInterval >= 15) {
      this._pingIntervalSec = endpoint.clientConfig.PingInterval;
    }

    let ws;
    try {
      ws = new this.WebSocketImpl(endpoint.url);
    } catch (err) {
      this._scheduleReconnect(err instanceof Error ? err.message : String(err));
      return;
    }
    this._ws = ws;

    ws.on("open", () => {
      if (!this._running || this._ws !== ws) return;
      this._attempt = 0;
      this.lastConnectedAt = new Date().toISOString();
      this._startPing();
      this._setState("connected", null);
    });

    ws.on("message", (data) => {
      if (!this._running || this._ws !== ws) return;
      this._handleBinaryMessage(data);
    });

    ws.on("error", (err) => {
      if (!this._running || this._ws !== ws) return;
      const msg = err instanceof Error ? err.message : String(err);
      this._scheduleReconnect(`WebSocket 错误：${msg}`);
    });

    ws.on("close", (code, reasonBuf) => {
      if (!this._running || this._ws !== ws) return;
      const reason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString("utf8") : String(reasonBuf || "");
      this._scheduleReconnect(`长连接已断开（code=${code}${reason ? `, ${reason}` : ""}）`);
    });
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._attempt = 0;
    void this._connect();
  }

  reconnect() {
    this._running = true;
    this._attempt = 0;
    void this._connect();
  }

  stop() {
    this._running = false;
    this._clearTimers();
    this._closeSocket();
    this._assembler.clear();
    this._setState("disconnected", null);
  }
}
