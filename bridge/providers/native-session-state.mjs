import { readFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { shellQuote } from "./cli-command.mjs";
const source = readFile(new URL("./native-session-state.py", import.meta.url));
export async function nativeGuardCommand(payload) {
  const code = deflateSync(await source, { level: 9 }).toString("base64");
  const raw = Buffer.from(JSON.stringify(payload));
  const arg = raw.length > 1024
    ? `z:${deflateSync(raw, { level: 9 }).toString("base64url")}`
    : raw.toString("base64url");
  return `python3 -c ${shellQuote(`import base64,zlib;exec(zlib.decompress(base64.b64decode('${code}')))`)} ${shellQuote(arg)}`;
}
export function nativeSessionState(run) {
  return async (host, sessionId, action, provider = "claude", { agyProfile = "", agyTargetProfile } = {}) => {
    const result = await run(
      host,
      await nativeGuardCommand({
        sessionId,
        action,
        provider,
        ...(agyProfile ? { agyProfile } : {}),
        ...(agyTargetProfile !== undefined ? { agyTargetProfile } : {}),
      }),
      "",
      15000,
      64000,
    );
    if (result.code !== 0) throw new Error((result.stderr || "无法核实 Agent 会话状态").trim().split("\n").at(-1));
    return JSON.parse(result.stdout.trim());
  };
}
