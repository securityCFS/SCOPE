"""Zero-API-key native audio ingestion using headless `agy` (Gemini 4 native audio) on your-scope-host."""

from __future__ import annotations

import base64
import json
import logging
import os
import re
import subprocess
from pathlib import Path
from typing import Any

log = logging.getLogger("sfeishu.audio")

JSON_FENCE_RE = re.compile(r"```(?:json)?\s*(\{[\s\S]*?\})\s*```", re.IGNORECASE)


def _extract_json_object(text: str) -> dict[str, Any]:
    s = (text or "").strip()
    if not s:
        return {}
    m = JSON_FENCE_RE.search(s)
    if m:
        s = m.group(1).strip()
    try:
        parsed = json.loads(s)
        return parsed if isinstance(parsed, dict) else {}
    except json.JSONDecodeError:
        start = s.find("{")
        end = s.rfind("}")
        if start >= 0 and end > start:
            try:
                parsed = json.loads(s[start : end + 1])
                return parsed if isinstance(parsed, dict) else {}
            except json.JSONDecodeError:
                pass
    return {"transcript": s, "decisions": [], "action_items": [], "wake_question": ""}


class AgyAudioAnalyzer:
    """Invokes local headless `agy` CLI to understand raw WAV meeting audio chunks directly."""

    def __init__(
        self,
        *,
        audio_dir: Path,
        agy_bin: str = "agy",
        model: str = "gemini-4-hydrogen-low",
        timeout_seconds: int = 90,
        vocabulary: tuple[str, ...] = ("SCOPE", "your-scope-host", "Codex", "Claude", "Antigravity", "Feishu", "飞书", "腾讯会议"),
        keep_audio_files: bool = False,
    ) -> None:
        self.audio_dir = audio_dir
        self.audio_dir.mkdir(parents=True, exist_ok=True)
        self.agy_bin = agy_bin
        self.model = model
        self.timeout_seconds = max(15, int(timeout_seconds))
        self.vocabulary = vocabulary
        self.keep_audio_files = keep_audio_files

    def analyze_wav(
        self,
        *,
        meeting_id: str,
        wav_bytes: bytes,
        seq: int = 1,
        speaker_track: str = "mixed",
        conversation_id: str = "",
        extra_vocab: list[str] | None = None,
    ) -> dict[str, Any]:
        safe_mid = re.sub(r"[^a-zA-Z0-9_-]", "_", meeting_id)[:64] or "meeting"
        safe_track = re.sub(r"[^a-zA-Z0-9_-]", "_", speaker_track)[:16] or "mixed"
        mdir = self.audio_dir / safe_mid
        mdir.mkdir(parents=True, exist_ok=True)
        wav_path = mdir / f"chunk_{seq:04d}_{safe_track}.wav"
        wav_path.write_bytes(wav_bytes)

        track_hint = {
            "local": "本机麦克风（当前用户本人发言）",
            "remote": "系统扬声器（线上会议其他参会人发言）",
            "mixed": "混合声道（线上会议讨论）",
        }.get(speaker_track, speaker_track)

        vocab = list(dict.fromkeys([*self.vocabulary, *(extra_vocab or [])]))
        prompt = (
            f"请立即调用 read_file 读取音频文件 {wav_path}。\n"
            f"声道来源：{track_hint}。\n"
            f"常见专有名词参考（避免听错）：{', '.join(vocab)}。\n"
            "听完后请严格只输出一个 JSON 对象（不要任何解释或 markdown 代码块），字段如下：\n"
            '{"transcript":"准确的中英混说逐字稿；若仅为静音或噪音则留空字符串",'
            '"decisions":["本段中明确敲定的技术/产品决策，没有则为空数组"],'
            '"action_items":[{"title":"简短任务标题","prompt":"可直接交给代码 Agent 执行的具体需求描述","repo":"若提到仓库别名如scope/feishu则填入，否则留空"}],'
            '"wake_question":"仅当发言中明确点名呼叫 SCOPE/小途 立即回答某个技术问题时填入该问题，否则留空字符串"}'
        )

        cmd = [
            self.agy_bin,
            "-p",
            prompt,
            "--model",
            self.model,
            "--dangerously-skip-permissions",
            "--disable-slash-commands",
            "--output-format",
            "json",
            "--print-timeout",
            f"{self.timeout_seconds}s",
            "--add-dir",
            str(mdir),
        ]
        if conversation_id:
            cmd.extend(["-r", conversation_id])

        env = dict(os.environ)
        local_bin = str(Path.home() / ".local" / "bin")
        if local_bin not in env.get("PATH", ""):
            env["PATH"] = f"{local_bin}:{env.get('PATH', '/usr/bin:/bin')}"

        try:
            proc = subprocess.run(
                cmd,
                cwd=str(mdir),
                env=env,
                capture_output=True,
                text=True,
                timeout=self.timeout_seconds + 15,
            )
        finally:
            if not self.keep_audio_files:
                try:
                    wav_path.unlink(missing_ok=True)
                except OSError:
                    pass

        if proc.returncode != 0:
            raise RuntimeError(f"agy 音频解析失败 (exit={proc.returncode}): {(proc.stderr or proc.stdout)[-600:]}")

        # Parse agy JSON envelope (last JSON line if any warnings preceded it)
        envelope: dict[str, Any] = {}
        for line in reversed(proc.stdout.strip().splitlines()):
            line = line.strip()
            if line.startswith("{") and line.endswith("}"):
                try:
                    envelope = json.loads(line)
                    break
                except json.JSONDecodeError:
                    continue
        if not envelope:
            raise RuntimeError(f"agy 返回格式异常: {proc.stdout[-500:]}")
        if envelope.get("status") != "SUCCESS":
            raise RuntimeError(f"agy 状态非成功: {envelope.get('status')} {proc.stderr[-300:]}")

        parsed = _extract_json_object(str(envelope.get("response") or ""))
        return {
            "conversation_id": str(envelope.get("conversation_id") or conversation_id),
            "duration_seconds": envelope.get("duration_seconds"),
            "transcript": str(parsed.get("transcript") or "").strip(),
            "decisions": [str(x).strip() for x in (parsed.get("decisions") or []) if str(x).strip()],
            "action_items": [x for x in (parsed.get("action_items") or []) if isinstance(x, dict) and str(x.get("title") or x.get("prompt") or "").strip()],
            "wake_question": str(parsed.get("wake_question") or "").strip(),
        }


def decode_audio_b64(audio_b64: str) -> bytes:
    raw = base64.b64decode(audio_b64, validate=False)
    if len(raw) < 44:
        raise ValueError("WAV 音频内容过短")
    if len(raw) > 15 * 1024 * 1024:
        raise ValueError("单段 WAV 音频超过 15MB 上限")
    return raw
