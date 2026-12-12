export type AndroidCapabilityTier = 'tier1-readonly' | 'tier2-app-link' | 'tier3-ui-control';

export interface AndroidCapabilityTool {
  readonly name: string;
  readonly tier: AndroidCapabilityTier;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  execute(args: Record<string, unknown>): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;
}

export class AndroidToolRegistry {
  private tools = new Map<string, AndroidCapabilityTool>();

  register(tool: AndroidCapabilityTool): void {
    this.tools.set(tool.name, tool);
  }

  list(enabledTiers: Set<AndroidCapabilityTier>): AndroidCapabilityTool[] {
    return Array.from(this.tools.values()).filter((t) => enabledTiers.has(t.tier));
  }

  get(name: string): AndroidCapabilityTool | undefined {
    return this.tools.get(name);
  }
}
