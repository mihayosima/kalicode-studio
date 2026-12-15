import fs from 'node:fs';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import type { EffortLevel, ExecutionMode, RuntimeProcessInfo, SlashCommandInfo } from '@kalicode/shared';
import type { ConfigStore } from '../config/store.js';
import type { TurnLogStore } from '../events/turnLog.js';
import type { AgentRuntime, TurnExecutionRequest } from './types.js';

interface WarmProcess {
  sessionId: string;
  workspaceId: string;
  workspaceName: string;
  permissionMode: ExecutionMode;
  modelProfileId: string;
  effortLevel?: EffortLevel;
  proc: ChildProcessWithoutNullStreams;
  startedAt: number;
  lastActiveAt: number;
  busy: boolean;
  idleTimer?: NodeJS.Timeout;
  activeTurnResolve?: () => void;
  activeTurnReject?: (err: Error) => void;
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
    return Math.round((rssPages * 4096) / (1024 * 1024) * 10) / 10;
  } catch {
    return undefined;
  }
}

export class ClaudeCodeRuntime implements AgentRuntime {
  public readonly id = 'claude-code';
  public readonly name = 'Claude Code CLI';

  private warmProcesses = new Map<string, WarmProcess>();
  private workspaceQueues = new Map<string, QueuedTurn[]>();
  private workspaceBusy = new Set<string>();
  private discoveredSlashCommands: SlashCommandInfo[] = [];
  private processListeners = new Set<(procs: RuntimeProcessInfo[]) => void>();
  private slashListeners = new Set<(cmds: SlashCommandInfo[]) => void>();
  private clientForeground = true;

  constructor(
    private readonly store: ConfigStore,
    private readonly turnLog: TurnLogStore
  ) {}

  supportedModes(): ExecutionMode[] {
    return ['plan', 'acceptEdits', 'bypassPermissions', 'auto', 'manual', 'dontAsk'];
  }

  getDiscoveredSlashCommands(): SlashCommandInfo[] {
    return this.discoveredSlashCommands;
  }

  onProcessesChanged(cb: (procs: RuntimeProcessInfo[]) => void): () => void {
    this.processListeners.add(cb);
    return () => this.processListeners.delete(cb);
  }

  onSlashCommandsChanged(cb: (cmds: SlashCommandInfo[]) => void): () => void {
    this.slashListeners.add(cb);
    return () => this.slashListeners.delete(cb);
  }

  private emitProcesses(): void {
    const list = this.listProcesses();
    for (const cb of this.processListeners) cb(list);
  }

  setClientForeground(foreground: boolean): void {
    this.clientForeground = foreground;
    const powerSave = this.store.get().backgroundPolicy === 'power-save';
    if (!foreground && powerSave) {
      // Reschedule idle warm processes to sleep quickly (30s) when app leaves foreground
      for (const warm of this.warmProcesses.values()) {
        if (!warm.busy) this.scheduleIdleSleep(warm, 30_000);
      }
    } else if (foreground) {
      // Restore configured idle TTL when app returns to foreground
      for (const warm of this.warmProcesses.values()) {
        if (!warm.busy && warm.proc.exitCode === null) this.scheduleIdleSleep(warm);
      }
    }
  }

  listProcesses(): RuntimeProcessInfo[] {
    const now = Date.now();
    const out: RuntimeProcessInfo[] = [];
    for (const warm of this.warmProcesses.values()) {
      if (warm.proc.exitCode !== null || !warm.proc.pid) continue;
      out.push({
        id: `cli:${warm.sessionId}`,
        kind: 'claude-cli',
        pid: warm.proc.pid,
        label: `${warm.workspaceName} (${warm.permissionMode})`,
        workspaceId: warm.workspaceId,
        workspaceName: warm.workspaceName,
        sessionId: warm.sessionId,
        status: warm.busy ? 'running' : 'warm-idle',
        startedAt: warm.startedAt,
        idleSec: warm.busy ? 0 : Math.round((now - warm.lastActiveAt) / 1000),
        rssMb: readPidRssMb(warm.proc.pid),
      });
    }
    return out;
  }

  killProcessById(idOrPid: string): boolean {
    for (const warm of this.warmProcesses.values()) {
      if (
        `cli:${warm.sessionId}` === idOrPid ||
        warm.sessionId === idOrPid ||
        String(warm.proc.pid) === idOrPid
      ) {
        this.forceKillProcess(warm.sessionId);
        return true;
      }
    }
    return false;
  }

