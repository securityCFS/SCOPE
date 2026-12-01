import assert from "node:assert/strict";
import test from "node:test";
import {
  HttpJsonError,
  readJsonResponse,
  readJsonResponseSafe,
} from "../lib/http-json.js";

test("readJsonResponse parses valid JSON payloads including null and 204", async () => {
  const ok = new Response(JSON.stringify({ ok: true, count: 3 }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
  assert.deepEqual(await readJsonResponse(ok), { ok: true, count: 3 });

  const nullRes = new Response("null", {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  assert.equal(await readJsonResponse(nullRes), null);

  const empty204 = new Response(null, { status: 204 });
  assert.equal(await readJsonResponse(empty204), null);
});

test("readJsonResponse turns HTML 401 and Cloudflare Access login pages into friendly auth errors", async () => {
  const gatewayLogin = new Response(
    "<!doctype html><html><title>SCOPE 私有访问</title><body>访问密钥</body></html>",
    { status: 401, headers: { "content-type": "text/html; charset=utf-8" } },
  );
  await assert.rejects(
    () => readJsonResponse(gatewayLogin, "读取账号额度失败"),
    (err) => {
      assert.ok(err instanceof HttpJsonError);
      assert.equal(err.authRequired, true);
      assert.equal(err.code, "auth_required");
      assert.match(err.message, /登录认证已过期/);
      return true;
    },
  );

  const cfAccess = {
    status: 200,
    ok: true,
    redirected: true,
    url: "https://710244487.cloudflareaccess.com/cdn-cgi/access/login/scope.xiaotu.dev",
    headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
    async text() {
      return "<!DOCTYPE html><html><head><title>Sign in · Cloudflare Access</title></head></html>";
    },
  };
  await assert.rejects(
    () => readJsonResponse(cfAccess),
    (err) => {
      assert.ok(err instanceof HttpJsonError);
      assert.equal(err.authRequired, true);
      assert.match(err.message, /登录认证已过期/);
      return true;
    },
  );
});

test("readJsonResponse turns Cloudflare 502/504 HTML pages into friendly gateway errors", async () => {
  const cf502 = new Response(
    "<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body>Cloudflare</body></html>",
    { status: 502, headers: { "content-type": "text/html; charset=utf-8" } },
  );
  await assert.rejects(
    () => readJsonResponse(cf502, "读取 Agent 登录状态失败"),
    (err) => {
      assert.ok(err instanceof HttpJsonError);
      assert.equal(err.code, "gateway_unavailable");
      assert.equal(err.status, 502);
      assert.match(err.message, /读取 Agent 登录状态失败：网关或代理暂时不可用（HTTP 502）/);
      return true;
    },
  );
});

test("readJsonResponseSafe extracts friendly error message for failed HTML responses without throwing", async () => {
  const cf524 = new Response("<!DOCTYPE html><html>524 timeout</html>", {
    status: 524,
    headers: { "content-type": "text/html" },
  });
  const result = await readJsonResponseSafe(cf524, {});
  assert.equal(result.code, "gateway_unavailable");
  assert.match(result.error, /HTTP 524/);
});
