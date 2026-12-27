"""Bounded, read-only AGY transcript & subagent workflow reader. Never launches or resumes an agent."""
import base64
from datetime import datetime
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time

try:
    import fcntl
except ImportError:
    fcntl = None

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

MAX_BYTES = 2_000_000
MAX_ROWS = 100
MAX_TEXT = 30_000
MAX_WORKFLOW_STEPS = 160
SAFE_SID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$")
CREATED_SUBAGENT_RE = re.compile(r'Created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})"')
SENDER_RE = re.compile(r'sender=([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})')
SYS_MSG_RE = re.compile(
    r"<SYSTEM_MESSAGE>\s*\[Message\]\s+"
    r"(?:timestamp=(\S+)\s+)?"
    r"sender=([^\s]+)\s+"
    r"(?:priority=(\S+)\s+)?"
    r"content=([\s\S]*?)(?:\s*</SYSTEM_MESSAGE>\s*)?$"
)
TIMESTAMP_LINE_RE = re.compile(r"^(Created At|Completed At):\s*(\S+)\s*$")
COMMAND_TOOLS = {"run_command", "command_status", "send_command_input"}
PATH_ARG_KEYS = {"Path", "AbsolutePath", "TargetFile", "file_path", "path", "DirectoryPath", "SearchPath"}
SYSTEM_SENDERS = {"system", "user", "assistant", "coordinator", "model"}


def _clean_arg(value):
    if not isinstance(value, str):
        return str(value) if value is not None else ""
    text = value.strip()
    if len(text) >= 2 and text.startswith('"') and text.endswith('"'):
        try:
            decoded = json.loads(text)
            if isinstance(decoded, str):
                return decoded.strip()
        except ValueError:
            pass
        return text[1:-1].strip()
    return text


def _clean_arg_value(value):
    if isinstance(value, str):
        text = value.strip()
        if len(text) >= 2 and text.startswith('"') and text.endswith('"'):
            try:
                decoded = json.loads(text)
                if isinstance(decoded, str):
                    return decoded
            except ValueError:
                return text[1:-1]
        return value
    if isinstance(value, list):
        return [_clean_arg_value(item) for item in value]
    if isinstance(value, dict):
        return {k: _clean_arg_value(v) for k, v in value.items()}
    return value


def _clean_args_dict(args):
    if not isinstance(args, dict):
        return {}
    return {str(k): _clean_arg_value(v) for k, v in args.items()}


def _clip_text(value, limit):
    if len(value) <= limit:
        return value, False
    omitted = len(value) - limit
    return value[:limit] + f"\n\n… [已截断 {omitted} 个字符]", True


def _short_path(raw):
    norm = str(raw).replace("\\", "/").rstrip("/")
    parts = [p for p in norm.split("/") if p]
    if len(parts) >= 2:
        return f"{parts[-2]}/{parts[-1]}"
    return parts[-1] if parts else str(raw)


def _summarize_tool_args(name, args):
    if not isinstance(args, dict):
        return ""
    if name == "invoke_subagent":
        role = _clean_arg(args.get("Role"))
        tname = _clean_arg(args.get("TypeName"))
        if role and tname:
            return f"{role} ({tname})"[:90]
        return (role or tname)[:90]
    if name == "swarm":
        action = _clean_arg(args.get("action"))
        wname = _clean_arg(args.get("name"))
        return f"{action} {wname}".strip()[:90]
    if name == "update_steps":
        steps = args.get("steps")
        if isinstance(steps, list) and steps:
            active = next((s.get("title") for s in steps if isinstance(s, dict) and s.get("status") == "in_progress"), "")
            return (f"{active} ({len(steps)} 步)" if active else f"{len(steps)} 个步骤")[:90]
    for key in (
        "toolSummary", "focus", "Path", "AbsolutePath", "TargetFile", "file_path", "path",
        "CommandLine", "command", "Query", "query", "SearchPath", "DirectoryPath",
        "Url", "url", "Recipient", "Role", "name", "action", "Action", "Prompt", "brief", "Message", "description",
    ):
        val = args.get(key)
        if isinstance(val, str) and val.strip():
            line = val.strip().splitlines()[0].strip()
            if key in PATH_ARG_KEYS and ("/" in line or "\\" in line):
                return _short_path(line)[:90]
            return line[:90]
    return ""


def _parse_iso_ms(raw):
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
        return int(dt.timestamp() * 1000)
    except ValueError:
        return None


def _clean_generic_output(raw):
    if not isinstance(raw, str):
        return "", None
    lines = raw.splitlines()
    idx = 0
    created_ms = None
    completed_ms = None
    while idx < len(lines) and idx < 8:
        m = TIMESTAMP_LINE_RE.match(lines[idx].strip())
        if not m:
            break
        label, ts_val = m.group(1), m.group(2)
        parsed = _parse_iso_ms(ts_val)
        if label == "Created At" and created_ms is None:
            created_ms = parsed
        elif label == "Completed At" and completed_ms is None:
            completed_ms = parsed
        idx += 1
    duration_ms = None
    if created_ms is not None and completed_ms is not None and completed_ms >= created_ms:
        duration_ms = completed_ms - created_ms
    cleaned = "\n".join(lines[idx:]).strip()
    return (cleaned if cleaned else raw.strip()), duration_ms


def _format_duration_short(ms):
    if ms is None or ms <= 0:
        return ""
    if ms < 1000:
        return f"{ms}ms"
    return f"{ms / 1000:.1f}s"


def _first_meaningful_line(text, limit=110):
    for ln in str(text or "").splitlines():
        stripped = ln.strip().lstrip("#*- ").strip()
        if stripped:
            return stripped[:limit]
    return ""


def _parse_system_message(raw):
    if not isinstance(raw, str) or "<SYSTEM_MESSAGE>" not in raw:
        return None
    m = SYS_MSG_RE.search(raw)
    if not m:
        return None
    return {
        "timestamp": (m.group(1) or "").strip(),
        "sender": (m.group(2) or "").strip(),
        "priority": (m.group(3) or "").strip(),
        "content": (m.group(4) or "").strip(),
    }


def _strip_user_envelope(content):
    if content.startswith("<USER_REQUEST>\n"):
        end = content.rfind("\n</USER_REQUEST>")
        if end >= 0:
            return content[len("<USER_REQUEST>\n"):end]
    return content


