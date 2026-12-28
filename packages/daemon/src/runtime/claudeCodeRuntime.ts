import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import type {
  EffortLevel,
  ExecutionMode,
  PendingPermissionRequest,
  RuntimeProcessInfo,
  SlashCommandInfo,
} from '@kalicode/shared';
import type { ConfigStore } from '../config/store.js';
import type { TurnLogStore } from '../events/turnLog.js';
import type {
  AgentRuntime,
  PermissionResolvedEvent,
  StreamDeltaEvent,
  TurnExecutionRequest,
} from './types.js';

interface WarmProcess {
  sessionId: string;
  workspaceId: string;
  workspaceName: string;
  permissionMode: ExecutionMode;
  modelProfileId: string;
  effortLevel?: EffortLevel;
  mcpSignature: string;
  proc: ChildProcessWithoutNullStreams;
  startedAt: number;
  lastActiveAt: number;
  busy: boolean;
  turnUsedPhoneControl: boolean;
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
  private streamDeltaListeners = new Set<(ev: StreamDeltaEvent) => void>();
  private permissionRequestListeners = new Set<(req: PendingPermissionRequest) => void>();
  private permissionResolvedListeners = new Set<(ev: PermissionResolvedEvent) => void>();
  private pendingPermissions = new Map<string, PendingPermissionRequest>();
  private alwaysAllowedTools = new Map<string, Set<string>>();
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

  listPendingPermissions(sessionId?: string): PendingPermissionRequest[] {
    const all = Array.from(this.pendingPermissions.values());
    return sessionId ? all.filter((p) => p.sessionId === sessionId) : all;
  }

  private permKey(sessionId: string, requestId: string): string {
    return `${sessionId}:${requestId}`;
  }

