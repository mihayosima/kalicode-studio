import { useState } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  Eye,
  FileEdit,
  FilePlus2,
  Search,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react';
import { platformBridge } from '../platform/bridge';

export interface ToolStepItem {
  name: string;
  input?: unknown;
  result?: string;
  isError?: boolean;
}

function summarizeTool(tool: ToolStepItem): {
  verb: string;
  target: string;
  filePath?: string;
  kind: 'read' | 'edit' | 'write' | 'bash' | 'search' | 'other';
} {
  const name = tool.name.toLowerCase();
  const inp = (tool.input && typeof tool.input === 'object' ? tool.input : {}) as Record<string, unknown>;
  const rawPath = String(inp.file_path ?? inp.path ?? inp.notebook_path ?? '');
  const shortPath = rawPath ? rawPath.split('/').slice(-2).join('/') : '';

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
  return <Wrench className={cls} />;
}

export function StructuredToolSteps({
  thinking,
  tools,
  done,
  durationMs,
  onInspectFile,
}: {
  thinking: string[];
  tools: ToolStepItem[];
  done: boolean;
  durationMs?: number;
  onInspectFile?: (filePath: string) => void;
}) {
  const [expanded, setExpanded] = useState(!done);

  if (thinking.length === 0 && tools.length === 0 && done) return null;

  const lastTool = tools.length > 0 ? summarizeTool(tools[tools.length - 1]) : null;
  const headerLabel = !done
    ? lastTool
      ? `${lastTool.verb} · ${lastTool.target}`
      : '正在思考分析...'
    : `已完成${durationMs ? ` ${(durationMs / 1000).toFixed(1)}s` : ''}${
        tools.length > 0 ? ` · ${tools.length} 个执行步骤` : ''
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
          {thinking.length > 0 && (
            <div className="px-3.5 py-2.5 text-xs text-[var(--fg-muted)] leading-relaxed whitespace-pre-wrap">
              {thinking.join('\n').slice(0, 600)}
            </div>
          )}

          {tools.map((tool, i) => {
            const info = summarizeTool(tool);
            const hasResult = tool.result !== undefined;
            return (
              <div key={i} className="px-3.5 py-2.5 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <StepIcon kind={info.kind} />
                    <span className="text-xs font-medium text-[var(--fg)] shrink-0">{info.verb}</span>
                    <span className="text-xs font-mono text-[var(--fg-muted)] truncate">{info.target}</span>
                  </div>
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
                {tool.result && (tool.isError || info.kind === 'bash') && (
                  <pre
                    className={`m-0 px-2.5 py-2 rounded-lg text-[11px] font-mono overflow-x-auto whitespace-pre-wrap max-h-28 ${
                      tool.isError
                        ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
                        : 'bg-[var(--code-bg)] text-[var(--fg-muted)]'
                    }`}
                  >
                    {tool.result.slice(0, 320)}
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