def _build_tool_calls_title(tool_items):
    if not tool_items:
        return "工具调用"
    if len(tool_items) == 1:
        item = tool_items[0]
        if item.get("summary"):
            return f"工具调用 · {item['name']} ({item['summary']})"[:140]
        return f"工具调用 · {item['name']}"[:140]
    counts = []
    seen = {}
    for item in tool_items:
        name = item["name"]
        if name in seen:
            counts[seen[name]][1] += 1
        else:
            seen[name] = len(counts)
            counts.append([name, 1])
    parts = [f"{n} ×{c}" if c > 1 else n for n, c in counts[:3]]
    if len(counts) > 3:
        parts.append(f"+{len(counts) - 3}")
    return f"工具调用 · {len(tool_items)} 项 ({', '.join(parts)})"[:140]


def _format_structured_tool_call(call):
    if not isinstance(call, dict):
        return None
    name = str(call.get("name") or call.get("tool_name") or "tool")[:80]
    raw_args = call.get("args") or call.get("arguments") or {}
    clean_args = _clean_args_dict(raw_args)
    summary = _summarize_tool_args(name, clean_args)
    command = ""
    if name in COMMAND_TOOLS:
        command = str(clean_args.get("CommandLine") or clean_args.get("command") or "")[:4000]
    try:
        args_str = json.dumps(clean_args, ensure_ascii=False, indent=2) if clean_args else ""
    except (TypeError, ValueError):
        args_str = str(clean_args)
    args_clipped, _ = _clip_text(args_str, 3000)
    entry = {
        "name": name,
        "summary": summary,
        "argsText": args_clipped,
    }
    if command:
        entry["command"] = command
    return entry, clean_args


def message_items(row, state=None):
    kind = row.get("type")
    content = row.get("content") if isinstance(row.get("content"), str) else ""
    base = {"id": str(row.get("step_index", "")), "createdAt": row.get("created_at"), "status": row.get("status")}
    tool_truncated = False
    thinking_truncated = False
    if state is None:
        state = {"pending_tools": [], "subagent_by_id": {}, "pending_spawns": [], "current_task": "", "turn_index": 0}

    if kind == "USER_INPUT" and row.get("source") == "USER_EXPLICIT":
        stripped = _strip_user_envelope(content)
        state["pending_tools"].clear()
        first_ln = _first_meaningful_line(stripped, 90)
        if first_ln:
            state["current_task"] = first_ln
            state["turn_index"] += 1
        item = {**base, "role": "user", "text": stripped[:MAX_TEXT], "truncated": len(stripped) > MAX_TEXT or bool(row.get("truncated_fields"))}
        return [item] if item["text"] else []

    if kind == "PLANNER_RESPONSE":
        item = {**base, "role": "assistant", "text": content[:MAX_TEXT]}
        thinking = row.get("thinking")
        if isinstance(thinking, str) and thinking.strip():
            t_clean = thinking.strip()
            item["thinking"] = t_clean[:MAX_TEXT]
            thinking_truncated = len(t_clean) > MAX_TEXT
        calls = row.get("tool_calls")
        extra_items = []
        if isinstance(calls, list) and calls:
            activity = json.dumps(calls, ensure_ascii=False)
            item["activity"] = activity[:MAX_TEXT]
            tool_truncated = len(activity) > MAX_TEXT
            structured = []
            for call in calls[:40]:
                formatted = _format_structured_tool_call(call)
                if not formatted:
                    continue
                s_item, clean_args = formatted
                structured.append(s_item)
                state["pending_tools"].append((s_item["name"], s_item["summary"]))
                cname = s_item["name"]
                if cname == "invoke_subagent":
                    state["pending_spawns"].append({
                        "role": _clean_arg(clean_args.get("Role"))[:120] or "子代理",
                        "typeName": _clean_arg(clean_args.get("TypeName"))[:60] or "subagent",
                        "promptPreview": _clean_arg(clean_args.get("Prompt"))[:480],
                    })
                elif cname == "swarm" and _clean_arg(clean_args.get("action")) == "add":
                    state["pending_spawns"].append({
                        "role": (_clean_arg(clean_args.get("name")) or "worker")[:120],
                        "typeName": "swarm",
                        "promptPreview": _clean_arg(clean_args.get("brief"))[:480],
                    })
                elif cname == "send_message":
                    recipient = _clean_arg(clean_args.get("Recipient"))[:120]
                    msg_body = _clean_arg(clean_args.get("Message"))
                    if recipient or msg_body:
                        matched = state["subagent_by_id"].get(recipient)
                        extra_items.append({
                            **base,
                            "id": f"{base['id']}-msg-{len(extra_items)}",
                            "role": "agent_interaction",
                            "direction": "outbound",
                            "interactionKind": "message",
                            "peerId": recipient,
                            "peerName": (matched.get("role") if matched else "") or recipient,
                            "subagentId": recipient if matched else "",
                            "summary": _first_meaningful_line(msg_body),
                            "text": msg_body[:MAX_TEXT],
                            "truncated": len(msg_body) > MAX_TEXT,
                        })
            if structured:
                item["toolCalls"] = structured
            item["title"] = _build_tool_calls_title(structured)
        item["truncated"] = tool_truncated or thinking_truncated or len(content) > MAX_TEXT or bool(row.get("truncated_fields"))
        out = []
        if item.get("text") or item.get("activity") or item.get("thinking"):
            out.append(item)
        out.extend(extra_items)
        return out

    if kind == "GENERIC":
        created_ids = [m.group(1) for m in CREATED_SUBAGENT_RE.finditer(content)] if content else []
        paired = state["pending_tools"].pop(0) if state["pending_tools"] else None
        if created_ids:
            spawned = []
            for cid in created_ids:
                meta = state["pending_spawns"].pop(0) if state["pending_spawns"] else {}
                matched = state["subagent_by_id"].get(cid)
                sub_entry = dict(matched) if matched else {
                    "id": cid,
                    "agentId": cid,
                    "childId": cid,
                    "role": meta.get("role") or f"子代理 {cid[:8]}",
                    "typeName": meta.get("typeName") or "subagent",
                    "background": True,
                    "status": "completed",
                    "lastAction": "已完成",
                    "hasWorkflow": True,
                }
                if meta.get("promptPreview") and not sub_entry.get("promptPreview"):
                    sub_entry["promptPreview"] = meta["promptPreview"]
                if state["current_task"] and not sub_entry.get("taskTitle"):
                    sub_entry["taskTitle"] = state["current_task"]
                spawned.append(sub_entry)
            return [{
                **base,
                "role": "subagent_group",
                "text": "",
                "taskTitle": state["current_task"],
                "turnIndex": state["turn_index"],
                "subagents": spawned,
                "truncated": False,
            }]
        raw_text = content or str(row.get("error") or "")
        cleaned_text, duration_ms = _clean_generic_output(raw_text)
        is_err = row.get("status") == "ERROR"
        dur_suffix = f" · {_format_duration_short(duration_ms)}" if duration_ms else ""
        if paired:
            tname, tsum = paired
            prefix = "执行错误" if is_err else "工具结果"
            title = f"{prefix} · {tname}" + (f" ({tsum})" if tsum else "") + dur_suffix
        else:
            title = ("执行错误" if is_err else "工具记录") + dur_suffix
        item = {
            **base,
            "role": "activity",
            "title": title[:160],
            "text": cleaned_text[:MAX_TEXT],
            "truncated": len(cleaned_text) > MAX_TEXT or bool(row.get("truncated_fields")),
        }
        return [item] if item["text"] else []

    if kind == "ERROR_MESSAGE":
        err_text = (content or str(row.get("error") or ""))[:MAX_TEXT]
        item = {
            **base,
            "role": "activity",
            "title": "执行错误",
            "text": err_text,
            "truncated": len(content) > MAX_TEXT or bool(row.get("truncated_fields")),
        }
        return [item] if item["text"] else []

    if kind == "SYSTEM_MESSAGE":
        parsed = _parse_system_message(content)
        if not parsed or not parsed["content"]:
            return []
        sender = parsed["sender"]
        body = parsed["content"]
        if "/task-" in sender:
            task_label = sender.split("/")[-1]
            return [{
                **base,
                "role": "agent_interaction",
                "direction": "inbound",
                "interactionKind": "notification",
                "peerId": sender[:120],
                "peerName": f"后台任务 · {task_label}"[:120],
                "subagentId": "",
                "status": "completed",
                "summary": _first_meaningful_line(body),
                "text": body[:MAX_TEXT],
                "truncated": len(body) > MAX_TEXT or bool(row.get("truncated_fields")),
            }]
        if sender.lower() in SYSTEM_SENDERS:
            return [{
                **base,
                "role": "agent_interaction",
                "direction": "inbound",
                "interactionKind": "notification",
                "peerId": sender[:120],
                "peerName": "系统通知",
                "subagentId": "",
                "status": "completed",
                "summary": _first_meaningful_line(body),
                "text": body[:MAX_TEXT],
                "truncated": len(body) > MAX_TEXT or bool(row.get("truncated_fields")),
            }]
        if SAFE_SID_RE.fullmatch(sender):
            matched = state["subagent_by_id"].get(sender)
            root_dir = state.get("root")
            has_child_dir = bool(
                root_dir is not None
                and (root_dir / sender / ".system_generated/logs").is_dir()
            )
            if matched or has_child_dir:
                return [{
                    **base,
                    "role": "agent_interaction",
                    "direction": "inbound",
                    "interactionKind": "handback",
                    "peerId": sender,
                    "peerName": (matched.get("role") if matched else "") or f"子代理 {sender[:8]}",
                    "subagentId": sender,
                    "status": (matched.get("status") if matched else "completed") or "completed",
                    "summary": _first_meaningful_line(body),
                    "text": body[:MAX_TEXT],
                    "truncated": len(body) > MAX_TEXT or bool(row.get("truncated_fields")),
                }]
            return [{
                **base,
                "role": "agent_interaction",
                "direction": "inbound",
                "interactionKind": "notification",
                "peerId": sender[:120],
                "peerName": f"系统消息 · {sender[:24]}",
                "subagentId": "",
                "status": "completed",
                "summary": _first_meaningful_line(body),
                "text": body[:MAX_TEXT],
                "truncated": len(body) > MAX_TEXT or bool(row.get("truncated_fields")),
            }]
        return []

    return []


