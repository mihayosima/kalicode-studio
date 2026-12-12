import { useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Mic,
  Plug,
  Plus,
  RefreshCw,
  Server,
  Shield,
  Sliders,
  Trash2,
  Zap,
} from 'lucide-react';
import type {
  AsrWorkerStatus,
  BackgroundPolicy,
  ClientPreferences,
  HostInfo,
  HostProfile,
  ModelProfile,
  WorkspacePolicy,
} from '@kalicode/shared';
import type { KaliCodeClient } from '../api/client';
import { applyTheme, platformBridge } from '../platform/bridge';

export type SettingsSubpage = null | 'models' | 'voice' | 'power' | 'appearance' | 'policy' | 'hosts';

interface NativeSettingsViewProps {
  subpage: SettingsSubpage;
  onChangeSubpage: (s: SettingsSubpage) => void;
  client: KaliCodeClient;
  hosts: HostProfile[];
  activeHostId: string;
  hostInfo: HostInfo | null;
  models: ModelProfile[];
  policy: WorkspacePolicy | null;
  asrStatus: AsrWorkerStatus | null;
  prefs: ClientPreferences;
  onUpdatePrefs: (p: ClientPreferences) => void;
  onModelsUpdated: (m: ModelProfile[]) => void;
  onSwitchHost: (id: string) => void;
  onAddHost: (h: HostProfile) => void;
  onRefreshHost: () => void;
  onRefreshAsr: () => void;
  onPolicyUpdated: (p: WorkspacePolicy) => void;
  onPruneEmptySessions: () => void;
  onToast: (msg: string) => void;
}

function Switch({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      onClick={() => {
        platformBridge.haptic('light');
        onChange(!checked);
      }}
      className={`w-11 h-6 rounded-full p-0.5 transition-colors cursor-pointer shrink-0 ${
        checked ? 'bg-[var(--accent)]' : 'bg-[var(--surface-3)]'
      }`}
    >
      <div
        className={`w-5 h-5 rounded-full bg-white transition-transform ${
          checked ? 'translate-x-5' : 'translate-x-0'
        }`}
      />
    </button>
  );
}

const POLICY_LABELS: Record<BackgroundPolicy, string> = {
  'power-save': '安全省电',
  'kill-on-close': '划掉即停',
  'keep-running': '长任务常驻',
};

const VOICE_MODE_LABELS = {
  'clean-fluent': '流畅整理',
  'prompt-refine': '指令精炼',
  raw: '仅原文',
} as const;

