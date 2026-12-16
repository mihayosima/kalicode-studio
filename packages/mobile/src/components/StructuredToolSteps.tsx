import { useState } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  ChevronUp,
  Eye,
  FileEdit,
  FilePlus2,
  Search,
  Smartphone,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react';
import { platformBridge } from '../platform/bridge';

export interface ToolStepItem {
  id?: string;
  name: string;
  input?: unknown;
  result?: string;
  isError?: boolean;
}

function summarizeTool(tool: ToolStepItem): {
  verb: string;
  target: string;
  filePath?: string;
  kind: 'read' | 'edit' | 'write' | 'bash' | 'search' | 'android' | 'other';
} {
  const name = tool.name.toLowerCase();
  const inp = (tool.input && typeof tool.input === 'object' ? tool.input : {}) as Record<string, unknown>;
  const rawPath = String(inp.file_path ?? inp.path ?? inp.notebook_path ?? '');
  const shortPath = rawPath ? rawPath.split('/').slice(-2).join('/') : '';

  if (name.startsWith('mcp__kalicode-android__')) {
    const shortName = tool.name.slice('mcp__kalicode-android__'.length).replace(/^android_/, '');
    const hint = String(
      inp.packageName ?? inp.text ?? inp.target ?? inp.key ?? inp.alias ?? inp.path ?? inp.query ?? inp.action ?? ''
    ).slice(0, 40);
    return { verb: `Android · ${shortName}`, target: hint, kind: 'android' };
  }
  if (name === 'read') {
    return { verb: '读取文件', target: shortPath || '文件', filePath: rawPath || undefined, kind: 'read' };
  }
  if (name === 'edit' || name === 'multiedit') {
    return { verb: '修改代码', target: shortPath || '文件', filePath: rawPath || undefined, kind: 'edit' };
  }
  if (name === 'write') {
    return { verb: '写入文件', target: shortPath || '新文件', filePath: rawPath || undefined, kind: 'write' };
  }
  if (name === 'bash') {
    const cmd = String(inp.command ?? '').trim().replace(/\s+/g, ' ');
    return { verb: '执行命令', target: cmd.slice(0, 56) || 'shell', kind: 'bash' };
  }
  if (name === 'grep' || name === 'glob' || name === 'ls') {
    const pat = String(inp.pattern ?? inp.path ?? '');
    return { verb: '检索代码', target: pat.slice(0, 44) || '工作区', kind: 'search' };
  }
  return {
    verb: tool.name,
    target: rawPath ? shortPath : Object.values(inp).map(String).join(' ').slice(0, 42),
    filePath: rawPath || undefined,
    kind: 'other',
  };
}

function StepIcon({ kind }: { kind: ReturnType<typeof summarizeTool>['kind'] }) {
  const cls = 'w-3.5 h-3.5 text-[var(--fg-muted)] shrink-0';
  if (kind === 'read') return <Eye className={cls} />;
  if (kind === 'edit') return <FileEdit className={cls} />;
  if (kind === 'write') return <FilePlus2 className={cls} />;
  if (kind === 'bash') return <Terminal className={cls} />;
  if (kind === 'search') return <Search className={cls} />;
  if (kind === 'android') return <Smartphone className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />;
  return <Wrench className={cls} />;
}

