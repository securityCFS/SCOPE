export function updateRoutes(service, {
  readJsonBody, jsonResponse, trustedOrigins = new Set(), verifyToken = null,
}) {
  function authorized(request) {
    const origin = request.headers.origin;
    if (origin !== undefined && !trustedOrigins.has(origin)) return false;
    const token = request.headers["x-scope-update-token"] ?? request.headers["x-scope-subagent-token"];
    if (token !== undefined) return verifyToken?.(token) === true;
    const address = request.socket?.remoteAddress;
    return Boolean(origin) || address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
  }

  return async (request, response, url) => {
    if (!url.pathname.startsWith("/api/updates/")) return false;
    response.setHeader("Cache-Control", "no-store");
    const action = url.pathname.slice("/api/updates/".length);
    try {
      if (action === "status" && request.method === "GET") {
        const force = url.searchParams.get("refresh") === "1";
        jsonResponse(response, 200, await service.check({ force }));
      } else if (request.method !== "POST" || !["check", "apply", "restart"].includes(action)) {
        jsonResponse(response, 405, { error: "Unsupported update request" });
      } else if (!authorized(request)) {
        jsonResponse(response, 403, { error: "Unauthorized update request" });
      } else if (action === "check") {
        jsonResponse(response, 200, await service.check({ force: true }));
      } else if (action === "apply") {
        const { targetVersion } = await readJsonBody(request);
        const job = service.startUpgrade({ targetVersion });
        jsonResponse(response, 202, { ok: true, job, status: service.status() });
      } else {
        const { serverBootId } = service.bootInfo();
        const job = service.triggerRestart();
        jsonResponse(response, 202, { ok: true, job, serverBootId });
      }
    } catch (error) {
      jsonResponse(response, error.statusCode || 400, { error: error.message });
    }
    return true;
  };
}
