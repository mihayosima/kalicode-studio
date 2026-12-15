import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { WebSocketServer, type WebSocket } from 'ws';
import type {
  AndroidMcpConfig,
  BackgroundPolicy,
  ClientPreferences,
  EffortLevel,
  ExecutionMode,
  HostInfo,
  MediaAttachment,
  ModelProfile,
  RuntimeProcessInfo,
  SlashCommandInfo,
  VoicePostProcessMode,
  WorkspacePolicy,
  WsClientMessage,
  WsServerMessage,
} from '@kalicode/shared';
import { ConfigStore } from './config/store.js';
import { WorkspaceManager } from './workspace/manager.js';
import { TurnLogStore } from './events/turnLog.js';
import { AgentRuntimeRegistry } from './runtime/types.js';
import { ClaudeCodeRuntime } from './runtime/claudeCodeRuntime.js';
import { ModalityNegotiator } from './modality/negotiator.js';
import { AsrWorkerManager } from './voice/asrWorkerManager.js';
import { FileAndGitService } from './files/service.js';
import { TargetDetectorRegistry } from './integrations/targetDetector.js';
import { FeedbackBus } from './integrations/feedbackBus.js';
import { DebugProxyServer } from './integrations/debugProxy.js';
import { TerminalBridge } from './pty/terminalBridge.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function isLoopbackIp(ip?: string): boolean {
  if (!ip) return false;
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function isAllowedBrowserOrigin(origin: string): boolean {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    if (u.protocol === 'capacitor:' || u.protocol === 'ionic:' || u.protocol === 'file:') return true;
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      const h = u.hostname;
      return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
    }
  } catch {
    // invalid origin
  }
  return false;
}

function isTrustedLoopbackRequest(req: {
  ip?: string;
  headers: { origin?: string | string[] | undefined };
}): boolean {
  if (!isLoopbackIp(req.ip)) return false;
  const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
  if (origin && !isAllowedBrowserOrigin(origin)) return false;
  return true;
}

const BUILTIN_SLASH_COMMANDS: SlashCommandInfo[] = [
  { name: '/model', description: '切换当前模型（不带参数打开选择器）', source: 'builtin', argsHint: '[模型ID]' },
  { name: '/effort', description: '切换思考质量档位', source: 'builtin', argsHint: '[low|high|max]' },
  { name: '/mode', description: '切换执行权限模式', source: 'builtin', argsHint: '[acceptEdits|bypassPermissions|plan]' },
  { name: '/clear', description: '清空并开启新对话', source: 'builtin' },
  { name: '/compact', description: '压缩当前对话上下文节省 Token', source: 'cli' },
  { name: '/cost', description: '查看当前会话 Token 与消耗统计', source: 'cli' },
  { name: '/context', description: '查看当前上下文窗口占用', source: 'cli' },
  { name: '/review', description: '审查当前代码改动', source: 'cli' },
  { name: '/init', description: '在当前项目生成 CLAUDE.md 项目说明', source: 'cli' },
  { name: '/status', description: '查看工作区、模型与后台进程状态', source: 'builtin' },
  { name: '/stop', description: '停止当前运行中的任务', source: 'builtin' },
];

function discoverWorkspaceSlashCommands(workspacePath?: string): SlashCommandInfo[] {
  if (!workspacePath) return [];
  const dir = path.join(workspacePath, '.claude', 'commands');
  if (!fs.existsSync(dir)) return [];
  const out: SlashCommandInfo[] = [];
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        const name = '/' + entry.name.replace(/\.md$/, '');
        out.push({ name, description: '工作区自定义命令 (.claude/commands)', source: 'workspace' });
      }
    }
  } catch {
    // ignore
  }
  return out;
}

