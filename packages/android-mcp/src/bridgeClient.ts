import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AndroidMcpConfig } from '@kalicode/shared';

export const BRIDGE_BASE =
  process.env.KALICODE_ANDROID_BRIDGE ??
  process.env.KALICODE_ANDROID_BRIDGE_A ??
  'http://127.0.0.1:8790';

interface LocalDaemonConfig {
  token?: string;
  androidMcp?: AndroidMcpConfig;
}

let cachedConfig: { path: string; mtimeMs: number; data: LocalDaemonConfig } | null = null;

export function loadLocalConfig(): LocalDaemonConfig {
  const dataDir = process.env.KALICODE_DATA_DIR || path.join(os.homedir(), '.kalicode');
  const cfgPath = path.join(dataDir, 'config.json');
  try {
    const st = fs.statSync(cfgPath);
    if (cachedConfig && cachedConfig.path === cfgPath && cachedConfig.mtimeMs === st.mtimeMs) {
      return cachedConfig.data;
    }
    const data = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as LocalDaemonConfig;
    cachedConfig = { path: cfgPath, mtimeMs: st.mtimeMs, data };
    return data;
  } catch {
    cachedConfig = null;
    return {};
  }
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

export async function callBridge<T = any>(
  method: 'GET' | 'POST',
  endpoint: string,
  body?: Record<string, any>,
  timeoutMs = 20_000
): Promise<T> {
  const token = getBridgeToken();
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (method === 'POST') headers['Content-Type'] = 'application/json';

  let resp: Response;
  try {
    resp = await fetch(`${BRIDGE_BASE}${endpoint}`, {
      method,
      headers,
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Android Bridge (${BRIDGE_BASE}) unreachable: ${msg}`);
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
    throw new Error(`Android Bridge ${endpoint} failed (${resp.status}): ${errMsg}`);
  }
  return parsed as T;
}

// Legacy aliases kept for compatibility with tool modules
export const callChannelA = callBridge;
export const callChannelB = callBridge;

export async function probeBridgeHealth(): Promise<Record<string, any>> {
  return callBridge('GET', '/health', undefined, 2500).catch((e: unknown) => ({
    ok: false,
    error: e instanceof Error ? e.message : String(e),
  }));
}
