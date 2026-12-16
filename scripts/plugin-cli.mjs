import path from "node:path";
import { inspectPackage, installPackage, installedPackages, removePackage, updatePackage } from "../bridge/plugins/package.mjs";

const [operation, ...args] = process.argv.slice(2);
const stateDirectory = process.env.SCOPE_STATE_DIR
  ? path.resolve(process.env.SCOPE_STATE_DIR)
  : path.resolve(".scope");

function bridgeOrigin(argv) {
  let explicitUrl = process.env.SCOPE_BRIDGE_URL || "";
  let explicitPort = process.env.SCOPE_BRIDGE_PORT || "4815";
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--bridge-url" && argv[i + 1]) {
      explicitUrl = argv[i + 1];
      i++;
    } else if (token.startsWith("--bridge-url=")) {
      explicitUrl = token.slice("--bridge-url=".length);
    } else if (token === "--bridge-port" && argv[i + 1]) {
      explicitPort = argv[i + 1];
      i++;
    } else if (token.startsWith("--bridge-port=")) {
      explicitPort = token.slice("--bridge-port=".length);
    }
  }
  return (explicitUrl || `http://127.0.0.1:${explicitPort}`).replace(/\/+$/, "");
}

function parseCallPayload(argv) {
  let payload = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--bridge-url" || token === "--bridge-port") {
      i++;
      continue;
    }
    if (token.startsWith("--bridge-url=") || token.startsWith("--bridge-port=")) {
      continue;
    }
    if (token === "--json" && argv[i + 1]) {
      const parsed = JSON.parse(argv[i + 1]);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("--json 必须是 JSON 对象");
      }
      payload = { ...payload, ...parsed };
      i++;
      continue;
    }
    if (token.startsWith("--json=")) {
      const parsed = JSON.parse(token.slice("--json=".length));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("--json 必须是 JSON 对象");
      }
      payload = { ...payload, ...parsed };
      continue;
    }
    if (token.startsWith("--")) {
      const raw = token.slice(2);
      const eq = raw.indexOf("=");
      let key;
      let val;
      if (eq >= 0) {
        key = raw.slice(0, eq);
        val = raw.slice(eq + 1);
      } else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) {
        key = raw;
        val = argv[i + 1];
        i++;
      } else {
        key = raw;
        val = true;
      }
      if (val === "true") val = true;
      else if (val === "false") val = false;
      payload[key] = val;
    }
  }
  return payload;
}

async function run() {
  let result;
  if (operation === "inspect" && args[0]) {
    const { manifest, digest, size } = inspectPackage(args[0]);
    result = {
      manifest,
      digest,
      bytes: size,
      trust: "启用后以 SCOPE 服务权限执行 Node.js 代码；不是沙箱。",
    };
  } else if (operation === "add" && args[0]) {
    result = installPackage(args[0], stateDirectory);
  } else if (operation === "update" && args[0]) {
    result = updatePackage(args[0], stateDirectory);
  } else if (operation === "remove" && args[0]) {
    result = removePackage(args[0], stateDirectory);
  } else if (operation === "list") {
    result = installedPackages(stateDirectory).map(({ id, manifest, digest, error }) => ({
      id,
      manifest,
      digest,
      error,
    }));
  } else if (operation === "status") {
    const origin = bridgeOrigin(args);
    const res = await fetch(`${origin}/api/plugins`, {
      headers: { Accept: "application/json" },
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
    result = body;
  } else if (operation === "call" && args[0] && args[1]) {
    const [pluginId, actionId, ...rest] = args;
    const origin = bridgeOrigin(rest);
    const payload = parseCallPayload(rest);
    const res = await fetch(
      `${origin}/api/plugins/${encodeURIComponent(pluginId)}/actions/${encodeURIComponent(actionId)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
      },
    );
    const body = await res.json();
    if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
    result = body;
  } else {
    throw new Error(
      "用法：scope plugin inspect|add|update <本地目录> / list / remove <插件ID> / status / call <插件ID> <操作ID> [--json '{...}' | --key=value]",
    );
  }
  console.log(JSON.stringify(result, null, 2));
  if (result?.restartRequired) {
    console.log("重启 SCOPE 后生效。在设置 → 插件中启停；仅启用你信任的代码。配置会保留。");
  }
}

run().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
