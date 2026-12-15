#!/usr/bin/env python3
"""
KaliCode Independent Local ASR Worker (sherpa-onnx SenseVoice-Small int8)
- Isolated process from Node.js Daemon (zero crash blast radius)
- Lazy-loads model on first transcription request
- Automatically unloads ONNX model after Idle TTL to save mobile RAM/battery
"""
import base64
import gc
import io
import json
import os
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np

MODEL_DIR = os.environ.get("ASR_MODEL_DIR", "/opt/kalicode-asr/models/sense-voice-int8")
PORT = int(os.environ.get("ASR_WORKER_PORT", "8789"))
IDLE_TTL_SEC = int(os.environ.get("ASR_IDLE_TTL_SEC", "600"))
NUM_THREADS = int(os.environ.get("ASR_NUM_THREADS", "4"))

_lock = threading.Lock()
_infer_lock = threading.Lock()
_recognizer = None
_last_used_at = 0.0
_started_at = time.time()


def get_rss_mb() -> float:
    try:
        with open("/proc/self/statm", "r", encoding="utf-8") as f:
            rss_pages = int(f.read().split()[1])
        return round((rss_pages * os.sysconf("SC_PAGE_SIZE")) / (1024 * 1024), 1)
    except Exception:
        return 0.0


def model_files_ready() -> bool:
    return (
        os.path.isfile(os.path.join(MODEL_DIR, "model.int8.onnx"))
        and os.path.isfile(os.path.join(MODEL_DIR, "tokens.txt"))
    )


def ensure_recognizer():
    global _recognizer, _last_used_at
    with _lock:
        _last_used_at = time.time()
        if _recognizer is not None:
            return _recognizer
        if not model_files_ready():
            raise RuntimeError(f"SenseVoice model files not found in {MODEL_DIR}")
        import sherpa_onnx

        _recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=os.path.join(MODEL_DIR, "model.int8.onnx"),
            tokens=os.path.join(MODEL_DIR, "tokens.txt"),
            num_threads=NUM_THREADS,
            use_itn=True,
            language="auto",
            debug=False,
        )
        return _recognizer


def mark_used() -> None:
    global _last_used_at
    with _lock:
        _last_used_at = time.time()


def unload_recognizer() -> bool:
    global _recognizer, _last_used_at
    # Acquire inference lock first so we never release the model mid-transcription.
    with _infer_lock:
        with _lock:
            if _recognizer is None:
                return False
            _recognizer = None
            _last_used_at = 0.0
            gc.collect()
            return True


def idle_reaper_loop():
    while True:
        time.sleep(15)
        if IDLE_TTL_SEC <= 0:
            continue
        with _infer_lock:
            with _lock:
                if _recognizer is not None and _last_used_at > 0:
                    if (time.time() - _last_used_at) >= IDLE_TTL_SEC:
                        _recognizer = None
                        _last_used_at = 0.0
                        gc.collect()


def decode_wav_to_float32(wav_bytes: bytes):
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        sample_rate = wf.getframerate()
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)

    if sampwidth == 2:
        samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif sampwidth == 4:
        samples = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
    elif sampwidth == 1:
        samples = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        raise ValueError(f"Unsupported WAV sample width: {sampwidth}")

    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)

    duration = len(samples) / float(sample_rate) if sample_rate > 0 else 0.0
    return sample_rate, samples, duration


def trim_silence(samples: np.ndarray, sample_rate: int, threshold: float = 0.008) -> np.ndarray:
    if len(samples) == 0:
        return samples
    mask = np.abs(samples) > threshold
    if not np.any(mask):
        return samples
    indices = np.where(mask)[0]
    pad = int(sample_rate * 0.15)
    start = max(0, int(indices[0]) - pad)
    end = min(len(samples), int(indices[-1]) + pad)
    return samples[start:end]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def _send_json(self, code: int, payload: dict):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/health":
            idle_sec = round(time.time() - _last_used_at, 1) if _last_used_at > 0 else 0
            self._send_json(
                200,
                {
                    "ok": True,
                    "pid": os.getpid(),
                    "engine": "sherpa-onnx-sense-voice-int8",
                    "modelReady": model_files_ready(),
                    "loaded": _recognizer is not None,
                    "rssMb": get_rss_mb(),
                    "idleSec": idle_sec,
                    "idleTtlSec": IDLE_TTL_SEC,
                    "uptimeSec": round(time.time() - _started_at, 1),
                },
            )
            return
        self._send_json(404, {"error": "not found"})

    def do_POST(self):
        if self.path == "/unload":
            was_loaded = unload_recognizer()
            self._send_json(200, {"ok": True, "unloaded": was_loaded, "rssMb": get_rss_mb()})
            return

        if self.path == "/warmup":
            try:
                t0 = time.time()
                with _infer_lock:
                    ensure_recognizer()
                self._send_json(
                    200,
                    {"ok": True, "loaded": True, "elapsedMs": round((time.time() - t0) * 1000), "rssMb": get_rss_mb()},
                )
            except Exception as e:
                self._send_json(500, {"error": str(e)})
            return

        if self.path == "/transcribe":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 25 * 1024 * 1024:
                    self._send_json(400, {"error": "Invalid audio payload size"})
                    return
                body = self.rfile.read(length)
                ct = self.headers.get("Content-Type", "")
                if "application/json" in ct:
                    parsed = json.loads(body.decode("utf-8"))
                    wav_bytes = base64.b64decode(parsed.get("audioBase64", ""))
                else:
                    wav_bytes = body

                t0 = time.time()
                sr, samples, duration = decode_wav_to_float32(wav_bytes)
                samples = trim_silence(samples, sr)
                with _infer_lock:
                    rec = ensure_recognizer()
                    stream = rec.create_stream()
                    stream.accept_waveform(sr, samples)
                    rec.decode_stream(stream)
                    text = (stream.result.text or "").strip()
                mark_used()
                elapsed_ms = round((time.time() - t0) * 1000)
                self._send_json(
                    200,
                    {
                        "text": text,
                        "durationSec": round(duration, 2),
                        "elapsedMs": elapsed_ms,
                        "rssMb": get_rss_mb(),
                    },
                )
            except Exception as e:
                self._send_json(500, {"error": str(e)})
            return

        self._send_json(404, {"error": "not found"})


def main():
    t = threading.Thread(target=idle_reaper_loop, daemon=True)
    t.start()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"[KaliCode ASR Worker] Listening on 127.0.0.1:{PORT} (modelReady={model_files_ready()}, ttl={IDLE_TTL_SEC}s)", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
