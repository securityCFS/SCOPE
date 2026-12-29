import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { classifyClaudeError, CLAUDE_ERROR_CODES } from "../../lib/claude-error.js";
import { LOCAL_HOST } from "../../lib/execution-host.js";
import {
  resolveClaudeRuntime,
  resolveGeminiCliRuntime,
} from "../local/cli-discovery.mjs";
import { localCommandEnv } from "../transport/host-command.mjs";
import { agyLoginEnv, shellQuote } from "./cli-command.mjs";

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

export function parseGeminiCliModels(output) {
  const models = [];
  const seen = new Set();
  for (const rawLine of String(output || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^Available models/i.test(line)) continue;
    // Matches `gemini --list-models` rows such as:
    //   auto (Auto)
    //   gemini-2.5-pro (gemini-2.5-pro)
    //   gemini-3.5-flash (gemini-3.5-flash)
    const match = /^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)(?:\s+\(([^)]+)\))?$/.exec(line);
    if (!match) continue;
    const id = match[1];
    if (seen.has(id)) continue;
    seen.add(id);
    const rawLabel = (match[2] || "").trim();
    const label =
      id === "auto"
        ? "Auto (Gemini 自动路由)"
        : rawLabel && rawLabel !== id
          ? `${rawLabel} (${id})`
          : id;
    models.push({
      id,
      label,
      efforts: [],
      effortModels: {},
      currentEffort: "",
      supportsAutoMode: true,
      supportsPlanMode: true,
      cliFlavor: "gemini",
    });
  }
  return models;
}

