import { PluginEventHub } from "./event-hub.mjs";

export const PLUGIN_PROTOCOL_VERSION = 3;
export const SUPPORTED_PLUGIN_PROTOCOL_VERSIONS = Object.freeze([1, 2, 3]);
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

function secretKeysOf(manifest) {
  return (manifest?.settings || [])
    .filter((field) => field?.type === "secret")
    .map((field) => field.key);
}

function redactStoredConfig(manifest, stored) {
  const secretKeys = secretKeysOf(manifest);
  const config = { ...(stored?.config || {}) };
  const configuredSecrets = [];
  for (const key of secretKeys) {
    if (typeof config[key] === "string" && config[key].length > 0) {
      configuredSecrets.push(key);
    }
    config[key] = "";
  }
  return { config, configuredSecrets };
}

function mergeSecretConfig(manifest, currentConfig, incomingValue) {
  const secretKeys = secretKeysOf(manifest);
  if (!secretKeys.length) {
    return {
      enabled: incomingValue?.enabled,
      config: incomingValue?.config,
    };
  }
  const incomingConfig =
    incomingValue?.config &&
    typeof incomingValue.config === "object" &&
    !Array.isArray(incomingValue.config)
      ? incomingValue.config
      : null;
  if (!incomingConfig) {
    return {
      enabled: incomingValue?.enabled,
      config: incomingValue?.config,
    };
  }
  const clearSet = new Set(
    Array.isArray(incomingValue?.clearSecrets)
      ? incomingValue.clearSecrets.map((k) => String(k))
      : [],
  );
  const merged = { ...incomingConfig };
  for (const key of secretKeys) {
    if (clearSet.has(key)) {
      merged[key] = "";
    } else if (merged[key] === undefined || merged[key] === "") {
      merged[key] = typeof currentConfig?.[key] === "string" ? currentConfig[key] : "";
    }
  }
  return {
    enabled: incomingValue.enabled,
    config: merged,
  };
}

function validatePanelSlot(slot, actionIds, kind, protocolVersion, capabilities) {
  if (
    !slot ||
    typeof slot !== "object" ||
    typeof slot.id !== "string" ||
    !/^[a-z][a-z0-9-]{1,63}$/.test(slot.id) ||
    typeof slot.label !== "string" ||
    !slot.label.trim() ||
    typeof slot.action !== "string" ||
    !actionIds.has(slot.action)
  ) {
    throw fail(`插件 ${kind} 插槽声明无效`);
  }
  if (slot.live !== undefined) {
    if (typeof slot.live !== "boolean") {
      throw fail(`插件 ${kind} 插槽的 live 字段无效`);
    }
    if (slot.live) {
      if (protocolVersion < 3) {
        throw fail("live 实时面板需要插件协议 v3");
      }
      if (!capabilities.has("events:publish")) {
        throw fail("live 实时面板需要在 capabilities 中声明 events:publish");
      }
    }
  }
}

function validateSlots(slots, actions, protocolVersion = 2, capabilities = []) {
  if (slots === undefined) return;
  if (!slots || typeof slots !== "object" || Array.isArray(slots)) {
    throw fail("插件 slots 声明无效");
  }
  const actionIds = new Set(actions.map((a) => a.id));
  const caps = new Set(capabilities);
  if (slots.newSession !== undefined) {
    const ns = slots.newSession;
    if (
      !ns ||
      typeof ns !== "object" ||
      typeof ns.id !== "string" ||
      !/^[a-z][a-z0-9-]{1,63}$/.test(ns.id) ||
      typeof ns.label !== "string" ||
      !ns.label.trim() ||
      typeof ns.action !== "string" ||
      !actionIds.has(ns.action)
    ) {
      throw fail("插件 newSession 插槽声明无效");
    }
  }
  if (slots.conversationPanel !== undefined) {
    validatePanelSlot(slots.conversationPanel, actionIds, "conversationPanel", protocolVersion, caps);
  }
  if (slots.topbarPanel !== undefined) {
    if (protocolVersion < 3) {
      throw fail("插件 topbarPanel 插槽需要协议 v3");
    }
    validatePanelSlot(slots.topbarPanel, actionIds, "topbarPanel", protocolVersion, caps);
  }
}

