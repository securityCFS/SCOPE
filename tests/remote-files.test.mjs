import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { LOCAL_HOST } from "../lib/execution-host.js";
import {
  buildRemoteFileUrl,
  formatFileSize,
  parentDirOfPath,
  splitPathBreadcrumbs,
} from "../lib/file-preview.js";
import {
  REMOTE_FILE_PREVIEW_PROBE,
  REMOTE_FILE_RAW_PROBE,
  classifyFilePayload,
  contentDispositionAttachment,
  detectBinaryMedia,
  isAllowedFileRequest,
  parseByteRange,
  remoteFileRoutes,
  validateFilePath,
} from "../bridge/remote-files.mjs";
import { readRemoteImage } from "../bridge/remote-images.mjs";

function pythonExecutable() {
  for (const candidate of process.platform === "win32"
    ? ["python", "python3"]
    : ["python3", "python"]) {
    const check = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (check.status === 0) return candidate;
  }
  return "python3";
}

function jsonResponse(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

test("validateFilePath accepts POSIX/Windows absolute paths and rejects unsafe paths", () => {
  assert.equal(validateFilePath("/home/user/repo/a/../b.py"), "/home/user/repo/b.py");
  assert.equal(
    validateFilePath("D:\\codespace\\repo\\file.ts", { allowWindows: true }),
    "D:/codespace/repo/file.ts",
  );
  assert.throws(() => validateFilePath("relative/file.py"));
  assert.throws(() => validateFilePath("//server/share/file.py"));
  assert.throws(() => validateFilePath("/tmp/bad\x00file.py"));
  assert.throws(() => validateFilePath("/tmp/bad\nfile.py"));
  assert.throws(() => validateFilePath("D:/win/file.py", { allowWindows: false }));
});

test("detectBinaryMedia and classifyFilePayload accurately identify media, markdown, UTF-8 truncation, and binary", () => {
  const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
  assert.deepEqual(detectBinaryMedia(pngHeader, ".png"), {
    kind: "image",
    mime: "image/png",
  });

  const pdfHeader = Buffer.from("%PDF-1.7\n1 0 obj\n");
  assert.deepEqual(detectBinaryMedia(pdfHeader, ".pdf"), {
    kind: "pdf",
    mime: "application/pdf",
  });

  // Multi-byte Chinese UTF-8 truncated mid-character at buffer boundary still decodes cleanly as text
  const fullUtf8 = Buffer.from("你好世界 Hello SCOPE\n第二行", "utf8");
  const cutMidChar = fullUtf8.subarray(0, 7); // splits the 3rd Chinese character
  const truncatedMd = classifyFilePayload({
    name: "README.md",
    ext: ".md",
    size: fullUtf8.length,
    buffer: cutMidChar,
    truncated: true,
  });
  assert.equal(truncatedMd.kind, "markdown");
  assert.equal(truncatedMd.truncated, true);
  assert.equal(truncatedMd.text, "你好");

  // HTML files preview safely as text source, never executable HTML
  const htmlFile = classifyFilePayload({
    name: "index.html",
    ext: ".html",
    size: 32,
    buffer: Buffer.from("<html><script>alert(1)</script></html>"),
  });
  assert.equal(htmlFile.kind, "text");
  assert.equal(htmlFile.language, "html");

  // Binary file with NUL bytes
  const binFile = classifyFilePayload({
    name: "weights.pt",
    ext: ".pt",
    size: 16,
    buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x08, 0x00]),
  });
  assert.equal(binFile.kind, "binary");
  assert.equal(binFile.text, null);
});

