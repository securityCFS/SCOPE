"""Configuration loading for the scope-mail daemon and CLI."""

from __future__ import annotations

import os
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

CONFIG_DIR = Path(os.environ.get("XMAIL_CONFIG_DIR", "~/.config/scope-mail")).expanduser()
CONFIG_PATH = CONFIG_DIR / "config.toml"
SECRETS_PATH = CONFIG_DIR / "secrets.env"
API_TOKEN_PATH = CONFIG_DIR / "api-token"

SECRET_KEYS = ("XMAIL_HOOK_SECRET", "XMAIL_SEND_SECRET", "XMAIL_API_TOKEN")
VALID_RUNNERS = ("scope", "local", "off")
VALID_CHECKS = ("cloudflare-dmarc", "dkim")
VALID_OUTPUTS = ("claude-json", "file", "text")


class ConfigError(ValueError):
    pass


def _split_listen(value: str) -> tuple[str, int]:
    host, _, port = value.rpartition(":")
    if not host or not port.isdigit():
        raise ConfigError(f"invalid listen address: {value!r}")
    return host, int(port)


def _addr_list(values) -> list[str]:
    if not isinstance(values, list):
        raise ConfigError("address lists must be arrays")
    out = []
    for v in values:
        v = str(v).strip().lower()
        if v.count("@") != 1:
            raise ConfigError(f"invalid address: {v!r}")
        out.append(v)
    return out


@dataclass(frozen=True)
class Backend:
    name: str
    command: list[str]
    output: str
    resume: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class Config:
    domain: str
    data_dir: Path
    hook_listen: tuple[str, int]
    api_listen: tuple[str, int]
    smtp_listen: tuple[str, int] | None
    smtp_accounts: dict[str, str]
    smtp_aliases: dict[str, str]
    smtp_external_senders: list[str]
    mailbox_tokens: dict[str, str]
    send_url: str
    hook_public_url: str
    backup_forward: list[str]
    inbound_allowlist: list[str]
    owners: list[str]
    require: list[str]
    runner: str
    agent_addresses: list[str]
    reply_from: str
    reply_name: str
    workdir: Path
    timeout_seconds: int
    max_prompt_chars: int
    backend: str
    backends: dict[str, Backend]
    secrets: dict[str, str]

    @property
    def maildir(self) -> Path:
        return self.data_dir / "Maildir"

    @property
    def db_path(self) -> Path:
        return self.data_dir / "index.sqlite3"

    def secret(self, key: str) -> str:
        value = self.secrets.get(key, "")
        if len(value) < 32:
            raise ConfigError(f"{key} missing or shorter than 32 chars in {SECRETS_PATH}")
        return value


def read_secrets(path: Path = SECRETS_PATH) -> dict[str, str]:
    secrets: dict[str, str] = {}
    if not path.exists():
        return secrets
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        secrets[key.strip()] = value.strip().strip('"').strip("'")
    return secrets


def load(path: Path = CONFIG_PATH, secrets_path: Path = SECRETS_PATH) -> Config:
    if not path.exists():
        raise ConfigError(f"config not found: {path} (run `xmail init`)")
    raw = tomllib.loads(path.read_text())
    return from_dict(raw, read_secrets(secrets_path))


def from_dict(raw: dict, secrets: dict[str, str]) -> Config:
    domain = str(raw.get("domain", "")).strip().lower()
    if not domain or "." not in domain:
        raise ConfigError("`domain` is required")
    listen = raw.get("listen", {})
    smtp_cfg = raw.get("smtp", {})
    worker = raw.get("worker", {})
    trust = raw.get("trust", {})
    agent = raw.get("agent", {})

    require = [str(c) for c in trust.get("require", list(VALID_CHECKS))]
    for check in require:
        if check not in VALID_CHECKS:
            raise ConfigError(f"unknown trust check {check!r}; valid: {VALID_CHECKS}")
    if not require:
        raise ConfigError("trust.require must contain at least one check")

    runner = str(agent.get("runner", "scope"))
    if runner not in VALID_RUNNERS:
        raise ConfigError(f"agent.runner must be one of {VALID_RUNNERS}")

    backends: dict[str, Backend] = {}
    for name, spec in agent.get("backends", {}).items():
        command = spec.get("command")
        if not isinstance(command, list) or not command or not all(isinstance(c, str) for c in command):
            raise ConfigError(f"agent.backends.{name}.command must be a non-empty string array")
        output = str(spec.get("output", "text"))
        if output not in VALID_OUTPUTS:
            raise ConfigError(f"agent.backends.{name}.output must be one of {VALID_OUTPUTS}")
        backends[name] = Backend(name, list(command), output, list(spec.get("resume", [])))
    backend = str(agent.get("backend", "claude"))
    if runner == "local" and backend not in backends:
        raise ConfigError(f"agent.backend {backend!r} has no [agent.backends.{backend}] section")

    reply_from = str(agent.get("reply_from", f"agent@{domain}")).strip().lower()
    if not reply_from.endswith("@" + domain):
        raise ConfigError("agent.reply_from must be an address on `domain`")

    return Config(
        domain=domain,
        data_dir=Path(str(raw.get("data_dir", f"~/mail/{domain}"))).expanduser(),
        hook_listen=_split_listen(str(listen.get("hook", "127.0.0.1:8025"))),
        api_listen=_split_listen(str(listen.get("api", "127.0.0.1:8026"))),
        smtp_listen=_split_listen(str(listen["smtp"])) if str(listen.get("smtp", "")).strip() else None,
        smtp_accounts={
            str(addr).strip().lower(): str(key).strip()
            for addr, key in (smtp_cfg.get("accounts") or {}).items()
            if str(addr).strip() and str(key).strip()
        },
        smtp_aliases={
            str(alias).strip().lower(): str(target).strip().lower()
            for alias, target in (smtp_cfg.get("aliases") or {}).items()
            if str(alias).strip() and str(target).strip()
        },
        smtp_external_senders=_addr_list(smtp_cfg.get("external_senders", [])),
        mailbox_tokens={
            str(addr).strip().lower(): str(key).strip()
            for addr, key in (raw.get("mailbox_tokens") or {}).items()
            if str(addr).strip() and str(key).strip()
        },
        send_url=str(worker.get("send_url", "")).strip(),
        hook_public_url=str(worker.get("hook_public_url", "")).strip(),
        backup_forward=_addr_list(worker.get("backup_forward", [])),
        inbound_allowlist=[str(a).strip().lower() for a in worker.get("inbound_allowlist", []) if str(a).strip()],
        owners=_addr_list(trust.get("owners", [])),
        require=require,
        runner=runner,
        agent_addresses=[str(a).strip().lower() for a in agent.get("addresses", ["agent"])],
        reply_from=reply_from,
        reply_name=str(agent.get("reply_name", "agent")),
        workdir=Path(str(agent.get("workdir", "~/mail-agent/workspace"))).expanduser(),
        timeout_seconds=int(agent.get("timeout_seconds", 1800)),
        max_prompt_chars=int(agent.get("max_prompt_chars", 20000)),
        backend=backend,
        backends=backends,
        secrets=secrets,
    )