  killAll(): number {
    // Clear queued turns too
    for (const [wsId, q] of this.workspaceQueues.entries()) {
      while (q.length > 0) {
        const item = q.shift()!;
        item.resolve();
      }
      this.syncQueuedCounts(wsId);
    }
    const ids = Array.from(this.warmProcesses.keys());
    for (const sid of ids) {
      this.forceKillProcess(sid);
    }
    return ids.length;
  }

  sleepAllIdle(): number {
    let count = 0;
    for (const warm of Array.from(this.warmProcesses.values())) {
      if (!warm.busy) {
        this.closeSessionProcess(warm.sessionId);
        count++;
      }
    }
    return count;
  }

  private enforceWarmPoolLimits(workspaceId: string, keepSessionId: string): void {
    // 1. Max 1 warm process per workspace (close any other idle process in same workspace)
    for (const warm of Array.from(this.warmProcesses.values())) {
      if (warm.workspaceId === workspaceId && warm.sessionId !== keepSessionId && !warm.busy) {
        this.closeSessionProcess(warm.sessionId);
      }
    }
    // 2. Global LRU cap (maxWarmGlobal, default 2)
    const cap = Math.max(1, this.store.get().maxWarmGlobal ?? 2);
    const alive = Array.from(this.warmProcesses.values()).filter((w) => w.proc.exitCode === null);
    if (alive.length >= cap) {
      const idleSorted = alive
        .filter((w) => !w.busy && w.sessionId !== keepSessionId)
        .sort((a, b) => a.lastActiveAt - b.lastActiveAt);
      while (this.warmProcesses.size >= cap && idleSorted.length > 0) {
        const victim = idleSorted.shift()!;
        this.closeSessionProcess(victim.sessionId);
      }
    }
  }

  private scheduleIdleSleep(warm: WarmProcess, overrideMs?: number): void {
    if (warm.idleTimer) {
      clearTimeout(warm.idleTimer);
      warm.idleTimer = undefined;
    }
    const cfg = this.store.get();
    let ttl = overrideMs ?? cfg.idleSessionTtlMs;
    if (!this.clientForeground && cfg.backgroundPolicy === 'power-save') {
      ttl = Math.min(ttl, 30_000);
    }
    if (warm.proc.exitCode === null && ttl > 0) {
      warm.idleTimer = setTimeout(() => {
        if (!warm.busy) {
          this.closeSessionProcess(warm.sessionId);
        }
      }, ttl);
    }
  }

  private settleActiveTurn(warm: WarmProcess): void {
    const resolve = warm.activeTurnResolve;
    warm.activeTurnResolve = undefined;
    warm.activeTurnReject = undefined;
    warm.busy = false;
    resolve?.();
  }

  async enqueueTurn(req: TurnExecutionRequest): Promise<void> {
    const wsId = req.workspace.id;
    const queue = this.workspaceQueues.get(wsId) ?? [];
    this.workspaceQueues.set(wsId, queue);

    return new Promise<void>((resolve, reject) => {
      queue.push({ req, resolve, reject });
      this.syncQueuedCounts(wsId);
      void this.drainWorkspaceQueue(wsId);
    });
  }

  private syncQueuedCounts(workspaceId: string): void {
    const queue = this.workspaceQueues.get(workspaceId) ?? [];
    const perSession = new Map<string, number>();
    for (const item of queue) {
      perSession.set(item.req.session.id, (perSession.get(item.req.session.id) ?? 0) + 1);
    }
    for (const s of this.turnLog.listSessions(workspaceId)) {
      const q = perSession.get(s.id) ?? 0;
      if ((s.queuedCount ?? 0) !== q) {
        this.turnLog.updateSession(s.id, { queuedCount: q });
      }
    }
  }

