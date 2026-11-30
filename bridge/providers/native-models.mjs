import { shellQuote } from "./cli-command.mjs";
import { classifyClaudeError, CLAUDE_ERROR_CODES } from "../../lib/claude-error.js";
import { readFile } from "node:fs/promises";

export function parseNativeModels(output) {
  return [
    ...new Map(
      String(output)
        .split(/\r?\n/)
        .flatMap((line) => {
          const [id, label] = line.trim().split("\t");
          return label && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(id)
            ? [[id, { id, label }]]
            : [];
        }),
    ).values(),
  ];
}
const AGY_PROFILE_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export function normalizeAgyProfile(value) {
  const text = String(value || "").trim();
  if (!text || text === "default") return "";
  if (!AGY_PROFILE_RE.test(text) || text === "." || text === "..") {
    throw new Error("无效的 Antigravity 账号配置名");
  }
  return text;
}

export function agyProfileEnvPrefix(profile) {
  const name = normalizeAgyProfile(profile);
  if (!name) return "";
  const quoted = shellQuote(name);
  return `env -u ANTIGRAVITY_APP_DATA_DIR -u ANTIGRAVITY_AGENTAPI_EXE -u ANTIGRAVITY_SOURCE_METADATA HOME="$HOME/.agy-profiles/"${quoted} XDG_CONFIG_HOME="$HOME/.agy-profiles/"${quoted}"/.config" XDG_CACHE_HOME="$HOME/.agy-profiles/"${quoted}"/.cache" AGY_PROFILE=${quoted} `;
}

const FRESH_CACHE_TTL_MS = 5 * 60_000;
const STALE_CACHE_TTL_MS = 60 * 60_000;
const AGY_HELP_MARKER = "__SCOPE_AGY_HELP__";
const AGY_AUTO_MARKER = "__SCOPE_AGY_AUTO__";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function summarizeProbeError(result) {
  const combined = `${result?.stderr || ""}\n${result?.stdout || ""}`;
  const line = combined
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find(
      (item) =>
        item &&
        !/^bash:\s*(?:cannot set terminal process group|no job control)/i.test(item) &&
        !/^Fetching available models/i.test(item),
    );
  return line ? line.slice(0, 180) : "";
}

