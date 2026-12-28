export function subagentRoutes(
  service,
  { readJsonBody, jsonResponse, trustedOrigins = new Set(), mcpServerPath = "" } = {},
) {
  function isAuthorized(request, pathname) {
    const origin = request.headers.origin;
    const tokenHeader = request.headers["x-scope-subagent-token"];
    if (origin && !trustedOrigins.has(origin)) return false;
    if (tokenHeader !== undefined && !service.verifyToken(tokenHeader)) return false;
    if (origin && trustedOrigins.has(origin)) return true;
    if (service.verifyToken(tokenHeader)) return true;
    // Allow read-only local GET/HEAD and gateway-authenticated loopback UI control POSTs
    // (private-gateway validates session cookie + CSRF, then strips browser Origin before proxying to 127.0.0.1:4815).
    // Keep POST /api/subagents/spawn strictly requiring a trusted browser Origin or the 0600 local token.
    if (["GET", "HEAD"].includes(request.method || "")) return true;
    if (pathname === "/api/subagents/spawn") return false;
    return !origin;
  }

  return async (request, response, url) => {
    if (!url.pathname.startsWith("/api/subagents")) return false;
    if (!isAuthorized(request, url.pathname)) {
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
      if (url.pathname === "/api/subagents/summary" && request.method === "GET") {
        response.setHeader("Cache-Control", "no-store");
        const summary = await service.summary({
          host: url.searchParams.get("host") || "",
          parentKey: url.searchParams.get("parentKey") || "",
          parentSessionId: url.searchParams.get("parentSessionId") || "",
          parentProvider: url.searchParams.get("parentProvider") || "",
        });
        jsonResponse(response, 200, summary);
        return true;
      }
      if (url.pathname === "/api/subagents/cleanup" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await service.cleanup(body);
        jsonResponse(response, 200, result);
        return true;
      }
      if (url.pathname === "/api/subagents/models" && request.method === "GET") {
        response.setHeader("Cache-Control", "no-store");
        const catalog = await service.listModels({
          host: url.searchParams.get("host") || "",
          provider: url.searchParams.get("provider") || "",
          agyProfile: url.searchParams.get("agyProfile") || "",
          refresh:
            url.searchParams.get("refresh") === "1" ||
            url.searchParams.get("refresh") === "true",
        });
        jsonResponse(response, 200, catalog);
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
      if (!action && request.method === "DELETE") {
        const cleanupWorktrees = url.searchParams.get("cleanupWorktrees") !== "0";
        const forceDirtyWorktrees =
          url.searchParams.get("forceDirtyWorktrees") === "1" ||
          url.searchParams.get("forceDirtyWorktrees") === "true";
        const keepDirtyWorktreeRecords =
          url.searchParams.get("keepDirtyWorktreeRecords") !== "0";
        const result = await service.cleanup({
          subagentId,
          cleanupWorktrees,
          forceDirtyWorktrees,
          keepDirtyWorktreeRecords,
        });
        jsonResponse(response, 200, result);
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