def message(row):
    items = message_items(row)
    return items[0] if items else None


def _read_tail_rows(filename, max_bytes):
    rows = []
    with filename.open("rb") as handle:
        size = os.fstat(handle.fileno()).st_size
        start = max(0, size - max_bytes)
        handle.seek(start)
        data = handle.read(max_bytes)
    if start > 0:
        nl = data.find(b"\n")
        if nl >= 0:
            data = data[nl + 1:]
    for line in data.splitlines():
        try:
            value = json.loads(line)
            if isinstance(value, dict):
                rows.append(value)
        except (ValueError, UnicodeError):
            continue
    return rows


def _db_subagents(agy_base, parent_sid):
    if agy_base is None or not parent_sid:
        return []
    db_file = agy_base / "conversation_summaries.db"
    if not db_file.is_file():
        return []
    conn = None
    try:
        conn = sqlite3.connect(db_file.resolve().as_uri() + "?mode=ro", uri=True, timeout=1.5)
        cols = {row[1] for row in conn.execute("PRAGMA table_info(conversation_summaries)")}
        owner_cols = [c for c in ("parent_conversation_id", "spawner_conversation_id") if c in cols]
        if not owner_cols:
            return []
        select_cols = ["conversation_id"]
        for opt in ("title", "preview", "agent_name", "nesting_depth", "last_modified_time", "killed"):
            if opt in cols:
                select_cols.append(opt)
        order_col = "last_modified_time ASC" if "last_modified_time" in cols else "rowid ASC"
        where_sql = " OR ".join(f"{col} = ?" for col in owner_cols)
        rows = conn.execute(
            f"SELECT {','.join(select_cols)} FROM conversation_summaries WHERE {where_sql} ORDER BY {order_col}",
            tuple(parent_sid for _ in owner_cols),
        ).fetchall()
        out = []
        for row in rows:
            item = dict(zip(select_cols, row))
            cid = str(item.get("conversation_id") or "").strip()
            if cid and SAFE_SID_RE.fullmatch(cid) and cid != parent_sid:
                out.append(item)
        return out
    except sqlite3.Error:
        return []
    finally:
        if conn is not None:
            conn.close()


def _peek_child_prompt(child_file):
    try:
        with child_file.open("rb") as h:
            head = h.read(16_384).decode("utf-8", errors="replace")
        for line in head.splitlines()[:8]:
            if not line.strip():
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if not isinstance(row, dict):
                continue
            content = row.get("content") if isinstance(row.get("content"), str) else ""
            if row.get("type") == "SYSTEM_MESSAGE":
                parsed = _parse_system_message(content)
                if parsed and parsed.get("content"):
                    return parsed["content"]
            elif row.get("type") == "USER_INPUT" and content.strip():
                return _strip_user_envelope(content).strip()
    except OSError:
        pass
    return ""


