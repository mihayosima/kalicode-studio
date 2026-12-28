import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  AndroidMcpConfig,
  BackgroundPolicy,
  EffortLevel,
  ExecutionMode,
  ModelProfile,
  VoicePostProcessRouteConfig,
  WorkspacePolicy,
  WorkspaceRecord,
} from '@kalicode/shared';

export interface DaemonConfig {
  hostName: string;
  bindHost: string;
  port: number;
  debugProxyPort: number;
  asrWorkerPort: number;
  asrIdleTtlSec: number;
  token: string;
  backgroundPolicy: BackgroundPolicy;
  defaultPermissionMode: ExecutionMode;
  idleSessionTtlMs: number;
  maxWarmGlobal: number;
  androidMcp: AndroidMcpConfig;
  voicePostProcess: VoicePostProcessRouteConfig;
  workspacePolicy: WorkspacePolicy;
  modelProfiles: ModelProfile[];
  workspaces: Record<string, WorkspaceRecord>;
  customEnv?: Record<string, string>;
}

export const HARD_DENIED_PATHS = [
  '/',
  '/bin',
  '/sbin',
  '/usr',
  '/etc',
  '/lib',
  '/lib64',
  '/boot',
  '/dev',
  '/proc',
  '/sys',
  '/run',
  '/var',
  '/system',
  '/vendor',
  '/data/data',
  '/data/local/nhsystem',
  '/opt/kalicode',
  '/opt/kalicode-asr',
];

function defaultAllowedRoot(): string {
  const home = os.homedir();
  const ws = path.join(home, 'workspace');
  fs.mkdirSync(ws, { recursive: true });
  return ws;
}

function defaultModelProfiles(): ModelProfile[] {
  return [
    {
      id: 'deepseek-flash',
      name: 'DeepSeek-V4.1-Flash',
      description: '1M 上下文 · 快速编码与多模态识图',
      provider: 'deepseek',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiType: 'anthropic-compatible',
      contextWindow: 1048576,
      maxOutputTokens: 393216,
      effortLevels: ['low', 'high', 'max'],
      defaultEffort: 'high',
      capabilities: {
        text: true,
        image: true,
        audio: false,
        video: false,
        document: false,
        thinking: true,
        tools: true,
      },
      isDefault: true,
    },
    {
      id: 'deepseek-v4-pro',
      name: 'DeepSeek-V4-Pro',
      description: '1M 上下文 · 旗舰深度推理与复杂架构',
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiType: 'anthropic-compatible',
      contextWindow: 1048576,
      maxOutputTokens: 393216,
      effortLevels: ['low', 'high', 'max'],
      defaultEffort: 'high',
      capabilities: {
        text: true,
        image: true,
        audio: false,
        video: false,
        document: false,
        thinking: true,
        tools: true,
      },
    },
  ];
}

function isLegacyPlaceholderProfiles(list?: ModelProfile[]): boolean {
  if (!list || list.length === 0) return true;
  const ids = list.map((m) => m.id).sort().join(',');
  return ids === 'deepseek-chat,deepseek-flash,deepseek-reasoner';
}

export class ConfigStore {
  public readonly dataDir: string;
  public readonly configPath: string;
  private config: DaemonConfig;

  constructor(dataDir?: string) {
    this.dataDir = dataDir ?? process.env.KALICODE_DATA_DIR ?? path.join(os.homedir(), '.kalicode');
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.configPath = path.join(this.dataDir, 'config.json');
    this.config = this.loadOrInit();
  }

  private getHomeHardDenied(): string[] {
    const home = os.homedir();
    return [
      ...HARD_DENIED_PATHS,
      path.join(home, '.claude'),
      path.join(home, '.ssh'),
      path.join(home, '.gnupg'),
      this.dataDir,
    ];
  }

