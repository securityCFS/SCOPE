export const LOCAL_HOST = "@local";
/** Federated hosts owned by a peer SCOPE: `peer:<peerId>/<alias>`. */
export const PEER_HOST_PREFIX = "peer:";
export const isPeerHost = (host) =>
  typeof host === "string" && host.startsWith(PEER_HOST_PREFIX);

export const hostLabel = (host, locale = "zh-CN") => {
  if (host === LOCAL_HOST) return locale === "en" ? "Local" : "本机";
  if (isPeerHost(host)) {
    const rest = host.slice(PEER_HOST_PREFIX.length);
    const slash = rest.indexOf("/");
    if (slash > 0) return `${rest.slice(slash + 1)} @${rest.slice(0, slash)}`;
  }
  return host;
};

export function workingDirectory(host, value) {
  const cwd = typeof value === "string" ? value.trim() : "";
  if (!cwd || cwd.length > 4000 || /[\x00-\x1f\x7f]/.test(cwd))
    throw new Error("请输入有效的工作目录");
  if (host === LOCAL_HOST) {
    const unwrapped = cwd
      .replace(/^\\\\\?\\([A-Za-z]:[\\/])/, "$1")
      .replace(/^\/\/\?\/([A-Za-z]:\/)/, "$1")
      .replace(/^\\\\\?\\UNC\\/i, "\\\\")
      .replace(/^\/\/\?\/UNC\//i, "//");
    if (!/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+|\/)/.test(unwrapped))
      throw new Error("请输入本机绝对目录，例如 C:/projects 或 /workspace");
    const normalized = unwrapped
      .replaceAll("\\", "/")
      .replace(/^([a-z]):/, (_, drive) => `${drive.toUpperCase()}:`);
    return (
      normalized.replace(/\/+$/, "") +
        (/^[A-Z]:\/$/.test(normalized) ? "/" : "") || "/"
    );
  }
  if (!cwd.startsWith("/")) throw new Error("请输入远端 Linux 绝对目录");
  return cwd.replace(/\/+$/, "") || "/";
}
