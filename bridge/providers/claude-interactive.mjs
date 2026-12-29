import { readFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { pythonExecutable } from "../local/python-probe.mjs";
import { shellQuote } from "./cli-command.mjs";

const source = readFile(new URL("./claude-interactive.py", import.meta.url), "utf8");

async function buildEncodedClaudeSource() {
  const raw = (await source).replace(/^[ \t]*#.*$/gm, "");
  return deflateSync(Buffer.from(raw, "utf8"), { level: 9 }).toString("base64");
}

export async function claudeInteractivePythonArgv(task) {
  const code = await buildEncodedClaudeSource();
  return [
    pythonExecutable(),
    "-c",
    `import base64,zlib;exec(zlib.decompress(base64.b64decode('${code}')))`,
    String(task.id),
  ];
}

export async function claudeInteractiveCommand(task, providerSettings = {}) {
  const code = await buildEncodedClaudeSource();
  const setup = String(providerSettings?.preLaunchCommand || "").trim();
  const bootstrap = setup
    ? `${setup}\nscope_proxy_status=$?\nif [ "$scope_proxy_status" -ne 0 ]; then exit "$scope_proxy_status"; fi\n`
    : "";
  return `${bootstrap}exec python3 -c ${shellQuote(`import base64,zlib;exec(zlib.decompress(base64.b64decode('${code}')))`)} ${shellQuote(task.id)}`;
}