  private loadOrInit(): DaemonConfig {
    const hardDenied = this.getHomeHardDenied();
    if (fs.existsSync(this.configPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf-8')) as Partial<DaemonConfig>;
        const merged: DaemonConfig = {
          hostName: raw.hostName ?? `${os.hostname()} (${os.userInfo().username})`,
          bindHost: process.env.KALICODE_HOST ?? raw.bindHost ?? '127.0.0.1',
          port: Number(process.env.KALICODE_PORT ?? raw.port ?? 8787),
          debugProxyPort: Number(process.env.KALICODE_PROXY_PORT ?? raw.debugProxyPort ?? 8788),
          asrWorkerPort: Number(process.env.ASR_WORKER_PORT ?? raw.asrWorkerPort ?? 8789),
          asrIdleTtlSec: raw.asrIdleTtlSec ?? 600,
          token: raw.token ?? crypto.randomBytes(24).toString('hex'),
          backgroundPolicy: raw.backgroundPolicy ?? 'power-save',
          defaultPermissionMode: raw.defaultPermissionMode ?? 'bypassPermissions',
          idleSessionTtlMs: raw.idleSessionTtlMs ?? 3 * 60 * 1000,
          maxWarmGlobal: raw.maxWarmGlobal ?? 2,
          androidMcp: raw.androidMcp ?? {
            enabled: false,
            tier1Readonly: true,
            tier2AppLink: false,
            tier3UiControl: false,
          },
          voicePostProcess: {
            provider: raw.voicePostProcess?.provider === 'custom' ? 'custom' : 'inherit',
            baseUrl: raw.voicePostProcess?.baseUrl ?? '',
            model: raw.voicePostProcess?.model ?? '',
            apiKey: raw.voicePostProcess?.apiKey ?? '',
            disableThinking: raw.voicePostProcess?.disableThinking ?? true,
          },
          workspacePolicy: {
            allowedRoots: raw.workspacePolicy?.allowedRoots?.length
              ? raw.workspacePolicy.allowedRoots
              : [defaultAllowedRoot()],
            deniedPaths: raw.workspacePolicy?.deniedPaths ?? [],
            hardDeniedPaths: hardDenied,
            blockNoExecMounts: raw.workspacePolicy?.blockNoExecMounts ?? true,
            allowReadonlyMediaRoots: raw.workspacePolicy?.allowReadonlyMediaRoots ?? false,
          },
          modelProfiles:
            raw.modelProfiles?.length && !isLegacyPlaceholderProfiles(raw.modelProfiles)
              ? raw.modelProfiles
              : defaultModelProfiles(),
          workspaces: raw.workspaces ?? {},
          customEnv: raw.customEnv ?? {},
        };
        this.saveSync(merged);
        return merged;
      } catch {
        // Fall through
      }
    }

    const initial: DaemonConfig = {
      hostName: `${os.hostname()} (${os.userInfo().username})`,
      bindHost: process.env.KALICODE_HOST ?? '127.0.0.1',
      port: Number(process.env.KALICODE_PORT ?? 8787),
      debugProxyPort: Number(process.env.KALICODE_PROXY_PORT ?? 8788),
      asrWorkerPort: Number(process.env.ASR_WORKER_PORT ?? 8789),
      asrIdleTtlSec: 600,
      token: process.env.KALICODE_TOKEN ?? crypto.randomBytes(24).toString('hex'),
      backgroundPolicy: 'power-save',
      defaultPermissionMode: 'bypassPermissions',
      idleSessionTtlMs: 3 * 60 * 1000,
      maxWarmGlobal: 2,
      androidMcp: {
        enabled: false,
        tier1Readonly: true,
        tier2AppLink: false,
        tier3UiControl: false,
      },
      voicePostProcess: {
        provider: 'inherit',
        baseUrl: '',
        model: '',
        apiKey: '',
        disableThinking: true,
      },
      workspacePolicy: {
        allowedRoots: [defaultAllowedRoot()],
        deniedPaths: [],
        hardDeniedPaths: hardDenied,
        blockNoExecMounts: true,
        allowReadonlyMediaRoots: false,
      },
      modelProfiles: defaultModelProfiles(),
      workspaces: {},
      customEnv: {},
    };
    this.saveSync(initial);
    return initial;
  }

