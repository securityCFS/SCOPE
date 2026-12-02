import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { LOCAL_HOST } from "../lib/execution-host.js";

export const MAX_TEXT_PREVIEW_BYTES = 1024 * 1024; // 1 MiB default text preview
export const MAX_TEXT_PREVIEW_CAP = 4 * 1024 * 1024; // 4 MiB max text preview
export const MAX_RAW_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB raw preview/download cap
export const MAX_DIRECTORY_ENTRIES = 500;
const MAX_ACTIVE_RAW_READS = 4;

let activeRawReads = 0;

const LANGUAGE_BY_EXT = new Map([
  [".py", "python"],
  [".pyw", "python"],
  [".js", "javascript"],
  [".mjs", "javascript"],
  [".cjs", "javascript"],
  [".jsx", "jsx"],
  [".ts", "typescript"],
  [".mts", "typescript"],
  [".cts", "typescript"],
  [".tsx", "tsx"],
  [".json", "json"],
  [".jsonc", "json"],
  [".jsonl", "json"],
  [".md", "markdown"],
  [".mdx", "markdown"],
  [".markdown", "markdown"],
  [".yaml", "yaml"],
  [".yml", "yaml"],
  [".toml", "toml"],
  [".ini", "ini"],
  [".cfg", "ini"],
  [".conf", "ini"],
  [".env", "bash"],
  [".sh", "bash"],
  [".bash", "bash"],
  [".zsh", "bash"],
  [".fish", "bash"],
  [".ps1", "powershell"],
  [".bat", "batch"],
  [".cmd", "batch"],
  [".css", "css"],
  [".scss", "scss"],
  [".less", "less"],
  [".html", "html"],
  [".htm", "html"],
  [".xml", "xml"],
  [".svg", "xml"],
  [".tex", "latex"],
  [".bib", "latex"],
  [".sql", "sql"],
  [".rs", "rust"],
  [".go", "go"],
  [".java", "java"],
  [".kt", "kotlin"],
  [".c", "c"],
  [".h", "c"],
  [".cpp", "cpp"],
  [".cc", "cpp"],
  [".cxx", "cpp"],
  [".hpp", "cpp"],
  [".cs", "csharp"],
  [".rb", "ruby"],
  [".php", "php"],
  [".lua", "lua"],
  [".r", "r"],
  [".csv", "csv"],
  [".tsv", "tsv"],
  [".diff", "diff"],
  [".patch", "diff"],
  [".log", "log"],
  [".txt", "text"],
  [".dockerfile", "dockerfile"],
  [".makefile", "makefile"],
]);

const TEXT_MIME_BY_EXT = new Map([
  [".md", "text/markdown; charset=utf-8"],
  [".mdx", "text/markdown; charset=utf-8"],
  [".markdown", "text/markdown; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".jsonl", "application/x-ndjson; charset=utf-8"],
  [".csv", "text/csv; charset=utf-8"],
  [".tsv", "text/tab-separated-values; charset=utf-8"],
  [".xml", "application/xml; charset=utf-8"],
  [".yaml", "text/yaml; charset=utf-8"],
  [".yml", "text/yaml; charset=utf-8"],
]);

const SAFE_INLINE_MIMES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/x-icon",
  "image/avif",
  "image/svg+xml",
  "video/mp4",
  "video/webm",
  "video/ogg",
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/mp4",
  "audio/flac",
  "text/plain; charset=utf-8",
]);

export function validateFilePath(value, { allowWindows = false } = {}) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 4096 ||
    /[\x00-\x1f\x7f]/.test(value)
  ) {
    throw new Error("文件路径无效");
  }
  const normalizedSlashes = value.trim().replaceAll("\\", "/");
  if (allowWindows && /^[a-zA-Z]:(?:\/|$)/.test(normalizedSlashes)) {
    const drive = normalizedSlashes.slice(0, 2);
    const rest = normalizedSlashes.slice(2) || "/";
    const normRest = path.posix.normalize(rest.startsWith("/") ? rest : `/${rest}`);
    return `${drive}${normRest}`;
  }
  if (!normalizedSlashes.startsWith("/") || normalizedSlashes.startsWith("//")) {
    throw new Error("文件必须使用绝对路径");
  }
  return path.posix.normalize(normalizedSlashes);
}

