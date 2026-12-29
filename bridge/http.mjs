import { gzipSync } from "node:zlib";

const GZIP_MIN_BYTES = 4096;

const PEEKED_JSON_BODY = Symbol.for("scope.peekedJsonBody");

/**
 * Reads the JSON body once and remembers it on the request, so a router that
 * must inspect the body (e.g. peer federation) can still hand the request to
 * the normal handler, whose own `readJsonBody` call returns the same object.
 */
export async function peekJsonBody(request) {
  if (Object.hasOwn(request, PEEKED_JSON_BODY)) return request[PEEKED_JSON_BODY];
  const body = await readJsonBody(request);
  request[PEEKED_JSON_BODY] = body;
  return body;
}

export async function readJsonBody(request, { maxBytes = 256000 } = {}) {
  if (Object.hasOwn(request, PEEKED_JSON_BODY)) return request[PEEKED_JSON_BODY];
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 256000;
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit)
      throw Object.assign(new Error("请求内容过大"), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("请求必须是有效 JSON"), { statusCode: 400 });
  }
}

export function jsonResponse(response, status, body) {
  const payload = JSON.stringify(body);
  const acceptEncoding = String(response?.req?.headers?.["accept-encoding"] || "");
  if (payload.length >= GZIP_MIN_BYTES && /\bgzip\b/i.test(acceptEncoding)) {
    const compressed = gzipSync(Buffer.from(payload, "utf8"), { level: 1 });
    const prevVary = response.getHeader?.("Vary");
    const varyList = String(prevVary || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!varyList.some((v) => v.toLowerCase() === "accept-encoding")) {
      varyList.push("Accept-Encoding");
    }
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Encoding": "gzip",
      "Content-Length": String(compressed.length),
      Vary: varyList.join(", "),
    });
    response.end(compressed);
    return;
  }
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(payload);
}

export function requestHandler(
  handle,
  { host, trustedOrigins, onError = console.error },
) {
  return async (request, response) => {
    try {
      const origin = request.headers.origin;
      if (origin && trustedOrigins.has(origin)) {
        response.setHeader("Access-Control-Allow-Origin", origin);
        response.setHeader("Vary", "Origin");
      }
      response.setHeader("Access-Control-Allow-Headers", "Content-Type, Last-Event-ID, If-None-Match");
      response.setHeader("Access-Control-Expose-Headers", "ETag");
      response.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
      if (request.method === "OPTIONS") {
        response.writeHead(204);
        response.end();
        return;
      }
      if (
        !["GET", "HEAD"].includes(request.method || "") &&
        origin &&
        !trustedOrigins.has(origin)
      ) {
        jsonResponse(response, 403, {
          error: "拒绝来自非本机 SCOPE 页面的位置写入",
        });
        return;
      }
      const url = new URL(
        request.url || "/",
        `http://${request.headers.host || host}`,
      );
      await handle(request, response, url);
    } catch (error) {
      onError("[scope-http] request failed", error.message);
      if (response.headersSent) {
        response.destroy();
        return;
      }
      jsonResponse(response, error.statusCode || 500, {
        error: error.statusCode ? error.message : "请求处理失败，请重试",
      });
    }
  };
}
