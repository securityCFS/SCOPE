import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeAccountQuota } from "../lib/account-quota.js";
import { LOCAL_HOST } from "../lib/execution-host.js";
import { JsonlAppServerConnection } from "./app-server-client.mjs";
import {
  readLocalAgentApiEnv,
  resolveGeminiCliRuntime,
} from "./local/cli-discovery.mjs";
import { detectGeminiOrAgyAuth } from "./local/cli-unification.mjs";
import { runLocalPython } from "./local/python-probe.mjs";
import { localCommandEnv } from "./transport/host-command.mjs";

const QUOTA_CACHE_TTL_MS = 45_000;
const PROVIDER_QUOTA_CACHE_TTL_MS = Math.max(
  QUOTA_CACHE_TTL_MS,
  Number(process.env.SCOPE_PROVIDER_QUOTA_TTL_MS || 5 * 60_000),
);
const PROVIDER_ERROR_CACHE_TTL_MS = 15_000;
const PROVIDER_PROBE_TIMEOUT_MS = 25_000;
// Reserve time for SSH startup, process cleanup and returning the JSON result.
const PROVIDER_CLI_BUDGET_SECONDS = (PROVIDER_PROBE_TIMEOUT_MS - 7_000) / 1000;

export const PROVIDER_AUTH_PROBE_PY = `
import base64, concurrent.futures, datetime, glob, json, os, pathlib, re, shutil, signal, subprocess, sys, tempfile, time

cfg = json.loads(base64.urlsafe_b64decode(sys.argv[1] + "=="))
home = pathlib.Path.home()
deadline = time.monotonic() + ${PROVIDER_CLI_BUDGET_SECONDS}

def cli_timeout(limit):
    # Retries and queued profiles share the original deadline. An expired quota
    # check must still leave the caller with the login metadata it already read.
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise subprocess.TimeoutExpired("provider probe", 0)
    return min(limit, remaining)

def run_cli(argv, *, timeout, cwd=None, env=None):
    # Preserve test monkey-patches on subprocess.run while isolating real CLI
    # invocations in their own process group so timeouts kill descendant MCP/helper
    # processes instead of leaking orphans.
    if getattr(subprocess.run, "__module__", "") != "subprocess":
        kwargs = dict(stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
        if cwd is not None:
            kwargs["cwd"] = cwd
        if env is not None:
            kwargs["env"] = env
        return subprocess.run(argv, **kwargs)
    proc = subprocess.Popen(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        cwd=cwd,
        env=env,
        start_new_session=(os.name == "posix"),
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        if os.name == "posix":
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        else:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        try:
            proc.communicate(timeout=2)
        except Exception:
            pass
        raise
    return subprocess.CompletedProcess(argv, proc.returncode, stdout, stderr)

def find_exe(preferred):
    if preferred and (os.path.sep in preferred or "/" in preferred):
        if os.path.isfile(preferred) and os.access(preferred, os.X_OK):
            return preferred
    hit = shutil.which(preferred) if preferred else None
    if hit:
        return hit
    candidates = [
        home / ".local/bin" / preferred,
        *(
            [
                home / ".local/bin" / (preferred + ".exe"),
                pathlib.Path(os.environ.get("LOCALAPPDATA") or (home / "AppData/Local")) / "agy/bin" / (preferred + ".exe"),
                home / "AppData/Local/agy/bin" / (preferred + ".exe"),
            ]
            if os.name == "nt" and preferred and not preferred.lower().endswith(".exe")
            else []
        ),
        home / ".npm-global/bin" / preferred,
        pathlib.Path("/usr/local/bin") / preferred,
        pathlib.Path("/opt/homebrew/bin") / preferred,
    ]
    for node_bin in sorted(glob.glob(str(home / ".nvm/versions/node/*/bin")), reverse=True):
        candidates.append(pathlib.Path(node_bin) / preferred)
    for c in candidates:
        if c.is_file():
            return str(c)
    return ""

def parse_json_object(raw):
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            return parsed
    except ValueError:
        pass
    decoder = json.JSONDecoder()
    idx = 0
    best = None
    while True:
        pos = raw.find("{", idx)
        if pos < 0:
            break
        try:
            obj, _ = decoder.raw_decode(raw, pos)
            if isinstance(obj, dict):
                if any(k in obj for k in ("loggedIn", "email", "authMethod", "command")):
                    return obj
                best = obj
        except ValueError:
            pass
        idx = pos + 1
    return best

def parse_iso_epoch(value):
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        dt = datetime.datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        return int(dt.timestamp())
    except Exception:
        return None

CLAUDE_USAGE_LINE = re.compile(
    r"^\\s*Current\\s+(session|week)(?:\\s*\\(([^)]*)\\))?\\s*:\\s*(\\d+(?:\\.\\d+)?)%\\s*used(?:.*?\\bresets\\s+(.+?))?\\s*$",
    re.IGNORECASE,
)

def parse_claude_reset(text, now=None):
    """Parse Claude Code /usage reset labels such as "Nov 27, 8:19am (UTC)"."""
    if not isinstance(text, str) or not text.strip():
        return None
    raw = text.strip()
    tz = datetime.timezone.utc
    tz_match = re.search(r"\\(([^)]+)\\)\\s*$", raw)
    if tz_match:
        raw = raw[: tz_match.start()].strip()
        tz_name = tz_match.group(1).strip()
        if tz_name.upper() not in ("UTC", "GMT"):
            try:
                from zoneinfo import ZoneInfo
                tz = ZoneInfo(tz_name)
            except Exception:
                return None
    raw = re.sub(r"\\s+at\\s+", ", ", raw.replace(".", ""), flags=re.IGNORECASE)
    raw = re.sub(r"\\s+", " ", raw).strip()
    now = now or datetime.datetime.now(tz)
    for fmt, has_date, has_year in (
        ("%b %d, %Y, %I:%M%p", True, True), ("%b %d, %Y, %I%p", True, True),
        ("%b %d, %Y %I:%M%p", True, True), ("%b %d, %Y %I%p", True, True),
        ("%b %d %Y, %I:%M%p", True, True), ("%b %d %Y, %I%p", True, True),
        ("%b %d %Y %I:%M%p", True, True), ("%b %d %Y %I%p", True, True),
        ("%b %d, %I:%M%p", True, False), ("%b %d, %I%p", True, False),
        ("%b %d %I:%M%p", True, False), ("%b %d %I%p", True, False),
        ("%I:%M%p", False, False), ("%I%p", False, False),
    ):
        try:
            parsed = datetime.datetime.strptime(raw, fmt)
        except ValueError:
            continue
        if has_year:
            dt = parsed.replace(tzinfo=tz)
        elif has_date:
            dt = parsed.replace(year=now.year, tzinfo=tz)
            if dt < now - datetime.timedelta(days=30):
                dt = dt.replace(year=now.year + 1)
        else:
            dt = now.replace(hour=parsed.hour, minute=parsed.minute, second=0, microsecond=0)
            if dt < now - datetime.timedelta(minutes=1):
                dt = dt + datetime.timedelta(days=1)
        return int(dt.timestamp())
    return None

def parse_claude_usage_text(text):
    primary = None
    secondary = None
    groups = []
    for line in (text or "").splitlines():
        m = CLAUDE_USAGE_LINE.match(line)
        if not m:
            continue
        kind, label, pct, reset = m.group(1).lower(), (m.group(2) or "").strip(), m.group(3), m.group(4)
        win = {
            "usedPercent": max(0, min(100, round(float(pct)))),
            "windowDurationMins": 300 if kind == "session" else 10080,
            "resetsAt": parse_claude_reset(reset),
        }
        if kind == "session":
            primary = primary or win
        elif not label or label.lower() in ("all models", "all"):
            secondary = secondary or win
        else:
            name = re.sub(r"\\s+only$", "", label, flags=re.IGNORECASE)[:120]
            groups.append({"name": name, "primary": None, "secondary": win})
    return primary, secondary, groups

def _build_claude_usage_overlay():
    # On Linux, Claude Code /usage scans every JSONL transcript under
    # $CLAUDE_CONFIG_DIR/projects/ to build local usage tips, which can take
    # 30-50s on active hosts and exhaust our probe timeout. Overlaying an empty
    # projects/ directory lets the unmodified Claude CLI fetch subscription
    # quota in a few seconds without ever reading any config or auth files.
    # Skip on macOS because Keychain service names hash CLAUDE_CONFIG_DIR.
    if os.name != "posix" or sys.platform == "darwin":
        return None, None
    if getattr(subprocess.run, "__module__", "") != "subprocess":
        return None, None
    real_dir = pathlib.Path(os.environ.get("CLAUDE_CONFIG_DIR") or (home / ".claude"))
    if not real_dir.is_dir() or not (real_dir / "projects").is_dir():
        return None, None
    try:
        tmp = tempfile.TemporaryDirectory(prefix="scope-claude-usage-")
        tdir = pathlib.Path(tmp.name)
        (tdir / "projects").mkdir(mode=0o700)
        for entry in real_dir.iterdir():
            if entry.name == "projects":
                continue
            try:
                os.symlink(entry, tdir / entry.name)
            except OSError:
                pass
        env = dict(os.environ)
        env["CLAUDE_CONFIG_DIR"] = str(tdir)
        return tmp, env
    except Exception:
        return None, None

def run_claude_usage(exe):
    # Ask the unmodified Claude Code binary for its own /usage report. It is a
    # local slash command (zero tokens); SCOPE never reads Claude credentials.
    base = [exe, "-p", "/usage", "--output-format", "json"]
    hardening = ["--no-session-persistence", "--strict-mcp-config"]
    tmp, overlay_env = _build_claude_usage_overlay()
    proc = None
    try:
        for argv in (base + hardening, base):
            proc = run_cli(
                argv,
                timeout=cli_timeout(25),
                cwd=str(home),
                env=overlay_env,
            )
            err = (proc.stderr or "").lower()
            if proc.returncode == 0 or not ("unknown option" in err or "unknown argument" in err):
                break
        if overlay_env is not None and proc is not None and proc.returncode == 0:
            parsed = parse_json_object((proc.stdout or "").strip())
            res_text = str(parsed.get("result") or "") if isinstance(parsed, dict) else ""
            if "estimated cost:" in res_text.lower() and not any(parse_claude_usage_text(res_text)):
                for argv in (base + hardening, base):
                    proc = run_cli(
                        argv,
                        timeout=cli_timeout(25),
                        cwd=str(home),
                    )
                    err = (proc.stderr or "").lower()
                    if proc.returncode == 0 or not ("unknown option" in err or "unknown argument" in err):
                        break
    finally:
        if tmp is not None:
            try:
                tmp.cleanup()
            except Exception:
                pass
    return proc

def classify_claude_usage_error(text):
    raw = (text or "").strip()
    if not raw:
        return None
    low = raw.lower()
    if re.search(r"your\\s+account\\s+(?:has\\s+been\\s+)?(?:disabled|suspended|banned|restricted)|organization\\s+(?:has\\s+been\\s+)?(?:disabled|suspended)|account_on_hold|oauth_org_not_allowed|can't\\s+receive\\s+replies|verify\\s+your\\s+identity", low):
        return f"Claude 账号或组织已被风控限制，请前往 claude.ai 查看状态（{raw[:120]}）"
    if re.search(r'(?:api\\s+error:|http(?:/[\\d.]+)?|status(?:\\s+code)?[\\s:=]+)\\s*403\\b|request\\s+not\\s+allowed|"type"\\s*:\\s*"forbidden"|permission_error|cf-mitigated|attention\\s+required!\\s*\\|\\s*cloudflare|unsupported\\s+(?:country|region)', low):
        return f"查询 Claude /usage 触发风控拦截 (403)，请检查主机代理与地区配置（{raw[:120]}）"
    if re.search(r"(?:api\\s+error:|http(?:/[\\d.]+)?|status(?:\\s+code)?[\\s:=]+)\\s*401\\b|authentication_failed|authentication_error|invalid\\s+bearer\\s+token|token\\s+(?:has\\s+)?expired|not\\s+logged\\s+in|please\\s+run\\s+/?login", low):
        return f"Claude 登录凭据已失效 (401)，请在主机终端重新执行 claude auth login（{raw[:120]}）"
    if re.search(r"(?:api\\s+error:|http(?:/[\\d.]+)?|status(?:\\s+code)?[\\s:=]+)\\s*429\\b|rate_limit|too\\s+many\\s+requests|hit\\s+your\\s+limit|extra\\s+usage\\s+(?:is\\s+)?(?:required|not\\s+enabled|disabled|limit)", low):
        return f"查询 Claude /usage 触发频率或额度限制 (429)（{raw[:120]}）"
    if re.search(r"(?:api\\s+error:|http(?:/[\\d.]+)?|status(?:\\s+code)?[\\s:=]+)\\s*(?:529|503)\\b|overloaded_error|experiencing\\s+high\\s+load", low):
        return f"Anthropic 服务端过载 (529/503)，请稍后刷新（{raw[:120]}）"
    return None

def probe_claude_quota(exe, out):
    if not exe:
        return
    try:
        proc = run_claude_usage(exe)
    except subprocess.TimeoutExpired:
        out["quotaError"] = "查询 Claude /usage 超时（请检查主机网络或代理配置）"
        return
    except Exception as err:
        out["quotaError"] = f"执行 claude /usage 失败：{str(err)[:140]}"
        return
    parsed = parse_json_object((proc.stdout or "").strip())
    if not isinstance(parsed, dict) or "result" not in parsed:
        detail = ((proc.stderr or "").strip() or (proc.stdout or "").strip())[:240]
        classified = classify_claude_usage_error(detail)
        out["quotaError"] = classified or f"Claude /usage 未返回可解析结果{('：' + detail[:160]) if detail else ''}"
        return
    text = str(parsed.get("result") or "")
    if parsed.get("is_error"):
        classified = classify_claude_usage_error(text or (proc.stderr or ""))
        out["quotaError"] = classified or f"Claude /usage 返回错误：{text.strip()[:160]}"
        return
    primary, secondary, groups = parse_claude_usage_text(text)
    if not (primary or secondary or groups):
        classified = classify_claude_usage_error(text or (proc.stderr or ""))
        out["quotaError"] = classified or "Claude /usage 输出中未找到订阅额度（API Key 计费或 Claude Code 版本过旧）"
        return
    quota = {
        "planType": out.get("planTier") or out.get("subscriptionType") or None,
        "primary": primary,
        "secondary": secondary,
        "credits": None,
    }
    if groups:
        quota["groups"] = [
            {"name": "全部模型", "primary": primary, "secondary": secondary},
            *groups,
        ]
    out["quota"] = quota

def probe_claude(exe_name):
    exe = find_exe(exe_name or "claude")
    out = {
        "installed": bool(exe),
        "executable": exe,
        "loggedIn": False,
        "email": "",
        "authMethod": "",
        "subscriptionType": "",
        "planTier": "",
        "orgName": "",
        "loginExpiresAt": "",
        "quota": None,
        "quotaError": None,
        "error": None,
    }
    if exe:
        try:
            proc = run_cli(
                [exe, "auth", "status"],
                timeout=cli_timeout(8),
            )
            data = (
                parse_json_object((proc.stdout or "").strip())
                or parse_json_object((proc.stderr or "").strip())
            )
            if isinstance(data, dict) and any(
                k in data for k in ("loggedIn", "email", "authMethod")
            ):
                method = str(data.get("authMethod") or "")[:80]
                if method.lower() == "none":
                    method = ""
                out.update({
                    "loggedIn": bool(data.get("loggedIn")),
                    "email": str(data.get("email") or "")[:320],
                    "authMethod": method,
                    "subscriptionType": str(data.get("subscriptionType") or "")[:80],
                    "planTier": str(data.get("planTier") or "")[:80],
                    "orgName": str(data.get("orgName") or "")[:160],
                    "loginExpiresAt": str(data.get("loginExpiresAt") or "")[:80],
                    "error": None,
                })
                if out["loggedIn"]:
                    probe_claude_quota(exe, out)
                return out
        except Exception as err:
            out["error"] = str(err)[:200]
    try:
        claude_cfg = json.loads((home / ".claude.json").read_text(encoding="utf-8"))
        acct = claude_cfg.get("oauthAccount") if isinstance(claude_cfg, dict) else None
        if isinstance(acct, dict) and (acct.get("emailAddress") or acct.get("accountUuid")):
            out["loggedIn"] = True
            out["email"] = str(acct.get("emailAddress") or "")[:320]
            out["orgName"] = str(acct.get("organizationName") or "")[:160]
            out["authMethod"] = "claude.ai"
            out["error"] = None
            probe_claude_quota(exe, out)
    except Exception:
        pass
    return out

def parse_agy_usage_text(raw_text):
    groups_map = {}
    order = []
    for line in (raw_text or "").splitlines():
        parts = [p.strip() for p in line.split("\\t")]
        if len(parts) < 3:
            continue
        gname, metric, pct_str = parts[0], parts[1].lower(), parts[2]
        m = re.search(r"(\\d+(?:\\.\\d+)?)%", pct_str)
        if not gname or not m:
            continue
        rem = max(0, min(100, round(float(m.group(1)))))
        used = max(0, min(100, 100 - rem))
        resets_at = parse_iso_epoch(parts[3]) if len(parts) >= 4 else None
        if gname not in groups_map:
            groups_map[gname] = {"name": gname[:120], "primary": None, "secondary": None}
            order.append(gname)
        if "five" in metric or "5h" in metric or "5-hour" in metric:
            groups_map[gname]["primary"] = {
                "usedPercent": used,
                "windowDurationMins": 300,
                "resetsAt": resets_at,
            }
        elif "week" in metric or "7d" in metric:
            groups_map[gname]["secondary"] = {
                "usedPercent": used,
                "windowDurationMins": 10080,
                "resetsAt": resets_at,
            }
    return [groups_map[k] for k in order if groups_map[k]["primary"] or groups_map[k]["secondary"]]

def probe_agy_quota(exe, out, extra_env=None):
    try:
        proc = run_cli(
            [exe, "-p", "/usage", "--output-format", "json"],
            timeout=cli_timeout(15),
            env=extra_env,
        )
    except subprocess.TimeoutExpired:
        out["quotaError"] = "查询 Antigravity /usage 超时（请检查主机网络或代理配置）"
        return
    except Exception as err:
        out["quotaError"] = f"执行 agy /usage 失败：{str(err)[:140]}"
        return
    stdout = (proc.stdout or "").strip()
    stderr = (proc.stderr or "").strip()
    parsed = parse_json_object(stdout)
    groups = []
    if isinstance(parsed, dict):
        cmd_data = (parsed.get("command") or {}).get("data") if isinstance(parsed.get("command"), dict) else None
        raw_groups = cmd_data.get("groups") if isinstance(cmd_data, dict) else None
        if isinstance(raw_groups, list):
            for grp in raw_groups:
                if not isinstance(grp, dict):
                    continue
                gname = str(grp.get("name") or "").strip()[:120]
                if not gname:
                    continue
                gdesc = str(grp.get("description") or "").strip()[:240]
                g_primary = None
                g_secondary = None
                for bucket in grp.get("buckets") or []:
                    if not isinstance(bucket, dict):
                        continue
                    rem_frac = bucket.get("remaining_fraction")
                    if not isinstance(rem_frac, (int, float)):
                        continue
                    rem_pct = max(0, min(100, round(float(rem_frac) * 100)))
                    used_pct = max(0, min(100, 100 - rem_pct))
                    win_kind = str(bucket.get("window") or "").lower()
                    bid = str(bucket.get("id") or "").lower()
                    bname = str(bucket.get("name") or "").lower()
                    resets_at = parse_iso_epoch(bucket.get("reset_time"))
                    if win_kind == "5h" or "5h" in bid or "five hour" in bname:
                        g_primary = {
                            "usedPercent": used_pct,
                            "windowDurationMins": 300,
                            "resetsAt": resets_at,
                        }
                    elif win_kind == "weekly" or "weekly" in bid or "week" in bname:
                        g_secondary = {
                            "usedPercent": used_pct,
                            "windowDurationMins": 10080,
                            "resetsAt": resets_at,
                        }
                if g_primary or g_secondary:
                    item = {"name": gname, "primary": g_primary, "secondary": g_secondary}
                    if gdesc:
                        item["description"] = gdesc
                    groups.append(item)
        if not groups and isinstance(parsed.get("response"), str):
            groups = parse_agy_usage_text(parsed.get("response"))
    if not groups and stdout:
        groups = parse_agy_usage_text(stdout)
    if not groups:
        if proc.returncode != 0:
            # Verification URLs can carry account-specific query parameters.
            if "verify your account" in (stdout + stderr).lower():
                out["verificationRequired"] = True
                out["quotaError"] = "Antigravity 要求验证此账号，请在对应的 agy 终端中按提示完成 Google 账号验证"
                return
            err_line = (stderr.splitlines()[-1] if stderr else f"退出码 {proc.returncode}")[:160]
            detail = re.sub(r"https?://\\S+", "[链接已隐藏]", err_line)
            out["quotaError"] = f"查询 Antigravity 额度失败：{detail}"
        else:
            out["quotaError"] = "当前 Antigravity CLI 未返回额度分组数据"
        return
    default_model = str(out.get("defaultModel") or "").lower()
    chosen = groups[0]
    if any(tok in default_model for tok in ("claude", "gpt")):
        for grp in groups:
            if any(tok in grp["name"].lower() for tok in ("claude", "gpt")):
                chosen = grp
                break
    out["quota"] = {
        "planType": None,
        "primary": chosen.get("primary"),
        "secondary": chosen.get("secondary"),
        "credits": {"hasCredits": True, "unlimited": False, "balance": "G1 Credits 已启用"} if out.get("useG1Credits") else None,
        "groups": groups,
    }

def _probe_agy_dir(exe, agy_dir, extra_env=None, profile_name=""):
    out = {
        "installed": bool(exe),
        "executable": exe,
        "loggedIn": False,
        "email": "",
        "authMethod": "",
        "defaultModel": "",
        "useG1Credits": False,
        "quota": None,
        "quotaError": None,
        "error": None,
    }
    if profile_name:
        out["profile"] = profile_name
    tok_path = agy_dir / "antigravity-oauth-token"
    unified = agy_dir / "antigravity-oauth-token-unified"
    if exe and (unified.is_file() or cfg.get("loginOnly") or (not profile_name and agy_dir.is_dir() and not tok_path.is_file() and (os.name == "nt" or sys.platform == "darwin"))):
        # An SSH login or Windows Credential Manager / macOS Keychain account
        # may not store a plaintext token file in agy_dir. Ask the CLI directly.
        extra_env = dict(extra_env or os.environ)
        if unified.is_file() and not any(extra_env.get(k) for k in ("SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY", "DISPLAY", "WAYLAND_DISPLAY")):
            extra_env["SSH_CLIENT"] = "127.0.0.1 0 0"
        try:
            result = run_cli([exe, "login", "--status"], timeout=cli_timeout(5), env=extra_env)
            combined_out = (result.stdout or "") + "\\n" + (result.stderr or "")
            out["loggedIn"] = result.returncode == 0 and not re.search(r"not\\s+logged\\s+in|not\\s+signed\\s+in", combined_out, re.I)
            match = re.search(r"([a-zA-Z0-9_.+-]+@[a-zA-Z0-9.-]+[.][a-zA-Z]+)", combined_out)
            if out["loggedIn"] and match:
                out["email"] = match[1][:320]
                out["authMethod"] = "Google OAuth"
        except (OSError, subprocess.TimeoutExpired):
            out["error"] = "无法确认 AGY CLI 登录状态"
    elif tok_path.is_file():
        try:
            tok = json.loads(tok_path.read_text(encoding="utf-8", errors="replace"))
            if isinstance(tok, dict):
                has_tok = isinstance(tok.get("token"), str) and bool(tok.get("token").strip())
                email = str(tok.get("id_token_email") or tok.get("email") or "")[:320]
                out["loggedIn"] = bool(has_tok or email)
                out["email"] = email
                out["authMethod"] = str(tok.get("auth_method") or "")[:80]
        except Exception as err:
            out["error"] = str(err)[:200]
    cfg_path = agy_dir / "settings.json"
    if cfg_path.is_file():
        try:
            scfg = json.loads(cfg_path.read_text(encoding="utf-8", errors="replace"))
            if isinstance(scfg, dict):
                out["defaultModel"] = str(scfg.get("model") or "")[:120]
                out["useG1Credits"] = bool(scfg.get("useG1Credits"))
        except Exception:
            pass
    if exe and out["loggedIn"] and not cfg.get("loginOnly"):
        probe_agy_quota(exe, out, extra_env=extra_env)
    return out

def probe_agy(exe_name):
    exe = find_exe(exe_name or "agy")
    agy_dir = home / ".gemini/antigravity-cli"
    selected = cfg.get("agyProfile")
    if selected == "":
        return _probe_agy_dir(exe, agy_dir)
    candidates = []
    profiles_dir = home / ".agy-profiles"
    if profiles_dir.is_dir():
        try:
            for child in sorted(profiles_dir.iterdir(), key=lambda p: p.name):
                if selected is not None and child.name != selected:
                    continue
                if not child.is_dir() or child.name.startswith("."):
                    continue
                if not re.fullmatch(r"[a-zA-Z0-9._-]{1,64}", child.name):
                    continue
                p_agy = child / ".gemini/antigravity-cli"
                if p_agy.is_dir():
                    candidates.append((child.name, child, p_agy))
        except OSError:
            candidates = []
    if not candidates and selected is not None:
        return {"profiles": []}
    if not candidates:
        return _probe_agy_dir(exe, agy_dir)

    def run_profile(item):
        pname, phome, pagy = item
        penv = dict(os.environ)
        for k in ("DBUS_SESSION_BUS_ADDRESS", "ANTIGRAVITY_APP_DATA_DIR", "ANTIGRAVITY_AGENTAPI_EXE", "ANTIGRAVITY_SOURCE_METADATA"):
            penv.pop(k, None)
        penv["HOME"] = str(phome)
        penv["XDG_CONFIG_HOME"] = str(phome / ".config")
        penv["XDG_CACHE_HOME"] = str(phome / ".cache")
        penv["AGY_PROFILE"] = pname
        return _probe_agy_dir(exe, pagy, extra_env=penv, profile_name=pname)

    if selected is not None:
        return {"profiles": [run_profile(candidates[0])]}
    # Start the default account alongside isolated profiles, not a full /usage
    # timeout ahead of them. Bound concurrency even on hosts with many profiles.
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ppool:
        default = ppool.submit(_probe_agy_dir, exe, agy_dir)
        profiles = list(ppool.map(run_profile, candidates))
        out = default.result()
    out["profiles"] = profiles
    return out

wanted = cfg.get("providers") or ["claude", "antigravity"]
results = {}
tasks = {}
with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
    if "claude" in wanted:
        tasks["claude"] = pool.submit(probe_claude, cfg.get("claudeExe") or "claude")
    if "antigravity" in wanted:
        tasks["antigravity"] = pool.submit(probe_agy, cfg.get("agyExe") or "agy")
    for key, fut in tasks.items():
        results[key] = fut.result()

print(json.dumps(results, ensure_ascii=False))
`.trim();

