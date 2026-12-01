export function taskHandoffRoutes(service, { readJsonBody, jsonResponse }) {
  return async (request, response, url) => {
    if (!url.pathname.startsWith("/api/task-handoff")) return false;
    try {
      response?.setHeader?.("Cache-Control", "no-store");
      if (url.pathname === "/api/task-handoff/groups" && request.method === "GET") {
        jsonResponse(response, 200, {
          groups: service.listGroups({
            host: url.searchParams.get("host") || "",
            cwd: url.searchParams.get("cwd") || "",
          }),
        });
        return true;
      }
      if (request.method !== "POST") {
        jsonResponse(response, 405, { error: "不支持的请求方法" });
        return true;
      }
      const body = await readJsonBody(request);
      if (url.pathname === "/api/task-handoff/install-skill") {
        jsonResponse(response, 200, await service.installSkill(body.host));
      } else if (url.pathname === "/api/task-handoff/preview") {
        jsonResponse(response, 200, await service.preview(body));
      } else if (url.pathname === "/api/task-handoff/dispatch") {
        jsonResponse(response, 201, await service.dispatch(body));
      } else if (url.pathname === "/api/task-handoff/link") {
        jsonResponse(response, 200, await service.linkSession(body));
      } else if (url.pathname === "/api/task-handoff/message") {
        jsonResponse(response, 200, await service.messageSibling(body));
      } else {
        jsonResponse(response, 404, { error: "接口不存在" });
      }
    } catch (error) {
      jsonResponse(response, 400, { error: error.message });
    }
    return true;
  };
}
