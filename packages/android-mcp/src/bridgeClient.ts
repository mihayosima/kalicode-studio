import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AndroidMcpConfig } from '@kalicode/shared';

export const CHANNEL_A_BASE = process.env.KALICODE_ANDROID_BRIDGE_A ?? 'http://127.0.0.1:8790';
export const CHANNEL_B_BASE = process.env.KALICODE_ANDROID_BRIDGE_B ?? 'http://127.0.0.1:8791';

interface LocalDaemonConfig {
  token?: string;
  androidMcp?: AndroidMcpConfig;
}

export function loadLocalConfig(): LocalDaemonConfig {
  const dataDir = process.env.KALICODE_DATA_DIR || path.join(os.homedir(), '.kalicode');
  const cfgPath = path.join(dataDir, 'config.json');
  try {
    if (fs.existsSync(cfgPath)) {
      return JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as LocalDaemonConfig;
    }
  } catch {
    // ignore
  }
  return {};
}

export function loadMcpConfig(): AndroidMcpConfig {
  const cfg = loadLocalConfig();
  return (
    cfg.androidMcp ?? {
      enabled: false,
      tier1Readonly: true,
      tier2AppLink: false,
      tier3UiControl: false,
    }
  );
}

function getBridgeToken(): string {
  return process.env.KALICODE_TOKEN || loadLocalConfig().token || '';
}

async function callChannel<T = any>(
  baseUrl: string,
  channelName: string,
  method: 'GET' | 'POST',
  endpoint: string,
  body?: Record<string, any>,
  timeoutMs = 15_000
): Promise<T> {
  const token = getBridgeToken();
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (method === 'POST') headers['Content-Type'] = 'application/json';
  let resp: Response;
  try {
    resp = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers,
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${channelName} (${baseUrl}) unreachable: ${msg}`);
  }
  const raw = await resp.text();
  let parsed: any = {};
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    parsed = { ok: false, error: raw };
  }
  if (!resp.ok) {
    const errMsg = typeof parsed.error === 'string' ? parsed.error : `HTTP ${resp.status}`;
    throw new Error(`${channelName} ${endpoint} failed (${resp.status}): ${errMsg}`);
  }
  return parsed as T;
}

export function callChannelA<T = any>(
  method: 'GET' | 'POST',
  endpoint: string,
  body?: Record<string, any>,
  timeoutMs = 15_000
): Promise<T> {
  return callChannel<T>(CHANNEL_A_BASE, 'Channel A (App Bridge :8790)', method, endpoint, body, timeoutMs);
}

export function callChannelB<T = any>(
  method: 'GET' | 'POST',
  endpoint: string,
  body?: Record<string, any>,
  timeoutMs = 20_000
): Promise<T> {
  return callChannel<T>(CHANNEL_B_BASE, 'Channel B (Host Root Daemon :8791)', method, endpoint, body, timeoutMs);
}

export async function probeChannelHealth(): Promise<{ channelA: any; channelB: any }> {
  const [a, b] = await Promise.all([
    callChannelA('GET', '/health', undefined, 2500).catch((e: unknown) => ({
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    })),
    callChannelB('GET', '/health', undefined, 2500).catch((e: unknown) => ({
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    })),
  ]);
  return { channelA: a, channelB: b };
}
