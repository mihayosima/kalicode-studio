import { ShieldAlert, Check, CheckCheck, X } from 'lucide-react';
import type { PendingPermissionRequest } from '@kalicode/shared';
import { platformBridge } from '../platform/bridge';

function formatToolDisplayName(name: string): string {
  if (name.startsWith('mcp__kalicode-android__')) {
    return `Android · ${name.slice('mcp__kalicode-android__'.length).replace(/^android_/, '')}`;
  }
  return name;
}

function summarizeInput(input: Record<string, unknown>): string {
  if (!input || typeof input !== 'object') return '';
  if (typeof input.command === 'string') return input.command;
  if (typeof input.file_path === 'string') return input.file_path;
  if (typeof input.path === 'string') return input.path;
  if (typeof input.packageName === 'string') return input.packageName;
  if (typeof input.url === 'string') return input.url;
  try {
    const s = JSON.stringify(input, null, 2);
    return s.length > 260 ? s.slice(0, 260) + '…' : s;
  } catch {
    return '';
  }
}

export function PermissionPromptCard({
  request,
  onRespond,
}: {
  request: PendingPermissionRequest;
  onRespond: (behavior: 'allow' | 'deny', alwaysAllowTool?: boolean) => void;
}) {
  const summary = summarizeInput(request.input);

  return (
    <div className="px-3 pb-2 shrink-0">
      <div className="max-w-2xl mx-auto rounded-2xl bg-[var(--surface-2)] border border-[var(--warn)] p-3.5 space-y-2.5 anim-enter">
        <div className="flex items-start gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-[var(--warn-soft)] flex items-center justify-center shrink-0">
            <ShieldAlert className="w-4 h-4 text-[var(--warn)]" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-semibold text-[var(--fg)]">
              请求执行权限 · <span className="font-mono text-[var(--accent)]">{formatToolDisplayName(request.toolName)}</span>
            </div>
            {request.description && (
              <div className="text-[11px] text-[var(--fg-muted)] mt-0.5">{request.description}</div>
            )}
          </div>
        </div>

        {summary && (
          <pre className="m-0 px-3 py-2 rounded-xl bg-[var(--code-bg)] border border-[var(--line)] text-[11px] font-mono text-[var(--fg)] whitespace-pre-wrap break-all max-h-28 overflow-y-auto">
            {summary}
          </pre>
        )}

        <div className="flex items-center gap-2 pt-0.5">
          <button
            type="button"
            onClick={() => {
              platformBridge.haptic('medium');
              onRespond('deny', false);
            }}
            className="px-3 py-2 rounded-xl bg-[var(--danger-soft)] text-[var(--danger)] text-xs font-medium inline-flex items-center gap-1 cursor-pointer pressable"
          >
            <X className="w-3.5 h-3.5" />
            <span>拒绝</span>
          </button>
          <button
            type="button"
            onClick={() => {
              platformBridge.haptic('light');
              onRespond('allow', false);
            }}
            className="flex-1 py-2 px-3 rounded-xl bg-[var(--cta-bg)] text-[var(--cta-fg)] text-xs font-semibold inline-flex items-center justify-center gap-1 cursor-pointer pressable"
          >
            <Check className="w-3.5 h-3.5" />
            <span>允许一次</span>
          </button>
          <button
            type="button"
            onClick={() => {
              platformBridge.haptic('medium');
              onRespond('allow', true);
            }}
            className="px-3 py-2 rounded-xl bg-[var(--accent-soft)] text-[var(--accent)] text-xs font-medium inline-flex items-center gap-1 cursor-pointer pressable"
          >
            <CheckCheck className="w-3.5 h-3.5" />
            <span>本会话放行</span>
          </button>
        </div>
      </div>
    </div>
  );
}
