#!/usr/bin/env python3
"""Cross-platform zero-Doubao meeting audio capture companion for Windows & macOS.

Captures real-time meeting playback audio (Feishu Meeting, Tencent Meeting, Zoom, Meet...)
+ local microphone audio, runs lightweight energy VAD to skip silence, encodes compact
16kHz 16-bit mono WAV chunks, and uploads them to your-scope-host's scope-feishud where
headless `agy` (Gemini 4 native audio) transcribes & extracts decisions/dev tasks with
ZERO Doubao subscription and ZERO extra API key!

Install (Windows):
    pip install pyaudiowpatch httpx

Install (macOS):
    pip install sounddevice numpy httpx
    # (Optional: install BlackHole 2ch or macOS CoreAudio Tap for system loopback)

Usage:
    # 1. Forward your-scope-host's loopback API in one terminal (or pass --ssh-tunnel):
    ssh -N -L 18028:127.0.0.1:8028 your-scope-host

    # 2. Start listening to ANY active meeting (Feishu / Tencent Meeting / Zoom):
    python meeting_capture.py --api-url http://127.0.0.1:18028 --token <api-token> --topic "周会" --repo scope
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import math
import os
import platform
import queue
import signal
import struct
import subprocess
import sys
import threading
import time
import wave
from typing import Any

import httpx

TARGET_RATE = 16000


def pcm16_rms(pcm_bytes: bytes) -> float:
    count = len(pcm_bytes) // 2
    if count == 0:
        return 0.0
    samples = struct.unpack(f"<{count}h", pcm_bytes[: count * 2])
    sq = sum(s * s for s in samples)
    return math.sqrt(sq / count) / 32768.0


def downsample_pcm16_to_16k_mono(pcm_bytes: bytes, src_rate: int, channels: int) -> bytes:
    """Fast pure-Python linear downsampler to 16kHz mono PCM16 (zero numpy required)."""
    sample_count = len(pcm_bytes) // 2
    if sample_count == 0:
        return b""
    samples = struct.unpack(f"<{sample_count}h", pcm_bytes[: sample_count * 2])
    if channels > 1:
        mono = [
            sum(samples[i : i + channels]) // channels
            for i in range(0, len(samples) - channels + 1, channels)
        ]
    else:
        mono = list(samples)
    if src_rate == TARGET_RATE or not mono:
        return struct.pack(f"<{len(mono)}h", *mono)
    ratio = src_rate / float(TARGET_RATE)
    out_len = max(1, int(len(mono) / ratio))
    out = []
    for i in range(out_len):
        pos = i * ratio
        idx = int(pos)
        if idx + 1 < len(mono):
            frac = pos - idx
            val = int(mono[idx] * (1.0 - frac) + mono[idx + 1] * frac)
        else:
            val = mono[-1]
        out.append(max(-32768, min(32767, val)))
    return struct.pack(f"<{len(out)}h", *out)


def encode_wav_16k_mono(pcm_16k: bytes) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(TARGET_RATE)
        wf.writeframes(pcm_16k)
    return buf.getvalue()


class AudioChunker:
    """Thread-safe VAD-aware speech chunker: flushes after silence pause or max_chunk_sec."""

    def __init__(
        self,
        *,
        track: str,
        out_queue: queue.Queue[tuple[str, bytes]],
        rms_threshold: float = 0.012,
        min_speech_sec: float = 0.8,
        silence_flush_sec: float = 1.8,
        max_chunk_sec: float = 20.0,
    ) -> None:
        self.track = track
        self.out_queue = out_queue
        self.rms_threshold = rms_threshold
        self.min_speech_bytes = int(min_speech_sec * TARGET_RATE * 2)
        self.silence_flush_sec = silence_flush_sec
        self.max_chunk_bytes = int(max_chunk_sec * TARGET_RATE * 2)
        self._lock = threading.Lock()
        self._buf = bytearray()
        self._has_speech = False
        self._last_speech_ts = 0.0

    def feed(self, pcm_16k: bytes) -> None:
        now = time.monotonic()
        rms = pcm16_rms(pcm_16k)
        with self._lock:
            if rms >= self.rms_threshold:
                if not self._has_speech:
                    print(f"[vad:{self.track}] Speech detected (rms={rms:.3f}), capturing...", flush=True)
                self._has_speech = True
                self._last_speech_ts = now
                self._buf.extend(pcm_16k)
            elif self._has_speech:
                self._buf.extend(pcm_16k)
                if now - self._last_speech_ts >= self.silence_flush_sec:
                    self._flush_locked()
            if self._has_speech and len(self._buf) >= self.max_chunk_bytes:
                self._flush_locked()

    def check_idle_flush(self) -> None:
        """Called periodically so Windows WASAPI loopback flushes even when playback goes totally silent."""
        now = time.monotonic()
        with self._lock:
            if self._has_speech and (now - self._last_speech_ts) >= self.silence_flush_sec:
                self._flush_locked()

    def flush(self) -> None:
        with self._lock:
            self._flush_locked()

    def _flush_locked(self) -> None:
        if self._has_speech and len(self._buf) >= self.min_speech_bytes:
            wav_bytes = encode_wav_16k_mono(bytes(self._buf))
            self.out_queue.put((self.track, wav_bytes))
        self._buf.clear()
        self._has_speech = False


def list_windows_devices() -> None:
    import pyaudiowpatch as pyaudio

    pa = pyaudio.PyAudio()
    try:
        wasapi = pa.get_host_api_info_by_type(pyaudio.paWASAPI)
        def_out = pa.get_device_info_by_index(wasapi["defaultOutputDevice"])
        def_in = pa.get_default_input_device_info()
        print(f"Default Output (Speakers): [{def_out['index']}] {def_out['name']} ({int(def_out['defaultSampleRate'])}Hz)")
        print(f"Default Input  (Mic):      [{def_in['index']}] {def_in['name']} ({int(def_in['defaultSampleRate'])}Hz)")
        print("WASAPI Loopback Devices:")
        for lb in pa.get_loopback_device_info_generator():
            mark = " <-- MATCH" if def_out["name"] in lb["name"] else ""
            print(f"  [{lb['index']}] {lb['name']} ({int(lb['defaultSampleRate'])}Hz, {int(lb['maxInputChannels'])}ch){mark}")
    finally:
        pa.terminate()


def capture_windows(
    out_queue: queue.Queue[tuple[str, bytes]],
    stop_event: threading.Event,
    *,
    capture_mic: bool = True,
    capture_loopback: bool = True,
    rms_threshold: float = 0.012,
    max_chunk_sec: float = 20.0,
) -> tuple[list[threading.Thread], Any]:
    try:
        import pyaudiowpatch as pyaudio
    except ImportError as exc:
        raise SystemExit(
            "Windows 音频采集需要 pyaudiowpatch（免虚拟声卡直录系统声音）。请运行：\n"
            "  pip install pyaudiowpatch httpx"
        ) from exc

    pa = pyaudio.PyAudio()
    streams: list[Any] = []
    chunkers: list[AudioChunker] = []

    def _open_cb_stream(device_info: dict[str, Any], track: str) -> None:
        rate = int(device_info["defaultSampleRate"])
        channels = max(1, int(device_info["maxInputChannels"]))
        chunker = AudioChunker(
            track=track,
            out_queue=out_queue,
            rms_threshold=rms_threshold,
            max_chunk_sec=max_chunk_sec,
        )
        chunkers.append(chunker)
        frames_per_buf = max(1024, rate // 5)  # 200ms callback buffers
        print(f"[capture:{track}] Opened '{device_info['name']}' ({rate}Hz, {channels}ch)", flush=True)

        def _callback(in_data, _frame_count, _time_info, _status):
            if in_data:
                pcm_16k = downsample_pcm16_to_16k_mono(in_data, rate, channels)
                chunker.feed(pcm_16k)
            return (None, pyaudio.paComplete if stop_event.is_set() else pyaudio.paContinue)

        stream = pa.open(
            format=pyaudio.paInt16,
            channels=channels,
            rate=rate,
            input=True,
            input_device_index=int(device_info["index"]),
            frames_per_buffer=frames_per_buf,
            stream_callback=_callback,
        )
        stream.start_stream()
        streams.append(stream)

    if capture_loopback:
        wasapi = pa.get_host_api_info_by_type(pyaudio.paWASAPI)
        default_speakers = pa.get_device_info_by_index(wasapi["defaultOutputDevice"])
        loopback_dev = default_speakers
        if not default_speakers.get("isLoopbackDevice"):
            for lb in pa.get_loopback_device_info_generator():
                if default_speakers["name"] in lb["name"]:
                    loopback_dev = lb
                    break
        _open_cb_stream(loopback_dev, "remote")

    if capture_mic:
        default_mic = pa.get_default_input_device_info()
        _open_cb_stream(default_mic, "local")

    def _idle_watcher() -> None:
        try:
            while not stop_event.wait(0.5):
                for ch in chunkers:
                    ch.check_idle_flush()
        finally:
            for s in streams:
                try:
                    s.stop_stream()
                    s.close()
                except Exception:
                    pass
            for ch in chunkers:
                ch.flush()
            try:
                pa.terminate()
            except Exception:
                pass

    t = threading.Thread(target=_idle_watcher, name="wasapi-idle-watcher", daemon=True)
    t.start()
    return [t], pa


def capture_generic_sounddevice(
    out_queue: queue.Queue[tuple[str, bytes]],
    stop_event: threading.Event,
    *,
    device_name: str = "",
    track: str = "mixed",
    rms_threshold: float = 0.012,
    max_chunk_sec: float = 20.0,
) -> list[threading.Thread]:
    try:
        import sounddevice as sd
    except ImportError as exc:
        raise SystemExit(
            "macOS/Linux 音频采集需要 sounddevice。请运行：\n"
            "  pip install sounddevice numpy httpx"
        ) from exc

    chunker = AudioChunker(
        track=track,
        out_queue=out_queue,
        rms_threshold=rms_threshold,
        max_chunk_sec=max_chunk_sec,
    )

    def _run() -> None:
        dev = device_name or None
        print(f"[capture:{track}] Opened sounddevice input={dev or 'default'} (16kHz mono)", flush=True)
        with sd.RawInputStream(
            samplerate=TARGET_RATE,
            channels=1,
            dtype="int16",
            blocksize=TARGET_RATE // 5,
            device=dev,
        ) as stream:
            while not stop_event.is_set():
                data, _overflow = stream.read(TARGET_RATE // 5)
                chunker.feed(bytes(data))
        chunker.flush()

    t = threading.Thread(target=_run, daemon=True)
    t.start()
    return [t]


LOCAL_TOKEN_CACHE = os.path.join(os.path.expanduser("~"), ".config", "scope-feishu", "api-token")


def load_or_fetch_remote_token(ssh_host: str) -> str:
    if os.path.isfile(LOCAL_TOKEN_CACHE):
        cached = open(LOCAL_TOKEN_CACHE, "r", encoding="utf-8").read().strip()
        if cached:
            print(f"[auth] Loaded cached api-token from {LOCAL_TOKEN_CACHE}", flush=True)
            return cached
    last_err = ""
    for attempt in range(1, 4):
        print(f"[ssh] Fetching api-token from {ssh_host} (attempt {attempt}/3)...", flush=True)
        try:
            proc = subprocess.run(
                [
                    "ssh",
                    "-o", "BatchMode=yes",
                    "-o", "ConnectTimeout=6",
                    "-o", "ServerAliveInterval=4",
                    "-o", "ServerAliveCountMax=2",
                    ssh_host,
                    "cat ~/.config/scope-feishu/api-token",
                ],
                capture_output=True,
                text=True,
                timeout=12,
                check=True,
            )
            token = proc.stdout.strip()
            if token:
                os.makedirs(os.path.dirname(LOCAL_TOKEN_CACHE), exist_ok=True)
                with open(LOCAL_TOKEN_CACHE, "w", encoding="utf-8") as fh:
                    fh.write(token + "\n")
                return token
            last_err = "empty token"
        except Exception as exc:
            last_err = str(exc)
            time.sleep(1.0)
    raise SystemExit(f"拉取 api-token 失败（已重试 3 次，请检查 {ssh_host} 网络/代理）：{last_err}")


def start_ssh_tunnel(ssh_host: str, local_port: int, api_url: str, token: str) -> subprocess.Popen:
    last_err = ""
    for attempt in range(1, 4):
        print(f"[ssh] Starting tunnel 127.0.0.1:{local_port} -> {ssh_host}:127.0.0.1:8028 (attempt {attempt}/3)...", flush=True)
        proc = subprocess.Popen(
            [
                "ssh", "-N",
                "-o", "BatchMode=yes",
                "-o", "ConnectTimeout=6",
                "-o", "ServerAliveInterval=10",
                "-o", "ServerAliveCountMax=3",
                "-o", "ExitOnForwardFailure=yes",
                "-L", f"127.0.0.1:{local_port}:127.0.0.1:8028",
                ssh_host,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        deadline = time.monotonic() + 12.0
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                last_err = proc.stderr.read().decode("utf-8", errors="replace").strip() if proc.stderr else f"exit={proc.returncode}"
                break
            try:
                r = httpx.get(f"{api_url}/v1/health", headers={"Authorization": f"Bearer {token}"}, timeout=1.5)
                if r.status_code == 200:
                    return proc
            except Exception:
                pass
            time.sleep(0.3)
        if proc.poll() is None:
            proc.terminate()
            last_err = f"timeout waiting for {api_url}/v1/health"
        time.sleep(1.0)
    raise SystemExit(f"SSH 隧道在 3 次尝试后仍未连通：{last_err}")


def main() -> int:
    ap = argparse.ArgumentParser(description="Zero-Doubao meeting audio companion -> your-scope-host scope-feishud")
    ap.add_argument("--api-url", default="http://127.0.0.1:18028", help="scope-feishud URL (default via SSH forward 18028)")
    ap.add_argument("--ssh", default="", help="Optional SSH host alias (e.g. your-scope-host) to auto-tunnel 18028->8028 and fetch api-token")
    ap.add_argument("--token", default=os.environ.get("SCOPE_FEISHU_API_TOKEN", ""), help="Bearer token")
    ap.add_argument("--topic", default="线上会议", help="Meeting topic")
    ap.add_argument("--repo", default="scope", help="Bound SCOPE repo preset alias")
    ap.add_argument("--auto-tasks", action="store_true", help="Auto-create awaiting-approval SCOPE tasks from extracted action items")
    ap.add_argument("--no-mic", action="store_true", help="Disable local microphone capture")
    ap.add_argument("--no-loopback", action="store_true", help="Disable system playback loopback capture (Windows)")
    ap.add_argument("--device", default="", help="Input device name (macOS/Linux sounddevice)")
    ap.add_argument("--chunk-sec", type=float, default=20.0, help="Max speech chunk duration in seconds (default 20)")
    ap.add_argument("--rms", type=float, default=0.012, help="VAD RMS threshold (default 0.012)")
    ap.add_argument("--duration", type=float, default=0.0, help="Optional auto-stop duration in seconds (0 = run until Ctrl+C)")
    ap.add_argument("--list-devices", action="store_true", help="List detected audio devices and exit")
    args = ap.parse_args()

    if args.list_devices:
        if platform.system() == "Windows":
            list_windows_devices()
        else:
            import sounddevice as sd
            print(sd.query_devices())
        return 0

    tunnel_proc = None
    token = args.token.strip()
    api_url = args.api_url.rstrip("/")

    if args.ssh:
        if not token:
            token = load_or_fetch_remote_token(args.ssh)
        local_port = int(api_url.rsplit(":", 1)[-1])
        tunnel_proc = start_ssh_tunnel(args.ssh, local_port, api_url, token)

    headers = {"Authorization": f"Bearer {token}"} if token else {}
    client = httpx.Client(base_url=api_url, headers=headers, timeout=120.0)

    stop_event = threading.Event()
    signal.signal(signal.SIGINT, lambda *_: stop_event.set())
    signal.signal(signal.SIGTERM, lambda *_: stop_event.set())

    try:
        start_res = client.post(
            "/v1/meetings/start",
            json={"topic": args.topic, "repo": args.repo, "source": "local-audio"},
        )
        start_res.raise_for_status()
        meeting = start_res.json()["meeting"]
        meeting_id = meeting["meeting_id"]
        print(f"[meeting] Started {meeting_id} ({args.topic}, repo=@{args.repo}). Press Ctrl+C to end.", flush=True)

        chunk_queue: queue.Queue[tuple[str, bytes]] = queue.Queue()
        watcher_threads: list[threading.Thread] = []
        if platform.system() == "Windows":
            watcher_threads, _pa = capture_windows(
                chunk_queue,
                stop_event,
                capture_mic=not args.no_mic,
                capture_loopback=not args.no_loopback,
                rms_threshold=args.rms,
                max_chunk_sec=args.chunk_sec,
            )
        else:
            watcher_threads = capture_generic_sounddevice(
                chunk_queue,
                stop_event,
                device_name=args.device,
                rms_threshold=args.rms,
                max_chunk_sec=args.chunk_sec,
            )

        if args.duration > 0:
            timer = threading.Timer(args.duration, stop_event.set)
            timer.daemon = True
            timer.start()

        seq = 0
        while not stop_event.is_set() or not chunk_queue.empty():
            if stop_event.is_set():
                for wt in watcher_threads:
                    wt.join(timeout=2.0)
            try:
                track, wav_bytes = chunk_queue.get(timeout=0.5)
            except queue.Empty:
                continue
            seq += 1
            print(f"[upload #{seq}] track={track} bytes={len(wav_bytes)} -> analyzing via agy...", flush=True)
            for up_try in range(2):
                try:
                    if args.ssh and tunnel_proc is not None and tunnel_proc.poll() is not None:
                        print("[ssh] Tunnel dropped, reconnecting...", flush=True)
                        local_port = int(api_url.rsplit(":", 1)[-1])
                        tunnel_proc = start_ssh_tunnel(args.ssh, local_port, api_url, token)
                    resp = client.post(
                        f"/v1/meetings/{meeting_id}/audio-chunk",
                        json={
                            "seq": seq,
                            "speaker_track": track,
                            "audio_b64": base64.b64encode(wav_bytes).decode("ascii"),
                            "auto_create_tasks": bool(args.auto_tasks),
                        },
                    )
                    resp.raise_for_status()
                    data = resp.json()
                    tr = data.get("transcript") or ""
                    if tr:
                        print(f"  [{track}] {tr}", flush=True)
                    for d in data.get("decisions") or []:
                        print(f"  [决策] {d}", flush=True)
                    for t in data.get("created_tasks") or []:
                        print(f"  [已建任务] {t.get('id')} ({t.get('status')}): {t.get('title')}", flush=True)
                    break
                except httpx.ConnectError as exc:
                    if args.ssh and up_try == 0:
                        print(f"  [ssh] Connection lost ({exc}), restarting tunnel and retrying...", flush=True)
                        if tunnel_proc is not None and tunnel_proc.poll() is None:
                            tunnel_proc.terminate()
                        local_port = int(api_url.rsplit(":", 1)[-1])
                        tunnel_proc = start_ssh_tunnel(args.ssh, local_port, api_url, token)
                        continue
                    print(f"  [error] chunk #{seq} failed: {exc}", flush=True)
                except Exception as exc:
                    print(f"  [error] chunk #{seq} failed: {exc}", flush=True)
                    break

        print(f"[meeting] Ending {meeting_id}...", flush=True)
        client.post(f"/v1/meetings/{meeting_id}/end", json={})
        print("[meeting] Done. You can run /minutes in Feishu or SCOPE panel to export Cloud Doc.", flush=True)
    finally:
        client.close()
        if tunnel_proc is not None:
            tunnel_proc.terminate()
    return 0


if __name__ == "__main__":
    sys.exit(main())
