export function subagentRoutes(
  service,
  { readJsonBody, jsonResponse, trustedOrigins = new Set(), mcpServerPath = "" } = {},
) {
  function isAuthorized(request) {
    const origin = request.headers.origin;
    if (origin && trustedOrigins.has(origin)) return true;
    if (service.verifyToken(request.headers["x-scope-subagent-token"])) return true;
    // Allow read-only local GETs from same-loopback tooling/browser without Origin
    if (["GET", "HEAD"].includes(request.method || "") && !origin) return true;
    return false;
  }

  return async (request, response, url) => {
    if (!url.pathname.startsWith("/api/subagents")) return false;
    if (!isAuthorized(request)) {
      jsonResponse(response, 403, { error: "未授权的 Subagent 控制请求（缺少有效凭证）" });
      return true;
    }
    try {
      if (url.pathname === "/api/subagents" && request.method === "GET") {
        response.setHeader("Cache-Control", "no-store");
        const items = await service.list({
          parentKey: url.searchParams.get("parentKey") || "",
          parentSessionId: url.searchParams.get("parentSessionId") || "",
          parentProvider: url.searchParams.get("parentProvider") || "",
          host: url.searchParams.get("host") || "",
          includeCompleted: url.searchParams.get("includeCompleted") !== "0",
        });
        jsonResponse(response, 200, { subagents: items });
        return true;
      }
      if (url.pathname === "/api/subagents/mcp-info" && request.method === "GET") {
        jsonResponse(response, 200, {
          mcpServerPath,
          maxDepth: service.maxDepth,
          maxConcurrentPerParent: service.maxConcurrentPerParent,
        });
        return true;
      }
      if (url.pathname === "/api/subagents/spawn" && request.method === "POST") {
        const body = await readJsonBody(request);
        const created = await service.spawn(body);
        jsonResponse(response, 201, { ok: true, subagent: created });
        return true;
      }
      if (url.pathname === "/api/subagents/wait" && request.method === "POST") {
        const body = await readJsonBody(request);
        const waited = await service.wait(body);
        jsonResponse(response, 200, waited);
        return true;
      }

      const match = url.pathname.match(/^\/api\/subagents\/([^/]+)(?:\/(workflow|diff|message|permission|cancel))?$/);
      if (!match) {
        jsonResponse(response, 404, { error: "接口不存在" });
        return true;
      }
      const subagentId = decodeURIComponent(match[1]);
      const action = match[2] || "";

      if (!action && request.method === "GET") {
        response.setHeader("Cache-Control", "no-store");
        jsonResponse(response, 200, { subagent: await service.get(subagentId) });
        return true;
      }
      if (action === "workflow" && request.method === "GET") {
        response.setHeader("Cache-Control", "no-store");
        jsonResponse(response, 200, await service.workflow(subagentId));
        return true;
      }
      if (action === "diff" && request.method === "GET") {
        response.setHeader("Cache-Control", "no-store");
        const mode = url.searchParams.get("action") || "stat";
        jsonResponse(response, 200, await service.diff(subagentId, { action: mode }));
        return true;
      }
      if (action === "diff" && request.method === "POST") {
        const body = await readJsonBody(request);
        jsonResponse(response, 200, await service.diff(subagentId, body));
        return true;
      }
      if (action === "message" && request.method === "POST") {
        const body = await readJsonBody(request);
        jsonResponse(response, 200, await service.send(subagentId, body));
        return true;
      }
      if (action === "permission" && request.method === "POST") {
        const body = await readJsonBody(request);
        jsonResponse(response, 200, await service.approvePermission(subagentId, body));
        return true;
      }
      if (action === "cancel" && request.method === "POST") {
        const body = await readJsonBody(request);
        jsonResponse(response, 200, await service.cancel(subagentId, body));
        return true;
      }

      jsonResponse(response, 405, { error: "不支持的请求方法" });
    } catch (error) {
      jsonResponse(response, error.statusCode || 400, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  };
}