export function clampPreviewBytes(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return MAX_TEXT_PREVIEW_BYTES;
  return Math.max(4096, Math.min(MAX_TEXT_PREVIEW_CAP, Math.floor(parsed)));
}

export function detectBinaryMedia(head, ext = "") {
  const lowerExt = String(ext || "").toLowerCase();
  if (!Buffer.isBuffer(head)) head = Buffer.from(head || "");

  if (head.length >= 5 && head.subarray(0, 5).toString("ascii") === "%PDF-") {
    return { kind: "pdf", mime: "application/pdf" };
  }
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { kind: "image", mime: "image/png" };
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return { kind: "image", mime: "image/jpeg" };
  }
  if (head.length >= 6 && /^GIF8[79]a/.test(head.subarray(0, 6).toString("ascii"))) {
    return { kind: "image", mime: "image/gif" };
  }
  if (
    head.length >= 12 &&
    head.toString("ascii", 0, 4) === "RIFF" &&
    head.toString("ascii", 8, 12) === "WEBP"
  ) {
    return { kind: "image", mime: "image/webp" };
  }
  if (head.length >= 2 && head.toString("ascii", 0, 2) === "BM" && lowerExt === ".bmp") {
    return { kind: "image", mime: "image/bmp" };
  }
  if (head.length >= 4 && head.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0])) && lowerExt === ".ico") {
    return { kind: "image", mime: "image/x-icon" };
  }
  if (head.length >= 12 && head.toString("ascii", 4, 8) === "ftyp") {
    const brand = head.toString("ascii", 8, Math.min(head.length, 64));
    if (/avif|avis/.test(brand)) return { kind: "image", mime: "image/avif" };
    if (lowerExt === ".m4a" || /M4A /.test(brand)) return { kind: "audio", mime: "audio/mp4" };
    if (/(?:isom|iso2|iso4|iso5|iso6|mp41|mp42|mp71|avc1|av01|dash|MSNV|M4V |qt {2})/.test(brand)) {
      return { kind: "video", mime: "video/mp4" };
    }
  }
  if (
    head.length >= 4 &&
    head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) &&
    head.includes(Buffer.from("webm"))
  ) {
    return { kind: "video", mime: "video/webm" };
  }
  if (head.length >= 4 && head.toString("ascii", 0, 4) === "OggS") {
    if (lowerExt === ".ogv" || head.includes(Buffer.from("theora"))) {
      return { kind: "video", mime: "video/ogg" };
    }
    return { kind: "audio", mime: "audio/ogg" };
  }
  if (
    head.length >= 12 &&
    head.toString("ascii", 0, 4) === "RIFF" &&
    head.toString("ascii", 8, 12) === "WAVE"
  ) {
    return { kind: "audio", mime: "audio/wav" };
  }
  if (head.length >= 4 && head.toString("ascii", 0, 4) === "fLaC") {
    return { kind: "audio", mime: "audio/flac" };
  }
  if (
    lowerExt === ".mp3" &&
    head.length >= 3 &&
    (head.toString("ascii", 0, 3) === "ID3" || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0))
  ) {
    return { kind: "audio", mime: "audio/mpeg" };
  }
  if (
    lowerExt === ".svg" &&
    /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(
      head.subarray(0, 4096).toString("utf8"),
    )
  ) {
    return { kind: "image", mime: "image/svg+xml" };
  }
  return null;
}

