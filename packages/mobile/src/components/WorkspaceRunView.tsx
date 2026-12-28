import { useEffect, useRef, useState } from 'react';
import {
  Bug,
  ExternalLink,
  Globe,
  RefreshCw,
  Send,
  Trash2,
} from 'lucide-react';
import type { ContextAttachment, DetectedTarget, WorkspaceRecord } from '@kalicode/shared';
import type { KaliCodeClient } from '../api/client';
import { platformBridge } from '../platform/bridge';

interface WorkspaceRunViewProps {
  client: KaliCodeClient;
  workspace: WorkspaceRecord;
  targets: DetectedTarget[];
  debugProxy: { running: boolean; proxyPort: number; targetPort: number | null };
  feedbackItems: ContextAttachment[];
  onRefresh: () => void;
  onAttachFeedback: (item: ContextAttachment) => void;
  previewTerminalOutput?: string;
}

const TERMIUS_KEYS: Array<{ label: string; seq: string; insert?: boolean }> = [
  { label: 'Esc', seq: '\x1b' },
  { label: 'Tab', seq: '\t' },
  { label: 'Ctrl+C', seq: '\x03' },
  { label: '/', seq: '/', insert: true },
  { label: '-', seq: '-', insert: true },
  { label: '|', seq: '|', insert: true },
  { label: '↑', seq: '\x1b[A' },
  { label: '↓', seq: '\x1b[B' },
  { label: 'git status', seq: 'git status -s\n' },
  { label: 'clear', seq: 'clear\n' },
];