export function StructuredToolSteps({
  thinking,
  liveThinking,
  tools,
  done,
  durationMs,
  onInspectFile,
}: {
  thinking: string[];
  liveThinking?: string;
  tools: ToolStepItem[];
  done: boolean;
  durationMs?: number;
  onInspectFile?: (filePath: string) => void;
}) {
  const [expanded, setExpanded] = useState(!done);
  const [thinkingExpanded, setThinkingExpanded] = useState(true);
  const [expandedToolIdx, setExpandedToolIdx] = useState<Record<number, boolean>>({});

  const fullThinking = [
    ...thinking,
    ...(liveThinking && liveThinking.trim() ? [liveThinking] : []),
  ].join('\n\n');

  if (!fullThinking && tools.length === 0 && done) return null;

  const lastTool = tools.length > 0 ? summarizeTool(tools[tools.length - 1]) : null;
  const headerLabel = !done
    ? lastTool
      ? `${lastTool.verb}${lastTool.target ? ` · ${lastTool.target}` : ''}`
      : fullThinking
      ? '思考中...'
      : '处理中...'
    : `已完成${durationMs ? ` ${(durationMs / 1000).toFixed(1)}s` : ''}${
        tools.length > 0 ? ` · ${tools.length} 个步骤` : ''
      }`;

  return (
    <div className="rounded-2xl bg-[var(--surface-1)] border border-[var(--line)] overflow-hidden">
      <button
        type="button"
        onClick={() => {
          platformBridge.haptic('light');
          setExpanded((v) => !v);
        }}
        className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left cursor-pointer"
      >
        <div className="flex items-center gap-2 min-w-0">
          {!done ? (
            <span className="w-2 h-2 rounded-full bg-[var(--accent)] pulse-dot shrink-0" />
          ) : (
            <CheckCircle2 className="w-3.5 h-3.5 text-[var(--live)] shrink-0" />
          )}
          <span className="text-xs font-medium text-[var(--fg-muted)] truncate">{headerLabel}</span>
        </div>
        <ChevronRight
          className={`w-3.5 h-3.5 text-[var(--fg-faint)] shrink-0 transition-transform duration-200 ${
            expanded ? 'rotate-90' : ''
          }`}
        />
      </button>

      {expanded && (
        <div className="border-t border-[var(--line)] divide-y divide-[var(--line)]">
          {fullThinking && (
            <div className="bg-[var(--surface-1)]">
              {/* TOP-PINNED THINKING COLLAPSE HEADER — always reachable at top without scrolling down */}
              <div className="sticky top-0 z-10 px-3.5 py-2 flex items-center justify-between gap-2 bg-[var(--surface-1)] border-b border-[var(--line)]">
                <span className="text-[11px] font-medium text-[var(--fg-muted)]">
                  思考过程 · {fullThinking.length} 字
                </span>
                <button
                  type="button"
                  onClick={() => {
                    platformBridge.haptic('light');
                    setThinkingExpanded((v) => !v);
                  }}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[var(--surface-2)] text-[11px] text-[var(--accent)] font-medium cursor-pointer"
                >
                  <ChevronUp
                    className={`w-3 h-3 transition-transform ${thinkingExpanded ? '' : 'rotate-180'}`}
                  />
                  <span>{thinkingExpanded ? '收起思考' : '展开思考'}</span>
                </button>
              </div>
              {thinkingExpanded && (
                <div className="px-3.5 py-2.5 text-xs text-[var(--fg-muted)] leading-relaxed whitespace-pre-wrap max-h-72 overflow-y-auto">
                  {fullThinking}
                  {!done && Boolean(liveThinking) && <span className="stream-cursor" />}
                </div>
              )}
            </div>
          )}

          {tools.map((tool, i) => {
            const info = summarizeTool(tool);
            const hasResult = tool.result !== undefined;
            const autoShow = Boolean(tool.isError || info.kind === 'bash');
            const isOpen = expandedToolIdx[i] ?? autoShow;
            return (
              <div key={tool.id || i} className="px-3.5 py-2.5 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      if (!hasResult) return;
                      platformBridge.haptic('light');
                      setExpandedToolIdx((prev) => ({ ...prev, [i]: !isOpen }));
                    }}
                    className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
                  >
                    <StepIcon kind={info.kind} />
                    <span className="text-xs font-medium text-[var(--fg)] shrink-0">{info.verb}</span>
                    <span className="text-xs font-mono text-[var(--fg-muted)] truncate">{info.target}</span>
                  </button>
                  <div className="flex items-center gap-2 shrink-0">
                    {info.filePath && (info.kind === 'edit' || info.kind === 'write' || info.kind === 'read') && onInspectFile && (
                      <button
                        type="button"
                        onClick={() => {
                          platformBridge.haptic('light');
                          onInspectFile(info.filePath!);
                        }}
                        className="text-[11px] text-[var(--accent)] font-medium cursor-pointer"
                      >
                        查看
                      </button>
                    )}
                    {tool.isError ? (
                      <XCircle className="w-3.5 h-3.5 text-[var(--danger)]" />
                    ) : hasResult ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-[var(--live)]" />
                    ) : (
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] pulse-dot" />
                    )}
                  </div>
                </div>
                {tool.result && isOpen && (
                  <pre
                    className={`m-0 px-2.5 py-2 rounded-lg text-[11px] font-mono overflow-x-auto whitespace-pre-wrap max-h-40 ${
                      tool.isError
                        ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
                        : 'bg-[var(--code-bg)] text-[var(--fg-muted)]'
                    }`}
                  >
                    {tool.result.slice(0, 1200)}
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
