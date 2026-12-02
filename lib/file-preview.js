export const FILE_PREVIEW_EVENT = "scope:open-file-preview";

export function openRemoteFilePreview(target) {
  if (typeof window === "undefined" || !target?.host || !target?.path) return;
  window.dispatchEvent(
    new CustomEvent(FILE_PREVIEW_EVENT, {
      detail: {
        host: String(target.host),
        cwd: target.cwd ? String(target.cwd) : "",
        path: String(target.path),
        line: typeof target.line === "number" && target.line > 0 ? target.line : null,
        column:
          typeof target.column === "number" && target.column > 0
            ? target.column
            : null,
      },
    }),
  );
}

export function subscribeRemoteFilePreview(listener) {
  if (typeof window === "undefined") return () => {};
  const handler = (event) => {
    const detail = event?.detail;
    if (detail?.host && detail?.path) {
      listener(detail);
    }
  };
  window.addEventListener(FILE_PREVIEW_EVENT, handler);
  return () => window.removeEventListener(FILE_PREVIEW_EVENT, handler);
}

export function buildRemoteFileUrl(
  bridgeUrlFn,
  { host, path, raw = false, download = false, maxBytes = null },
) {
  const params = new URLSearchParams();
  params.set("host", String(host || ""));
  params.set("path", String(path || ""));
  if (raw || download) params.set("raw", "1");
  if (download) params.set("download", "1");
  if (typeof maxBytes === "number" && maxBytes > 0) {
    params.set("maxBytes", String(Math.floor(maxBytes)));
  }
  return bridgeUrlFn(`/api/remote/file?${params.toString()}`);
}

export function formatFileSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = n / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unit]}`;
}

export function splitPathBreadcrumbs(filePath) {
  const normalized = String(filePath || "").replaceAll("\\", "/").trim();
  if (!normalized) return [];
  const winMatch = /^([a-zA-Z]:)(\/.*)?$/.exec(normalized);
  if (winMatch) {
    const drive = winMatch[1];
    const rest = (winMatch[2] || "/").split("/").filter(Boolean);
    const crumbs = [{ label: `${drive}/`, path: `${drive}/` }];
    let acc = drive;
    for (const seg of rest) {
      acc = `${acc}/${seg}`;
      crumbs.push({ label: seg, path: acc });
    }
    return crumbs;
  }
  const parts = normalized.split("/").filter(Boolean);
  const crumbs = [{ label: "/", path: "/" }];
  let acc = "";
  for (const seg of parts) {
    acc = `${acc}/${seg}`;
    crumbs.push({ label: seg, path: acc });
  }
  return crumbs;
}

export function parentDirOfPath(filePath) {
  const normalized = String(filePath || "").replaceAll("\\", "/").trim();
  if (!normalized || normalized === "/" || /^[a-zA-Z]:\/?$/.test(normalized)) {
    return normalized || "/";
  }
  const trimmed = normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
  const idx = trimmed.lastIndexOf("/");
  if (idx < 0) return "/";
  if (idx === 0) return "/";
  const parent = trimmed.slice(0, idx);
  return /^[a-zA-Z]:$/.test(parent) ? `${parent}/` : parent;
}
