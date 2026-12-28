import { useEffect, useRef, useState } from 'react';
import { Check, Code2, Copy, Eye, FileText, FolderOpen, Loader2, X } from 'lucide-react';
import type { FilePreviewResult } from '@kalicode/shared';
import { platformBridge } from '../platform/bridge';
import { MarkdownView } from './MarkdownView';

export interface FilePreviewState {
  requestPath: string;
  targetLine?: number;
  loading: boolean;
  data: FilePreviewResult | null;
  error: string;
}

interface FilePreviewSheetProps {
  state: FilePreviewState | null;
  onClose: () => void;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenInWorkspace?: (relPath: string) => void;
  onToast: (msg: string) => void;
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export function FilePreviewSheet({
  state,
  onClose,
  onOpenFile,
  onOpenInWorkspace,
  onToast,
}: FilePreviewSheetProps) {
  const [viewMode, setViewMode] = useState<'rendered' | 'source'>('rendered');
  const [wrapLines, setWrapLines] = useState(true);
  const [copied, setCopied] = useState(false);
  const targetLineRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!state?.data) return;
    if (state.data.kind === 'markdown') {
      setViewMode(state.targetLine ? 'source' : 'rendered');
    } else {
      setViewMode('source');
    }
  }, [state?.requestPath, state?.targetLine, state?.data?.kind]);

  useEffect(() => {
    if (!state?.targetLine || state.loading || !state.data) return;
    if (state.data.kind === 'markdown' && viewMode === 'rendered') return;
    const timer = window.setTimeout(() => {
      targetLineRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [state?.targetLine, state?.loading, state?.data, viewMode]);

  if (!state) return null;

  const data = state.data;
  const displayName = data?.name || state.requestPath.split('/').pop() || state.requestPath;
  const displayPath = data?.displayPath || state.requestPath;
  const isMarkdown = data?.kind === 'markdown';

  const handleCopyContent = async () => {
    if (!data?.content || data.kind === 'image' || data.kind === 'binary') return;
    await platformBridge.copyText(data.content);
    platformBridge.haptic('light');
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const handleCopyPath = async () => {
    await platformBridge.copyText(data?.path || state.requestPath);
    platformBridge.haptic('light');
    onToast('已复制路径');
  };

  const lines = data && (data.kind === 'text' || data.kind === 'markdown') ? data.content.split('\n') : [];

  return (
    <div
      className="fixed top-0 right-0 bottom-0 left-0 z-[75] flex flex-col bg-[var(--bg)] anim-enter"
      role="dialog"
      aria-label={displayName}
    >
      {/* Header */}
      <header className="px-3 h-14 py-2 flex items-center justify-between gap-2 border-b border-[var(--line)] bg-[var(--bg)] shrink-0">
        <button
          type="button"
          onClick={() => {
            platformBridge.haptic('light');
            onClose();
          }}
          aria-label="关闭文件预览"
          className="w-9 h-9 rounded-xl flex items-center justify-center text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-1)] cursor-pointer shrink-0 pressable"
        >
          <X className="w-5 h-5" />
        </button>

        <button
          type="button"
          onClick={() => void handleCopyPath()}
          className="min-w-0 flex-1 text-left px-1 py-0.5 rounded-lg hover:bg-[var(--surface-1)] transition cursor-pointer"
          title="点击复制完整路径"
        >
          <div className="text-[13.5px] font-semibold text-[var(--fg)] truncate flex items-center gap-1.5">
            <FileText className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
            <span className="truncate">{displayName}</span>
            {state.targetLine ? (
              <span className="text-[11px] font-mono text-[var(--accent)] shrink-0">
                :{state.targetLine}
              </span>
            ) : null}
          </div>
          <div className="text-[10.5px] font-mono text-[var(--fg-muted)] truncate mt-0.5">
            {displayPath}
            {data ? ` · ${formatSize(data.size)}` : ''}
          </div>
        </button>

        <div className="flex items-center gap-1 shrink-0">
          {isMarkdown && (
            <button
              type="button"
              onClick={() => {
                platformBridge.haptic('light');
                setViewMode((m) => (m === 'rendered' ? 'source' : 'rendered'));
              }}
              className="h-8 px-2.5 rounded-lg bg-[var(--surface-2)] text-[11px] font-medium text-[var(--fg)] inline-flex items-center gap-1 cursor-pointer pressable"
            >
              {viewMode === 'rendered' ? (
                <>
                  <Code2 className="w-3.5 h-3.5 text-[var(--fg-muted)]" />
                  <span>源码</span>
                </>
              ) : (
                <>
                  <Eye className="w-3.5 h-3.5 text-[var(--accent)]" />
                  <span>预览</span>
                </>
              )}
            </button>
          )}

          {data && (data.kind === 'text' || (data.kind === 'markdown' && viewMode === 'source')) && (
            <button
              type="button"
              onClick={() => setWrapLines((w) => !w)}
              className={`h-8 px-2 rounded-lg text-[11px] cursor-pointer ${
                wrapLines ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'bg-[var(--surface-2)] text-[var(--fg-muted)]'
              }`}
            >
              换行
            </button>
          )}

          {data && (data.kind === 'text' || data.kind === 'markdown') && (
            <button
              type="button"
              onClick={() => void handleCopyContent()}
              aria-label="复制文件内容"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-2)] cursor-pointer pressable"
            >
              {copied ? <Check className="w-4 h-4 text-[var(--live)]" /> : <Copy className="w-4 h-4" />}
            </button>
          )}

          {data?.workspaceRelativePath && onOpenInWorkspace && (
            <button
              type="button"
              onClick={() => {
                platformBridge.haptic('light');
                const rel = data.workspaceRelativePath!;
                onClose();
                onOpenInWorkspace(rel);
              }}
              aria-label="在文件中打开编辑"
              title="在文件中打开编辑"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-2)] cursor-pointer pressable"
            >
              <FolderOpen className="w-4 h-4" />
            </button>
          )}
        </div>
      </header>

      {/* Body */}
      <div className="flex-1 min-h-0 overflow-y-auto no-scrollbar">
        {state.loading ? (
          <div className="h-full flex flex-col items-center justify-center gap-2.5 text-[var(--fg-muted)]">
            <Loader2 className="w-5 h-5 animate-spin text-[var(--accent)]" />
            <span className="text-xs">正在读取文件…</span>
          </div>
        ) : state.error ? (
          <div className="p-5 max-w-xl mx-auto space-y-3">
            <div className="p-4 rounded-2xl bg-[var(--danger-soft)] text-xs text-[var(--danger)] leading-relaxed">
              {state.error}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCopyPath()}
                className="px-3.5 py-2 rounded-xl bg-[var(--surface-2)] text-xs font-medium text-[var(--fg)] cursor-pointer"
              >
                复制路径
              </button>
            </div>
          </div>
        ) : !data ? null : data.kind === 'image' ? (
          <div className="h-full flex items-center justify-center p-4 bg-black/20">
            <img
              src={`data:${data.mimeType};base64,${data.content}`}
              alt={data.name}
              className="max-w-full max-h-full object-contain rounded-xl border border-[var(--line)]"
            />
          </div>
        ) : data.kind === 'binary' ? (
          <div className="py-16 px-6 text-center space-y-2">
            <div className="text-sm font-medium text-[var(--fg)]">二进制文件暂不支持文本预览</div>
            <div className="text-xs font-mono text-[var(--fg-muted)]">{data.path}</div>
            <div className="text-xs text-[var(--fg-faint)]">{formatSize(data.size)}</div>
          </div>
        ) : isMarkdown && viewMode === 'rendered' ? (
          <div className="max-w-2xl mx-auto px-4 py-4 pb-10">
            {data.truncated && (
              <div className="mb-3 px-3 py-2 rounded-xl bg-[var(--warn-soft)] text-[11px] text-[var(--warn)]">
                文件较大，当前仅展示前 512 KB 内容
              </div>
            )}
            <MarkdownView text={data.content} onOpenFile={onOpenFile} />
          </div>
        ) : (
          <div className="py-2 pb-10 font-mono text-[12px] leading-[1.6]">
            {data.truncated && (
              <div className="mx-3 mb-2 px-3 py-2 rounded-xl bg-[var(--warn-soft)] text-[11px] font-sans text-[var(--warn)]">
                文件较大，当前仅展示前 512 KB 内容
              </div>
            )}
            <div className={wrapLines ? '' : 'overflow-x-auto'}>
              {lines.map((lineText, idx) => {
                const lineNum = idx + 1;
                const isTarget = state.targetLine === lineNum;
                return (
                  <div
                    key={idx}
                    ref={isTarget ? targetLineRef : undefined}
                    className={`flex px-3 ${
                      isTarget ? 'bg-[var(--accent-soft)] border-l-2 border-[var(--accent)]' : ''
                    }`}
                  >
                    <span className="w-10 pr-3 text-right select-none text-[var(--fg-faint)] shrink-0">
                      {lineNum}
                    </span>
                    <span
                      className={`flex-1 min-w-0 text-[var(--fg)] ${
                        wrapLines ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'
                      }`}
                    >
                      {lineText || ' '}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