export class NativeModels {
  constructor({
    run,
    hosts,
    settings,
    allowLocal = false,
    localProviders = {},
    freshTtlMs = FRESH_CACHE_TTL_MS,
    staleTtlMs = STALE_CACHE_TTL_MS,
    retryDelayMs = 350,
  }) {
    Object.assign(this, {
      run,
      hosts,
      settings,
      allowLocal,
      localProviders,
      freshTtlMs,
      staleTtlMs,
      retryDelayMs,
    });
    this.cache = new Map();
    this.pending = new Map();
  }
  localProviderFor(host, provider) {
    if (host !== "@local") return null;
    const candidate = this.localProviders?.[provider];
    return candidate?.isAvailable?.() ? candidate : null;
  }
  async #fetchModels(host, provider, config, profile) {
    const setup = String(config.preLaunchCommand || "").trim();
    const probe =
      provider === "claude"
        ? Buffer.from(
            await readFile(new URL("./claude-capabilities.py", import.meta.url)),
          ).toString("base64")
        : "";
    const agyExe = shellQuote(config.executable || "agy");
    const agyEnv = agyProfileEnvPrefix(profile);
    const command =
      provider === "claude"
        ? `python3 -c ${shellQuote(`import base64;exec(base64.b64decode('${probe}'))`)} ${shellQuote(config.executable || "claude")}`
        : [
            `${agyEnv}${agyExe} models 2>&1`,
            `scope_models_rc=$?`,
            `if [ "$scope_models_rc" -ne 0 ]; then exit "$scope_models_rc"; fi`,
            `printf '\\n${AGY_HELP_MARKER}\\n'`,
            `${agyEnv}${agyExe} --help 2>&1 || true`,
            `printf '\\n${AGY_AUTO_MARKER}\\n'`,
            `if command -v timeout >/dev/null 2>&1; then timeout 10 ${agyEnv}${agyExe} --mode auto --sandbox -p /effort --output-format json 2>&1 || true; else ${agyEnv}${agyExe} --mode auto --sandbox -p /effort --output-format json 2>&1 || true; fi`,
          ].join("\n");
    const bootstrap = setup
      ? `${setup}\nscope_proxy_status=$?\nif [ "$scope_proxy_status" -ne 0 ]; then exit "$scope_proxy_status"; fi\n`
      : "";
    const script = `${bootstrap}${command}`;
    const maxAttempts = provider === "antigravity" ? 2 : 1;
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const result = await this.run(
          host,
          `bash -ic ${shellQuote(script)}`,
          "",
          45000,
          512000,
        );
        if (result.code !== 0) {
          if (provider === "claude") {
            const classified = classifyClaudeError({
              stderr: result.stderr || "",
              stdout: result.stdout || "",
            });
            if (classified.code !== CLAUDE_ERROR_CODES.EXECUTION_ERROR) {
              throw new Error(`无法读取 Claude 模型：${classified.titleZh}`);
            }
          }
          const detail = summarizeProbeError(result);
          throw new Error(
            detail
              ? `无法读取 ${provider} 模型（${detail}）`
              : `无法读取 ${provider} 模型：请检查设备上的代理、登录和 CLI 版本`,
          );
        }
        const models =
          provider === "claude"
            ? parseClaudeModels(result.stdout)
            : agyModelCapabilities(result.stdout);
        if (!models.length) {
          throw new Error(`${provider} 返回了空模型目录，请检查登录状态`);
        }
        return models;
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts && this.retryDelayMs > 0) {
          await sleep(this.retryDelayMs);
        }
      }
    }
    throw lastError;
  }
  async list(host, provider, force = false, { agyProfile = "" } = {}) {
    if (!["antigravity", "claude"].includes(provider))
      throw new Error("此 Agent 暂无可读取的模型目录，请填写 CLI 模型名称");
    const localProvider = this.localProviderFor(host, provider);
    if (localProvider && !this.allowLocal) {
      return localProvider.models();
    }
    const localAllowed = this.allowLocal && host === "@local";
    const hostEntry = this.hosts().find((item) => item.alias === host);
    if (
      (!hostEntry?.reachable && !localAllowed) ||
      (host === "@local" && !this.allowLocal)
    )
      throw new Error("请选择在线远程设备");
    const profile = provider === "antigravity" ? normalizeAgyProfile(agyProfile) : "";
    const config = this.settings(provider, host) || {};
    const key = JSON.stringify([
      host,
      provider,
      config.executable,
      config.preLaunchCommand,
      profile,
    ]);
    const cached = this.cache.get(key);
    const age = cached ? Date.now() - cached.at : Infinity;
    if (!force && cached && age < this.freshTtlMs) {
      return cached.models;
    }
    const startRefresh = () => {
      if (this.pending.has(key)) return this.pending.get(key);
      const request = this.#fetchModels(host, provider, config, profile)
        .then((models) => {
          this.cache.set(key, { at: Date.now(), models });
          return models;
        })
        .finally(() => this.pending.delete(key));
      this.pending.set(key, request);
      return request;
    };
    if (!force && cached && age < this.staleTtlMs) {
      // Stale-while-revalidate: serve last known good models immediately and refresh in background.
      void startRefresh().catch(() => {});
      return cached.models;
    }
    try {
      return await startRefresh();
    } catch (error) {
      if (!force && cached?.models?.length) {
        return cached.models;
      }
      throw error;
    }
  }
  async validate(host, provider, model, options = {}) {
    if (provider !== "antigravity" || !model) return;
    const localProvider = this.localProviderFor(host, provider);
    if (localProvider && !this.allowLocal) {
      localProvider.validateModel(model);
      return;
    }
    if (!(await this.list(host, provider, false, options)).some((item) => item.id === model))
      throw new Error("该设备不支持所选 AGY 模型，请刷新模型列表后重选");
  }
  async validateClaudeOptions(host, model, effort, permissionMode) {
    const models = await this.list(host, "claude");
    const selected = models.find(item => item.id === (model || "default") || item.resolvedModel === model);
    if (!selected) throw new Error("该设备未报告所选 Claude 模型，请刷新模型列表");
    if (effort && !selected.efforts.includes(effort)) throw new Error("该 Claude 模型不支持所选推理强度");
    if (permissionMode === "auto" && !selected.supportsAutoMode) throw new Error("该 Claude 模型未报告 auto 权限支持，请换模型或权限模式");
  }
  async validateAgyOptions(host, model, effort, permissionMode, options = {}) {
    const localProvider = this.localProviderFor(host, "antigravity");
    if (localProvider && !this.allowLocal) {
      const cleanModel = localProvider.validateModel(model);
      if (effort) {
        throw new Error("本机 Antigravity Desktop 暂不支持单独指定推理强度");
      }
      if (permissionMode === "auto" || permissionMode === "plan") {
        throw new Error("本机 Antigravity Desktop 请使用默认权限模式");
      }
      return cleanModel;
    }
    const models = await this.list(host, "antigravity", false, options);
    const selected = models.find(item => item.id === model);
    if (permissionMode === "auto" && !models[0]?.supportsAutoMode)
      throw new Error("远端 AGY 当前账号或 CLI 不支持 auto；请选择默认权限或工作区编辑，不会静默退回其他模式");
    if (permissionMode === "plan" && !models[0]?.supportsPlanMode)
      throw new Error("远端 AGY 未报告 plan 模式支持");
    if (!effort) return model;
    if (!selected) throw new Error("请先选择 AGY 模型，再设置推理强度");
    if (!selected.efforts.includes(effort)) throw new Error("该 AGY 模型不支持所选推理强度");
    return selected.effortModels[effort];
  }
}

