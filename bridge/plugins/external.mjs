import path from "node:path";
import { pathToFileURL } from "node:url";
import { LOCAL_HOST } from "../../lib/execution-host.js";
import { PluginConfigStore } from "./config-store.mjs";
import { createPluginHostContext } from "./host-services.mjs";
import { installedPackages, inspectPackage } from "./package.mjs";

const VALID_BADGE_TONES = new Set(["neutral", "accent", "success", "warning", "danger"]);

/** Trusted native Node extensions (Protocol v1 / v2 / v3), not a sandbox. */
export function createExternalPlugin(pkg, stateDirectory, hostServices = null) {
  const manifest = pkg.manifest;
  const actionMeta = new Map(manifest.actions.map((a) => [a.id, a]));
  const dataDir = path.join(stateDirectory, "plugin-data", manifest.id);
  const store = new PluginConfigStore({
    filename: path.join(dataDir, "settings.json"),
    migrate: () => ({
      enabled: false,
      config: Object.fromEntries(manifest.settings.map((f) => [f.key, f.default || ""])),
    }),
    validate(value) {
      if (
        typeof value.enabled !== "boolean" ||
        !value.config ||
        Array.isArray(value.config) ||
        typeof value.config !== "object"
      ) {
        throw new Error("无效的插件设置");
      }
      if (Object.keys(value.config).some((key) => !manifest.settings.some((f) => f.key === key))) {
        throw new Error("未知插件设置");
      }
      const config = {};
      for (const field of manifest.settings) {
        const v = value.config[field.key] ?? field.default ?? "";
        if (
          typeof v !== "string" ||
          v.length > 4096 ||
          (value.enabled && field.requiredWhenEnabled && !v.trim())
        ) {
          throw new Error(`请填写有效的${field.label}`);
        }
        if (
          v &&
          field.type === "ssh-host" &&
          !(manifest.protocolVersion >= 2 && v === LOCAL_HOST) &&
          !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(v)
        ) {
          throw new Error("无效的 SSH 主机");
        }
        if (field.type === "boolean" && v !== "" && v !== "true" && v !== "false") {
          throw new Error(`无效的布尔设置：${field.label}`);
        }
        if (
          field.type === "select" &&
          v &&
          Array.isArray(field.options) &&
          !field.options.some((opt) => opt.value === v)
        ) {
          throw new Error(`无效的选项：${field.label}`);
        }
        config[field.key] = v;
      }
      return { enabled: value.enabled, config };
    },
  });

  let started = false;
  let generation = 0;
  let state = "disabled";
  let error = null;
  let serialRunning = 0;
  let activeCount = 0;
  let disposers = [];
  let actions = new Map();
  let badgeProvider = null;

  function dispose() {
    generation++;
    actions.clear();
    badgeProvider = null;
    hostServices?.registry?.eventHub?.reset?.(manifest.id);
    for (const fn of disposers.splice(0).reverse()) {
      try {
        Promise.resolve(fn()).catch((cause) => {
          error = cause.message;
        });
      } catch (cause) {
        error = cause.message;
      }
    }
  }

  async function mount() {
    dispose();
    error = null;
    if (!started || !store.read().enabled) {
      state = "disabled";
      return;
    }
    const ownGeneration = generation;
    const alive = () => generation === ownGeneration;
    state = "loading";
    try {
      if (inspectPackage(pkg.directory).digest !== pkg.digest) {
        throw new Error("插件文件已改变，请重新导入");
      }
      const extension = await import(pathToFileURL(path.join(pkg.directory, manifest.entry)).href);
      if (!alive()) return;
      if (typeof extension.apply !== "function") {
        throw new Error("插件必须导出 apply(ctx)");
      }
      const ctx = {
        config: store.read().config,
        ...(manifest.protocolVersion >= 3
          ? {
              dataDir,
              topbarBadge(provider) {
                if (!alive()) throw new Error("插件已卸载");
                if (typeof provider !== "function") {
                  throw new Error("topbarBadge 回调必须是函数");
                }
                badgeProvider = provider;
              },
            }
          : {}),
        ...(manifest.protocolVersion >= 2 && hostServices
          ? { host: createPluginHostContext(manifest, hostServices, { isAlive: alive }) }
          : {}),
        action(id, handler) {
          if (!alive()) throw new Error("插件已卸载");
          if (!actionMeta.has(id) || actions.has(id) || typeof handler !== "function") {
            throw new Error("操作未声明或重复注册");
          }
          actions.set(id, handler);
        },
        onDispose(fn) {
          if (typeof fn !== "function") throw new Error("清理器必须是函数");
          if (!alive()) Promise.resolve().then(fn).catch(() => {});
          else disposers.push(fn);
        },
      };
      await extension.apply(ctx);
      if (alive()) {
        if (manifest.actions.some((a) => !actions.has(a.id))) {
          throw new Error("插件没有注册清单中的全部操作");
        }
        state = "idle";
        hostServices?.notifyClients?.();
      }
    } catch (cause) {
      if (alive()) {
        dispose();
        error = cause.message;
        state = "error";
        hostServices?.notifyClients?.();
      }
    }
  }

  return {
    manifest,
    store,
    source: "local",
    busy: () => activeCount > 0,
    topbarBadge: () => {
      if (!started || state !== "idle" || typeof badgeProvider !== "function") return null;
      try {
        const raw = badgeProvider();
        if (!raw || typeof raw !== "object") return null;
        const text = String(raw.text ?? "").trim();
        if (!text) return null;
        return {
          text: text.slice(0, 64),
          tone: VALID_BADGE_TONES.has(raw.tone) ? raw.tone : "neutral",
        };
      } catch {
        return null;
      }
    },
    status: () => ({ state: activeCount ? "running" : state, result: { error } }),
    configure: () => {
      void mount();
    },
    start() {
      if (!started) {
        started = true;
        void mount();
      }
    },
    stop() {
      started = false;
      dispose();
      state = "disabled";
    },
    async invoke(id, input) {
      const meta = actionMeta.get(id);
      const isParallel = meta?.concurrency === "parallel";
      if (state !== "idle" || !actions.has(id) || (!isParallel && serialRunning > 0)) {
        throw Object.assign(new Error(error || "插件尚未就绪或正在执行操作"), { statusCode: 409 });
      }
      activeCount++;
      if (!isParallel) serialRunning++;
      try {
        return (await actions.get(id)(input ?? {})) ?? null;
      } finally {
        activeCount--;
        if (!isParallel) serialRunning--;
      }
    },
  };
}

export function loadExternalPlugins(registry, stateDirectory, hostServices = null) {
  let packages;
  try {
    packages = installedPackages(stateDirectory);
  } catch (error) {
    registry.loadErrors.push({ id: "extensions", error: error.message });
    return;
  }
  for (const pkg of packages) {
    try {
      if (pkg.error) throw new Error(pkg.error);
      registry.register(createExternalPlugin(pkg, stateDirectory, hostServices));
    } catch (error) {
      registry.loadErrors.push({ id: pkg.id, error: error.message });
    }
  }
}
