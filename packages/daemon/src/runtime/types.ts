import type {
  EffortLevel,
  ExecutionMode,
  ModelProfile,
  RuntimeProcessInfo,
  SessionRecord,
  SlashCommandInfo,
  WorkspaceRecord,
} from '@kalicode/shared';

export interface TurnExecutionRequest {
  session: SessionRecord;
  workspace: WorkspaceRecord;
  modelProfile: ModelProfile;
  effortLevel?: EffortLevel;
  permissionMode: ExecutionMode;
  prompt: string;
}

export interface AgentRuntime {
  readonly id: string;
  readonly name: string;
  supportedModes(): ExecutionMode[];
  getDiscoveredSlashCommands(): SlashCommandInfo[];
  setClientForeground(foreground: boolean): void;
  enqueueTurn(req: TurnExecutionRequest): Promise<void>;
  abortSession(sessionId: string): boolean;
  closeSessionProcess(sessionId: string): void;
  listProcesses(): RuntimeProcessInfo[];
  killProcessById(idOrPid: string): boolean;
  killAll(): number;
  sleepAllIdle(): number;
  onProcessesChanged(cb: (procs: RuntimeProcessInfo[]) => void): () => void;
  onSlashCommandsChanged(cb: (cmds: SlashCommandInfo[]) => void): () => void;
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