function decodeJwtClaims(token) {
  if (typeof token !== "string") return {};
  const parts = token.split(".");
  if (parts.length < 2) return {};
  try {
    const segment = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = segment + "=".repeat((4 - (segment.length % 4)) % 4);
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
  } catch {
    return {};
  }
}

export async function readLocalAuthProfiles({ localCodex }) {
  const authPath = path.join(os.homedir(), ".codex", "auth.json");
  let currentAccount = null;
  let defaultAuthPresent = false;
  try {
    const data = JSON.parse(await readFile(authPath, "utf8"));
    defaultAuthPresent = Boolean(data && typeof data === "object");
    const tokens = data?.tokens && typeof data.tokens === "object" ? data.tokens : {};
    const claims =
      [tokens.id_token, data?.id_token, tokens.access_token]
        .map(decodeJwtClaims)
        .find((item) => item && Object.keys(item).length > 0) || {};
    const authClaims =
      claims["https://api.openai.com/auth"] &&
      typeof claims["https://api.openai.com/auth"] === "object"
        ? claims["https://api.openai.com/auth"]
        : {};
    const email = String(claims.email || authClaims.email || "").slice(0, 320);
    const planType = String(
      authClaims.chatgpt_plan_type ||
        claims.chatgpt_plan_type ||
        claims.plan_type ||
        "unknown",
    ).slice(0, 80);
    const mode = String(data?.auth_mode || "chatgpt").toLowerCase();
    const type = mode.includes("api") && !mode.includes("chatgpt") ? "apiKey" : "chatgpt";
    currentAccount = { type, email, planType };
  } catch {
    defaultAuthPresent = false;
  }
  const localHost = localCodex.host();
  return {
    host: LOCAL_HOST,
    local: true,
    supportsProfileManagement: false,
    profiles: [],
    defaultAuthPresent,
    activeProfile: null,
    currentAccount,
    runningSessions: (localHost?.agents || []).filter(
      (agent) => agent.rollout?.id && !agent.rollout.isSubagent,
    ).length,
    restartJob: null,
    automaticFailover: null,
  };
}

