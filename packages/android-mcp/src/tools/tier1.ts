import fs from 'node:fs';
import os from 'node:os';
import { callBridge, callChannelA, callChannelB, loadLocalConfig, loadMcpConfig, probeBridgeHealth } from '../bridgeClient.js';
import { jsonText, type AndroidCapabilityTool, type AndroidCapabilityTier, type AndroidToolRegistry, type McpContentBlock } from '../types.js';
import {
  attachMeta,
  buildPageMeta,
  clipString,
  createMeta,
  detailBudget,
  normalizeDetail,
  summarizePayload,
  truncateString,
  type SummarizeResult,
  type TruncationMeta,
} from '../output.js';

const detailProp = {
  type: 'string',
  enum: ['summary', 'default', 'full'],
  description: 'Output detail level: summary=minimal, default=balanced, full=longer (still char-budgeted).',
};
const offsetProp = { type: 'number', description: 'Pagination offset (default 0).' };

function clampInt(value: any, def: number, min: number, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : def;
  return Math.max(min, Math.min(max, n));
}

function stripPagingArgs(args: Record<string, any> | undefined): Record<string, any> {
  const rest = { ...(args ?? {}) };
  delete rest.detail;
  delete rest.offset;
  return rest;
}

function paginateResponse(data: any, preferredKeys: string[] | undefined, offset: number, limit: number): any {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const keys = preferredKeys ?? [];
  let key = keys.find((k) => Array.isArray(data[k]));
  if (!key) key = Object.keys(data).find((k) => Array.isArray(data[k]));
  if (!key) return data;
  const arr = data[key];
  const pageItems = arr.slice(offset, offset + limit);
  const hasMore = arr.length > offset + limit;
  const out = { ...data, [key]: pageItems };
  if (offset > 0 || hasMore) out._page = buildPageMeta(offset, pageItems.length, hasMore);
  return out;
}

function headTailChars(text: string, maxChars: number): { text: string; truncated: boolean; omitted: number } {
  if (typeof text !== 'string' || text.length <= maxChars) {
    return { text, truncated: false, omitted: 0 };
  }
  const marker = '\n… [middle truncated] …\n';
  const available = Math.max(40, maxChars - marker.length);
  const headLen = Math.floor(available * 0.45);
  const tailLen = available - headLen;
  let headEnd = headLen;
  const headCode = text.charCodeAt(headEnd - 1);
  if (headCode >= 0xd800 && headCode <= 0xdbff) headEnd -= 1;
  let tailStart = text.length - tailLen;
  const tailCode = text.charCodeAt(tailStart);
  if (tailCode >= 0xdc00 && tailCode <= 0xdfff) tailStart += 1;
  const kept = text.slice(0, headEnd) + marker + text.slice(tailStart);
  return { text: kept, truncated: true, omitted: Math.max(0, text.length - headEnd - (text.length - tailStart)) };
}

function compactLogText(text: string, lineMax: number, maxLines: number, meta: TruncationMeta): string {
  const rawLines = String(text).split(/\r?\n/);
  const clipped = rawLines.map((line) => clipString(line, lineMax, meta, 'logLine'));
  if (clipped.length <= maxLines) return clipped.join('\n');
  const head = Math.floor(maxLines * 0.45);
  const tail = maxLines - head;
  const omitted = clipped.length - maxLines;
  meta.linesOmitted += omitted;
  const marker = `… [${omitted} lines omitted; use packageName/tag/level filters] …`;
  return [...clipped.slice(0, head), marker, ...clipped.slice(clipped.length - tail)].join('\n');
}

function fitLogLines(text: string, maxChars: number, meta: TruncationMeta): string {
  if (typeof text !== 'string' || text.length <= maxChars) return text;
  const lines = text.split(/\r?\n/);
  if (lines.length <= 2) {
    const r = headTailChars(text, maxChars);
    if (r.truncated) meta.charsOmitted += r.omitted;
    return r.text;
  }
  let lo = 2;
  let hi = lines.length - 1;
  let best = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const head = Math.max(1, Math.floor(mid * 0.45));
    const tail = Math.max(1, mid - head);
    const omitted = Math.max(0, lines.length - head - tail);
    const candidate = [
      ...lines.slice(0, head),
      `… [${omitted} lines omitted; use packageName/tag/level filters] …`,
      ...lines.slice(lines.length - tail),
    ].join('\n');
    if (candidate.length <= maxChars) {
      best = { candidate, omitted };
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best) {
    meta.linesOmitted += best.omitted;
    return best.candidate;
  }
  const r = headTailChars(text, maxChars);
  if (r.truncated) meta.charsOmitted += r.omitted;
  return r.text;
}

