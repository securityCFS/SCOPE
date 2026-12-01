/**
 * Zero-dependency Protobuf Binary Protocol v2 (pbbp2) codec for Feishu / Lark
 * WebSocket long connections.
 *
 * Wire schema (proto3):
 *   message Header { string key = 1; string value = 2; }
 *   message Frame {
 *     uint64 seq_id = 1;
 *     uint64 log_id = 2;
 *     int32  service = 3;
 *     int32  method = 4;             // 0 = CONTROL, 1 = DATA
 *     repeated Header headers = 5;
 *     string payload_encoding = 6;
 *     string payload_type = 7;
 *     bytes  payload = 8;
 *     string log_id_new = 9;
 *   }
 */

export const FRAME_METHOD_CONTROL = 0;
export const FRAME_METHOD_DATA = 1;

const WIRE_VARINT = 0;
const WIRE_64BIT = 1;
const WIRE_LENGTH_DELIMITED = 2;
const WIRE_32BIT = 5;

const MAX_VARINT_BYTES = 10;
const MAX_CHUNKS_PER_MESSAGE = 128;
const CHUNK_TTL_MS = 15_000;

function encodeVarintBigInt(value) {
  let v = BigInt.asUintN(64, BigInt(value));
  const out = [];
  while (v > 0x7fn) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function decodeVarintBigInt(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  let count = 0;
  while (pos < buf.length) {
    if (++count > MAX_VARINT_BYTES) {
      throw new Error("pbbp2 varint 超过 64 位上限");
    }
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
  }
  throw new Error("pbbp2 varint 截断");
}

function encodeTag(fieldNumber, wireType) {
  return encodeVarintBigInt((BigInt(fieldNumber) << 3n) | BigInt(wireType));
}

function encodeBytesField(fieldNumber, bytes) {
  const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return Buffer.concat([
    encodeTag(fieldNumber, WIRE_LENGTH_DELIMITED),
    encodeVarintBigInt(payload.length),
    payload,
  ]);
}

function encodeStringField(fieldNumber, value) {
  if (!value) return null;
  return encodeBytesField(fieldNumber, Buffer.from(String(value), "utf8"));
}

function skipUnknownField(buf, offset, wireType) {
  if (wireType === WIRE_VARINT) {
    return decodeVarintBigInt(buf, offset).nextOffset;
  }
  if (wireType === WIRE_64BIT) {
    if (offset + 8 > buf.length) throw new Error("pbbp2 64-bit 字段截断");
    return offset + 8;
  }
  if (wireType === WIRE_LENGTH_DELIMITED) {
    const { value: lenBig, nextOffset } = decodeVarintBigInt(buf, offset);
    const len = Number(lenBig);
    if (!Number.isSafeInteger(len) || len < 0 || nextOffset + len > buf.length) {
      throw new Error("pbbp2 变长字段越界");
    }
    return nextOffset + len;
  }
  if (wireType === WIRE_32BIT) {
    if (offset + 4 > buf.length) throw new Error("pbbp2 32-bit 字段截断");
    return offset + 4;
  }
  throw new Error(`不支持的 pbbp2 wireType: ${wireType}`);
}

function encodeHeader(header) {
  const parts = [];
  const k = encodeStringField(1, header?.key ?? "");
  const v = encodeStringField(2, header?.value ?? "");
  if (k) parts.push(k);
  if (v) parts.push(v);
  return Buffer.concat(parts);
}

function decodeHeader(buf) {
  let key = "";
  let value = "";
  let pos = 0;
  while (pos < buf.length) {
    const tag = decodeVarintBigInt(buf, pos);
    pos = tag.nextOffset;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 0x7n);
    if ((fieldNumber === 1 || fieldNumber === 2) && wireType === WIRE_LENGTH_DELIMITED) {
      const len = decodeVarintBigInt(buf, pos);
      const byteLen = Number(len.value);
      pos = len.nextOffset;
      if (!Number.isSafeInteger(byteLen) || byteLen < 0 || pos + byteLen > buf.length) {
        throw new Error("pbbp2 Header 字符串越界");
      }
      const str = buf.subarray(pos, pos + byteLen).toString("utf8");
      pos += byteLen;
      if (fieldNumber === 1) key = str;
      else value = str;
    } else {
      pos = skipUnknownField(buf, pos, wireType);
    }
  }
  return { key, value };
}