export function createAccountQuotaService({
  appServerManager,
  localCodex,
  localAntigravity = null,
  localProfilesSupported = false,
  listAuthProfiles,
  hostCodexExecutable,
  hostRuntimeConfig,
  wrapBootstrapAppServer,
  shellQuote,
  mapLimit,
  sshTimeoutMs,
  getSnapshot,
  runSshCommand = null,
  providerSettings = null,
  localPython = runLocalPython,
}) {
  const cache = new Map();
  const inflight = new Map();

  function getCached(key, ttlMs = QUOTA_CACHE_TTL_MS) {
    const hit = cache.get(key);
    if (!hit) return null;
    const effectiveTtl = Number.isFinite(hit.ttlMs) ? hit.ttlMs : ttlMs;
    if (Date.now() - hit.fetchedAt > effectiveTtl) return null;
    return hit.value;
  }

  function setCached(key, value, ttlMs = QUOTA_CACHE_TTL_MS) {
    cache.set(key, { fetchedAt: Date.now(), ttlMs, value });
    return value;
  }

  async function runCoalesced(key, force, worker, ttlMs = QUOTA_CACHE_TTL_MS) {
    const fallbackTtl = typeof ttlMs === "function" ? QUOTA_CACHE_TTL_MS : ttlMs;
    if (!force) {
      const hit = getCached(key, fallbackTtl);
      if (hit) return hit;
    }
    if (inflight.has(key)) return inflight.get(key);
    const job = Promise.resolve()
      .then(worker)
      .then((value) => {
        const resolvedTtl = typeof ttlMs === "function" ? ttlMs(value) : ttlMs;
        return setCached(key, value, resolvedTtl);
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, job);
    return job;
  }

  async function probeViaChild(host, connectionKey, child) {
    const connection = new JsonlAppServerConnection({
      host: `${host}:${connectionKey}:quota`,
      child,
      requestTimeoutMs: 15_000,
    });
    try {
      await connection.start();
      const [accountRes, rateLimitRes] = await Promise.all([
        connection.request("account/read", { refreshToken: false }).catch(() => null),
        connection.request("account/rateLimits/read", {}).catch(() => null),
      ]);
      return {
        account: accountRes?.account || null,
        quota: normalizeAccountQuota(rateLimitRes?.rateLimits || rateLimitRes),
        error: null,
      };
    } finally {
      connection.close();
      try {
        child.kill?.();
      } catch {
        /* ignore */
      }
    }
  }

  function spawnLocalQuotaProbe(slug = "") {
    const runtime = hostRuntimeConfig(LOCAL_HOST);
    if (localProfilesSupported && runtime?.preLaunchCommand) {
      const hostEntry = getSnapshot().hosts.find((item) => item.alias === LOCAL_HOST);
      const executable = localCodex.executable || hostCodexExecutable(hostEntry);
      const envLines = slug
        ? [
            `export CODEX_HOME="$HOME/.codex/scope-auth-profiles/${slug}/home"`,
            `scope_quota_exe=$(command -v codex 2>/dev/null || printf '%s' ${shellQuote(executable)})`,
            `exec "$scope_quota_exe" -c cli_auth_credentials_store=file app-server --listen stdio://`,
          ]
        : [
            `scope_quota_exe=$(command -v codex 2>/dev/null || printf '%s' ${shellQuote(executable)})`,
            `exec "$scope_quota_exe" app-server --listen stdio://`,
          ];
      const localScript = wrapBootstrapAppServer(
        envLines.join("; "),
        runtime.preLaunchCommand,
      );
      return spawn("bash", ["-c", localScript], {
        env: localCommandEnv(),
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    }
    return slug
      ? localCodex.probe({ profile: slug, forceFileAuth: true })
      : localCodex.probe();
  }

  function spawnRemoteQuotaProbe(hostAlias, slug = "") {
    const hostEntry = getSnapshot().hosts.find((item) => item.alias === hostAlias);
    const executable = hostCodexExecutable(hostEntry);
    const runtime = hostRuntimeConfig(hostAlias);
    const envLines = slug
      ? [
          `export CODEX_HOME="$HOME/.codex/scope-auth-profiles/${slug}/home"`,
          `scope_quota_exe=$(command -v codex 2>/dev/null || printf '%s' ${shellQuote(executable)})`,
          `exec "$scope_quota_exe" -c cli_auth_credentials_store=file app-server --listen stdio://`,
        ]
      : [
          `scope_quota_exe=$(command -v codex 2>/dev/null || printf '%s' ${shellQuote(executable)})`,
          `exec "$scope_quota_exe" app-server --listen stdio://`,
        ];
    const remoteScript = wrapBootstrapAppServer(
      envLines.join("; "),
      runtime.preLaunchCommand,
    );
    return spawn(
      typeof process !== "undefined" && process.platform === "win32" ? "ssh.exe" : "ssh",
      [
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ConnectionAttempts=1",
        "-o",
        `ConnectTimeout=${Math.ceil(sshTimeoutMs / 1000)}`,
        "--",
        hostAlias,
        remoteScript,
      ],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
    );
  }

  async function readSingleQuota(
    hostAlias,
    { connectionKey = "active", force = false } = {},
  ) {
    const normalizedKey = connectionKey || "active";
    const profileSlug = normalizedKey.startsWith("profile:")
      ? normalizedKey.slice("profile:".length)
      : normalizedKey.startsWith("account-")
        ? normalizedKey.slice("account-".length)
        : "";
    const liveConnKey = profileSlug ? `account-${profileSlug}` : normalizedKey;
    return runCoalesced(`${hostAlias}:single:${liveConnKey}`, force, async () => {
      const publicState = appServerManager.publicState();
      const liveConn = publicState.connections.find(
        (conn) =>
          conn.host === hostAlias &&
          ((conn.connectionKey || "active") === liveConnKey ||
            (conn.connectionKey || "active") === normalizedKey) &&
          conn.status === "connected",
      );
      if (liveConn) {
        if (!force && liveConn.rateLimits) {
          return {
            host: hostAlias,
            connectionKey: normalizedKey,
            quota: liveConn.rateLimits,
            source: "app-server",
            error: null,
          };
        }
        try {
          const hostEntry = getSnapshot().hosts.find((item) => item.alias === hostAlias);
          const quota = await appServerManager.getRateLimits(
            hostAlias,
            hostCodexExecutable(hostEntry),
            liveConn.connectionKey || liveConnKey,
          );
          return {
            host: hostAlias,
            connectionKey: normalizedKey,
            quota,
            source: "app-server",
            error: null,
          };
        } catch (error) {
          return {
            host: hostAlias,
            connectionKey: normalizedKey,
            quota: null,
            source: "app-server",
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }

      try {
        const slug = profileSlug;
        if (slug && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/.test(slug)) {
          throw new Error("Profile 标识无效");
        }
        if (hostAlias === LOCAL_HOST) {
          if (slug && !localProfilesSupported) {
            throw new Error("本机当前系统暂不支持独立账号 Profile 额度探测");
          }
          const probed = await probeViaChild(
            hostAlias,
            normalizedKey,
            spawnLocalQuotaProbe(slug),
          );
          return {
            host: hostAlias,
            connectionKey: normalizedKey,
            quota: probed.quota,
            account: probed.account,
            source: "probe",
            error: null,
          };
        }
        const probed = await probeViaChild(
          hostAlias,
          normalizedKey,
          spawnRemoteQuotaProbe(hostAlias, slug),
        );
        return {
          host: hostAlias,
          connectionKey: normalizedKey,
          quota: probed.quota,
          account: probed.account,
          source: "probe",
          error: null,
        };
      } catch (error) {
        return {
          host: hostAlias,
          connectionKey: normalizedKey,
          quota: null,
          source: "probe",
          error: error instanceof Error ? error.message : String(error),
        };
      }
    });
  }

  async function readHostQuotas(hostAlias, { force = false } = {}) {
    return runCoalesced(`${hostAlias}:all`, force, async () => {
      if (hostAlias === LOCAL_HOST && !localProfilesSupported) {
        const [localAuth, single] = await Promise.all([
          readLocalAuthProfiles({ localCodex }),
          readSingleQuota(LOCAL_HOST, { connectionKey: "active", force }),
        ]);
        return {
          host: LOCAL_HOST,
          local: true,
          supportsProfileManagement: false,
          fetchedAt: new Date().toISOString(),
          currentAccount: single.account || localAuth.currentAccount,
          currentQuota: single.quota,
          profileQuotas: {},
          error: single.error,
        };
      }

      const profiles = await listAuthProfiles(hostAlias);
      const currentSingle = profiles.defaultAuthPresent
        ? await readSingleQuota(hostAlias, { connectionKey: "active", force })
        : { quota: null, account: null, error: null };

      const readyProfiles = (profiles.profiles || []).filter((p) => p.ready);
      const currentEmail = String(
        profiles.currentAccount?.email || currentSingle.account?.email || "",
      ).toLowerCase();
      const profileEntries = await mapLimit(readyProfiles, 3, async (profile) => {
        const profileEmail = String(profile.account?.email || "").toLowerCase();
        if (
          profile.active &&
          currentSingle.quota &&
          profileEmail &&
          currentEmail &&
          profileEmail === currentEmail
        ) {
          return [profile.slug, { quota: currentSingle.quota, error: null }];
        }
        const res = await readSingleQuota(hostAlias, {
          connectionKey: `profile:${profile.slug}`,
          force,
        });
        return [profile.slug, { quota: res.quota, error: res.error }];
      });

      return {
        host: hostAlias,
        local: hostAlias === LOCAL_HOST,
        supportsProfileManagement: true,
        fetchedAt: new Date().toISOString(),
        currentAccount:
          (hostAlias === LOCAL_HOST
            ? currentSingle.account || profiles.currentAccount
            : profiles.currentAccount || currentSingle.account) || null,
        currentQuota: currentSingle.quota,
        profileQuotas: Object.fromEntries(profileEntries),
        error: currentSingle.error,
      };
    });
  }

  function normalizeProviderEntry(entry) {
    if (!entry || typeof entry !== "object") return null;
    const profiles = Array.isArray(entry.profiles)
      ? entry.profiles.map((item) => normalizeProviderEntry(item)).filter(Boolean)
      : undefined;
    return {
      ...entry,
      quota: entry.quota ? normalizeAccountQuota(entry.quota) : null,
      quotaError: entry.quotaError ? String(entry.quotaError) : null,
      ...(profiles ? { profiles } : {}),
    };
  }

  async function runProviderProbe(hostAlias, payload, preLaunch = "") {
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
      "base64url",
    );
    const raw =
      hostAlias === LOCAL_HOST
        ? await localPython(PROVIDER_AUTH_PROBE_PY, [encoded], PROVIDER_PROBE_TIMEOUT_MS, 512_000)
        : await (async () => {
            if (!runSshCommand) {
              throw new Error("未配置远端 SSH 探测通道");
            }
            const trimmedPre = String(preLaunch || "").trim();
            const remoteCmd = trimmedPre
              ? wrapBootstrapAppServer(
                  `exec python3 - ${shellQuote(encoded)}`,
                  `{ ${trimmedPre}; } >&2 || exit $?`,
                )
              : `python3 - ${shellQuote(encoded)}`;
            return runSshCommand(
              hostAlias,
              remoteCmd,
              PROVIDER_AUTH_PROBE_PY,
              PROVIDER_PROBE_TIMEOUT_MS,
              512_000,
            );
          })();
    if (raw.code !== 0) {
      throw new Error(raw.stderr || "探测 Agent 登录与额度状态失败");
    }
    const line = String(raw.stdout || "")
      .trim()
      .split(/\r?\n/)
      .findLast((item) => item.trim().startsWith("{"));
    if (!line) {
      throw new Error("未返回有效 Agent 登录与额度状态");
    }
    return JSON.parse(line);
  }

  // Chat switches need fresh identity, not a full multi-provider quota scan.
  // Keep the last verification warning for this identity until a quota recheck.
  async function readAgyLogin(hostAlias, profile) {
    const cfg = providerSettings?.("antigravity", hostAlias) || {};
    const preLaunch = hostAlias === LOCAL_HOST ? "" :
      String(cfg.preLaunchCommand || "").trim() || String(hostRuntimeConfig?.(hostAlias)?.preLaunchCommand || "").trim();
    const result = await runProviderProbe(hostAlias, {
      providers: ["antigravity"], agyExe: cfg.executable || "agy", agyProfile: profile, loginOnly: true,
    }, preLaunch);
    const select = agy => profile ? agy?.profiles?.find(p => p.profile === profile) : agy;
    const previous = select(cache.get(`${hostAlias}:providers`)?.value?.antigravity);
    const account = select(result?.antigravity);
    if (account && previous?.verificationRequired &&
        (!previous.email || !account.email || previous.email.toLowerCase() === account.email.toLowerCase())) {
      account.verificationRequired = true;
    }
    return result;
  }

  async function readProviderAuthStatuses(hostAlias, { force = false } = {}) {
    const result = await runCoalesced(`${hostAlias}:providers`, force, async () => {
      const claudeCfg = providerSettings?.("claude", hostAlias) || {};
      const agyCfg = providerSettings?.("antigravity", hostAlias) || {};
      const claudeExe = claudeCfg.executable || "claude";
      const agyExe = agyCfg.executable || "agy";
      const hostPre =
        hostAlias === LOCAL_HOST
          ? ""
          : String(hostRuntimeConfig?.(hostAlias)?.preLaunchCommand || "").trim();
      const claudePre =
        hostAlias === LOCAL_HOST
          ? ""
          : String(claudeCfg.preLaunchCommand || "").trim() || hostPre;
      const agyPre =
        hostAlias === LOCAL_HOST
          ? ""
          : String(agyCfg.preLaunchCommand || "").trim() || hostPre;

      let claudeRaw = null;
      let agyRaw = null;
      if (hostAlias === LOCAL_HOST || claudePre === agyPre) {
        const parsed = await runProviderProbe(
          hostAlias,
          { claudeExe, agyExe, providers: ["claude", "antigravity"] },
          claudePre,
        );
        claudeRaw = parsed.claude || null;
        agyRaw = parsed.antigravity || null;
      } else {
        const [claudeRes, agyRes] = await Promise.all([
          runProviderProbe(
            hostAlias,
            { claudeExe, providers: ["claude"] },
            claudePre,
          ).catch((err) => ({
            claude: {
              installed: false,
              executable: "",
              loggedIn: false,
              email: "",
              authMethod: "",
              subscriptionType: "",
              planTier: "",
              orgName: "",
              loginExpiresAt: "",
              quota: null,
              quotaError: null,
              error: err instanceof Error ? err.message : String(err),
            },
          })),
          runProviderProbe(
            hostAlias,
            { agyExe, providers: ["antigravity"] },
            agyPre,
          ).catch((err) => ({
            antigravity: {
              installed: false,
              executable: "",
              loggedIn: false,
              email: "",
              authMethod: "",
              defaultModel: "",
              useG1Credits: false,
              quota: null,
              quotaError: null,
              error: err instanceof Error ? err.message : String(err),
            },
          })),
        ]);
        claudeRaw = claudeRes?.claude || null;
        agyRaw = agyRes?.antigravity || null;
      }
      if (
        hostAlias === LOCAL_HOST &&
        !agyRaw?.installed &&
        (!agyCfg.executable || agyCfg.executable === "agy" || /gemini/i.test(agyCfg.executable))
      ) {
        const geminiRt = resolveGeminiCliRuntime(process.env, process.platform, {
          configuredExecutable: agyCfg.executable,
        });
        if (geminiRt.flavor === "gemini") {
          const geminiAuth = detectGeminiOrAgyAuth(
            os.homedir(),
            "gemini",
            readLocalAgentApiEnv(),
          );
          agyRaw = {
            installed: true,
            cliFlavor: "gemini",
            executable: geminiRt.displayPath || "",
            loggedIn: geminiAuth.loggedIn,
            email: geminiAuth.email || "",
            authMethod:
              geminiAuth.authMethod || "Gemini CLI (@google/gemini-cli)",
            defaultModel: "auto",
            useG1Credits: false,
            quota: null,
            quotaError: null,
            profiles: [],
            error: null,
          };
        }
      }
      if (
        hostAlias === LOCAL_HOST &&
        !agyRaw?.installed &&
        localAntigravity?.isAvailable?.()
      ) {
        agyRaw = {
          installed: true,
          executable: `desktop://${localAntigravity.address}`,
          loggedIn: true,
          email: "",
          authMethod: "Antigravity Desktop (ConversationService)",
          defaultModel: "flash",
          useG1Credits: false,
          quota: null,
          quotaError: null,
          profiles: [],
          error: null,
        };
      }
      return {
        host: hostAlias,
        local: hostAlias === LOCAL_HOST,
        fetchedAt: new Date().toISOString(),
        claude: normalizeProviderEntry(claudeRaw),
        antigravity: normalizeProviderEntry(agyRaw),
      };
    }, (value) => {
      const hasTransientQuotaError =
        (value?.claude?.loggedIn && !value?.claude?.quota && value?.claude?.quotaError) ||
        (value?.antigravity?.loggedIn && !value?.antigravity?.quota && value?.antigravity?.quotaError);
      return hasTransientQuotaError ? PROVIDER_ERROR_CACHE_TTL_MS : PROVIDER_QUOTA_CACHE_TTL_MS;
    });
    const activeProfile = String(
      hostRuntimeConfig?.(hostAlias)?.defaultAgyProfile || "",
    ).trim();
    if (result?.antigravity) {
      return {
        ...result,
        antigravity: {
          ...result.antigravity,
          activeProfile,
        },
      };
    }
    return result;
  }

  return {
    readSingleQuota,
    readHostQuotas,
    readAgyLogin,
    readProviderAuthStatuses,
  };
}