export function decodeTextBuffer(buffer, { truncated = false } = {}) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  if (sample.includes(0)) return null;

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const maxTrim = truncated ? Math.min(3, buffer.length) : 0;
  for (let trim = 0; trim <= maxTrim; trim++) {
    try {
      const slice = trim ? buffer.subarray(0, buffer.length - trim) : buffer;
      const text = decoder.decode(slice);
      return text;
    } catch {
      // Retry trimming trailing partial UTF-8 sequence when preview was truncated.
    }
  }

  // Allow mostly-ASCII/UTF-8 text files (e.g. occasional latin-1/log bytes)
  // if replacement characters remain rare and there are no NUL bytes.
  const fallback = buffer.toString("utf8");
  if (!fallback.length) return "";
  let badCount = 0;
  const checkLen = Math.min(fallback.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    const code = fallback.charCodeAt(i);
    if (code === 0xfffd || (code < 0x20 && code !== 9 && code !== 10 && code !== 13 && code !== 12)) {
      badCount++;
    }
  }
  if (badCount / checkLen > 0.05) return null;
  return fallback;
}

export function classifyFilePayload({ name, ext, size, buffer, truncated = false }) {
  const lowerExt = String(ext || "").toLowerCase();
  const baseLower = String(name || "").toLowerCase();
  const media = detectBinaryMedia(buffer.subarray(0, 4096), lowerExt);
  if (media) {
    return {
      kind: media.kind,
      mime: media.mime,
      language: media.mime === "image/svg+xml" ? "xml" : "",
      text: null,
      truncated: false,
    };
  }
  if (size === 0) {
    const isMd = lowerExt === ".md" || lowerExt === ".mdx" || lowerExt === ".markdown";
    return {
      kind: isMd ? "markdown" : "text",
      mime: TEXT_MIME_BY_EXT.get(lowerExt) || "text/plain; charset=utf-8",
      language: LANGUAGE_BY_EXT.get(lowerExt) || (baseLower === "dockerfile" ? "dockerfile" : baseLower === "makefile" ? "makefile" : "text"),
      text: "",
      truncated: false,
    };
  }
  const text = decodeTextBuffer(buffer, { truncated });
  if (text !== null) {
    const isMd = lowerExt === ".md" || lowerExt === ".mdx" || lowerExt === ".markdown";
    const language =
      LANGUAGE_BY_EXT.get(lowerExt) ||
      (baseLower === "dockerfile"
        ? "dockerfile"
        : baseLower === "makefile"
          ? "makefile"
          : "text");
    return {
      kind: isMd ? "markdown" : "text",
      mime: TEXT_MIME_BY_EXT.get(lowerExt) || "text/plain; charset=utf-8",
      language,
      text,
      truncated,
    };
  }
  return {
    kind: "binary",
    mime: "application/octet-stream",
    language: "",
    text: null,
    truncated: false,
  };
}

export function contentDispositionAttachment(filename) {
  const base = path.posix.basename(String(filename || "download").replaceAll("\\", "/")) || "download";
  const ascii = base.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "download";
  const encoded = encodeURIComponent(base).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) {
    return { status: 200, start: 0, end: totalSize > 0 ? totalSize - 1 : -1 };
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
  if (!match || (!match[1] && !match[2])) {
    return { status: 416, start: 0, end: -1 };
  }
  if (totalSize === 0) {
    return { status: 416, start: 0, end: -1 };
  }
  let start = 0;
  let end = totalSize - 1;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { status: 416, start: 0, end: -1 };
    }
    start = Math.max(0, totalSize - suffix);
  } else {
    start = Number(match[1]);
    if (match[2]) end = Math.min(end, Number(match[2]));
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= totalSize || start > end) {
    return { status: 416, start: 0, end: -1 };
  }
  return { status: 206, start, end };
}

export function isAllowedFileRequest(request, trustedOrigins) {
  const origin = request.headers.origin;
  if (origin) {
    return Boolean(trustedOrigins && trustedOrigins.has(origin));
  }
  const fetchSite = String(request.headers["sec-fetch-site"] || "").toLowerCase();
  if (fetchSite === "cross-site") {
    const referer = request.headers.referer;
    if (referer && trustedOrigins) {
      try {
        return trustedOrigins.has(new URL(referer).origin);
      } catch {
        return false;
      }
    }
    return false;
  }
  return true;
}

function parentPathOf(resolvedPath) {
  const normalized = resolvedPath.replaceAll("\\", "/");
  if (/^[a-zA-Z]:\/$/.test(normalized) || normalized === "/") return null;
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return "/";
  const candidate = normalized.slice(0, idx);
  if (/^[a-zA-Z]:$/.test(candidate)) return `${candidate}/`;
  return candidate;
}

