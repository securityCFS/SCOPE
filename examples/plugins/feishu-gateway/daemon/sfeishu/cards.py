"""Feishu Interactive Card builders (compatible with card.action.trigger callbacks)."""

from __future__ import annotations

from typing import Any

STATUS_STYLE = {
    "awaiting_approval": ("orange", "待批准"),
    "pending": ("blue", "排队中"),
    "queued_limit": ("yellow", "等待会话配额"),
    "claimed": ("blue", "已认领"),
    "running": ("wathet", "执行中"),
    "completed": ("green", "已完成"),
    "failed": ("red", "执行失败"),
    "cancelled": ("grey", "已取消"),
}


def _truncate(text: str, max_len: int = 2400) -> str:
    s = (text or "").strip()
    if len(s) <= max_len:
        return s
    return s[: max_len - 24].rstrip() + "\n…（内容较长已截断，完整内容见 SCOPE）"


def build_task_card(task: dict[str, Any], quota: dict[str, Any] | None = None) -> dict[str, Any]:
    """Build a Feishu interactive card representing a SCOPE dev task / advisory task."""
    status = str(task.get("status") or "pending")
    template, label = STATUS_STYLE.get(status, ("blue", status))
    kind_label = {
        "advisory": "会议/仓库讨论",
        "dev_task": "开发任务",
        "followup": "会话追问",
    }.get(str(task.get("kind") or ""), "任务")

    title = f"[{label}] {kind_label} · {task.get('id', '')}"
    meta_lines = [
        f"**标题**：{task.get('title') or '(无标题)'}",
        f"**目标**：`{task.get('provider') or 'codex'}` @ `{task.get('host') or '@local'}` · `{task.get('cwd') or '~'}`",
    ]
    if task.get("session_key"):
        meta_lines.append(f"**SCOPE 会话**：`{task['session_key']}`")
    if task.get("feishu_task_url"):
        meta_lines.append(f"**飞书任务**：[在任务中心查看]({task['feishu_task_url']})")
    elif task.get("feishu_task_guid"):
        meta_lines.append(f"**飞书任务 GUID**：`{task['feishu_task_guid']}`")
    if quota:
        meta_lines.append(
            f"**会话配额**：`{quota.get('active', 0)} / {quota.get('max', 0)}`（剩余 `{quota.get('remaining', 0)}`）"
        )
    if task.get("note"):
        meta_lines.append(f"**备注**：{task['note']}")
    if task.get("error"):
        meta_lines.append(f"**错误**：{task['error']}")

    elements: list[dict[str, Any]] = [
        {"tag": "markdown", "content": "\n".join(meta_lines)},
    ]

    if task.get("reply_text"):
        elements.append({"tag": "hr"})
        elements.append({
            "tag": "markdown",
            "content": f"**Agent 回复**\n\n{_truncate(str(task['reply_text']), 2800)}",
        })

    actions: list[dict[str, Any]] = []
    tid = str(task.get("id") or "")
    if status == "awaiting_approval":
        actions.append({
            "tag": "button",
            "text": {"tag": "plain_text", "content": "批准并派发到 SCOPE"},
            "type": "primary",
            "value": {"action": "approve_task", "task_id": tid},
        })
        actions.append({
            "tag": "button",
            "text": {"tag": "plain_text", "content": "取消任务"},
            "type": "danger",
            "value": {"action": "cancel_task", "task_id": tid},
        })
    elif status in ("pending", "queued_limit"):
        actions.append({
            "tag": "button",
            "text": {"tag": "plain_text", "content": "取消排队"},
            "type": "danger",
            "value": {"action": "cancel_task", "task_id": tid},
        })
    elif status in ("claimed", "running") and task.get("session_key"):
        actions.append({
            "tag": "button",
            "text": {"tag": "plain_text", "content": "释放会话配额"},
            "type": "default",
            "value": {"action": "close_session", "task_id": tid},
        })
    elif status == "failed":
        actions.append({
            "tag": "button",
            "text": {"tag": "plain_text", "content": "重试任务"},
            "type": "primary",
            "value": {"action": "approve_task", "task_id": tid},
        })

    if actions:
        elements.append({"tag": "action", "actions": actions})

    elements.append({
        "tag": "note",
        "elements": [
            {
                "tag": "plain_text",
                "content": f"追问请发 /send {tid} <内容> · 查看配额 /sessions · 释放名额 /close {tid}",
            }
        ],
    })

    return {
        "config": {"wide_screen_mode": True, "update_multi": True},
        "header": {
            "template": template,
            "title": {"tag": "plain_text", "content": title},
        },
        "elements": elements,
    }