function runDirectProcess(argv, { timeoutMs = 30_000, env = localCommandEnv() } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (code, extraErr = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr: stderr + extraErr });
    };
    const child = spawn(argv[0], argv.slice(1), {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish(124, "\n模型探测超时");
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout = (stdout + chunk).slice(0, 512_000);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-64_000);
    });
    child.on("error", (err) => finish(127, err.message));
    child.on("close", (code) => finish(code ?? 1));
  });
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
  return agyLoginEnv(name) + " ";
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
    if (host !== LOCAL_HOST) return null;
    const candidate = this.localProviders?.[provider];
    if (!candidate?.isAvailable?.()) return null;
    if (!this.allowLocal) return candidate;
    if (provider === "antigravity") {
      const config = this.settings?.(provider, host) || {};
      const rt = resolveGeminiCliRuntime(process.env, process.platform, {
        configuredExecutable: config.executable,
      });
      if (!rt.nativeCli) return candidate;
    }
    return null;
  }
  async #fetchLocalWindowsOrGeminiModels(host, provider, config) {
    if (host !== LOCAL_HOST) return null;
    if (provider === "antigravity") {
      const rt = resolveGeminiCliRuntime(process.env, process.platform, {
        configuredExecutable: config.executable,
      });
      if (rt.flavor === "gemini") {
        const result = await runDirectProcess([...rt.argv, "--list-models"], {
          timeoutMs: 25_000,
        });
        if (result.code !== 0) {
          const detail = summarizeProbeError(result);
          throw new Error(
            detail
              ? `无法读取 Gemini CLI 模型（${detail}）`
              : "无法读取本机 Gemini CLI 模型目录，请检查 @google/gemini-cli 版本",
          );
        }
        const models = parseGeminiCliModels(result.stdout);
        if (!models.length) {
          throw new Error("本机 Gemini CLI 返回了空模型目录");
        }
        return models;
      }
      if (process.platform === "win32" && rt.flavor === "agy") {
        let modelsRes = null;
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          modelsRes = await runDirectProcess([...rt.argv, "models"], {
            timeoutMs: 25_000,
          });
          if (modelsRes.code === 0) break;
          if (attempt < 2 && this.retryDelayMs > 0) {
            await sleep(this.retryDelayMs);
          }
        }
        if (modelsRes.code !== 0) {
          const detail = summarizeProbeError(modelsRes);
          const desktopCandidate = this.localProviders?.antigravity;
          if (
            /timed out|timeout|模型探测超时/i.test(detail) &&
            desktopCandidate?.isAvailable?.() &&
            typeof desktopCandidate.models === "function"
          ) {
            return desktopCandidate.models();
          }
          throw new Error(
            detail
              ? `无法读取 antigravity 模型（${detail}）`
              : "无法读取本机 AGY 模型：请检查登录和 CLI 版本",
          );
        }
        const helpRes = await runDirectProcess([...rt.argv, "--help"], {
          timeoutMs: 10_000,
        });
        const combined = `${modelsRes.stdout}\n${AGY_HELP_MARKER}\n${helpRes.stdout}\n${helpRes.stderr}`;
        const models = agyModelCapabilities(combined);
        if (!models.length) {
          throw new Error("antigravity 返回了空模型目录，请检查登录状态");
        }
        return models;
      }
      if (process.platform === "win32" && !rt.nativeCli) {
        throw new Error(
          "未找到本机 Gemini CLI (@google/gemini-cli) 或 Antigravity CLI (agy)，请先安装 CLI",
        );
      }
    }
    if (provider === "claude" && process.platform === "win32") {
      const rt = resolveClaudeRuntime(process.env, process.platform, {
        configuredExecutable: config.executable,
      });
      if (!rt.available) {
        throw new Error(
          "未找到本机 Claude Code CLI，请安装 @anthropic-ai/claude-code 或设置 SCOPE_LOCAL_CLAUDE",
        );
      }
      const probe = Buffer.from(
        await readFile(new URL("./claude-capabilities.py", import.meta.url)),
      ).toString("base64");
      const exeArg =
        rt.argv.length > 1 ? JSON.stringify(rt.argv) : rt.argv[0];
      const result = await this.run(
        host,
        `python3 -c ${shellQuote(`import base64;exec(base64.b64decode('${probe}'))`)} ${shellQuote(exeArg)}`,
        "",
        45000,
        512000,
      );
      if (result.code !== 0) {
        const classified = classifyClaudeError({
          stderr: result.stderr || "",
          stdout: result.stdout || "",
        });
        if (classified.code !== CLAUDE_ERROR_CODES.EXECUTION_ERROR) {
          throw new Error(`无法读取 Claude 模型：${classified.titleZh}`);
        }
        const detail = summarizeProbeError(result);
        throw new Error(
          detail
            ? `无法读取 claude 模型（${detail}）`
            : "无法读取本机 Claude 模型：请检查登录和 CLI 版本",
        );
      }
      const models = parseClaudeModels(result.stdout);
      if (!models.length) {
        throw new Error("claude 返回了空模型目录，请检查登录状态");
      }
      return models;
    }
    return null;
  }
  async #fetchModels(host, provider, config, profile) {
    const localDirect = await this.#fetchLocalWindowsOrGeminiModels(
      host,
      provider,
      config,
    );
    if (localDirect) return localDirect;

    const setup = String(config.preLaunchCommand || "").trim();
    const probe =
      provider === "claude"
        ? Buffer.from(
            await readFile(new URL("./claude-capabilities.py", import.meta.url)),
          ).toString("base64")
        : "";
    const rawExe = config.executable || (provider === "claude" ? "claude" : "agy");
    const isRemoteGeminiCli =
      provider === "antigravity" &&
      /(?:^|[\\/])gemini(?:\.(?:js|mjs|exe))?$/i.test(String(rawExe).trim());
    const agyExe = shellQuote(rawExe);
    const agyEnv = agyProfileEnvPrefix(profile);
    const command =
      provider === "claude"
        ? `python3 -c ${shellQuote(`import base64;exec(base64.b64decode('${probe}'))`)} ${shellQuote(rawExe)}`
        : isRemoteGeminiCli
          ? `${agyExe} --list-models 2>&1`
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
            : isRemoteGeminiCli
              ? parseGeminiCliModels(result.stdout)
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
    if (localProvider) {
      return localProvider.models();
    }
    const localAllowed = this.allowLocal && host === LOCAL_HOST;
    const hostEntry = this.hosts().find((item) => item.alias === host);
    if (
      (!hostEntry?.reachable && !localAllowed) ||
      (host === LOCAL_HOST && !this.allowLocal)
    )
      throw new Error("请选择在线远程设备");
    const profile = provider === "antigravity" ? normalizeAgyProfile(agyProfile) : "";
    const config = this.settings(provider, host) || {};
    const localFlavor =
      host === LOCAL_HOST && provider === "antigravity"
        ? resolveGeminiCliRuntime(process.env, process.platform, {
            configuredExecutable: config.executable,
          }).flavor || ""
        : "";
    const key = JSON.stringify([
      host,
      provider,
      config.executable,
      config.preLaunchCommand,
      profile,
      localFlavor,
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
    if (localProvider) {
      localProvider.validateModel(model);
      return;
    }
    if (!(await this.list(host, provider, false, options)).some((item) => item.id === model))
      throw new Error("该设备不支持所选 AGY / Gemini 模型，请刷新模型列表后重选");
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
    if (localProvider) {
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
    if (!selected) throw new Error("请先选择 AGY / Gemini 模型，再设置推理强度");
    if (!selected.efforts.includes(effort)) throw new Error("该模型不支持所选推理强度");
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