export function agyModelCapabilities(output) {
  const raw = String(output || "");
  const helpIdx = raw.indexOf(AGY_HELP_MARKER);
  const autoIdx = raw.indexOf(AGY_AUTO_MARKER);
  const modelsPart = helpIdx >= 0 ? raw.slice(0, helpIdx) : raw;
  const helpPart =
    helpIdx >= 0
      ? raw.slice(helpIdx + AGY_HELP_MARKER.length, autoIdx >= 0 ? autoIdx : undefined)
      : raw;
  const autoPart = autoIdx >= 0 ? raw.slice(autoIdx + AGY_AUTO_MARKER.length).trim() : null;
  const models = parseNativeModels(modelsPart);
  const supportsEffort = /--effort\s/.test(helpPart);
  const modeLine = helpPart.split(/\r?\n/).find(line => /--mode\s/.test(line)) || "";
  const autoFlagAdvertised = /\bauto\b/.test(modeLine);
  const autoProbeBlocked =
    autoPart !== null
      ? !autoPart ||
        /auto is not available|continuing in the default mode|failed to start|timed out/i.test(autoPart)
      : /auto is not available|continuing in the default mode/i.test(raw);
  const supportsAutoMode = autoFlagAdvertised && !autoProbeBlocked;
  const supportsPlanMode = /\bplan\b/.test(modeLine);
  return models.map(model => {
    const family = model.id.replace(/-(low|medium|high|xhigh|max)$/, "");
    const effortModels = {};
    if (supportsEffort && family !== model.id) {
      for (const level of ["low", "medium", "high", "xhigh", "max"]) {
        const id = `${family}-${level}`;
        if (models.some(m => m.id === id)) effortModels[level] = id;
      }
    }
    return {
      ...model,
      efforts: Object.keys(effortModels),
      effortModels,
      currentEffort: family !== model.id ? model.id.slice(family.length + 1) : "",
      supportsAutoMode,
      supportsPlanMode,
    };
  });
}

export function parseClaudeModels(output) {
  for (const line of String(output).trim().split(/\r?\n/).reverse()) {
    try {
      const data = JSON.parse(line);
      if (!Array.isArray(data.models)) continue;
      return data.models.filter(m => typeof m.id === "string" && typeof m.label === "string").map(m => ({
        id: m.id, label: m.label, resolvedModel: m.resolvedModel,
        efforts: (Array.isArray(m.efforts) ? m.efforts : []).filter(e => ["low", "medium", "high", "xhigh", "max"].includes(e)),
        supportsAutoMode: m.supportsAutoMode === true,
      }));
    } catch { /* shell banner */ }
  }
  return [];
}
