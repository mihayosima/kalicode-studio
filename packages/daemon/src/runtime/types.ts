import type {
  EffortLevel,
  ExecutionMode,
  MediaAttachment,
  ModelProfile,
  PendingPermissionRequest,
  RuntimeProcessInfo,
  SessionRecord,
  SlashCommandInfo,
  WorkspaceRecord,
} from '@kalicode/shared';

export interface MultimodalImageBlock {
  mediaType: string;
  base64: string;
}

export interface TurnExecutionRequest {
  session: SessionRecord;
  workspace: WorkspaceRecord;
  modelProfile: ModelProfile;
  effortLevel?: EffortLevel;
  permissionMode: ExecutionMode;
  prompt: string;
  displayPrompt?: string;
  attachments?: MediaAttachment[];
  imageBlocks?: MultimodalImageBlock[];
}

export interface StreamDeltaEvent {
  sessionId: string;
  kind: 'text' | 'thinking';
  delta: string;
}

export interface PermissionResolvedEvent {
  sessionId: string;
  requestId: string;
  behavior: 'allow' | 'deny';
}

export interface AgentRuntimeStatus {
  installed: boolean;
  authenticated: boolean;
  authHint?: string;
  version?: string;
}

export interface AgentRuntime {
  readonly id: string;
  readonly name: string;
  supportedModes(): ExecutionMode[];
  getStatus?(): Promise<AgentRuntimeStatus>;
  getDiscoveredSlashCommands(): SlashCommandInfo[];
  setClientForeground(foreground: boolean): void;
  enqueueTurn(req: TurnExecutionRequest): Promise<void>;
  abortSession(sessionId: string): boolean;
  closeSessionProcess(sessionId: string): void;
  listProcesses(): RuntimeProcessInfo[];
  killProcessById(idOrPid: string): boolean;
  killAll(): number;
  sleepAllIdle(): number;
  listPendingPermissions(sessionId?: string): PendingPermissionRequest[];
  respondPermission(
    sessionId: string,
    requestId: string,
    behavior: 'allow' | 'deny',
    opts?: { alwaysAllowTool?: boolean; message?: string }
  ): boolean;
  onProcessesChanged(cb: (procs: RuntimeProcessInfo[]) => void): () => void;
  onSlashCommandsChanged(cb: (cmds: SlashCommandInfo[]) => void): () => void;
  onStreamDelta(cb: (ev: StreamDeltaEvent) => void): () => void;
  onPermissionRequest(cb: (req: PendingPermissionRequest) => void): () => void;
  onPermissionResolved(cb: (ev: PermissionResolvedEvent) => void): () => void;
  shutdownAll(): void;
}

export class AgentRuntimeRegistry {
  private runtimes = new Map<string, AgentRuntime>();

  register(runtime: AgentRuntime): void {
    this.runtimes.set(runtime.id, runtime);
  }

  get(id: string): AgentRuntime {
    const rt = this.runtimes.get(id);
    if (!rt) throw new Error(`未注册的 AgentRuntime：${id}`);
    return rt;
  }

  getOptional(id: string): AgentRuntime | undefined {
    return this.runtimes.get(id);
  }

  has(id: string): boolean {
    return this.runtimes.has(id);
  }

  async listDetailed(): Promise<
    Array<{
      id: string;
      name: string;
      supportedModes: ExecutionMode[];
      installed?: boolean;
      authenticated?: boolean;
      authHint?: string;
      version?: string;
    }>
  > {
    const out = [];
    for (const r of this.runtimes.values()) {
      const st = r.getStatus ? await r.getStatus().catch(() => undefined) : undefined;
      out.push({
        id: r.id,
        name: r.name,
        supportedModes: r.supportedModes(),
        ...(st ?? {}),
      });
    }
    return out;
  }

  list(): Array<{ id: string; name: string; supportedModes: ExecutionMode[] }> {
    return Array.from(this.runtimes.values()).map((r) => ({
      id: r.id,
      name: r.name,
      supportedModes: r.supportedModes(),
    }));
  }

  allRuntimes(): AgentRuntime[] {
    return Array.from(this.runtimes.values());
  }

  shutdownAll(): void {
    for (const rt of this.runtimes.values()) {
      rt.shutdownAll();
    }
  }
}
