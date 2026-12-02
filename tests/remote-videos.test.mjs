import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { remoteVideoResponse } from "../bridge/remote-videos.mjs";
import { listRemoteDirectories } from "../bridge/remote-directory-listing.mjs";
import { createLoginCode, createPrivateGateway } from "../bridge/private-gateway.mjs";
import { markdownVideoSource, isVideoSource } from "../lib/markdown-images.js";

test("both Markdown video links and embeds resolve on the session host", () => {
  for (const src of ["/data/clip.mp4", "file:///data/clip.mp4", "../clip.mp4"]) {
    const u = new URL(markdownVideoSource(src, "gpu-box", "/data/work"), "http://localhost");
    assert.equal(u.pathname, "/scope-video-api");
    assert.equal(u.searchParams.get("path"), "/data/clip.mp4");
  }
  assert.equal(markdownVideoSource("https://example.com/v.webm", "gpu-box"), "https://example.com/v.webm");
  assert.equal(markdownVideoSource("javascript:bad.mp4", "gpu-box", "/w"), "");
  assert.equal(isVideoSource("/path/image.png"), false);
});

function fakeSsh(meta, data = Buffer.from("xyz"), code = 0) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { child.killed = true; child.stdout.end(); child.emit("close", 0); };
  child.stdin.once("finish", () => {
    setImmediate(() => {
      child.stdout.write(JSON.stringify(meta).slice(0, 10));
      child.stdout.end(Buffer.concat([Buffer.from(JSON.stringify(meta).slice(10) + "\n"), data]));
      child.emit("close", code);
    });
  });
  return child;
}

test("video endpoint streams range bytes with correct headers and quotes the path", async () => {
  const child = fakeSsh({ status: 206, type: "video/mp4", size: 100, start: 10, end: 12 });
  let args;
  const url = "http://localhost:3000/scope-video-api?" + new URLSearchParams({ host: "gpu-box", path: "/data/it's a clip.mp4" });
  const response = await remoteVideoResponse(new Request(url, { headers: { range: "bytes=10-12" } }), {
    resolveHost: async () => "config",
    spawnProcess: (_cmd, argv) => { args = argv; return child; },
  });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 10-12/100");
  assert.equal(response.headers.get("content-length"), "3");
  assert.equal(response.headers.get("accept-ranges"), "bytes");
  assert.match(args.at(-1), /'"'"'/);
  assert.equal(await response.text(), "xyz");
  assert.equal(child.killed, true);
});

test("invalid ranges return 416; truncated streams fail rather than silently complete", async () => {
  const url = "http://localhost:3000/scope-video-api?host=gpu-box&path=/x.mp4";
  const opts = (child) => ({ resolveHost: async () => "config", spawnProcess: () => child });
  const invalid = await remoteVideoResponse(new Request(url), opts(fakeSsh({ status: 416, type: "video/mp4", size: 10 }, Buffer.alloc(0))));
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get("content-range"), "bytes */10");
  const truncated = await remoteVideoResponse(new Request(url), opts(fakeSsh({ status: 200, type: "video/mp4", size: 5, start: 0, end: 4 })));
  await assert.rejects(truncated.text(), /interrupted/);
});

test("video access rejects cross-site requests and non-video paths before SSH", async () => {
  const opts = { resolveHost: () => { throw new Error("must not call"); } };
  const url = "http://localhost:3000/scope-video-api?host=gpu-box&path=/x.mp4";
  assert.equal((await remoteVideoResponse(new Request(url, { headers: { "sec-fetch-site": "cross-site" } }), opts)).status, 403);
  assert.equal((await remoteVideoResponse(new Request(url.replace("x.mp4", "auth.json")), opts)).status, 400);
});

