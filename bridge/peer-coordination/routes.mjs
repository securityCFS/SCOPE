import { cloneDefaultPeerCoordPolicy } from "../../lib/peer-coordination.js";

export function peerCoordinationRoutes(
  service,
  {
    readJsonBody,
    jsonResponse,
    trustedOrigins = new Set(),
    verifyToken = () => false,
  } = {},
) {
  function isAuthorized(request, pathname) {
    const origin = request.headers.origin;
    const tokenHeader = request.headers["x-scope-subagent-token"];
    if (origin && !trustedOrigins.has(origin)) return false;
    if (tokenHeader !== undefined && !verifyToken(tokenHeader)) return false;
    if (origin && trustedOrigins.has(origin)) return true;
    if (verifyToken(tokenHeader)) return true;
    if (["GET", "HEAD"].includes(request.method || "")) return true;
    // Require trusted browser Origin or local 0600 MCP token for active peer ask/reply,
    // while allowing gateway-authenticated loopback UI config saves (Origin stripped).
    if (
      pathname === "/api/peer-coordination/ask" ||
      pathname === "/api/peer-coordination/reply"
    ) {
      return false;
    }
    return !origin;
  }

  return async (request, response, url) => {
    if (!url.pathname.startsWith("/api/peer-coordination")) return false;
    if (!isAuthorized(request, url.pathname)) {
      jsonResponse(response, 403, {
        error: "未授权的跨会话协调请求（缺少有效凭证）",
      });
      return true;
    }

    try {
      if (url.pathname === "/api/peer-coordination/config" && request.method === "GET") {
        response.setHeader("Cache-Control", "no-store");
        jsonResponse(response, 200, {
          policy: service.getPolicy(),
          defaults: cloneDefaultPeerCoordPolicy(),
          liveCounts: service.liveOverviewCounts(),
          recentInquiries: service.recentInquiries(15),
        });
        return true;
      }
      if (
        url.pathname === "/api/peer-coordination/config" &&
        (request.method === "POST" || request.method === "PUT")
      ) {
        const body = await readJsonBody(request);
        const policy = await service.updatePolicy(body?.policy ?? body);
        jsonResponse(response, 200, {
          ok: true,
          policy,
          liveCounts: service.liveOverviewCounts(),
        });
        return true;
      }
      if (url.pathname === "/api/peer-coordination/reset" && request.method === "POST") {
        const policy = await service.resetPolicy();
        jsonResponse(response, 200, {
          ok: true,
          policy,
          liveCounts: service.liveOverviewCounts(),
        });
        return true;
      }
      if (url.pathname === "/api/peer-coordination/inquiries" && request.method === "GET") {
        response.setHeader("Cache-Control", "no-store");
        const limit = Number(url.searchParams.get("limit") || 20);
        jsonResponse(response, 200, {
          inquiries: service.recentInquiries(limit),
        });
        return true;
      }
      if (url.pathname === "/api/peer-coordination/peers" && request.method === "POST") {
        const body = await readJsonBody(request);
        jsonResponse(response, 200, service.listPeers(body || {}));
        return true;
      }
      if (url.pathname === "/api/peer-coordination/peek" && request.method === "POST") {
        const body = await readJsonBody(request);
        jsonResponse(response, 200, await service.peekPeers(body || {}));
        return true;
      }
      if (url.pathname === "/api/peer-coordination/ask" && request.method === "POST") {
        const body = await readJsonBody(request);
        jsonResponse(response, 200, await service.askPeers(body || {}));
        return true;
      }
      if (url.pathname === "/api/peer-coordination/reply" && request.method === "POST") {
        const body = await readJsonBody(request);
        jsonResponse(response, 200, service.replyInquiry(body || {}));
        return true;
      }
      jsonResponse(response, 404, { error: "接口不存在" });
    } catch (error) {
      jsonResponse(response, error.statusCode || 400, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  };
}
