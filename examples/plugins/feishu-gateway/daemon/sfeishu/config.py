"""Configuration loader for scope-feishud.

Non-secret configuration lives in ~/.config/scope-feishu/config.toml (mode 0600).
Secrets (FEISHU_APP_SECRET) live in ~/.config/scope-feishu/secrets.env (mode 0600).
The loopback Bearer API token lives in ~/.config/scope-feishu/api-token (mode 0600).
"""

from __future__ import annotations

import ipaddress
import os
import secrets
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

DEFAULT_CONFIG_DIR = Path("~/.config/scope-feishu")
DEFAULT_DATA_DIR = Path("~/.local/share/scope-feishu")
DEFAULT_API_BIND = "127.0.0.1:8028"
DEFAULT_APP_ID = ""


def expand_path(raw: str | Path) -> Path:
    return Path(os.path.expanduser(str(raw))).resolve()


def _parse_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        values[key] = value
    return values


def _assert_loopback_bind(bind: str) -> tuple[str, int]:
    if ":" not in bind:
        raise ValueError(f"listen.api must be host:port, got: {bind!r}")
    host, port_s = bind.rsplit(":", 1)
    host = host.strip().strip("[]")
    port = int(port_s)
    if not (1 <= port <= 65535):
        raise ValueError(f"Invalid port: {port}")
    if host != "localhost":
        ip = ipaddress.ip_address(host)
        if not ip.is_loopback:
            raise ValueError(f"listen.api MUST be a loopback address, got: {host}")
    return host, port


@dataclass(frozen=True)
class RepoPreset:
    alias: str
    host: str
    cwd: str
    provider: str = ""
    model: str = ""
    effort: str = ""


@dataclass(frozen=True)
class FeishuConfig:
    app_id: str = DEFAULT_APP_ID
    app_secret: str = ""
    domain: str = "feishu"  # "feishu" or "lark"
    ws_enabled: bool = True
    create_feishu_task: bool = False  # Enable after task:task:write is granted in v1.0.1
    auto_reply_in_meeting: bool = True


@dataclass(frozen=True)
class TrustConfig:
    allowed_open_ids: tuple[str, ...] = ()
    allowed_chat_ids: tuple[str, ...] = ()
    allow_all_tenant_users: bool = False
    require_approval_for_tasks: bool = False
    require_approval_for_advisory: bool = False


@dataclass(frozen=True)
class SessionConfig:
    max_active_sessions: int = 3
    max_queued_tasks: int = 30
    idle_release_minutes: int = 60
    default_host: str = "@local"
    default_provider: str = "antigravity"
    default_cwd: str = "~/projects"
    default_model: str = "gemini-4-hydrogen-medium"
    default_effort: str = "medium"
    task_timeout_minutes: int = 60
    max_prompt_chars: int = 20000
    repos: dict[str, RepoPreset] = field(default_factory=dict)


@dataclass(frozen=True)
class Config:
    config_dir: Path
    data_dir: Path
    api_host: str
    api_port: int
    api_token: str
    feishu: FeishuConfig
    trust: TrustConfig
    sessions: SessionConfig

    @property
    def db_path(self) -> Path:
        return self.data_dir / "state.db"


def _clamp_int(val: Any, default: int, lo: int, hi: int) -> int:
    try:
        n = int(val)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, n))


def ensure_config_dir(config_dir: Path | None = None) -> dict[str, Path]:
    """Initialize config directory with secure permissions (0700 / 0600) if missing."""
    base = expand_path(
        config_dir
        or os.environ.get("SCOPE_FEISHU_CONFIG_DIR")
        or DEFAULT_CONFIG_DIR
    )
    base.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(base, 0o700)
    except OSError:
        pass

    token_path = base / "api-token"
    if not token_path.exists():
        token_path.write_text(secrets.token_urlsafe(32) + "\n", encoding="utf-8")
        try:
            os.chmod(token_path, 0o600)
        except OSError:
            pass

    secrets_path = base / "secrets.env"
    if not secrets_path.exists():
        secrets_path.write_text(
            "# Feishu Open Platform credentials (mode 0600, never commit)\n"
            "FEISHU_APP_SECRET=\n",
            encoding="utf-8",
        )
        try:
            os.chmod(secrets_path, 0o600)
        except OSError:
            pass

    config_path = base / "config.toml"
    if not config_path.exists():
        config_path.write_text(default_config_toml(), encoding="utf-8")
        try:
            os.chmod(config_path, 0o600)
        except OSError:
            pass

    return {
        "config_dir": base,
        "config_path": config_path,
        "secrets_path": secrets_path,
        "token_path": token_path,
    }


