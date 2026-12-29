export function skillsRoutes(service, { readJsonBody, jsonResponse }) {
  return async (request, response, url) => {
    if (!url.pathname.startsWith("/api/skills")) return false;
    try {
      response?.setHeader?.("Cache-Control", "no-store");
      if (url.pathname === "/api/skills" && request.method === "GET") {
        const host = String(url.searchParams.get("host") || "").trim();
        jsonResponse(response, 200, await service.scanHost(host));
        return true;
      }
      if (url.pathname === "/api/skills/read" && request.method === "GET") {
        const host = String(url.searchParams.get("host") || "").trim();
        const slug = String(url.searchParams.get("slug") || "").trim();
        const target = String(url.searchParams.get("target") || "").trim();
        jsonResponse(response, 200, await service.readSkill({ host, slug, target }));
        return true;
      }
      if (url.pathname === "/api/skills/tree" && request.method === "GET") {
        jsonResponse(response, 200, await service.getSkillTree());
        return true;
      }
      if (request.method !== "POST") {
        jsonResponse(response, 405, { error: "不支持的请求方法" });
        return true;
      }
      const maxBytes =
        url.pathname === "/api/skills/bundle/import" ? 6 * 1024 * 1024 : 256_000;
      const body = await readJsonBody(request, { maxBytes });
      if (url.pathname === "/api/skills/convert") {
        jsonResponse(response, 200, service.convertSkill(body));
      } else if (url.pathname === "/api/skills/install") {
        jsonResponse(response, 200, await service.installSkill(body));
      } else if (url.pathname === "/api/skills/sync") {
        jsonResponse(response, 200, await service.syncSkills(body));
      } else if (url.pathname === "/api/skills/remove") {
        jsonResponse(response, 200, await service.removeSkill(body));
      } else if (url.pathname === "/api/skills/tree") {
        jsonResponse(response, 200, await service.mutateSkillTree(body));
      } else if (url.pathname === "/api/skills/bundle/export") {
        jsonResponse(response, 200, await service.exportSkillBundle(body));
      } else if (url.pathname === "/api/skills/bundle/import") {
        jsonResponse(response, 200, await service.importSkillBundle(body));
      } else {
        jsonResponse(response, 404, { error: "Skills 接口不存在" });
      }
    } catch (error) {
      jsonResponse(response, error?.statusCode || 400, { error: error.message });
    }
    return true;
  };
}