def extract_subagents(root, filename, agy_base=None, parent_sid=""):
    pending_meta = []
    ordered_ids = []
    records = {}
    completed_ids = set()
    killed_ids = set()
    current_task = ""
    db_rows = _db_subagents(agy_base, parent_sid)
    db_by_id = {row["conversation_id"]: row for row in db_rows}
    for db_row in db_rows:
        cid = db_row["conversation_id"]
        if cid not in records:
            ordered_ids.append(cid)
        if db_row.get("killed"):
            killed_ids.add(cid)
        title = str(db_row.get("title") or "").strip()
        preview = str(db_row.get("preview") or "").strip()
        agent_name = str(db_row.get("agent_name") or "").strip()[:60]
        depth = db_row.get("nesting_depth")
        records[cid] = {
            "id": cid,
            "agentId": cid,
            "childId": cid,
            "role": (title or _first_meaningful_line(preview, 120) or "")[:120],
            "typeName": agent_name or "subagent",
            "background": True,
            "status": "stopped" if db_row.get("killed") else "working",
            "lastAction": "已停止" if db_row.get("killed") else "运行中",
            "updatedAt": _parse_iso_ms(db_row.get("last_modified_time")),
            "hasWorkflow": True,
            **({"spawnDepth": int(depth)} if isinstance(depth, int) and depth > 0 else {}),
        }

    for row in _read_tail_rows(filename, 1_024_000):
        kind = row.get("type")
        if kind == "USER_INPUT" and row.get("source") == "USER_EXPLICIT" and isinstance(row.get("content"), str):
            stripped = _strip_user_envelope(row["content"])
            first_ln = _first_meaningful_line(stripped, 90)
            if first_ln:
                current_task = first_ln
        elif kind == "PLANNER_RESPONSE":
            for call in row.get("tool_calls") or []:
                if not isinstance(call, dict):
                    continue
                name = call.get("name") or call.get("tool_name")
                args = call.get("args") or call.get("arguments") or {}
                if not isinstance(args, dict):
                    continue
                if name == "invoke_subagent":
                    pending_meta.append({
                        "role": _clean_arg(args.get("Role"))[:120] or "子代理",
                        "typeName": _clean_arg(args.get("TypeName"))[:60] or "subagent",
                        "promptPreview": _clean_arg(args.get("Prompt"))[:480],
                        "taskTitle": current_task,
                    })
                elif name == "swarm" and _clean_arg(args.get("action")) == "add":
                    base = _clean_arg(args.get("name")) or "worker"
                    pending_meta.append({
                        "role": base[:120],
                        "typeName": "swarm",
                        "promptPreview": _clean_arg(args.get("brief"))[:480],
                        "taskTitle": current_task,
                    })
                elif name == "manage_subagents":
                    action = _clean_arg(args.get("Action"))
                    if action == "kill_all":
                        killed_ids.update(ordered_ids)
                    elif action == "kill":
                        ids = args.get("ConversationIds") or []
                        if isinstance(ids, str):
                            try:
                                ids = json.loads(ids)
                            except ValueError:
                                ids = []
                        for cid in ids if isinstance(ids, list) else []:
                            killed_ids.add(str(cid))
        elif kind == "GENERIC" and isinstance(row.get("content"), str):
            for match in CREATED_SUBAGENT_RE.finditer(row["content"]):
                cid = match.group(1)
                meta = pending_meta.pop(0) if pending_meta else {
                    "role": f"子代理 {cid[:8]}",
                    "typeName": "subagent",
                    "promptPreview": "",
                    "taskTitle": current_task,
                }
                if cid not in records:
                    ordered_ids.append(cid)
                existing = records.get(cid) or {}
                db_meta = db_by_id.get(cid) or {}
                depth = existing.get("spawnDepth")
                if depth is None and isinstance(db_meta.get("nesting_depth"), int) and db_meta["nesting_depth"] > 0:
                    depth = db_meta["nesting_depth"]
                records[cid] = {
                    **existing,
                    "id": cid,
                    "agentId": cid,
                    "childId": cid,
                    "role": meta["role"] or existing.get("role") or f"子代理 {cid[:8]}",
                    "typeName": meta["typeName"] or existing.get("typeName") or "subagent",
                    "background": True,
                    "status": existing.get("status") or "working",
                    "lastAction": existing.get("lastAction") or "运行中",
                    "updatedAt": existing.get("updatedAt"),
                    "hasWorkflow": True,
                    **({"spawnDepth": depth} if depth is not None else {}),
                    **({"promptPreview": meta["promptPreview"]} if meta.get("promptPreview") else {}),
                    **({"taskTitle": meta["taskTitle"]} if meta.get("taskTitle") else {}),
                }
        elif kind == "SYSTEM_MESSAGE" and isinstance(row.get("content"), str):
            match = SENDER_RE.search(row["content"])
            if match:
                completed_ids.add(match.group(1))

    now_ts = time.time()
    result = []
    for cid in ordered_ids[-60:]:
        item = records[cid]
        child_dir = root / cid / ".system_generated/logs"
        child_file = next(
            (p for p in (child_dir / "transcript_full.jsonl", child_dir / "transcript.jsonl") if p.is_file()),
            None,
        )
        if child_file is not None and root in child_file.resolve().parents:
            try:
                st = child_file.stat()
                item["updatedAt"] = int(st.st_mtime * 1000)
                item["sizeBytes"] = st.st_size
                if not item.get("role") or not item.get("promptPreview"):
                    child_prompt = _peek_child_prompt(child_file)
                    if child_prompt:
                        if not item.get("role"):
                            item["role"] = _first_meaningful_line(child_prompt, 120)
                        if not item.get("promptPreview"):
                            item["promptPreview"] = child_prompt[:480]
                tail = _read_tail_rows(child_file, 32_768)
                last_action = ""
                model = ""
                for crow in tail:
                    if not model and isinstance(crow.get("model"), str) and crow["model"].strip():
                        model = crow["model"].strip()[:80]
                    for call in crow.get("tool_calls") or []:
                        if isinstance(call, dict) and (call.get("name") or call.get("tool_name")):
                            tname = str(call.get("name") or call.get("tool_name"))[:80]
                            tsum = _summarize_tool_args(tname, _clean_args_dict(call.get("args") or call.get("arguments") or {}))
                            last_action = f"{tname} · {tsum}"[:96] if tsum else tname
                if model:
                    item["model"] = model
                last_row = tail[-1] if tail else {}
                if cid in killed_ids:
                    item["status"] = "stopped"
                elif last_row.get("type") == "ERROR_MESSAGE" or last_row.get("status") == "ERROR":
                    item["status"] = "failed"
                elif (
                    last_row.get("type") == "PLANNER_RESPONSE"
                    and last_row.get("status") == "DONE"
                    and not (last_row.get("tool_calls") or [])
                ):
                    item["status"] = "completed"
                elif cid in completed_ids:
                    item["status"] = "completed"
                elif now_ts - st.st_mtime < 600:
                    item["status"] = "working"
                else:
                    item["status"] = "completed"
                if last_action:
                    item["lastAction"] = last_action
                elif item["status"] == "completed":
                    item["lastAction"] = "已完成"
            except OSError:
                pass
        elif cid in killed_ids:
            item["status"] = "stopped"
        elif cid in completed_ids:
            item["status"] = "completed"
            item["lastAction"] = "已完成"
        if not item.get("role"):
            item["role"] = f"子代理 {cid[:8]}"
        result.append(item)
    return result, len(ordered_ids)