def default_config_toml() -> str:
    return f'''# scope-feishu daemon configuration (~/.config/scope-feishu/config.toml, mode 0600)
# Secrets (FEISHU_APP_SECRET) live in ~/.config/scope-feishu/secrets.env, never here.

data_dir = "~/.local/share/scope-feishu"

[listen]
# Local API for CLI and SCOPE external plugin. Strictly loopback only.
api = "{DEFAULT_API_BIND}"

[feishu]
app_id = "{DEFAULT_APP_ID}"
# "feishu" (open.feishu.cn) or "lark" (open.larksuite.com)
domain = "feishu"
# Connect via Feishu WebSocket Long Connection (no public webhook/tunnel needed)
ws_enabled = true
# Sync /task items to Feishu Task v2 (requires task:task:write + task:task:read in v1.0.1)
create_feishu_task = false
# Post concise AI replies back into VC meeting chat when triggered via in-meeting messages
auto_reply_in_meeting = true

[trust]
# Fail-closed by default: add your Feishu open_id(s) here, or set allow_all_tenant_users = true
# (Note: App visibility in Feishu console is already restricted to "部分成员".)
allowed_open_ids = []
allowed_chat_ids = []
allow_all_tenant_users = false
# Set true to require an explicit card button / /approve click before spawning a SCOPE dev task
require_approval_for_tasks = false
require_approval_for_advisory = false

[sessions]
# Hard cap on concurrent active SCOPE sessions spawned by scope-feishu
max_active_sessions = 3
max_queued_tasks = 30
# Auto-release idle sessions after N minutes when another task needs a slot
idle_release_minutes = 60
default_host = "@local"
default_provider = "antigravity"
default_cwd = "~/projects/SCOPE"
default_model = "gemini-4-hydrogen-medium"
default_effort = "medium"
task_timeout_minutes = 60
max_prompt_chars = 20000

# Named repository presets usable via /ask @scope ... or /task @scope ...
[sessions.repos.scope]
host = "@local"
cwd = "~/projects/SCOPE"

[sessions.repos.feishu]
host = "@local"
cwd = "~/projects/scope-feishu"
'''


def load_config(config_dir: Path | None = None) -> Config:
    base = expand_path(
        config_dir
        or os.environ.get("SCOPE_FEISHU_CONFIG_DIR")
        or DEFAULT_CONFIG_DIR
    )
    config_path = base / "config.toml"
    raw: dict[str, Any] = {}
    if config_path.is_file():
        raw = tomllib.loads(config_path.read_text(encoding="utf-8"))

    env_secrets = _parse_env_file(base / "secrets.env")
    app_secret = (
        os.environ.get("FEISHU_APP_SECRET")
        or env_secrets.get("FEISHU_APP_SECRET")
        or ""
    ).strip()

    token_path = base / "api-token"
    api_token = os.environ.get("SCOPE_FEISHU_API_TOKEN", "").strip()
    if not api_token and token_path.is_file():
        api_token = token_path.read_text(encoding="utf-8").strip()

    listen_raw = raw.get("listen") or {}
    api_host, api_port = _assert_loopback_bind(str(listen_raw.get("api") or DEFAULT_API_BIND))

    data_dir = expand_path(raw.get("data_dir") or DEFAULT_DATA_DIR)
    data_dir.mkdir(parents=True, exist_ok=True)

    feishu_raw = raw.get("feishu") or {}
    feishu = FeishuConfig(
        app_id=str(feishu_raw.get("app_id") or DEFAULT_APP_ID).strip(),
        app_secret=app_secret,
        domain=str(feishu_raw.get("domain") or "feishu").strip().lower(),
        ws_enabled=bool(feishu_raw.get("ws_enabled", True)),
        create_feishu_task=bool(feishu_raw.get("create_feishu_task", False)),
        auto_reply_in_meeting=bool(feishu_raw.get("auto_reply_in_meeting", True)),
    )

    trust_raw = raw.get("trust") or {}
    trust = TrustConfig(
        allowed_open_ids=tuple(str(x).strip() for x in (trust_raw.get("allowed_open_ids") or []) if str(x).strip()),
        allowed_chat_ids=tuple(str(x).strip() for x in (trust_raw.get("allowed_chat_ids") or []) if str(x).strip()),
        allow_all_tenant_users=bool(trust_raw.get("allow_all_tenant_users", False)),
        require_approval_for_tasks=bool(trust_raw.get("require_approval_for_tasks", False)),
        require_approval_for_advisory=bool(trust_raw.get("require_approval_for_advisory", False)),
    )

    sess_raw = raw.get("sessions") or {}
    repos: dict[str, RepoPreset] = {}
    for alias, entry in (sess_raw.get("repos") or {}).items():
        if not isinstance(entry, dict):
            continue
        key = str(alias).strip().lower()
        if not key:
            continue
        repos[key] = RepoPreset(
            alias=key,
            host=str(entry.get("host") or sess_raw.get("default_host") or "@local").strip(),
            cwd=str(entry.get("cwd") or sess_raw.get("default_cwd") or "~/projects").strip(),
            provider=str(entry.get("provider") or "").strip(),
            model=str(entry.get("model") or "").strip(),
            effort=str(entry.get("effort") or "").strip(),
        )

    sessions = SessionConfig(
        max_active_sessions=_clamp_int(sess_raw.get("max_active_sessions"), 3, 1, 50),
        max_queued_tasks=_clamp_int(sess_raw.get("max_queued_tasks"), 30, 1, 500),
        idle_release_minutes=_clamp_int(sess_raw.get("idle_release_minutes"), 60, 5, 1440),
        default_host=str(sess_raw.get("default_host") or "@local").strip(),
        default_provider=str(sess_raw.get("default_provider") or "codex").strip().lower(),
        default_cwd=str(sess_raw.get("default_cwd") or "~/projects").strip(),
        default_model=str(sess_raw.get("default_model") or "").strip(),
        default_effort=str(sess_raw.get("default_effort") or "medium").strip(),
        task_timeout_minutes=_clamp_int(sess_raw.get("task_timeout_minutes"), 60, 1, 1440),
        max_prompt_chars=_clamp_int(sess_raw.get("max_prompt_chars"), 20000, 1000, 60000),
        repos=repos,
    )

    return Config(
        config_dir=base,
        data_dir=data_dir,
        api_host=api_host,
        api_port=api_port,
        api_token=api_token,
        feishu=feishu,
        trust=trust,
        sessions=sessions,
    )
