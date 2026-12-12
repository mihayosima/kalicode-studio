import { Activity, ExternalLink, Globe, Mic, Moon, Power, RefreshCw } from 'lucide-react';
import type { AsrWorkerStatus, DetectedTarget, RuntimeProcessInfo } from '@kalicode/shared';
import { platformBridge } from '../platform/bridge';

interface ActivityViewProps {
  processes: RuntimeProcessInfo[];
  targets: DetectedTarget[];
  asrStatus: AsrWorkerStatus | null;
  onRefresh: () => void;
  onKillProcess: (id: string) => void;
  onSleepAll: () => void;
  onKillAll: () => void;
  onWarmupAsr: () => void;
  onUnloadAsr: () => void;
}

export function ActivityView({
  processes,
  targets,
  asrStatus,
  onRefresh,
  onKillProcess,
  onSleepAll,
  onKillAll,
  onWarmupAsr,
  onUnloadAsr,
}: ActivityViewProps) {
  const cliProcs = processes.filter((p) => p.kind === 'claude-cli');
  const otherProcs = processes.filter((p) => p.kind !== 'claude-cli');
  const webTargets = targets.filter((t) => t.kind === 'web-server' && t.port);

  return (
    <div className="h-full overflow-y-auto no-scrollbar px-4 pt-3 pb-24 max-w-2xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <h1 className="text-[26px] font-bold tracking-tight text-[var(--fg)]">运行中</h1>
        <button
          type="button"
          onClick={() => {
            platformBridge.haptic('light');
            onRefresh();
          }}
          className="w-9 h-9 rounded-full bg-[var(--surface-1)] border border-[var(--line)] flex items-center justify-center text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer pressable"
          title="刷新状态"
        >
          <RefreshCw className="w-4 h-4" />
        </button>
      </div>

      {/* Section 1: Claude CLI Processes */}
      <section className="space-y-2">
        <div className="px-1 flex items-center justify-between">
          <span className="text-xs font-medium text-[var(--fg-muted)]">
            Agent 后台进程 ({cliProcs.length})
          </span>
          {processes.length > 0 && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onSleepAll}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[var(--surface-1)] border border-[var(--line)] text-xs text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer pressable"
              >
                <Moon className="w-3.5 h-3.5" />
                <span>全部休眠</span>
              </button>
              <button
                type="button"
                onClick={onKillAll}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[var(--danger-soft)] text-xs text-[var(--danger)] font-medium cursor-pointer pressable"
              >
                <Power className="w-3.5 h-3.5" />
                <span>全部停止</span>
              </button>
            </div>
          )}
        </div>

        <div className="grouped-list">
          {cliProcs.length === 0 ? (
            <div className="px-4 py-6 text-center space-y-1">
              <Activity className="w-5 h-5 text-[var(--fg-faint)] mx-auto" />
              <div className="text-xs font-medium text-[var(--fg)]">无活跃 CLI 进程</div>
              <div className="text-[11px] text-[var(--fg-muted)]">当前后台零额外 CPU 与电量消耗</div>
            </div>
          ) : (
            cliProcs.map((p) => (
              <div key={p.id} className="grouped-row px-4 py-3.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      p.status === 'running' ? 'bg-[var(--live)] pulse-dot' : 'bg-[var(--fg-faint)]'
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="text-[14px] font-medium text-[var(--fg)] truncate">{p.label}</div>
                    <div className="text-[11px] font-mono text-[var(--fg-muted)] mt-0.5">
                      PID {p.pid} · {p.status === 'running' ? '执行中' : `热备空闲 ${p.idleSec ?? 0}s`}
                      {p.rssMb ? ` · ${p.rssMb} MB` : ''}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onKillProcess(p.id)}
                  className="px-3 py-1.5 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-xs font-medium shrink-0 cursor-pointer pressable"
                >
                  停止
                </button>
              </div>
            ))
          )}
        </div>
      </section>

      {/* Section 2: Detected Local Web Services */}
      <section className="space-y-2">
        <div className="px-1 text-xs font-medium text-[var(--fg-muted)]">
          本地 Web 服务 ({webTargets.length})
        </div>
        <div className="grouped-list">
          {webTargets.length === 0 ? (
            <div className="px-4 py-5 text-center text-xs text-[var(--fg-muted)]">
              暂无监听中的开发服务器端口
            </div>
          ) : (
            webTargets.map((t) => (
              <div key={t.id} className="grouped-row px-4 py-3.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <Globe className="w-4 h-4 text-[var(--live)] shrink-0" />
                  <div className="min-w-0">
                    <div className="text-[14px] font-medium text-[var(--fg)] truncate">{t.label}</div>
                    <div className="text-[11px] font-mono text-[var(--fg-muted)] truncate">{t.uri}</div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => platformBridge.openExternalUrl(t.uri)}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[var(--surface-2)] text-[var(--fg)] text-xs font-medium shrink-0 cursor-pointer pressable"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>打开</span>
                </button>
              </div>
            ))
          )}
        </div>
      </section>

      {/* Section 3: Local Offline Voice Engine */}
      <section className="space-y-2">
        <div className="px-1 text-xs font-medium text-[var(--fg-muted)]">本地离线语音引擎</div>
        <div className="grouped-list">
          <div className="px-4 py-3.5 flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <Mic className="w-4 h-4 text-[var(--fg-muted)] shrink-0" />
              <div className="min-w-0">
                <div className="text-[14px] font-medium text-[var(--fg)]">SenseVoice-Small (int8)</div>
                <div className="text-[11px] text-[var(--fg-muted)] mt-0.5">
                  {asrStatus?.loaded
                    ? `已驻留内存 · ${asrStatus.rssMb} MB（空闲自动释放）`
                    : asrStatus?.modelReady
                    ? '待机中 · 按住说话时自动加载'
                    : '未就绪'}
                </div>
              </div>
            </div>
            {asrStatus?.loaded ? (
              <button
                type="button"
                onClick={onUnloadAsr}
                className="px-3 py-1.5 rounded-lg bg-[var(--surface-2)] text-xs text-[var(--fg)] shrink-0 cursor-pointer pressable"
              >
                释放内存
              </button>
            ) : (
              <button
                type="button"
                onClick={onWarmupAsr}
                className="px-3 py-1.5 rounded-lg bg-[var(--surface-2)] text-xs text-[var(--fg)] shrink-0 cursor-pointer pressable"
              >
                预热
              </button>
            )}
          </div>
        </div>
      </section>

      {otherProcs.length > 0 && (
        <section className="space-y-2">
          <div className="px-1 text-xs font-medium text-[var(--fg-muted)]">
            其他子进程 ({otherProcs.length})
          </div>
          <div className="grouped-list">
            {otherProcs.map((p) => (
              <div key={p.id} className="grouped-row px-4 py-3 flex items-center justify-between gap-2 text-xs">
                <div className="min-w-0">
                  <div className="font-medium text-[var(--fg)] truncate">{p.label}</div>
                  <div className="font-mono text-[11px] text-[var(--fg-muted)]">
                    PID {p.pid} · {p.rssMb ? `${p.rssMb} MB` : p.status}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onKillProcess(p.id)}
                  className="text-[var(--danger)] font-medium shrink-0 cursor-pointer"
                >
                  结束
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
