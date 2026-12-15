export const DEFAULT_OUTPUT_CHARS = 8000;
export const HARD_OUTPUT_CHARS = 16000;

export type DetailLevel = 'summary' | 'default' | 'full';

interface DetailPreset {
  maxStringChars: number;
  maxArrayItems: number;
  maxChars: number;
}

const DETAIL_PRESETS: Record<DetailLevel, DetailPreset> = {
  summary: { maxStringChars: 100, maxArrayItems: 15, maxChars: 4000 },
  default: { maxStringChars: 300, maxArrayItems: 50, maxChars: DEFAULT_OUTPUT_CHARS },
  full: { maxStringChars: 900, maxArrayItems: 150, maxChars: 12000 },
};

export interface TruncationMeta {
  itemsOmitted: number;
  charsOmitted: number;
  fields: Record<string, number>;
  arrays: Record<string, number>;
  keysDropped: number;
  linesOmitted: number;
  notes: string[];
  hints?: string[];
}

export interface SummaryOptions {
  detail?: string;
  maxChars?: number;
  maxStringChars?: number;
  maxArrayItems?: number;
  minStringChars?: number;
  minArrayItems?: number;
  fieldLimits?: Record<string, number>;
  arrayLimits?: Record<string, number>;
  dropKeys?: string[];
  summaryDropKeys?: string[];
  dropEmpty?: boolean;
  dropBase64Like?: boolean;
  hints?: string[];
  baseMeta?: TruncationMeta;
  skipSummary?: boolean;
}

interface ResolvedConfig extends SummaryOptions {
  detail: DetailLevel;
  maxStringChars: number;
  maxArrayItems: number;
}

export interface SummarizeResult {
  data: any;
  text: string;
  meta: TruncationMeta;
}

export function normalizeDetail(value: unknown): DetailLevel {
  if (typeof value !== 'string') return 'default';
  const v = value.trim().toLowerCase();
  return v === 'summary' || v === 'default' || v === 'full' ? v : 'default';
}

export function detailBudget(detail: string): number {
  const d: DetailLevel = detail === 'summary' || detail === 'full' ? detail : 'default';
  return DETAIL_PRESETS[d].maxChars;
}

export function truncateString(
  str: string,
  maxChars: number
): { text: string; truncated: boolean; omitted: number; originalLength: number } {
  if (typeof str !== 'string') {
    return { text: str as unknown as string, truncated: false, omitted: 0, originalLength: 0 };
  }
  const originalLength = str.length;
  if (originalLength <= maxChars) {
    return { text: str, truncated: false, omitted: 0, originalLength };
  }
  if (maxChars <= 0) {
    return { text: '', truncated: true, omitted: originalLength, originalLength };
  }
  let cut = maxChars;
  // Do not split a UTF-16 surrogate pair (emoji, some CJK ext chars).
  const lastCode = str.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut -= 1;
  const kept = str.slice(0, cut);
  return {
    text: kept.endsWith('…') ? kept : `${kept}…`,
    truncated: true,
    omitted: originalLength - cut,
    originalLength,
  };
}

export function createMeta(): TruncationMeta {
  return { itemsOmitted: 0, charsOmitted: 0, fields: {}, arrays: {}, keysDropped: 0, linesOmitted: 0, notes: [] };
}

function noteField(meta: TruncationMeta, key: string, omitted: number): void {
  const field = key || 'value';
  meta.charsOmitted += omitted;
  meta.fields[field] = (meta.fields[field] ?? 0) + 1;
}

export function clipString(value: string, maxChars: number, meta?: TruncationMeta, field?: string): string {
  const r = truncateString(value, maxChars);
  if (r.truncated && meta) noteField(meta, field ?? 'value', r.omitted);
  return r.text;
}

