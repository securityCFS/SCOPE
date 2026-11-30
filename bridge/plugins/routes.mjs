import { jsonResponse, readJsonBody } from "../http.mjs";

export function pluginRoutes(registry) {
  return async (request, response, url) => {
    if (url.pathname !== "/api/plugins" && !url.pathname.startsWith("/api/plugins/")) return false;
    try {
      const eventMatch = /^\/api\/plugins\/([a-z0-9-]+)\/events$/.exec(url.pathname);
      if (eventMatch) {
        if (request.method !== "GET") {
          response.setHeader?.("Cache-Control", "no-store");
          jsonResponse(response, 405, { error: "不支持此操作" });
          return true;
        }
        const [, id] = eventMatch;
        const since =
          url.searchParams.get("since") ??
          request.headers?.["last-event-id"] ??
          null;
        const replay =
          url.searchParams.get("replay") === "1" ||
          url.searchParams.get("replay") === "true";
        registry.subscribeEvents(id, request, response, { since, replay });
        return true;
      }

      response.setHeader?.("Cache-Control", "no-store");
      if (url.pathname === "/api/plugins" && request.method === "GET") {
        jsonResponse(response, 200, registry.list());
        return true;
      }
      if (url.pathname === "/api/plugins/slots" && request.method === "GET") {
        jsonResponse(response, 200, registry.activeSlots());
        return true;
      }
      const match = /^\/api\/plugins\/([a-z0-9-]+)\/(config|status|actions\/([a-z0-9-]+))$/.exec(url.pathname);
      if (!match) {
        jsonResponse(response, 404, { error: "插件接口不存在" });
        return true;
      }
      const [, id, operation, action] = match;
      const plugin = registry.get(id);
      if (request.method === "GET" && operation === "config") {
        jsonResponse(response, 200, registry.describe(id));
      } else if (request.method === "GET" && operation === "status") {
        jsonResponse(response, 200, plugin.status());
      } else if (request.method === "POST" && operation === "config") {
        const body = await readJsonBody(request);
        jsonResponse(response, 200, registry.configure(id, body, body.revision));
      } else if (request.method === "POST" && action) {
        const input = await readJsonBody(request);
        const result = await registry.invoke(id, action, input);
        const statusCode =
          plugin.source === "local" || plugin.manifest.protocolVersion >= 2 ? 200 : 202;
        jsonResponse(response, statusCode, result);
      } else {
        jsonResponse(response, 405, { error: "不支持此操作" });
      }
    } catch (error) {
      response.setHeader?.("Cache-Control", "no-store");
      jsonResponse(response, error.statusCode || 400, { error: error.message });
    }
    return true;
  };
}