def _scope_agy_lock_active(sid):
    if fcntl is None or not sid:
        return False
    lock_file = Path.home() / ".local/state/scope/antigravity-sessions" / f"{sid}.lock"
    if not lock_file.is_file():
        return False
    try:
        with lock_file.open("r") as handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            else:
                fcntl.flock(handle, fcntl.LOCK_UN)
                return False
    except OSError:
        return False


def detect_scope_agy_run(sid):
    if os.name == "nt" or not sid:
        return None
    best = None
    runs_dir = Path.home() / ".local/state/scope/runs"
    if runs_dir.is_dir():
        try:
            children = list(runs_dir.iterdir())
        except OSError:
            children = []
        for rd in children:
            status_file = rd / "status.json"
            try:
                with status_file.open("rb") as h:
                    raw = h.read(512)
                if b'"running"' not in raw:
                    continue
                st_stat = status_file.stat()
                st = json.loads(raw.decode("utf-8", errors="replace"))
            except (OSError, ValueError):
                continue
            if not isinstance(st, dict) or st.get("status") != "running":
                continue
            try:
                pid = int(st.get("pid") or 0)
            except (TypeError, ValueError):
                continue
            if pid <= 0:
                continue
            try:
                os.kill(pid, 0)
            except OSError:
                continue
            cfg = {}
            cfg_file = rd / "claude-config.json"
            if cfg_file.is_file():
                try:
                    loaded_cfg = json.loads(cfg_file.read_text(encoding="utf-8", errors="replace"))
                    if isinstance(loaded_cfg, dict):
                        cfg = loaded_cfg
                except (OSError, ValueError):
                    pass
            provider = str(cfg.get("provider") or "").strip().lower()
            exe_name = Path(str(cfg.get("executable") or "")).name.lower()
            if provider != "antigravity" and "agy" not in exe_name and "antigravity" not in exe_name:
                continue
            ist = {}
            ij_mtime = 0.0
            ij_file = rd / "interactive.json"
            if ij_file.is_file():
                try:
                    ij_mtime = ij_file.stat().st_mtime
                    loaded_ist = json.loads(ij_file.read_text(encoding="utf-8", errors="replace"))
                    if isinstance(loaded_ist, dict):
                        ist = loaded_ist
                except (OSError, ValueError):
                    pass
            run_sid = str(ist.get("sessionId") or cfg.get("resumeSessionId") or "").strip()
            if run_sid != sid:
                continue
            raw_status = str(ist.get("status") or "").strip()
            if raw_status in ("completed", "failed", "stopped"):
                continue
            perms = ist.get("permissions")
            waiting_perms = len(perms) if isinstance(perms, list) else 0
            run_status = "waiting_permission" if waiting_perms > 0 and raw_status in ("", "running", "launching") else (
                raw_status if raw_status in ("launching", "running", "waiting_permission", "stopping", "finishing") else "running"
            )
            subs = ist.get("subagents")
            active_subs = (
                sum(1 for item in subs if isinstance(item, dict) and item.get("status") == "working")
                if isinstance(subs, list)
                else 0
            )
            started_at_raw = st.get("startedAt")
            started_at_ms = int(started_at_raw * 1000) if isinstance(started_at_raw, (int, float)) and started_at_raw > 0 else None
            updated_ms = int(max(ij_mtime, st_stat.st_mtime) * 1000)
            entry = {
                "active": True,
                "runId": rd.name,
                "status": run_status,
                "pid": pid,
                "updatedAt": updated_ms,
                "waitingPermissions": waiting_perms,
                "activeSubagents": active_subs,
            }
            if started_at_ms is not None:
                entry["startedAt"] = started_at_ms
            if best is None or entry["updatedAt"] >= best.get("updatedAt", 0):
                best = entry
    if best is not None:
        return best
    if _scope_agy_lock_active(sid):
        return {
            "active": True,
            "status": "running",
            "updatedAt": int(time.time() * 1000),
            "waitingPermissions": 0,
            "activeSubagents": 0,
        }
    return None


def _read_proc_cmdline(pid):
    try:
        raw = Path(f"/proc/{pid}/cmdline").read_bytes()
        return [part for part in raw.decode("utf-8", errors="replace").split("\0") if part]
    except OSError:
        return []


def _read_proc_ppid(pid):
    try:
        txt = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
        rparen = txt.rfind(")")
        if rparen < 0:
            return 0
        fields = txt[rparen + 2:].split()
        return int(fields[1]) if len(fields) > 1 else 0
    except (OSError, ValueError):
        return 0


def _desktop_agy_base():
    override = os.environ.get("SCOPE_ANTIGRAVITY_APP_DATA_DIR", "").strip()
    if override:
        return Path(override).resolve()
    return (Path.home() / ".gemini/antigravity").resolve()


def _has_transcript(base, sid):
    logs = base / "brain" / sid / ".system_generated/logs"
    return (logs / "transcript_full.jsonl").is_file() or (logs / "transcript.jsonl").is_file()