function compactUiTree(treeData: any, detail: string, maxNodes: number): { data: any; meta: TruncationMeta } {
  const meta = createMeta();
  if (!treeData || typeof treeData !== 'object' || Array.isArray(treeData)) {
    return { data: treeData, meta };
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(treeData)) {
    if (k === 'nodes') continue;
    if (typeof v === 'string') out[k] = clipString(v, detail === 'summary' ? 80 : 200, meta, k);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
    else if (Array.isArray(v)) {
      if (v.length > (detail === 'summary' ? 5 : 20)) meta.itemsOmitted += v.length - (detail === 'summary' ? 5 : 20);
      out[k] = v.slice(0, detail === 'summary' ? 5 : 20);
    } else {
      out[k] = v;
    }
  }

  if (Array.isArray(treeData.nodes)) {
    let nodes = treeData.nodes;
    if (nodes.length > maxNodes) {
      const omitted = nodes.length - maxNodes;
      meta.itemsOmitted += omitted;
      meta.arrays.nodes = (meta.arrays.nodes ?? 0) + omitted;
      nodes = nodes.slice(0, maxNodes);
    }
    const textLimit = detail === 'summary' ? 60 : detail === 'full' ? 400 : 160;
    out.nodes = nodes.map((node: any) => {
      if (!node || typeof node !== 'object') return node;
      const n: Record<string, any> = {};
      if (node.id !== undefined) n.id = node.id;
      if (node.cls !== undefined) n.cls = clipString(String(node.cls), detail === 'summary' ? 32 : 64, meta, 'cls');
      if (typeof node.text === 'string' && node.text) n.text = clipString(node.text, textLimit, meta, 'text');
      else if (node.text !== undefined) n.text = node.text;

      for (const [k, v] of Object.entries(node)) {
        if (['id', 'cls', 'text', 'bounds', 'center', 'flags'].includes(k)) continue;
        if (v === undefined || v === null || v === '') continue;
        if (typeof v === 'string') {
          n[k] = clipString(v, k === 'resId' ? 100 : textLimit, meta, k);
        } else if (typeof v === 'number' || typeof v === 'boolean') {
          n[k] = v;
        } else if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x !== 'object')) {
          n[k] = v.slice(0, detail === 'summary' ? 3 : 8);
        }
      }

      if (Array.isArray(node.bounds) && node.bounds.length === 4) n.bounds = node.bounds;
      if (detail !== 'summary' && Array.isArray(node.center) && node.center.length === 2) n.center = node.center;
      if (node.flags !== undefined) {
        if (Array.isArray(node.flags)) {
          if (node.flags.length > 0) n.flags = node.flags.slice(0, detail === 'summary' ? 3 : 8);
        } else if (typeof node.flags === 'string') {
          n.flags = clipString(node.flags, 80, meta, 'flags');
        } else {
          n.flags = node.flags;
        }
      }
      return n;
    });
  }
  return { data: out, meta };
}

function optimizeLogcat(data: any, detail: string, lines: number): SummarizeResult {
  const budget = detailBudget(detail);
  const meta = createMeta();
  const lineMax = detail === 'summary' ? 120 : detail === 'full' ? 500 : 260;
  const maxLines = Math.min(lines, detail === 'summary' ? 40 : detail === 'full' ? 200 : 80);
  const hints = ['Use packageName/tag/level filters or smaller lines; long logs keep head+tail with omission markers.'];
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return summarizePayload(data, { detail, maxChars: budget, maxStringChars: lineMax, baseMeta: meta, hints });
  }

  const out: Record<string, any> = { ...data };
  for (const key of ['output', 'log', 'text', 'content', 'raw']) {
    if (typeof out[key] === 'string') {
      out[key] = compactLogText(out[key], lineMax, maxLines, meta);
    }
  }
  if (Array.isArray(out.lines)) {
    let arr = out.lines;
    if (arr.length > maxLines) {
      const omitted = arr.length - maxLines;
      meta.itemsOmitted += omitted;
      meta.arrays.lines = (meta.arrays.lines ?? 0) + omitted;
      // logcat lines are usually already tail-selected: keep the tail when trimming
      arr = arr.slice(arr.length - maxLines);
    }
    out.lines = arr.map((line) => (typeof line === 'string' ? clipString(line, lineMax, meta, 'logLine') : line));
  }

  let attached = attachMeta(out, meta, hints);
  let text = JSON.stringify(attached);
  if (text.length <= budget) return { data: attached, text, meta };

  // Trim the largest log text field with a head+tail excerpt to fit the budget.
  const candidates = ['output', 'log', 'text', 'content', 'raw'].filter((k) => typeof out[k] === 'string');
  if (candidates.length > 0) {
    const bigKey = candidates.sort((a, b) => out[b].length - out[a].length)[0];
    const overhead = JSON.stringify(attachMeta({ ...out, [bigKey]: '' }, meta, hints)).length;
    const target = Math.max(200, budget - overhead - 80);
    const trimmedText = fitLogLines(out[bigKey], target, meta);
    if (trimmedText !== out[bigKey]) {
      out[bigKey] = trimmedText;
      attached = attachMeta(out, meta, hints);
      text = JSON.stringify(attached);
      if (text.length <= budget) return { data: attached, text, meta };
    }
  }
  return summarizePayload(out, {
    detail,
    maxChars: budget,
    maxStringChars: Math.max(120, lineMax),
    maxArrayItems: maxLines,
    baseMeta: meta,
    fieldLimits: { output: budget, log: budget, text: budget, content: budget, raw: budget },
    hints,
  });
}

