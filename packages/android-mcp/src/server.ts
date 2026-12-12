#!/usr/bin/env node
/**
 * KaliCode Android Bridge MCP Server — Extensible Framework Skeleton
 * Implements standard MCP JSON-RPC 2.0 over stdio with Tier 1 / 2 / 3 capability gating.
 * Add concrete Android tools incrementally by registering AndroidCapabilityTool plugins.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { AndroidMcpConfig } from '@kalicode/shared';
import { AndroidToolRegistry, type AndroidCapabilityTier } from './types.js';

function loadMcpConfig(): AndroidMcpConfig {
  const cfgPath = path.join(os.homedir(), '.kalicode', 'config.json');
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as { androidMcp?: AndroidMcpConfig };
      if (parsed.androidMcp) return parsed.androidMcp;
    }
  } catch {
    // ignore
  }
  return { enabled: false, tier1Readonly: true, tier2AppLink: false, tier3UiControl: false };
}

function getEnabledTiers(cfg: AndroidMcpConfig): Set<AndroidCapabilityTier> {
  const set = new Set<AndroidCapabilityTier>();
  if (!cfg.enabled) return set;
  if (cfg.tier1Readonly) set.add('tier1-readonly');
  if (cfg.tier2AppLink) set.add('tier2-app-link');
  if (cfg.tier3UiControl) set.add('tier3-ui-control');
  return set;
}

const registry = new AndroidToolRegistry();

// Built-in Tier 1 health/probe tool (validates MCP plumbing & tier config)
registry.register({
  name: 'android_bridge_status',
  tier: 'tier1-readonly',
  description: 'Inspect KaliCode Android Bridge MCP framework status and enabled capability tiers.',
  inputSchema: { type: 'object', properties: {} },
  async execute() {
    const cfg = loadMcpConfig();
    const tiers = Array.from(getEnabledTiers(cfg));
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              bridge: 'kalicode-android-mcp',
              version: '0.1.0-skeleton',
              user: os.userInfo().username,
              uid: typeof process.getuid === 'function' ? process.getuid() : -1,
              enabled: cfg.enabled,
              enabledTiers: tiers,
              registeredTools: registry.list(getEnabledTiers(cfg)).map((t) => t.name),
            },
            null,
            2
          ),
        },
      ],
    };
  },
});

function sendJsonRpc(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: { id?: string | number; method?: string; params?: Record<string, unknown> };
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const id = req.id;
  if (req.method === 'initialize') {
    sendJsonRpc({
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'kalicode-android-mcp', version: '0.1.0' },
      },
    });
    return;
  }

  if (req.method === 'notifications/initialized') return;

  if (req.method === 'tools/list') {
    const enabled = getEnabledTiers(loadMcpConfig());
    const tools = registry.list(enabled).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
    sendJsonRpc({ id, result: { tools } });
    return;
  }

  if (req.method === 'tools/call') {
    const name = String(req.params?.name ?? '');
    const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
    const enabled = getEnabledTiers(loadMcpConfig());
    const tool = registry.get(name);
    if (!tool || !enabled.has(tool.tier)) {
      sendJsonRpc({
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Android Bridge tool "${name}" is not enabled in current tier policy.` }],
        },
      });
      return;
    }
    try {
      const result = await tool.execute(args);
      sendJsonRpc({ id, result });
    } catch (err) {
      sendJsonRpc({
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      });
    }
    return;
  }

  if (id !== undefined) {
    sendJsonRpc({ id, error: { code: -32601, message: `Method not found: ${req.method}` } });
  }
});
