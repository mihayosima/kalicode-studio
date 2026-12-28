import { memo, useState, type ReactNode } from 'react';
import { Check, Copy, FileText } from 'lucide-react';
import { platformBridge } from '../platform/bridge';
import { parseFileLinkTarget, splitBareFilePaths } from '../lib/filePathLinks';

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

type OnOpenFile = (path: string, line?: number) => void;

function renderFileChip(
  key: string | number,
  label: string,
  path: string,
  line: number | undefined,
  onOpenFile: OnOpenFile,
  isCodeStyle: boolean
) {
  return (
    <button
      key={key}
      type="button"
      onClick={() => {
        platformBridge.haptic('light');
        onOpenFile(path, line);
      }}
      className={
        isCodeStyle
          ? 'inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--accent-soft)] border border-[var(--accent-line)] font-mono text-[13px] text-[var(--accent)] hover:brightness-110 transition cursor-pointer align-baseline max-w-full break-all text-left'
          : 'inline-flex items-center gap-1 text-[var(--accent)] underline underline-offset-2 decoration-[var(--accent-line)] hover:decoration-[var(--accent)] cursor-pointer align-baseline break-all text-left'
      }
    >
      <FileText className="w-3 h-3 shrink-0 opacity-85" />
      <span>{label}</span>
    </button>
  );
}