  private async drainWorkspaceQueue(workspaceId: string): Promise<void> {
    if (this.workspaceBusy.has(workspaceId)) return;
    const queue = this.workspaceQueues.get(workspaceId);
    if (!queue || queue.length === 0) return;

    this.workspaceBusy.add(workspaceId);
    const next = queue.shift()!;
    this.syncQueuedCounts(workspaceId);

    try {
      await this.executeTurn(next.req);
      next.resolve();
    } catch (err) {
      next.reject(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.workspaceBusy.delete(workspaceId);
      if (queue.length > 0) {
        void this.drainWorkspaceQueue(workspaceId);
      }
    }
  }

  private async executeTurn(req: TurnExecutionRequest): Promise<void> {
    const sessionId = req.session.id;
    const current = this.turnLog.getSession(sessionId);
    if (!current) throw new Error(`会话不存在：${sessionId}`);

    if (current.title === '新对话' && req.prompt.trim()) {
      const shortTitle = req.prompt.trim().replace(/\s+/g, ' ').slice(0, 28);
      this.turnLog.updateSession(sessionId, { title: shortTitle });
    }

    this.turnLog.appendEvent(sessionId, 'turn_start', {
      prompt: req.prompt,
      modelProfileId: req.modelProfile.id,
      permissionMode: req.permissionMode,
    });

    let warm = this.warmProcesses.get(sessionId);
    if (
      warm &&
      (warm.proc.exitCode !== null ||
        warm.permissionMode !== req.permissionMode ||
        warm.modelProfileId !== req.modelProfile.id ||
        warm.effortLevel !== req.effortLevel)
    ) {
      this.closeSessionProcess(sessionId);
      warm = undefined;
    }

    if (!warm) {
      this.enforceWarmPoolLimits(req.workspace.id, sessionId);
      warm = this.spawnBidirectionalProcess(req);
      this.warmProcesses.set(sessionId, warm);
    }

    if (warm.idleTimer) {
      clearTimeout(warm.idleTimer);
      warm.idleTimer = undefined;
    }
    warm.busy = true;
    warm.lastActiveAt = Date.now();
    this.emitProcesses();

    this.turnLog.updateSession(sessionId, {
      status: 'running',
      modelProfileId: req.modelProfile.id,
      effortLevel: req.effortLevel,
      permissionMode: req.permissionMode,
      pid: warm.proc.pid,
      warmProcessAlive: true,
    });

    await new Promise<void>((resolve, reject) => {
      warm!.activeTurnResolve = resolve;
      warm!.activeTurnReject = reject;

      const userFrame = JSON.stringify({
        type: 'user',
        message: { role: 'user', content: req.prompt },
      });

      try {
        warm!.proc.stdin.write(userFrame + '\n');
      } catch (err) {
        warm!.activeTurnResolve = undefined;
        warm!.activeTurnReject = undefined;
        warm!.busy = false;
        if (this.warmProcesses.get(sessionId) === warm) this.scheduleIdleSleep(warm!);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    warm.busy = false;
    warm.lastActiveAt = Date.now();
    this.emitProcesses();
    if (this.warmProcesses.get(sessionId) === warm) this.scheduleIdleSleep(warm);
  }

  private spawnBidirectionalProcess(req: TurnExecutionRequest): WarmProcess {
    const session = this.turnLog.getSession(req.session.id)!;
    const args: string[] = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      req.permissionMode,
    ];

    if (req.modelProfile.model) {
      args.push('--model', req.modelProfile.model);
    }

    if (req.effortLevel) {
      args.push('--effort', req.effortLevel);
    }

    if (session.claudeSessionId) {
      args.push('--resume', session.claudeSessionId);
    }

    const claudeSettingsEnv = this.store.getClaudeSettingsEnv();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...claudeSettingsEnv,
      ...(this.store.get().customEnv ?? {}),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };

    if (req.modelProfile.baseUrl) {
      env.ANTHROPIC_BASE_URL = req.modelProfile.baseUrl;
    }
    if (req.modelProfile.model) {
      env.ANTHROPIC_MODEL = req.modelProfile.model;
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = req.modelProfile.model;
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = req.modelProfile.model;
      env.ANTHROPIC_SMALL_FAST_MODEL = req.modelProfile.model;
    }

    if (typeof process.getuid === 'function' && process.getuid() === 0 && req.permissionMode === 'bypassPermissions') {
      env.IS_SANDBOX = '1';
    }

    const proc = spawn('claude', args, {
      cwd: req.workspace.path,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    proc.stdin.on('error', () => {
      // Ignore EPIPE when the child exits while a write is in flight.
    });

    const now = Date.now();
    const warm: WarmProcess = {
      sessionId: req.session.id,
      workspaceId: req.workspace.id,
      workspaceName: req.workspace.name,
      permissionMode: req.permissionMode,
      modelProfileId: req.modelProfile.id,
      effortLevel: req.effortLevel,
      proc,
      startedAt: now,
      lastActiveAt: now,
      busy: false,
    };

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        this.handleClaudeStreamFrame(warm, parsed);
      } catch {
        // ignore non-JSON
      }
    });

    let stderrBuf = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf-8');
      if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
    });