  private saveSync(cfg: DaemonConfig): void {
    const tmpPath = `${this.configPath}.tmp`;
    const payload = JSON.stringify(cfg, null, 2);
    const fd = fs.openSync(tmpPath, 'w', 0o600);
    try {
      fs.writeFileSync(fd, payload, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, this.configPath);
    try {
      fs.chmodSync(this.configPath, 0o600);
    } catch {
      // ignore on Windows
    }
  }

  get(): DaemonConfig {
    return this.config;
  }

  getRedactedVoicePostProcess(): Omit<VoicePostProcessRouteConfig, 'apiKey'> & { hasApiKey: boolean } {
    const vp = this.config.voicePostProcess;
    return {
      provider: vp.provider,
      baseUrl: vp.baseUrl || '',
      model: vp.model || '',
      disableThinking: vp.disableThinking ?? true,
      hasApiKey: Boolean(vp.apiKey && vp.apiKey.trim().length > 0),
    };
  }

  update(patch: Partial<DaemonConfig>): DaemonConfig {
    const curVp = this.config.voicePostProcess;
    let nextVp = curVp;
    if (patch.voicePostProcess) {
      const pVp = patch.voicePostProcess;
      const nextProvider = pVp.provider ?? curVp.provider;
      const nextBaseUrl = pVp.baseUrl ?? curVp.baseUrl;
      const endpointChanged = nextProvider !== curVp.provider || nextBaseUrl !== curVp.baseUrl;
      const nextApiKey =
        pVp.apiKey !== undefined
          ? pVp.apiKey
          : endpointChanged
            ? ''
            : curVp.apiKey;
      nextVp = {
        ...curVp,
        ...pVp,
        apiKey: nextApiKey,
      };
    }
    this.config = {
      ...this.config,
      ...patch,
      androidMcp: patch.androidMcp
        ? { ...this.config.androidMcp, ...patch.androidMcp }
        : this.config.androidMcp,
      voicePostProcess: nextVp,
      workspacePolicy: patch.workspacePolicy
        ? {
            ...this.config.workspacePolicy,
            ...patch.workspacePolicy,
            hardDeniedPaths: this.getHomeHardDenied(),
          }
        : this.config.workspacePolicy,
    };
    this.saveSync(this.config);
    return this.config;
  }

  private claudeSettingsCache: { mtimeMs: number; env: Record<string, string> } | null = null;

  getClaudeSettingsEnv(): Record<string, string> {
    const claudeSettingsPath = path.join(os.homedir(), '.claude', 'settings.json');
    try {
      const st = fs.statSync(claudeSettingsPath);
      if (this.claudeSettingsCache && this.claudeSettingsCache.mtimeMs === st.mtimeMs) {
        return this.claudeSettingsCache.env;
      }
      const parsed = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf-8')) as {
        env?: Record<string, string>;
      };
      const env = parsed.env ?? {};
      this.claudeSettingsCache = { mtimeMs: st.mtimeMs, env };
      return env;
    } catch {
      this.claudeSettingsCache = null;
      return {};
    }
  }

  getModelProfile(id?: string): ModelProfile {
    const profiles = this.config.modelProfiles;
    if (id) {
      const found = profiles.find((p) => p.id === id);
      if (found) return found;
    }
    return profiles.find((p) => p.isDefault) ?? profiles[0];
  }

  upsertModelProfile(profile: ModelProfile): ModelProfile[] {
    const list = [...this.config.modelProfiles];
    const idx = list.findIndex((p) => p.id === profile.id);
    if (idx >= 0) list[idx] = profile;
    else list.push(profile);
    this.update({ modelProfiles: list });
    return list;
  }

  deleteModelProfile(id: string): ModelProfile[] {
    const list = this.config.modelProfiles.filter((p) => p.id !== id);
    if (list.length > 0) {
      this.update({ modelProfiles: list });
    }
    return this.config.modelProfiles;
  }

