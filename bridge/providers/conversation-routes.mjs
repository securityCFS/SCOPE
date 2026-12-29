import { createHash } from "node:crypto";
import { normalizeCommands } from "./native-commands.mjs";

export function cliConversationRoutes(service, { readJsonBody, jsonResponse, models, commands, defaultAgyProfile = null, decorateEntries = null }) {
  return async (request, response, url) => {
    if (!url.pathname.startsWith("/api/cli-conversations")) return false;
    try {
      response.setHeader("Cache-Control", "no-store");
      if (url.pathname === "/api/cli-conversations/commands" && request.method === "GET") {
        const { host, provider, cwd, sessionId } = Object.fromEntries(url.searchParams);
        if (provider === "antigravity") {
          const agySessions = [...service.sessions.values()]
            .filter(
              (s) =>
                s.provider === "antigravity" &&
                s.host === host &&
                Array.isArray(s.commands) &&
                s.commands.length > 0,
            )
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
          const matched =
            (sessionId && agySessions.find((s) => s.sessionId === sessionId)) ||
            agySessions.find((s) => s.cwd === cwd) ||
            agySessions[0] ||
            null;
          jsonResponse(response, 200, {
            commands: matched ? normalizeCommands(matched.commands) : [],
            ...(!matched
              ? { notice: "AGY 首轮连接后显示原生命令与技能；也可直接输入已有命令，由原生协议校验。" }
              : {}),
          });
        } else {
          jsonResponse(response, 200, {
            commands: await commands.list(host, provider, cwd, url.searchParams.get("refresh") === "1"),
          });
        }
      } else if (url.pathname === "/api/cli-conversations/models" && request.method === "GET") {
        const host = url.searchParams.get("host");
        const provider = url.searchParams.get("provider");
        const rawAgyProfile = url.searchParams.get("agyProfile");
        const resolvedAgyProfile =
          provider === "antigravity"
            ? rawAgyProfile !== null
              ? rawAgyProfile
              : (defaultAgyProfile?.(host) || "")
            : "";
        jsonResponse(response, 200, {
          models: await models.list(
            host,
            provider,
            url.searchParams.get("refresh") === "1",
            { agyProfile: resolvedAgyProfile },
          ),
        });
      } else if (url.pathname === "/api/cli-conversations" && request.method === "GET") {
        const key = url.searchParams.get("key");
        const rawEntries = key ? null : service.entries();
        const entries =
          !key && typeof decorateEntries === "function"
            ? decorateEntries(rawEntries)
            : rawEntries;
        const hostsParam = !key ? (url.searchParams.get("hosts") || "").trim() : "";
        const filterSet = hostsParam
          ? new Set(hostsParam.split(",").map((item) => item.trim()).filter(Boolean))
          : null;
        const filteredEntries =
          filterSet && Array.isArray(entries)
            ? entries.filter((entry) => filterSet.has(entry?.host))
            : entries;
        const result = key ? await service.read(key) : { entries: filteredEntries };
        if (!result) {
          jsonResponse(response, 404, { error: "会话不存在" });
        } else {
          const etag = `"${createHash("sha1").update(JSON.stringify(result)).digest("hex").slice(0, 24)}"`;
          response.setHeader("ETag", etag);
          if (request.headers["if-none-match"] === etag) {
            response.writeHead(304);
            response.end();
          } else {
            jsonResponse(response, 200, result);
          }
        }
      } else if (url.pathname === "/api/cli-conversations/control" && request.method === "POST") {
        jsonResponse(response, 202, await service.control(await readJsonBody(request)));
      } else if (url.pathname === "/api/cli-conversations/agy-profile" && request.method === "POST") {
        jsonResponse(response, 200, await service.switchAgyProfile(await readJsonBody(request)));
      } else if (url.pathname === "/api/cli-conversations/agy-followup" && request.method === "POST") {
        jsonResponse(response, 200, await service.queueAgyFollowup(await readJsonBody(request)));
      } else if (url.pathname === "/api/cli-conversations/state" && request.method === "POST") {
        jsonResponse(response, 200, await service.changeState(await readJsonBody(request)));
      } else if (url.pathname === "/api/cli-conversations/send" && request.method === "POST") {
        jsonResponse(response, 202, await service.send(await readJsonBody(request)));
      } else jsonResponse(response, 404, { error: "接口不存在" });
    } catch (error) { jsonResponse(response, 400, { error: error.message }); }
    return true;
  };
}