    proc.on('close', (code, signal) => {
      if (warm.idleTimer) clearTimeout(warm.idleTimer);
      if (this.warmProcesses.get(warm.sessionId) === warm) {
        this.warmProcesses.delete(warm.sessionId);
      }
      this.emitProcesses();

      const hadActiveTurn = Boolean(warm.activeTurnResolve);
      const s = this.turnLog.getSession(warm.sessionId);
      if (s) {
        const wasRunning = s.status === 'running';
        if (wasRunning && hadActiveTurn) {
          const isAbort = signal === 'SIGINT' || signal === 'SIGTERM' || signal === 'SIGKILL';
          if (isAbort) {
            this.turnLog.appendEvent(warm.sessionId, 'turn_interrupted', {
              reason: '已停止当前后台任务',
            });
            this.turnLog.updateSession(warm.sessionId, {
              status: 'idle',
              pid: undefined,
              warmProcessAlive: false,
            });
          } else {
            const errMsg = stderrBuf.trim() || `Claude Code 进程意外退出 (code=${code}, signal=${signal})`;
            this.turnLog.appendEvent(warm.sessionId, 'turn_error', { message: errMsg });
            this.turnLog.updateSession(warm.sessionId, {
              status: 'error',
              pid: undefined,
              warmProcessAlive: false,
            });
          }
        } else {
          this.turnLog.updateSession(warm.sessionId, {
            pid: undefined,
            warmProcessAlive: false,
          });
        }
      }
      // Always settle any active turn, even if the session was deleted mid-turn.
      if (hadActiveTurn) this.settleActiveTurn(warm);
      else warm.busy = false;
    });

    proc.on('error', (err) => {
      if (this.warmProcesses.get(warm.sessionId) === warm) {
        this.warmProcesses.delete(warm.sessionId);
      }
      const s = this.turnLog.getSession(warm.sessionId);
      if (s) {
        try {
          this.turnLog.appendEvent(warm.sessionId, 'turn_error', {
            message: `启动 claude 失败：${err.message}`,
          });
          this.turnLog.updateSession(warm.sessionId, {
            status: 'error',
            pid: undefined,
            warmProcessAlive: false,
          });
        } catch {
          // session may have been deleted
        }
      }
      this.settleActiveTurn(warm);
      this.emitProcesses();
    });

