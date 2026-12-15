import { DEFAULT_OUTPUT_CHARS, summarizePayload, truncateString, type SummaryOptions } from './output.js';

export type AndroidCapabilityTier = 'tier1-readonly' | 'tier2-app-link' | 'tier3-ui-control';

export type McpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface McpToolResult {
  content: McpContentBlock[];
  isError?: boolean;
}

export interface AndroidCapabilityTool {
  readonly name: string;
  readonly tier: AndroidCapabilityTier;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  execute(args: Record<string, any>): Promise<McpToolResult>;
}

export class AndroidToolRegistry {
  private tools = new Map<string, AndroidCapabilityTool>();

  register(tool: AndroidCapabilityTool): void {
    this.tools.set(tool.name, tool);
  }

  registerAll(tools: AndroidCapabilityTool[]): void {
    for (const t of tools) this.register(t);
  }

  list(enabledTiers: Set<AndroidCapabilityTier>): AndroidCapabilityTool[] {
    return Array.from(this.tools.values()).filter((t) => enabledTiers.has(t.tier));
  }

  listAll(): AndroidCapabilityTool[] {
    return Array.from(this.tools.values());
  }

  get(name: string): AndroidCapabilityTool | undefined {
    return this.tools.get(name);
  }
}

export function jsonText(data: unknown, isError = false, options: SummaryOptions = {}): McpToolResult {
  const maxChars = options.maxChars ?? DEFAULT_OUTPUT_CHARS;
  let text: string;
  if (typeof data === 'string') {
    const r = truncateString(data, Math.max(64, maxChars - 60));
    text = r.truncated ? `${r.text}\n...[truncated, original ${r.originalLength} chars]` : data;
  } else if (options.skipSummary) {
    text = JSON.stringify(data);
    if (text.length > maxChars) {
      text = summarizePayload(data, { ...options, maxChars }).text;
    }
  } else {
    text = summarizePayload(data, { ...options, maxChars }).text;
  }
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}
