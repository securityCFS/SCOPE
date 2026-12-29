import { createHash } from "node:crypto";

export function catalogRoutes(catalog, { jsonResponse, readJsonBody, resolveCodex, decorateState = null, resolvePeerCodex = null }) {
  return async (request, response, url) => {
    if (!url.pathname.startsWith("/api/session-catalog")) return false;
    try {
      if (url.pathname === "/api/session-catalog" && request.method === "GET") {
        void catalog.refresh();
        let { state, etag } = catalog.state();
        if (typeof decorateState === "function") {
          const decorated = decorateState(state);
          if (decorated && decorated !== state) {
            state = decorated;
            etag = `"${createHash("sha1").update(JSON.stringify(state)).digest("hex")}"`;
          }
        }
        const hostsParam = (url.searchParams.get("hosts") || "").trim();
        if (hostsParam) {
          const filterSet = new Set(
            hostsParam.split(",").map((item) => item.trim()).filter(Boolean),
          );
          state = {
            ...state,
            entries: Array.isArray(state?.entries)
              ? state.entries.filter((entry) => filterSet.has(entry?.host))
              : [],
            scans: Array.isArray(state?.scans)
              ? state.scans.filter((scan) => filterSet.has(scan?.host))
              : [],
          };
          etag = `"${createHash("sha1").update(JSON.stringify(state)).digest("hex")}"`;
        }
        response.setHeader("Cache-Control", "no-cache");
        response.setHeader("ETag", etag);
        if (request.headers["if-none-match"] === etag) { response.writeHead(304); response.end(); }
        else jsonResponse(response, 200, state);
      } else if (url.pathname === "/api/session-catalog/scan" && request.method === "POST") {
        void catalog.refresh(true);
        jsonResponse(response, 202, { scanning: true });
      } else if (url.pathname === "/api/session-catalog/dialogue" && request.method === "GET") {
        response.setHeader("Cache-Control", "no-store");
        jsonResponse(response, 200, await catalog.dialogue(url.searchParams.get("key"), {
          before: url.searchParams.get("before"), version: url.searchParams.get("version"),
        }));
      } else if (url.pathname === "/api/session-catalog/subagent-workflow" && request.method === "GET") {
        response.setHeader("Cache-Control", "no-store");
        jsonResponse(response, 200, await catalog.subagentWorkflow(url.searchParams.get("key"), {
          subagentId: url.searchParams.get("subagentId"),
          version: url.searchParams.get("version"),
        }));
      } else if (url.pathname === "/api/session-catalog/select" && request.method === "POST") {
        const rawKey = (await readJsonBody(request)).key;
        const peerAgent =
          typeof resolvePeerCodex === "function" ? resolvePeerCodex(rawKey) : null;
        if (peerAgent) {
          jsonResponse(response, 200, { agent: peerAgent });
          return true;
        }
        const entry = catalog.get(rawKey);
        if (!entry || entry.provider !== "codex") throw new Error("不是 Codex 会话");
        jsonResponse(response, 200, { agent: resolveCodex(entry) });
      } else jsonResponse(response, 404, { error: "接口不存在" });
    } catch (error) { jsonResponse(response, 400, { error: error.message }); }
    return true;
  };
}
