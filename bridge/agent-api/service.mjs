import { LOCAL_HOST } from "../../lib/execution-host.js";
import {
  API_PROVIDERS,
  normalizeAgentApiSavePayload,
} from "../../lib/agent-api.js";
import { runLocalPython } from "../local/python-probe.mjs";
import { shellQuote } from "../transport/ssh-command.mjs";

export const AGENT_API_PROBE_PY = String.raw`
import base64, json, os, re, sys, time, urllib.error, urllib.request
from datetime import datetime, timezone
from pathlib import Path

cfg = json.loads(base64.urlsafe_b64decode(sys.argv[1] + "==="))
op = str(cfg.get("op") or "").strip()
home = Path.home()

SCOPE_CFG_DIR = home / ".config" / "scope"
STATE_FILE = SCOPE_CFG_DIR / "agent-api.json"
ENV_FILE = SCOPE_CFG_DIR / "agent-api.env"
CLAUDE_SETTINGS_FILE = home / ".claude" / "settings.json"
CODEX_CONFIG_FILE = home / ".codex" / "config.toml"
GEMINI_ENV_FILE = home / ".gemini" / ".env"

PROVIDERS = ("claude", "codex", "antigravity")
MANAGED_CLAUDE_BASE_KEYS = (
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_MODEL",
)
BEGIN_TOML = "# BEGIN SCOPE_AGENT_API"
END_TOML = "# END SCOPE_AGENT_API"
TOP_TOML_TAG = "# scope-agent-api"
SECRET_KEY_RE = re.compile(r"(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH)", re.I)

def mask_key(raw):
    s = str(raw or "").strip()
    if not s:
        return ""
    if len(s) <= 8:
        return "••••"
    if len(s) <= 14:
        return f"{s[:3]}••••{s[-3:]}"
    return f"{s[:6]}••••{s[-4:]}"

def atomic_write(path, text, mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.scope-tmp-{os.getpid()}")
    tmp.write_text(text, encoding="utf-8")
    try:
        os.chmod(tmp, mode)
    except OSError:
        pass
    os.replace(tmp, path)

def sh_quote(val):
    return "'" + str(val).replace("'", "'\"'\"'") + "'"

def toml_quote(val):
    escaped = str(val).replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'

def load_state():
    if not STATE_FILE.is_file():
        return {"version": 1, "providers": {}}
    try:
        data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("providers"), dict):
            return data
    except (OSError, ValueError):
        pass
    return {"version": 1, "providers": {}}

def read_claude_native_env():
    if not CLAUDE_SETTINGS_FILE.is_file():
        return {}
    try:
        data = json.loads(CLAUDE_SETTINGS_FILE.read_text(encoding="utf-8"))
        env = data.get("env")
        return env if isinstance(env, dict) else {}
    except (OSError, ValueError):
        return {}

def apply_claude_native(entry, prev_extra_keys):
    data = {}
    if CLAUDE_SETTINGS_FILE.is_file():
        try:
            parsed = json.loads(CLAUDE_SETTINGS_FILE.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                data = parsed
        except (OSError, ValueError):
            data = {}
    env = dict(data.get("env")) if isinstance(data.get("env"), dict) else {}
    for k in list(MANAGED_CLAUDE_BASE_KEYS) + list(prev_extra_keys or []):
        env.pop(k, None)
    if entry.get("enabled"):
        api_key = str(entry.get("apiKey") or "").strip()
        auth_style = str(entry.get("authStyle") or "api_key")
        if api_key:
            if auth_style == "bearer":
                env["ANTHROPIC_AUTH_TOKEN"] = api_key
            else:
                env["ANTHROPIC_API_KEY"] = api_key
        if entry.get("baseUrl"):
            env["ANTHROPIC_BASE_URL"] = str(entry["baseUrl"]).strip()
        if entry.get("model"):
            env["ANTHROPIC_MODEL"] = str(entry["model"]).strip()
        for ek, ev in (entry.get("extraEnv") or {}).items():
            if ek and ev:
                env[str(ek)] = str(ev)
    if env:
        data["env"] = env
    elif "env" in data:
        data.pop("env", None)
    atomic_write(CLAUDE_SETTINGS_FILE, json.dumps(data, ensure_ascii=False, indent=2) + "\n", 0o600)

def apply_codex_native(entry):
    existing = ""
    if CODEX_CONFIG_FILE.is_file():
        try:
            existing = CODEX_CONFIG_FILE.read_text(encoding="utf-8")
        except OSError:
            existing = ""
    # Strip previous managed block and managed top-level directives cleanly
    block_re = re.compile(re.escape(BEGIN_TOML) + r"[\s\S]*?" + re.escape(END_TOML) + r"\n?", re.M)
    cleaned = block_re.sub("", existing)
    lines = [ln for ln in cleaned.splitlines() if TOP_TOML_TAG not in ln]
    cleaned = "\n".join(lines).rstrip("\n")

    if entry.get("enabled") and entry.get("baseUrl"):
        pid = str(entry.get("modelProviderId") or "scope_custom").strip() or "scope_custom"
        wire = str(entry.get("wireApi") or "responses").strip() or "responses"
        top_lines = [f"model_provider = {toml_quote(pid)}  {TOP_TOML_TAG}"]
        if entry.get("model"):
            top_lines.append(f"model = {toml_quote(entry['model'])}  {TOP_TOML_TAG}")
        top_block = "\n".join(top_lines)
        table_lines = [
            BEGIN_TOML,
            f"[model_providers.{pid}]",
            f"name = {toml_quote(f'SCOPE ({pid})')}",
            f"base_url = {toml_quote(entry['baseUrl'])}",
            'env_key = "SCOPE_CODEX_API_KEY"',
            f"wire_api = {toml_quote(wire)}",
            END_TOML,
        ]
        table_block = "\n".join(table_lines)
        parts = [top_block]
        if cleaned:
            parts.append(cleaned)
        parts.append(table_block)
        out = "\n\n".join(parts) + "\n"
        atomic_write(CODEX_CONFIG_FILE, out, 0o600)
    elif CODEX_CONFIG_FILE.is_file() and (existing != (cleaned + ("\n" if cleaned else ""))):
        atomic_write(CODEX_CONFIG_FILE, (cleaned + "\n") if cleaned else "", 0o600)

def apply_gemini_native(entry):
    existing_lines = []
    if GEMINI_ENV_FILE.is_file():
        try:
            existing_lines = [
                ln for ln in GEMINI_ENV_FILE.read_text(encoding="utf-8").splitlines()
                if "# scope-agent-api" not in ln
            ]
        except OSError:
            existing_lines = []
    while existing_lines and not existing_lines[-1].strip():
        existing_lines.pop()
    managed = []
    if entry.get("enabled"):
        if entry.get("apiKey"):
            managed.append(f'GEMINI_API_KEY={toml_quote(entry["apiKey"])}  # scope-agent-api')
        if entry.get("baseUrl"):
            managed.append(f'GOOGLE_GEMINI_BASE_URL={toml_quote(entry["baseUrl"])}  # scope-agent-api')
        if entry.get("model"):
            managed.append(f'GEMINI_MODEL={toml_quote(entry["model"])}  # scope-agent-api')
        for ek, ev in (entry.get("extraEnv") or {}).items():
            if ek and ev:
                managed.append(f"{ek}={toml_quote(ev)}  # scope-agent-api")
    combined = [*existing_lines, *managed]
    if combined:
        atomic_write(GEMINI_ENV_FILE, "\n".join(combined) + "\n", 0o600)
    elif GEMINI_ENV_FILE.is_file():
        try:
            GEMINI_ENV_FILE.unlink()
        except OSError:
            pass

def write_env_file(state):
    exports = [
        "# Generated by SCOPE Agent API Manager. Mode 0600 — do not commit.",
    ]
    providers = state.get("providers") or {}

    c = providers.get("claude") or {}
    if c.get("enabled"):
        if c.get("apiKey"):
            var = "ANTHROPIC_AUTH_TOKEN" if c.get("authStyle") == "bearer" else "ANTHROPIC_API_KEY"
            exports.append(f"export {var}={sh_quote(c['apiKey'])}")
        if c.get("baseUrl"):
            exports.append(f"export ANTHROPIC_BASE_URL={sh_quote(c['baseUrl'])}")
        if c.get("model"):
            exports.append(f"export ANTHROPIC_MODEL={sh_quote(c['model'])}")
        for k, v in (c.get("extraEnv") or {}).items():
            exports.append(f"export {k}={sh_quote(v)}")

    x = providers.get("codex") or {}
    if x.get("enabled"):
        if x.get("apiKey"):
            exports.append(f"export OPENAI_API_KEY={sh_quote(x['apiKey'])}")
            exports.append(f"export SCOPE_CODEX_API_KEY={sh_quote(x['apiKey'])}")
        if x.get("baseUrl"):
            exports.append(f"export OPENAI_BASE_URL={sh_quote(x['baseUrl'])}")
        for k, v in (x.get("extraEnv") or {}).items():
            exports.append(f"export {k}={sh_quote(v)}")

    g = providers.get("antigravity") or {}
    if g.get("enabled"):
        if g.get("apiKey"):
            exports.append(f"export GEMINI_API_KEY={sh_quote(g['apiKey'])}")
        if g.get("baseUrl"):
            exports.append(f"export GOOGLE_GEMINI_BASE_URL={sh_quote(g['baseUrl'])}")
        if g.get("model"):
            exports.append(f"export GEMINI_MODEL={sh_quote(g['model'])}")
        for k, v in (g.get("extraEnv") or {}).items():
            exports.append(f"export {k}={sh_quote(v)}")

    if len(exports) > 1:
        atomic_write(ENV_FILE, "\n".join(exports) + "\n", 0o600)
    elif ENV_FILE.is_file():
        try:
            ENV_FILE.unlink()
        except OSError:
            pass

def build_public_view(state):
    providers_raw = state.get("providers") or {}
    claude_native = read_claude_native_env()
    codex_toml = ""
    if CODEX_CONFIG_FILE.is_file():
        try:
            codex_toml = CODEX_CONFIG_FILE.read_text(encoding="utf-8")
        except OSError:
            pass
    out = {}
    for p in PROVIDERS:
        saved = providers_raw.get(p) if isinstance(providers_raw.get(p), dict) else {}
        api_key = str(saved.get("apiKey") or "")
        base_url = str(saved.get("baseUrl") or "")
        model = str(saved.get("model") or "")
        enabled = bool(saved.get("enabled", False))
        auth_style = str(saved.get("authStyle") or "api_key")
        native_detected = False
        native_summary = ""

        if p == "claude":
            n_key = str(claude_native.get("ANTHROPIC_API_KEY") or claude_native.get("ANTHROPIC_AUTH_TOKEN") or "")
            n_url = str(claude_native.get("ANTHROPIC_BASE_URL") or "")
            n_model = str(claude_native.get("ANTHROPIC_MODEL") or "")
            if n_key or n_url:
                native_detected = True
                native_summary = f"~/.claude/settings.json ({'Bearer' if claude_native.get('ANTHROPIC_AUTH_TOKEN') else 'API Key'}{f' · {n_url}' if n_url else ''})"
                if not saved:
                    api_key = n_key
                    base_url = n_url
                    model = n_model
                    enabled = True
                    auth_style = "bearer" if claude_native.get("ANTHROPIC_AUTH_TOKEN") else "api_key"
        elif p == "codex":
            if "[model_providers." in codex_toml:
                native_detected = True
                m_url = re.search(r'base_url\s*=\s*"([^"]+)"', codex_toml)
                native_summary = f"~/.codex/config.toml{f' ({m_url.group(1)})' if m_url else ''}"
        elif p == "antigravity":
            if os.environ.get("GEMINI_API_KEY") or ENV_FILE.is_file() and "GEMINI_API_KEY=" in (ENV_FILE.read_text(encoding="utf-8", errors="ignore") if ENV_FILE.is_file() else ""):
                native_detected = True
                native_summary = "~/.config/scope/agent-api.env"

        extra_env = saved.get("extraEnv") if isinstance(saved.get("extraEnv"), dict) else {}
        extra_public = {}
        extra_masked = {}
        for ek, ev in extra_env.items():
            if SECRET_KEY_RE.search(ek):
                extra_masked[ek] = mask_key(ev)
                extra_public[ek] = ""
            else:
                extra_masked[ek] = str(ev)
                extra_public[ek] = str(ev)

        out[p] = {
            "provider": p,
            "enabled": enabled,
            "hasApiKey": bool(api_key),
            "maskedKey": mask_key(api_key),
            "baseUrl": base_url,
            "model": model,
            "authStyle": auth_style,
            "modelProviderId": str(saved.get("modelProviderId") or ("scope_custom" if p == "codex" else "")),
            "wireApi": str(saved.get("wireApi") or ("responses" if p == "codex" else "")),
            "extraEnv": extra_public,
            "extraEnvMasked": extra_masked,
            "updatedAt": saved.get("updatedAt"),
            "nativeDetected": native_detected,
            "nativeSummary": native_summary,
        }
    return {
        "ok": True,
        "platform": sys.platform,
        "envFilePath": str(ENV_FILE),
        "envFileExists": ENV_FILE.is_file(),
        "providers": out,
    }

if op == "read":
    state = load_state()
    print(json.dumps(build_public_view(state), ensure_ascii=False))
    sys.exit(0)

if op == "save":
    state = load_state()
    providers = state.setdefault("providers", {})
    p = str(cfg.get("provider") or "").strip()
    if p not in PROVIDERS:
        raise ValueError(f"Unsupported provider: {p}")
    prev = dict(providers.get(p) or {})
    prev_extra_keys = list((prev.get("extraEnv") or {}).keys())

    next_key = str(prev.get("apiKey") or "")
    if cfg.get("clearApiKey"):
        next_key = ""
    elif "apiKey" in cfg and str(cfg.get("apiKey") or "").strip():
        next_key = str(cfg["apiKey"]).strip()
    elif not next_key and p == "claude":
        native = read_claude_native_env()
        next_key = str(native.get("ANTHROPIC_API_KEY") or native.get("ANTHROPIC_AUTH_TOKEN") or "")

    # Preserve existing secret extraEnv values when UI submits masked/blank placeholder
    incoming_extra = cfg.get("extraEnv") if isinstance(cfg.get("extraEnv"), dict) else {}
    merged_extra = {}
    for ek, ev in incoming_extra.items():
        if str(ev).strip():
            merged_extra[str(ek)] = str(ev).strip()
        elif SECRET_KEY_RE.search(str(ek)) and str(ek) in (prev.get("extraEnv") or {}):
            merged_extra[str(ek)] = prev["extraEnv"][str(ek)]

    entry = {
        "enabled": bool(cfg.get("enabled", False)),
        "apiKey": next_key,
        "baseUrl": str(cfg.get("baseUrl") or "").strip(),
        "model": str(cfg.get("model") or "").strip(),
        "authStyle": str(cfg.get("authStyle") or "api_key"),
        "modelProviderId": str(cfg.get("modelProviderId") or ("scope_custom" if p == "codex" else "")),
        "wireApi": str(cfg.get("wireApi") or ("responses" if p == "codex" else "")),
        "extraEnv": merged_extra,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
    }
    providers[p] = entry
    atomic_write(STATE_FILE, json.dumps(state, ensure_ascii=False, indent=2) + "\n", 0o600)
    write_env_file(state)
    if p == "claude":
        apply_claude_native(entry, prev_extra_keys)
    elif p == "codex":
        apply_codex_native(entry)
    elif p == "antigravity":
        apply_gemini_native(entry)
    print(json.dumps(build_public_view(state), ensure_ascii=False))
    sys.exit(0)

if op == "export_for_sync":
    state = load_state()
    p = str(cfg.get("provider") or "").strip()
    if p not in PROVIDERS:
        raise ValueError(f"Unsupported provider: {p}")
    saved = dict((state.get("providers") or {}).get(p) or {})
    if not saved and p == "claude":
        native = read_claude_native_env()
        n_key = str(native.get("ANTHROPIC_API_KEY") or native.get("ANTHROPIC_AUTH_TOKEN") or "")
        if n_key or native.get("ANTHROPIC_BASE_URL"):
            saved = {
                "enabled": True,
                "apiKey": n_key,
                "baseUrl": str(native.get("ANTHROPIC_BASE_URL") or ""),
                "model": str(native.get("ANTHROPIC_MODEL") or ""),
                "authStyle": "bearer" if native.get("ANTHROPIC_AUTH_TOKEN") else "api_key",
                "extraEnv": {},
            }
    if not saved:
        raise ValueError(f"源主机上尚未配置 {p} 的 API 凭据")
    print(json.dumps({"ok": True, "provider": p, "entry": saved}, ensure_ascii=False))
    sys.exit(0)

if op == "test":
    state = load_state()
    p = str(cfg.get("provider") or "").strip()
    if p not in PROVIDERS:
        raise ValueError(f"Unsupported provider: {p}")
    saved = (state.get("providers") or {}).get(p) or {}
    api_key = str(cfg.get("apiKey") or "").strip() or str(saved.get("apiKey") or "").strip()
    if not api_key and p == "claude":
        native = read_claude_native_env()
        api_key = str(native.get("ANTHROPIC_API_KEY") or native.get("ANTHROPIC_AUTH_TOKEN") or "").strip()
    base_url = str(cfg.get("baseUrl") or "").strip() or str(saved.get("baseUrl") or "").strip()
    auth_style = str(cfg.get("authStyle") or saved.get("authStyle") or "api_key")
    if not api_key:
        raise ValueError("尚未填写或保存 API Key，无法发起连通性测试")

    headers = {"User-Agent": "SCOPE-Agent-API-Probe/1.0", "Accept": "application/json"}
    if p == "claude":
        root = (base_url or "https://api.anthropic.com").rstrip("/")
        endpoint = root if root.endswith("/models") else (f"{root}/models" if root.endswith("/v1") else f"{root}/v1/models")
        headers["anthropic-version"] = "2023-06-01"
        if auth_style == "bearer":
            headers["Authorization"] = f"Bearer {api_key}"
        else:
            headers["x-api-key"] = api_key
    elif p == "codex":
        root = (base_url or "https://api.openai.com/v1").rstrip("/")
        endpoint = root if root.endswith("/models") else (f"{root}/models" if root.endswith("/v1") else f"{root}/v1/models")
        headers["Authorization"] = f"Bearer {api_key}"
    else:
        root = (base_url or "https://generativelanguage.googleapis.com").rstrip("/")
        endpoint = root if "/models" in root else (f"{root}/models?pageSize=5" if re.search(r"/v1(?:beta)?$", root) else f"{root}/v1beta/models?pageSize=5")
        headers["x-goog-api-key"] = api_key

    started = time.monotonic()
    req = urllib.request.Request(endpoint, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            status = resp.status
            raw = resp.read(32768).decode("utf-8", errors="ignore")
        latency_ms = int((time.monotonic() - started) * 1000)
        models_sample = []
        try:
            parsed = json.loads(raw)
            arr = parsed.get("data") or parsed.get("models") or []
            if isinstance(arr, list):
                for item in arr[:8]:
                    if isinstance(item, dict):
                        mid = item.get("id") or item.get("name")
                        if mid:
                            models_sample.append(str(mid))
        except Exception:
            pass
        print(json.dumps({
            "ok": True,
            "provider": p,
            "endpoint": endpoint,
            "statusCode": status,
            "latencyMs": latency_ms,
            "modelsSample": models_sample,
        }, ensure_ascii=False))
    except urllib.error.HTTPError as err:
        latency_ms = int((time.monotonic() - started) * 1000)
        detail = ""
        try:
            detail = err.read(1024).decode("utf-8", errors="ignore").strip()
        except Exception:
            pass
        print(json.dumps({
            "ok": False,
            "provider": p,
            "endpoint": endpoint,
            "statusCode": err.code,
            "latencyMs": latency_ms,
            "error": (detail[:260] or f"HTTP {err.code}"),
        }, ensure_ascii=False))
    except Exception as err:
        latency_ms = int((time.monotonic() - started) * 1000)
        print(json.dumps({
            "ok": False,
            "provider": p,
            "endpoint": endpoint,
            "statusCode": 0,
            "latencyMs": latency_ms,
            "error": str(err)[:260],
        }, ensure_ascii=False))
    sys.exit(0)

raise ValueError(f"Unsupported agent-api op: {op}")
`.trim();