function renderInline(line: string, onOpenFile?: OnOpenFile): ReactNode[] {
  const tokens = line.split(/(`[^`]+`|\[[^\]]+\]\([^)\s]+\)|\*\*[^*]+\*\*|\*[^*\n]+\*)/g);
  return tokens.flatMap((tok, i) => {
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length >= 2) {
      const inner = tok.slice(1, -1);
      if (onOpenFile) {
        const parsed = parseFileLinkTarget(inner);
        if (parsed) {
          return [renderFileChip(i, inner, parsed.path, parsed.line, onOpenFile, true)];
        }
      }
      return [
        <code
          key={i}
          className="px-1.5 py-0.5 rounded bg-[var(--surface-2)] font-mono text-[13px] text-[var(--fg)]"
        >
          {inner}
        </code>,
      ];
    }
    if (tok.startsWith('[') && tok.includes('](') && tok.endsWith(')')) {
      const m = tok.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      if (m) {
        const label = m[1];
        const href = m[2];
        if (/^https?:\/\//i.test(href)) {
          return [
            <button
              key={i}
              type="button"
              onClick={() => platformBridge.openExternalUrl(href)}
              className="text-[var(--accent)] underline underline-offset-2 cursor-pointer inline"
            >
              {label}
            </button>,
          ];
        }
        if (onOpenFile) {
          const parsed = parseFileLinkTarget(href);
          if (parsed) {
            return [renderFileChip(i, label, parsed.path, parsed.line, onOpenFile, false)];
          }
        }
      }
    }
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length >= 4) {
      return [
        <strong key={i} className="font-semibold text-[var(--fg)]">
          {renderInline(tok.slice(2, -2), onOpenFile)}
        </strong>,
      ];
    }
    if (tok.startsWith('*') && tok.endsWith('*') && tok.length >= 3) {
      return [
        <em key={i} className="italic text-[var(--fg)]">
          {tok.slice(1, -1)}
        </em>,
      ];
    }
    if (onOpenFile) {
      const segs = splitBareFilePaths(tok);
      if (segs.some((s) => s.kind === 'file')) {
        return segs.map((seg, si) =>
          seg.kind === 'file' ? (
            renderFileChip(`${i}_${si}`, seg.text, seg.link.path, seg.link.line, onOpenFile, false)
          ) : (
            <span key={`${i}_${si}`}>{seg.text}</span>
          )
        );
      }
    }
    return [<span key={i}>{tok}</span>];
  });
}

function splitTableRow(row: string): string[] {
  const trimmed = row.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const t = line.trim();
  return /^\|?[\s:-]+\|[\s|:-]*$/.test(t) && t.includes('-');
}

function renderTextBlock(content: string, blockKey: number, onOpenFile?: OnOpenFile) {
  const lines = content.split('\n');
  const nodes: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      nodes.push(
        <div
          key={`${blockKey}_tbl_${i}`}
          className="my-2 overflow-x-auto rounded-xl border border-[var(--line)] bg-[var(--surface-1)]"
        >
          <table className="w-full text-left border-collapse text-[13px]">
            <thead>
              <tr className="border-b border-[var(--line)] bg-[var(--surface-2)]">
                {headers.map((h, hi) => (
                  <th key={hi} className="px-3 py-2 font-semibold text-[var(--fg)] whitespace-nowrap">
                    {renderInline(h, onOpenFile)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--line)]">
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci} className="px-3 py-2 text-[var(--fg)] align-top">
                      {renderInline(r[ci] ?? '', onOpenFile)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    if (trimmed === '---' || trimmed === '***') {
      nodes.push(<hr key={`${blockKey}_hr_${i}`} className="border-0 border-t border-[var(--line)] my-2" />);
      i++;
      continue;
    }
    if (trimmed.startsWith('### ')) {
      nodes.push(
        <h4 key={`${blockKey}_h3_${i}`} className="text-[14px] font-semibold pt-1.5 text-[var(--fg)]">
          {renderInline(trimmed.slice(4), onOpenFile)}
        </h4>
      );
      i++;
      continue;
    }
    if (trimmed.startsWith('## ')) {
      nodes.push(
        <h3 key={`${blockKey}_h2_${i}`} className="text-[15px] font-semibold pt-2 text-[var(--fg)]">
          {renderInline(trimmed.slice(3), onOpenFile)}
        </h3>
      );
      i++;
      continue;
    }
    if (trimmed.startsWith('# ')) {
      nodes.push(
        <h2 key={`${blockKey}_h1_${i}`} className="text-[16px] font-bold pt-2 text-[var(--fg)]">
          {renderInline(trimmed.slice(2), onOpenFile)}
        </h2>
      );
      i++;
      continue;
    }
    if (trimmed.startsWith('> ')) {
      nodes.push(
        <blockquote
          key={`${blockKey}_bq_${i}`}
          className="pl-3 py-0.5 my-1 border-l-2 border-[var(--accent-line)] text-[14px] text-[var(--fg-muted)]"
        >
          {renderInline(trimmed.slice(2), onOpenFile)}
        </blockquote>
      );
      i++;
      continue;
    }
    if (/^[-*]\s+/.test(trimmed)) {
      nodes.push(
        <div key={`${blockKey}_ul_${i}`} className="flex items-start gap-2.5 pl-0.5">
          <span className="mt-2.5 w-1 h-1 rounded-full bg-[var(--fg-muted)] shrink-0" />
          <div className="flex-1 min-w-0">{renderInline(trimmed.replace(/^[-*]\s+/, ''), onOpenFile)}</div>
        </div>
      );
      i++;
      continue;
    }
    if (/^\d+\.\s+/.test(trimmed)) {
      const m = trimmed.match(/^(\d+\.)\s+(.*)$/)!;
      nodes.push(
        <div key={`${blockKey}_ol_${i}`} className="flex items-start gap-2 pl-0.5">
          <span className="text-[var(--fg-muted)] font-mono text-xs mt-0.5 shrink-0">{m[1]}</span>
          <div className="flex-1 min-w-0">{renderInline(m[2], onOpenFile)}</div>
        </div>
      );
      i++;
      continue;
    }
    nodes.push(
      <p key={`${blockKey}_p_${i}`} className="m-0">
        {renderInline(trimmed, onOpenFile)}
      </p>
    );
    i++;
  }

  return (
    <div key={blockKey} className="space-y-1.5">
      {nodes}
    </div>
  );
}

export const MarkdownView = memo(function MarkdownView({
  text,
  streaming = false,
  onOpenFile,
}: {
  text: string;
  streaming?: boolean;
  onOpenFile?: OnOpenFile;
}) {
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
    const tail = text.slice(lastIndex);
    // Support an unclosed streaming code fence cleanly
    const openFence = tail.match(/^([\s\S]*?)```([^\n`]*)\n([\s\S]*)$/);
    if (openFence) {
      if (openFence[1]) blocks.push({ kind: 'text', content: openFence[1] });
      blocks.push({ kind: 'code', lang: openFence[2].trim(), content: openFence[3] });
    } else {
      blocks.push({ kind: 'text', content: tail });
    }
  }

  return (
    <div className="text-[15px] leading-[1.62] text-[var(--fg)] space-y-2.5 break-words">
      {blocks.map((block, idx) =>
        block.kind === 'code' ? (
          <CodeBlock key={idx} lang={block.lang ?? ''} code={block.content} />
        ) : (
          renderTextBlock(block.content, idx, onOpenFile)
        )
      )}
      {streaming && <span className="stream-cursor" />}
    </div>
  );
});
