import { LOCAL_HOST } from "../../lib/execution-host.js";
import { createPluginEventsApi } from "./event-hub.mjs";

/**
 * Capability-gated Bridge host services exposed to Protocol v2 / v3 plugins.
 * Only capabilities explicitly declared in `manifest.capabilities` are mounted.
 */
export function createPluginHostContext(manifest, services = {}, options = {}) {
  const caps = new Set(Array.isArray(manifest?.capabilities) ? manifest.capabilities : []);
  const protocolVersion = Number(manifest?.protocolVersion || 1);
  const host = {};

  if (caps.has("hosts:read") && typeof services.listHosts === "function") {
    host.hosts = Object.freeze({
      list: () => services.listHosts(),
      get: (alias) => services.listHosts().find((h) => h.alias === alias) || null,
    });
  }

  if (caps.has("ssh:exec") && typeof services.runCommand === "function") {
    host.ssh = Object.freeze({
      run: async (alias, command, options = {}) => {
        const target = String(alias || "").trim();
        if (!target) throw new Error("请指定目标主机");
        if (target !== LOCAL_HOST && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(target)) {
          throw new Error("无效的目标主机别名");
        }
        return services.runCommand(target, String(command || ""), options);
      },
      runGit: typeof services.runGit === "function"
        ? async (alias, cwd, gitArgs, options = {}) => {
            const target = String(alias || "").trim();
            if (!target) throw new Error("请指定目标主机");
            if (target !== LOCAL_HOST && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(target)) {
              throw new Error("无效的目标主机别名");
            }
            return services.runGit(target, String(cwd || ""), gitArgs, options);
          }
        : undefined,
    });
  }

  if (caps.has("sessions:read") && typeof services.listSessions === "function") {
    host.sessions = {
      list: (filter = {}) => services.listSessions(filter),
      read: typeof services.readSession === "function"
        ? (query) => services.readSession(query)
        : async () => null,
    };
  }

  if (caps.has("sessions:spawn") && typeof services.spawnSession === "function") {
    host.sessions = {
      ...(host.sessions || {}),
      spawn: (request) => services.spawnSession(request),
    };
  }

  if (
    protocolVersion >= 3 &&
    caps.has("sessions:send") &&
    typeof services.sendSession === "function"
  ) {
    host.sessions = {
      ...(host.sessions || {}),
      send: (request) => services.sendSession(request),
    };
  }

  if (host.sessions) {
    Object.freeze(host.sessions);
  }

  if (
    protocolVersion >= 3 &&
    caps.has("coordinator:read") &&
    typeof services.readCoordinatorSnapshot === "function"
  ) {
    host.coordinator = Object.freeze({
      snapshot: () => services.readCoordinatorSnapshot(),
    });
  }

  if (
    protocolVersion >= 3 &&
    caps.has("events:publish") &&
    services.registry?.eventHub
  ) {
    host.events = createPluginEventsApi(
      services.registry.eventHub,
      manifest.id,
      options.isAlive,
    );
  }

  if (caps.has("plugins:call") && services.registry) {
    host.plugins = Object.freeze({
      isEnabled: (pluginId) => {
        try {
          return Boolean(services.registry.describe(pluginId)?.enabled);
        } catch {
          return false;
        }
      },
      invoke: (pluginId, actionId, input = {}) => {
        if (pluginId === manifest.id) {
          throw new Error("插件不能通过 host.plugins 递归调用自身");
        }
        return services.registry.invoke(pluginId, actionId, input);
      },
    });
  }

  return Object.freeze(host);
}