def _resolve_agy_base(profile, sid):
    if isinstance(profile, str):
        p = profile.strip()
        if p and re.fullmatch(r"[a-zA-Z0-9._-]{1,64}", p) and p not in (".", ".."):
            return (Path.home() / ".agy-profiles" / p / ".gemini/antigravity-cli").resolve()
    cli_base = (Path.home() / ".gemini/antigravity-cli").resolve()
    desktop_base = _desktop_agy_base()
    candidates = []
    for base in (desktop_base, cli_base):
        if base not in candidates:
            candidates.append(base)
    profiles_dir = Path.home() / ".agy-profiles"
    if profiles_dir.is_dir():
        try:
            for child in sorted(profiles_dir.iterdir(), key=lambda item: item.name):
                if not child.is_dir() or child.name.startswith("."):
                    continue
                candidate = (child / ".gemini/antigravity-cli").resolve()
                if candidate not in candidates:
                    candidates.append(candidate)
        except OSError:
            pass
    for base in candidates:
        if _has_transcript(base, sid):
            return base
    for base in candidates:
        if (base / "brain" / sid).exists():
            return base
    return cli_base


def detect_agy_external_lock(sid, agy_base=None):
    if os.name == "nt" or not sid or _scope_agy_lock_active(sid):
        return None
    presence_locked = False
    base = agy_base or (Path.home() / ".gemini/antigravity-cli")
    lock_file = base / "presence" / f"{sid}.lock"
    if fcntl is not None and lock_file.is_file():
        try:
            with lock_file.open("r") as handle:
                try:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    presence_locked = True
                else:
                    fcntl.flock(handle, fcntl.LOCK_UN)
        except OSError:
            pass
    holder_pid = 0
    proc_root = Path("/proc")
    if proc_root.is_dir():
        for cmd_file in proc_root.glob("[0-9]*/cmdline"):
            try:
                pid = int(cmd_file.parent.name)
                args = [p for p in cmd_file.read_bytes().decode("utf-8", errors="replace").split("\0") if p]
            except (OSError, ValueError):
                continue
            if not args or not any(Path(a).name == "agy" or "antigravity" in Path(a).name for a in args[:2]):
                continue
            matched = any(args[i] in ("--conversation", "-c") and i + 1 < len(args) and args[i + 1] == sid for i in range(len(args)))
            if not matched:
                try:
                    for fd_link in (cmd_file.parent / "fd").iterdir():
                        try:
                            target = os.readlink(str(fd_link))
                        except OSError:
                            continue
                        if target.endswith(f"/antigravity-cli/presence/{sid}.lock"):
                            matched = True
                            break
                except OSError:
                    pass
            if matched:
                holder_pid = pid
                break
    if not presence_locked and not holder_pid:
        return None
    is_scope = False
    tty = ""
    in_tmux = False
    if holder_pid:
        args = _read_proc_cmdline(holder_pid)
        if len(args) >= 2 and Path(args[0]).name == "agy" and args[1] == "acp":
            is_scope = True
        if not is_scope:
            cur = holder_pid
            for _ in range(5):
                ppid = _read_proc_ppid(cur)
                if ppid <= 1 or ppid == cur:
                    break
                pargs = " ".join(_read_proc_cmdline(ppid))
                if ".local/state/scope/runs" in pargs or "antigravity-interactive" in pargs or "native-session-state" in pargs:
                    is_scope = True
                    break
                cur = ppid
        if is_scope:
            return None
        try:
            link = os.readlink(f"/proc/{holder_pid}/fd/0")
            if link.startswith("/dev/pts/") or link.startswith("/dev/tty"):
                tty = link[len("/dev/"):]
                try:
                    proc = subprocess.run(["tmux", "list-panes", "-a", "-F", "#{pane_tty}"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=1.5)
                    if proc.returncode == 0 and link in proc.stdout.splitlines():
                        in_tmux = True
                except (OSError, subprocess.SubprocessError):
                    pass
        except OSError:
            pass
    where = f"tmux ({tty})" if (in_tmux and tty) else (tty or "远端终端")
    reason = f"外部终端占用 ({where} · PID {holder_pid})" if holder_pid else f"外部终端占用 ({where})"
    return {
        "locked": True,
        "pid": holder_pid or None,
        "tty": tty,
        "inTmux": in_tmux,
        "entrypoint": "cli",
        "status": "active",
        "reason": reason,
    }


def _verify_subagent_ownership(agy_base, root, parent_sid, child_sid, child_file, parent_file, parent_subs):
    if not parent_sid:
        return True
    if parent_sid == child_sid:
        return False
    if any(item.get("id") == child_sid for item in parent_subs):
        return True
    # Check conversation_summaries.db parent_conversation_id if present.
    db_file = agy_base / "conversation_summaries.db"
    if db_file.is_file():
        conn = None
        try:
            conn = sqlite3.connect(db_file.resolve().as_uri() + "?mode=ro", uri=True, timeout=1.5)
            cols = {row[1] for row in conn.execute("PRAGMA table_info(conversation_summaries)")}
            owner_cols = [c for c in ("parent_conversation_id", "spawner_conversation_id") if c in cols]
            if owner_cols:
                row = conn.execute(
                    f"SELECT {','.join(owner_cols)} FROM conversation_summaries WHERE conversation_id = ?",
                    (child_sid,),
                ).fetchone()
                if row and any(val == parent_sid for val in row):
                    return True
        except sqlite3.Error:
            pass
        finally:
            if conn is not None:
                conn.close()
    # Check child's opening SYSTEM_MESSAGE sender=<parent_sid>.
    try:
        with child_file.open("rb") as h:
            head = h.read(16_384).decode("utf-8", errors="replace")
        if f"sender={parent_sid}" in head:
            return True
    except OSError:
        pass
    # Fallback: check whether parent transcript references child_sid (bounded read up to 8MB).
    if parent_file is not None and parent_file.is_file() and root in parent_file.resolve().parents:
        needle = child_sid.encode("utf-8")
        try:
            with parent_file.open("rb") as h:
                size = os.fstat(h.fileno()).st_size
                if size > 8_000_000:
                    h.seek(size - 8_000_000)
                if needle in h.read(8_000_000):
                    return True
        except OSError:
            pass
    return False


def read_subagent_workflow(config):
    sub_id = str(config.get("subagentId") or "").strip()
    if not SAFE_SID_RE.fullmatch(sub_id):
        raise ValueError("Invalid AGY subagent ID")
    parent_sid = str(config.get("sessionId") or "").strip()
    if parent_sid and not SAFE_SID_RE.fullmatch(parent_sid):
        raise ValueError("Invalid AGY session ID")

    profile = config.get("profile") or ""
    agy_base = _resolve_agy_base(profile, parent_sid or sub_id)
    if not _has_transcript(agy_base, sub_id) and not profile:
        agy_base = _resolve_agy_base("", sub_id)
    root = (agy_base / "brain").resolve()
    child_folder = root / sub_id / ".system_generated/logs"
    target = next(
        (p for p in (child_folder / "transcript_full.jsonl", child_folder / "transcript.jsonl") if p.is_file()),
        None,
    )
    if target is None:
        return {"found": False, "steps": [], "status": "unknown"}
    if root not in target.resolve().parents:
        raise ValueError("AGY subagent path escapes its history directory")

    parent_file = None
    parent_subs = []
    if parent_sid:
        p_folder = root / parent_sid / ".system_generated/logs"
        parent_file = next(
            (p for p in (p_folder / "transcript_full.jsonl", p_folder / "transcript.jsonl") if p.is_file()),
            None,
        )
        if parent_file is not None and root in parent_file.resolve().parents:
            parent_subs, _ = extract_subagents(root, parent_file, agy_base=agy_base, parent_sid=parent_sid)

    if not _verify_subagent_ownership(agy_base, root, parent_sid, sub_id, target, parent_file, parent_subs):
        return {"found": False, "steps": [], "status": "unknown"}

    st = target.stat()
    version = f"{target.name}:{st.st_mtime_ns}:{st.st_size}"
    known_version = config.get("version")
    if known_version and known_version == version:
        return {"found": True, "notModified": True, "version": version}

    parent_meta = next((item for item in parent_subs if item.get("id") == sub_id), None) or {}
    role = str(parent_meta.get("role") or "").strip()[:160]
    type_name = str(parent_meta.get("typeName") or "subagent")[:60]
    model = str(parent_meta.get("model") or "")[:80]

    steps = []
    pending_tools = []
    prompt_captured = False
    last_row = {}
    step_seq = 0

    with target.open("rb") as handle:
        for raw_line in handle:
            if not raw_line.strip():
                continue
            try:
                row = json.loads(raw_line.decode("utf-8", errors="replace"))
            except ValueError:
                continue
            if not isinstance(row, dict):
                continue
            last_row = row
            rtype = row.get("type")
            ts = row.get("created_at")
            content = row.get("content") if isinstance(row.get("content"), str) else ""

            if not model and isinstance(row.get("model"), str) and row["model"].strip():
                model = row["model"].strip()[:80]

            if rtype == "SYSTEM_MESSAGE":
                parsed = _parse_system_message(content)
                if not parsed or not parsed["content"]:
                    continue
                body = parsed["content"]
                if "/task-" in parsed["sender"]:
                    step_seq += 1
                    clipped, trunc = _clip_text(body, 6000)
                    steps.append({
                        "id": f"task-{step_seq}",
                        "kind": "note",
                        "title": f"后台任务完成 · {parsed['sender'].split('/')[-1]}",
                        "text": clipped,
                        "truncated": trunc,
                        "timestamp": ts,
                    })
                else:
                    is_first = not prompt_captured
                    prompt_captured = True
                    if is_first and not role:
                        role = _first_meaningful_line(body, 160)
                    clipped, trunc = _clip_text(body, 16_000)
                    step_seq += 1
                    steps.append({
                        "id": f"prompt-{step_seq}",
                        "kind": "prompt",
                        "title": "子代理任务" if is_first else "主会话追加指令",
                        "text": clipped,
                        "truncated": trunc,
                        "timestamp": ts,
                    })
            elif rtype == "USER_INPUT":
                stripped = _strip_user_envelope(content).strip()
                if not stripped:
                    continue
                is_first = not prompt_captured
                prompt_captured = True
                if is_first and not role:
                    role = _first_meaningful_line(stripped, 160)
                clipped, trunc = _clip_text(stripped, 16_000)
                step_seq += 1
                steps.append({
                    "id": f"prompt-{step_seq}",
                    "kind": "prompt",
                    "title": "子代理任务" if is_first else "主会话追加指令",
                    "text": clipped,
                    "truncated": trunc,
                    "timestamp": ts,
                })
            elif rtype == "PLANNER_RESPONSE":
                thinking = row.get("thinking")
                if isinstance(thinking, str) and thinking.strip():
                    clipped, trunc = _clip_text(thinking.strip(), 6000)
                    step_seq += 1
                    steps.append({
                        "id": f"think-{step_seq}",
                        "kind": "thinking",
                        "title": "思考过程",
                        "text": clipped,
                        "truncated": trunc,
                        "timestamp": ts,
                    })
                for call in row.get("tool_calls") or []:
                    if not isinstance(call, dict):
                        continue
                    tname = str(call.get("name") or call.get("tool_name") or "Tool")[:80]
                    clean_args = _clean_args_dict(call.get("args") or call.get("arguments") or {})
                    summary = _summarize_tool_args(tname, clean_args)
                    is_cmd = tname in COMMAND_TOOLS
                    cmd_str = str(clean_args.get("CommandLine") or clean_args.get("command") or "")[:4000] if is_cmd else ""
                    try:
                        in_str = json.dumps(clean_args, ensure_ascii=False, indent=2) if clean_args else ""
                    except (TypeError, ValueError):
                        in_str = str(clean_args)
                    in_clipped, in_trunc = _clip_text(in_str, 4000)
                    step_seq += 1
                    tstep = {
                        "id": f"tool-{step_seq}",
                        "kind": "command" if is_cmd else "tool",
                        "toolName": tname,
                        "title": tname,
                        "summary": summary,
                        **({"command": cmd_str} if cmd_str else {}),
                        "inputPreview": in_clipped,
                        "inputTruncated": in_trunc,
                        "output": "",
                        "outputTruncated": False,
                        "isError": False,
                        "status": "running",
                        "timestamp": ts,
                    }
                    steps.append(tstep)
                    pending_tools.append(tstep)
                if content.strip():
                    clipped, trunc = _clip_text(content.strip(), 24_000)
                    step_seq += 1
                    steps.append({
                        "id": f"asst-{step_seq}",
                        "kind": "assistant",
                        "title": "回复",
                        "text": clipped,
                        "truncated": trunc,
                        "timestamp": ts,
                    })
            elif rtype == "GENERIC":
                raw_out = content or str(row.get("error") or "")
                cleaned_out, duration_ms = _clean_generic_output(raw_out)
                out_clipped, out_trunc = _clip_text(cleaned_out, 6000)
                is_err = row.get("status") == "ERROR" or bool(row.get("error"))
                if pending_tools:
                    tstep = pending_tools.pop(0)
                    tstep["output"] = out_clipped
                    tstep["outputTruncated"] = out_trunc
                    tstep["isError"] = is_err
                    tstep["status"] = "failed" if is_err else "completed"
                    if duration_ms is not None:
                        tstep["durationMs"] = duration_ms
                elif out_clipped:
                    step_seq += 1
                    steps.append({
                        "id": f"tool-out-{step_seq}",
                        "kind": "tool",
                        "toolName": "tool_result",
                        "title": "工具输出",
                        "summary": _first_meaningful_line(cleaned_out, 90),
                        "output": out_clipped,
                        "outputTruncated": out_trunc,
                        "isError": is_err,
                        "status": "failed" if is_err else "completed",
                        "timestamp": ts,
                    })
            elif rtype == "ERROR_MESSAGE":
                err_txt = (content or str(row.get("error") or "执行出错")).strip()
                clipped, trunc = _clip_text(err_txt, 6000)
                step_seq += 1
                steps.append({
                    "id": f"err-{step_seq}",
                    "kind": "error",
                    "title": "执行错误",
                    "text": clipped,
                    "isError": True,
                    "truncated": trunc,
                    "timestamp": ts,
                })

    now_ts = time.time()
    parent_status = parent_meta.get("status")
    if parent_status == "stopped":
        status = "stopped"
    elif last_row.get("type") == "ERROR_MESSAGE" or last_row.get("status") == "ERROR":
        status = "failed"
    elif (
        last_row.get("type") == "PLANNER_RESPONSE"
        and last_row.get("status") == "DONE"
        and not (last_row.get("tool_calls") or [])
    ):
        status = "completed"
    elif parent_status == "completed":
        status = "completed"
    elif now_ts - st.st_mtime < 600:
        status = "working"
    else:
        status = "completed"

    if status != "working":
        for step in steps:
            if step.get("kind") in ("tool", "command") and step.get("status") == "running":
                step["status"] = "completed"

    total_steps = len(steps)
    truncated = False
    if total_steps > MAX_WORKFLOW_STEPS:
        truncated = True
        if steps and steps[0].get("kind") == "prompt":
            steps = [steps[0]] + steps[-(MAX_WORKFLOW_STEPS - 1):]
        else:
            steps = steps[-MAX_WORKFLOW_STEPS:]

    return {
        "found": True,
        "provider": "antigravity",
        "subagentId": sub_id,
        "role": role or f"子代理 {sub_id[:8]}",
        "typeName": type_name,
        "model": model,
        "status": status,
        "updatedAt": int(st.st_mtime * 1000),
        "sizeBytes": st.st_size,
        "version": version,
        "totalSteps": total_steps,
        "truncated": truncated,
        "steps": steps,
    }


def read_history(config):
    if config.get("operation") == "subagent_workflow":
        return read_subagent_workflow(config)

    sid = config.get("sessionId", "")
    if not isinstance(sid, str) or not SAFE_SID_RE.fullmatch(sid):
        raise ValueError("Invalid AGY session ID")
    agy_base = _resolve_agy_base(config.get("profile") or "", sid)
    ext_lock = detect_agy_external_lock(sid, agy_base)
    scope_run = detect_scope_agy_run(sid)
    root = (agy_base / "brain").resolve()
    folder = root / sid / ".system_generated/logs"
    candidates = [folder / "transcript_full.jsonl", folder / "transcript.jsonl"]
    filename = next((p for p in candidates if p.is_file()), None)
    if filename is None:
        return {"messages": [], "subagents": [], "totalSubagents": 0, "externalLock": ext_lock, "scopeRun": scope_run, "summaryOnly": True, "reason": "此会话尚无可读取的文本历史"}
    if root not in filename.resolve().parents:
        raise ValueError("AGY history path escapes its history directory")

    subagents, total_subagents = extract_subagents(root, filename, agy_base=agy_base, parent_sid=sid)

    for attempt in range(3):
        parse_state = {
            "pending_tools": [],
            "subagent_by_id": {item["id"]: item for item in subagents},
            "pending_spawns": [],
            "current_task": "",
            "turn_index": 0,
            "root": root,
        }
        with filename.open("rb") as handle:
            stamp = os.fstat(handle.fileno())
            version = f"{filename.name}:{stamp.st_mtime_ns}:{stamp.st_size}"
            reset = bool(config.get("version") and config["version"] != version)
            before = config.get("before")
            end = stamp.st_size if before is None or reset else int(before)
            if end < 0 or end > stamp.st_size:
                raise ValueError("Invalid AGY history cursor")
            start = max(0, end - MAX_BYTES)
            handle.seek(max(0, start - 1))
            partial = start > 0 and handle.read(1) != b"\n"
            data = handle.read(max(0, end - start))
            line_groups, skipped, position = [], False, start
            if partial:
                newline = data.find(b"\n")
                if newline < 0:
                    data, skipped = b"", True
                else:
                    position += newline + 1
                    data = data[newline + 1:]
            page_start = position if position < end else start
            for line in data.splitlines(keepends=True):
                try:
                    value = json.loads(line)
                    items = message_items(value, parse_state) if isinstance(value, dict) else []
                    if items:
                        line_groups.append((position, items))
                except (ValueError, TypeError, UnicodeError):
                    skipped = True
                position += len(line)

            selected_groups = []
            count = 0
            for grp in reversed(line_groups):
                if selected_groups and count + len(grp[1]) > MAX_ROWS:
                    break
                selected_groups.append(grp)
                count += len(grp[1])
            selected_groups.reverse()
            selected = [item for _, grp in selected_groups for item in grp]
            # Keep the partial line for the previous page; never skip it silently.
            next_before = selected_groups[0][0] if len(selected_groups) < len(line_groups) else page_start
            current = os.fstat(handle.fileno())
            if (stamp.st_mtime_ns, stamp.st_size) == (current.st_mtime_ns, current.st_size):
                break
        if attempt == 2:
            raise ValueError("AGY 历史正在更新，请稍后刷新")
        time.sleep(0.08)
    return {
        "messages": selected,
        "subagents": list(reversed(subagents)),
        "totalSubagents": total_subagents,
        "externalLock": ext_lock,
        "scopeRun": scope_run,
        "summaryOnly": False,
        "source": filename.name,
        "version": version,
        "reset": reset,
        "nextBefore": next_before if next_before > 0 else None,
        "limited": skipped or any(item.get("truncated") for item in selected) or (not selected and start > 0),
    }


if __name__ == "__main__":
    config = json.loads(base64.urlsafe_b64decode(sys.argv[1] + "==="))
    print(json.dumps(read_history(config), ensure_ascii=False))
