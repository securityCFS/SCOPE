/** Remote probe, kept independent of HTTP and local mutable state. */
export const ASSISTANT_SEARCH_PROBE = String.raw`
import base64
import glob
import json
import os
import re
import sqlite3
import subprocess
import sys

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

config = json.loads(base64.urlsafe_b64decode(sys.argv[1] + "==").decode("utf-8"))
question = str(config.get("question") or "").strip()
result_limit = max(3, min(30, int(config.get("limit") or 15)))
max_files = max(50, min(1000, int(config.get("maxFiles") or 600)))
provider_filter = str(config.get("provider") or "all").strip().lower()
if provider_filter not in ("all", "codex", "claude", "antigravity"):
    provider_filter = "all"

ascii_stops = {
    "a", "an", "and", "are", "can", "codex", "confirm", "did", "do", "does",
    "find", "for", "from", "i", "in", "is", "it", "me", "my", "now", "of",
    "on", "one", "please", "session", "sessions", "that", "the", "this", "to",
    "use", "using", "want", "which", "with",
}
chinese_stops = (
    "我现在想确认", "我想确认", "请帮我", "帮我", "现在", "对应", "使用",
    "哪个", "哪一个", "是什么", "是哪", "这个", "那个", "会话", "任务",
    "去做",
)

lowered_question = question.lower()
ascii_terms = []
for term in re.findall(r"[a-z0-9][a-z0-9_.-]*", lowered_question):
    cleaned = term.strip("._-")
    if not cleaned or cleaned in ascii_stops:
        continue
    if len(cleaned) == 1 and cleaned not in {"x", "y", "z"}:
        continue
    if cleaned not in ascii_terms:
        ascii_terms.append(cleaned)

chinese_query = lowered_question
for stop in chinese_stops:
    chinese_query = chinese_query.replace(stop, " ")
chinese_terms = []
for run in re.findall(r"[\u3400-\u9fff]{2,}", chinese_query):
    candidates = [run]
    if len(run) > 6:
        candidates.extend(run[index:index + 3] for index in range(len(run) - 2))
    elif len(run) >= 4:
        candidates.extend(run[index:index + 2] for index in range(0, len(run) - 1, 2))
    for candidate in candidates:
        if candidate not in chinese_terms:
            chinese_terms.append(candidate)

terms = (ascii_terms + chinese_terms)[:24]
if not terms:
    terms = [question.lower()[:80]]

def collect_source_files():
    items = []
    search_roots = []
    if provider_filter in ("all", "codex"):
        codex_root = os.path.expanduser("~/.codex/sessions")
        if os.path.isdir(codex_root):
            search_roots.append(codex_root)
            for path in glob.glob(os.path.join(codex_root, "**", "*.jsonl"), recursive=True):
                try:
                    items.append((os.path.getmtime(path), "codex", "", path))
                except OSError:
                    continue
    if provider_filter in ("all", "claude"):
        claude_base = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
        claude_root = os.path.join(os.path.expanduser(claude_base), "projects")
        if os.path.isdir(claude_root):
            search_roots.append(claude_root)
            for path in glob.glob(os.path.join(claude_root, "**", "*.jsonl"), recursive=True):
                norm = path.replace("\\", "/")
                if "/subagents/" in norm or os.path.basename(path).startswith("agent-"):
                    continue
                try:
                    items.append((os.path.getmtime(path), "claude", "", path))
                except OSError:
                    continue
    if provider_filter in ("all", "antigravity"):
        agy_roots = [
            ("", os.path.expanduser("~/.gemini/antigravity-cli")),
            ("", os.path.expanduser("~/.gemini/antigravity")),
        ]
        profiles_dir = os.path.expanduser("~/.agy-profiles")
        if os.path.isdir(profiles_dir):
            try:
                for entry in os.listdir(profiles_dir):
                    candidate = os.path.join(profiles_dir, entry, ".gemini", "antigravity-cli")
                    if os.path.isdir(candidate):
                        agy_roots.append((entry, candidate))
            except OSError:
                pass
        seen_agy = set()
        for profile, agy_base in agy_roots:
            brain_root = os.path.join(agy_base, "brain")
            if os.path.isdir(brain_root):
                real_root = os.path.realpath(brain_root)
                if real_root in seen_agy:
                    continue
                seen_agy.add(real_root)
                search_roots.append(brain_root)
                for path in glob.glob(os.path.join(brain_root, "*", ".system_generated", "logs", "transcript.jsonl")):
                    try:
                        items.append((os.path.getmtime(path), "antigravity", profile, path))
                    except OSError:
                        continue
                for path in glob.glob(os.path.join(brain_root, "*", "transcript.jsonl")):
                    try:
                        items.append((os.path.getmtime(path), "antigravity", profile, path))
                    except OSError:
                        continue
    items.sort(key=lambda row: row[0], reverse=True)
    return items, search_roots

def load_agy_summaries():
    summaries = {}
    agy_roots = [("", os.path.expanduser("~/.gemini/antigravity-cli"))]
    profiles_dir = os.path.expanduser("~/.agy-profiles")
    if os.path.isdir(profiles_dir):
        try:
            for entry in os.listdir(profiles_dir):
                candidate = os.path.join(profiles_dir, entry, ".gemini", "antigravity-cli")
                if os.path.isdir(candidate):
                    agy_roots.append((entry, candidate))
        except OSError:
            pass
    for profile, agy_base in agy_roots:
        for db_name in ("conversation_summaries.db", "conversations.db"):
            db_path = os.path.join(agy_base, db_name)
            if not os.path.isfile(db_path):
                continue
            try:
                conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2.0)
                cur = conn.cursor()
                tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
                if "conversation_summaries" in tables:
                    cols = [r[1] for r in cur.execute("PRAGMA table_info(conversation_summaries)").fetchall()]
                    id_col = "conversation_id" if "conversation_id" in cols else ("id" if "id" in cols else None)
                    title_col = "title" if "title" in cols else ("summary" if "summary" in cols else None)
                    cwd_col = "workspace_path" if "workspace_path" in cols else ("cwd" if "cwd" in cols else None)
                    if id_col:
                        sel = [id_col, title_col or "''", cwd_col or "''"]
                        for cid, title, cwd in cur.execute(f"SELECT {', '.join(sel)} FROM conversation_summaries").fetchall():
                            if cid:
                                summaries[(profile, str(cid))] = {"title": str(title or ""), "cwd": str(cwd or "")}
                conn.close()
            except Exception:
                pass
    return summaries

all_items, search_roots = collect_source_files()
agy_summaries = load_agy_summaries() if provider_filter in ("all", "antigravity") else {}

def extract_agy_session_id(filename):
    parts = filename.replace("\\", "/").split("/")
    try:
        idx = parts.index("brain")
        if idx + 1 < len(parts):
            return parts[idx + 1]
    except ValueError:
        pass
    return os.path.basename(os.path.dirname(filename))

def file_contains_any_term(filename, term_bytes):
    try:
        with open(filename, "rb") as fh:
            overlap = b""
            max_len = max((len(t) for t in term_bytes), default=1)
            while True:
                chunk = fh.read(524288)
                if not chunk:
                    return False
                buf = (overlap + chunk).lower()
                for tb in term_bytes:
                    if tb in buf:
                        return True
                overlap = buf[-max_len:] if max_len > 1 else b""
    except OSError:
        return False

matching_items = []
if all_items:
    term_bytes = [t.encode("utf-8") for t in terms if t]
    if os.name == "nt" or not search_roots:
        for item in all_items[:max_files]:
            _, provider, profile, filename = item
            low_path = filename.lower()
            if any(term in low_path for term in terms if len(term) >= 3) or file_contains_any_term(filename, term_bytes):
                matching_items.append(item)
            elif provider == "antigravity":
                cid = extract_agy_session_id(filename)
                smeta = agy_summaries.get((profile, cid))
                if smeta and any(term in (smeta.get("title", "") + " " + smeta.get("cwd", "")).lower() for term in terms):
                    matching_items.append(item)
    else:
        pattern = "|".join(re.escape(term) for term in terms if term)
        try:
            grep = subprocess.run(
                ["grep", "-RIilE", "--include=*.jsonl", pattern, *search_roots],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=15,
            )
            if grep.returncode in (0, 1):
                matching = {
                    os.path.normcase(os.path.normpath(line))
                    for line in grep.stdout.splitlines()
                    if line.endswith(".jsonl")
                }
                for item in all_items:
                    _, provider, profile, filename = item
                    norm = os.path.normcase(os.path.normpath(filename))
                    if norm in matching:
                        matching_items.append(item)
                    else:
                        # Also allow direct match against path / sessionId / AGY summary metadata.
                        low_path = filename.lower()
                        if any(term in low_path for term in terms if len(term) >= 3):
                            matching_items.append(item)
                    if len(matching_items) >= max_files:
                        break
            else:
                matching_items = all_items[:max_files]
        except Exception:
            matching_items = all_items[:max_files]

def text_from_content(content):
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    parts = []
    for item in content:
        if not isinstance(item, dict) or item.get("type") == "encrypted_content":
            continue
        item_type = item.get("type")
        if item_type == "tool_use":
            name = item.get("name") or ""
            inp = item.get("input")
            snippet = clean(inp, 4000) if inp is not None else ""
            if name or snippet:
                parts.append(f"{name}: {snippet}".strip(": "))
            continue
        if item_type == "tool_result":
            out = item.get("content")
            out_txt = text_from_content(out) if isinstance(out, list) else (out if isinstance(out, str) else "")
            if out_txt:
                parts.append(out_txt[:4000])
            continue
        text = item.get("text") or item.get("thinking")
        if isinstance(text, str):
            parts.append(text)
    return "\n".join(parts)

def is_context_message(value):
    if not isinstance(value, str):
        return True
    return value.lstrip().startswith((
        "<environment_context>",
        "<permissions",
        "<INSTRUCTIONS>",
        "<collaboration_mode>",
        "<apps_instructions>",
        "<plugins_instructions>",
        "<skills_instructions>",
        "<recommended_plugins>",
        "<in-app-browser-context",
        "# AGENTS.md instructions",
        "A previous agent produced",
        "You are Codex",
    ))

def clean(value, limit=1200):
    if not isinstance(value, str):
        value = json.dumps(value, ensure_ascii=False)
    return " ".join(value.replace("\x00", "").split())[:limit]

def snippets_for(value, hits):
    normalized = " ".join(value.replace("\x00", "").split())
    lowered = normalized.lower()
    positions = [lowered.find(term) for term in hits if lowered.find(term) >= 0]
    start = max(0, (min(positions) if positions else 0) - 150)
    return normalized[start:start + 700]

def codex_event_texts(event):
    payload = event.get("payload", {})
    if not isinstance(payload, dict):
        return []
    timestamp = event.get("timestamp")
    event_type = event.get("type")
    output = []
    if event_type == "event_msg":
        kind = payload.get("type")
        if kind in ("user_message", "user_input"):
            text = payload.get("message") or payload.get("text") or payload.get("content")
            if isinstance(text, str) and not is_context_message(text):
                output.append(("user", text, timestamp, 8))
        elif kind in ("agent_message", "task_complete", "turn_complete", "task_completed"):
            text = payload.get("message") or payload.get("text") or payload.get("last_agent_message")
            if isinstance(text, str):
                output.append(("assistant", text, timestamp, 6))
        return output
    if event_type != "response_item":
        return output
    kind = payload.get("type")
    role = payload.get("role")
    if kind == "message" and role in ("user", "assistant"):
        text = text_from_content(payload.get("content"))
        if text and (role != "user" or not is_context_message(text)):
            output.append((role, text, timestamp, 8 if role == "user" else 6))
    elif kind in ("function_call", "custom_tool_call"):
        arguments = payload.get("arguments") or payload.get("input") or ""
        output.append(("command", clean(arguments, 20000), timestamp, 7))
    elif kind in ("function_call_output", "custom_tool_call_output"):
        value = payload.get("output") or ""
        output.append(("output", clean(value, 20000), timestamp, 3))
    return output

def claude_event_texts(event):
    etype = event.get("type")
    timestamp = event.get("timestamp")
    msg = event.get("message")
    if not isinstance(msg, dict):
        return []
    content = msg.get("content")
    output = []
    if etype == "user":
        if isinstance(content, str):
            if content.strip() and not is_context_message(content):
                output.append(("user", content, timestamp, 8))
        elif isinstance(content, list):
            for block in content:
                if not isinstance(block, dict):
                    continue
                btype = block.get("type")
                if btype == "text":
                    t = block.get("text") or ""
                    if t.strip() and not is_context_message(t):
                        output.append(("user", t, timestamp, 8))
                elif btype == "tool_result":
                    out = block.get("content")
                    t = text_from_content(out) if isinstance(out, list) else (out if isinstance(out, str) else "")
                    if t:
                        output.append(("output", clean(t, 20000), timestamp, 3))
    elif etype == "assistant":
        if isinstance(content, list):
            for block in content:
                if not isinstance(block, dict):
                    continue
                btype = block.get("type")
                if btype == "text":
                    t = block.get("text") or ""
                    if t.strip():
                        output.append(("assistant", t, timestamp, 6))
                elif btype == "tool_use":
                    name = block.get("name") or ""
                    inp = block.get("input")
                    output.append(("command", clean(f"{name} {json.dumps(inp, ensure_ascii=False)}" if inp is not None else name, 20000), timestamp, 7))
        elif isinstance(content, str) and content.strip():
            output.append(("assistant", content, timestamp, 6))
    return output

def strip_agy_user_envelope(content):
    if content.startswith("<USER_REQUEST>\n"):
        end = content.rfind("\n</USER_REQUEST>")
        if end >= 0:
            return content[len("<USER_REQUEST>\n"):end]
    return content

def agy_event_texts(event):
    timestamp = event.get("created_at") or event.get("timestamp") or event.get("createdAt")
    kind = str(event.get("type") or event.get("role") or "").upper()
    output = []
    if kind in ("USER_INPUT", "USER", "HUMAN"):
        if kind == "USER_INPUT" and event.get("source") not in (None, "", "USER_EXPLICIT"):
            return output
        raw = event.get("content") or event.get("text") or event.get("message") or ""
        t = text_from_content(raw) if isinstance(raw, list) else (raw if isinstance(raw, str) else "")
        t = strip_agy_user_envelope(t)
        if t.strip() and not is_context_message(t):
            output.append(("user", t, timestamp, 8))
    elif kind in ("PLANNER_RESPONSE", "ASSISTANT", "MODEL", "AGENT"):
        raw = event.get("content") or event.get("text") or event.get("response") or event.get("message") or ""
        t = text_from_content(raw) if isinstance(raw, list) else (raw if isinstance(raw, str) else "")
        if t.strip():
            output.append(("assistant", t, timestamp, 6))
        calls = event.get("tool_calls")
        if isinstance(calls, list) and calls:
            output.append(("command", clean(calls, 12000), timestamp, 6))
    elif "TOOL" in kind or "COMMAND" in kind:
        raw = event.get("content") or event.get("input") or event.get("arguments") or event.get("command") or ""
        t = clean(raw, 12000)
        if t:
            output.append(("output" if "RESPONSE" in kind or "RESULT" in kind else "command", t, timestamp, 4))
    else:
        for field in ("user_input", "prompt", "text", "summary", "response"):
            val = event.get(field)
            if isinstance(val, str) and val.strip() and not is_context_message(val):
                output.append(("assistant", val, timestamp, 5))
                break
    return output

def score_session(provider, profile, filename, mtime_sec):
    record = {
        "id": "",
        "rootSessionId": "",
        "parentThreadId": "",
        "agentPath": "",
        "agentNickname": "",
        "isSubagent": False,
        "cwd": "",
        "startedAt": None,
        "cliVersion": "",
        "path": filename,
        "mtimeMs": int(mtime_sec * 1000),
        "firstUser": "",
        "lastUser": "",
        "lastAssistant": "",
        "lastAction": "",
        "lastError": "",
        "userMessages": [],
        "assistantMessages": [],
        "model": "",
        "reasoningEffort": "",
        "approvalPolicy": "",
        "sandboxPolicy": "",
        "collaborationMode": "",
        "launches": [],
        "account": None,
        "tokenUsage": None,
        "turnState": "idle",
        "lastEventAt": None,
    }
    matched = set()
    evidence = []
    term_weights = {}
    best_event_hits = 0
    best_event_weight = 0
    proximity_bonus = 0

    def apply_text(kind, text, timestamp, weight):
        nonlocal best_event_hits, best_event_weight, proximity_bonus
        if not text:
            return
        if kind == "user":
            record["firstUser"] = record["firstUser"] or clean(text)
            record["lastUser"] = clean(text)
            record["userMessages"].append(clean(text))
            record["userMessages"] = record["userMessages"][-4:]
        elif kind == "assistant":
            record["lastAssistant"] = clean(text)
            record["assistantMessages"].append(clean(text))
            record["assistantMessages"] = record["assistantMessages"][-4:]
        elif kind == "command":
            record["lastAction"] = clean(text)
        lowered = text.lower()
        hits = [term for term in terms if term and term in lowered]
        if not hits:
            return
        unique_hits = list(dict.fromkeys(hits))
        matched.update(unique_hits)
        for term in unique_hits:
            term_weights[term] = max(
                term_weights.get(term, 0),
                weight * (0.6 if len(term) == 1 else 1),
            )
        best_event_hits = max(best_event_hits, len(unique_hits))
        best_event_weight = max(
            best_event_weight,
            weight if len(unique_hits) == best_event_hits else 0,
        )
        positions = [lowered.find(term) for term in unique_hits]
        if len(positions) >= 3:
            span = max(positions) - min(positions)
            proximity_bonus = max(
                proximity_bonus,
                80 if span <= 500 else 45 if span <= 1600 else 20,
            )
        snippet = snippets_for(text, hits)
        if snippet and all(item["text"] != snippet for item in evidence):
            evidence.append({
                "kind": kind,
                "timestamp": timestamp,
                "text": snippet,
                "terms": list(dict.fromkeys(hits)),
                "weight": weight,
            })

    if provider == "codex":
        with open(filename, "r", encoding="utf-8", errors="replace") as handle:
            first_raw = handle.readline()
            first_obj = json.loads(first_raw)
            meta = (
                first_obj.get("payload", {})
                if first_obj.get("type") == "session_meta"
                else {}
            )
            if not isinstance(meta, dict):
                meta = {}
            source = meta.get("source")
            subagent = source.get("subagent", {}) if isinstance(source, dict) else {}
            spawn = subagent.get("thread_spawn", {}) if isinstance(subagent, dict) else {}
            record["id"] = meta.get("id") or meta.get("session_id") or os.path.basename(filename)
            record["rootSessionId"] = meta.get("session_id") or meta.get("id") or ""
            record["parentThreadId"] = meta.get("parent_thread_id") or spawn.get("parent_thread_id") or ""
            record["agentPath"] = spawn.get("agent_path") or ""
            record["agentNickname"] = spawn.get("agent_nickname") or ""
            record["isSubagent"] = bool(spawn or meta.get("parent_thread_id"))
            record["cwd"] = meta.get("cwd") or ""
            record["startedAt"] = meta.get("timestamp") or first_obj.get("timestamp")
            record["cliVersion"] = meta.get("cli_version") or ""
            record["lastEventAt"] = first_obj.get("timestamp")
            for raw in handle:
                if record["firstUser"] and not any(t in raw.lower() for t in terms):
                    continue
                try:
                    event = json.loads(raw)
                except Exception:
                    continue
                for kind, text, timestamp, weight in codex_event_texts(event):
                    apply_text(kind, text, timestamp, weight)
    elif provider == "claude":
        record["id"] = os.path.splitext(os.path.basename(filename))[0]
        record["rootSessionId"] = record["id"]
        with open(filename, "r", encoding="utf-8", errors="replace") as handle:
            line_count = 0
            for raw in handle:
                line_count += 1
                if line_count > 6000:
                    break
                if not raw.strip():
                    continue
                if line_count > 12 and record["cwd"] and record["firstUser"] and not any(t in raw.lower() for t in terms):
                    continue
                try:
                    event = json.loads(raw)
                except Exception:
                    continue
                if not isinstance(event, dict):
                    continue
                if not record["cwd"] and isinstance(event.get("cwd"), str):
                    record["cwd"] = event["cwd"]
                if isinstance(event.get("sessionId"), str) and event["sessionId"]:
                    record["id"] = event["sessionId"]
                    record["rootSessionId"] = event["sessionId"]
                if not record["startedAt"] and event.get("timestamp"):
                    record["startedAt"] = event.get("timestamp")
                if event.get("timestamp"):
                    record["lastEventAt"] = event.get("timestamp")
                msg = event.get("message")
                if isinstance(msg, dict) and isinstance(msg.get("model"), str) and not msg["model"].startswith("<"):
                    record["model"] = msg["model"]
                for kind, text, timestamp, weight in claude_event_texts(event):
                    apply_text(kind, text, timestamp, weight)
    elif provider == "antigravity":
        cid = extract_agy_session_id(filename)
        record["id"] = cid
        record["rootSessionId"] = cid
        summary_meta = agy_summaries.get((profile, cid)) or {}
        if summary_meta.get("cwd"):
            record["cwd"] = summary_meta["cwd"]
        if summary_meta.get("title"):
            apply_text("metadata", summary_meta["title"], None, 9)
        with open(filename, "r", encoding="utf-8", errors="replace") as handle:
            line_count = 0
            for raw in handle:
                line_count += 1
                if line_count > 6000:
                    break
                if not raw.strip():
                    continue
                if line_count > 12 and record["firstUser"] and not any(t in raw.lower() for t in terms):
                    continue
                try:
                    event = json.loads(raw)
                except Exception:
                    continue
                if not isinstance(event, dict):
                    continue
                if not record["cwd"]:
                    for cwd_key in ("cwd", "workspacePath", "workspace_path"):
                        if isinstance(event.get(cwd_key), str) and event[cwd_key]:
                            record["cwd"] = event[cwd_key]
                            break
                for kind, text, timestamp, weight in agy_event_texts(event):
                    apply_text(kind, text, timestamp, weight)

    # Also check direct match on sessionId or cwd (useful when searching project folder or ID prefix).
    meta_haystack = f"{record['id']} {record['cwd']}".lower()
    meta_hits = [term for term in terms if term and term in meta_haystack]
    if meta_hits:
        for term in meta_hits:
            matched.add(term)
            term_weights[term] = max(term_weights.get(term, 0), 7)

    if not matched:
        return None
    coverage = len(matched) / max(1, len(terms))
    phrase_bonus = 0
    ascii_phrase = " ".join(ascii_terms)
    combined_evidence = " ".join(item["text"].lower() for item in evidence)
    if len(ascii_terms) >= 2 and ascii_phrase in combined_evidence:
        phrase_bonus = 18
    score = (
        sum(term_weights.values()) * 4
        + coverage * coverage * 55
        + best_event_hits * best_event_hits * 6
        + best_event_weight
        + proximity_bonus
        + phrase_bonus
    )
    evidence.sort(
        key=lambda item: (len(item["terms"]), item["weight"]),
        reverse=True,
    )
    return {
        "provider": provider,
        "profile": profile,
        "rollout": record,
        "score": round(score, 2),
        "coverage": round(coverage, 3),
        "bestEventHits": best_event_hits,
        "matchedTerms": sorted(matched),
        "evidence": [
            {key: value for key, value in item.items() if key != "weight"}
            for item in evidence[:6]
        ],
    }

records = []
for mtime_sec, provider, profile, filename in matching_items:
    try:
        scored = score_session(provider, profile, filename, mtime_sec)
        if scored:
            records.append(scored)
    except Exception:
        continue

records.sort(
    key=lambda item: (
        item["coverage"],
        item["bestEventHits"],
        item["score"],
        item["rollout"]["mtimeMs"],
    ),
    reverse=True,
)
print(json.dumps({
    "terms": terms,
    "filesScanned": len(matching_items),
    "totalFiles": len(all_items),
    "results": records[:result_limit],
}, ensure_ascii=False, separators=(",", ":")))
`;