  respondPermission(
    sessionId: string,
    requestId: string,
    behavior: 'allow' | 'deny',
    opts?: { alwaysAllowTool?: boolean; message?: string }
  ): boolean {
    const key = this.permKey(sessionId, requestId);
    const pending = this.pendingPermissions.get(key);
    if (!pending || pending.sessionId !== sessionId) return false;
    const warm = this.warmProcesses.get(sessionId);
    if (!warm || warm.proc.exitCode !== null) {
      this.pendingPermissions.delete(key);
      return false;
    }

    if (behavior === 'allow' && opts?.alwaysAllowTool) {
      const set = this.alwaysAllowedTools.get(sessionId) ?? new Set<string>();
      set.add(pending.toolName);
      this.alwaysAllowedTools.set(sessionId, set);
    }

    const frame = {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response:
          behavior === 'allow'
            ? { behavior: 'allow', updatedInput: pending.input }
            : { behavior: 'deny', message: opts?.message || '用户拒绝了此操作' },
      },
    };
    try {
      warm.proc.stdin.write(JSON.stringify(frame) + '\n');
    } catch {
      return false;
    }
    this.pendingPermissions.delete(key);
    for (const cb of this.permissionResolvedListeners) {
      cb({ sessionId, requestId, behavior });
    }
    return true;
  }

  private clearSessionPendingPermissions(sessionId: string): void {
    for (const [key, p] of Array.from(this.pendingPermissions.entries())) {
      if (p.sessionId === sessionId) {
        this.pendingPermissions.delete(key);
        for (const cb of this.permissionResolvedListeners) {
          cb({ sessionId, requestId: p.requestId, behavior: 'deny' });
        }
      }
    }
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

    const displayText = (req.displayPrompt ?? req.prompt).trim();
    if (current.title === '新对话' && (displayText || req.attachments?.length)) {
      const fallbackTitle = req.attachments?.length ? `[图片/附件] ${req.attachments[0].name}` : '新对话';
      const shortTitle = (displayText || fallbackTitle).replace(/\s+/g, ' ').slice(0, 28);
      this.turnLog.updateSession(sessionId, { title: shortTitle });
    }

    this.turnLog.appendEvent(sessionId, 'turn_start', {
      prompt: displayText,
      ...(req.attachments?.length ? { attachments: req.attachments } : {}),
      modelProfileId: req.modelProfile.id,
      permissionMode: req.permissionMode,
    });

    const currentMcpSig = this.getAndroidMcpSignature();
    let warm = this.warmProcesses.get(sessionId);
    if (
      warm &&
      (warm.proc.exitCode !== null ||
        warm.permissionMode !== req.permissionMode ||
        warm.modelProfileId !== req.modelProfile.id ||
        warm.effortLevel !== req.effortLevel ||
        warm.mcpSignature !== currentMcpSig)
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
    warm.turnUsedPhoneControl = false;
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

      let messageContent: unknown = req.prompt;
      if (req.imageBlocks && req.imageBlocks.length > 0) {
        const blocks: Array<Record<string, unknown>> = req.imageBlocks.map((img) => ({
          type: 'image',
          source: {
            type: 'base64',
            media_type: img.mediaType,
            data: img.base64,
          },
        }));
        blocks.push({
          type: 'text',
          text: req.prompt || '请查看我发送的图片并回复。',
        });
        messageContent = blocks;
      }

      const userFrame = JSON.stringify({
        type: 'user',
        message: { role: 'user', content: messageContent },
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

  private getAndroidMcpSignature(): string {
    const m = this.store.get().androidMcp;
    return `${m.enabled ? 1 : 0}:${m.tier1Readonly ? 1 : 0}:${m.tier2AppLink ? 1 : 0}:${m.tier3UiControl ? 1 : 0}`;
  }

  private resolveAndroidMcpServerPath(): string | null {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(thisDir, '../../../android-mcp/dist/server.js'),
      '/opt/kalicode/android-mcp/dist/server.js',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  }

  private ensureAndroidMcpConfigFile(): string | null {
    const cfg = this.store.get();
    if (!cfg.androidMcp?.enabled) return null;
    const serverPath = this.resolveAndroidMcpServerPath();
    if (!serverPath) return null;

    const mcpConfigPath = path.join(this.store.dataDir, 'mcp-servers.json');
    const payload = {
      mcpServers: {
        'kalicode-android': {
          command: process.execPath || 'node',
          args: [serverPath],
        },
      },
    };
    try {
      fs.writeFileSync(mcpConfigPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
      return mcpConfigPath;
    } catch {
      return null;
    }
  }

  private spawnBidirectionalProcess(req: TurnExecutionRequest): WarmProcess {
    const session = this.turnLog.getSession(req.session.id)!;
    const args: string[] = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--verbose',
      '--permission-mode',
      req.permissionMode,
    ];

    if (req.permissionMode !== 'bypassPermissions' && req.permissionMode !== 'dontAsk') {
      args.push('--permission-prompt-tool', 'stdio');
    }

    if (req.modelProfile.model) {
      args.push('--model', req.modelProfile.model);
    }

    if (req.effortLevel) {
      args.push('--effort', req.effortLevel);
    }

    if (session.claudeSessionId) {
      args.push('--resume', session.claudeSessionId);
    }

    const mcpConfigPath = this.ensureAndroidMcpConfigFile();
    if (mcpConfigPath) {
      args.push('--mcp-config', mcpConfigPath);
      args.push(
        '--append-system-prompt',
        [
          'Runtime environment: You are running inside Kali NetHunter chroot on an Android phone (OnePlus 7 Pro, Android 10) controlled via KaliCode Studio.',
          'There is no Linux X11/Wayland desktop; the phone screen IS the device GUI.',
          'To inspect or control the phone, use the Android MCP tools directly: android_ui_observe, android_screen_capture, android_ui_tap, android_ui_input, android_ui_swipe, android_ui_scroll_find, android_screen_power, android_app_launch, android_intent_send, android_location_get, android_photos_query, android_shell_exec.',
          'For speech/alerts use android_toast_or_tts or android_notify_send; for frontend JS errors use android_web_console_errors; for local audio transcription use android_audio_transcribe.',
          'After operating other phone apps, KaliCode Studio will automatically bring the user back to this conversation session when your turn finishes; you may also call android_return_to_session explicitly if you need to return mid-turn.',
        ].join(' ')
      );
    }

    const claudeSettingsEnv = this.store.getClaudeSettingsEnv();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...claudeSettingsEnv,
      ...(this.store.get().customEnv ?? {}),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      KALICODE_SESSION_ID: req.session.id,
      KALICODE_WORKSPACE_ID: req.workspace.id,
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
      mcpSignature: this.getAndroidMcpSignature(),
      proc,
      startedAt: now,
      lastActiveAt: now,
      busy: false,
      turnUsedPhoneControl: false,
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
      rl.close();
      if (warm.idleTimer) clearTimeout(warm.idleTimer);
      this.clearSessionPendingPermissions(warm.sessionId);
      if (this.warmProcesses.get(warm.sessionId) === warm) {
        this.warmProcesses.delete(warm.sessionId);
      }
      this.emitProcesses();

      const hadActiveTurn = Boolean(warm.activeTurnResolve);
      const s = this.turnLog.getSession(warm.sessionId);
      if (s) {
        const wasRunning = s.status === 'running';
        if (wasRunning && hadActiveTurn) {
          const isIntentional = Boolean((warm as { intentionalStop?: boolean }).intentionalStop);
          const isAbort = isIntentional || signal === 'SIGINT' || signal === 'SIGTERM';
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
            const oomHint = signal === 'SIGKILL' ? '（可能被 Android LMK 内存回收）' : '';
            const errMsg = stderrBuf.trim() || `Claude Code 进程意外退出 (code=${code}, signal=${signal})${oomHint}`;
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
    if (type === 'stream_event') {
      const ev = frame.event as Record<string, unknown> | undefined;
      if (ev?.type === 'content_block_delta') {
        const delta = ev.delta as Record<string, unknown> | undefined;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
          for (const cb of this.streamDeltaListeners) {
            cb({ sessionId: sid, kind: 'text', delta: delta.text });
          }
        } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
          for (const cb of this.streamDeltaListeners) {
            cb({ sessionId: sid, kind: 'thinking', delta: delta.thinking });
          }
        }
      }
      return;
    }

    if (type === 'control_request') {
      const requestId = typeof frame.request_id === 'string' ? frame.request_id : '';
      const reqObj = (frame.request && typeof frame.request === 'object' ? frame.request : {}) as Record<string, unknown>;
      if (requestId && reqObj.subtype === 'can_use_tool') {
        const toolName = String(reqObj.tool_name ?? 'Tool');
        const input = (reqObj.input && typeof reqObj.input === 'object' ? reqObj.input : {}) as Record<string, unknown>;
        const description =
          typeof reqObj.decision_reason === 'string'
            ? reqObj.decision_reason
            : typeof reqObj.blocked_path === 'string'
            ? `访问路径：${reqObj.blocked_path}`
            : undefined;

        if (this.alwaysAllowedTools.get(sid)?.has(toolName)) {
          const autoFrame = {
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: requestId,
              response: { behavior: 'allow', updatedInput: input },
            },
          };
          try {
            warm.proc.stdin.write(JSON.stringify(autoFrame) + '\n');
          } catch {
            // ignore
          }
          return;
        }

        const pending: PendingPermissionRequest = {
          requestId,
          sessionId: sid,
          toolName,
          input,
          description,
          createdAt: Date.now(),
        };
        this.pendingPermissions.set(this.permKey(sid, requestId), pending);
        for (const cb of this.permissionRequestListeners) cb(pending);
      }
      return;
    }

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
          const toolName = typeof block.name === 'string' ? block.name : '';
          if (this.isPhoneControlTool(toolName)) {
            warm.turnUsedPhoneControl = true;
          }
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
      const shouldReturn = warm.turnUsedPhoneControl;
      warm.turnUsedPhoneControl = false;
      this.settleActiveTurn(warm);
      if (shouldReturn && this.store.get().androidMcp?.enabled) {
        void this.returnToSessionAfterPhoneOp(warm.sessionId, warm.workspaceId);
      }
    }
  }

  private isPhoneControlTool(toolName: string): boolean {
    if (!toolName) return false;
    const normalized = toolName.replace(/^mcp__.+?__/, '');
    return (
      normalized === 'android_app_launch' ||
      normalized === 'android_intent_send' ||
      normalized === 'android_share_content' ||
      normalized === 'android_draft_message' ||
      normalized === 'android_alarm_timer_set' ||
      normalized === 'android_apk_install' ||
      normalized === 'android_ui_tap' ||
      normalized === 'android_ui_input' ||
      normalized === 'android_ui_swipe' ||
      normalized === 'android_ui_scroll_find' ||
      normalized === 'android_ui_keyevent' ||
      normalized === 'android_ui_wait_for' ||
      normalized === 'android_notification_action' ||
      normalized === 'android_screen_power'
    );
  }

  private async returnToSessionAfterPhoneOp(sessionId: string, workspaceId: string): Promise<void> {
    try {
      const token = this.store.get().token;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      await fetch('http://127.0.0.1:8790/app/return-session', {
        method: 'POST',
        headers,
        body: JSON.stringify({ sessionId, workspaceId }),
        signal: AbortSignal.timeout(3500),
      });
    } catch {
      // Ignore bridge return errors (e.g. non-Android host or bridge offline)
    }
  }

  abortSession(sessionId: string): boolean {
    this.clearSessionPendingPermissions(sessionId);
    const warm = this.warmProcesses.get(sessionId);
    if (!warm || warm.proc.exitCode !== null) return false;
    (warm as { intentionalStop?: boolean }).intentionalStop = true;
    try {
      warm.proc.kill('SIGINT');
      const termTimer = setTimeout(() => {
        try {
          if (warm.proc.exitCode === null && warm.busy) {
            warm.proc.kill('SIGTERM');
            const killTimer = setTimeout(() => {
              try {
                if (warm.proc.exitCode === null && warm.busy) warm.proc.kill('SIGKILL');
              } catch {
                // ignore
              }
            }, 2000);
            killTimer.unref?.();
          }
        } catch {
          // ignore
        }
      }, 2000);
      termTimer.unref?.();
      return true;
    } catch {
      return false;
    }
  }

  private forceKillProcess(sessionId: string): void {
    this.clearSessionPendingPermissions(sessionId);
    const warm = this.warmProcesses.get(sessionId);
    if (!warm) return;
    (warm as { intentionalStop?: boolean }).intentionalStop = true;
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
    this.clearSessionPendingPermissions(sessionId);
    const warm = this.warmProcesses.get(sessionId);
    if (!warm) return;
    (warm as { intentionalStop?: boolean }).intentionalStop = true;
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
      const termTimer = setTimeout(() => {
        try {
          if (warm.proc.exitCode === null) {
            warm.proc.kill('SIGTERM');
            const killTimer = setTimeout(() => {
              try {
                if (warm.proc.exitCode === null) warm.proc.kill('SIGKILL');
              } catch {
                // ignore
              }
            }, 2000);
            killTimer.unref?.();
          }
        } catch {
          // ignore
        }
      }, 1500);
      termTimer.unref?.();
    } catch {
      // ignore
    }
    this.emitProcesses();
  }

  shutdownAll(): void {
    this.killAll();
  }
}
