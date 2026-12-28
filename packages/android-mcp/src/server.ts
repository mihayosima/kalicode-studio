#!/usr/bin/env node
/**
 * KaliCode Android Bridge MCP Server
 * Standard MCP JSON-RPC 2.0 over stdio backed by the unified in-app Android Bridge (:8790).
 */
import readline from 'node:readline';
import type { AndroidMcpConfig } from '@kalicode/shared';
import { loadMcpConfig } from './bridgeClient.js';
import { createTier1Tools } from './tools/tier1.js';
import { createTier2Tools } from './tools/tier2.js';
import { createTier3Tools } from './tools/tier3.js';
import { AndroidToolRegistry, type AndroidCapabilityTier } from './types.js';
import { enforceResultBudget, truncateString, HARD_OUTPUT_CHARS } from './output.js';

function getEnabledTiers(cfg: AndroidMcpConfig): Set<AndroidCapabilityTier> {
  const set = new Set<AndroidCapabilityTier>();
  if (!cfg.enabled) return set;
  if (cfg.tier1Readonly) set.add('tier1-readonly');
  if (cfg.tier2AppLink) set.add('tier2-app-link');
  if (cfg.tier3UiControl) set.add('tier3-ui-control');
  return set;
}

const registry = new AndroidToolRegistry();
registry.registerAll(createTier1Tools(registry, () => getEnabledTiers(loadMcpConfig())));
registry.registerAll(createTier2Tools());
registry.registerAll(createTier3Tools());

interface JsonRpcRequest {
  id?: string | number;
  method?: string;
  params?: {
    name?: unknown;
    arguments?: Record<string, unknown>;
  };
}

function sendJsonRpc(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: JsonRpcRequest;
  try {
    req = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    sendJsonRpc({ id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }

  try {
    const id = req.id;
  if (req.method === 'initialize') {
    sendJsonRpc({
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'kalicode-android-mcp', version: '0.3.0' },
      },
    });
    return;
  }

  if (req.method === 'notifications/initialized') return;
  if (req.method === 'ping') {
    sendJsonRpc({ id, result: {} });
    return;
  }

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
    const args = (req.params?.arguments ?? {}) as Record<string, any>;
    const enabled = getEnabledTiers(loadMcpConfig());
    const tool = registry.get(name);
    if (!tool || !enabled.has(tool.tier)) {
      sendJsonRpc({
        id,
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Android Bridge tool "${name}" is not enabled in current tier policy (enable it in KaliCode Settings → Android MCP).`,
            },
          ],
        },
      });
      return;
    }
    try {
      const result = await tool.execute(args);
      sendJsonRpc({ id, result: enforceResultBudget(result, HARD_OUTPUT_CHARS) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJsonRpc({
        id,
        result: enforceResultBudget(
          {
            isError: true,
            content: [{ type: 'text', text: truncateString(message, 2000).text }],
          },
          HARD_OUTPUT_CHARS
        ),
      });
    }
    return;
  }

  if (id !== undefined) {
    sendJsonRpc({ id, error: { code: -32601, message: `Method not found: ${req.method}` } });
  }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (req.id !== undefined) {
      sendJsonRpc({ id: req.id, error: { code: -32603, message } });
    }
  }
});