/** Bundled modules and explicitly installed trusted extensions. Not a sandbox. */
export class PluginRegistry {
  constructor() {
    this.plugins = new Map();
    this.started = false;
    this.loadErrors = [];
    this.eventHub = new PluginEventHub();
  }
  register(plugin) {
    const m = plugin.manifest;
    if (!SUPPORTED_PLUGIN_PROTOCOL_VERSIONS.includes(m?.protocolVersion)) {
      throw fail("不支持的插件协议版本");
    }
    if (!/^[a-z][a-z0-9-]{1,63}$/.test(m.id || "") || this.plugins.has(m.id)) {
      throw fail("插件 ID 无效或重复");
    }
    if (
      !m.name ||
      !m.version ||
      !Array.isArray(m.capabilities) ||
      !Array.isArray(m.settings) ||
      !Array.isArray(m.actions)
    ) {
      throw fail("插件清单不完整");
    }
    if (
      m.actions.some((a) => !/^[a-z][a-z0-9-]*$/.test(a.id)) ||
      new Set(m.actions.map((a) => a.id)).size !== m.actions.length
    ) {
      throw fail("插件操作 ID 无效或重复");
    }
    for (const field of m.settings) {
      if (field?.type === "secret" && m.protocolVersion < 3) {
        throw fail("secret 设置字段需要插件协议 v3");
      }
      if (field?.type === "secret" && field.default) {
        throw fail("secret 设置字段不能在清单中硬编码默认值");
      }
    }
    validateSlots(m.slots, m.actions, m.protocolVersion, m.capabilities);
    this.plugins.set(m.id, plugin);
  }
  get(id) {
    const p = this.plugins.get(id);
    if (!p) throw fail("插件不存在", 404);
    return p;
  }
  describe(id) {
    const p = this.get(id);
    const { result, ...status } = p.status();
    const stored = p.store.read();
    const { config, configuredSecrets } = redactStoredConfig(p.manifest, stored);
    return {
      manifest: p.manifest,
      source: p.source || "builtin",
      ...stored,
      config,
      ...(configuredSecrets.length ? { configuredSecrets } : {}),
      status: {
        ...status,
        scannedAt: result?.scannedAt || null,
        error: result?.error || null,
      },
    };
  }
  list() {
    return {
      protocolVersion: PLUGIN_PROTOCOL_VERSION,
      supportedProtocolVersions: [...SUPPORTED_PLUGIN_PROTOCOL_VERSIONS],
      plugins: [...this.plugins.keys()].map((id) => this.describe(id)),
      loadErrors: this.loadErrors,
    };
  }
  activeSlots() {
    const newSession = [];
    const conversationPanels = [];
    const topbarPanels = [];
    for (const plugin of this.plugins.values()) {
      const stored = plugin.store.read();
      if (!stored.enabled) continue;
      const st = plugin.status()?.state;
      if (st === "disabled" || st === "error") continue;
      const slots = plugin.manifest.slots;
      if (!slots) continue;
      if (slots.newSession) {
        newSession.push({
          pluginId: plugin.manifest.id,
          pluginName: plugin.manifest.name,
          ...slots.newSession,
        });
      }
      if (slots.conversationPanel) {
        conversationPanels.push({
          pluginId: plugin.manifest.id,
          pluginName: plugin.manifest.name,
          ...slots.conversationPanel,
        });
      }
      if (slots.topbarPanel) {
        const badge =
          typeof plugin.topbarBadge === "function" ? plugin.topbarBadge() : null;
        topbarPanels.push({
          pluginId: plugin.manifest.id,
          pluginName: plugin.manifest.name,
          ...slots.topbarPanel,
          ...(badge?.text
            ? { badge: String(badge.text), badgeTone: badge.tone || "neutral" }
            : {}),
        });
      }
    }
    return {
      protocolVersion: PLUGIN_PROTOCOL_VERSION,
      newSession,
      conversationPanels,
      topbarPanels,
    };
  }
  configure(id, value, revision) {
    const p = this.get(id);
    if (p.busy()) throw fail("插件正在执行操作，请等待结束后保存", 409);
    const current = p.store.read();
    const merged = mergeSecretConfig(p.manifest, current.config, value);
    p.store.save(merged, revision);
    this.eventHub.reset(id);
    p.configure();
    return this.describe(id);
  }
  invoke(id, action, input) {
    const p = this.get(id);
    if (!p.manifest.actions.some((a) => a.id === action)) {
      throw fail("插件操作不存在", 404);
    }
    if (!p.store.read().enabled) {
      throw fail("请先在设置 → 插件中启用并配置此插件", 409);
    }
    return p.invoke(action, input);
  }
  subscribeEvents(id, request, response, options = {}) {
    const p = this.get(id);
    if (!p.manifest.capabilities?.includes("events:publish")) {
      throw fail("此插件未声明 events:publish 实时事件能力", 403);
    }
    if (!p.store.read().enabled) {
      throw fail("请先在设置 → 插件中启用此插件", 409);
    }
    const st = p.status()?.state;
    if (st === "disabled" || st === "error") {
      throw fail("插件尚未就绪，暂不能订阅事件流", 409);
    }
    this.eventHub.subscribe(id, request, response, options);
  }
  start() {
    if (this.started) return;
    this.started = true;
    for (const p of this.plugins.values()) p.start();
  }
  stop() {
    this.started = false;
    this.eventHub.closeAll();
    for (const p of this.plugins.values()) p.stop();
  }
}