export function encodeFrame(frame = {}) {
  const parts = [];
  const seqId = BigInt(frame.seqId ?? 0n);
  if (seqId !== 0n) {
    parts.push(encodeTag(1, WIRE_VARINT), encodeVarintBigInt(seqId));
  }
  const logId = BigInt(frame.logId ?? 0n);
  if (logId !== 0n) {
    parts.push(encodeTag(2, WIRE_VARINT), encodeVarintBigInt(logId));
  }
  const service = Number(frame.service ?? 0);
  if (service !== 0) {
    parts.push(encodeTag(3, WIRE_VARINT), encodeVarintBigInt(service));
  }
  const method = Number(frame.method ?? 0);
  if (method !== 0) {
    parts.push(encodeTag(4, WIRE_VARINT), encodeVarintBigInt(method));
  }
  if (Array.isArray(frame.headers)) {
    for (const h of frame.headers) {
      parts.push(encodeBytesField(5, encodeHeader(h)));
    }
  }
  const enc = encodeStringField(6, frame.payloadEncoding);
  if (enc) parts.push(enc);
  const ptype = encodeStringField(7, frame.payloadType);
  if (ptype) parts.push(ptype);
  if (frame.payload && frame.payload.length > 0) {
    parts.push(encodeBytesField(8, frame.payload));
  }
  const logIdNew = encodeStringField(9, frame.logIdNew);
  if (logIdNew) parts.push(logIdNew);
  return Buffer.concat(parts);
}

export function decodeFrame(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const frame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
    payloadEncoding: "",
    payloadType: "",
    payload: null,
    logIdNew: "",
  };
  let pos = 0;
  while (pos < buf.length) {
    const tag = decodeVarintBigInt(buf, pos);
    pos = tag.nextOffset;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 0x7n);

    if (fieldNumber === 1 && wireType === WIRE_VARINT) {
      const v = decodeVarintBigInt(buf, pos);
      frame.seqId = v.value;
      pos = v.nextOffset;
    } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
      const v = decodeVarintBigInt(buf, pos);
      frame.logId = v.value;
      pos = v.nextOffset;
    } else if (fieldNumber === 3 && wireType === WIRE_VARINT) {
      const v = decodeVarintBigInt(buf, pos);
      frame.service = Number(BigInt.asIntN(32, v.value));
      pos = v.nextOffset;
    } else if (fieldNumber === 4 && wireType === WIRE_VARINT) {
      const v = decodeVarintBigInt(buf, pos);
      frame.method = Number(BigInt.asIntN(32, v.value));
      pos = v.nextOffset;
    } else if (fieldNumber === 5 && wireType === WIRE_LENGTH_DELIMITED) {
      const len = decodeVarintBigInt(buf, pos);
      const byteLen = Number(len.value);
      pos = len.nextOffset;
      if (!Number.isSafeInteger(byteLen) || byteLen < 0 || pos + byteLen > buf.length) {
        throw new Error("pbbp2 Header 字段越界");
      }
      frame.headers.push(decodeHeader(buf.subarray(pos, pos + byteLen)));
      pos += byteLen;
    } else if (
      (fieldNumber === 6 || fieldNumber === 7 || fieldNumber === 9) &&
      wireType === WIRE_LENGTH_DELIMITED
    ) {
      const len = decodeVarintBigInt(buf, pos);
      const byteLen = Number(len.value);
      pos = len.nextOffset;
      if (!Number.isSafeInteger(byteLen) || byteLen < 0 || pos + byteLen > buf.length) {
        throw new Error("pbbp2 字符串字段越界");
      }
      const str = buf.subarray(pos, pos + byteLen).toString("utf8");
      pos += byteLen;
      if (fieldNumber === 6) frame.payloadEncoding = str;
      else if (fieldNumber === 7) frame.payloadType = str;
      else frame.logIdNew = str;
    } else if (fieldNumber === 8 && wireType === WIRE_LENGTH_DELIMITED) {
      const len = decodeVarintBigInt(buf, pos);
      const byteLen = Number(len.value);
      pos = len.nextOffset;
      if (!Number.isSafeInteger(byteLen) || byteLen < 0 || pos + byteLen > buf.length) {
        throw new Error("pbbp2 payload 字段越界");
      }
      frame.payload = Buffer.from(buf.subarray(pos, pos + byteLen));
      pos += byteLen;
    } else {
      pos = skipUnknownField(buf, pos, wireType);
    }
  }
  return frame;
}