  /**
   * Query the configured provider's /models endpoint dynamically so the app
   * always reflects the exact models, modalities, context windows, and effort
   * levels available to the user's API key (zero fabricated placeholder models).
   */
  async syncModelsFromProvider(): Promise<{ synced: boolean; count: number; models: ModelProfile[]; error?: string }> {
    const env = this.getClaudeSettingsEnv();
    const apiKey = env.ANTHROPIC_AUTH_TOKEN || process.env.DEEPSEEK_API_KEY;
    const rawBase = env.ANTHROPIC_BASE_URL || 'https://api.deepseek.com/anthropic';
    if (!apiKey) {
      return { synced: false, count: 0, models: this.config.modelProfiles, error: '未检测到 API Key' };
    }

    const apiOrigin = rawBase.replace(/\/anthropic\/?$/, '').replace(/\/+$/, '');
    const modelsUrl = `${apiOrigin}/models`;

    try {
      const resp = await fetch(modelsUrl, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!resp.ok) {
        return {
          synced: false,
          count: 0,
          models: this.config.modelProfiles,
          error: `拉取模型失败 (HTTP ${resp.status})`,
        };
      }
      const json = (await resp.json()) as {
        data?: Array<{
          id: string;
          name?: string;
          owned_by?: string;
          context_window?: number;
          max_output_tokens?: number;
          input_modalities?: string[];
          effort?: { supported_levels?: string[]; default_level?: string };
        }>;
      };
      const items = json.data ?? [];
      if (items.length === 0) {
        return { synced: false, count: 0, models: this.config.modelProfiles, error: '接口未返回任何模型' };
      }

      const validEfforts = new Set(['low', 'medium', 'high', 'max']);
      const syncedProfiles: ModelProfile[] = items.map((m, idx) => {
        const mods = m.input_modalities ?? ['text'];
        const levels = (m.effort?.supported_levels ?? []).filter((l): l is EffortLevel => validEfforts.has(l));
        const defEffort =
          m.effort?.default_level && validEfforts.has(m.effort.default_level)
            ? (m.effort.default_level as EffortLevel)
            : levels[0];
        const ctxLabel = m.context_window
          ? m.context_window >= 1000000
            ? `${Math.round(m.context_window / 1000000)}M 上下文`
            : `${Math.round(m.context_window / 1024)}K 上下文`
          : '';
        const modLabel = mods.includes('image') ? '支持识图' : '纯文本';
        const effortLabel = levels.length ? `支持 ${levels.join('/')} 质量档位` : '';

        return {
          id: m.id,
          name: m.name || m.id,
          description: [ctxLabel, modLabel, effortLabel].filter(Boolean).join(' · '),
          provider: m.owned_by || 'deepseek',
          model: m.id,
          baseUrl: rawBase,
          apiType: 'anthropic-compatible',
          contextWindow: m.context_window,
          maxOutputTokens: m.max_output_tokens,
          effortLevels: levels.length ? levels : undefined,
          defaultEffort: defEffort,
          syncedFromApi: true,
          isDefault: idx === 0,
          capabilities: {
            text: true,
            image: mods.includes('image'),
            audio: mods.includes('audio'),
            video: mods.includes('video'),
            document: mods.includes('document'),
            thinking: levels.length > 0 || m.id.includes('pro') || m.id.includes('reasoner'),
            tools: true,
          },
        };
      });

      // Preserve any user-added custom non-synced models while replacing synced/provider ones
      const customKept = this.config.modelProfiles.filter(
        (p) => !p.syncedFromApi && p.provider !== 'deepseek' && !syncedProfiles.some((s) => s.id === p.id)
      );
      const merged = [...syncedProfiles, ...customKept];
      this.update({ modelProfiles: merged });
      return { synced: true, count: syncedProfiles.length, models: merged };
    } catch (err) {
      return {
        synced: false,
        count: 0,
        models: this.config.modelProfiles,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
