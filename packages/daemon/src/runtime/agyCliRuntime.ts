import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  ExecutionMode,
  PendingPermissionRequest,
  RuntimeProcessInfo,
  SlashCommandInfo,
} from '@kalicode/shared';
import type { ConfigStore } from '../config/store.js';
import type { TurnLogStore } from '../events/turnLog.js';
import type {
  AgentRuntime,
  AgentRuntimeStatus,
  PermissionResolvedEvent,
  StreamDeltaEvent,
  TurnExecutionRequest,
} from './types.js';

const execFileAsync = promisify(execFile);

interface ActiveProc {
  sessionId: string;
  workspaceId: string;
  workspaceName: string;
  proc: ChildProcessWithoutNullStreams;
  startedAt: number;
  intentionalStop?: boolean;
}

interface QueuedTurn {
  req: TurnExecutionRequest;
  resolve: () => void;
  reject: (err: Error) => void;
}

function readPidRssMb(pid?: number): number | undefined {
  if (!pid || process.platform !== 'linux') return undefined;
  try {
    const statm = fs.readFileSync(`/proc/${pid}/statm`, 'utf-8').trim().split(/\s+/);
    const rssPages = Number(statm[1] ?? 0);
    if (!Number.isFinite(rssPages) || rssPages <= 0) return undefined;
    return Math.round(((rssPages * 4096) / (1024 * 1024)) * 10) / 10;
  } catch {
    return undefined;
  }
}

function resolveAgyBinary(): string | null {
  const candidates = [
    process.env.AGY_BIN,
    path.join(os.homedir(), '.local', 'bin', 'agy'),
    '/usr/local/bin/agy',
    '/opt/node/current/bin/agy',
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function buildCliEnv(): NodeJS.ProcessEnv {
  const home = os.homedir();
  const basePath = process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  const extraPaths = [path.join(home, '.local', 'bin'), '/opt/node/current/bin'];
  const mergedPath = Array.from(new Set([...extraPaths, ...basePath.split(':')])).join(':');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    PATH: mergedPath,
    NO_COLOR: '1',
  };
  // Strictly isolate AGY subscription auth from Claude/DeepSeek API env vars
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTHROPIC_') || key === 'DEEPSEEK_API_KEY') {
      delete env[key];
    }
  }
  return env;
}

function hasAgyCredentials(): boolean {
  if (process.env.GEMINI_API_KEY) return true;
  const home = os.homedir();
  const candidates = [
    path.join(home, '.gemini', 'antigravity-cli', 'credentials.json'),
    path.join(home, '.gemini', 'antigravity-cli', 'auth.json'),
    path.join(home, '.gemini', 'antigravity-cli', 'oauth_creds.json'),
    path.join(home, '.gemini', 'oauth_creds.json'),
  ];
  return candidates.some((p) => fs.existsSync(p));
}

export class AgyCliRuntime implements AgentRuntime {
  public readonly id = 'agy';
  public readonly name = 'Antigravity CLI';

  private activeProcs = new Map<string, ActiveProc>();
  private workspaceQueues = new Map<string, QueuedTurn[]>();
  private workspaceBusy = new Set<string>();
  private processListeners = new Set<(procs: RuntimeProcessInfo[]) => void>();
  private slashListeners = new Set<(cmds: SlashCommandInfo[]) => void>();
  private streamDeltaListeners = new Set<(ev: StreamDeltaEvent) => void>();
  private permissionRequestListeners = new Set<(req: PendingPermissionRequest) => void>();
  private permissionResolvedListeners = new Set<(ev: PermissionResolvedEvent) => void>();
  private statusCache: { at: number; status: AgentRuntimeStatus } | null = null;

  constructor(
    private readonly store: ConfigStore,
    private readonly turnLog: TurnLogStore
  ) {}

  supportedModes(): ExecutionMode[] {
    return ['plan', 'acceptEdits', 'bypassPermissions', 'auto'];
  }

  getDiscoveredSlashCommands(): SlashCommandInfo[] {
    return [];
  }

  setClientForeground(_foreground: boolean): void {
    // Per-turn headless print/stream-json runtime
  }

  async getStatus(): Promise<AgentRuntimeStatus> {
    const now = Date.now();
    if (this.statusCache && now - this.statusCache.at < 15_000) {
      return this.statusCache.status;
    }
    const bin = resolveAgyBinary();
    if (!bin) {
      const status: AgentRuntimeStatus = {
        installed: false,
        authenticated: false,
        authHint: '正在安装或未找到 ~/.local/bin/agy',
      };
      this.statusCache = { at: now, status };
      return status;
    }
    const env = buildCliEnv();
    let version = '';
    try {
      const { stdout } = await execFileAsync(bin, ['--version'], { env, timeout: 4000 });
      version = stdout.trim();
    } catch {
      // ignore
    }
    let authenticated = false;
    try {
      await execFileAsync(bin, ['login', '--status'], { env, timeout: 5000 });
      authenticated = true;
    } catch {
      authenticated = hasAgyCredentials();
    }
    const authHint = authenticated
      ? '已登录 Antigravity 订阅账号'
      : '在终端运行 agy login --no-browser 完成 Antigravity 订阅登录';
    const status: AgentRuntimeStatus = { installed: true, authenticated, authHint, version: version || undefined };
    this.statusCache = { at: now, status };
    return status;
  }

