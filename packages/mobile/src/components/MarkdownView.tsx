import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { platformBridge } from '../platform/bridge';

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const onCopy = async () => {
    await platformBridge.copyText(code);
    platformBridge.haptic('light');
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="my-2.5 rounded-xl overflow-hidden border border-[var(--line)] bg-[var(--code-bg)]">
      <div className="px-3 py-1.5 flex items-center justify-between text-[11px] text-[var(--fg-muted)] border-b border-[var(--line)] bg-[var(--surface-1)]">
        <span className="font-mono">{lang || 'code'}</span>
        <button
          type="button"
          onClick={onCopy}
          className="inline-flex items-center gap-1 hover:text-[var(--fg)] transition cursor-pointer"
        >
          {copied ? <Check className="w-3 h-3 text-[var(--live)]" /> : <Copy className="w-3 h-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="p-3 overflow-x-auto text-[12px] font-mono leading-relaxed text-[var(--fg)] m-0">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderInline(line: string) {
  const tokens = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return tokens.map((tok, i) => {
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length >= 2) {
      return (
        <code
          key={i}
          className="px-1.5 py-0.5 rounded bg-[var(--surface-2)] font-mono text-[13px] text-[var(--fg)]"
        >
          {tok.slice(1, -1)}
        </code>
      );
    }
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length >= 4) {
      return <strong key={i} className="font-semibold text-[var(--fg)]">{tok.slice(2, -2)}</strong>;
    }
    return <span key={i}>{tok}</span>;
  });
}

export function MarkdownView({ text }: { text: string }) {
  const blocks: Array<{ kind: 'code' | 'text'; lang?: string; content: string }> = [];
  const regex = /```([^\n`]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      blocks.push({ kind: 'text', content: text.slice(lastIndex, match.index) });
    }
    blocks.push({ kind: 'code', lang: match[1].trim(), content: match[2].replace(/\n$/, '') });
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < text.length) {
    blocks.push({ kind: 'text', content: text.slice(lastIndex) });
  }

  return (
    <div className="text-[15px] leading-[1.62] text-[var(--fg)] space-y-2.5 break-words">
      {blocks.map((block, idx) => {
        if (block.kind === 'code') {
          return <CodeBlock key={idx} lang={block.lang ?? ''} code={block.content} />;
        }
        const lines = block.content.split('\n');
        return (
          <div key={idx} className="space-y-1.5">
            {lines.map((line, li) => {
              const trimmed = line.trim();
              if (!trimmed) return null;
              if (trimmed.startsWith('### ')) {
                return <h4 key={li} className="text-[14px] font-semibold pt-1.5 text-[var(--fg)]">{renderInline(trimmed.slice(4))}</h4>;
              }
              if (trimmed.startsWith('## ')) {
                return <h3 key={li} className="text-[15px] font-semibold pt-2 text-[var(--fg)]">{renderInline(trimmed.slice(3))}</h3>;
              }
              if (/^[-*]\s+/.test(trimmed)) {
                return (
                  <div key={li} className="flex items-start gap-2.5 pl-0.5">
                    <span className="mt-2.5 w-1 h-1 rounded-full bg-[var(--fg-muted)] shrink-0" />
                    <div className="flex-1 min-w-0">{renderInline(trimmed.replace(/^[-*]\s+/, ''))}</div>
                  </div>
                );
              }
              if (/^\d+\.\s+/.test(trimmed)) {
                const m = trimmed.match(/^(\d+\.)\s+(.*)$/)!;
                return (
                  <div key={li} className="flex items-start gap-2 pl-0.5">
                    <span className="text-[var(--fg-muted)] font-mono text-xs mt-0.5 shrink-0">{m[1]}</span>
                    <div className="flex-1 min-w-0">{renderInline(m[2])}</div>
                  </div>
                );
              }
              return <p key={li} className="m-0">{renderInline(trimmed)}</p>;
            })}
          </div>
        );
      })}
    </div>
  );
}
