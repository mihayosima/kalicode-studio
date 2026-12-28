export interface ParsedFileLink {
  path: string;
  line?: number;
  endLine?: number;
}

const FILE_EXTENSIONS = new Set([
  'md',
  'mdx',
  'markdown',
  'txt',
  'log',
  'json',
  'jsonl',
  'yaml',
  'yml',
  'toml',
  'ini',
  'conf',
  'cfg',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'java',
  'kt',
  'kts',
  'xml',
  'html',
  'htm',
  'css',
  'scss',
  'less',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'sql',
  'c',
  'h',
  'cc',
  'cpp',
  'hpp',
  'rs',
  'go',
  'rb',
  'php',
  'swift',
  'gradle',
  'properties',
  'csv',
  'tsv',
  'svg',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'bmp',
  'pdf',
  'lock',
]);

const KNOWN_ABS_PREFIXES = [
  '/home/',
  '/sdcard/',
  '/storage/',
  '/tmp/',
  '/opt/',
  '/etc/',
  '/var/',
  '/data/',
  '/root/',
  '/usr/',
];

const SPECIAL_BASENAMES = new Set(['Dockerfile', 'Makefile', 'LICENSE', '.env', '.gitignore']);

function hasKnownExtension(cleanPath: string): boolean {
  const base = cleanPath.split('/').pop() ?? '';
  if (!base) return false;
  if (SPECIAL_BASENAMES.has(base)) return true;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return false;
  const ext = base.slice(dot + 1).toLowerCase();
  return FILE_EXTENSIONS.has(ext);
}

/**
 * Parse a candidate string (inline code token or markdown link target) into a file path + optional line range.
 * Returns null if the token does not look like a real file path (e.g. URL, shell command, package name, API route).
 */
export function parseFileLinkTarget(raw: string): ParsedFileLink | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 400) return null;
  if (/[\r\n\t\s]/.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed)) return null;
  if (/[|;&$`<>]/.test(trimmed)) return null;

  let working = trimmed;
  let explicitFileUri = false;
  if (working.startsWith('file://')) {
    explicitFileUri = true;
    working = working.replace(/^file:\/\/\/?/, '/');
    try {
      working = decodeURIComponent(working);
    } catch {
      // ignore
    }
  }

  let line: number | undefined;
  let endLine: number | undefined;

  const hashMatch = working.match(/#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) {
    line = Number(hashMatch[1]);
    if (hashMatch[2]) endLine = Number(hashMatch[2]);
    working = working.slice(0, hashMatch.index);
  } else {
    const colonMatch = working.match(/:(\d+)(?::\d+)?$/);
    if (colonMatch) {
      line = Number(colonMatch[1]);
      working = working.slice(0, colonMatch.index);
    }
  }

  if (!working || working.endsWith('/')) return null;

  // Reject Android package names or domain names like com.kalicode.mobile or api.deepseek.com
  if (!working.includes('/') && !hasKnownExtension(working)) {
    return null;
  }

  // Reject API routes like /api/health unless it's a known filesystem prefix or has a file extension
  if (working.startsWith('/')) {
    const knownRoot = KNOWN_ABS_PREFIXES.some((p) => working.startsWith(p));
    if (!explicitFileUri && !knownRoot && !hasKnownExtension(working)) {
      return null;
    }
    return { path: working, line, endLine };
  }

  if (working.startsWith('~/') || working.startsWith('./') || working.startsWith('../')) {
    const afterPrefix = working.replace(/^(~\/|\.\.?\/)+/, '');
    if (!afterPrefix) return null;
    return { path: working, line, endLine };
  }

  // Relative path with directory or bare filename with known extension
  if (hasKnownExtension(working)) {
    // Reject obvious URLs or host:port fragments
    if (working.includes('://')) return null;
    return { path: working, line, endLine };
  }

  return null;
}

export type TextSegment =
  | { kind: 'text'; text: string }
  | { kind: 'file'; text: string; link: ParsedFileLink };

const BARE_PATH_REGEX =
  /(?:file:\/\/\/?[^\s"'`<>()[\]{}，。；：、！？）】》]+|(?:~\/|\.\.?\/|\/(?:home|sdcard|storage|tmp|opt|etc|var|data|root|usr)\/)[^\s"'`<>()[\]{}，。；：、！？）】》]+|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?)?(?:#L\d+(?:-L?\d+)?)?)/g;

/**
 * Split a plain prose fragment into text and clickable bare file path segments.
 */
export function splitBareFilePaths(text: string): TextSegment[] {
  if (!text) return [];
  const out: TextSegment[] = [];
  let lastIndex = 0;
  BARE_PATH_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = BARE_PATH_REGEX.exec(text)) !== null) {
    // Skip URL tails such as "https://example.com/docs/index.html"
    const before = text.slice(Math.max(0, match.index - 8), match.index);
    if (/https?:\/\/$/i.test(before) || before.endsWith('://')) continue;
    let rawTok = match[0];
    // Trim trailing English punctuation that might end a sentence (e.g. "foo.md." or "foo.md,")
    let trailing = '';
    while (rawTok.length > 1 && /[.,;!?:'")\]}>]$/.test(rawTok)) {
      trailing = rawTok[rawTok.length - 1] + trailing;
      rawTok = rawTok.slice(0, -1);
    }

    const parsed = parseFileLinkTarget(rawTok);
    if (!parsed) continue;

    if (match.index > lastIndex) {
      out.push({ kind: 'text', text: text.slice(lastIndex, match.index) });
    }
    out.push({ kind: 'file', text: rawTok, link: parsed });
    if (trailing) {
      out.push({ kind: 'text', text: trailing });
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    out.push({ kind: 'text', text: text.slice(lastIndex) });
  }
  return out;
}