export async function readLocalFilePreview(requestedPath, { maxBytes = MAX_TEXT_PREVIEW_BYTES } = {}) {
  const validated = validateFilePath(requestedPath, { allowWindows: process.platform === "win32" });
  const resolved = await realpath(validated);
  const info = await stat(resolved);
  const displayPath = resolved.replaceAll("\\", "/");
  const name = path.posix.basename(displayPath) || displayPath;
  const parent = parentPathOf(displayPath);

  if (info.isDirectory()) {
    const dirents = await readdir(resolved, { withFileTypes: true });
    const rows = [];
    for (const dirent of dirents) {
      const fullPath = path.join(resolved, dirent.name);
      let isDir = dirent.isDirectory();
      let size = 0;
      let mtimeMs = 0;
      try {
        const s = await stat(fullPath);
        isDir = s.isDirectory();
        size = isDir ? 0 : s.size;
        mtimeMs = Math.round(s.mtimeMs);
      } catch {
        // Keep broken symlink / unreadable entry without failing the directory listing.
      }
      rows.push({
        name: dirent.name,
        path: fullPath.replaceAll("\\", "/"),
        isDir,
        size,
        mtimeMs,
      });
    }
    rows.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
    return {
      kind: "directory",
      path: displayPath,
      name,
      parent,
      size: 0,
      mtimeMs: Math.round(info.mtimeMs),
      entries: rows.slice(0, MAX_DIRECTORY_ENTRIES),
      totalEntries: rows.length,
      truncated: rows.length > MAX_DIRECTORY_ENTRIES,
    };
  }

  if (!info.isFile()) {
    throw new Error("只能预览常规文件或目录");
  }

  const limit = clampPreviewBytes(maxBytes);
  const toRead = Math.min(info.size, limit);
  const buf = Buffer.allocUnsafe(toRead);
  let bytesRead = 0;
  if (toRead > 0) {
    const fh = await open(resolved, "r");
    try {
      while (bytesRead < toRead) {
        const chunk = await fh.read(buf, bytesRead, toRead - bytesRead, bytesRead);
        if (!chunk.bytesRead) break;
        bytesRead += chunk.bytesRead;
      }
    } finally {
      await fh.close();
    }
  }
  const actualBuf = buf.subarray(0, bytesRead);
  const ext = path.posix.extname(name).toLowerCase();
  const classified = classifyFilePayload({
    name,
    ext,
    size: info.size,
    buffer: actualBuf,
    truncated: info.size > bytesRead,
  });

  return {
    kind: classified.kind,
    path: displayPath,
    name,
    parent,
    ext,
    size: info.size,
    mtimeMs: Math.round(info.mtimeMs),
    mime: classified.mime,
    language: classified.language,
    text: classified.text,
    truncated: classified.truncated,
    previewBytes: bytesRead,
    maxRawBytes: MAX_RAW_FILE_BYTES,
  };
}