export function mergeMeta(a?: TruncationMeta, b?: TruncationMeta): TruncationMeta {
  if (!a) return b ?? createMeta();
  if (!b) return a;
  const out = createMeta();
  out.itemsOmitted = (a.itemsOmitted ?? 0) + (b.itemsOmitted ?? 0);
  out.charsOmitted = (a.charsOmitted ?? 0) + (b.charsOmitted ?? 0);
  out.linesOmitted = (a.linesOmitted ?? 0) + (b.linesOmitted ?? 0);
  out.keysDropped = (a.keysDropped ?? 0) + (b.keysDropped ?? 0);
  for (const k of new Set([...Object.keys(a.fields ?? {}), ...Object.keys(b.fields ?? {})])) {
    out.fields[k] = (a.fields?.[k] ?? 0) + (b.fields?.[k] ?? 0);
  }
  for (const k of new Set([...Object.keys(a.arrays ?? {}), ...Object.keys(b.arrays ?? {})])) {
    out.arrays[k] = (a.arrays?.[k] ?? 0) + (b.arrays?.[k] ?? 0);
  }
  out.notes = [...(a.notes ?? []), ...(b.notes ?? [])];
  return out;
}

function isLikelyBase64(s: unknown): s is string {
  if (typeof s !== 'string' || s.length < 512) return false;
  return /^[A-Za-z0-9+/=\r\n]+$/.test(s.slice(0, 512));
}

function optimizeNode(node: any, cfg: ResolvedConfig, meta: TruncationMeta, key: string): any {
  if (typeof node === 'string') {
    const hasFieldLimit = Boolean(cfg.fieldLimits && Object.prototype.hasOwnProperty.call(cfg.fieldLimits, key));
    const limit = hasFieldLimit ? cfg.fieldLimits![key] : cfg.maxStringChars;
    if (!hasFieldLimit && cfg.dropBase64Like && isLikelyBase64(node)) {
      meta.charsOmitted += node.length;
      meta.fields[key || 'value'] = (meta.fields[key || 'value'] ?? 0) + 1;
      return `[base64 omitted, ${node.length} chars; use a dedicated file transfer/copy tool]`;
    }
    const r = truncateString(node, limit);
    if (r.truncated) noteField(meta, key, r.omitted);
    return r.text;
  }

  if (Array.isArray(node)) {
    let limit = cfg.arrayLimits && Object.prototype.hasOwnProperty.call(cfg.arrayLimits, key)
      ? cfg.arrayLimits[key]
      : cfg.maxArrayItems;
    let arr = node;
    if (typeof limit === 'number' && limit >= 0 && arr.length > limit) {
      const omitted = arr.length - limit;
      meta.itemsOmitted += omitted;
      const arrKey = key || 'items';
      meta.arrays[arrKey] = (meta.arrays[arrKey] ?? 0) + omitted;
      arr = arr.slice(0, limit);
    }
    return arr.map((item) => optimizeNode(item, cfg, meta, key));
  }

  if (node && typeof node === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(node)) {
      if (cfg.dropKeys && cfg.dropKeys.includes(k)) continue;
      if (cfg.dropEmpty && (v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0))) {
        continue;
      }
      if (cfg.detail === 'summary' && cfg.summaryDropKeys && cfg.summaryDropKeys.includes(k)) {
        meta.keysDropped += 1;
        continue;
      }
      out[k] = optimizeNode(v, cfg, meta, k);
    }
    return out;
  }

  return node;
}

function buildTruncated(meta: TruncationMeta, hints?: string[]): Record<string, any> {
  const out: Record<string, any> = {};
  if (meta.itemsOmitted) out.itemsOmitted = meta.itemsOmitted;
  if (meta.charsOmitted) out.charsOmitted = meta.charsOmitted;
  if (meta.linesOmitted) out.linesOmitted = meta.linesOmitted;
  if (meta.keysDropped) out.keysDropped = meta.keysDropped;
  if (meta.fields && Object.keys(meta.fields).length) out.fields = meta.fields;
  if (meta.arrays && Object.keys(meta.arrays).length) out.arrays = meta.arrays;
  if (meta.notes && meta.notes.length) out.notes = meta.notes;
  const allHints = [...(hints ?? []), ...(meta.hints ?? [])].filter(Boolean);
  if (allHints.length) out.hint = allHints.join(' ');
  out.truncated = true;
  return out;
}

function hasMeta(meta: TruncationMeta): boolean {
  return Boolean(
    meta.itemsOmitted ||
      meta.charsOmitted ||
      meta.linesOmitted ||
      meta.keysDropped ||
      (meta.fields && Object.keys(meta.fields).length) ||
      (meta.arrays && Object.keys(meta.arrays).length) ||
      (meta.notes && meta.notes.length)
  );
}

