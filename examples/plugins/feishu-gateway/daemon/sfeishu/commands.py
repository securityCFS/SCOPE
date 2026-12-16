"""Core workflow engine, command parser, trust checks, and Feishu event/card orchestration."""

from __future__ import annotations

import json
import logging
import re
import shlex
from typing import Any

from .audio_ingest import AgyAudioAnalyzer
from .cards import build_help_card, build_sessions_card, build_task_card
from .config import Config
from .feishu_api import FeishuAPIError, FeishuClient
from .store import Store, _new_id

log = logging.getLogger("sfeishu.core")

AT_TAG_RE = re.compile(r"<at\b[^>]*>.*?</at>\s*", re.IGNORECASE)
MENTION_KEY_RE = re.compile(r"@_user_\d+\s*")


def strip_feishu_mentions(text: str) -> str:
    cleaned = AT_TAG_RE.sub("", text or "")
    cleaned = MENTION_KEY_RE.sub("", cleaned)
    return cleaned.strip()


def extract_text_content(raw_content: str) -> str:
    if not raw_content:
        return ""
    try:
        parsed = json.loads(raw_content)
        if isinstance(parsed, dict) and "text" in parsed:
            return strip_feishu_mentions(str(parsed["text"]))
        if isinstance(parsed, dict) and "content" in parsed and isinstance(parsed["content"], list):
            parts: list[str] = []
            for row in parsed["content"]:
                if isinstance(row, list):
                    for node in row:
                        if isinstance(node, dict) and node.get("tag") == "text":
                            parts.append(str(node.get("text") or ""))
            return strip_feishu_mentions(" ".join(parts))
    except json.JSONDecodeError:
        pass
    return strip_feishu_mentions(raw_content)


def parse_command_args(raw_body: str) -> tuple[dict[str, str], str]:
    """Parse leading @repo and key=value options before free-form prompt text.

    Example:
      "@scope provider=codex host=@local 修复 PR #8 里的边界问题"
      -> ({'repo': 'scope', 'provider': 'codex', 'host': '@local'}, '修复 PR #8 里的边界问题')
    """
    opts: dict[str, str] = {}
    text = (raw_body or "").strip()
    if not text:
        return opts, ""
    tokens = text.split()
    idx = 0
    while idx < len(tokens):
        tok = tokens[idx]
        if tok.startswith("@") and len(tok) > 1 and "=" not in tok and "repo" not in opts:
            opts["repo"] = tok[1:].lower()
            idx += 1
            continue
        if "=" in tok:
            k, v = tok.split("=", 1)
            k_low = k.lower().strip()
            if k_low in ("host", "provider", "cwd", "model", "effort", "repo") and v:
                opts[k_low] = v.strip()
                idx += 1
                continue
        break
    rest = " ".join(tokens[idx:]).strip()
    return opts, rest


PROVIDER_ALIASES = {
    "agy": "antigravity",
    "antigravity": "antigravity",
    "gemini": "antigravity",
    "claude": "claude",
    "cc": "claude",
    "codex": "codex",
}


def normalize_provider(raw: str) -> str:
    return PROVIDER_ALIASES.get((raw or "").strip().lower(), "")