export function WorkspaceRunView({
  client,
  workspace,
  targets,
  debugProxy,
  feedbackItems,
  onRefresh,
  onAttachFeedback,
  previewTerminalOutput,
}: WorkspaceRunViewProps) {
  const [ptyId, setPtyId] = useState<string | null>(null);
  const ptyIdRef = useRef<string | null>(null);
  const [output, setOutput] = useState(previewTerminalOutput ?? '');
  const [cmdInput, setCmdInput] = useState('');
  const preRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (previewTerminalOutput !== undefined) {
      setOutput(previewTerminalOutput);
      return;
    }
    setOutput('');
    ptyIdRef.current = null;
    setPtyId(null);
    const openPty = () => {
      if (!ptyIdRef.current) {
        client.sendWs({ type: 'pty_open', workspaceId: workspace.id, cols: 80, rows: 24 });
      }
    };
    const unsubStatus = client.onStatus((ok) => {
      if (ok) openPty();
      else {
        ptyIdRef.current = null;
        setPtyId(null);
      }
    });
    const unsub = client.onMessage((msg) => {
      if (msg.type === 'pty_opened' && msg.workspaceId === workspace.id) {
        ptyIdRef.current = msg.ptyId;
        setPtyId(msg.ptyId);
      } else if (msg.type === 'pty_data' && msg.ptyId === ptyIdRef.current) {
        setOutput((prev) => (prev + msg.data).slice(-14000));
      } else if (msg.type === 'pty_exit' && msg.ptyId === ptyIdRef.current) {
        ptyIdRef.current = null;
        setPtyId(null);
      }
    });
    openPty();
    return () => {
      unsubStatus();
      unsub();
      if (ptyIdRef.current) {
        client.sendWs({ type: 'pty_close', ptyId: ptyIdRef.current });
        ptyIdRef.current = null;
      }
    };
  }, [client, workspace.id, previewTerminalOutput]);

  useEffect(() => {
    if (preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight;
  }, [output]);

  const sendRaw = (data: string) => {
    platformBridge.haptic('light');
    if (previewTerminalOutput !== undefined) {
      setOutput((prev) => prev + data);
      return;
    }
    const curPty = ptyIdRef.current ?? ptyId;
    if (!curPty) return;
    client.sendWs({ type: 'pty_input', ptyId: curPty, data });
  };

  const submitCmd = () => {
    if (!cmdInput.trim()) return;
    sendRaw(cmdInput + '\n');
    setCmdInput('');
  };

  const webTargets = targets.filter((t) => t.kind === 'web-server' && t.port);

  return (
    <div className="h-full flex flex-col overflow-hidden">
      {/* Top Preview & Error Capture Strip (Collapsible/Compact) */}
      <div className="px-4 pt-2.5 pb-2 space-y-2.5 shrink-0 max-h-[42%] overflow-y-auto no-scrollbar">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-medium uppercase tracking-wider text-[var(--fg-muted)]">
            本地预览与联动
          </span>
          <button
            type="button"
            onClick={onRefresh}
            className="p-1 rounded-md text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>

        {webTargets.length === 0 ? (
          <div className="px-3.5 py-3 rounded-2xl bg-[var(--surface-1)] border border-[var(--line)] text-xs text-[var(--fg-muted)]">
            未检测到运行中的本地 Web 服务端口
          </div>
        ) : (
          <div className="grouped-list">
            {webTargets.map((t) => {
              const proxying = debugProxy.targetPort === t.port;
              return (
                <div key={t.id} className="grouped-row px-3.5 py-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="w-2 h-2 rounded-full bg-[var(--live)] shrink-0" />
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium text-[var(--fg)] truncate flex items-center gap-1.5">
                        <Globe className="w-3.5 h-3.5 text-[var(--fg-muted)] shrink-0" />
                        <span>:{t.port}</span>
                        <span className="text-xs font-normal text-[var(--fg-muted)] truncate">{t.label}</span>
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={async () => {
                        platformBridge.haptic('light');
                        await client.setDebugProxy(proxying ? null : t.port!).catch(() => {});
                        onRefresh();
                      }}
                      className={`px-2.5 py-1.5 rounded-lg text-[11px] font-medium cursor-pointer ${
                        proxying
                          ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'bg-[var(--surface-2)] text-[var(--fg-muted)]'
                      }`}
                    >
                      {proxying ? '采集中' : '报错采集'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        platformBridge.haptic('light');
                        platformBridge.openExternalUrl(
                          proxying ? `http://127.0.0.1:${debugProxy.proxyPort}` : t.uri
                        );
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[var(--cta-bg)] text-[var(--cta-fg)] text-[11px] font-medium cursor-pointer"
                    >
                      <ExternalLink className="w-3 h-3" />
                      <span>预览</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {feedbackItems.length > 0 && (
          <div className="grouped-list">
            {feedbackItems.slice(0, 3).map((item) => (
              <div key={item.id} className="grouped-row px-3.5 py-2.5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Bug className="w-3.5 h-3.5 text-[var(--danger)] shrink-0" />
                  <span className="text-xs text-[var(--fg)] truncate">{item.title}</span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => onAttachFeedback(item)}
                    className="px-2.5 py-1 rounded-lg bg-[var(--accent-soft)] text-[var(--accent)] text-[11px] font-medium cursor-pointer"
                  >
                    交给助手修复
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await client.deleteFeedback(item.id).catch(() => {});
                      onRefresh();
                    }}
                    className="p-1 text-[var(--fg-faint)] hover:text-[var(--danger)] cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Native Embedded Terminal + Termius Keyboard Accessory Bar */}
      <div className="flex-1 flex flex-col min-h-0 px-4 pb-3 pt-1 gap-2">
        <div className="flex items-center justify-between gap-3">
          <span className="text-xs font-medium text-[var(--fg-muted)] shrink-0">
            工作区终端
          </span>
          <span className="text-[11px] font-mono text-[var(--fg-muted)] truncate min-w-0">
            {workspace.path}
          </span>
        </div>

        <pre
          ref={preRef}
          className="flex-1 min-h-0 p-3.5 rounded-2xl bg-[var(--term-bg)] border border-[var(--line)] text-[#e5e9f0] font-mono text-[12px] leading-relaxed overflow-auto dark-scroll whitespace-pre-wrap break-all m-0"
        >
          {output || '正在连接工作区 Shell...'}
        </pre>

        {/* Termius-style Scrollable Quick Symbol Bar with intentional right-edge fade */}
        <div className="relative shrink-0">
          <div className="flex gap-1.5 overflow-x-auto no-scrollbar py-0.5 pr-6">
            {TERMIUS_KEYS.map((k) => (
              <button
                key={k.label}
                type="button"
                onClick={() => {
                  if (k.insert) setCmdInput((v) => v + k.seq);
                  else sendRaw(k.seq);
                }}
                className="px-3 py-1.5 rounded-lg bg-[var(--surface-1)] border border-[var(--line)] text-[12px] font-mono text-[var(--fg)] whitespace-nowrap cursor-pointer pressable shrink-0"
              >
                {k.label}
              </button>
            ))}
          </div>
          <div
            style={{ background: 'linear-gradient(to left, var(--bg) 15%, transparent)' }}
            className="pointer-events-none absolute top-0 right-0 bottom-0 w-7"
          />
        </div>

        {/* Command Input Row */}
        <div className="flex items-center gap-2 shrink-0">
          <input
            value={cmdInput}
            onChange={(e) => setCmdInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && submitCmd()}
            placeholder="输入 Shell 命令..."
            className="flex-1 min-w-0 h-10 px-3.5 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] font-mono text-xs text-[var(--fg)] placeholder-[var(--fg-faint)] focus:outline-none"
          />
          <button
            type="button"
            onClick={submitCmd}
            aria-label="执行"
            className="w-10 h-10 rounded-xl bg-[var(--cta-bg)] text-[var(--cta-fg)] flex items-center justify-center shrink-0 cursor-pointer pressable"
          >
            <Send className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