def build_sessions_card(quota: dict[str, Any], queued_tasks: list[dict[str, Any]]) -> dict[str, Any]:
    active = quota.get("active", 0)
    max_s = quota.get("max", 0)
    sessions = quota.get("sessions") or []
    lines = [f"**当前并发配额**：`{active} / {max_s}`（可用 `{quota.get('remaining', 0)}`）"]
    if sessions:
        lines.append("\n**活跃 Session 列表**")
        for s in sessions[:15]:
            lines.append(
                f"- `{s.get('task_id') or '-'}` · `{s.get('provider')}` @ `{s.get('host')}` "
                f"(`{s.get('status')}`) — {s.get('title') or s.get('session_key')}"
            )
    else:
        lines.append("\n当前无活跃的飞书托管 Session。")

    if queued_tasks:
        lines.append(f"\n**等待队列（{len(queued_tasks)}）**")
        for t in queued_tasks[:8]:
            lines.append(f"- `{t['id']}` [{t['status']}] {t.get('title', '')}")

    return {
        "config": {"wide_screen_mode": True},
        "header": {
            "template": "orange" if active >= max_s else "blue",
            "title": {"tag": "plain_text", "content": f"SCOPE 会话配额 · {active}/{max_s}"},
        },
        "elements": [
            {"tag": "markdown", "content": "\n".join(lines)},
            {
                "tag": "note",
                "elements": [
                    {
                        "tag": "plain_text",
                        "content": "调整上限：/limit <1-50> · 释放占位：/close <task_id> · 追问：/send <task_id> <消息>",
                    }
                ],
            },
        ],
    }


def build_help_card(max_sessions: int, repos: list[str]) -> dict[str, Any]:
    repo_hint = ", ".join(f"`@{r}`" for r in repos) if repos else "（暂未配置预设，默认使用 default_cwd）"
    content = (
        "**常用指令（单聊或群里 @SCOPE 会议助手）**\n"
        "- `/ask [@repo] <问题>` — 围绕代码仓库讨论/出架构决策（不改代码）\n"
        "- `/task [@repo] [provider=codex|claude|antigravity] [host=@local] <需求>` — 创建开发任务并派发到 SCOPE（配额满时自动排队）\n"
        "- `/send <task_id> <追加指令>` — 复用已有 Session 继续追问（**不占用新 Session 配额**）\n"
        "- `/join [9位会议号] [密码]` — 让机器人加入飞书线上会议（不填会议号时自动发现你当前所在会议）并采集实时语音转写\n"
        "- `/transcript [meeting_id]` — 查看最近采集的会议语音转写与会中消息\n"
        "- `/leave [meeting_id]` — 让机器人离开当前会议\n"
        "- `/minutes [meeting_id]` — 将会议语音转写、讨论与任务导出到飞书云文档\n"
        "- `/sessions` — 查看当前活跃 Session 列表与并发配额\n"
        "- `/close <task_id>` — 释放指定任务占用的 Session 配额并唤醒排队任务\n"
        "- `/approve <task_id>` / `/cancel <task_id>` — 批准或取消任务\n"
        "- `/backend <agy|claude|codex> [model]` — 实时切换默认 Agent 后端与模型（单条指令也支持 `provider=agy|claude|codex`）\n"
        "- `/limit <数字>` — 调整最大允许并发 Session 数（当前上限：`{max_s}`）\n"
        "- `/status` — 查看守护进程、WebSocket 与配额状态\n\n"
        f"**可用仓库预设**：{repo_hint}"
    ).replace("{max_s}", str(max_sessions))

    return {
        "config": {"wide_screen_mode": True},
        "header": {
            "template": "indigo",
            "title": {"tag": "plain_text", "content": "SCOPE 会议与开发助手 · 指令说明"},
        },
        "elements": [{"tag": "markdown", "content": content}],
    }
