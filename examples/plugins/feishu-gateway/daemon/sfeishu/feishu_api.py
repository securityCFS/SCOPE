"""Feishu Open Platform REST API client with cached tenant_access_token."""

from __future__ import annotations

import json
import logging
import threading
import time
from typing import Any

import httpx

from .config import FeishuConfig

log = logging.getLogger("sfeishu.api")

DOMAIN_BASE = {
    "feishu": "https://open.feishu.cn",
    "lark": "https://open.larksuite.com",
}


class FeishuAPIError(RuntimeError):
    def __init__(self, message: str, *, code: int = 0, status_code: int = 0) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code

    @property
    def is_permission_missing(self) -> bool:
        return self.code in (99991672, 99991679, 99991668)


class FeishuClient:
    def __init__(self, cfg: FeishuConfig, *, timeout: float = 15.0) -> None:
        self.cfg = cfg
        self.base_url = DOMAIN_BASE.get(cfg.domain, DOMAIN_BASE["feishu"])
        self._http = httpx.Client(base_url=self.base_url, timeout=timeout)
        self._lock = threading.Lock()
        self._token = ""
        self._token_expires_at = 0.0

    def close(self) -> None:
        self._http.close()

    @property
    def configured(self) -> bool:
        return bool(self.cfg.app_id and self.cfg.app_secret)

    def _get_tenant_token(self, force_refresh: bool = False) -> str:
        if not self.configured:
            raise FeishuAPIError("未配置 FEISHU_APP_SECRET（请写入 ~/.config/scope-feishu/secrets.env）")
        with self._lock:
            now = time.monotonic()
            if not force_refresh and self._token and now < self._token_expires_at - 120:
                return self._token
            resp = self._http.post(
                "/open-apis/auth/v3/tenant_access_token/internal",
                json={"app_id": self.cfg.app_id, "app_secret": self.cfg.app_secret},
            )
            data = resp.json()
            if resp.status_code != 200 or data.get("code") != 0:
                raise FeishuAPIError(
                    f"获取 tenant_access_token 失败: {data.get('msg') or resp.text}",
                    code=int(data.get("code") or 0),
                    status_code=resp.status_code,
                )
            self._token = str(data["tenant_access_token"])
            expire = int(data.get("expire") or 7200)
            self._token_expires_at = now + max(300, expire)
            return self._token

    def request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        token = self._get_tenant_token()
        for attempt in range(2):
            resp = self._http.request(
                method,
                path,
                params=params,
                json=json_body,
                headers={"Authorization": f"Bearer {token}"},
            )
            try:
                data = resp.json()
            except ValueError as exc:
                raise FeishuAPIError(
                    f"飞书接口返回非 JSON ({resp.status_code}): {resp.text[:300]}",
                    status_code=resp.status_code,
                ) from exc
            code = int(data.get("code") or 0)
            if code in (99991663, 99991664) and attempt == 0:
                token = self._get_tenant_token(force_refresh=True)
                continue
            if resp.status_code >= 400 or code != 0:
                raise FeishuAPIError(
                    f"Feishu API {method} {path} failed (code={code}): {data.get('msg') or resp.text[:300]}",
                    code=code,
                    status_code=resp.status_code,
                )
            return data.get("data") or {}
        raise FeishuAPIError(f"Feishu API {method} {path} failed after token refresh")

    # ---- VC Meeting Bot APIs (v1.0.0 scopes already granted!) ----

    def vc_bot_join(self, meeting_no: str, *, password: str = "") -> dict[str, Any]:
        clean_no = "".join(ch for ch in str(meeting_no) if ch.isdigit())
        if len(clean_no) != 9:
            raise ValueError("飞书会议号必须是 9 位数字")
        payload: dict[str, Any] = {
            "join_type": 1,
            "join_identify": {"meeting_no": clean_no},
        }
        if password:
            payload["password"] = str(password).strip()
        return self.request("POST", "/open-apis/vc/v1/bots/join", json_body=payload)

    def vc_bot_leave(self, meeting_id: str) -> dict[str, Any]:
        return self.request(
            "POST",
            "/open-apis/vc/v1/bots/leave",
            json_body={"meeting_id": str(meeting_id)},
        )

    def vc_bot_send_message(self, meeting_id: str, text: str) -> dict[str, Any]:
        return self.request(
            "POST",
            "/open-apis/vc/v1/bots/message",
            json_body={
                "meeting_id": str(meeting_id),
                "msg_type": "text",
                "content": json.dumps({"text": text[:2000]}, ensure_ascii=False),
            },
        )

    def vc_bot_events(
        self,
        meeting_id: str,
        *,
        page_token: str = "",
        page_size: int = 50,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {
            "meeting_id": str(meeting_id),
            "page_size": max(1, min(100, int(page_size))),
            "user_id_type": "open_id",
        }
        if page_token:
            params["page_token"] = page_token
        return self.request("GET", "/open-apis/vc/v1/bots/events", params=params)

    def vc_bot_user_active_meeting(self, user_open_id: str) -> dict[str, Any]:
        return self.request(
            "GET",
            "/open-apis/vc/v1/bots/user_active_meeting",
            params={"user_id": str(user_open_id), "user_id_type": "open_id"},
        )

    # ---- IM Messaging & Interactive Cards (v1.0.0 scopes already granted!) ----

    def im_send_text(self, receive_id: str, text: str, *, receive_id_type: str = "chat_id") -> dict[str, Any]:
        return self.request(
            "POST",
            "/open-apis/im/v1/messages",
            params={"receive_id_type": receive_id_type},
            json_body={
                "receive_id": receive_id,
                "msg_type": "text",
                "content": json.dumps({"text": text[:4000]}, ensure_ascii=False),
            },
        )

    def im_send_card(self, receive_id: str, card: dict[str, Any], *, receive_id_type: str = "chat_id") -> dict[str, Any]:
        return self.request(
            "POST",
            "/open-apis/im/v1/messages",
            params={"receive_id_type": receive_id_type},
            json_body={
                "receive_id": receive_id,
                "msg_type": "interactive",
                "content": json.dumps(card, ensure_ascii=False),
            },
        )

    def im_reply_card(self, message_id: str, card: dict[str, Any]) -> dict[str, Any]:
        return self.request(
            "POST",
            f"/open-apis/im/v1/messages/{message_id}/reply",
            json_body={
                "msg_type": "interactive",
                "content": json.dumps(card, ensure_ascii=False),
            },
        )

    def im_reply_text(self, message_id: str, text: str) -> dict[str, Any]:
        return self.request(
            "POST",
            f"/open-apis/im/v1/messages/{message_id}/reply",
            json_body={
                "msg_type": "text",
                "content": json.dumps({"text": text[:4000]}, ensure_ascii=False),
            },
        )

    def im_patch_card(self, message_id: str, card: dict[str, Any]) -> dict[str, Any]:
        return self.request(
            "PATCH",
            f"/open-apis/im/v1/messages/{message_id}",
            json_body={"content": json.dumps(card, ensure_ascii=False)},
        )

    # ---- Feishu Task v2 (requires task:task:write + task:task:read in v1.0.1) ----

    def task_create(
        self,
        *,
        summary: str,
        description: str = "",
        assignee_open_id: str = "",
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "summary": summary[:250],
            "description": description[:2000],
        }
        if assignee_open_id:
            body["members"] = [{"id": assignee_open_id, "type": "user", "role": "assignee"}]
        return self.request(
            "POST",
            "/open-apis/task/v2/tasks",
            params={"user_id_type": "open_id"},
            json_body=body,
        )

    def task_complete(self, task_guid: str) -> dict[str, Any]:
        return self.request(
            "PATCH",
            f"/open-apis/task/v2/tasks/{task_guid}",
            json_body={
                "task": {"completed_at": str(int(time.time() * 1000))},
                "update_fields": ["completed_at"],
            },
        )

    # ---- Feishu Cloud Docs v1 (docx:document already granted in v1.0.0!) ----

    def docx_create_minutes(self, title: str, markdown_lines: list[str]) -> dict[str, Any]:
        created = self.request(
            "POST",
            "/open-apis/docx/v1/documents",
            json_body={"title": title[:200]},
        )
        doc = created.get("document") or {}
        doc_id = str(doc.get("document_id") or "")
        if doc_id and markdown_lines:
            # Append text paragraph blocks (max 50 blocks per request)
            blocks = [
                {
                    "block_type": 2,
                    "text": {"elements": [{"text_run": {"content": line[:1800]}}]},
                }
                for line in markdown_lines[:45]
                if line.strip()
            ]
            if blocks:
                self.request(
                    "POST",
                    f"/open-apis/docx/v1/documents/{doc_id}/blocks/{doc_id}/children",
                    json_body={"children": blocks, "index": -1},
                )
        url = f"https://feishu.cn/docx/{doc_id}" if doc_id else ""
        return {"document_id": doc_id, "url": url, "title": title}