export function createAgentApiService({
  getSnapshot,
  runSshCommand,
  hostRuntimeConfig = null,
}) {
  async function execProbe(
    hostAlias,
    payload,
    { timeoutMs = 30_000, usePreLaunch = false } = {},
  ) {
    const host = String(hostAlias || "").trim();
    if (!host) throw new Error("请指定目标主机");
    const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
      "base64url",
    );
    let result;
    if (host === LOCAL_HOST) {
      result = await runLocalPython(
        AGENT_API_PROBE_PY,
        [b64],
        timeoutMs,
        2_000_000,
      );
    } else {
      const hostObj = getSnapshot().hosts.find((h) => h.alias === host);
      if (!hostObj) throw new Error(`找不到主机：${host}`);
      if (!hostObj.reachable) {
        throw new Error(`主机 ${host} 当前离线，无法读取或写入 API 配置`);
      }
      const pre = usePreLaunch
        ? String(hostRuntimeConfig?.(host)?.preLaunchCommand || "").trim()
        : "";
      const pyCmd = `python3 - ${shellQuote(b64)}`;
      const remoteCmd = pre ? `{\n${pre}\n} >/dev/null 2>&1 || true\n${pyCmd}` : pyCmd;
      result = await runSshCommand(
        host,
        remoteCmd,
        AGENT_API_PROBE_PY,
        timeoutMs,
        2_000_000,
      );
    }
    if (result.code !== 0) {
      const msg = (
        result.stderr ||
        result.stdout ||
        `退出码 ${result.code}`
      ).trim();
      throw new Error(msg.split(/\r?\n/).slice(-4).join(" ").slice(0, 400));
    }
    try {
      return JSON.parse((result.stdout || "").trim());
    } catch {
      throw new Error("Agent API 配置探测返回了无效 JSON");
    }
  }

  async function readHost(host) {
    const res = await execProbe(host, { op: "read" });
    return { ...res, host };
  }

  async function saveProvider(body = {}) {
    const host = String(body.host || "").trim();
    const normalized = normalizeAgentApiSavePayload(body);
    const res = await execProbe(host, { op: "save", ...normalized });
    return { ...res, host, savedProvider: normalized.provider };
  }

  async function testProvider(body = {}) {
    const host = String(body.host || "").trim();
    const normalized = normalizeAgentApiSavePayload({
      ...body,
      enabled: true,
    });
    const res = await execProbe(
      host,
      {
        op: "test",
        provider: normalized.provider,
        ...(normalized.apiKey ? { apiKey: normalized.apiKey } : {}),
        baseUrl: normalized.baseUrl,
        authStyle: normalized.authStyle,
      },
      { timeoutMs: 25_000, usePreLaunch: true },
    );
    return { ...res, host };
  }

  async function syncProvider(body = {}) {
    const sourceHost = String(body.sourceHost || body.host || "").trim();
    if (!sourceHost) throw new Error("请指定源主机");
    const targetHosts = Array.isArray(body.targetHosts)
      ? [
          ...new Set(
            body.targetHosts
              .map((h) => String(h || "").trim())
              .filter((h) => h && h !== sourceHost),
          ),
        ]
      : [];
    if (targetHosts.length === 0) {
      throw new Error("请至少选择一台不同的目标主机");
    }
    const requestedProviders = Array.isArray(body.providers)
      ? body.providers
      : body.provider
        ? [body.provider]
        : [];
    const providers = [
      ...new Set(
        requestedProviders
          .map((p) => String(p || "").trim().toLowerCase())
          .filter((p) => API_PROVIDERS.includes(p)),
      ),
    ];
    if (providers.length === 0) {
      throw new Error("请至少选择一个要同步的 Agent（claude / codex / antigravity）");
    }

    const synced = {};
    for (const provider of providers) {
      const exported = await execProbe(sourceHost, {
        op: "export_for_sync",
        provider,
      });
      const entry = exported.entry || {};
      const perHost = {};
      for (const th of targetHosts) {
        try {
          await execProbe(th, {
            op: "save",
            provider,
            enabled: Boolean(entry.enabled),
            apiKey: entry.apiKey || "",
            clearApiKey: !entry.apiKey,
            baseUrl: entry.baseUrl || "",
            model: entry.model || "",
            authStyle: entry.authStyle || "api_key",
            modelProviderId: entry.modelProviderId || "",
            wireApi: entry.wireApi || "",
            extraEnv: entry.extraEnv || {},
          });
          perHost[th] = { ok: true };
        } catch (err) {
          perHost[th] = { ok: false, error: err.message };
        }
      }
      synced[provider] = perHost;
    }
    return {
      ok: true,
      sourceHost,
      targetHosts,
      providers,
      synced,
    };
  }

  return {
    readHost,
    saveProvider,
    testProvider,
    syncProvider,
  };
}