  onProcessesChanged(cb: (procs: RuntimeProcessInfo[]) => void): () => void {
    this.processListeners.add(cb);
    return () => this.processListeners.delete(cb);
  }
  onSlashCommandsChanged(cb: (cmds: SlashCommandInfo[]) => void): () => void {
    this.slashListeners.add(cb);
    return () => this.slashListeners.delete(cb);
  }
  onStreamDelta(cb: (ev: StreamDeltaEvent) => void): () => void {
    this.streamDeltaListeners.add(cb);
    return () => this.streamDeltaListeners.delete(cb);
  }
  onPermissionRequest(cb: (req: PendingPermissionRequest) => void): () => void {
    this.permissionRequestListeners.add(cb);
    return () => this.permissionRequestListeners.delete(cb);
  }
  onPermissionResolved(cb: (ev: PermissionResolvedEvent) => void): () => void {
    this.permissionResolvedListeners.add(cb);
    return () => this.permissionResolvedListeners.delete(cb);
  }

  listPendingPermissions(): PendingPermissionRequest[] {
    return [];
  }

  respondPermission(): boolean {
    return false;
  }

  private emitProcesses(): void {
    const procs = this.listProcesses();
    for (const cb of this.processListeners) cb(procs);
  }

  listProcesses(): RuntimeProcessInfo[] {
    const out: RuntimeProcessInfo[] = [];
    for (const a of this.activeProcs.values()) {
      if (a.proc.exitCode !== null || !a.proc.pid) continue;
      out.push({
        id: `agy:${a.sessionId}`,
        kind: 'agy-cli',
        pid: a.proc.pid,
        label: `Antigravity · ${a.workspaceName}`,
        workspaceId: a.workspaceId,
        workspaceName: a.workspaceName,
        sessionId: a.sessionId,
        status: 'running',
        startedAt: a.startedAt,
        rssMb: readPidRssMb(a.proc.pid),
      });
    }
    return out;
  }

  enqueueTurn(req: TurnExecutionRequest): Promise<void> {
    const wsId = req.workspace.id;
    return new Promise<void>((resolve, reject) => {
      const queue = this.workspaceQueues.get(wsId) ?? [];
      queue.push({ req, resolve, reject });
      this.workspaceQueues.set(wsId, queue);
      void this.drainWorkspaceQueue(wsId);
    });
  }