export const REMOTE_FILE_PREVIEW_PROBE = String.raw`
import base64, json, os, stat, sys

p = sys.argv[1]
max_bytes = max(4096, min(${MAX_TEXT_PREVIEW_CAP}, int(sys.argv[2])))
try:
    real = os.path.realpath(p)
    st = os.stat(real)
except OSError as exc:
    raise SystemExit(f"无法读取文件：{exc}")

name = os.path.basename(real) or real
parent = os.path.dirname(real)
if parent == real:
    parent = None

if stat.S_ISDIR(st.st_mode):
    entries = []
    try:
        with os.scandir(real) as it:
            for item in it:
                is_dir = False
                size = 0
                mtime_ms = 0
                try:
                    ist = item.stat(follow_symlinks=True)
                    is_dir = stat.S_ISDIR(ist.st_mode)
                    size = 0 if is_dir else int(ist.st_size)
                    mtime_ms = int(ist.st_mtime * 1000)
                except OSError:
                    try:
                        is_dir = item.is_dir(follow_symlinks=False)
                    except OSError:
                        is_dir = False
                entries.append({
                    "name": item.name,
                    "path": os.path.join(real, item.name),
                    "isDir": is_dir,
                    "size": size,
                    "mtimeMs": mtime_ms,
                })
    except OSError as exc:
        raise SystemExit(f"无法读取目录：{exc}")
    entries.sort(key=lambda e: (0 if e["isDir"] else 1, e["name"].lower()))
    total = len(entries)
    print(json.dumps({
        "kind": "directory",
        "path": real,
        "name": name,
        "parent": parent,
        "size": 0,
        "mtimeMs": int(st.st_mtime * 1000),
        "entries": entries[:${MAX_DIRECTORY_ENTRIES}],
        "totalEntries": total,
        "truncated": total > ${MAX_DIRECTORY_ENTRIES},
    }, ensure_ascii=False))
    sys.exit(0)

if not stat.S_ISREG(st.st_mode):
    raise SystemExit("只能预览常规文件或目录")

size = int(st.st_size)
mtime_ms = int(st.st_mtime * 1000)
ext = os.path.splitext(name)[1].lower()
fd = os.open(real, os.O_RDONLY | os.O_NONBLOCK)
with os.fdopen(fd, "rb") as f:
    head = f.read(min(size, 4096))
    is_media = (
        head.startswith(b"%PDF-")
        or head.startswith(b"\x89PNG\r\n\x1a\n")
        or head.startswith(b"\xff\xd8\xff")
        or head.startswith(b"GIF87a")
        or head.startswith(b"GIF89a")
        or (head[:4] == b"RIFF" and head[8:12] in (b"WEBP", b"WAVE"))
        or (head[4:8] == b"ftyp")
        or (head[:4] == b"\x1a\x45\xdf\xa3" and b"webm" in head)
        or head.startswith(b"OggS")
        or head.startswith(b"fLaC")
        or (ext == ".svg" and (b"<svg" in head.lower()))
        or (ext == ".bmp" and head.startswith(b"BM"))
        or (ext == ".ico" and head.startswith(b"\x00\x00\x01\x00"))
        or (ext == ".mp3" and (head.startswith(b"ID3") or (len(head) >= 2 and head[0] == 0xff and (head[1] & 0xe0) == 0xe0)))
    )
    if is_media or (b"\x00" in head):
        data_b64 = base64.b64encode(head).decode("ascii")
        print(json.dumps({
            "kind": "probe",
            "path": real,
            "name": name,
            "parent": parent,
            "ext": ext,
            "size": size,
            "mtimeMs": mtime_ms,
            "dataB64": data_b64,
            "bytesRead": len(head),
        }, ensure_ascii=False))
        sys.exit(0)
    rest = f.read(max(0, min(size, max_bytes) - len(head)))
    buf = head + rest

print(json.dumps({
    "kind": "probe",
    "path": real,
    "name": name,
    "parent": parent,
    "ext": ext,
    "size": size,
    "mtimeMs": mtime_ms,
    "dataB64": base64.b64encode(buf).decode("ascii"),
    "bytesRead": len(buf),
}, ensure_ascii=False))
`;