async function main() {
  const store = new ConfigStore();
  const cfg = store.get();

  const wsManager = new WorkspaceManager(store);
  const turnLog = new TurnLogStore(store.dataDir);
  const runtimes = new AgentRuntimeRegistry();
  const claudeRuntime = new ClaudeCodeRuntime(store, turnLog);
  runtimes.register(claudeRuntime);

  const asrManager = new AsrWorkerManager(store);
  const modality = new ModalityNegotiator(store);
  const fileService = new FileAndGitService(wsManager);
  const targetRegistry = new TargetDetectorRegistry();
  const feedbackBus = new FeedbackBus();
  const debugProxy = new DebugProxyServer(cfg.debugProxyPort, cfg.port, cfg.token);
  const terminalBridge = new TerminalBridge();

  const app = Fastify({ logger: false, bodyLimit: 25 * 1024 * 1024 });
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const str = typeof body === 'string' ? body.trim() : '';
    if (!str) return done(null, {});
    try {
      done(null, JSON.parse(str));
    } catch (err) {
      done(err as Error, undefined);
    }
  });
  await app.register(cors, {
    origin: (origin, cb) => {
      cb(null, Boolean(origin && isAllowedBrowserOrigin(origin)));
    },
  });

  const webDistDir = process.env.KALICODE_WEB_DIR ?? path.resolve(__dirname, '../../mobile/dist');
  const hasWebDist = fs.existsSync(path.join(webDistDir, 'index.html'));
  if (hasWebDist) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
      wildcard: false,
    });
  }

  // Auth middleware for /api/*
  app.addHook('preHandler', async (req, reply) => {
    const urlPath = req.url.split('?')[0];
    if (!urlPath.startsWith('/api/')) return;
    if (urlPath === '/api/health') return;
    // Allow loopback stop-all from Android Notification BroadcastReceiver without storing token in Java
    if (urlPath === '/api/runtime/kill-all-local') {
      if (!isTrustedLoopbackRequest(req)) return reply.code(403).send({ error: 'Loopback only' });
      return;
    }
    if (urlPath === '/api/bootstrap-local') {
      if (!isTrustedLoopbackRequest(req)) {
        return reply.code(403).send({ error: '仅允许本机 127.0.0.1 自动引导鉴权，远程访问请使用 Bearer Token' });
      }
      return;
    }

    const authHeader = req.headers.authorization;
    const queryToken = (req.query as Record<string, string | undefined>)?.token;
    const provided = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : queryToken;
    if (provided !== store.get().token) {
      return reply.code(401).send({ error: 'Unauthorized: invalid Bearer token' });
    }
  });

  const collectAllProcesses = async (): Promise<RuntimeProcessInfo[]> => {
    const cliProcs = runtimes.allRuntimes().flatMap((r) => r.listProcesses());
    const ptyProcs = terminalBridge.listProcesses();
    const asrProc = await asrManager.getProcessInfo();
    return [...cliProcs, ...(asrProc ? [asrProc] : []), ...ptyProcs];
  };

  // --- Health, Bootstrap & Unified Host Settings ---
  app.get('/api/health', async () => ({ ok: true, time: Date.now() }));

  app.get('/api/bootstrap-local', async () => ({
    token: store.get().token,
    hostName: store.get().hostName,
  }));

  app.get('/api/host/info', async (): Promise<HostInfo> => {
    const cur = store.get();
    return {
      name: cur.hostName,
      version: '0.2.0',
      osUser: os.userInfo().username,
      uid: typeof process.getuid === 'function' ? process.getuid() : -1,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      backgroundPolicy: cur.backgroundPolicy,
      idleSessionTtlMs: cur.idleSessionTtlMs,
      maxWarmGlobal: cur.maxWarmGlobal,
      androidMcp: cur.androidMcp,
      runtimes: runtimes.list(),
      asrProviders: modality.listASRProviders(asrManager.isInstalled()),
      debugProxyPort: cur.debugProxyPort,
    };
  });

  app.put('/api/host/settings', async (req) => {
    const body = req.body as {
      hostName?: string;
      backgroundPolicy?: BackgroundPolicy;
      idleSessionTtlMs?: number;
      maxWarmGlobal?: number;
      asrIdleTtlSec?: number;
      androidMcp?: Partial<AndroidMcpConfig>;
    };
    const updated = store.update({
      ...(body.hostName !== undefined ? { hostName: body.hostName } : {}),
      ...(body.backgroundPolicy !== undefined ? { backgroundPolicy: body.backgroundPolicy } : {}),
      ...(body.idleSessionTtlMs !== undefined ? { idleSessionTtlMs: Math.max(15000, Number(body.idleSessionTtlMs)) } : {}),
      ...(body.maxWarmGlobal !== undefined ? { maxWarmGlobal: Math.max(1, Math.min(4, Number(body.maxWarmGlobal))) } : {}),
      ...(body.asrIdleTtlSec !== undefined ? { asrIdleTtlSec: Math.max(60, Number(body.asrIdleTtlSec)) } : {}),
      ...(body.androidMcp !== undefined ? { androidMcp: { ...store.get().androidMcp, ...body.androidMcp } } : {}),
    });
    return {
      ok: true,
      backgroundPolicy: updated.backgroundPolicy,
      idleSessionTtlMs: updated.idleSessionTtlMs,
      maxWarmGlobal: updated.maxWarmGlobal,
      asrIdleTtlSec: updated.asrIdleTtlSec,
      androidMcp: updated.androidMcp,
    };
  });

  // --- Process & Lifecycle Control Center ---
  app.get('/api/runtime/processes', async () => {
    return { processes: await collectAllProcesses() };
  });

  app.post('/api/runtime/processes/:id/kill', async (req) => {
    const { id } = req.params as { id: string };
    let killed = false;
    if (id === 'asr-worker') {
      await asrManager.stopWorker();
      killed = true;
    } else if (id.startsWith('pty_')) {
      terminalBridge.close(id);
      killed = true;
    } else {
      for (const rt of runtimes.allRuntimes()) {
        if (rt.killProcessById(id)) killed = true;
      }
    }
    const processes = await collectAllProcesses();
    broadcast({ type: 'processes_updated', processes });
    return { killed, processes };
  });

  const handleKillAll = async (includeAsr = false) => {
    let count = 0;
    for (const rt of runtimes.allRuntimes()) {
      count += rt.killAll();
    }
    terminalBridge.closeAll();
    if (includeAsr) await asrManager.stopWorker();
    const processes = await collectAllProcesses();
    broadcast({ type: 'processes_updated', processes });
    return { killedCount: count, processes };
  };

  app.post('/api/runtime/kill-all', async (req) => {
    const body = (req.body as { includeAsr?: boolean }) ?? {};
    return handleKillAll(Boolean(body.includeAsr));
  });

  app.post('/api/runtime/kill-all-local', async () => handleKillAll(false));

  app.post('/api/runtime/sleep-all', async () => {
    let slept = 0;
    for (const rt of runtimes.allRuntimes()) {
      slept += rt.sleepAllIdle();
    }
    await asrManager.unloadModel();
    const processes = await collectAllProcesses();
    broadcast({ type: 'processes_updated', processes });
    return { slept, processes };
  });

  app.post('/api/runtime/client-lifecycle', async (req) => {
    const body = req.body as { event: 'foreground' | 'background' | 'task-removed' };
    const policy = store.get().backgroundPolicy;
    if (body.event === 'foreground') {
      for (const rt of runtimes.allRuntimes()) rt.setClientForeground(true);
    } else if (body.event === 'background') {
      for (const rt of runtimes.allRuntimes()) rt.setClientForeground(false);
    } else if (body.event === 'task-removed') {
      for (const rt of runtimes.allRuntimes()) rt.setClientForeground(false);
      if (policy === 'kill-on-close') {
        await handleKillAll(true);
      }
    }
    return { ok: true, policy };
  });

  // --- Dynamic Slash Command Discovery ---
  app.get('/api/slash-commands', async (req) => {
    const { workspaceId } = req.query as { workspaceId?: string };
    const ws = workspaceId ? wsManager.getWorkspace(workspaceId) : undefined;
    const map = new Map<string, SlashCommandInfo>();
    for (const c of BUILTIN_SLASH_COMMANDS) map.set(c.name, c);
    for (const c of claudeRuntime.getDiscoveredSlashCommands()) {
      if (!map.has(c.name)) map.set(c.name, c);
    }
    for (const c of discoverWorkspaceSlashCommands(ws?.path)) {
      map.set(c.name, c);
    }
    return { commands: Array.from(map.values()) };
  });

  // --- Local Isolated ASR Worker & Voice Post-Processing ---
  app.get('/api/voice/status', async () => {
    return { status: await asrManager.getStatus() };
  });

  app.post('/api/voice/warmup', async () => {
    const ok = await asrManager.warmup();
    const processes = await collectAllProcesses();
    broadcast({ type: 'processes_updated', processes });
    return { ok, status: await asrManager.getStatus() };
  });

  app.post('/api/voice/unload', async () => {
    const unloaded = await asrManager.unloadModel();
    const processes = await collectAllProcesses();
    broadcast({ type: 'processes_updated', processes });
    return { unloaded, status: await asrManager.getStatus() };
  });

  app.post('/api/voice/transcribe', async (req, reply) => {
    try {
      const body = req.body as {
        audioBase64: string;
        workspaceId?: string;
        clientPrefs?: Partial<ClientPreferences>;
        postProcessMode?: VoicePostProcessMode;
      };
      if (!body.audioBase64) {
        return reply.code(400).send({ error: '缺少音频数据 audioBase64' });
      }
      const asr = await asrManager.transcribeWavBase64(body.audioBase64);
      const ws = body.workspaceId ? wsManager.getWorkspace(body.workspaceId) : undefined;
      let recentFiles: string[] = [];
      if (ws) {
        try {
          const tree = await fileService.getFileTree(ws.id, 2);
          recentFiles = tree.map((n) => n.path);
        } catch {
          // ignore
        }
      }
      const mode: VoicePostProcessMode =
        body.postProcessMode ?? body.clientPrefs?.voicePostProcessMode ?? 'clean-fluent';

      const cal = await modality.calibratePrompt({
        rawText: asr.text,
        workspaceName: ws?.name,
        recentFiles,
        clientPrefs: body.clientPrefs,
        postProcessMode: mode,
        useLlm: mode !== 'raw',
      });

      const processes = await collectAllProcesses();
      broadcast({ type: 'processes_updated', processes });

      return {
        rawText: asr.text,
        calibratedText: cal.calibratedText,
        appliedGlossary: cal.appliedGlossary,
        llmUsed: cal.llmUsed,
        durationSec: asr.durationSec,
        asrElapsedMs: asr.elapsedMs,
        rssMb: asr.rssMb,
      };
    } catch (err) {
      return reply.code(500).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Model Profile Registry & Live Provider Sync ---
  void store.syncModelsFromProvider().catch(() => {});

  app.get('/api/models', async () => ({ models: store.get().modelProfiles }));
  app.post('/api/models/sync', async () => store.syncModelsFromProvider());
  app.post('/api/models', async (req) => {
    const profile = req.body as ModelProfile;
    if (!profile?.id || !profile?.name) throw new Error('模型配置缺少 id 或 name');
    return { models: store.upsertModelProfile(profile) };
  });
  app.delete('/api/models/:id', async (req) => {
    const { id } = req.params as { id: string };
    return { models: store.deleteModelProfile(id) };
  });

  // --- Workspace Management & Policy ---
  app.get('/api/workspaces', async () => {
    const workspaces = await wsManager.listWorkspaces();
    const sessions = turnLog.listSessions();
    const targets = targetRegistry.getLastTargets();
    const webPorts = targets.filter((t) => t.kind === 'web-server' && t.port).map((t) => t.port!);
    return {
      workspaces: workspaces.map((ws) => {
        const running = sessions.find((s) => s.workspaceId === ws.id && s.status === 'running');
        return {
          ...ws,
          runningSessionId: running?.id ?? null,
          activePorts: webPorts,
        };
      }),
      policy: wsManager.getPolicy(),
    };
  });

  app.get('/api/workspaces/policy', async () => ({ policy: wsManager.getPolicy() }));
  app.put('/api/workspaces/policy', async (req) => ({
    policy: wsManager.updatePolicy(req.body as Partial<WorkspacePolicy>),
  }));
  app.post('/api/workspaces/validate-path', async (req) => {
    const body = req.body as { path: string; mustExist?: boolean; kind?: 'code' | 'readonly-media' };
    return wsManager.validatePath(body.path, { mustExist: body.mustExist, kind: body.kind });
  });

  app.post('/api/workspaces', async (req, reply) => {
    try {
      const body = req.body as {
        action: 'create' | 'import' | 'clone';
        parentRoot?: string;
        name?: string;
        dirPath?: string;
        repoUrl?: string;
        gitInit?: boolean;
        kind?: 'code' | 'readonly-media';
        defaultPermissionMode?: ExecutionMode;
      };
      let workspace;
      if (body.action === 'create') {
        workspace = await wsManager.createWorkspace({
          parentRoot: body.parentRoot,
          name: body.name ?? '',
          gitInit: body.gitInit,
          defaultPermissionMode: body.defaultPermissionMode,
        });
      } else if (body.action === 'import') {
        workspace = await wsManager.importWorkspace({
          dirPath: body.dirPath ?? '',
          name: body.name,
          kind: body.kind,
          defaultPermissionMode: body.defaultPermissionMode,
        });
      } else if (body.action === 'clone') {
        workspace = await wsManager.cloneWorkspace({
          parentRoot: body.parentRoot,
          repoUrl: body.repoUrl ?? '',
          name: body.name,
        });
      } else {
        return reply.code(400).send({ error: '未知操作类型 action' });
      }
      return { workspace };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.patch('/api/workspaces/:id', async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      return { workspace: wsManager.updateWorkspaceMeta(id, req.body as Record<string, unknown>) };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/workspaces/:id/rename', async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const body = req.body as { name?: string; renameDir?: boolean };
      if (body.renameDir) {
        // Close warm CLI processes holding old cwd before renaming directory on disk
        for (const s of turnLog.listSessions(id)) {
          runtimes.getOptional(s.runtimeId)?.closeSessionProcess(s.id);
        }
      }
      const res = await wsManager.renameWorkspace(id, body.name ?? '', Boolean(body.renameDir));
      if (res.oldId !== res.workspace.id) {
        turnLog.migrateWorkspaceId(res.oldId, res.workspace.id);
      }
      return res;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/workspaces/:id', async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const { deleteFiles } = (req.query as { deleteFiles?: string }) ?? {};
      const purgeDisk = deleteFiles === 'true' || deleteFiles === '1';

      // Stop any running CLI processes belonging to this workspace first
      for (const s of turnLog.listSessions(id)) {
        runtimes.getOptional(s.runtimeId)?.closeSessionProcess(s.id);
      }
      const res = wsManager.deleteWorkspace(id, purgeDisk);
      if (purgeDisk) {
        turnLog.deleteSessionsByWorkspace(id);
      }
      broadcast({ type: 'processes_updated', processes: await collectAllProcesses() });
      return { ok: true, ...res, policy: wsManager.getPolicy() };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Sessions & Agent Execution ---
  app.get('/api/sessions', async (req) => {
    const { workspaceId } = req.query as { workspaceId?: string };
    return { sessions: turnLog.listSessions(workspaceId) };
  });

  app.post('/api/sessions/prune-empty', async (req) => {
    const { workspaceId } = (req.body as { workspaceId?: string }) ?? {};
    const list = turnLog.listSessions(workspaceId);
    let removed = 0;
    for (const s of list) {
      if (s.lastSeq === 0 && s.status !== 'running') {
        turnLog.deleteSession(s.id);
        removed++;
      }
    }
    return { removed };
  });

  app.post('/api/sessions', async (req, reply) => {
    const body = req.body as {
      workspaceId: string;
      runtimeId?: string;
      modelProfileId?: string;
      effortLevel?: EffortLevel;
      permissionMode?: ExecutionMode;
      title?: string;
    };
    const ws = wsManager.getWorkspace(body.workspaceId);
    if (!ws) return reply.code(404).send({ error: '工作区不存在或已被策略拦截' });
    const runtimeId = body.runtimeId ?? ws.defaultRuntime;
    const runtime = runtimes.getOptional(runtimeId);
    if (!runtime) return reply.code(400).send({ error: `未注册的运行时：${runtimeId}` });
    const permissionMode = body.permissionMode ?? ws.defaultPermissionMode;
    if (!runtime.supportedModes().includes(permissionMode)) {
      return reply.code(400).send({ error: `不支持的权限模式：${permissionMode}` });
    }
    wsManager.updateWorkspaceMeta(ws.id, { lastOpenedAt: Date.now() });
    fileService.ensureWatching(ws.id);

    const mp = store.getModelProfile(body.modelProfileId ?? ws.defaultModelProfileId);
    const session = turnLog.createSession({
      workspaceId: ws.id,
      runtimeId,
      modelProfileId: mp.id,
      effortLevel: body.effortLevel ?? ws.defaultEffort ?? mp.defaultEffort ?? 'high',
      permissionMode,
      title: body.title,
    });
    return { session };
  });

  app.delete('/api/sessions/:id', async (req) => {
    const { id } = req.params as { id: string };
    const s = turnLog.getSession(id);
    if (s) {
      runtimes.getOptional(s.runtimeId)?.closeSessionProcess(id);
      turnLog.deleteSession(id);
    }
    return { ok: true };
  });

  app.get('/api/sessions/:id/events', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { lastSeq } = req.query as { lastSeq?: string };
    const session = turnLog.getSession(id);
    if (!session) return reply.code(404).send({ error: '会话不存在' });
    return { session, events: turnLog.replaySince(id, Number(lastSeq ?? 0)) };
  });

  app.post('/api/sessions/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as {
      prompt: string;
      modelProfileId?: string;
      effortLevel?: EffortLevel;
      permissionMode?: ExecutionMode;
      attachments?: MediaAttachment[];
      clientPrefs?: Partial<ClientPreferences>;
    };
    const session = turnLog.getSession(id);
    if (!session) return reply.code(404).send({ error: '会话不存在' });
    const ws = wsManager.getWorkspace(session.workspaceId);
    if (!ws) return reply.code(404).send({ error: '工作区不存在或不符合策略' });

    const rawPrompt = (typeof body.prompt === 'string' ? body.prompt : '').trim();

    if (rawPrompt.startsWith('/effort ')) {
      const targetEffort = rawPrompt.slice(8).trim().toLowerCase() as EffortLevel;
      const mp = store.getModelProfile(body.modelProfileId ?? session.modelProfileId);
      const allowed = mp.effortLevels ?? ['low', 'high', 'max'];
      if (!allowed.includes(targetEffort)) {
        turnLog.appendEvent(id, 'slash_notice', {
          command: rawPrompt,
          message: `无效质量档位 "${targetEffort}"，${mp.name} 支持：${allowed.join(' / ')}`,
        });
        return { accepted: true, handledSlash: 'effort', session: turnLog.getSession(id) };
      }
      turnLog.updateSession(id, { effortLevel: targetEffort });
      wsManager.updateWorkspaceMeta(ws.id, { defaultEffort: targetEffort });
      turnLog.appendEvent(id, 'slash_notice', {
        command: rawPrompt,
        message: `已切换推理质量为 ${targetEffort}，下一轮自动生效`,
        effortLevel: targetEffort,
      });
      return { accepted: true, handledSlash: 'effort', effortLevel: targetEffort, session: turnLog.getSession(id) };
    }

    // Handle UI-bridged slash commands cleanly on server side
    if (rawPrompt.startsWith('/model ')) {
      const targetId = rawPrompt.slice(7).trim();
      const found = store.get().modelProfiles.find(
        (m) => m.id.toLowerCase() === targetId.toLowerCase() || m.name.toLowerCase() === targetId.toLowerCase()
      );
      if (!found) {
        const names = store.get().modelProfiles.map((m) => m.id).join(', ');
        turnLog.appendEvent(id, 'slash_notice', {
          command: rawPrompt,
          message: `未找到模型 "${targetId}"，可用模型：${names}`,
        });
        return { accepted: true, handledSlash: 'model', session: turnLog.getSession(id) };
      }
      turnLog.updateSession(id, { modelProfileId: found.id });
      wsManager.updateWorkspaceMeta(ws.id, { defaultModelProfileId: found.id });
      turnLog.appendEvent(id, 'slash_notice', {
        command: rawPrompt,
        message: `已切换模型为 ${found.name} (${found.id})，下一轮自动生效`,
        modelProfileId: found.id,
      });
      return { accepted: true, handledSlash: 'model', modelProfileId: found.id, session: turnLog.getSession(id) };
    }

    if (rawPrompt.startsWith('/mode ')) {
      const targetMode = rawPrompt.slice(6).trim() as ExecutionMode;
      const slashRuntime = runtimes.getOptional(session.runtimeId);
      if (!slashRuntime) return reply.code(400).send({ error: `未注册的运行时：${session.runtimeId}` });
      const valid = slashRuntime.supportedModes();
      if (!valid.includes(targetMode)) {
        turnLog.appendEvent(id, 'slash_notice', {
          command: rawPrompt,
          message: `无效模式 "${targetMode}"，支持：${valid.join(', ')}`,
        });
        return { accepted: true, handledSlash: 'mode', session: turnLog.getSession(id) };
      }
      turnLog.updateSession(id, { permissionMode: targetMode });
      wsManager.updateWorkspaceMeta(ws.id, { defaultPermissionMode: targetMode });
      turnLog.appendEvent(id, 'slash_notice', {
        command: rawPrompt,
        message: `已切换执行模式为 ${targetMode}`,
        permissionMode: targetMode,
      });
      return { accepted: true, handledSlash: 'mode', permissionMode: targetMode, session: turnLog.getSession(id) };
    }

    if (rawPrompt === '/status') {
      const procs = await collectAllProcesses();
      const mp = store.getModelProfile(body.modelProfileId ?? session.modelProfileId);
      turnLog.appendEvent(id, 'slash_notice', {
        command: '/status',
        message: `工作区：${ws.name} (${ws.path})\n模型：${mp.name}\n模式：${body.permissionMode ?? session.permissionMode}\n后台活跃进程：${procs.length} 个\n后台策略：${store.get().backgroundPolicy}`,
      });
      return { accepted: true, handledSlash: 'status', session: turnLog.getSession(id) };
    }

    if (rawPrompt === '/stop') {
      runtimes.getOptional(session.runtimeId)?.abortSession(id);
      return { accepted: true, handledSlash: 'stop', session: turnLog.getSession(id) };
    }

    const modelProfile = store.getModelProfile(body.modelProfileId ?? session.modelProfileId);
    const effortLevel = body.effortLevel ?? session.effortLevel ?? ws.defaultEffort ?? modelProfile.defaultEffort ?? 'high';
    const permissionMode = body.permissionMode ?? session.permissionMode;
    wsManager.updateWorkspaceMeta(ws.id, { lastOpenedAt: Date.now() });
    fileService.ensureWatching(ws.id);

    let finalPrompt = rawPrompt;
    const routeDecisions = [];
    if (Array.isArray(body.attachments) && body.attachments.length) {
      const uploadDir = path.join(store.dataDir, 'uploads');
      fs.mkdirSync(uploadDir, { recursive: true });
      const notes: string[] = [];
      for (const att of body.attachments) {
        if (!att || typeof att !== 'object') continue;
        let savedPath: string | undefined;
        if (typeof att.path === 'string' && att.path.trim()) {
          try {
            savedPath = wsManager.policyEngine.resolveScopedFile(ws.path, att.path, wsManager.getPolicy());
            if (!fs.statSync(savedPath).isFile()) {
              return reply.code(400).send({ error: '附件路径不是普通文件' });
            }
          } catch (err) {
            return reply.code(400).send({ error: err instanceof Error ? err.message : '附件路径不允许访问' });
          }
        } else if (typeof att.base64Data === 'string' && att.base64Data) {
          const rawName = typeof att.name === 'string' && att.name.trim() ? att.name.trim() : 'attachment';
          const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100) || 'attachment';
          savedPath = path.join(
            uploadDir,
            `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${safeName}`
          );
          const rawB64 = att.base64Data.includes(',') ? att.base64Data.split(',')[1] : att.base64Data;
          fs.writeFileSync(savedPath, Buffer.from(rawB64, 'base64'));
        }
        const enriched: MediaAttachment = { ...att, path: savedPath, base64Data: undefined };
        const decision = modality.evaluateRoute(modelProfile, enriched);
        routeDecisions.push(decision);
        turnLog.appendEvent(id, 'modality_routed', { decision, attachment: enriched });
        const attName = typeof att.name === 'string' && att.name ? att.name : '附件';
        if (att.kind === 'image' && savedPath) {
          notes.push(`请先使用 Read 工具查看我附加的本地图片文件：${savedPath}`);
        } else if (typeof att.textContent === 'string' && att.textContent) {
          notes.push(`[附件 ${attName}]\n${att.textContent.slice(0, 6000)}`);
        } else if (savedPath) {
          notes.push(`[附件 ${attName} (${att.kind}) 路径: ${savedPath}]`);
        }
      }
      if (notes.length) {
        finalPrompt = `${notes.join('\n\n')}\n\n${finalPrompt}`.trim();
      }
    }

    if (!finalPrompt) {
      return reply.code(400).send({ error: '消息内容不能为空' });
    }

    const rt = runtimes.getOptional(session.runtimeId);
    if (!rt) return reply.code(400).send({ error: `未注册的运行时：${session.runtimeId}` });
    void rt
      .enqueueTurn({
        session,
        workspace: ws,
        modelProfile,
        effortLevel,
        permissionMode,
        prompt: finalPrompt,
      })
      .catch((err) => {
        turnLog.appendEvent(id, 'turn_error', {
          message: err instanceof Error ? err.message : String(err),
        });
      });

    return { accepted: true, session: turnLog.getSession(id), routeDecisions };
  });

  app.post('/api/sessions/:id/abort', async (req, reply) => {
    const { id } = req.params as { id: string };
    const session = turnLog.getSession(id);
    if (!session) return reply.code(404).send({ error: '会话不存在' });
    return { aborted: runtimes.getOptional(session.runtimeId)?.abortSession(id) ?? false };
  });

  // --- Modality Negotiation & Calibration ---
  app.post('/api/modality/route', async (req) => {
    const body = req.body as { modelProfileId?: string; attachment: MediaAttachment };
    return modality.evaluateRoute(store.getModelProfile(body.modelProfileId), body.attachment);
  });

  app.post('/api/input/calibrate', async (req) => {
    const body = req.body as {
      rawText: string;
      workspaceId?: string;
      clientPrefs?: Partial<ClientPreferences>;
      postProcessMode?: VoicePostProcessMode;
      useLlm?: boolean;
    };
    const ws = body.workspaceId ? wsManager.getWorkspace(body.workspaceId) : undefined;
    let recentFiles: string[] = [];
    if (ws) {
      try {
        const tree = await fileService.getFileTree(ws.id, 2);
        recentFiles = tree.map((n) => n.path);
      } catch {
        // ignore
      }
    }
    return modality.calibratePrompt({
      rawText: body.rawText ?? '',
      workspaceName: ws?.name,
      recentFiles,
      clientPrefs: body.clientPrefs,
      postProcessMode: body.postProcessMode,
      useLlm: body.useLlm ?? true,
    });
  });

  // --- Full Workspace File Manager & Git Diff ---
  app.get('/api/workspaces/:id/files', async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      fileService.ensureWatching(id);
      return { tree: await fileService.getFileTree(id) };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/workspaces/:id/file', async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const { path: relPath } = req.query as { path: string };
      return fileService.readFile(id, relPath);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/workspaces/:id/file', async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const body = req.body as { path: string; content: string };
      return fileService.writeFile(id, body.path, body.content);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/workspaces/:id/fs/create', async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const body = req.body as { path: string; kind: 'file' | 'directory'; content?: string };
      return fileService.createEntry(id, body.path, body.kind, body.content);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/workspaces/:id/fs/rename', async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const body = req.body as { from: string; to: string };
      return fileService.renameEntry(id, body.from, body.to);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/workspaces/:id/fs', async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const { path: relPath } = req.query as { path: string };
      return fileService.deleteEntry(id, relPath);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/workspaces/:id/fs/search', async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const { q, mode } = req.query as { q?: string; mode?: 'filename' | 'content' };
      const hits = await fileService.searchWorkspace(id, q ?? '', mode === 'content' ? 'content' : 'filename');
      return { hits };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/workspaces/:id/git/status', async (req) => {
    const { id } = req.params as { id: string };
    return { files: await fileService.getGitStatus(id) };
  });

  app.get('/api/workspaces/:id/git/diff', async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const { file } = req.query as { file?: string };
      return { diff: await fileService.getGitDiff(id, file) };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/workspaces/:id/git/revert', async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const body = req.body as { file: string };
      await fileService.revertFile(id, body.file);
      return { ok: true };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Targets, Debug Proxy & Feedback ---
  app.get('/api/targets', async () => {
    const workspaces = await wsManager.listWorkspaces();
    const ignore = new Set([cfg.port, cfg.debugProxyPort, cfg.asrWorkerPort]);
    const targets = await targetRegistry.scanNow(workspaces, ignore);
    return { targets, debugProxy: debugProxy.getStatus() };
  });

  app.post('/api/debug-proxy', async (req) => {
    const body = req.body as { targetPort: number | null };
    return debugProxy.setTarget(body.targetPort);
  });

  app.get('/api/feedback', async (req) => {
    const { workspaceId } = req.query as { workspaceId?: string };
    return { items: feedbackBus.list(workspaceId) };
  });

  app.post('/api/feedback', async (req) => {
    const body = (req.body as {
      source?: 'web-console' | 'share-inbound' | 'process-stderr' | 'logcat' | 'manual';
      title?: string;
      summary?: string;
      content?: string;
      workspaceId?: string;
    } | undefined) ?? {};
    const content = typeof body.content === 'string' ? body.content : '';
    const title = typeof body.title === 'string' && body.title.trim() ? body.title : '外部反馈';
    const summary = typeof body.summary === 'string' ? body.summary : content.slice(0, 120);
    const item = feedbackBus.push({
      source: typeof body.source === 'string' ? body.source : 'manual',
      title,
      summary,
      content,
      workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
    });
    return { item };
  });

  app.delete('/api/feedback/:id', async (req) => {
    const { id } = req.params as { id: string };
    feedbackBus.remove(id);
    return { ok: true };
  });

  if (hasWebDist) {
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/ws')) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  await app.listen({ host: cfg.bindHost, port: cfg.port });

  interface ClientConn {
    ws: WebSocket;
    sessions: Set<string>;
    workspaces: Set<string>;
    ptys: Set<string>;
  }
  const clients = new Set<ClientConn>();
  const wss = new WebSocketServer({ server: app.server, path: '/ws' });

  const sendMsg = (ws: WebSocket, msg: WsServerMessage) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };

  function broadcast(msg: WsServerMessage) {
    for (const c of clients) sendMsg(c.ws, msg);
  }

  wss.on('connection', async (ws, req) => {
    const origin = req.headers.origin;
    if (origin) {
      let sameOrigin = false;
      try {
        sameOrigin = Boolean(req.headers.host && new URL(origin).host === req.headers.host);
      } catch {
        sameOrigin = false;
      }
      if (!isAllowedBrowserOrigin(origin) && !sameOrigin) {
        ws.close(4003, 'Forbidden Origin');
        return;
      }
    }
    const url = new URL(req.url ?? '/ws', `http://127.0.0.1:${cfg.port}`);
    const token = url.searchParams.get('token');
    if (token !== store.get().token) {
      ws.close(4001, 'Unauthorized');
      return;
    }

    const conn: ClientConn = { ws, sessions: new Set(), workspaces: new Set(), ptys: new Set() };
    clients.add(conn);

    sendMsg(ws, { type: 'targets_updated', targets: targetRegistry.getLastTargets() });
    sendMsg(ws, { type: 'processes_updated', processes: await collectAllProcesses() });

    ws.on('message', (raw) => {
      let msg: WsClientMessage;
      try {
        msg = JSON.parse(raw.toString('utf-8')) as WsClientMessage;
      } catch {
        return;
      }

      if (msg.type === 'ping') {
        sendMsg(ws, { type: 'pong' });
      } else if (msg.type === 'client_foreground') {
        for (const rt of runtimes.allRuntimes()) rt.setClientForeground(msg.foreground);
      } else if (msg.type === 'subscribe_session') {
        const session = turnLog.getSession(msg.sessionId);
        if (!session) {
          sendMsg(ws, { type: 'error', message: `会话不存在：${msg.sessionId}` });
          return;
        }
        conn.sessions.add(msg.sessionId);
        const events = turnLog.replaySince(msg.sessionId, msg.lastSeq ?? 0);
        sendMsg(ws, { type: 'replay_batch', sessionId: msg.sessionId, events, session });
      } else if (msg.type === 'unsubscribe_session') {
        conn.sessions.delete(msg.sessionId);
      } else if (msg.type === 'subscribe_workspace') {
        conn.workspaces.add(msg.workspaceId);
        fileService.ensureWatching(msg.workspaceId);
      } else if (msg.type === 'pty_open') {
        const w = wsManager.getWorkspace(msg.workspaceId);
        if (!w) {
          sendMsg(ws, { type: 'error', message: '工作区不存在或不符合策略' });
          return;
        }
        const ptyId = terminalBridge.open({
          workspaceId: w.id,
          cwd: w.path,
          cols: msg.cols,
          rows: msg.rows,
          onData: (data) => sendMsg(ws, { type: 'pty_data', ptyId, data }),
          onExit: (code) => {
            conn.ptys.delete(ptyId);
            sendMsg(ws, { type: 'pty_exit', ptyId, code });
            void collectAllProcesses().then((processes) => broadcast({ type: 'processes_updated', processes }));
          },
        });
        conn.ptys.add(ptyId);
        sendMsg(ws, { type: 'pty_opened', ptyId, workspaceId: w.id });
        void collectAllProcesses().then((processes) => broadcast({ type: 'processes_updated', processes }));
      } else if (msg.type === 'pty_input') {
        if (conn.ptys.has(msg.ptyId)) terminalBridge.write(msg.ptyId, msg.data);
      } else if (msg.type === 'pty_close') {
        if (conn.ptys.has(msg.ptyId)) {
          conn.ptys.delete(msg.ptyId);
          terminalBridge.close(msg.ptyId);
          void collectAllProcesses().then((processes) => broadcast({ type: 'processes_updated', processes }));
        }
      }
    });

    ws.on('close', () => {
      for (const ptyId of conn.ptys) terminalBridge.close(ptyId);
      clients.delete(conn);
      if (clients.size === 0) {
        for (const rt of runtimes.allRuntimes()) rt.setClientForeground(false);
      }
    });
  });

  turnLog.onEvent((event) => {
    for (const c of clients) {
      if (c.sessions.has(event.sessionId)) sendMsg(c.ws, { type: 'turn_event', event });
    }
  });

  turnLog.onSessionUpdated((session) => {
    for (const c of clients) {
      if (c.sessions.has(session.id) || c.workspaces.has(session.workspaceId)) {
        sendMsg(c.ws, { type: 'session_updated', session });
      }
    }
  });

  claudeRuntime.onProcessesChanged(async () => {
    broadcast({ type: 'processes_updated', processes: await collectAllProcesses() });
  });

  claudeRuntime.onSlashCommandsChanged((commands) => {
    broadcast({ type: 'slash_commands_updated', commands });
  });

  fileService.onFsChanged((workspaceId, paths) => {
    for (const c of clients) {
      if (c.workspaces.has(workspaceId)) sendMsg(c.ws, { type: 'fs_changed', workspaceId, paths });
    }
  });

  targetRegistry.onTargetsUpdated((targets) => broadcast({ type: 'targets_updated', targets }));
  feedbackBus.onFeedback((item) => broadcast({ type: 'feedback_received', item }));

  const ignorePorts = new Set([cfg.port, cfg.debugProxyPort, cfg.asrWorkerPort]);
  targetRegistry.startPolling(() => wsManager.listWorkspaces(), ignorePorts, 4000);

  console.log(
    `[KaliCode Daemon v0.2] Listening on http://${cfg.bindHost}:${cfg.port} (user=${os.userInfo().username}, uid=${typeof process.getuid === 'function' ? process.getuid() : -1}, asrInstalled=${asrManager.isInstalled()})`
  );

  const shutdown = async () => {
    targetRegistry.stopPolling();
    runtimes.shutdownAll();
    await asrManager.stopWorker();
    terminalBridge.closeAll();
    await debugProxy.stop();
    await fileService.closeAllWatchers();
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[KaliCode Daemon] Fatal error:', err);
  process.exit(1);
});