export function createTier1Tools(registry: AndroidToolRegistry, getEnabledTiers: () => Set<AndroidCapabilityTier>): AndroidCapabilityTool[] {
  return [
    {
      name: 'android_bridge_status',
      tier: 'tier1-readonly',
      description: 'Check KaliCode unified Android Bridge (:8790) status, root/Accessibility/Notification readiness, and enabled tools.',
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        const cfg = loadMcpConfig();
        const enabled = getEnabledTiers();
        const health = await probeBridgeHealth();
        return jsonText({
          bridge: 'kalicode-android-mcp',
          version: '0.3.0',
          user: os.userInfo().username,
          uid: typeof process.getuid === 'function' ? process.getuid() : -1,
          enabled: cfg.enabled,
          enabledTiers: Array.from(enabled),
          bridgeHealth: health,
          registeredTools: registry.list(enabled).map((t: AndroidCapabilityTool) => t.name),
        }, false, { maxChars: 4000 });
      },
    },
    {
      name: 'android_device_info',
      tier: 'tier1-readonly',
      description: 'Get live Android device telemetry: model, OxygenOS/Android version, battery level/temperature/charging, RAM, storage, screen size, wake state, Wi-Fi IP/SSID, and current foreground App.',
      inputSchema: { type: 'object', properties: { detail: detailProp } },
      async execute(args: Record<string, any> = {}) {
        const detail = normalizeDetail(args.detail);
        const data = await callChannelB('GET', '/device/info');
        return jsonText(data, false, {
          detail,
          maxChars: detailBudget(detail),
          fieldLimits: { ssid: 80, wifiSsid: 80, ip: 80, foregroundApp: 120 },
        });
      },
    },
    {
      name: 'android_apps_list',
      tier: 'tier1-readonly',
      description: 'List installed Android applications by package name (supports filtering third-party apps and keyword search) plus current foreground app. Output is paginated and field-truncated.',
      inputSchema: {
        type: 'object',
        properties: {
          thirdPartyOnly: { type: 'boolean', description: 'Only list user-installed third-party apps (default true).' },
          query: { type: 'string', description: 'Case-insensitive substring filter on package name.' },
          limit: { type: 'number', description: 'Max packages per page (default 50, max 300).' },
          offset: offsetProp,
          detail: detailProp,
        },
      },
      async execute(args: Record<string, any> = {}) {
        const detail = normalizeDetail(args.detail);
        const limit = clampInt(args.limit, 50, 1, 300);
        const offset = clampInt(args.offset, 0, 0, 10000);
        const fetchLimit = Math.min(300, offset + limit + 1);
        const rest = stripPagingArgs(args);
        rest.limit = fetchLimit;
        const data = await callChannelB('POST', '/apps/list', rest);
        const paged = paginateResponse(data, ['apps', 'packages', 'items'], offset, limit);
        return jsonText(paged, false, {
          detail,
          maxChars: detailBudget(detail),
          maxArrayItems: limit,
          fieldLimits: { label: detail === 'summary' ? 50 : 90, appName: 80, versionName: 50 },
          summaryDropKeys: ['versionCode', 'isSystem', 'uid', 'icon'],
          hints: ['Use query/limit/offset to narrow results; summary omits lower-value fields.'],
        });
      },
    },
    {
      name: 'android_clipboard_read',
      tier: 'tier1-readonly',
      description: 'Read current text or URI from the Android system clipboard (works even in background via dual-channel fallback). Long text is truncated by default.',
      inputSchema: { type: 'object', properties: { detail: detailProp } },
      async execute(args: Record<string, any> = {}) {
        const detail = normalizeDetail(args.detail);
        const opts = {
          detail,
          maxChars: detailBudget(detail),
          fieldLimits: {
            text: detail === 'summary' ? 300 : detail === 'full' ? 5000 : 1500,
            uri: 500,
            label: 120,
          },
          hints: ['Clipboard text was truncated; use detail=full for a longer excerpt.'],
        };
        try {
          const data = await callChannelA('GET', '/clipboard');
          if (
            data &&
            data.ok &&
            ((typeof data.text === 'string' && data.text.length > 0) ||
              (typeof data.uri === 'string' && data.uri.length > 0))
          ) {
            return jsonText(data, false, opts);
          }
        } catch {
          // fall through to Channel B background-safe IClipboard
        }
        const fallback = await callChannelB('GET', '/clipboard');
        return jsonText(fallback, false, opts);
      },
    },
    {
      name: 'android_notifications_list',
      tier: 'tier1-readonly',
      description: 'List active Android status-bar notifications (app name, packageName, title, text, bigText, postTime, key, and quick-reply availability). Text fields are truncated and results paginated.',
      inputSchema: {
        type: 'object',
        properties: {
          packageName: { type: 'string', description: 'Optional package name substring filter (e.g. com.tencent.mm).' },
          limit: { type: 'number', description: 'Max notifications per page (default 20, max 50).' },
          offset: offsetProp,
          detail: detailProp,
        },
      },
      async execute(args: Record<string, any> = {}) {
        const detail = normalizeDetail(args.detail);
        const limit = clampInt(args.limit, 20, 1, 50);
        const offset = clampInt(args.offset, 0, 0, 2000);
        const fetchLimit = Math.min(150, offset + limit + 1);
        const rest = stripPagingArgs(args);
        rest.limit = fetchLimit;
        const data = await callChannelA('POST', '/notifications/list', rest);
        const paged = paginateResponse(data, ['notifications'], offset, limit);
        return jsonText(paged, false, {
          detail,
          maxChars: detailBudget(detail),
          maxArrayItems: limit,
          fieldLimits: {
            title: 120,
            text: detail === 'summary' ? 120 : detail === 'full' ? 600 : 280,
            bigText: detail === 'full' ? 900 : 350,
            subText: 100,
            appName: 60,
            packageName: 100,
            key: 100,
          },
          summaryDropKeys: ['bigText', 'subText', 'actions', 'replyable', 'extras'],
          hints: ['Filter by packageName or use limit/offset; detail=full keeps longer text; key is preserved for notification actions.'],
        });
      },
    },
    {
      name: 'android_storage_list',
      tier: 'tier1-readonly',
      description: 'List files in Android shared storage (/sdcard), sorted newest first. Supports quick aliases: downloads, screenshots, documents, dcim, kalicode, sdcard. Results are paginated and field-truncated.',
      inputSchema: {
        type: 'object',
        properties: {
          alias: {
            type: 'string',
            enum: ['downloads', 'screenshots', 'documents', 'dcim', 'kalicode', 'sdcard'],
            description: 'Quick directory alias (default downloads).',
          },
          path: { type: 'string', description: 'Explicit /sdcard/... path (overrides alias).' },
          maxEntries: { type: 'number', description: 'Max entries per page (default 40, max 200).' },
          offset: offsetProp,
          detail: detailProp,
        },
      },
      async execute(args: Record<string, any> = {}) {
        const detail = normalizeDetail(args.detail);
        const limit = clampInt(args.maxEntries, 40, 1, 200);
        const offset = clampInt(args.offset, 0, 0, 5000);
        const fetchLimit = Math.min(300, offset + limit + 1);
        const rest = stripPagingArgs(args);
        delete rest.maxEntries;
        rest.maxEntries = fetchLimit;
        const data = await callChannelB('POST', '/storage/list', rest);
        const paged = paginateResponse(data, ['entries', 'files', 'items'], offset, limit);
        return jsonText(paged, false, {
          detail,
          maxChars: detailBudget(detail),
          maxArrayItems: limit,
          maxStringChars: detail === 'summary' ? 90 : 160,
          fieldLimits: { name: 120, path: 180, displayName: 120 },
          summaryDropKeys: ['uri', 'mime'],
          hints: ['Use alias/path and maxEntries/offset to narrow results.'],
        });
      },
    },
    {
      name: 'android_storage_read',
      tier: 'tier1-readonly',
      description: 'Read a file from Android /sdcard storage as text or base64, or copy it into Kali workspace (/home/dev/.kalicode/exchange/ or custom destKaliPath) so CLI tools can inspect it directly. Large content is truncated; prefer copy-to-kali for whole files.',
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'File path under /sdcard (e.g. /sdcard/Download/foo.txt).' },
          mode: {
            type: 'string',
            enum: ['text', 'base64', 'copy-to-kali'],
            description: 'How to read the file (default text). Use copy-to-kali for images/PDFs/binaries.',
          },
          maxBytes: { type: 'number', description: 'Max bytes to request in text/base64 mode (default 6144 text / 8192 base64, capped at 32768).' },
          destKaliPath: { type: 'string', description: 'Target path inside Kali when mode is copy-to-kali.' },
          detail: detailProp,
        },
      },
      async execute(args: Record<string, any> = {}) {
        const detail = normalizeDetail(args.detail);
        const mode = typeof args.mode === 'string' ? args.mode : 'text';
        const defaultMax = mode === 'base64' ? 8192 : 6144;
        const maxBytes = clampInt(args.maxBytes, defaultMax, 256, 32768);
        const rest = stripPagingArgs(args);
        rest.maxBytes = maxBytes;
        const data = await callChannelB('POST', '/storage/read', rest, 30_000);
        return jsonText(data, false, {
          detail,
          maxChars: detailBudget(detail),
          maxStringChars: detail === 'summary' ? 500 : detail === 'full' ? 5000 : 2200,
          fieldLimits: {
            content: detail === 'full' ? 6000 : 2500,
            text: detail === 'full' ? 6000 : 2500,
            data: detail === 'full' ? 6000 : 2500,
            base64: detail === 'full' ? 6000 : 2500,
          },
          hints: ['Content may be truncated; increase maxBytes (up to 32768) or use mode=copy-to-kali to inspect the whole file in the Kali workspace.'],
        });
      },
    },
    {
      name: 'android_calendar_list',
      tier: 'tier1-readonly',
      description: 'Query Android calendar events within a time window (defaults to yesterday through next 14 days). Results are paginated and long descriptions are truncated.',
      inputSchema: {
        type: 'object',
        properties: {
          startMs: { type: 'number', description: 'Start timestamp in epoch milliseconds.' },
          endMs: { type: 'number', description: 'End timestamp in epoch milliseconds.' },
          limit: { type: 'number', description: 'Max events per page (default 30, max 100).' },
          offset: offsetProp,
          detail: detailProp,
        },
      },
      async execute(args: Record<string, any> = {}) {
        const detail = normalizeDetail(args.detail);
        const limit = clampInt(args.limit, 30, 1, 100);
        const offset = clampInt(args.offset, 0, 0, 2000);
        const fetchLimit = Math.min(200, offset + limit + 1);
        const rest = stripPagingArgs(args);
        rest.limit = fetchLimit;
        const data = await callChannelA('POST', '/calendar/list', rest);
        const paged = paginateResponse(data, ['events', 'items'], offset, limit);
        return jsonText(paged, false, {
          detail,
          maxChars: detailBudget(detail),
          maxArrayItems: limit,
          fieldLimits: {
            title: 120,
            description: detail === 'full' ? 800 : 240,
            location: 100,
            organizer: 80,
          },
          summaryDropKeys: ['description', 'organizer', 'attendees', 'recurrence', 'timezone'],
          hints: ['Use limit/offset to page; summary omits description/attendees.'],
        });
      },
    },
    {
      name: 'android_contacts_search',
      tier: 'tier1-readonly',
      description: 'Search Android contacts by display name or phone number substring. Results are paginated with truncated fields.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Name or phone number substring (empty lists first N contacts).' },
          limit: { type: 'number', description: 'Max contacts per page (default 20, max 100).' },
          offset: offsetProp,
          detail: detailProp,
        },
      },
      async execute(args: Record<string, any> = {}) {
        const detail = normalizeDetail(args.detail);
        const limit = clampInt(args.limit, 20, 1, 100);
        const offset = clampInt(args.offset, 0, 0, 2000);
        const fetchLimit = Math.min(200, offset + limit + 1);
        const rest = stripPagingArgs(args);
        rest.limit = fetchLimit;
        const data = await callChannelA('POST', '/contacts/search', rest);
        const paged = paginateResponse(data, ['contacts', 'items'], offset, limit);
        return jsonText(paged, false, {
          detail,
          maxChars: detailBudget(detail),
          maxArrayItems: limit,
          maxStringChars: detail === 'summary' ? 60 : detail === 'full' ? 300 : 100,
          fieldLimits: {
            displayName: 80,
            name: 80,
            phone: 80,
            number: 80,
            email: 80,
            company: 80,
            note: 200,
          },
          summaryDropKeys: ['photoUri', 'photo', 'avatar', 'thumbnail', 'lookupKey', 'notes', 'addresses', 'organizations'],
          hints: ['Use query/limit/offset to narrow results.'],
        });
      },
    },
    {
      name: 'android_sms_list',
      tier: 'tier1-readonly',
      description: 'Read recent Android SMS messages (useful for OTP codes, notifications, or message lookups). Message bodies are truncated and results paginated.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Max messages per page (default 15, max 100).' },
          offset: offsetProp,
          sender: { type: 'string', description: 'Optional sender address substring filter.' },
          query: { type: 'string', description: 'Optional message body substring filter.' },
          detail: detailProp,
        },
      },
      async execute(args: Record<string, any> = {}) {
        const detail = normalizeDetail(args.detail);
        const limit = clampInt(args.limit, 15, 1, 100);
        const offset = clampInt(args.offset, 0, 0, 5000);
        const fetchLimit = Math.min(200, offset + limit + 1);
        const rest = stripPagingArgs(args);
        rest.limit = fetchLimit;
        const data = await callChannelA('POST', '/sms/list', rest);
        const paged = paginateResponse(data, ['messages', 'sms', 'items'], offset, limit);
        return jsonText(paged, false, {
          detail,
          maxChars: detailBudget(detail),
          maxArrayItems: limit,
          fieldLimits: {
            body: detail === 'summary' ? 100 : detail === 'full' ? 900 : 280,
            sender: 60,
            address: 60,
            subject: 120,
          },
          summaryDropKeys: ['type', 'read', 'seen', 'threadId', 'serviceCenter', 'dateSent', 'protocol', 'locked'],
          hints: ['Use sender/query + limit/offset to narrow messages; detail=full keeps longer bodies.'],
        });
      },
    },
    {
      name: 'android_logcat_read',
      tier: 'tier1-readonly',
      description: 'Fetch recent Android logcat output filtered by packageName (auto-resolves PID), tag, and log level. Output is line/char limited; long logs keep head+tail with omission markers.',
      inputSchema: {
        type: 'object',
        properties: {
          packageName: { type: 'string', description: 'Optional app package name to filter by its live PID.' },
          tag: { type: 'string', description: 'Optional logcat tag filter.' },
          level: { type: 'string', enum: ['V', 'D', 'I', 'W', 'E', 'F'], description: 'Minimum log level (default I).' },
          lines: { type: 'number', description: 'Number of tail lines (default 80, max 500).' },
          clearAfter: { type: 'boolean', description: 'Clear logcat buffer after reading (default false).' },
          detail: detailProp,
        },
      },
      async execute(args: Record<string, any> = {}) {
        const detail = normalizeDetail(args.detail);
        const lines = clampInt(args.lines, 80, 1, 500);
        const rest = stripPagingArgs(args);
        rest.lines = lines;
        const data = await callChannelB('POST', '/logcat/read', rest);
        const fitted = optimizeLogcat(data, detail, lines);
        return { content: [{ type: 'text', text: fitted.text }] };
      },
    },
    {
      name: 'android_screen_capture',
      tier: 'tier1-readonly',
      description: 'Capture the current Android screen as a resized JPEG/PNG image returned directly as an MCP image block (plus screen resolution metadata and optional saveToKaliPath).',
      inputSchema: {
        type: 'object',
        properties: {
          maxSide: { type: 'number', description: 'Resize longest screen edge to this pixel size (default 960).' },
          quality: { type: 'number', description: 'JPEG quality 30-100 (default 75).' },
          format: { type: 'string', enum: ['jpeg', 'png'], description: 'Image format (default jpeg).' },
          saveToKaliPath: { type: 'string', description: 'Optional Kali path to also save the screenshot file.' },
        },
      },
      async execute(args: Record<string, any> = {}) {
        const req = {
          ...args,
          maxSide: clampInt(args.maxSide, 960, 320, 2400),
        };
        const res = await callChannelB('POST', '/screen/capture', req, 20_000);
        const meta = {
          ok: res.ok,
          imageWidth: res.width,
          imageHeight: res.height,
          screenWidth: res.screenWidth,
          screenHeight: res.screenHeight,
          scaleX: res.scaleX,
          scaleY: res.scaleY,
          sizeBytes: res.sizeBytes,
          ...(res.savedPath ? { savedPath: res.savedPath } : {}),
          ...(res.error ? { error: String(res.error).slice(0, 300) } : {}),
        };
        const content: McpContentBlock[] = [{ type: 'text', text: JSON.stringify(meta) }];
        if (typeof res.base64 === 'string' && res.base64.length > 0) {
          content.push({
            type: 'image',
            data: res.base64,
            mimeType: res.mimeType || 'image/jpeg',
          });
        }
        return { content };
      },
    },
    {
      name: 'android_ui_observe',
      tier: 'tier1-readonly',
      description: 'Primary screen inspection tool: returns the pruned Accessibility UI tree (nodeId, text, desc, resId, bounds, center, flags) and foreground app info. Output is node/field truncated; set includeScreenshot=true to also attach a resized screenshot image.',
      inputSchema: {
        type: 'object',
        properties: {
          maxNodes: { type: 'number', description: 'Max UI nodes to return (default 60, max 300).' },
          includeScreenshot: {
            type: 'boolean',
            description: 'Also capture and attach a compressed screenshot image (default false; enable for WebViews/custom graphics).',
          },
          maxSide: { type: 'number', description: 'Screenshot max edge pixels if includeScreenshot=true (default 960).' },
          detail: detailProp,
        },
      },
      async execute(args: Record<string, any> = {}) {
        const detail = normalizeDetail(args.detail);
        const maxNodes = clampInt(args.maxNodes, 60, 1, 300);
        const includeScreenshot = Boolean(args.includeScreenshot);
        let treeData;
        let usedFallback = false;
        try {
          treeData = await callChannelA('POST', '/ui/tree', { maxNodes });
        } catch (err) {
          usedFallback = true;
          const fallback = await callChannelB('POST', '/ui/dump-xml', { maxNodes });
          treeData = {
            ...fallback,
            fallbackSource: 'channelB-uiautomator',
            channelAError: err instanceof Error ? err.message : String(err),
          };
        }

        let text;
        if (usedFallback) {
          const fitted = summarizePayload(treeData, {
            detail,
            maxChars: detailBudget(detail),
            maxStringChars: detail === 'summary' ? 1000 : detail === 'full' ? 8000 : 4000,
            fieldLimits: {
              xml: detail === 'full' ? 6000 : 3500,
              dump: detail === 'full' ? 6000 : 3500,
              content: detail === 'full' ? 6000 : 3500,
            },
            hints: ['Channel A UI tree unavailable; XML fallback is truncated. Use packageName/tag or detail=summary.'],
          });
          text = fitted.text;
        } else {
          const compact = compactUiTree(treeData, detail, maxNodes);
          const fitted = summarizePayload(compact.data, {
            detail,
            maxChars: detailBudget(detail),
            maxArrayItems: maxNodes,
            maxStringChars: detail === 'summary' ? 80 : detail === 'full' ? 400 : 180,
            baseMeta: compact.meta,
            hints: ['Use detail=summary or reduce maxNodes for a smaller tree; nodeId is preserved for android_ui_tap/input.'],
          });
          text = fitted.text;
        }

        const content: McpContentBlock[] = [{ type: 'text', text }];
        if (includeScreenshot) {
          const cap = await callChannelB('POST', '/screen/capture', {
            maxSide: clampInt(args.maxSide, 960, 320, 2400),
            quality: 72,
            format: 'jpeg',
          });
          if (typeof cap.base64 === 'string' && cap.base64.length > 0) {
            content.push({
              type: 'image',
              data: cap.base64,
              mimeType: cap.mimeType || 'image/jpeg',
            });
          }
        }
        return { content };
      },
    },
    {
      name: 'android_web_console_errors',
      tier: 'tier1-readonly',
      description:
        'Read captured browser console/runtime errors from KaliCode Debug Proxy (:8788) and list active local web preview ports.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Max error items to return (default 15, max 50).' },
          detail: detailProp,
        },
      },
      async execute(args: Record<string, any> = {}) {
        const detail = normalizeDetail(args.detail);
        const limit = clampInt(args.limit, 15, 1, 50);
        const token = process.env.KALICODE_TOKEN || loadLocalConfig().token || '';
        const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
        const [fbResp, tgtResp] = await Promise.all([
          fetch('http://127.0.0.1:8787/api/feedback', { headers, signal: AbortSignal.timeout(5000) }),
          fetch('http://127.0.0.1:8787/api/targets', { headers, signal: AbortSignal.timeout(5000) }),
        ]);
        if (!fbResp.ok || !tgtResp.ok) {
          return jsonText(
            {
              ok: false,
              error: `Daemon API error (feedback=${fbResp.status}, targets=${tgtResp.status})`,
            },
            true
          );
        }
        const fbJson = (await fbResp.json()) as { items?: any[] };
        const tgtJson = (await tgtResp.json()) as { targets?: any[]; debugProxy?: any };
        const items = Array.isArray(fbJson.items) ? fbJson.items.slice(0, limit) : [];
        return jsonText(
          {
            ok: true,
            debugProxy: tgtJson.debugProxy,
            webTargets: (tgtJson.targets ?? []).filter((t: any) => t.kind === 'web-server'),
            errorCount: items.length,
            errors: items,
          },
          false,
          { detail, maxChars: detailBudget(detail), maxArrayItems: limit }
        );
      },
    },
    {
      name: 'android_audio_transcribe',
      tier: 'tier1-readonly',
      description:
        'Transcribe a local audio file (WAV 16kHz preferred; from Kali path or Android /sdcard path) using the local offline SenseVoice ASR worker (:8789).',
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Path to audio file in Kali or Android /sdcard.' },
        },
      },
      async execute(args: Record<string, any> = {}) {
        const rawPath = String(args.path ?? '').trim();
        if (!rawPath) return jsonText({ ok: false, error: 'path is required' }, true);

        let localPath = rawPath;
        if (!fs.existsSync(localPath) && (rawPath.startsWith('/sdcard') || rawPath.startsWith('/storage/'))) {
          const copied = await callBridge<{ kaliPath?: string }>('POST', '/storage/read', {
            path: rawPath,
            mode: 'copy-to-kali',
          }, 30_000);
          if (copied.kaliPath) localPath = copied.kaliPath;
        }
        if (!fs.existsSync(localPath)) {
          return jsonText({ ok: false, error: `Audio file not found: ${rawPath}` }, true);
        }

        // Ensure local SenseVoice ASR worker is warmed up
        const token = process.env.KALICODE_TOKEN || loadLocalConfig().token || '';
        const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
        await fetch('http://127.0.0.1:8787/api/voice/warmup', {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(15_000),
        }).catch(() => {});

        const stat = fs.statSync(localPath);
        if (stat.size > 25 * 1024 * 1024) {
          return jsonText({ ok: false, error: `Audio file too large (${(stat.size / 1024 / 1024).toFixed(1)} MB > 25 MB)` }, true);
        }
        const bytes = fs.readFileSync(localPath);
        const resp = await fetch('http://127.0.0.1:8789/transcribe', {
          method: 'POST',
          headers: { 'Content-Type': 'audio/wav' },
          body: bytes,
          signal: AbortSignal.timeout(30_000),
        });
        const raw = await resp.text();
        let result: { text?: string; error?: string } = {};
        try {
          result = JSON.parse(raw) as typeof result;
        } catch {
          return jsonText({ ok: false, error: `ASR invalid response (HTTP ${resp.status}): ${raw.slice(0, 120)}` }, true);
        }
        if (!resp.ok) {
          return jsonText({ ok: false, error: result.error || `ASR HTTP ${resp.status}` }, true);
        }
        return jsonText({ ok: true, path: rawPath, text: (result.text ?? '').trim() });
      },
    },
    {
      name: 'android_location_get',
      tier: 'tier1-readonly',
      description:
        'Get the phone GPS/network geographic location (latitude, longitude, accuracy, provider, optional Chinese reverse-geocoded address). Uses cached fix by default for speed; set fresh=true for a new GPS/network fix.',
      inputSchema: {
        type: 'object',
        properties: {
          fresh: {
            type: 'boolean',
            description: 'Request a fresh single location fix instead of cached last-known location (default false).',
          },
          timeoutMs: {
            type: 'number',
            description: 'Timeout in ms when fresh=true (default 8000, max 20000).',
          },
          geocode: {
            type: 'boolean',
            description: 'Reverse-geocode coordinates into human-readable city/street address (default true).',
          },
        },
      },
      async execute(args: Record<string, any> = {}) {
        const timeoutMs = clampInt(args.timeoutMs, 8000, 1500, 20_000);
        const data = await callBridge(
          'POST',
          '/location/get',
          {
            fresh: Boolean(args.fresh),
            timeoutMs,
            geocode: args.geocode !== false,
          },
          timeoutMs + 6000
        );
        return jsonText(data, !data.ok);
      },
    },
    {
      name: 'android_photos_query',
      tier: 'tier1-readonly',
      description:
        'Query Android MediaStore photos/screenshots/videos by album (e.g. Screenshots, Camera, WeiXin), filename, or recent hours. Optionally returns up to 4 compact JPEG thumbnails directly as image blocks.',
      inputSchema: {
        type: 'object',
        properties: {
          album: {
            type: 'string',
            description: 'Optional album/bucket substring (e.g. Screenshots, Camera, WeiXin, Download).',
          },
          query: {
            type: 'string',
            description: 'Optional filename substring filter.',
          },
          mediaType: {
            type: 'string',
            enum: ['image', 'video', 'all'],
            description: 'Media type filter (default image).',
          },
          sinceHours: {
            type: 'number',
            description: 'Optional filter: only items modified within the last N hours.',
          },
          limit: {
            type: 'number',
            description: 'Max items to return (default 12, max 50).',
          },
          offset: offsetProp,
          includeThumbnail: {
            type: 'boolean',
            description: 'Attach JPEG thumbnails (max 4 images) so you can inspect photos directly (default false).',
          },
          thumbnailMaxWidth: {
            type: 'number',
            description: 'Max thumbnail width in px when includeThumbnail=true (default 320, max 640).',
          },
        },
      },
      async execute(args: Record<string, any> = {}) {
        const limit = clampInt(args.limit, 12, 1, 50);
        const offset = clampInt(args.offset, 0, 0, 2000);
        const includeThumbnail = Boolean(args.includeThumbnail);
        const data = await callBridge<any>('POST', '/photos/query', {
          album: typeof args.album === 'string' ? args.album : '',
          query: typeof args.query === 'string' ? args.query : '',
          mediaType: typeof args.mediaType === 'string' ? args.mediaType : 'image',
          sinceHours: typeof args.sinceHours === 'number' ? args.sinceHours : 0,
          limit,
          offset,
          includeThumbnail,
          thumbnailMaxWidth: clampInt(args.thumbnailMaxWidth, 320, 120, 640),
        });

        const rawItems: any[] = Array.isArray(data.items) ? data.items : [];
        const imageBlocks: Array<{ type: 'image'; data: string; mimeType: string }> = [];
        const cleanItems = rawItems.map((it) => {
          const { thumbnailBase64, thumbnailMimeType, ...meta } = it;
          if (typeof thumbnailBase64 === 'string' && thumbnailBase64.length > 0 && imageBlocks.length < 4) {
            imageBlocks.push({
              type: 'image',
              data: thumbnailBase64,
              mimeType: thumbnailMimeType || 'image/jpeg',
            });
          }
          return meta;
        });

        const textPart = jsonText({ ...data, items: cleanItems }, !data.ok);
        if (imageBlocks.length === 0) return textPart;
        return {
          content: [...textPart.content, ...imageBlocks],
          isError: textPart.isError,
        };
      },
    },
  ];
}