test("@local video endpoint streams local MP4 with GET, Range 206, HEAD, and media-safe CSP without SSH", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "scope-local-video-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mp4Path = path.join(dir, "demo.mp4");
  const fakeMp4 = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x20]),
    Buffer.from("ftypisom\x00\x00\x02\x00isomiso2avc1mp41", "latin1"),
    Buffer.from("0123456789ABCDEF", "ascii"),
  ]);
  await writeFile(mp4Path, fakeMp4);
  const badMp4Path = path.join(dir, "fake.mp4");
  await writeFile(badMp4Path, Buffer.from("not a real video file"));

  const noSsh = {
    resolveHost: () => { throw new Error("must not invoke SSH for @local"); },
    spawnProcess: () => { throw new Error("must not spawn SSH for @local"); },
  };
  const baseUrl = "http://127.0.0.1:3000/scope-video-api?" + new URLSearchParams({ host: "@local", path: mp4Path });

  const full = await remoteVideoResponse(new Request(baseUrl), noSsh);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("content-type"), "video/mp4");
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(full.headers.get("content-length"), String(fakeMp4.length));
  assert.match(full.headers.get("content-security-policy") || "", /media-src 'self'/);
  assert.doesNotMatch(full.headers.get("content-security-policy") || "", /sandbox/);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), fakeMp4);

  const partial = await remoteVideoResponse(new Request(baseUrl, { headers: { range: "bytes=4-11" } }), noSsh);
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-range"), `bytes 4-11/${fakeMp4.length}`);
  assert.equal(partial.headers.get("content-length"), "8");
  assert.equal(await partial.text(), "ftypisom");

  const head = await remoteVideoResponse(new Request(baseUrl, { method: "HEAD" }), noSsh);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(fakeMp4.length));
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  const oob = await remoteVideoResponse(new Request(baseUrl, { headers: { range: "bytes=9999-10000" } }), noSsh);
  assert.equal(oob.status, 416);

  const badUrl = "http://127.0.0.1:3000/scope-video-api?" + new URLSearchParams({ host: "@local", path: badMp4Path });
  const bad = await remoteVideoResponse(new Request(badUrl), noSsh);
  assert.equal(bad.status, 400);

  const listing = await listRemoteDirectories({ host: "@local", requestedPath: dir });
  assert.equal(listing.host, "@local");
  assert.ok(Array.isArray(listing.directories));
});

test("private gateway strips public Origin when proxying /scope-video-api and blocks cross-site requests", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "scope-gw-video-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "private-access.json");
  const token = "test-gateway-video-token-at-least-32-chars-long";
  await writeFile(stateFile, JSON.stringify({ token, trustedDevices: [] }));

  const ui = http.createServer(async (req, res) => {
    const incoming = new Request(new URL(req.url || "/", `http://${req.headers.host}`), {
      method: req.method,
      headers: req.headers,
    });
    const out = await remoteVideoResponse(incoming, {
      resolveHost: async () => "config",
      spawnProcess: () => fakeSsh({ status: 200, type: "video/mp4", size: 3, start: 0, end: 2 }, Buffer.from("abc")),
    });
    const hdrs = Object.fromEntries(out.headers.entries());
    res.writeHead(out.status, hdrs);
    res.end(Buffer.from(await out.arrayBuffer()));
  });
  const bridge = http.createServer((_req, res) => { res.writeHead(200); res.end("{}"); });
  await new Promise((r) => ui.listen(0, "127.0.0.1", r));
  await new Promise((r) => bridge.listen(0, "127.0.0.1", r));
  const gateway = createPrivateGateway({
    token,
    stateFile,
    uiTarget: `http://127.0.0.1:${ui.address().port}`,
    bridgeTarget: `http://127.0.0.1:${bridge.address().port}`,
  });
  await new Promise((r) => gateway.listen(0, "127.0.0.1", r));
  t.after(async () => {
    await Promise.all([
      new Promise((r) => gateway.close(r)),
      new Promise((r) => ui.close(r)),
      new Promise((r) => bridge.close(r)),
    ]);
  });

  const gwOrigin = `http://127.0.0.1:${gateway.address().port}`;
  const { code } = await createLoginCode(stateFile);
  const boot = await fetch(`${gwOrigin}/?scope_login=${encodeURIComponent(code)}`, { redirect: "manual" });
  const cookie = boot.headers.get("set-cookie").split(";", 1)[0];

  const ok = await fetch(`${gwOrigin}/scope-video-api?host=gpu-box&path=/demo.mp4`, {
    headers: { cookie, origin: gwOrigin, "sec-fetch-site": "same-origin" },
  });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "abc");

  const blocked = await fetch(`${gwOrigin}/scope-video-api?host=gpu-box&path=/demo.mp4`, {
    headers: { cookie, origin: "https://evil.example", "sec-fetch-site": "cross-site" },
  });
  assert.equal(blocked.status, 403);
});
