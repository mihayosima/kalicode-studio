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

function resolveCodexBinary(): string | null {
  const candidates = [
    process.env.CODEX_BIN,
    '/opt/node/current/bin/codex',
    path.join(os.homedir(), '.local', 'bin', 'codex'),
    '/usr/local/bin/codex',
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
  // Strictly isolate Codex subscription auth from Claude/DeepSeek API env vars
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTHROPIC_') || key === 'DEEPSEEK_API_KEY') {
      delete env[key];
    }
  }
  return env;
}

export class CodexCliRuntime implements AgentRuntime {
  public readonly id = 'codex';
  public readonly name = 'Codex CLI';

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
    // Non-persistent per-turn exec runtime
  }

  async getStatus(): Promise<AgentRuntimeStatus> {
    const now = Date.now();
    if (this.statusCache && now - this.statusCache.at < 15_000) {
      return this.statusCache.status;
    }
    const bin = resolveCodexBinary();
    if (!bin) {
      const status: AgentRuntimeStatus = {
        installed: false,
        authenticated: false,
        authHint: '未安装，运行 npm install -g @openai/codex',
      };
      this.statusCache = { at: now, status };
      return status;
    }
    const env = buildCliEnv();
    let version = '';
    let authenticated = false;
    let authHint = '在终端运行 codex login --device-auth 登录 ChatGPT 订阅';
    try {
      const { stdout } = await execFileAsync(bin, ['--version'], { env, timeout: 4000 });
      version = stdout.trim();
    } catch {
      // ignore
    }
    try {
      const { stdout, stderr } = await execFileAsync(bin, ['login', 'status'], { env, timeout: 5000 });
      const combined = `${stdout}\n${stderr}`.trim();
      authenticated = /logged in/i.test(combined) && !/not logged in/i.test(combined);
      if (authenticated) authHint = combined.split('\n')[0] || '已登录';
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (/logged in/i.test(msg) && !/not logged in/i.test(msg)) authenticated = true;
    }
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
        id: `codex:${a.sessionId}`,
        kind: 'codex-cli',
        pid: a.proc.pid,
        label: `Codex · ${a.workspaceName}`,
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
    const bin = resolveCodexBinary();
    if (!bin) {
      const msg = 'Codex CLI 未安装，请在 Kali 中运行 npm install -g @openai/codex';
      this.turnLog.appendEvent(sid, 'turn_error', { message: msg });
      this.turnLog.updateSession(sid, { status: 'error', pid: undefined, warmProcessAlive: false });
      return;
    }

    const tempImages: string[] = [];
    const args: string[] = ['exec'];
    const existingThreadId = req.session.claudeSessionId;
    if (existingThreadId) {
      args.push('resume', existingThreadId);
    }
    args.push('--json', '--skip-git-repo-check', '--color', 'never');

    if (!existingThreadId) {
      args.push('-C', req.workspace.path);
    }

    if (req.permissionMode === 'plan') {
      args.push('-s', 'read-only');
    } else if (req.permissionMode === 'bypassPermissions') {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else {
      args.push('-s', 'workspace-write');
    }

    if (req.effortLevel) {
      args.push('--effort', req.effortLevel);
    }

    if (req.imageBlocks?.length) {
      for (let i = 0; i < req.imageBlocks.length; i++) {
        const img = req.imageBlocks[i];
        const ext = img.mediaType.includes('png') ? '.png' : img.mediaType.includes('webp') ? '.webp' : '.jpg';
        const tmpFile = path.join(os.tmpdir(), `kalicode-codex-${sid}-${Date.now()}-${i}${ext}`);
        fs.writeFileSync(tmpFile, Buffer.from(img.base64, 'base64'));
        tempImages.push(tmpFile);
        args.push('-i', tmpFile);
      }
    }

    args.push(req.prompt);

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
    let sawTerminalEvent = false;
    let finalText = '';

    proc.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf-8');
      if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
    });

    const handleFrame = (frame: Record<string, unknown>) => {
      const type = String(frame.type ?? '');
      if (type === 'thread.started' && typeof frame.thread_id === 'string') {
        this.turnLog.updateSession(sid, { claudeSessionId: frame.thread_id });
        this.turnLog.appendEvent(sid, 'system_init', {
          claudeSessionId: frame.thread_id,
          runtimeId: this.id,
          permissionMode: req.permissionMode,
          cwd: req.workspace.path,
        });
        return;
      }
      const item = (frame.item && typeof frame.item === 'object' ? frame.item : null) as Record<string, unknown> | null;
      if (type === 'item.started' && item) {
        const itype = String(item.type ?? '');
        const itemId = typeof item.id === 'string' ? item.id : undefined;
        if (itype === 'command_execution') {
          this.turnLog.appendEvent(sid, 'tool_use', {
            id: itemId,
            name: 'Bash',
            input: { command: item.command ?? '' },
          });
        } else if (itype === 'mcp_tool_call') {
          this.turnLog.appendEvent(sid, 'tool_use', {
            id: itemId,
            name: String(item.tool ?? item.name ?? 'MCP'),
            input: item.arguments ?? item.input ?? {},
          });
        }
        return;
      }
      if (type === 'item.completed' && item) {
        const itype = String(item.type ?? '');
        const itemId = typeof item.id === 'string' ? item.id : undefined;
        if (itype === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
          this.turnLog.appendEvent(sid, 'thinking', { text: item.text });
        } else if (itype === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
          finalText = item.text;
          this.turnLog.appendEvent(sid, 'assistant_text', { text: item.text });
        } else if (itype === 'command_execution') {
          this.turnLog.appendEvent(sid, 'tool_result', {
            toolUseId: itemId,
            content: String(item.aggregated_output ?? item.output ?? '').slice(0, 4000),
            isError: typeof item.exit_code === 'number' && item.exit_code !== 0,
          });
        } else if (itype === 'file_change') {
          const changes = Array.isArray(item.changes) ? item.changes : [];
          this.turnLog.appendEvent(sid, 'tool_use', {
            id: itemId,
            name: 'Edit',
            input: { changes },
          });
          this.turnLog.appendEvent(sid, 'tool_result', {
            toolUseId: itemId,
            content: `已修改 ${changes.length} 个文件`,
            isError: false,
          });
        } else if (itype === 'mcp_tool_call') {
          this.turnLog.appendEvent(sid, 'tool_result', {
            toolUseId: itemId,
            content: JSON.stringify(item.result ?? item.error ?? '').slice(0, 4000),
            isError: Boolean(item.error),
          });
        }
        return;
      }
      if (type === 'turn.completed') {
        sawTerminalEvent = true;
        this.turnLog.appendEvent(sid, 'turn_done', {
          durationMs: Date.now() - startedAt,
          result: finalText,
          usage: frame.usage,
        });
        this.turnLog.updateSession(sid, { status: 'idle', pid: undefined, warmProcessAlive: false });
        return;
      }
      if (type === 'turn.failed' || type === 'error') {
        const errObj = (frame.error && typeof frame.error === 'object' ? frame.error : null) as Record<string, unknown> | null;
        const msg = String(errObj?.message ?? frame.message ?? 'Codex 执行失败');
        if (type === 'turn.failed') sawTerminalEvent = true;
        this.turnLog.appendEvent(sid, 'turn_error', { message: msg });
        if (type === 'turn.failed') {
          this.turnLog.updateSession(sid, { status: 'error', pid: undefined, warmProcessAlive: false });
        }
      }
    };

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        handleFrame(JSON.parse(trimmed) as Record<string, unknown>);
      } catch {
        // Emit raw delta if non-JSON text slips through
      }
    });

    await new Promise<void>((resolve) => {
      proc.on('close', (code, signal) => {
        rl.close();
        for (const f of tempImages) {
          try { fs.unlinkSync(f); } catch {}
        }
        if (this.activeProcs.get(sid) === active) {
          this.activeProcs.delete(sid);
        }
        this.emitProcesses();
        if (!sawTerminalEvent) {
          if (active.intentionalStop || signal === 'SIGINT' || signal === 'SIGTERM') {
            this.turnLog.appendEvent(sid, 'turn_interrupted', { reason: '已停止当前 Codex 任务' });
            this.turnLog.updateSession(sid, { status: 'idle', pid: undefined, warmProcessAlive: false });
          } else if (code === 0) {
            this.turnLog.appendEvent(sid, 'turn_done', { durationMs: Date.now() - startedAt, result: finalText });
            this.turnLog.updateSession(sid, { status: 'idle', pid: undefined, warmProcessAlive: false });
          } else {
            const detail = stderrBuf.trim() || `Codex 进程退出 (code=${code}, signal=${signal})`;
            const hint = /login|auth|unauthorized|401/i.test(detail)
              ? `${detail}\n（提示：请在终端运行 codex login --device-auth 完成 ChatGPT 订阅登录）`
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
        this.turnLog.appendEvent(sid, 'turn_error', { message: `启动 Codex 失败：${err.message}` });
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
      if (`codex:${sid}` === idOrPid || String(active.proc.pid) === idOrPid) {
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