export const REMOTE_FILE_RAW_PROBE = String.raw`
import json, os, re, stat, sys

p = sys.argv[1]
range_hdr = sys.argv[2] if len(sys.argv) > 2 else ""
max_raw = ${MAX_RAW_FILE_BYTES}
try:
    real = os.path.realpath(p)
    fd = os.open(real, os.O_RDONLY | os.O_NONBLOCK)
except OSError as exc:
    raise SystemExit(f"无法读取文件：{exc}")

with os.fdopen(fd, "rb") as f:
    st = os.fstat(f.fileno())
    if not stat.S_ISREG(st.st_mode):
        raise SystemExit("只能下载或读取常规文件")
    size = int(st.st_size)
    if size > max_raw:
        raise SystemExit(f"文件大小超过 {max_raw // (1024 * 1024)} MiB 限制")
    head = f.read(min(size, 4096))
    start, end, status = 0, (size - 1 if size > 0 else -1), 200
    if range_hdr:
        m = re.fullmatch(r"bytes=(\d*)-(\d*)", range_hdr.strip())
        if not m or not any(m.groups()) or size == 0:
            status = 416
        elif not m[1]:
            suffix = int(m[2])
            if suffix <= 0:
                status = 416
            else:
                start = max(0, size - suffix)
        else:
            start = int(m[1])
            if m[2]:
                end = min(end, int(m[2]))
        if status != 416 and (start >= size or start > end):
            status = 416
        if status != 416:
            status = 206
    import base64
    meta = {
        "path": real,
        "name": os.path.basename(real) or real,
        "ext": os.path.splitext(real)[1].lower(),
        "size": size,
        "start": start,
        "end": end,
        "status": status,
        "headB64": base64.b64encode(head).decode("ascii"),
    }
    sys.stdout.buffer.write((json.dumps(meta, ensure_ascii=False) + "\n").encode("utf-8"))
    sys.stdout.buffer.flush()
    if status != 416 and size > 0 and end >= start:
        f.seek(start)
        remaining = end - start + 1
        while remaining > 0:
            chunk = f.read(min(65536, remaining))
            if not chunk:
                break
            sys.stdout.buffer.write(chunk)
            remaining -= len(chunk)
`;

export async function readSshFilePreview({
  host,
  requestedPath,
  maxBytes = MAX_TEXT_PREVIEW_BYTES,
  runSshCommand,
  shellQuote,
  cleanError,
}) {
  const validated = validateFilePath(requestedPath, { allowWindows: false });
  const limit = clampPreviewBytes(maxBytes);
  const result = await runSshCommand(
    host,
    `python3 - ${shellQuote(validated)} ${limit}`,
    REMOTE_FILE_PREVIEW_PROBE,
    25_000,
    Math.ceil(limit * 1.45) + 512_000,
  );
  if (result.code !== 0) {
    throw new Error(cleanError(result.stderr || result.stdout) || "远端文件读取失败");
  }
  const parsed = JSON.parse(result.stdout.trim());
  if (parsed.kind === "directory") {
    return parsed;
  }
  const buf = Buffer.from(parsed.dataB64 || "", "base64");
  const bytesRead = Number(parsed.bytesRead) || buf.length;
  const classified = classifyFilePayload({
    name: parsed.name,
    ext: parsed.ext,
    size: Number(parsed.size) || 0,
    buffer: buf,
    truncated: (Number(parsed.size) || 0) > bytesRead,
  });
  return {
    kind: classified.kind,
    path: parsed.path,
    name: parsed.name,
    parent: parsed.parent || null,
    ext: parsed.ext || "",
    size: Number(parsed.size) || 0,
    mtimeMs: Number(parsed.mtimeMs) || 0,
    mime: classified.mime,
    language: classified.language,
    text: classified.text,
    truncated: classified.truncated,
    previewBytes: bytesRead,
    maxRawBytes: MAX_RAW_FILE_BYTES,
  };
}