export function getHeader(frame, key) {
  if (!Array.isArray(frame?.headers)) return "";
  const hit = frame.headers.find((h) => h.key === key);
  return hit ? hit.value : "";
}

export function upsertHeader(headers, key, value) {
  const next = Array.isArray(headers) ? headers.map((h) => ({ ...h })) : [];
  const idx = next.findIndex((h) => h.key === key);
  if (idx >= 0) next[idx].value = String(value);
  else next.push({ key, value: String(value) });
  return next;
}

export function buildPingFrame(serviceId, seqId = 0n) {
  return encodeFrame({
    seqId,
    logId: 0n,
    service: Number(serviceId) || 0,
    method: FRAME_METHOD_CONTROL,
    headers: [{ key: "type", value: "ping" }],
  });
}

export function buildPongFrame(incomingFrame) {
  return encodeFrame({
    seqId: incomingFrame.seqId ?? 0n,
    logId: incomingFrame.logId ?? 0n,
    service: incomingFrame.service ?? 0,
    method: FRAME_METHOD_CONTROL,
    headers: upsertHeader(incomingFrame.headers, "type", "pong"),
  });
}

export function buildDataAckFrame(incomingFrame, { code = 200, bizRtMs = 1 } = {}) {
  const headers = upsertHeader(
    incomingFrame.headers,
    "biz_rt",
    String(Math.max(0, Math.round(bizRtMs))),
  );
  return encodeFrame({
    seqId: incomingFrame.seqId ?? 0n,
    logId: incomingFrame.logId ?? 0n,
    service: incomingFrame.service ?? 0,
    method: FRAME_METHOD_DATA,
    headers,
    payloadEncoding: "",
    payloadType: "application/json",
    payload: Buffer.from(JSON.stringify({ code }), "utf8"),
    logIdNew: incomingFrame.logIdNew || "",
  });
}

/** Reassembles multi-chunk pbbp2 DATA payloads keyed by message_id. */
export class FrameAssembler {
  constructor({ ttlMs = CHUNK_TTL_MS } = {}) {
    this.ttlMs = ttlMs;
    this.pending = new Map();
  }

  _prune(now) {
    for (const [key, item] of this.pending.entries()) {
      if (now - item.updatedAt > this.ttlMs) {
        this.pending.delete(key);
      }
    }
  }

  push(frame, now = Date.now()) {
    const sum = Number.parseInt(getHeader(frame, "sum") || "1", 10);
    const seq = Number.parseInt(getHeader(frame, "seq") || "0", 10);
    const messageId = getHeader(frame, "message_id");
    const chunk = frame.payload ? Buffer.from(frame.payload) : Buffer.alloc(0);

    if (!Number.isFinite(sum) || sum <= 1 || !messageId) {
      return chunk;
    }
    if (sum > MAX_CHUNKS_PER_MESSAGE || !Number.isFinite(seq) || seq < 0 || seq >= sum) {
      throw new Error("pbbp2 分片元数据无效");
    }

    this._prune(now);
    let entry = this.pending.get(messageId);
    if (!entry || entry.sum !== sum) {
      entry = { sum, parts: new Array(sum).fill(null), received: 0, updatedAt: now };
      this.pending.set(messageId, entry);
    }
    if (entry.parts[seq] === null) {
      entry.received++;
    }
    entry.parts[seq] = chunk;
    entry.updatedAt = now;

    if (entry.received < entry.sum) {
      return null;
    }
    this.pending.delete(messageId);
    return Buffer.concat(entry.parts);
  }

  clear() {
    this.pending.clear();
  }
}