test("parseByteRange, contentDispositionAttachment, and isAllowedFileRequest handle edge cases", () => {
  assert.deepEqual(parseByteRange("", 100), { status: 200, start: 0, end: 99 });
  assert.deepEqual(parseByteRange("bytes=0-9", 100), { status: 206, start: 0, end: 9 });
  assert.deepEqual(parseByteRange("bytes=90-", 100), { status: 206, start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-10", 100), { status: 206, start: 90, end: 99 });
  assert.equal(parseByteRange("bytes=200-300", 100).status, 416);
  assert.equal(parseByteRange("bytes=-0", 100).status, 416);

  const disp = contentDispositionAttachment("实验报告 2026.pdf");
  assert.match(disp, /^attachment; filename="/);
  assert.match(disp, /filename\*=UTF-8''/);

  const trusted = new Set(["http://localhost:3000", "http://127.0.0.1:3000"]);
  assert.equal(isAllowedFileRequest({ headers: { origin: "http://localhost:3000" } }, trusted), true);
  assert.equal(isAllowedFileRequest({ headers: { origin: "https://evil.example" } }, trusted), false);
  assert.equal(
    isAllowedFileRequest({ headers: { "sec-fetch-site": "cross-site" } }, trusted),
    false,
  );
  assert.equal(
    isAllowedFileRequest(
      { headers: { "sec-fetch-site": "cross-site", referer: "http://localhost:3000/chat" } },
      trusted,
    ),
    true,
  );
  assert.equal(
    isAllowedFileRequest({ headers: { "sec-fetch-site": "same-origin" } }, trusted),
    true,
  );
});

test("embedded Python probes compile cleanly", () => {
  const py = pythonExecutable();
  const check = spawnSync(
    py,
    [
      "-c",
      `import sys; compile(sys.argv[1], 'preview', 'exec'); compile(sys.argv[2], 'raw', 'exec')`,
      REMOTE_FILE_PREVIEW_PROBE,
      REMOTE_FILE_RAW_PROBE,
    ],
    { encoding: "utf8" },
  );
  assert.equal(check.status, 0, check.stderr);
});

test("remoteFileRoutes serves local directories, text/markdown previews, raw Range streams, downloads, and SSH previews", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "scope-remote-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const subDir = path.join(root, "alpha-dir");
  await mkdir(subDir, { recursive: true });
  const mdPath = path.join(root, "notes.md");
  await writeFile(mdPath, "# Title\n\nLine 2 with 中文\nLine 3\n", "utf8");
  const htmlPath = path.join(root, "page.html");
  await writeFile(htmlPath, "<h1>No XSS</h1><script>alert(1)</script>", "utf8");
  const pdfPath = path.join(root, "paper.pdf");
  await writeFile(pdfPath, Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n"));
  const pngPath = path.join(root, "pixel.png");
  const tinyPng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  await writeFile(pngPath, tinyPng);

  const trustedOrigins = new Set(["http://localhost:3000"]);
  const handler = remoteFileRoutes({
    getHost: (alias) => (alias === "gpu-box" ? { alias: "gpu-box", reachable: true } : null),
    runSshCommand: async (host, cmd) => {
      assert.equal(host, "gpu-box");
      assert.match(cmd, /python3 - /);
      return {
        code: 0,
        stdout: JSON.stringify({
          kind: "probe",
          path: "/work/train.py",
          name: "train.py",
          parent: "/work",
          ext: ".py",
          size: 21,
          mtimeMs: 1700000000000,
          dataB64: Buffer.from("print('hello scope')\n", "utf8").toString("base64"),
          bytesRead: 21,
        }),
        stderr: "",
      };
    },
    shellQuote: (s) => `'${String(s).replaceAll("'", "'\"'\"'")}'`,
    jsonResponse,
    trustedOrigins,
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    Promise.resolve(handler(req, res, url)).then((handled) => {
      if (!handled) jsonResponse(res, 404, { error: "Not found" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  // 1. Directory listing
  const dirRes = await fetch(
    `${base}/api/remote/file?host=${encodeURIComponent(LOCAL_HOST)}&path=${encodeURIComponent(root)}`,
  );
  assert.equal(dirRes.status, 200);
  const dirData = await dirRes.json();
  assert.equal(dirData.kind, "directory");
  assert.equal(dirData.entries[0].name, "alpha-dir");
  assert.equal(dirData.entries[0].isDir, true);

  // 2. Markdown preview
  const mdRes = await fetch(
    `${base}/api/remote/file?host=${encodeURIComponent(LOCAL_HOST)}&path=${encodeURIComponent(mdPath)}`,
  );
  assert.equal(mdRes.status, 200);
  const mdData = await mdRes.json();
  assert.equal(mdData.kind, "markdown");
  assert.match(mdData.text, /Line 2 with 中文/);

  // 3. Raw inline HTML is downgraded to text/plain + sandbox CSP
  const rawHtmlRes = await fetch(
    `${base}/api/remote/file?host=${encodeURIComponent(LOCAL_HOST)}&path=${encodeURIComponent(htmlPath)}&raw=1`,
  );
  assert.equal(rawHtmlRes.status, 200);
  assert.equal(rawHtmlRes.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.match(rawHtmlRes.headers.get("content-security-policy") || "", /sandbox/);

  // 4. Raw PDF inline + Range request (206)
  const pdfRangeRes = await fetch(
    `${base}/api/remote/file?host=${encodeURIComponent(LOCAL_HOST)}&path=${encodeURIComponent(pdfPath)}&raw=1`,
    { headers: { Range: "bytes=0-4" } },
  );
  assert.equal(pdfRangeRes.status, 206);
  assert.equal(pdfRangeRes.headers.get("content-type"), "application/pdf");
  assert.equal(await pdfRangeRes.text(), "%PDF-");

  // 5. Attachment download
  const dlRes = await fetch(
    `${base}/api/remote/file?host=${encodeURIComponent(LOCAL_HOST)}&path=${encodeURIComponent(mdPath)}&raw=1&download=1`,
  );
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get("content-disposition") || "", /attachment; filename="notes\.md"/);

  // 6. SSH host preview
  const sshRes = await fetch(
    `${base}/api/remote/file?host=gpu-box&path=${encodeURIComponent("/work/train.py")}`,
  );
  assert.equal(sshRes.status, 200);
  const sshData = await sshRes.json();
  assert.equal(sshData.kind, "text");
  assert.equal(sshData.language, "python");
  assert.equal(sshData.text, "print('hello scope')\n");

  // 7. Cross-site blocked with 403
  const blockedRes = await fetch(
    `${base}/api/remote/file?host=${encodeURIComponent(LOCAL_HOST)}&path=${encodeURIComponent(mdPath)}`,
    { headers: { Origin: "https://attacker.example" } },
  );
  assert.equal(blockedRes.status, 403);

  // 8. Local image read via readRemoteImage(@local)
  const img = await readRemoteImage({ host: LOCAL_HOST, requestedPath: pngPath });
  assert.equal(img.type, "image/png");
  assert.equal(img.data.length, tinyPng.length);
});

test("file-preview client helpers format sizes, URLs, and breadcrumbs", () => {
  assert.equal(formatFileSize(512), "512 B");
  assert.equal(formatFileSize(1536), "1.50 KiB");
  assert.equal(formatFileSize(2 * 1024 * 1024), "2.00 MiB");

  const url = buildRemoteFileUrl((p) => `/scope-api${p}`, {
    host: "gpu-box",
    path: "/work/a b.md",
    raw: true,
    download: true,
  });
  assert.equal(
    url,
    "/scope-api/api/remote/file?host=gpu-box&path=%2Fwork%2Fa+b.md&raw=1&download=1",
  );

  assert.deepEqual(splitPathBreadcrumbs("/home/dev/repo/main.py"), [
    { label: "/", path: "/" },
    { label: "home", path: "/home" },
    { label: "dev", path: "/home/dev" },
    { label: "repo", path: "/home/dev/repo" },
    { label: "main.py", path: "/home/dev/repo/main.py" },
  ]);
  assert.deepEqual(splitPathBreadcrumbs("D:/work/app.ts"), [
    { label: "D:/", path: "D:/" },
    { label: "work", path: "D:/work" },
    { label: "app.ts", path: "D:/work/app.ts" },
  ]);
  assert.equal(parentDirOfPath("/home/dev/main.py"), "/home/dev");
  assert.equal(parentDirOfPath("D:/work/app.ts"), "D:/work");
  assert.equal(parentDirOfPath("D:/app.ts"), "D:/");
});

test("private-gateway CSP permits blob PDF/media preview while preserving frame-ancestors none", async () => {
  const src = await readFile(
    new URL("../bridge/private-gateway.mjs", import.meta.url),
    "utf8",
  );
  assert.match(src, /frame-src 'self' blob:/);
  assert.match(src, /media-src 'self' blob:/);
  assert.match(src, /frame-ancestors 'none'/);
});