    return warm;
  }

  private handleClaudeStreamFrame(warm: WarmProcess, frame: Record<string, unknown>): void {
    const sid = warm.sessionId;
    const claudeSid = typeof frame.session_id === 'string' ? frame.session_id : undefined;
    if (claudeSid) {
      const s = this.turnLog.getSession(sid);
      if (s && s.claudeSessionId !== claudeSid) {
        this.turnLog.updateSession(sid, { claudeSessionId: claudeSid });
      }
    }

    const type = frame.type;
    if (type === 'system' && frame.subtype === 'init') {
      // Dynamically discover CLI native slash commands
      if (Array.isArray(frame.slash_commands)) {
        const cliCmds: SlashCommandInfo[] = frame.slash_commands
          .filter((c): c is string => typeof c === 'string' && c.length > 0)
          .map((raw) => {
            const name = raw.startsWith('/') ? raw : `/${raw}`;
            return {
              name,
              description: `Claude CLI 原生命令`,
              source: 'cli' as const,
            };
          });
        this.discoveredSlashCommands = cliCmds;
        for (const cb of this.slashListeners) cb(cliCmds);
      }

      if (this.turnLog.getSession(sid)) {
        this.turnLog.appendEvent(sid, 'system_init', {
          claudeSessionId: claudeSid,
          permissionMode: frame.permissionMode,
          model: frame.model,
          cwd: frame.cwd,
        });
      }
      return;
    }

    if (type === 'assistant') {
      const msg = frame.message as { content?: Array<Record<string, unknown>> } | undefined;
      const blocks = msg?.content ?? [];
      for (const block of blocks) {
        if (!this.turnLog.getSession(sid)) break;
        if (block.type === 'thinking' && typeof block.thinking === 'string') {
          this.turnLog.appendEvent(sid, 'thinking', { text: block.thinking });
        } else if (block.type === 'tool_use') {
          this.turnLog.appendEvent(sid, 'tool_use', {
            id: block.id,
            name: block.name,
            input: block.input,
          });
        } else if (block.type === 'text' && typeof block.text === 'string') {
          this.turnLog.appendEvent(sid, 'assistant_text', { text: block.text });
        }
      }
      return;
    }

    if (type === 'user') {
      const msg = frame.message as { content?: Array<Record<string, unknown>> } | undefined;
      const blocks = msg?.content ?? [];
      for (const block of blocks) {
        if (!this.turnLog.getSession(sid)) break;
        if (block.type === 'tool_result') {
          const contentStr =
            typeof block.content === 'string'
              ? block.content
              : JSON.stringify(block.content ?? '');
          this.turnLog.appendEvent(sid, 'tool_result', {
            toolUseId: block.tool_use_id,
            isError: Boolean(block.is_error),
            content: contentStr.slice(0, 4000),
          });
        }
      }
      return;
    }

    if (type === 'result') {
      const isError = Boolean(frame.is_error);
      if (this.turnLog.getSession(sid)) {
        this.turnLog.appendEvent(sid, isError ? 'turn_error' : 'turn_done', {
          result: typeof frame.result === 'string' ? frame.result : '',
          durationMs: frame.duration_ms,
          numTurns: frame.num_turns,
          isError,
          totalCostUsd: frame.total_cost_usd,
        });
        this.turnLog.updateSession(sid, {
          status: isError ? 'error' : 'idle',
          warmProcessAlive: warm.proc.exitCode === null,
        });
      }
      this.settleActiveTurn(warm);
    }
  }

  abortSession(sessionId: string): boolean {
    const warm = this.warmProcesses.get(sessionId);
    if (!warm || warm.proc.exitCode !== null) return false;
    try {
      warm.proc.kill('SIGINT');
      return true;
    } catch {
      return false;
    }
  }

  private forceKillProcess(sessionId: string): void {
    const warm = this.warmProcesses.get(sessionId);
    if (!warm) return;
    if (warm.idleTimer) clearTimeout(warm.idleTimer);
    this.warmProcesses.delete(sessionId);
    try {
      warm.proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    const hadActiveTurn = Boolean(warm.activeTurnResolve);
    const s = this.turnLog.getSession(sessionId);
    if (s) {
      try {
        if (s.status === 'running' && hadActiveTurn) {
          this.turnLog.appendEvent(sessionId, 'turn_interrupted', { reason: '已停止当前后台任务' });
          this.turnLog.updateSession(sessionId, {
            status: 'idle',
            pid: undefined,
            warmProcessAlive: false,
          });
        } else {
          this.turnLog.updateSession(sessionId, {
            status: s.status === 'running' ? 'idle' : s.status,
            pid: undefined,
            warmProcessAlive: false,
          });
        }
      } catch {
        // session may have been deleted
      }
    }
    if (hadActiveTurn) this.settleActiveTurn(warm);
    else warm.busy = false;
    this.emitProcesses();
  }

  closeSessionProcess(sessionId: string): void {
    const warm = this.warmProcesses.get(sessionId);
    if (!warm) return;
    if (warm.idleTimer) clearTimeout(warm.idleTimer);
    this.warmProcesses.delete(sessionId);

    const hadActiveTurn = Boolean(warm.activeTurnResolve);
    const s = this.turnLog.getSession(sessionId);
    if (s) {
      try {
        if (hadActiveTurn && s.status === 'running') {
          this.turnLog.appendEvent(sessionId, 'turn_interrupted', { reason: '已停止当前后台任务' });
          this.turnLog.updateSession(sessionId, {
            status: 'idle',
            pid: undefined,
            warmProcessAlive: false,
          });
        } else {
          this.turnLog.updateSession(sessionId, { pid: undefined, warmProcessAlive: false });
        }
      } catch {
        // session may have been deleted
      }
    }
    if (hadActiveTurn) this.settleActiveTurn(warm);
    else warm.busy = false;

    try {
      warm.proc.stdin.end();
      setTimeout(() => {
        if (warm.proc.exitCode === null) {
          warm.proc.kill('SIGTERM');
        }
      }, 1500);
    } catch {
      // ignore
    }
    this.emitProcesses();
  }

  shutdownAll(): void {
    this.killAll();
  }
}