export function attachMeta(data: any, meta: TruncationMeta, hints?: string[]): any {
  if (!hasMeta(meta)) return data;
  const metaObj = buildTruncated(meta, hints);
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return { ...data, _truncated: metaObj };
  }
  return { value: data, _truncated: metaObj };
}

export function summarizePayload(data: any, options: SummaryOptions = {}): SummarizeResult {
  const detail = normalizeDetail(options.detail);
  const preset = DETAIL_PRESETS[detail];
  const maxChars = Math.max(300, options.maxChars ?? preset.maxChars);
  const minStringChars = options.minStringChars ?? 48;
  const minArrayItems = Math.min(options.minArrayItems ?? 3, options.maxArrayItems ?? preset.maxArrayItems);

  let maxStringChars = options.maxStringChars ?? preset.maxStringChars;
  let maxArrayItems = options.maxArrayItems ?? preset.maxArrayItems;
  const cfgBase: ResolvedConfig = {
    ...options,
    detail,
    maxStringChars,
    maxArrayItems,
  };

  let last: { text: string; meta: TruncationMeta } | null = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const meta = createMeta();
    const optimized = optimizeNode(data, { ...cfgBase, maxStringChars, maxArrayItems }, meta, '');
    const combined = options.baseMeta ? mergeMeta(options.baseMeta, meta) : meta;
    const out = attachMeta(optimized, combined, options.hints);
    const text = JSON.stringify(out);
    if (text.length <= maxChars) {
      return { data: out, text, meta: combined };
    }
    last = { text, meta: combined };
    if (maxStringChars <= minStringChars && maxArrayItems <= minArrayItems) break;
    maxStringChars = Math.max(minStringChars, Math.floor(maxStringChars * 0.6));
    maxArrayItems = Math.max(minArrayItems, Math.floor(maxArrayItems * 0.65));
  }

  // Last-resort wrapper so the output is still valid JSON and explicitly truncated.
  const metaObj = buildTruncated(
    last?.meta ?? createMeta(),
    [...(options.hints ?? []), 'Output exceeded char budget; showing a truncated preview.']
  );
  metaObj.preview = true;
  const previewBudget = Math.max(60, maxChars - 220);
  let preview = truncateString(last?.text ?? '', previewBudget).text;
  let wrapped: Record<string, any> = { _truncated: metaObj, preview };
  let text = JSON.stringify(wrapped);
  if (text.length > maxChars) {
    preview = truncateString(last?.text ?? '', Math.max(32, previewBudget - (text.length - maxChars) - 24)).text;
    wrapped = { _truncated: metaObj, preview };
    text = JSON.stringify(wrapped);
  }
  return { data: wrapped, text, meta: last?.meta ?? createMeta() };
}

function fitTextToBudget(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  try {
    const parsed = JSON.parse(text) as unknown;
    const fitted = summarizePayload(parsed, { maxChars }).text;
    if (fitted.length <= maxChars) return fitted;
  } catch {
    // not JSON, fall through to plain truncation
  }
  const r = truncateString(text, Math.max(0, maxChars - 80));
  return `${r.text}\n...[MCP output truncated: original ${r.originalLength} chars]`;
}

export function enforceResultBudget<T extends { content?: any[] }>(result: T, maxChars = HARD_OUTPUT_CHARS): T {
  if (!result || !Array.isArray(result.content)) return result;
  let remaining = maxChars;
  const content = result.content.map((block) => {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') return block;
    if (block.text.length <= remaining) {
      remaining -= block.text.length;
      return block;
    }
    const fitted = fitTextToBudget(block.text, Math.max(200, remaining));
    remaining = 0;
    return { ...block, text: fitted };
  });
  return { ...result, content };
}

export function buildPageMeta(offset: number, returned: number, hasMore: boolean): Record<string, any> {
  const page: Record<string, any> = { offset, returned, hasMore };
  if (hasMore) {
    page.nextOffset = offset + returned;
    page.hint = `Use offset=${page.nextOffset} to fetch more.`;
  }
  return page;
}
