import crypto from 'node:crypto';
import type { ConfigStore } from '../config/store.js';

const DEEPSEEK_ASR_ENDPOINT = 'https://api.deepseek.com/v1/tools/asr';
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;

export interface CloudAsrResult {
  text: string;
  durationSec: number;
  elapsedMs: number;
  provider: 'deepseek-cloud';
}

function buildMultipartWav(wavBytes: Buffer): { body: Buffer; contentType: string } {
  const boundary = `kalicode-asr-${crypto.randomUUID()}`;
  const header = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    body: Buffer.concat([header, wavBytes, footer]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export class DeepSeekCloudAsr {
  constructor(private readonly store: ConfigStore) {}

  private resolveApiKey(): string {
    const env = this.store.getClaudeSettingsEnv();
    return (env.ANTHROPIC_AUTH_TOKEN || process.env.DEEPSEEK_API_KEY || '').trim();
  }

  isConfigured(): boolean {
    return this.resolveApiKey().length > 0;
  }

  async transcribeWavBase64(audioBase64: string, externalSignal?: AbortSignal): Promise<CloudAsrResult> {
    const apiKey = this.resolveApiKey();
    if (!apiKey) {
      throw new Error('未配置 DeepSeek API Key，请检查凭据或在设置中手动切换本地离线语音');
    }

    const maxBase64Chars = Math.ceil((MAX_AUDIO_BYTES * 4) / 3) + 16;
    if (audioBase64.length > maxBase64Chars) {
      throw new Error('录音文件超过 8 MB 上限，请分段说话');
    }
    const wavBytes = Buffer.from(audioBase64, 'base64');
    if (wavBytes.byteLength < 44) {
      throw new Error('录音音频为空或格式无效');
    }
    if (wavBytes.byteLength > MAX_AUDIO_BYTES) {
      throw new Error('录音文件超过 8 MB 上限，请分段说话');
    }

    const { body, contentType } = buildMultipartWav(wavBytes);
    const timeoutAc = new AbortController();
    const timer = setTimeout(() => timeoutAc.abort(), REQUEST_TIMEOUT_MS);
    const onExternalAbort = () => timeoutAc.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        throw new Error('语音识别已取消');
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const started = Date.now();
    try {
      const resp = await fetch(DEEPSEEK_ASR_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': contentType,
        },
        body: new Uint8Array(body),
        redirect: 'error',
        signal: timeoutAc.signal,
      });

      const elapsedMs = Date.now() - started;
      if (resp.status === 401) {
        throw new Error('DeepSeek API Key 无效或已过期');
      }
      if (resp.status === 402) {
        throw new Error('DeepSeek 账户额度不足，可手动切换本地离线语音');
      }
      if (resp.status === 429 || resp.status === 503) {
        throw new Error('DeepSeek 语音服务繁忙或限流，请稍后重试');
      }
      if (resp.status === 400 || resp.status === 413) {
        throw new Error('音频格式无效或时长超限');
      }
      if (!resp.ok) {
        throw new Error(`云端语音服务异常 (HTTP ${resp.status})`);
      }

      const json = (await resp.json()) as {
        text?: string;
        duration_ms?: number;
        error?: { message?: string };
      };
      if (typeof json.text !== 'string') {
        throw new Error(json.error?.message || '云端语音返回格式异常');
      }

      const estimatedSec = Math.max(0, (wavBytes.byteLength - 44) / 32000);
      const durationSec = typeof json.duration_ms === 'number' ? json.duration_ms / 1000 : estimatedSec;
      return {
        text: json.text.trim(),
        durationSec,
        elapsedMs,
        provider: 'deepseek-cloud',
      };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        if (externalSignal?.aborted) throw new Error('语音识别已取消');
        throw new Error('云端语音连接超时，请检查网络或手动切换本地离线语音');
      }
      if (err instanceof Error && /DeepSeek|音频|云端|离线|取消/.test(err.message)) {
        throw err;
      }
      throw new Error('无法连接 DeepSeek 云端语音，请检查网络或手动切换本地离线语音');
    } finally {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}
