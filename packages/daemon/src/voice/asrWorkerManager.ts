import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import type { AsrWorkerStatus, RuntimeProcessInfo } from '@kalicode/shared';
import type { ConfigStore } from '../config/store.js';

export class AsrWorkerManager {
  private proc: ChildProcess | null = null;
  private startedAt = 0;
  private starting: Promise<boolean> | null = null;
  private readonly workerScript: string;
  private readonly modelDir: string;
  private readonly pylibsDir: string;

  constructor(private readonly store: ConfigStore) {
    this.workerScript = process.env.ASR_WORKER_SCRIPT ?? '/opt/kalicode-asr/worker.py';
    this.modelDir = process.env.ASR_MODEL_DIR ?? '/opt/kalicode-asr/models/sense-voice-int8';
    this.pylibsDir = process.env.ASR_PYLIBS_DIR ?? '/opt/kalicode-asr/pylibs';
  }

  private getBaseUrl(): string {
    return `http://127.0.0.1:${this.store.get().asrWorkerPort}`;
  }

  isInstalled(): boolean {
    return (
      fs.existsSync(this.workerScript) &&
      fs.existsSync(`${this.modelDir}/model.int8.onnx`) &&
      fs.existsSync(`${this.modelDir}/tokens.txt`)
    );
  }

  async ensureRunning(): Promise<boolean> {
    if (this.starting) return this.starting;
    this.starting = this.ensureRunningInternal().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async ensureRunningInternal(): Promise<boolean> {
    const health = await this.probeHealth();
    if (health) return true;
    if (!fs.existsSync(this.workerScript)) return false;

    const cfg = this.store.get();
    const stderrBuf: string[] = [];
    const proc = spawn('python3', [this.workerScript], {
      env: {
        ...process.env,
        PYTHONPATH: this.pylibsDir,
        ASR_MODEL_DIR: this.modelDir,
        ASR_WORKER_PORT: String(cfg.asrWorkerPort),
        ASR_IDLE_TTL_SEC: String(cfg.asrIdleTtlSec),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf.push(chunk.toString('utf-8'));
      if (stderrBuf.length > 20) stderrBuf.shift();
    });
    this.proc = proc;
    this.startedAt = Date.now();
    let spawnFailed = false;
    proc.on('error', (err) => {
      spawnFailed = true;
      console.error('[ASR] spawn error:', err.message);
      if (this.proc === proc) this.proc = null;
    });
    proc.on('close', (code) => {
      if (code && code !== 0 && stderrBuf.length > 0) {
        console.error(`[ASR] exited code=${code}:`, stderrBuf.join('').slice(-500));
      }
      if (this.proc === proc) this.proc = null;
    });

    // Wait up to 15s for cold Python + numpy/sherpa-onnx import on mobile flash
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (await this.probeHealth()) return true;
      if (spawnFailed) return false;
    }
    return false;
  }

  private async probeHealth(): Promise<Record<string, unknown> | null> {
    try {
      const resp = await fetch(`${this.getBaseUrl()}/health`, { signal: AbortSignal.timeout(1200) });
      if (!resp.ok) return null;
      return (await resp.json()) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  async getStatus(): Promise<AsrWorkerStatus> {
    const h = await this.probeHealth();
    const cfg = this.store.get();
    if (!h) {
      return {
        running: false,
        engine: 'sherpa-onnx-sense-voice-int8',
        modelReady: this.isInstalled(),
        loaded: false,
        rssMb: 0,
        idleSec: 0,
        idleTtlSec: cfg.asrIdleTtlSec,
      };
    }
    return {
      running: true,
      pid: typeof h.pid === 'number' ? h.pid : this.proc?.pid,
      engine: String(h.engine ?? 'sherpa-onnx-sense-voice-int8'),
      modelReady: Boolean(h.modelReady),
      loaded: Boolean(h.loaded),
      rssMb: Number(h.rssMb ?? 0),
      idleSec: Number(h.idleSec ?? 0),
      idleTtlSec: Number(h.idleTtlSec ?? cfg.asrIdleTtlSec),
    };
  }

  async getProcessInfo(): Promise<RuntimeProcessInfo | null> {
    const st = await this.getStatus();
    if (!st.running || !st.pid) return null;
    return {
      id: 'asr-worker',
      kind: 'asr-worker',
      pid: st.pid,
      label: st.loaded ? '本地语音引擎 (模型已加载)' : '本地语音引擎 (待机)',
      status: st.loaded ? 'loaded' : 'standby',
      startedAt: this.startedAt || Date.now(),
      idleSec: st.idleSec,
      rssMb: st.rssMb,
    };
  }

  async transcribeWavBase64(audioBase64: string): Promise<{ text: string; durationSec: number; elapsedMs: number; rssMb: number }> {
    const ok = await this.ensureRunning();
    if (!ok) {
      throw new Error('本地语音引擎未就绪（请确认 SenseVoice 模型已部署）');
    }
    const resp = await fetch(`${this.getBaseUrl()}/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64 }),
      signal: AbortSignal.timeout(45000),
    });
    const raw = await resp.text();
    let json: {
      text?: string;
      durationSec?: number;
      elapsedMs?: number;
      rssMb?: number;
      error?: string;
    } = {};
    try {
      json = JSON.parse(raw) as typeof json;
    } catch {
      if (!resp.ok) {
        throw new Error(`ASR 转写失败 (HTTP ${resp.status}): ${raw.slice(0, 120)}`);
      }
    }
    if (!resp.ok) {
      throw new Error(json.error ?? `ASR 转写失败 (HTTP ${resp.status})`);
    }
    return {
      text: json.text ?? '',
      durationSec: json.durationSec ?? 0,
      elapsedMs: json.elapsedMs ?? 0,
      rssMb: json.rssMb ?? 0,
    };
  }

  async unloadModel(): Promise<boolean> {
    try {
      const resp = await fetch(`${this.getBaseUrl()}/unload`, {
        method: 'POST',
        signal: AbortSignal.timeout(3000),
      });
      return resp.ok;
    } catch {
      return false;
    }
  }

  async warmup(): Promise<boolean> {
    const ok = await this.ensureRunning();
    if (!ok) return false;
    try {
      const resp = await fetch(`${this.getBaseUrl()}/warmup`, {
        method: 'POST',
        signal: AbortSignal.timeout(30000),
      });
      return resp.ok;
    } catch {
      return false;
    }
  }

  async stopWorker(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    if (proc && proc.exitCode === null) {
      try {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              if (proc.exitCode === null) proc.kill('SIGKILL');
            } catch {
              // ignore
            }
            resolve();
          }, 2000);
          proc.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
          proc.kill('SIGTERM');
        });
        return;
      } catch {
        // fall through to probe/kill by pid
      }
    }
    // Also handle a worker that was discovered via health probe (no local child handle,
    // e.g. leftover worker from a previous daemon process).
    const health = await this.probeHealth();
    const pid = typeof health?.pid === 'number' ? health.pid : null;
    if (pid && pid > 1 && pid !== process.pid) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // ignore
      }
    }
  }
}