class FeishuBridgeCore:
    def __init__(self, cfg: Config, store: Store, feishu: FeishuClient, audio: AgyAudioAnalyzer | None = None) -> None:
        self.cfg = cfg
        self.store = store
        self.feishu = feishu
        self.audio = audio or AgyAudioAnalyzer(audio_dir=cfg.data_dir / "audio")
        self.ws_status: dict[str, Any] = {
            "enabled": cfg.feishu.ws_enabled,
            "connected": False,
            "last_event_at": "",
            "last_error": "",
        }

    # ---- Trust & authorization ----

    def is_trusted(self, *, open_id: str = "", chat_id: str = "") -> bool:
        trust = self.cfg.trust
        if trust.allow_all_tenant_users:
            return True
        if open_id and open_id in trust.allowed_open_ids:
            return True
        if chat_id and chat_id in trust.allowed_chat_ids:
            return True
        return False

    # ---- Target resolution ----

    def resolve_target(self, opts: dict[str, str]) -> dict[str, str]:
        sc = self.cfg.sessions
        repo_alias = opts.get("repo", "").lower()
        preset = sc.repos.get(repo_alias) if repo_alias else None

        runtime_provider = normalize_provider(self._kv_get("default_provider"))
        runtime_model = self._kv_get("default_model").strip()

        host = opts.get("host") or (preset.host if preset else sc.default_host)
        cwd = opts.get("cwd") or (preset.cwd if preset else sc.default_cwd)

        explicit_provider = normalize_provider(opts.get("provider") or "")
        preset_provider = normalize_provider(preset.provider) if preset and preset.provider else ""
        default_provider = runtime_provider or normalize_provider(sc.default_provider) or "antigravity"
        provider = explicit_provider or preset_provider or default_provider

        if opts.get("model"):
            model = opts["model"].strip()
        elif explicit_provider and explicit_provider != default_provider:
            model = ""
        elif preset and preset.model:
            model = preset.model
        else:
            model = runtime_model or (sc.default_model if provider == normalize_provider(sc.default_provider) else "")

        effort = opts.get("effort") or (preset.effort if preset and preset.effort else sc.default_effort)
        return {
            "repo_alias": repo_alias if preset else "",
            "host": host,
            "cwd": cwd,
            "provider": provider,
            "model": model,
            "effort": effort,
        }

    # ---- Prompt builder ----

    def build_scoped_prompt(
        self,
        *,
        kind: str,
        user_text: str,
        meeting_id: str = "",
        repo_alias: str = "",
    ) -> str:
        sections: list[str] = []
        if kind == "advisory":
            sections.append(
                "[SCOPE 飞书会议/仓库讨论模式]\n"
                "用户正在飞书会议或聊天中咨询技术决策。请结合当前工作目录中的代码给出清晰、结构化、可直接落地的建议；"
                "除非用户明确要求改代码，否则默认只读调研与方案决策，不要擅自修改文件或推送代码。"
            )
        elif kind == "dev_task":
            sections.append(
                "[SCOPE 飞书开发任务模式]\n"
                "此任务由飞书机器人创建并同步跟踪。请完成需求调研/实现/验证，并在最终回复中给出简洁的结论、改动文件列表与验证结果，便于回传飞书卡片。"
            )
        if repo_alias:
            sections.append(f"目标仓库预设: @{repo_alias}")
        if meeting_id:
            events = self.store.list_meeting_events(meeting_id, limit=25)
            recent_lines = []
            for ev in events:
                if ev["content"]:
                    who = ev["sender_name"] or ev["sender_open_id"] or "参会人"
                    recent_lines.append(f"- [{ev['created_at']}] {who}: {ev['content']}")
            if recent_lines:
                sections.append("最近会议上下文：\n" + "\n".join(recent_lines[-15:]))
        sections.append("用户需求：\n" + user_text.strip())
        full = "\n\n".join(sections)
        return full[: self.cfg.sessions.max_prompt_chars]

    # ---- Task creation with optional Feishu Task v2 sync ----

    def submit_task(
        self,
        *,
        kind: str,
        user_text: str,
        source: str,
        opts: dict[str, str] | None = None,
        chat_id: str = "",
        message_id: str = "",
        meeting_id: str = "",
        requester_open_id: str = "",
        target_session_key: str = "",
        require_approval_override: bool | None = None,
    ) -> dict[str, Any]:
        target = self.resolve_target(opts or {})
        if kind == "followup":
            prompt = user_text.strip()[: self.cfg.sessions.max_prompt_chars]
            require_approval = False
        else:
            prompt = self.build_scoped_prompt(
                kind=kind,
                user_text=user_text,
                meeting_id=meeting_id,
                repo_alias=target["repo_alias"],
            )
            if require_approval_override is not None:
                require_approval = require_approval_override
            elif kind == "dev_task":
                require_approval = self.cfg.trust.require_approval_for_tasks
            else:
                require_approval = self.cfg.trust.require_approval_for_advisory

        quota = self.store.active_session_usage()
        note = ""
        if require_approval:
            initial_status = "awaiting_approval"
            note = "等待批准后派发到 SCOPE"
        elif not target_session_key and quota["active"] >= quota["max"]:
            initial_status = "queued_limit"
            note = f"当前已达最大允许 Session 数量上限（{quota['active']}/{quota['max']}），已自动排队等待空位"
        else:
            initial_status = "pending"

        feishu_task_guid = ""
        feishu_task_url = ""
        if kind == "dev_task" and self.cfg.feishu.create_feishu_task and self.feishu.configured:
            try:
                created = self.feishu.task_create(
                    summary=f"[SCOPE] {user_text.splitlines()[0][:100]}",
                    description=f"目标: {target['provider']} @ {target['host']} ({target['cwd']})\n\n{user_text[:1500]}",
                    assignee_open_id=requester_open_id,
                )
                task_obj = created.get("task") or {}
                feishu_task_guid = str(task_obj.get("guid") or "")
                feishu_task_url = str(task_obj.get("url") or "")
            except FeishuAPIError as exc:
                if exc.is_permission_missing:
                    note = (note + "；" if note else "") + "未开通 task:task:write，跳过飞书任务中心同步（仅在 SCOPE 执行）"
                else:
                    log.warning("Feishu Task v2 create failed: %s", exc)
                    note = (note + "；" if note else "") + f"飞书任务同步失败: {exc}"

        task = self.store.create_task(
            prompt=prompt,
            title=user_text.splitlines()[0][:120],
            kind=kind,
            source=source,
            status=initial_status,
            chat_id=chat_id,
            message_id=message_id,
            meeting_id=meeting_id,
            requester_open_id=requester_open_id,
            repo_alias=target["repo_alias"],
            host=target["host"],
            provider=target["provider"],
            cwd=target["cwd"],
            model=target["model"],
            effort=target["effort"],
            target_session_key=target_session_key,
            feishu_task_guid=feishu_task_guid,
            feishu_task_url=feishu_task_url,
            note=note,
        )
        return task

    # ---- Card / IM / VC notifications ----

    def send_or_update_task_card(self, task: dict[str, Any]) -> None:
        if not self.feishu.configured:
            return
        quota = self.store.active_session_usage()
        card = build_task_card(task, quota)
        try:
            if task.get("reply_message_id"):
                self.feishu.im_patch_card(task["reply_message_id"], card)
            elif task.get("message_id"):
                res = self.feishu.im_reply_card(task["message_id"], card)
                mid = str(res.get("message_id") or "")
                if mid:
                    self.store.update_task_fields(task["id"], reply_message_id=mid)
            elif task.get("chat_id"):
                res = self.feishu.im_send_card(task["chat_id"], card)
                mid = str(res.get("message_id") or "")
                if mid:
                    self.store.update_task_fields(task["id"], reply_message_id=mid)
        except Exception as exc:
            log.warning("Failed to send/update Feishu card for task %s: %s", task.get("id"), exc)

    def notify_task_completed(self, task: dict[str, Any]) -> None:
        self.send_or_update_task_card(task)
        if task.get("feishu_task_guid") and task.get("status") == "completed" and self.feishu.configured:
            try:
                self.feishu.task_complete(task["feishu_task_guid"])
            except Exception as exc:
                log.warning("Failed to mark Feishu task %s complete: %s", task["feishu_task_guid"], exc)
        if (
            task.get("meeting_id")
            and self.cfg.feishu.auto_reply_in_meeting
            and self.feishu.configured
        ):
            summary = (task.get("reply_text") or task.get("error") or "任务已结束").strip()
            prefix = f"[SCOPE · {task['id']}] "
            try:
                self.feishu.vc_bot_send_message(task["meeting_id"], prefix + summary[:1500])
            except Exception as exc:
                log.warning("Failed to post reply into VC meeting %s: %s", task["meeting_id"], exc)

    # ---- Meeting Join, Leave, Activity Polling & Minutes Export ----

    def join_meeting(
        self,
        meeting_no: str = "",
        *,
        password: str = "",
        chat_id: str = "",
        repo: str = "",
        user_open_id: str = "",
    ) -> dict[str, Any]:
        clean_no = "".join(ch for ch in str(meeting_no or "") if ch.isdigit())
        topic = ""
        if not clean_no and user_open_id:
            active = self.feishu.vc_bot_user_active_meeting(user_open_id)
            meetings = active.get("meetings") or []
            if not meetings:
                raise ValueError("未检测到你当前正在进行的飞书会议，请先开会或提供 9 位会议号：/join <9位会议号>")
            first = meetings[0]
            clean_no = "".join(ch for ch in str(first.get("meeting_no") or "") if ch.isdigit())
            topic = str(first.get("meeting_title") or "")
        if len(clean_no) != 9:
            raise ValueError("会议号必须是 9 位数字")
        res = self.feishu.vc_bot_join(clean_no, password=password)
        m_obj = res.get("meeting") if isinstance(res.get("meeting"), dict) else {}
        meeting_id = str(m_obj.get("id") or res.get("meeting_id") or f"no_{clean_no}")
        topic = str(m_obj.get("topic") or topic)
        meeting = self.store.upsert_meeting(
            meeting_id,
            meeting_no=str(m_obj.get("meeting_no") or clean_no),
            topic=topic,
            status="active",
            chat_id=chat_id,
            bound_repo=repo,
        )
        return {"meeting": meeting, "feishu": res}

    def leave_meeting(self, meeting_id: str = "") -> dict[str, Any]:
        meeting = self.store.get_meeting(meeting_id) if meeting_id else None
        if meeting is None:
            active_list = [m for m in self.store.list_meetings(limit=10) if m.get("status") == "active"]
            if not active_list:
                raise ValueError("当前没有进行中的机器人会议")
            meeting = active_list[0]
        mid = meeting["meeting_id"]
        res = self.feishu.vc_bot_leave(mid) if (self.feishu.configured and not mid.startswith("m_")) else {}
        updated = self.store.upsert_meeting(mid, status="ended")
        return {"meeting": updated, "feishu": res}

    # ---- Zero-Doubao Local Audio Meeting Support (Feishu + Tencent Meeting + Zoom) ----

    def start_local_meeting(
        self,
        *,
        topic: str = "线上会议",
        repo: str = "",
        chat_id: str = "",
        meeting_no: str = "",
    ) -> dict[str, Any]:
        mid = _new_id("m")
        meeting = self.store.upsert_meeting(
            mid,
            meeting_no=meeting_no or mid,
            topic=topic or "线上会议",
            status="active",
            chat_id=chat_id,
            bound_repo=repo,
        )
        return {"meeting": meeting}

    def end_local_meeting(self, meeting_id: str) -> dict[str, Any]:
        meeting = self.store.get_meeting(meeting_id)
        if not meeting:
            raise KeyError(f"会议不存在: {meeting_id}")
        updated = self.store.upsert_meeting(meeting["meeting_id"], status="ended")
        return {"meeting": updated}

    def ingest_manual_transcript(
        self,
        meeting_id: str,
        *,
        text: str,
        speaker: str = "参会人",
        event_type: str = "audio.transcript",
    ) -> dict[str, Any]:
        meeting = self.store.get_meeting(meeting_id)
        if not meeting:
            meeting = self.store.upsert_meeting(meeting_id, topic=meeting_id, status="active")
        mid = meeting["meeting_id"]
        self.store.add_meeting_event(
            mid,
            event_id=_new_id("tr"),
            event_type=event_type,
            sender_name=speaker,
            content=text.strip(),
        )
        return {"meeting_id": mid, "added": True}

    def ingest_audio_chunk(
        self,
        meeting_id: str,
        *,
        wav_bytes: bytes,
        seq: int = 1,
        speaker_track: str = "mixed",
        auto_create_tasks: bool = False,
    ) -> dict[str, Any]:
        meeting = self.store.get_meeting(meeting_id)
        if not meeting:
            meeting = self.store.upsert_meeting(meeting_id, topic=meeting_id, status="active")
        mid = meeting["meeting_id"]
        conv_key = f"audio_conv:{mid}"
        conv_id = self._kv_get(conv_key)
        extra_vocab = list(self.cfg.sessions.repos.keys())
        if meeting.get("bound_repo"):
            extra_vocab.append(meeting["bound_repo"])
        if meeting.get("topic"):
            extra_vocab.append(meeting["topic"])

        result = self.audio.analyze_wav(
            meeting_id=mid,
            wav_bytes=wav_bytes,
            seq=seq,
            speaker_track=speaker_track,
            conversation_id=conv_id,
            extra_vocab=extra_vocab,
        )
        if result.get("conversation_id") and result["conversation_id"] != conv_id:
            self._kv_set(conv_key, result["conversation_id"])

        speaker_label = {"local": "我(麦克风)", "remote": "参会人(系统音频)", "mixed": "会议讨论"}.get(
            speaker_track, speaker_track
        )
        transcript = result.get("transcript") or ""
        if transcript:
            self.store.add_meeting_event(
                mid,
                event_id=f"aud:{mid}:{seq}:{speaker_track}",
                event_type="audio.transcript",
                sender_name=speaker_label,
                content=transcript,
                raw={"seq": seq, "track": speaker_track, "duration_seconds": result.get("duration_seconds")},
            )
        for idx, dec in enumerate(result.get("decisions") or []):
            self.store.add_meeting_event(
                mid,
                event_id=f"dec:{mid}:{seq}:{idx}",
                event_type="audio.decision",
                sender_name="决策提炼",
                content=dec,
            )

        created_tasks: list[dict[str, Any]] = []
        for idx, item in enumerate(result.get("action_items") or []):
            title = str(item.get("title") or item.get("prompt") or "").strip()
            prompt = str(item.get("prompt") or title).strip()
            repo = str(item.get("repo") or meeting.get("bound_repo") or "").strip()
            self.store.add_meeting_event(
                mid,
                event_id=f"act:{mid}:{seq}:{idx}",
                event_type="audio.action_item",
                sender_name="行动项",
                content=f"{title}: {prompt}" if prompt != title else title,
                raw=item,
            )
            if auto_create_tasks and prompt:
                task = self.submit_task(
                    kind="dev_task",
                    user_text=prompt,
                    source="audio",
                    opts={"repo": repo} if repo else {},
                    chat_id=meeting.get("chat_id") or "",
                    meeting_id=mid,
                    require_approval_override=True,
                )
                self.send_or_update_task_card(task)
                created_tasks.append(task)

        wake_q = result.get("wake_question") or ""
        if wake_q:
            reuse_sk = meeting.get("session_key") or ""
            task = self.submit_task(
                kind="advisory",
                user_text=wake_q,
                source="audio",
                opts={"repo": meeting["bound_repo"]} if meeting.get("bound_repo") else {},
                chat_id=meeting.get("chat_id") or "",
                meeting_id=mid,
                target_session_key=reuse_sk,
                require_approval_override=False,
            )
            self.send_or_update_task_card(task)
            created_tasks.append(task)

        return {
            "meeting_id": mid,
            "seq": seq,
            "speaker_track": speaker_track,
            "conversation_id": result.get("conversation_id") or "",
            "duration_seconds": result.get("duration_seconds"),
            "transcript": transcript,
            "decisions": result.get("decisions") or [],
            "action_items": result.get("action_items") or [],
            "wake_question": wake_q,
            "created_tasks": created_tasks,
        }

    def decide_from_meeting(
        self,
        meeting_id: str = "",
        *,
        prompt: str = "",
        repo: str = "",
        kind: str = "advisory",
    ) -> dict[str, Any]:
        meeting = self.store.get_meeting(meeting_id) if meeting_id else None
        if meeting is None:
            recent = self.store.list_meetings(limit=1)
            if not recent:
                raise ValueError("暂无会议记录可供分析")
            meeting = recent[0]
        mid = meeting["meeting_id"]
        use_repo = repo or meeting.get("bound_repo") or ""
        default_prompt = (
            "请结合上述最近会议讨论内容与当前代码仓库，给出清晰的技术方案决策、权衡取舍与下一步建议。"
            if kind == "advisory"
            else "请结合上述会议讨论与敲定的决策，拆解并执行对应的开发任务，完成后汇报改动文件与验证结果。"
        )
        task = self.submit_task(
            kind=kind,
            user_text=prompt.strip() or default_prompt,
            source="scope",
            opts={"repo": use_repo} if use_repo else {},
            chat_id=meeting.get("chat_id") or "",
            meeting_id=mid,
            target_session_key=(meeting.get("session_key") or "") if kind == "advisory" else "",
        )
        self.send_or_update_task_card(task)
        return {"task": task, "quota": self.store.active_session_usage()}

    def ingest_meeting_activity_item(self, meeting_id: str, item: dict[str, Any], *, fallback_event_id: str = "") -> int:
        """Ingest transcript_received_items, chat_received_items, and participant items from MeetingActivityItem."""
        added = 0
        m_info = item.get("meeting") or {}
        mid = str(m_info.get("meeting_id") or m_info.get("id") or meeting_id or "")
        if not mid:
            return 0
        self.store.upsert_meeting(
            mid,
            meeting_no=str(m_info.get("meeting_no") or ""),
            topic=str(m_info.get("meeting_title") or m_info.get("topic") or ""),
            status="active",
        )

        for idx, tr in enumerate(item.get("transcript_received_items") or []):
            text = str(tr.get("text") or "").strip()
            if not text:
                continue
            speaker = tr.get("speaker") or {}
            sid = str(tr.get("sentence_id") or f"{fallback_event_id}_tr_{idx}")
            ok = self.store.add_meeting_event(
                mid,
                event_id=f"tr:{sid}",
                event_type="vc.transcript",
                sender_open_id=str(speaker.get("id") or ""),
                sender_name=str(speaker.get("user_name") or ""),
                content=text,
                raw=tr,
            )
            if ok:
                added += 1

        for idx, ch in enumerate(item.get("chat_received_items") or []):
            text = extract_text_content(str(ch.get("content") or ""))
            if not text:
                continue
            op = ch.get("operator") or {}
            chat_mid = str(ch.get("message_id") or f"{fallback_event_id}_ch_{idx}")
            ok = self.store.add_meeting_event(
                mid,
                event_id=f"vcchat:{chat_mid}",
                event_type="vc.chat",
                sender_open_id=str(op.get("id") or ""),
                sender_name=str(op.get("user_name") or ""),
                content=text,
                raw=ch,
            )
            if ok:
                added += 1
                self.handle_text_command(
                    text,
                    source="vc",
                    open_id=str(op.get("id") or ""),
                    meeting_id=mid,
                )

        for idx, p in enumerate(item.get("participant_joined_items") or []):
            op = p.get("operator") or p.get("participant") or {}
            name = str(op.get("user_name") or op.get("id") or "参会人")
            if self.store.add_meeting_event(
                mid,
                event_id=f"join:{fallback_event_id}:{idx}:{op.get('id', '')}",
                event_type="vc.participant_joined",
                sender_open_id=str(op.get("id") or ""),
                sender_name=name,
                content=f"{name} 加入会议",
                raw=p,
            ):
                added += 1
        return added

    def poll_active_meetings(self) -> int:
        """Pull incremental voice transcripts & meeting chat via GET /open-apis/vc/v1/bots/events."""
        if not self.feishu.configured:
            return 0
        total_added = 0
        active_meetings = [m for m in self.store.list_meetings(limit=10) if m.get("status") == "active"]
        for meeting in active_meetings:
            mid = meeting["meeting_id"]
            if not mid or mid.startswith("no_") or mid.startswith("m_"):
                continue
            cursor_key = f"vc_cursor:{mid}"
            page_token = self._kv_get(cursor_key)
            try:
                res = self.feishu.vc_bot_events(mid, page_token=page_token, page_size=50)
            except FeishuAPIError as exc:
                # 1230001 / meeting ended errors -> stop polling ended meeting
                if exc.code in (1230001, 1230002, 1230003) or "ended" in str(exc).lower():
                    self.store.upsert_meeting(mid, status="ended")
                else:
                    log.debug("Poll vc/v1/bots/events failed for %s: %s", mid, exc)
                continue
            for ev in res.get("events") or []:
                ev_id = str(ev.get("event_id") or "")
                payload = ev.get("payload") or {}
                if isinstance(payload, dict):
                    total_added += self.ingest_meeting_activity_item(mid, payload, fallback_event_id=ev_id)
            next_token = str(res.get("page_token") or "")
            if next_token:
                self._kv_set(cursor_key, next_token)
        return total_added

    def _kv_get(self, key: str) -> str:
        with self.store._lock:
            row = self.store._conn.execute("SELECT value FROM kv WHERE key = ?", (key,)).fetchone()
            return str(row["value"]) if row else ""

    def _kv_set(self, key: str, value: str) -> None:
        from .store import utcnow
        with self.store._lock:
            self.store._conn.execute(
                "INSERT INTO kv(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                (key, value, utcnow()),
            )
            self.store._conn.commit()

    def export_meeting_minutes(self, meeting_id: str = "") -> dict[str, Any]:
        meeting = self.store.get_meeting(meeting_id) if meeting_id else None
        if meeting is None:
            recent = self.store.list_meetings(limit=1)
            if not recent:
                raise ValueError("暂无会议记录可导出")
            meeting = recent[0]
        mid = meeting["meeting_id"]
        events = self.store.list_meeting_events(mid, limit=100)
        tasks = [t for t in self.store.list_tasks(limit=50) if t.get("meeting_id") == mid]
        title = f"SCOPE 会议纪要 - {meeting.get('topic') or meeting.get('meeting_no') or mid}"
        lines = [
            f"会议 ID: {mid} | 会议号: {meeting.get('meeting_no') or '-'} | 状态: {meeting.get('status')}",
            f"开始时间: {meeting.get('started_at')} | 结束时间: {meeting.get('ended_at') or '进行中'}",
        ]
        if meeting.get("recording_url"):
            lines.append(f"录制链接: {meeting['recording_url']}")
        lines.append("=== 会议讨论与事件时间线 ===")
        for ev in events:
            who = ev.get("sender_name") or ev.get("sender_open_id") or ev.get("event_type")
            body = ev.get("content") or ev.get("event_type")
            lines.append(f"[{ev['created_at']}] {who}: {body}")
        if tasks:
            lines.append("=== 会议创建的 SCOPE 任务与决策 ===")
            for t in tasks:
                lines.append(f"- [{t['status']}] {t['id']} ({t['provider']}@{t['host']}): {t['title']}")
                if t.get("reply_text"):
                    lines.append(f"  结论摘要: {t['reply_text'][:400]}")
        doc = self.feishu.docx_create_minutes(title, lines)
        if doc.get("url"):
            self.store.upsert_meeting(mid, doc_url=doc["url"])
        return {"meeting_id": mid, "document": doc}

    # ---- Command Dispatcher (shared by IM messages & in-meeting IMs) ----

    def handle_text_command(
        self,
        raw_text: str,
        *,
        source: str,
        open_id: str = "",
        chat_id: str = "",
        message_id: str = "",
        meeting_id: str = "",
    ) -> dict[str, Any]:
        text = strip_feishu_mentions(raw_text)
        if not text:
            return {"handled": False, "reason": "empty"}

        if not self.is_trusted(open_id=open_id, chat_id=chat_id):
            log.warning("Untrusted command from open_id=%s chat_id=%s source=%s", open_id, chat_id, source)
            notice = (
                f"当前账号未在白名单中，已拒绝创建 SCOPE 任务。\n"
                f"请将你的 open_id `{open_id or 'unknown'}` 加入 your-scope-host 的 "
                f"`~/.config/scope-feishu/config.toml` -> `[trust].allowed_open_ids`（或开启 `allow_all_tenant_users = true`）。"
            )
            self._reply_plain(notice, source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
            return {"handled": True, "trusted": False}

        # Parse slash command (default in IM DM: treat plain non-slash text as /ask)
        cmd = ""
        rest = text
        if text.startswith("/"):
            parts = text.split(None, 1)
            cmd = parts[0].lower()
            rest = parts[1].strip() if len(parts) > 1 else ""
        elif source == "vc":
            # In meeting chat, only trigger on explicit /commands or "@scope" prefix to avoid spam!
            lower = text.lower()
            if lower.startswith(("scope ", "scope:", "scope：")):
                cmd = "/ask"
                rest = text[6:].strip()
            else:
                return {"handled": False, "reason": "vc_non_command_logged"}
        else:
            cmd = "/ask"

        if cmd in ("/help", "/h"):
            if source == "im" and self.feishu.configured:
                card = build_help_card(
                    self.store.get_max_active_sessions(),
                    sorted(self.cfg.sessions.repos.keys()),
                )
                self._reply_card(card, message_id=message_id, chat_id=chat_id)
            else:
                self._reply_plain(
                    "指令: /ask [@repo] <问题> | /task [@repo] <需求> | /send <task_id> <追加> | /sessions | /close <task_id> | /limit <N> | /minutes",
                    source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id,
                )
            return {"handled": True, "command": "/help"}

        if cmd in ("/sessions", "/status"):
            quota = self.store.active_session_usage()
            queued = self.store.list_tasks(status="pending,queued_limit,awaiting_approval", limit=20)
            if source == "im" and self.feishu.configured:
                self._reply_card(build_sessions_card(quota, queued), message_id=message_id, chat_id=chat_id)
            else:
                self._reply_plain(
                    f"SCOPE 会话配额: {quota['active']}/{quota['max']}（排队 {len(queued)}，WS={'已连接' if self.ws_status['connected'] else '未连接'}）",
                    source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id,
                )
            return {"handled": True, "command": cmd, "quota": quota}

        if cmd == "/limit":
            try:
                new_limit = int(rest.strip())
                applied = self.store.set_max_active_sessions(new_limit)
                msg = f"已更新最大允许并发 Session 上限为 `{applied}`（如有排队任务将自动尝试派发）。"
            except ValueError:
                msg = f"用法：`/limit <1-50>`（当前上限：`{self.store.get_max_active_sessions()}`）"
            self._reply_plain(msg, source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
            return {"handled": True, "command": "/limit"}

        if cmd == "/backend":
            parts = rest.split()
            if not parts:
                cur = self.resolve_target({})
                msg = (
                    f"当前默认后端：`{cur['provider']}` · 模型：`{cur['model'] or '(默认)'}` · 强度：`{cur['effort']}`\n"
                    "切换示例：`/backend agy gemini-4-hydrogen-medium` · `/backend claude` · `/backend codex`"
                )
            else:
                new_p = normalize_provider(parts[0])
                if not new_p:
                    msg = "不支持的后端，请使用 `agy`（antigravity）、`claude` 或 `codex`。"
                else:
                    new_m = parts[1].strip() if len(parts) > 1 else (
                        "gemini-4-hydrogen-medium" if new_p == "antigravity" else ""
                    )
                    self._kv_set("default_provider", new_p)
                    self._kv_set("default_model", new_m)
                    msg = f"已切换默认后端为 `{new_p}`，模型：`{new_m or '(跟随后端默认)'}`（立即生效）。"
            self._reply_plain(msg, source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
            return {"handled": True, "command": "/backend"}

        if cmd == "/close":
            target_id = rest.strip().split()[0] if rest.strip() else ""
            if not target_id:
                self._reply_plain("用法：`/close <task_id 或 session_key>`", source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
                return {"handled": True, "command": "/close"}
            closed = self.store.close_session(target_id)
            quota = self.store.active_session_usage()
            msg = (
                f"已释放 `{target_id}` 的会话配额。当前活跃配额：`{quota['active']}/{quota['max']}`。"
                if closed
                else f"未找到对应的活跃会话：`{target_id}`。"
            )
            self._reply_plain(msg, source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
            return {"handled": True, "command": "/close", "closed": bool(closed)}

        if cmd == "/approve":
            tid = rest.strip().split()[0] if rest.strip() else ""
            try:
                task = self.store.approve_task(tid) if tid else None
                if task:
                    self.send_or_update_task_card(task)
                    return {"handled": True, "command": "/approve", "task": task}
                msg = f"未找到任务：`{tid}`"
            except ValueError as exc:
                msg = str(exc)
            self._reply_plain(msg, source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
            return {"handled": True, "command": "/approve"}

        if cmd == "/cancel":
            tid = rest.strip().split()[0] if rest.strip() else ""
            task = self.store.cancel_task(tid) if tid else None
            if task:
                self.send_or_update_task_card(task)
            else:
                self._reply_plain(f"未找到任务：`{tid}`", source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
            return {"handled": True, "command": "/cancel"}

        if cmd == "/join":
            # Support spaced meeting numbers copy-pasted from Feishu, e.g. "/join 880 983 599 [password]"
            m_join = re.match(r"^\s*([\d][\d\s-]{7,15}\d)(?:\s+(\S+))?\s*$", rest)
            if m_join:
                meeting_no = m_join.group(1)
                password = m_join.group(2) or ""
            else:
                parts = rest.split()
                meeting_no = parts[0] if parts else ""
                password = parts[1] if len(parts) > 1 else ""
            try:
                joined = self.join_meeting(meeting_no, password=password, chat_id=chat_id, user_open_id=open_id)
                m = joined["meeting"]
                self._reply_plain(
                    f"已加入会议 `{m.get('meeting_no') or meeting_no}`（meeting_id: `{m['meeting_id']}`）。\n"
                    f"已自动开启会中实时语音转写与消息采集；会中或单聊发送 `/ask`、`/task`、`/transcript`、`/minutes`、`/leave` 即可联动 SCOPE。",
                    source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id,
                )
            except FeishuAPIError as exc:
                if exc.code == 121027:
                    msg = (
                        "飞书官方入会接口被拦截（code=121027）：飞书要求主持人开启「AI 总结（豆包付费功能）」才允许官方 Bot 入会。\n"
                        "无需开通豆包！请直接在本机运行零豆包采集脚本（同时支持飞书会议与腾讯会议）：\n"
                        "`python meeting_capture.py --ssh your-scope-host --topic 会议名称 --repo scope`"
                    )
                else:
                    msg = f"加入会议失败：{exc}"
                self._reply_plain(msg, source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
            except Exception as exc:
                self._reply_plain(f"加入会议失败：{exc}", source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
            return {"handled": True, "command": "/join"}

        if cmd == "/leave":
            target_mid = rest.strip() or meeting_id
            try:
                left = self.leave_meeting(target_mid)
                self._reply_plain(
                    f"机器人已离开会议 `{left['meeting']['meeting_id']}`（可用 `/minutes` 导出本次会议纪要）。",
                    source=source, message_id=message_id, chat_id=chat_id, meeting_id="",
                )
            except Exception as exc:
                self._reply_plain(f"离开会议失败：{exc}", source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
            return {"handled": True, "command": "/leave"}

        if cmd == "/transcript":
            target_mid = rest.strip() or meeting_id
            meeting = self.store.get_meeting(target_mid) if target_mid else (self.store.list_meetings(limit=1) or [None])[0]
            if not meeting:
                self._reply_plain("暂无会议记录。", source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
                return {"handled": True, "command": "/transcript"}
            events = self.store.list_meeting_events(meeting["meeting_id"], limit=20)
            lines = [f"会议 `{meeting.get('meeting_no') or meeting['meeting_id']}` 最近记录（共 {len(events)} 条）："]
            for ev in events[-15:]:
                who = ev.get("sender_name") or ev.get("sender_open_id") or ev.get("event_type")
                lines.append(f"- [{ev['created_at'][11:19]}] {who}: {ev.get('content', '')}")
            self._reply_plain("\n".join(lines), source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
            return {"handled": True, "command": "/transcript"}

        if cmd == "/minutes":
            target_mid = rest.strip() or meeting_id
            try:
                res = self.export_meeting_minutes(target_mid)
                doc = res["document"]
                self._reply_plain(
                    f"会议纪要已生成：{doc.get('title')}\n链接：{doc.get('url') or doc.get('document_id')}",
                    source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id,
                )
            except Exception as exc:
                self._reply_plain(f"生成会议纪要失败：{exc}", source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
            return {"handled": True, "command": "/minutes"}

        if cmd == "/send":
            parts = rest.split(None, 1)
            if len(parts) < 2:
                self._reply_plain("用法：`/send <task_id> <追加消息>`", source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
                return {"handled": True, "command": "/send"}
            ref_id, followup_msg = parts[0].strip(), parts[1].strip()
            prev = self.store.get_task(ref_id)
            target_sk = (prev.get("session_key") or prev.get("target_session_key")) if prev else ""
            if not target_sk:
                self._reply_plain(f"任务 `{ref_id}` 尚未绑定 SCOPE Session，无法追问。", source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
                return {"handled": True, "command": "/send"}
            task = self.submit_task(
                kind="followup",
                user_text=followup_msg,
                source=source,
                opts={"host": prev["host"], "provider": prev["provider"], "cwd": prev["cwd"]},
                chat_id=chat_id,
                message_id=message_id,
                meeting_id=meeting_id or prev.get("meeting_id", ""),
                requester_open_id=open_id,
                target_session_key=target_sk,
            )
            self.send_or_update_task_card(task)
            return {"handled": True, "command": "/send", "task": task}

        if cmd in ("/ask", "/task"):
            opts, prompt_body = parse_command_args(rest)
            if not prompt_body:
                self._reply_plain(
                    f"用法：`{cmd} [@repo] [provider=codex|claude|antigravity] <内容>`",
                    source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id,
                )
                return {"handled": True, "command": cmd}
            # For meeting /ask, reuse the meeting's existing advisory session if present!
            reuse_sk = ""
            if cmd == "/ask" and meeting_id:
                m = self.store.get_meeting(meeting_id)
                if m and m.get("session_key"):
                    reuse_sk = m["session_key"]
            task = self.submit_task(
                kind="advisory" if cmd == "/ask" else "dev_task",
                user_text=prompt_body,
                source=source,
                opts=opts,
                chat_id=chat_id,
                message_id=message_id,
                meeting_id=meeting_id,
                requester_open_id=open_id,
                target_session_key=reuse_sk,
            )
            if source == "im":
                self.send_or_update_task_card(task)
            elif source == "vc" and meeting_id:
                quota = self.store.active_session_usage()
                status_hint = "（配额满，已排队）" if task["status"] == "queued_limit" else "（已派发 SCOPE）"
                self._reply_plain(
                    f"[SCOPE] 已受理 {task['id']} {status_hint}，配额 {quota['active']}/{quota['max']}",
                    source="vc", meeting_id=meeting_id,
                )
            return {"handled": True, "command": cmd, "task": task}

        self._reply_plain(f"未知指令 `{cmd}`，发送 `/help` 查看支持的指令。", source=source, message_id=message_id, chat_id=chat_id, meeting_id=meeting_id)
        return {"handled": True, "command": "unknown"}

    # ---- Card callback handler (<3s ACK) ----

    def handle_card_action(self, value: dict[str, Any], *, open_id: str = "") -> dict[str, Any]:
        if not self.is_trusted(open_id=open_id):
            return {"toast": {"type": "error", "content": "无权限操作该任务卡片"}}
        action = str(value.get("action") or "")
        task_id = str(value.get("task_id") or "")
        if action == "approve_task":
            try:
                task = self.store.approve_task(task_id)
                if not task:
                    return {"toast": {"type": "warning", "content": f"任务 {task_id} 不存在"}}
                return {
                    "toast": {"type": "success", "content": f"已批准任务 {task_id}，等待 SCOPE 认领"},
                    "card": build_task_card(task, self.store.active_session_usage()),
                }
            except ValueError as exc:
                return {"toast": {"type": "warning", "content": str(exc)}}
        if action == "cancel_task":
            task = self.store.cancel_task(task_id, reason="通过飞书卡片取消")
            if not task:
                return {"toast": {"type": "warning", "content": f"任务 {task_id} 不存在"}}
            return {
                "toast": {"type": "info", "content": f"已取消任务 {task_id}"},
                "card": build_task_card(task, self.store.active_session_usage()),
            }
        if action == "close_session":
            closed = self.store.close_session(task_id)
            task = self.store.get_task(task_id)
            quota = self.store.active_session_usage()
            return {
                "toast": {
                    "type": "success" if closed else "warning",
                    "content": f"已释放配额（当前 {quota['active']}/{quota['max']}）" if closed else "未找到活跃会话",
                },
                **({"card": build_task_card(task, quota)} if task else {}),
            }
        return {"toast": {"type": "info", "content": "未知卡片动作"}}

    # ---- VC event ingestion (all 9 v1.0.0 events!) ----

    def ingest_vc_event(self, event_type: str, event_id: str, event: dict[str, Any]) -> dict[str, Any]:
        if not self.store.mark_event_seen(event_id, event_type):
            return {"duplicate": True}
        if event_type == "vc.bot.meeting_activity_v1":
            m = event.get("meeting") or {}
            mid = str(m.get("meeting_id") or m.get("id") or event.get("meeting_id") or "")
            count = self.ingest_meeting_activity_item(mid, event, fallback_event_id=event_id)
            return {"handled": True, "event_type": event_type, "meeting_id": mid, "items": count}
        meeting = event.get("meeting") or {}
        meeting_id = str(meeting.get("id") or meeting.get("meeting_id") or event.get("meeting_id") or "")
        meeting_no = str(meeting.get("meeting_no") or event.get("meeting_no") or "")
        topic = str(meeting.get("topic") or meeting.get("meeting_title") or "")
        host_user = (meeting.get("host_user") or {}).get("id") or {}
        host_open_id = str(host_user.get("open_id") or "")
        operator = (event.get("operator") or {}).get("id") or {}
        sender_open_id = str(operator.get("open_id") or "")
        sender_name = str((event.get("operator") or {}).get("name") or "")
        recording_url = str(event.get("url") or "")

        if meeting_id:
            status = "ended" if event_type in ("vc.meeting.meeting_ended_v1", "vc.bot.meeting_ended_v1") else "active"
            self.store.upsert_meeting(
                meeting_id,
                meeting_no=meeting_no,
                topic=topic,
                status=status,
                host_open_id=host_open_id,
                recording_url=recording_url,
            )

        content = ""
        if event_type == "vc.meeting.send_meeting_im_v1":
            msg = event.get("message") or {}
            content = extract_text_content(str(msg.get("content") or ""))
            sender = (msg.get("sender") or {}).get("id") or {}
            sender_open_id = str(sender.get("open_id") or sender_open_id)
        elif event_type == "vc.meeting.recording_ready_v1":
            content = f"录制已就绪: {recording_url}"
        elif event_type in ("vc.bot.meeting_started_v1", "vc.meeting.meeting_started_v1"):
            content = f"会议开始: {topic or meeting_no or meeting_id}"
        elif event_type == "vc.meeting.meeting_ended_v1":
            content = "会议已结束"
        else:
            content = event_type

        if meeting_id:
            self.store.add_meeting_event(
                meeting_id,
                event_id=event_id,
                event_type=event_type,
                sender_open_id=sender_open_id,
                sender_name=sender_name,
                content=content,
                raw=event,
            )

        if event_type == "vc.meeting.send_meeting_im_v1" and content and meeting_id:
            return self.handle_text_command(
                content,
                source="vc",
                open_id=sender_open_id,
                meeting_id=meeting_id,
            )
        return {"handled": True, "event_type": event_type, "meeting_id": meeting_id}

    def ingest_im_message_event(self, event_id: str, event: dict[str, Any]) -> dict[str, Any]:
        if not self.store.mark_event_seen(event_id, "im.message.receive_v1"):
            return {"duplicate": True}
        sender = event.get("sender") or {}
        if sender.get("sender_type") == "app":
            return {"ignored": "bot_self_message"}
        open_id = str((sender.get("sender_id") or {}).get("open_id") or "")
        msg = event.get("message") or {}
        message_id = str(msg.get("message_id") or "")
        chat_id = str(msg.get("chat_id") or "")
        msg_type = str(msg.get("message_type") or "")
        if msg_type not in ("text", "post"):
            return {"ignored": f"unsupported_msg_type:{msg_type}"}
        text = extract_text_content(str(msg.get("content") or ""))
        return self.handle_text_command(
            text,
            source="im",
            open_id=open_id,
            chat_id=chat_id,
            message_id=message_id,
        )

    # ---- Helpers ----

    def _reply_card(self, card: dict[str, Any], *, message_id: str = "", chat_id: str = "") -> None:
        if not self.feishu.configured:
            return
        try:
            if message_id:
                self.feishu.im_reply_card(message_id, card)
            elif chat_id:
                self.feishu.im_send_card(chat_id, card)
        except Exception as exc:
            log.warning("Failed to send card reply: %s", exc)

    def _reply_plain(
        self,
        text: str,
        *,
        source: str,
        message_id: str = "",
        chat_id: str = "",
        meeting_id: str = "",
    ) -> None:
        if not self.feishu.configured:
            return
        try:
            if source == "vc" and meeting_id:
                self.feishu.vc_bot_send_message(meeting_id, text)
            elif message_id:
                self.feishu.im_reply_text(message_id, text)
            elif chat_id:
                self.feishu.im_send_text(chat_id, text)
        except Exception as exc:
            log.warning("Failed to send text reply: %s", exc)