function buildRawHeaders({ name, ext, head, download, status, start, end, size }) {
  const media = detectBinaryMedia(head, ext);
  const inlineMime = media?.mime
    ? media.mime
    : decodeTextBuffer(head, { truncated: size > head.length }) !== null
      ? "text/plain; charset=utf-8"
      : "application/octet-stream";
  const safeInlineMime = SAFE_INLINE_MIMES.has(inlineMime)
    ? inlineMime
    : "application/octet-stream";

  const headers = {
    "Content-Type": download ? "application/octet-stream" : safeInlineMime,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
  if (download) {
    headers["Content-Disposition"] = contentDispositionAttachment(name);
    headers["Content-Security-Policy"] = "default-src 'none'; sandbox";
  } else if (safeInlineMime !== "application/pdf") {
    headers["Content-Security-Policy"] =
      safeInlineMime === "image/svg+xml"
        ? "default-src 'none'; style-src 'unsafe-inline'; sandbox"
        : safeInlineMime.startsWith("video/") || safeInlineMime.startsWith("audio/")
          ? "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'"
          : "default-src 'none'; sandbox";
  }
  if (status === 416) {
    headers["Content-Range"] = `bytes */${size}`;
  } else if (status === 206) {
    headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    headers["Content-Length"] = String(end - start + 1);
  } else {
    headers["Content-Length"] = String(size);
  }
  return headers;
}

async function streamLocalRawFile(request, response, requestedPath, { download, jsonResponse }) {
  const validated = validateFilePath(requestedPath, { allowWindows: process.platform === "win32" });
  const resolved = await realpath(validated);
  const info = await stat(resolved);
  if (!info.isFile()) {
    jsonResponse(response, 400, { error: "只能下载或读取常规文件" });
    return;
  }
  if (info.size > MAX_RAW_FILE_BYTES) {
    jsonResponse(response, 413, {
      error: `文件大小超过 ${Math.round(MAX_RAW_FILE_BYTES / (1024 * 1024))} MiB 限制`,
    });
    return;
  }
  const headLen = Math.min(info.size, 4096);
  const head = Buffer.allocUnsafe(headLen);
  if (headLen > 0) {
    const fh = await open(resolved, "r");
    try {
      await fh.read(head, 0, headLen, 0);
    } finally {
      await fh.close();
    }
  }
  const range = parseByteRange(request.headers.range, info.size);
  const name = path.posix.basename(resolved.replaceAll("\\", "/")) || "file";
  const ext = path.posix.extname(name).toLowerCase();
  const headers = buildRawHeaders({
    name,
    ext,
    head,
    download,
    status: range.status,
    start: range.start,
    end: range.end,
    size: info.size,
  });

  if (range.status === 416) {
    response.writeHead(416, headers);
    response.end();
    return;
  }
  response.writeHead(range.status, headers);
  if (request.method === "HEAD" || info.size === 0) {
    response.end();
    return;
  }
  const stream = createReadStream(resolved, { start: range.start, end: range.end });
  const cleanup = () => stream.destroy();
  response.once("close", cleanup);
  stream.on("error", () => {
    if (!response.writableEnded) response.destroy();
  });
  stream.pipe(response);
}

async function streamSshRawFile(
  request,
  response,
  { host, requestedPath, download, sshConfig, spawnProcess = spawn, jsonResponse, cleanError },
) {
  if (activeRawReads >= MAX_ACTIVE_RAW_READS) {
    response.setHeader("Retry-After", "2");
    jsonResponse(response, 503, { error: "远端文件下载繁忙，请稍后重试" });
    return;
  }
  const validated = validateFilePath(requestedPath, { allowWindows: false });
  activeRawReads++;
  let child;
  let timer;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeRawReads = Math.max(0, activeRawReads - 1);
    clearTimeout(timer);
    if (child && !child.killed) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
  };
  const refreshTimeout = () => {
    clearTimeout(timer);
    timer = setTimeout(release, 60_000);
  };

  try {
    const quote = (s) => `'${String(s).replaceAll("'", `'"'"'`)}'`;
    const rangeHeader = String(request.headers.range || "");
    const sshArgs = [
      ...(sshConfig ? ["-F", sshConfig] : []),
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=8",
      "--",
      host,
      `python3 - ${quote(validated)} ${quote(rangeHeader)}`,
    ];
    child = spawnProcess("ssh", sshArgs, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let errors = "";
    const completion = new Promise((resolve) => {
      child.once("error", (error) => resolve({ error }));
      child.once("close", (code) => resolve({ code }));
    });
    child.stderr.on("data", (chunk) => {
      errors = (errors + chunk.toString()).slice(-2000);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(REMOTE_FILE_RAW_PROBE);

    response.once("close", () => {
      if (!response.writableEnded) release();
    });
    refreshTimeout();

    const iterator = child.stdout[Symbol.asyncIterator]();
    let initial = Buffer.alloc(0);
    let newline = -1;
    while (newline < 0) {
      const next = await iterator.next();
      if (next.done) {
        const doneState = await completion;
        const msg = cleanError(errors) || doneState?.error?.message || "远端文件读取失败";
        throw new Error(msg);
      }
      refreshTimeout();
      initial = Buffer.concat([initial, next.value]);
      newline = initial.indexOf(10);
      if ((newline < 0 && initial.length > 32_768) || newline > 32_768) {
        throw new Error("远端文件响应头异常");
      }
    }
    const meta = JSON.parse(initial.subarray(0, newline).toString("utf8"));
    const head = Buffer.from(meta.headB64 || "", "base64");
    const headers = buildRawHeaders({
      name: meta.name,
      ext: meta.ext,
      head,
      download,
      status: meta.status,
      start: meta.start,
      end: meta.end,
      size: meta.size,
    });
    if (meta.status === 416) {
      response.writeHead(416, headers);
      response.end();
      release();
      return;
    }
    response.writeHead(meta.status, headers);
    if (request.method === "HEAD" || meta.size === 0) {
      response.end();
      release();
      return;
    }
    const firstChunk = initial.subarray(newline + 1);
    if (firstChunk.length && !response.writableEnded) {
      response.write(firstChunk);
    }
    while (!released && !response.writableEnded) {
      const next = await iterator.next();
      if (next.done) break;
      refreshTimeout();
      if (!response.write(next.value)) {
        await new Promise((resolve) => response.once("drain", resolve));
      }
    }
    if (!response.writableEnded) response.end();
  } catch (error) {
    if (!response.headersSent) {
      const msg = error instanceof Error ? error.message : String(error);
      const code = /超过.*限制/.test(msg) ? 413 : 400;
      jsonResponse(response, code, { error: msg });
    } else if (!response.writableEnded) {
      response.destroy();
    }
  } finally {
    release();
  }
}

export function remoteFileRoutes({
  getHost,
  runSshCommand,
  shellQuote,
  cleanError = (value) => String(value || "").trim(),
  jsonResponse,
  sshConfig,
  trustedOrigins,
  spawnProcess = spawn,
}) {
  return async (request, response, url) => {
    if (url.pathname !== "/api/remote/file") return false;
    if (!["GET", "HEAD"].includes(request.method || "")) {
      jsonResponse(response, 405, { error: "只允许读取远端文件" });
      return true;
    }
    if (!isAllowedFileRequest(request, trustedOrigins)) {
      jsonResponse(response, 403, { error: "拒绝跨站读取远端文件" });
      return true;
    }
    try {
      const requestedHost = (url.searchParams.get("host") || "").trim();
      const requestedPath = url.searchParams.get("path") || "";
      const raw = url.searchParams.get("raw") === "1" || url.searchParams.get("download") === "1";
      const download = url.searchParams.get("download") === "1";
      const maxBytes = clampPreviewBytes(url.searchParams.get("maxBytes"));

      const host =
        requestedHost === LOCAL_HOST
          ? { alias: LOCAL_HOST, reachable: true }
          : getHost(requestedHost);
      if (!host?.reachable) {
        jsonResponse(response, 404, { error: "所选主机当前不可连接" });
        return true;
      }

      if (raw) {
        if (host.alias === LOCAL_HOST) {
          await streamLocalRawFile(request, response, requestedPath, { download, jsonResponse });
        } else {
          await streamSshRawFile(request, response, {
            host: host.alias,
            requestedPath,
            download,
            sshConfig,
            spawnProcess,
            jsonResponse,
            cleanError,
          });
        }
        return true;
      }

      const payload =
        host.alias === LOCAL_HOST
          ? await readLocalFilePreview(requestedPath, { maxBytes })
          : await readSshFilePreview({
              host: host.alias,
              requestedPath,
              maxBytes,
              runSshCommand,
              shellQuote,
              cleanError,
            });
      response.setHeader("Cache-Control", "private, no-store");
      jsonResponse(response, 200, { host: host.alias, ...payload });
    } catch (error) {
      if (!response.headersSent) {
        const message = error instanceof Error ? error.message : String(error);
        const status = /ENOENT|No such file/i.test(message) ? 404 : 400;
        jsonResponse(response, status, { error: message });
      }
    }
    return true;
  };
}