  private async drainWorkspaceQueue(wsId: string): Promise<void> {
    if (this.workspaceBusy.has(wsId)) return;
    const queue = this.workspaceQueues.get(wsId);
    if (!queue || queue.length === 0) return;

    this.workspaceBusy.add(wsId);
    const item = queue.shift()!;
    try {
      await this.executeTurn(item.req);
      item.resolve();
    } catch (err) {
      item.reject(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.workspaceBusy.delete(wsId);
      if (queue.length > 0) void this.drainWorkspaceQueue(wsId);
    }
  }

  private async executeTurn(req: TurnExecutionRequest): Promise<void> {
    const sid = req.session.id;
    const bin = resolveAgyBinary();
    if (!bin) {
      const msg = 'Antigravity CLI (agy) 未安装或尚未完成下载，请确认 ~/.local/bin/agy 存在';
      this.turnLog.appendEvent(sid, 'turn_error', { message: msg });
      this.turnLog.updateSession(sid, { status: 'error', pid: undefined, warmProcessAlive: false });
      return;
    }

    const args: string[] = ['--no-server', '-p', req.prompt, '--output-format', 'stream-json'];
    if (req.session.claudeSessionId) {
      args.push('--resume', req.session.claudeSessionId);
    }
    if (req.effortLevel) {
      args.push('--effort', req.effortLevel);
    }
    if (req.permissionMode === 'plan') {
      args.push('--mode', 'plan');
    } else if (req.permissionMode === 'bypassPermissions') {
      args.push('--dangerously-skip-permissions');
    } else if (req.permissionMode === 'auto') {
      args.push('--mode', 'auto');
    } else {
      args.push('--mode', 'accept-edits');
    }

    const startedAt = Date.now();
    const displayText = (req.displayPrompt ?? req.prompt).trim();
    const currentSession = this.turnLog.getSession(sid);
    if (currentSession && currentSession.title === '新对话' && (displayText || req.attachments?.length)) {
      const fallbackTitle = req.attachments?.length ? `[附件] ${req.attachments[0].name}` : '新对话';
      const shortTitle = (displayText || fallbackTitle).replace(/\s+/g, ' ').slice(0, 32);
      this.turnLog.updateSession(sid, { title: shortTitle });
    }
    this.turnLog.appendEvent(sid, 'turn_start', {
      prompt: req.displayPrompt ?? req.prompt,
      runtimeId: this.id,
      modelProfileId: req.modelProfile.id,
      effortLevel: req.effortLevel,
      permissionMode: req.permissionMode,
      attachments: (req.attachments ?? []).map((a) => ({
        id: a.id,
        kind: a.kind,
        name: a.name,
        mime: a.mime,
        url: a.url,
      })),
    });

    const proc = spawn(bin, args, {
      cwd: req.workspace.path,
      env: buildCliEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    proc.stdin.end();

    const active: ActiveProc = {
      sessionId: sid,
      workspaceId: req.workspace.id,
      workspaceName: req.workspace.name,
      proc,
      startedAt,
    };
    this.activeProcs.set(sid, active);
    this.turnLog.updateSession(sid, { status: 'running', pid: proc.pid, warmProcessAlive: true });
    this.emitProcesses();

    const rl = readline.createInterface({ input: proc.stdout });
    let stderrBuf = '';
    let accumulatedText = '';
    let sawTerminalEvent = false;

    proc.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf-8');
      if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
    });

    const handleFrame = (frame: Record<string, unknown>) => {
      const type = String(frame.type ?? '');
      const agySid = typeof frame.session_id === 'string' ? frame.session_id : undefined;
      if (type === 'system' && agySid) {
        this.turnLog.updateSession(sid, { claudeSessionId: agySid });
        this.turnLog.appendEvent(sid, 'system_init', {
          claudeSessionId: agySid,
          runtimeId: this.id,
          permissionMode: req.permissionMode,
          cwd: req.workspace.path,
        });
        return;
      }

      if (type === 'stream_event' && frame.event && typeof frame.event === 'object') {
        const ev = frame.event as Record<string, unknown>;
        const delta = ev.delta as Record<string, unknown> | undefined;
        if (ev.type === 'content_block_delta' && delta?.type === 'text_delta' && typeof delta.text === 'string') {
          accumulatedText += delta.text;
          for (const cb of this.streamDeltaListeners) cb({ sessionId: sid, kind: 'text', delta: delta.text });
        } else if (ev.type === 'content_block_delta' && delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          for (const cb of this.streamDeltaListeners) cb({ sessionId: sid, kind: 'thinking', delta: delta.thinking });
        }
        return;
      }

      if (type === 'assistant' && frame.message && typeof frame.message === 'object') {
        const msg = frame.message as { content?: Array<Record<string, unknown>> };
        for (const block of msg.content ?? []) {
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            accumulatedText = block.text;
            this.turnLog.appendEvent(sid, 'assistant_text', { text: block.text });
          } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
            this.turnLog.appendEvent(sid, 'thinking', { text: block.thinking });
          } else if (block.type === 'tool_use') {
            this.turnLog.appendEvent(sid, 'tool_use', {
              id: block.id,
              name: String(block.name ?? 'Tool'),
              input: block.input ?? {},
            });
          }
        }
        return;
      }

      if (type === 'user' && frame.message && typeof frame.message === 'object') {
        const msg = frame.message as { content?: Array<Record<string, unknown>> };
        for (const block of msg.content ?? []) {
          if (block.type === 'tool_result') {
            this.turnLog.appendEvent(sid, 'tool_result', {
              toolUseId: block.tool_use_id,
              content: typeof block.content === 'string' ? block.content.slice(0, 4000) : JSON.stringify(block.content ?? '').slice(0, 4000),
              isError: Boolean(block.is_error),
            });
          }
        }
        return;
      }

      if (type === 'text' || type === 'delta') {
        const d = typeof frame.delta === 'string' ? frame.delta : typeof frame.text === 'string' ? frame.text : '';
        if (d) {
          accumulatedText += d;
          for (const cb of this.streamDeltaListeners) cb({ sessionId: sid, kind: 'text', delta: d });
        }
        return;
      }

      if (type === 'tool_use' || type === 'tool_call') {
        this.turnLog.appendEvent(sid, 'tool_use', {
          id: frame.id,
          name: String(frame.name ?? frame.tool ?? 'Tool'),
          input: frame.input ?? frame.args ?? {},
        });
        return;
      }

      if (type === 'tool_result') {
        this.turnLog.appendEvent(sid, 'tool_result', {
          toolUseId: frame.tool_use_id ?? frame.id,
          content: String(frame.content ?? frame.output ?? '').slice(0, 4000),
          isError: Boolean(frame.is_error ?? frame.error),
        });
        return;
      }

      if (type === 'result') {
        sawTerminalEvent = true;
        const resultText = typeof frame.result === 'string' ? frame.result : accumulatedText;
        if (frame.is_error) {
          this.turnLog.appendEvent(sid, 'turn_error', { message: resultText || 'Antigravity 执行失败' });
          this.turnLog.updateSession(sid, { status: 'error', pid: undefined, warmProcessAlive: false });
        } else {
          if (!accumulatedText && resultText) {
            this.turnLog.appendEvent(sid, 'assistant_text', { text: resultText });
          }
          this.turnLog.appendEvent(sid, 'turn_done', {
            durationMs: Date.now() - startedAt,
            result: resultText,
          });
          this.turnLog.updateSession(sid, { status: 'idle', pid: undefined, warmProcessAlive: false });
        }
        return;
      }

      if (type === 'error') {
        sawTerminalEvent = true;
        const msg = String(frame.message ?? frame.error ?? 'Antigravity CLI 执行出错');
        this.turnLog.appendEvent(sid, 'turn_error', { message: msg });
        this.turnLog.updateSession(sid, { status: 'error', pid: undefined, warmProcessAlive: false });
      }
    };

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        handleFrame(JSON.parse(trimmed) as Record<string, unknown>);
      } catch {
        // Fallback: stream plain text line from stdout
        accumulatedText += (accumulatedText ? '\n' : '') + trimmed;
        for (const cb of this.streamDeltaListeners) cb({ sessionId: sid, kind: 'text', delta: trimmed + '\n' });
      }
    });

    await new Promise<void>((resolve) => {
      proc.on('close', (code, signal) => {
        rl.close();
        if (this.activeProcs.get(sid) === active) {
          this.activeProcs.delete(sid);
        }
        this.emitProcesses();
        if (!sawTerminalEvent) {
          if (active.intentionalStop || signal === 'SIGINT' || signal === 'SIGTERM') {
            this.turnLog.appendEvent(sid, 'turn_interrupted', { reason: '已停止当前 Antigravity 任务' });
            this.turnLog.updateSession(sid, { status: 'idle', pid: undefined, warmProcessAlive: false });
          } else if (code === 0) {
            if (accumulatedText.trim()) {
              this.turnLog.appendEvent(sid, 'assistant_text', { text: accumulatedText.trim() });
            }
            this.turnLog.appendEvent(sid, 'turn_done', { durationMs: Date.now() - startedAt, result: accumulatedText });
            this.turnLog.updateSession(sid, { status: 'idle', pid: undefined, warmProcessAlive: false });
          } else {
            const detail = stderrBuf.trim() || `Antigravity CLI 退出 (code=${code}, signal=${signal})`;
            const hint = /login|auth|unauth|credential|sign in/i.test(detail)
              ? `${detail}\n（提示：请在终端运行 agy login --no-browser 完成 Antigravity 订阅登录）`
              : detail;
            this.turnLog.appendEvent(sid, 'turn_error', { message: hint });
            this.turnLog.updateSession(sid, { status: 'error', pid: undefined, warmProcessAlive: false });
          }
        }
        resolve();
      });
      proc.on('error', (err) => {
        rl.close();
        this.activeProcs.delete(sid);
        this.emitProcesses();
        this.turnLog.appendEvent(sid, 'turn_error', { message: `启动 agy 失败：${err.message}` });
        this.turnLog.updateSession(sid, { status: 'error', pid: undefined, warmProcessAlive: false });
        resolve();
      });
    });
  }

  abortSession(sessionId: string): boolean {
    const active = this.activeProcs.get(sessionId);
    if (!active || active.proc.exitCode !== null) return false;
    active.intentionalStop = true;
    try {
      active.proc.kill('SIGINT');
      const t = setTimeout(() => {
        try {
          if (active.proc.exitCode === null) active.proc.kill('SIGTERM');
        } catch {}
      }, 1500);
      t.unref?.();
      return true;
    } catch {
      return false;
    }
  }

  closeSessionProcess(sessionId: string): void {
    this.abortSession(sessionId);
  }

  killProcessById(idOrPid: string): boolean {
    for (const [sid, active] of this.activeProcs.entries()) {
      if (`agy:${sid}` === idOrPid || String(active.proc.pid) === idOrPid) {
        return this.abortSession(sid);
      }
    }
    return false;
  }

  killAll(): number {
    let count = 0;
    for (const sid of Array.from(this.activeProcs.keys())) {
      if (this.abortSession(sid)) count++;
    }
    return count;
  }

  sleepAllIdle(): number {
    return 0;
  }

  shutdownAll(): void {
    this.killAll();
  }
}