export function NativeSettingsView({
  subpage,
  onChangeSubpage,
  client,
  hosts,
  activeHostId,
  hostInfo,
  models,
  policy,
  asrStatus,
  prefs,
  onUpdatePrefs,
  onModelsUpdated,
  onSwitchHost,
  onAddHost,
  onRefreshHost,
  onRefreshAsr,
  onPolicyUpdated,
  onPruneEmptySessions,
  onToast,
}: NativeSettingsViewProps) {
  const [syncingModels, setSyncingModels] = useState(false);
  const [addingModel, setAddingModel] = useState(false);
  const [newModelId, setNewModelId] = useState('');
  const [newModelName, setNewModelName] = useState('');
  const [newModelBaseUrl, setNewModelBaseUrl] = useState('');
  const [newModelImage, setNewModelImage] = useState(true);

  const [gFrom, setGFrom] = useState('');
  const [gTo, setGTo] = useState('');
  const [newAllowedRoot, setNewAllowedRoot] = useState('');
  const [newDeniedPath, setNewDeniedPath] = useState('');
  const [hostName, setHostName] = useState('');
  const [hostUrl, setHostUrl] = useState('');
  const [hostToken, setHostToken] = useState('');

  const saveHostSetting = async (
    patch: Parameters<KaliCodeClient['updateHostSettings']>[0],
    msg = '已保存设置'
  ) => {
    try {
      await client.updateHostSettings(patch);
      onRefreshHost();
      onToast(msg);
    } catch (e) {
      onToast(e instanceof Error ? e.message : '保存失败');
    }
  };

  const handleSyncModels = async () => {
    setSyncingModels(true);
    try {
      const res = await client.syncModels();
      onModelsUpdated(res.models);
      if (res.synced) onToast(`已同步 ${res.count} 个真实 API 模型`);
      else onToast(res.error || '同步失败');
    } catch (e) {
      onToast(e instanceof Error ? e.message : '同步失败');
    } finally {
      setSyncingModels(false);
    }
  };

  const handleAddCustomModel = async () => {
    if (!newModelId.trim()) return;
    try {
      const { models: updated } = await client.upsertModel({
        id: newModelId.trim(),
        name: newModelName.trim() || newModelId.trim(),
        description: '自定义模型配置',
        provider: 'custom',
        model: newModelId.trim(),
        baseUrl: newModelBaseUrl.trim() || undefined,
        apiType: 'anthropic-compatible',
        effortLevels: ['low', 'high', 'max'],
        defaultEffort: 'high',
        capabilities: {
          text: true,
          image: newModelImage,
          audio: false,
          video: false,
          document: false,
          thinking: true,
          tools: true,
        },
      });
      onModelsUpdated(updated);
      setAddingModel(false);
      setNewModelId('');
      setNewModelName('');
      setNewModelBaseUrl('');
      onToast('已添加模型');
    } catch (e) {
      onToast(e instanceof Error ? e.message : '添加失败');
    }
  };

  // ================= LEVEL 2 DRILL-DOWN SUBPAGES =================
  if (subpage) {
    const titles: Record<Exclude<SettingsSubpage, null>, string> = {
      models: '模型与推理质量',
      voice: '语音输入与矫正',
      power: '后台运行与省电',
      appearance: '外观与交互',
      policy: '工作区安全目录',
      hosts: '宿主与系统扩展',
    };

    return (
      <div className="h-full flex flex-col bg-[var(--bg)] anim-enter">
        <header className="px-3 h-12 flex items-center justify-between border-b border-[var(--line)] shrink-0 max-w-2xl w-full mx-auto">
          <button
            type="button"
            onClick={() => {
              platformBridge.haptic('light');
              onChangeSubpage(null);
            }}
            className="inline-flex items-center gap-0.5 text-sm font-medium text-[var(--accent)] cursor-pointer"
          >
            <ChevronLeft className="w-4 h-4" />
            <span>设置</span>
          </button>
          <span className="text-[15px] font-semibold text-[var(--fg)]">{titles[subpage]}</span>
          <span className="w-12" />
        </header>

        <div className="flex-1 overflow-y-auto no-scrollbar px-4 py-4 pb-24 max-w-2xl w-full mx-auto space-y-5 text-xs">
          {/* SUBPAGE: MODELS */}
          {subpage === 'models' && (
            <>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--fg-muted)]">实时匹配你 API Key 可用的真实模型</span>
                <button
                  type="button"
                  disabled={syncingModels}
                  onClick={() => void handleSyncModels()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--surface-2)] text-[var(--fg)] font-medium cursor-pointer pressable disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${syncingModels ? 'animate-spin' : ''}`} />
                  <span>{syncingModels ? '同步中...' : '同步 API'}</span>
                </button>
              </div>

              <div className="grouped-list">
                {models.map((m) => (
                  <div key={m.id} className="grouped-row px-4 py-3.5 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[14px] font-medium text-[var(--fg)] truncate">{m.name}</div>
                        <div className="text-[11px] font-mono text-[var(--fg-muted)]">{m.model}</div>
                      </div>
                      {models.length > 1 && !m.syncedFromApi && (
                        <button
                          type="button"
                          onClick={async () => {
                            const { models: updated } = await client.deleteModel(m.id);
                            onModelsUpdated(updated);
                            onToast('已删除模型');
                          }}
                          className="p-1.5 text-[var(--fg-faint)] hover:text-[var(--danger)] cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {m.contextWindow && (
                        <span className="px-2 py-0.5 rounded bg-[var(--surface-2)] text-[11px] font-mono text-[var(--fg-muted)]">
                          {m.contextWindow >= 1000000
                            ? `${Math.round(m.contextWindow / 1000000)}M 上下文`
                            : `${Math.round(m.contextWindow / 1024)}K`}
                        </span>
                      )}
                      {m.capabilities.image && (
                        <span className="px-2 py-0.5 rounded bg-[var(--surface-2)] text-[11px] text-[var(--fg-muted)]">
                          支持识图
                        </span>
                      )}
                      {m.effortLevels && m.effortLevels.length > 0 && (
                        <span className="px-2 py-0.5 rounded bg-[var(--accent-soft)] text-[11px] text-[var(--accent)]">
                          思考质量：
                          {m.effortLevels
                            .map((l) => (l === 'low' ? '低' : l === 'medium' ? '中' : l === 'high' ? '高' : '极高'))
                            .join(' / ')}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {addingModel ? (
                <div className="grouped-list p-4 space-y-3">
                  <div className="text-sm font-medium text-[var(--fg)]">添加自定义模型</div>
                  <input
                    value={newModelId}
                    onChange={(e) => setNewModelId(e.target.value)}
                    placeholder="模型 ID（如 claude-sonnet-4）"
                    className="w-full px-3 py-2.5 rounded-xl bg-[var(--bg)] border border-[var(--line)] font-mono text-[var(--fg)] focus:outline-none"
                  />
                  <input
                    value={newModelName}
                    onChange={(e) => setNewModelName(e.target.value)}
                    placeholder="显示名称（可选）"
                    className="w-full px-3 py-2.5 rounded-xl bg-[var(--bg)] border border-[var(--line)] text-[var(--fg)] focus:outline-none"
                  />
                  <input
                    value={newModelBaseUrl}
                    onChange={(e) => setNewModelBaseUrl(e.target.value)}
                    placeholder="API Base URL（留空继承当前配置）"
                    className="w-full px-3 py-2.5 rounded-xl bg-[var(--bg)] border border-[var(--line)] font-mono text-[var(--fg)] focus:outline-none"
                  />
                  <div className="flex items-center justify-between pt-1">
                    <span className="text-[var(--fg)]">支持图片输入</span>
                    <Switch checked={newModelImage} onChange={setNewModelImage} />
                  </div>
                  <div className="flex justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setAddingModel(false)}
                      className="px-3.5 py-2 rounded-xl bg-[var(--surface-2)] text-[var(--fg)] cursor-pointer"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleAddCustomModel()}
                      className="px-4 py-2 rounded-xl bg-[var(--cta-bg)] text-[var(--cta-fg)] font-medium cursor-pointer"
                    >
                      保存
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setAddingModel(true)}
                  className="w-full py-3 rounded-2xl bg-[var(--surface-1)] border border-[var(--line)] text-[var(--fg)] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer pressable"
                >
                  <Plus className="w-4 h-4" />
                  <span>手动添加自定义模型</span>
                </button>
              )}
            </>
          )}

          {/* SUBPAGE: VOICE */}
          {subpage === 'voice' && (
            <>
              <div className="grouped-list">
                <div className="grouped-row px-4 py-3.5 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[14px] font-medium text-[var(--fg)]">本地离线语音引擎</div>
                    <div className="text-[11px] text-[var(--fg-muted)] mt-0.5">
                      {asrStatus?.loaded
                        ? `SenseVoice-Small 已加载 (${asrStatus.rssMb} MB)`
                        : 'SenseVoice-Small (int8) · 待机按需加载'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      if (asrStatus?.loaded) {
                        await client.unloadVoice().catch(() => {});
                        onToast('已释放语音模型内存');
                      } else {
                        await client.warmupVoice().catch(() => {});
                        onToast('语音模型已预热');
                      }
                      onRefreshAsr();
                    }}
                    className="px-3 py-1.5 rounded-lg bg-[var(--surface-2)] text-[var(--fg)] font-medium shrink-0 cursor-pointer"
                  >
                    {asrStatus?.loaded ? '释放内存' : '预热模型'}
                  </button>
                </div>
                <div className="grouped-row px-4 py-3.5 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[14px] font-medium text-[var(--fg)]">松手矫正后自动发送</div>
                    <div className="text-[11px] text-[var(--fg-muted)] mt-0.5">关闭则先填入输入框确认后再发</div>
                  </div>
                  <Switch
                    checked={prefs.voiceAutoSend}
                    onChange={(v) => onUpdatePrefs({ ...prefs, voiceAutoSend: v })}
                  />
                </div>
              </div>

              <div className="space-y-2">
                <div className="px-1 text-[var(--fg-muted)] font-medium">口语后处理模式</div>
                <div className="grouped-list">
                  {(
                    [
                      ['clean-fluent', '流畅整理（推荐）', '去除口癖停顿、合并重复、只保留改口后的最终意思'],
                      ['prompt-refine', '指令精炼', '进一步整理为清晰结构化的编程指令'],
                      ['raw', '仅保留原文', '只替换个人词典，不做语义改写'],
                    ] as const
                  ).map(([m, title, desc]) => {
                    const active = prefs.voicePostProcessMode === m;
                    return (
                      <button
                        key={m}
                        type="button"
                        onClick={() => onUpdatePrefs({ ...prefs, voicePostProcessMode: m })}
                        className="grouped-row w-full px-4 py-3.5 flex items-center justify-between gap-3 text-left cursor-pointer"
                      >
                        <div>
                          <div className="text-[14px] font-medium text-[var(--fg)]">{title}</div>
                          <div className="text-[11px] text-[var(--fg-muted)] mt-0.5">{desc}</div>
                        </div>
                        {active && <Check className="w-4 h-4 text-[var(--accent)] shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <div className="px-1 text-[var(--fg-muted)] font-medium">个人术语词典</div>
                <div className="grouped-list p-4 space-y-3">
                  <div className="flex flex-wrap gap-1.5">
                    {prefs.glossary.map((g, i) => (
                      <span
                        key={i}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--surface-2)] text-[var(--fg)]"
                      >
                        <span>
                          {g.from} → {g.to}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            onUpdatePrefs({
                              ...prefs,
                              glossary: prefs.glossary.filter((_, idx) => idx !== i),
                            })
                          }
                          className="text-[var(--fg-faint)] hover:text-[var(--danger)] cursor-pointer"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                  <div className="flex gap-2">
                    <input
                      value={gFrom}
                      onChange={(e) => setGFrom(e.target.value)}
                      placeholder="易错词"
                      className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-[var(--bg)] border border-[var(--line)] text-[var(--fg)] focus:outline-none"
                    />
                    <input
                      value={gTo}
                      onChange={(e) => setGTo(e.target.value)}
                      placeholder="正确术语"
                      className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-[var(--bg)] border border-[var(--line)] text-[var(--fg)] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        if (!gFrom.trim() || !gTo.trim()) return;
                        onUpdatePrefs({
                          ...prefs,
                          glossary: [...prefs.glossary, { from: gFrom.trim(), to: gTo.trim() }],
                        });
                        setGFrom('');
                        setGTo('');
                      }}
                      className="px-3.5 py-2 rounded-xl bg-[var(--cta-bg)] text-[var(--cta-fg)] font-medium shrink-0 cursor-pointer"
                    >
                      添加
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}

          {/* SUBPAGE: POWER / BACKGROUND POLICY */}
          {subpage === 'power' && (
            <div className="space-y-2">
              <div className="px-1 text-[var(--fg-muted)] font-medium">后台 CLI 进程管控策略</div>
              <div className="grouped-list">
                {(
                  [
                    ['power-save', '安全省电（推荐）', '当前回复跑完且切后台 30 秒后自动关闭 CLI 进程'],
                    ['kill-on-close', '划掉即停', '从后台划掉 App 时立刻终止所有 CLI 进程'],
                    ['keep-running', '长任务常驻', '切后台保持运行，可从通知栏一键停止全部任务'],
                  ] as Array<[BackgroundPolicy, string, string]>
                ).map(([bp, title, desc]) => {
                  const active = (hostInfo?.backgroundPolicy ?? 'power-save') === bp;
                  return (
                    <button
                      key={bp}
                      type="button"
                      onClick={() => void saveHostSetting({ backgroundPolicy: bp }, `已切换为「${title}」`)}
                      className="grouped-row w-full px-4 py-3.5 flex items-center justify-between gap-3 text-left cursor-pointer"
                    >
                      <div>
                        <div className="text-[14px] font-medium text-[var(--fg)]">{title}</div>
                        <div className="text-[11px] text-[var(--fg-muted)] mt-0.5">{desc}</div>
                      </div>
                      {active && <Check className="w-4 h-4 text-[var(--accent)] shrink-0" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* SUBPAGE: APPEARANCE & HAPTICS */}
          {subpage === 'appearance' && (
            <>
              <div className="space-y-2">
                <div className="px-1 text-[var(--fg-muted)] font-medium">外观主题</div>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      ['dark', '深色'],
                      ['light', '浅色'],
                      ['system', '跟随系统'],
                    ] as const
                  ).map(([t, label]) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => {
                        platformBridge.haptic('light');
                        applyTheme(t, prefs.fullscreenImmersive);
                        onUpdatePrefs({ ...prefs, theme: t });
                      }}
                      className={`py-2.5 rounded-xl text-xs font-medium border transition cursor-pointer ${
                        prefs.theme === t
                          ? 'bg-[var(--cta-bg)] text-[var(--cta-fg)] border-transparent'
                          : 'bg-[var(--surface-1)] text-[var(--fg)] border-[var(--line)]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grouped-list">
                <div className="grouped-row px-4 py-3.5 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[14px] font-medium text-[var(--fg)]">沉浸全屏（隐藏状态栏）</div>
                    <div className="text-[11px] text-[var(--fg-muted)] mt-0.5">进入应用自动隐藏顶部状态栏</div>
                  </div>
                  <Switch
                    checked={prefs.fullscreenImmersive}
                    onChange={(v) => {
                      applyTheme(prefs.theme, v);
                      onUpdatePrefs({ ...prefs, fullscreenImmersive: v });
                    }}
                  />
                </div>
                <div className="grouped-row px-4 py-3.5 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[14px] font-medium text-[var(--fg)]">线性马达触感震动</div>
                    <div className="text-[11px] text-[var(--fg-muted)] mt-0.5">按住说话、上滑取消与发送时的微震动</div>
                  </div>
                  <Switch
                    checked={prefs.hapticsEnabled}
                    onChange={(v) => onUpdatePrefs({ ...prefs, hapticsEnabled: v })}
                  />
                </div>
                <div className="grouped-row px-4 py-3.5 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[14px] font-medium text-[var(--fg)]">冷启动直达上次工作区</div>
                    <div className="text-[11px] text-[var(--fg-muted)] mt-0.5">关闭则每次先进入项目列表</div>
                  </div>
                  <Switch
                    checked={prefs.defaultLanding === 'last-workspace'}
                    onChange={(v) =>
                      onUpdatePrefs({ ...prefs, defaultLanding: v ? 'last-workspace' : 'hub' })
                    }
                  />
                </div>
              </div>

              <div className="grouped-list">
                <button
                  type="button"
                  onClick={() => {
                    onPruneEmptySessions();
                    onToast('已清理空对话记录');
                  }}
                  className="w-full px-4 py-3.5 text-left text-[14px] font-medium text-[var(--fg)] hover:bg-[var(--surface-2)] cursor-pointer"
                >
                  清理所有未发消息的空对话
                </button>
              </div>
            </>
          )}

          {/* SUBPAGE: WORKSPACE POLICY */}
          {subpage === 'policy' && policy && (
            <>
              <div className="space-y-2">
                <div className="px-1 text-[var(--fg-muted)] font-medium">允许的工作区根目录（白名单）</div>
                <div className="grouped-list p-3.5 space-y-2.5">
                  {policy.allowedRoots.map((r) => (
                    <div
                      key={r}
                      className="px-3 py-2 rounded-xl bg-[var(--bg)] border border-[var(--line)] flex items-center justify-between font-mono"
                    >
                      <span className="truncate text-[var(--fg)]">{r}</span>
                      {policy.allowedRoots.length > 1 && (
                        <button
                          type="button"
                          onClick={async () => {
                            const { policy: u } = await client.updatePolicy({
                              allowedRoots: policy.allowedRoots.filter((x) => x !== r),
                            });
                            onPolicyUpdated(u);
                          }}
                          className="text-[var(--danger)] cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  ))}
                  <div className="flex gap-2">
                    <input
                      value={newAllowedRoot}
                      onChange={(e) => setNewAllowedRoot(e.target.value)}
                      placeholder="新增白名单父目录..."
                      className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-[var(--bg)] border border-[var(--line)] font-mono text-[var(--fg)] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        if (!newAllowedRoot.trim()) return;
                        const { policy: u } = await client.updatePolicy({
                          allowedRoots: Array.from(new Set([...policy.allowedRoots, newAllowedRoot.trim()])),
                        });
                        onPolicyUpdated(u);
                        setNewAllowedRoot('');
                        onToast('已更新白名单');
                      }}
                      className="px-3.5 py-2 rounded-xl bg-[var(--cta-bg)] text-[var(--cta-fg)] font-medium shrink-0 cursor-pointer"
                    >
                      添加
                    </button>
                  </div>
                </div>
              </div>

              <div className="space-y-2">
                <div className="px-1 text-[var(--fg-muted)] font-medium">排除目录（黑名单）</div>
                <div className="grouped-list p-3.5 space-y-2.5">
                  {policy.deniedPaths.length === 0 ? (
                    <div className="text-[var(--fg-muted)]">暂无自定义黑名单目录</div>
                  ) : (
                    policy.deniedPaths.map((d) => (
                      <div
                        key={d}
                        className="px-3 py-2 rounded-xl bg-[var(--bg)] border border-[var(--line)] flex items-center justify-between font-mono"
                      >
                        <span className="truncate text-[var(--fg)]">{d}</span>
                        <button
                          type="button"
                          onClick={async () => {
                            const { policy: u } = await client.updatePolicy({
                              deniedPaths: policy.deniedPaths.filter((x) => x !== d),
                            });
                            onPolicyUpdated(u);
                          }}
                          className="text-[var(--danger)] cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))
                  )}
                  <div className="flex gap-2">
                    <input
                      value={newDeniedPath}
                      onChange={(e) => setNewDeniedPath(e.target.value)}
                      placeholder="排除敏感目录..."
                      className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-[var(--bg)] border border-[var(--line)] font-mono text-[var(--fg)] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        if (!newDeniedPath.trim()) return;
                        const { policy: u } = await client.updatePolicy({
                          deniedPaths: Array.from(new Set([...policy.deniedPaths, newDeniedPath.trim()])),
                        });
                        onPolicyUpdated(u);
                        setNewDeniedPath('');
                        onToast('已添加黑名单');
                      }}
                      className="px-3.5 py-2 rounded-xl bg-[var(--surface-2)] text-[var(--fg)] shrink-0 cursor-pointer"
                    >
                      排除
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}

          {/* SUBPAGE: HOSTS & ANDROID MCP */}
          {subpage === 'hosts' && (
            <>
              {hostInfo && (
                <div className="grouped-list px-4 py-3 text-[11px] font-mono text-[var(--fg-muted)] space-y-1">
                  <div>运行环境：{hostInfo.osUser} (uid={hostInfo.uid}) · {hostInfo.arch}</div>
                  <div>运行时：Node {hostInfo.nodeVersion} · Daemon v{hostInfo.version}</div>
                </div>
              )}

              <div className="grouped-list">
                {hosts.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    onClick={() => onSwitchHost(h.id)}
                    className="grouped-row w-full px-4 py-3.5 flex items-center justify-between text-left cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-[14px] font-medium text-[var(--fg)] truncate">{h.name}</div>
                      <div className="text-[11px] font-mono text-[var(--fg-muted)] truncate">{h.baseUrl}</div>
                    </div>
                    {h.id === activeHostId && <Check className="w-4 h-4 text-[var(--accent)] shrink-0" />}
                  </button>
                ))}
              </div>

              <div className="grouped-list p-4 space-y-2.5">
                <div className="text-[13px] font-medium text-[var(--fg)]">添加远程宿主</div>
                <input
                  value={hostName}
                  onChange={(e) => setHostName(e.target.value)}
                  placeholder="宿主名称（如 家用电脑）"
                  className="w-full px-3 py-2 rounded-xl bg-[var(--bg)] border border-[var(--line)] text-[var(--fg)] focus:outline-none"
                />
                <input
                  value={hostUrl}
                  onChange={(e) => setHostUrl(e.target.value)}
                  placeholder="地址（http://192.168.x.x:8787）"
                  className="w-full px-3 py-2 rounded-xl bg-[var(--bg)] border border-[var(--line)] font-mono text-[var(--fg)] focus:outline-none"
                />
                <div className="flex gap-2">
                  <input
                    value={hostToken}
                    onChange={(e) => setHostToken(e.target.value)}
                    placeholder="Bearer Token"
                    className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-[var(--bg)] border border-[var(--line)] font-mono text-[var(--fg)] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (!hostName.trim() || !hostUrl.trim()) return;
                      onAddHost({
                        id: 'host_' + Math.random().toString(36).slice(2, 7),
                        name: hostName.trim(),
                        baseUrl: hostUrl.trim(),
                        token: hostToken.trim(),
                      });
                      setHostName('');
                      setHostUrl('');
                      setHostToken('');
                      onToast('已添加宿主');
                    }}
                    className="px-4 py-2 rounded-xl bg-[var(--cta-bg)] text-[var(--cta-fg)] font-medium cursor-pointer"
                  >
                    添加
                  </button>
                </div>
              </div>

              {hostInfo && (
                <div className="space-y-2">
                  <div className="px-1 text-[var(--fg-muted)] font-medium">Android 系统扩展框架 (MCP)</div>
                  <div className="grouped-list">
                    <div className="grouped-row px-4 py-3.5 flex items-center justify-between gap-3">
                      <div className="flex items-start gap-2.5">
                        <Plug className="w-4 h-4 text-[var(--fg-muted)] mt-0.5 shrink-0" />
                        <div>
                          <div className="text-[14px] font-medium text-[var(--fg)]">启用 Android MCP 骨架</div>
                          <div className="text-[11px] text-[var(--fg-muted)]">分级授权设备感知与跨 App 能力</div>
                        </div>
                      </div>
                      <Switch
                        checked={hostInfo.androidMcp.enabled}
                        onChange={(v) => void saveHostSetting({ androidMcp: { enabled: v } })}
                      />
                    </div>
                    {hostInfo.androidMcp.enabled && (
                      <>
                        <div className="grouped-row px-4 py-3 flex items-center justify-between gap-3">
                          <div>
                            <div className="text-[13px] font-medium text-[var(--fg)]">一级 · 只读感知</div>
                            <div className="text-[11px] text-[var(--fg-muted)]">设备状态、截屏与日志探针</div>
                          </div>
                          <Switch
                            checked={hostInfo.androidMcp.tier1Readonly}
                            onChange={(v) => void saveHostSetting({ androidMcp: { tier1Readonly: v } })}
                          />
                        </div>
                        <div className="grouped-row px-4 py-3 flex items-center justify-between gap-3">
                          <div>
                            <div className="text-[13px] font-medium text-[var(--fg)]">二级 · 应用联动</div>
                            <div className="text-[11px] text-[var(--fg-muted)]">打开浏览器、发通知、拉起其他 App</div>
                          </div>
                          <Switch
                            checked={hostInfo.androidMcp.tier2AppLink}
                            onChange={(v) => void saveHostSetting({ androidMcp: { tier2AppLink: v } })}
                          />
                        </div>
                        <div className="grouped-row px-4 py-3 flex items-center justify-between gap-3">
                          <div>
                            <div className="text-[13px] font-medium text-[var(--fg)]">三级 · 界面操控（高风险）</div>
                            <div className="text-[11px] text-[var(--fg-muted)]">模拟点击、滑动与自动回归测试</div>
                          </div>
                          <Switch
                            checked={hostInfo.androidMcp.tier3UiControl}
                            onChange={(v) => void saveHostSetting({ androidMcp: { tier3UiControl: v } })}
                          />
                        </div>
                      </>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  // ================= LEVEL 1: NATIVE GROUPED SETTINGS ROOT =================
  const activeHost = hosts.find((h) => h.id === activeHostId) ?? hosts[0];
  const groups = [
    {
      title: '智能与输入',
      rows: [
        {
          id: 'models' as const,
          icon: Cpu,
          label: '模型与推理质量',
          value: `${models.length} 个模型`,
        },
        {
          id: 'voice' as const,
          icon: Mic,
          label: '语音输入与矫正',
          value: VOICE_MODE_LABELS[prefs.voicePostProcessMode],
        },
      ],
    },
    {
      title: '设备与体验',
      rows: [
        {
          id: 'power' as const,
          icon: Zap,
          label: '后台运行与省电',
          value: POLICY_LABELS[hostInfo?.backgroundPolicy ?? 'power-save'],
        },
        {
          id: 'appearance' as const,
          icon: Sliders,
          label: '外观与交互',
          value: prefs.fullscreenImmersive ? '全屏沉浸' : '标准显示',
        },
      ],
    },
    {
      title: '安全与环境',
      rows: [
        {
          id: 'policy' as const,
          icon: Shield,
          label: '工作区安全目录',
          value: `${policy?.allowedRoots.length ?? 1} 个白名单`,
        },
        {
          id: 'hosts' as const,
          icon: Server,
          label: '宿主与系统扩展',
          value: activeHost?.name ?? '本机 Kali',
        },
      ],
    },
  ];

  return (
    <div className="h-full overflow-y-auto no-scrollbar px-4 pt-3 pb-24 max-w-2xl mx-auto space-y-6">
      <h1 className="text-[26px] font-bold tracking-tight text-[var(--fg)]">设置</h1>

      {groups.map((grp) => (
        <section key={grp.title} className="space-y-2">
          <div className="px-1 text-xs font-medium text-[var(--fg-muted)]">{grp.title}</div>
          <div className="grouped-list">
            {grp.rows.map((row) => {
              const Icon = row.icon;
              return (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => {
                    platformBridge.haptic('light');
                    onChangeSubpage(row.id);
                  }}
                  className="grouped-row grouped-row-icon w-full h-14 px-4 flex items-center justify-between gap-3 text-left hover:bg-[var(--surface-2)] transition cursor-pointer pressable"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-7 h-7 rounded-lg bg-[var(--surface-2)] flex items-center justify-center shrink-0">
                      <Icon className="w-4 h-4 text-[var(--fg-muted)]" />
                    </div>
                    <span className="text-[15px] font-medium text-[var(--fg)] truncate">{row.label}</span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-xs text-[var(--fg-muted)]">{row.value}</span>
                    <ChevronRight className="w-4 h-4 text-[var(--fg-faint)]" />
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
