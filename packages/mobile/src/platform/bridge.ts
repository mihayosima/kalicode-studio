import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import type { ClientPreferences, HostProfile } from '@kalicode/shared';

interface KaliBridgeNativePlugin {
  ensureDaemonRunning(): Promise<{ started: boolean; message?: string }>;
  ensureAndroidBridge(): Promise<{ ok: boolean; rootAvailable: boolean }>;
  startKeepAlive(opts?: { title?: string; text?: string }): Promise<{ active: boolean }>;
  stopKeepAlive(): Promise<{ active: boolean }>;
  vibrate(opts?: { style?: 'light' | 'medium' | 'heavy' }): Promise<void>;
  setSystemBars(opts: { dark: boolean; fullscreen?: boolean }): Promise<void>;
  minimizeApp(): Promise<void>;
  consumePendingOpenSession(): Promise<{ sessionId?: string; workspaceId?: string; timestamp?: number }>;
  startRecording(opts?: { streaming?: boolean }): Promise<{ recording: boolean }>;
  cancelRecording(): Promise<{ cancelled: boolean }>;
  stopRecording(): Promise<{ audioBase64: string; durationMs: number }>;
  addListener(
    eventName: 'voiceLevel',
    cb: (data: { level: number; elapsedMs: number }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'voicePartial',
    cb: (data: { text: string; elapsedMs: number }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'androidBack',
    cb: (data: { timestamp: number }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'openSession',
    cb: (data: { sessionId: string; workspaceId?: string; timestamp?: number }) => void
  ): Promise<PluginListenerHandle>;
}

const KaliBridgeNative = registerPlugin<KaliBridgeNativePlugin>('KaliBridge');

export interface StartVoiceOptions {
  streaming?: boolean;
  onLevel?: (level: number, elapsedMs: number) => void;
  onPartial?: (text: string, elapsedMs: number) => void;
}

export interface PlatformBridge {
  readonly kind: 'web' | 'capacitor';
  openExternalUrl(url: string): void;
  copyText(text: string): Promise<void>;
  haptic(style?: 'light' | 'medium' | 'heavy'): void;
  setSystemBars(dark: boolean, fullscreen: boolean): void;
  minimizeApp(): void;
  onAndroidBack(cb: () => void): () => void;
  onOpenSession(cb: (target: { sessionId: string; workspaceId?: string }) => void): () => void;
  consumePendingOpenSession(): Promise<{ sessionId: string; workspaceId?: string } | null>;
  ensureLocalDaemonRunning(): Promise<boolean>;
  ensureAndroidBridgeRunning(): Promise<{ ok: boolean; rootAvailable: boolean }>;
  startKeepAlive(): Promise<void>;
  stopKeepAlive(): Promise<void>;
  startVoiceRecording(opts?: StartVoiceOptions): Promise<void>;
  cancelVoiceRecording(): Promise<void>;
  stopVoiceRecording(): Promise<{ audioBase64: string; durationMs: number }>;
  loadHosts(): HostProfile[];
  saveHosts(hosts: HostProfile[]): void;
  getActiveHostId(): string;
  setActiveHostId(id: string): void;
  loadPreferences(): ClientPreferences;
  savePreferences(prefs: ClientPreferences): void;
  loadSessionLastSeq(sessionId: string): number;
  saveSessionLastSeq(sessionId: string, seq: number): void;
  loadLastWorkspaceId(): string | null;
  saveLastWorkspaceId(id: string | null): void;
}

const KEYS = {
  hosts: 'kalicode.hosts.v1',
  activeHost: 'kalicode.activeHost.v1',
  prefs: 'kalicode.clientPrefs.v4',
  legacyPrefsV3: 'kalicode.clientPrefs.v3',
  legacyPrefsV2: 'kalicode.clientPrefs.v2',
  lastWs: 'kalicode.lastWorkspace.v1',
  seqPrefix: 'kalicode.seq.',
};

const DEFAULT_PREFS: ClientPreferences = {
  glossary: [
    { from: '瑞艾克特', to: 'React' },
    { from: '维特', to: 'Vite' },
    { from: '帕斯格瑞斯', to: 'PostgreSQL' },
    { from: '发斯特API', to: 'FastAPI' },
  ],
  calibrationMode: 'faithful',
  asrProvider: 'deepseek-cloud',
  voicePostProcessMode: 'raw',
  voiceAutoSend: false,
  hapticsEnabled: true,
  fullscreenImmersive: true,
  defaultLanding: 'hub',
  fontSize: 'md',
  theme: 'dark',
  customTemplates: [
    { id: 'tpl-fix', name: '排错修复', prompt: '请定位以下问题的根因并直接修复，完成后运行测试验证：\n' },
    { id: 'tpl-review', name: '代码审查', prompt: '请审查当前工作区改动，指出潜在 bug 与可优化点，暂不改文件。' },
  ],
};

function isNativeApp(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

function defaultHost(): HostProfile {
  const native = isNativeApp();
  const origin =
    !native && typeof window !== 'undefined' && window.location.origin.startsWith('http')
      ? window.location.origin
      : 'http://127.0.0.1:8787';
  return {
    id: 'local-default',
    name: '本机 Kali',
    baseUrl: origin,
    token: '',
    description: '127.0.0.1:8787',
  };
}

class WebWavRecorder {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private processor: ScriptProcessorNode | null = null;
  private chunks: Float32Array[] = [];
  private startedAt = 0;

  async start(onLevel?: (level: number, elapsedMs: number) => void): Promise<void> {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    this.ctx = new AudioContext({ sampleRate: 16000 });
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.processor = this.ctx.createScriptProcessor(2048, 1, 1);
    this.chunks = [];
    this.startedAt = Date.now();
    this.processor.onaudioprocess = (ev) => {
      const ch = ev.inputBuffer.getChannelData(0);
      this.chunks.push(new Float32Array(ch));
      if (onLevel) {
        let sum = 0;
        for (let i = 0; i < ch.length; i++) sum += ch[i] * ch[i];
        const rms = Math.sqrt(sum / ch.length);
        onLevel(Math.min(1, rms * 5.5), Date.now() - this.startedAt);
      }
    };
    src.connect(this.processor);
    this.processor.connect(this.ctx.destination);
  }

  async cancel(): Promise<void> {
    this.processor?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    await this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.stream = null;
    this.processor = null;
    this.chunks = [];
  }

  async stop(): Promise<{ audioBase64: string; durationMs: number }> {
    const durationMs = Date.now() - this.startedAt;
    const sr = this.ctx?.sampleRate ?? 16000;
    this.processor?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    await this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.stream = null;
    this.processor = null;

    const totalLen = this.chunks.reduce((acc, c) => acc + c.length, 0);
    const pcm = new Int16Array(totalLen);
    let offset = 0;
    for (const c of this.chunks) {
      for (let i = 0; i < c.length; i++) {
        const s = Math.max(-1, Math.min(1, c[i]));
        pcm[offset++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
    }
    const wavBuf = new ArrayBuffer(44 + pcm.byteLength);
    const view = new DataView(wavBuf);
    const writeStr = (o: number, s: string) => {
      for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + pcm.byteLength, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sr, true);
    view.setUint32(28, sr * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, pcm.byteLength, true);
    new Uint8Array(wavBuf, 44).set(new Uint8Array(pcm.buffer));

    const bytes = new Uint8Array(wavBuf);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return { audioBase64: btoa(bin), durationMs };
  }
}

class UnifiedPlatformBridge implements PlatformBridge {
  public readonly kind: 'web' | 'capacitor' = isNativeApp() ? 'capacitor' : 'web';
  private levelListener: PluginListenerHandle | null = null;
  private partialListener: PluginListenerHandle | null = null;
  private webRecorder = new WebWavRecorder();

  openExternalUrl(url: string): void {
    if (this.kind === 'capacitor') {
      void Browser.open({ url }).catch(() => window.open(url, '_blank', 'noopener,noreferrer'));
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  async copyText(text: string): Promise<void> {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch {
        // fallback below for HTTP/non-focused WebView contexts
      }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } finally {
      document.body.removeChild(ta);
    }
  }

  haptic(style: 'light' | 'medium' | 'heavy' = 'light'): void {
    const prefs = this.loadPreferences();
    if (!prefs.hapticsEnabled) return;
    if (this.kind === 'capacitor') {
      void KaliBridgeNative.vibrate({ style }).catch(() => {});
    } else if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      const ms = style === 'heavy' ? 25 : style === 'medium' ? 14 : 8;
      navigator.vibrate(ms);
    }
  }

  setSystemBars(dark: boolean, fullscreen: boolean): void {
    if (this.kind === 'capacitor') {
      void KaliBridgeNative.setSystemBars({ dark, fullscreen }).catch(() => {});
    }
  }

  minimizeApp(): void {
    if (this.kind === 'capacitor') {
      void KaliBridgeNative.minimizeApp().catch(() => {});
    }
  }

  onAndroidBack(cb: () => void): () => void {
    if (this.kind !== 'capacitor') return () => {};
    let handle: PluginListenerHandle | null = null;
    let disposed = false;
    void KaliBridgeNative.addListener('androidBack', () => {
      if (!disposed) cb();
    }).then((h) => {
      if (disposed) void h.remove();
      else handle = h;
    });
    return () => {
      disposed = true;
      if (handle) void handle.remove();
    };
  }

  onOpenSession(cb: (target: { sessionId: string; workspaceId?: string }) => void): () => void {
    if (this.kind !== 'capacitor') return () => {};
    let handle: PluginListenerHandle | null = null;
    let disposed = false;
    void KaliBridgeNative.addListener('openSession', (data) => {
      if (!disposed && data?.sessionId) {
        cb({ sessionId: data.sessionId, workspaceId: data.workspaceId });
      }
    }).then((h) => {
      if (disposed) void h.remove();
      else handle = h;
    });
    return () => {
      disposed = true;
      if (handle) void handle.remove();
    };
  }

  async consumePendingOpenSession(): Promise<{ sessionId: string; workspaceId?: string } | null> {
    if (this.kind !== 'capacitor') return null;
    try {
      const res = await KaliBridgeNative.consumePendingOpenSession();
      if (res?.sessionId) {
        return { sessionId: res.sessionId, workspaceId: res.workspaceId };
      }
    } catch {
      // ignore
    }
    return null;
  }

  async ensureLocalDaemonRunning(): Promise<boolean> {
    if (this.kind !== 'capacitor') return false;
    try {
      const res = await KaliBridgeNative.ensureDaemonRunning();
      return Boolean(res?.started);
    } catch {
      return false;
    }
  }

  async ensureAndroidBridgeRunning(): Promise<{ ok: boolean; rootAvailable: boolean }> {
    if (this.kind !== 'capacitor') return { ok: false, rootAvailable: false };
    try {
      return await KaliBridgeNative.ensureAndroidBridge();
    } catch {
      return { ok: false, rootAvailable: false };
    }
  }

  async startKeepAlive(): Promise<void> {
    if (this.kind !== 'capacitor') return;
    try {
      await KaliBridgeNative.startKeepAlive({
        title: 'KaliCode Studio 运行中',
        text: '下拉通知栏可一键停止全部后台任务',
      });
    } catch {
      // ignore
    }
  }

  async stopKeepAlive(): Promise<void> {
    if (this.kind !== 'capacitor') return;
    try {
      await KaliBridgeNative.stopKeepAlive();
    } catch {
      // ignore
    }
  }

  private async clearVoiceListeners(): Promise<void> {
    if (this.levelListener) {
      await this.levelListener.remove().catch(() => {});
      this.levelListener = null;
    }
    if (this.partialListener) {
      await this.partialListener.remove().catch(() => {});
      this.partialListener = null;
    }
  }

  async startVoiceRecording(opts?: StartVoiceOptions): Promise<void> {
    if (this.kind === 'capacitor') {
      await this.clearVoiceListeners();
      if (opts?.onLevel) {
        const cb = opts.onLevel;
        this.levelListener = await KaliBridgeNative.addListener('voiceLevel', (ev) =>
          cb(ev.level, ev.elapsedMs)
        );
      }
      if (opts?.onPartial) {
        const cb = opts.onPartial;
        this.partialListener = await KaliBridgeNative.addListener('voicePartial', (ev) =>
          cb(ev.text, ev.elapsedMs)
        );
      }
      await KaliBridgeNative.startRecording({ streaming: opts?.streaming !== false });
      return;
    }
    await this.webRecorder.start(opts?.onLevel);
  }

  async cancelVoiceRecording(): Promise<void> {
    if (this.kind === 'capacitor') {
      await this.clearVoiceListeners();
      await KaliBridgeNative.cancelRecording().catch(() => {});
      return;
    }
    await this.webRecorder.cancel();
  }

  async stopVoiceRecording(): Promise<{ audioBase64: string; durationMs: number }> {
    if (this.kind === 'capacitor') {
      await this.clearVoiceListeners();
      return KaliBridgeNative.stopRecording();
    }
    return this.webRecorder.stop();
  }

  loadHosts(): HostProfile[] {
    try {
      const raw = localStorage.getItem(KEYS.hosts);
      if (raw) {
        const parsed = JSON.parse(raw) as HostProfile[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          if (this.kind === 'capacitor') {
            return parsed.map((h) =>
              h.id === 'local-default' && h.baseUrl === 'http://localhost'
                ? { ...h, baseUrl: 'http://127.0.0.1:8787' }
                : h
            );
          }
          return parsed;
        }
      }
    } catch {
      // ignore
    }
    const init = [defaultHost()];
    this.saveHosts(init);
    return init;
  }

  saveHosts(hosts: HostProfile[]): void {
    localStorage.setItem(KEYS.hosts, JSON.stringify(hosts));
  }

  getActiveHostId(): string {
    const id = localStorage.getItem(KEYS.activeHost);
    const hosts = this.loadHosts();
    if (id && hosts.some((h) => h.id === id)) return id;
    return hosts[0].id;
  }

  setActiveHostId(id: string): void {
    localStorage.setItem(KEYS.activeHost, id);
  }

  private prefsCache: ClientPreferences | null = null;

  loadPreferences(): ClientPreferences {
    if (this.prefsCache) return this.prefsCache;
    try {
      const raw = localStorage.getItem(KEYS.prefs);
      if (raw) {
        this.prefsCache = { ...DEFAULT_PREFS, ...(JSON.parse(raw) as Partial<ClientPreferences>) };
        return this.prefsCache;
      }
      // Migrate user settings from v3/v2 while switching voice defaults to end-to-end DeepSeek Cloud ASR
      const legacy = localStorage.getItem(KEYS.legacyPrefsV3) ?? localStorage.getItem(KEYS.legacyPrefsV2);
      if (legacy) {
        const parsed = JSON.parse(legacy) as Partial<ClientPreferences>;
        const migrated: ClientPreferences = {
          ...DEFAULT_PREFS,
          glossary: parsed.glossary ?? DEFAULT_PREFS.glossary,
          hapticsEnabled: parsed.hapticsEnabled ?? true,
          fullscreenImmersive: parsed.fullscreenImmersive ?? true,
          theme: parsed.theme ?? 'dark',
          defaultLanding: parsed.defaultLanding ?? 'hub',
          voiceAutoSend: parsed.voiceAutoSend ?? false,
          customTemplates: parsed.customTemplates ?? DEFAULT_PREFS.customTemplates,
          asrProvider: 'deepseek-cloud',
          voicePostProcessMode: 'raw',
        };
        this.savePreferences(migrated);
        return migrated;
      }
    } catch {
      // ignore
    }
    this.prefsCache = DEFAULT_PREFS;
    return this.prefsCache;
  }

  savePreferences(prefs: ClientPreferences): void {
    this.prefsCache = prefs;
    try {
      localStorage.setItem(KEYS.prefs, JSON.stringify(prefs));
    } catch {
      // ignore quota errors
    }
  }

  loadSessionLastSeq(sessionId: string): number {
    const v = Number(localStorage.getItem(KEYS.seqPrefix + sessionId) ?? 0);
    return Number.isFinite(v) ? v : 0;
  }

  saveSessionLastSeq(sessionId: string, seq: number): void {
    localStorage.setItem(KEYS.seqPrefix + sessionId, String(seq));
  }

  loadLastWorkspaceId(): string | null {
    return localStorage.getItem(KEYS.lastWs);
  }

  saveLastWorkspaceId(id: string | null): void {
    if (id) localStorage.setItem(KEYS.lastWs, id);
    else localStorage.removeItem(KEYS.lastWs);
  }
}

export const platformBridge: PlatformBridge = new UnifiedPlatformBridge();

export function applyTheme(theme: ClientPreferences['theme'], fullscreenImmersive = true): void {
  const root = document.documentElement;
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const dark = theme === 'dark' || (theme === 'system' && prefersDark);
  root.classList.toggle('dark', dark);
  document.body.style.backgroundColor = dark ? '#0B0D10' : '#F4F6F9';
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', dark ? '#0B0D10' : '#F4F6F9');
  platformBridge.setSystemBars(dark, fullscreenImmersive);
}

export const MODE_LABELS: Record<string, { label: string; desc: string }> = {
  acceptEdits: { label: '编辑模式', desc: '直接应用代码改动' },
  bypassPermissions: { label: '免确认', desc: '自动执行所有操作' },
  plan: { label: '规划', desc: '只读分析，不改文件' },
  auto: { label: '自动', desc: '按风险决定是否确认' },
  manual: { label: '手动', desc: '操作前逐项确认' },
  dontAsk: { label: '受限', desc: '仅允许基础读取' },
};
