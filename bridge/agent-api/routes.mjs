export function agentApiRoutes(service, { readJsonBody, jsonResponse }) {
  return async (request, response, url) => {
    if (!url.pathname.startsWith("/api/agent-api")) return false;
    try {
      response?.setHeader?.("Cache-Control", "no-store");
      if (url.pathname === "/api/agent-api" && request.method === "GET") {
        const host = String(url.searchParams.get("host") || "").trim();
        jsonResponse(response, 200, await service.readHost(host));
        return true;
      }
      if (request.method !== "POST") {
        jsonResponse(response, 405, { error: "不支持的请求方法" });
        return true;
      }
      const body = await readJsonBody(request);
      if (url.pathname === "/api/agent-api/save") {
        jsonResponse(response, 200, await service.saveProvider(body));
      } else if (url.pathname === "/api/agent-api/test") {
        jsonResponse(response, 200, await service.testProvider(body));
      } else if (url.pathname === "/api/agent-api/sync") {
        jsonResponse(response, 200, await service.syncProvider(body));
      } else {
        jsonResponse(response, 404, { error: "Agent API 配置接口不存在" });
      }
    } catch (error) {
      jsonResponse(response, 400, { error: error.message });
    }
    return true;
  };
}
