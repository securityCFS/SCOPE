function timestamp(value) {
  return /^-?\d+$/.test(value) ? Number(value) : Date.parse(value);
}

export function scheduleRoutes(
  service,
  {
    readJsonBody,
    jsonResponse,
    trustedOrigins = new Set(),
    verifyToken = null,
    onChanged = null,
  } = {},
) {
  function authorized(request) {
    const origin = request.headers.origin;
    const token = request.headers["x-scope-subagent-token"];
    if (origin && !trustedOrigins.has(origin)) return false;
    if (token !== undefined)
      return (verifyToken ?? service.verifyToken)?.(token) === true;
    if (origin) return true;
    // The private gateway verifies session and CSRF before stripping Origin.
    const address = request.socket?.remoteAddress;
    return (
      !address || ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address)
    );
  }

  return async (request, response, url) => {
    const match = url.pathname.match(
      /^\/api\/schedules(?:\/([^/]+)(?:\/([^/]+))?)?\/?$/,
    );
    if (!match) return false;
    const send = (code, body) => {
      jsonResponse(response, code, body);
      return true;
    };
    const changed = async (code, body) => {
      await onChanged?.();
      return send(code, { ok: true, ...body });
    };
    try {
      if (!authorized(request))
        return send(403, { error: "未授权的计划控制请求（缺少有效凭证）" });
      response.setHeader("Cache-Control", "no-store");
      const method = request.method === "HEAD" ? "GET" : request.method;
      const [, id, action] = match;
      const query = Object.fromEntries(url.searchParams);
      const { category, status, host, scheduleId } = query;
      if (!id) {
        if (method === "GET")
          return send(
            200,
            await service.list({
              category,
              status,
              host,
              includeDisabled: !["0", "false"].includes(query.includeDisabled),
            }),
          );
        if (method === "POST")
          return await changed(201, {
            schedule: await service.create(await readJsonBody(request)),
          });
      } else if (!action && id === "calendar" && method === "GET") {
        return send(
          200,
          await service.calendarWindow({
            startMs: timestamp(query.start),
            endMs: timestamp(query.end),
            category,
            status,
            host,
          }),
        );
      } else if (!action && id === "runs" && method === "GET") {
        const limit = query.limit === undefined ? 50 : Number(query.limit);
        return send(200, {
          runs: await service.listRuns({ scheduleId, category, limit }),
        });
      } else if (!action && id === "preview-cron" && method === "POST") {
        return send(
          200,
          await service.previewCron(await readJsonBody(request)),
        );
      } else if (!action) {
        if (method === "GET")
          return send(200, { ok: true, ...(await service.get(id)) });
        if (method === "PATCH")
          return await changed(200, {
            schedule: await service.update(id, await readJsonBody(request)),
          });
        if (method === "DELETE") {
          await service.remove(id);
          return await changed(200, { deleted: id });
        }
      } else if (method === "POST") {
        if (action === "pause" || action === "resume")
          return await changed(200, { schedule: await service[action](id) });
        if (action === "run") {
          const { force, trigger } = await readJsonBody(request);
          const run = await service.runNow(id, { trigger, force });
          return await changed(202, {
            run,
            schedule: (await service.get(id)).schedule,
          });
        }
        return send(404, { error: "接口不存在" });
      }
      return send(405, { error: "不支持的请求方法" });
    } catch (error) {
      return send(error.statusCode || 400, {
        error: error.message || String(error),
      });
    }
  };
}
