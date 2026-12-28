import type {
  AndroidMcpConfig,
  AndroidMcpStatus,
  AsrProviderId,
  AsrWorkerStatus,
  BackgroundPolicy,
  ClientPreferences,
  ContextAttachment,
  DetectedTarget,
  EffortLevel,
  ExecutionMode,
  FilePreviewResult,
  FileSearchHit,
  FileTreeNode,
  GitFileStatus,
  HostInfo,
  HostProfile,
  MediaAttachment,
  ModalityRouteDecision,
  ModelProfile,
  PolicyValidationResult,
  RuntimeProcessInfo,
  SessionRecord,
  SlashCommandInfo,
  TurnEvent,
  VoicePostProcessMode,
  VoicePostProcessRouteConfig,
  WorkspacePolicy,
  WorkspaceRecord,
  WsClientMessage,
  WsServerMessage,
} from '@kalicode/shared';

export class KaliCodeClient {
  private ws: WebSocket | null = null;
  private wsListeners = new Set<(msg: WsServerMessage) => void>();
  private statusListeners = new Set<(connected: boolean) => void>();
  private reconnectTimer: number | null = null;
  private closedManually = false;
  private connected = false;

  constructor(private host: HostProfile) {}

  getHost(): HostProfile {
    return this.host;
  }

  private apiBase(): string {
    return this.host.baseUrl.replace(/\/+$/, '');
  }

  resolveUploadUrl(url?: string): string {
    if (!url) return '';
    if (url.startsWith('data:') || url.startsWith('http://') || url.startsWith('https://')) return url;
    try {
      const parsed = new URL(url, this.apiBase() + '/');
      if (this.host.token) parsed.searchParams.set('token', this.host.token);
      return parsed.toString();
    } catch {
      const base = this.apiBase();
      const sep = url.includes('?') ? '&' : '?';
      const tok = this.host.token ? `${sep}token=${encodeURIComponent(this.host.token)}` : '';
      return `${base}${url}${tok}`;
    }
  }

  private headers(hasBody: boolean): Record<string, string> {
    const h: Record<string, string> = {};
    if (hasBody) h['Content-Type'] = 'application/json';
    if (this.host.token) h['Authorization'] = `Bearer ${this.host.token}`;
    return h;
  }

  async checkHealth(): Promise<boolean> {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 1500);
    try {
      const resp = await fetch(`${this.apiBase()}/api/health`, {
        signal: controller.signal,
      });
      return resp.ok;
    } catch {
      return false;
    } finally {
      window.clearTimeout(timer);
    }
  }

  async bootstrapLocalTokenIfNeeded(): Promise<string | null> {
    if (this.host.token) return this.host.token;
    try {
      const resp = await fetch(`${this.apiBase()}/api/bootstrap-local`);
      if (!resp.ok) return null;
      const data = (await resp.json()) as { token?: string; hostName?: string };
      if (data.token) {
        this.host = { ...this.host, token: data.token, name: data.hostName || this.host.name };
        return data.token;
      }
    } catch {
      // remote host requires manual token
    }
    return null;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const resp = await fetch(`${this.apiBase()}${path}`, {
      ...init,
      headers: { ...this.headers(init?.body !== undefined), ...(init?.headers as Record<string, string> | undefined) },
    });
    const text = await resp.text();
    let json: unknown = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { error: text };
    }
    if (!resp.ok) {
      throw new Error((json as { error?: string })?.error || `HTTP ${resp.status}`);
    }
    return json as T;
  }

  // --- Host & Settings ---
  getHostInfo(): Promise<HostInfo> {
    return this.request('/api/host/info');
  }

  updateHostSettings(patch: {
    hostName?: string;
    backgroundPolicy?: BackgroundPolicy;
    defaultPermissionMode?: ExecutionMode;
    idleSessionTtlMs?: number;
    maxWarmGlobal?: number;
    asrIdleTtlSec?: number;
    androidMcp?: Partial<AndroidMcpConfig>;
    voicePostProcess?: Partial<VoicePostProcessRouteConfig>;
  }): Promise<{ ok: boolean }> {
    return this.request('/api/host/settings', { method: 'PUT', body: JSON.stringify(patch) });
  }

  getAndroidMcpStatus(): Promise<AndroidMcpStatus> {
    return this.request('/api/android-mcp/status');
  }

  bootstrapAndroidMcp(): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }> {
    return this.request('/api/android-mcp/bootstrap', { method: 'POST', body: '{}' });
  }

  // --- Process Control Center ---
  listProcesses(): Promise<{ processes: RuntimeProcessInfo[] }> {
    return this.request('/api/runtime/processes');
  }

  killProcess(id: string): Promise<{ killed: boolean; processes: RuntimeProcessInfo[] }> {
    return this.request(`/api/runtime/processes/${encodeURIComponent(id)}/kill`, { method: 'POST', body: '{}' });
  }

  killAllProcesses(includeAsr = false): Promise<{ killedCount: number; processes: RuntimeProcessInfo[] }> {
    return this.request('/api/runtime/kill-all', { method: 'POST', body: JSON.stringify({ includeAsr }) });
  }

  sleepAllProcesses(): Promise<{ slept: number; processes: RuntimeProcessInfo[] }> {
    return this.request('/api/runtime/sleep-all', { method: 'POST', body: '{}' });
  }

  reportLifecycle(event: 'foreground' | 'background' | 'task-removed'): Promise<{ ok: boolean }> {
    return this.request('/api/runtime/client-lifecycle', { method: 'POST', body: JSON.stringify({ event }) });
  }

  // --- Slash Commands ---
  listSlashCommands(workspaceId?: string): Promise<{ commands: SlashCommandInfo[] }> {
    const q = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '';
    return this.request(`/api/slash-commands${q}`);
  }

  // --- Local ASR & Voice Post-Processing ---
  getVoiceStatus(): Promise<{ status: AsrWorkerStatus }> {
    return this.request('/api/voice/status');
  }

  warmupVoice(): Promise<{ ok: boolean; status: AsrWorkerStatus }> {
    return this.request('/api/voice/warmup', { method: 'POST', body: '{}' });
  }

  unloadVoice(stopWorker = false): Promise<{ unloaded: boolean; status: AsrWorkerStatus }> {
    return this.request('/api/voice/unload', { method: 'POST', body: JSON.stringify({ stopWorker }) });
  }

  transcribeVoice(params: {
    audioBase64: string;
    asrProvider?: AsrProviderId;
    workspaceId?: string;
    clientPrefs?: Partial<ClientPreferences>;
    postProcessMode?: VoicePostProcessMode;
    skipLlm?: boolean;
  }): Promise<{
    provider?: AsrProviderId;
    rawText: string;
    calibratedText: string;
    appliedGlossary: Array<{ from: string; to: string }>;
    llmUsed: boolean;
    durationSec: number;
    asrElapsedMs: number;
    rssMb: number;
  }> {
    return this.request('/api/voice/transcribe', { method: 'POST', body: JSON.stringify(params) });
  }

  calibrateInput(params: {
    rawText: string;
    workspaceId?: string;
    clientPrefs?: Partial<ClientPreferences>;
    postProcessMode?: VoicePostProcessMode;
    useLlm?: boolean;
  }): Promise<{ calibratedText: string; appliedGlossary: Array<{ from: string; to: string }>; llmUsed: boolean }> {
    return this.request('/api/input/calibrate', { method: 'POST', body: JSON.stringify(params) });
  }

  async calibrateInputStream(
    params: {
      rawText: string;
      workspaceId?: string;
      clientPrefs?: Partial<ClientPreferences>;
      postProcessMode?: VoicePostProcessMode;
      useLlm?: boolean;
    },
    onDelta: (delta: string, accumulated: string) => void,
    signal?: AbortSignal
  ): Promise<{ calibratedText: string; appliedGlossary: Array<{ from: string; to: string }>; llmUsed: boolean }> {
    const resp = await fetch(`${this.apiBase()}/api/input/calibrate-stream`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(params),
      signal,
    });
    if (!resp.ok || !resp.body) {
      return { calibratedText: params.rawText.trim(), appliedGlossary: [], llmUsed: false };
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let finalResult: {
      calibratedText: string;
      appliedGlossary: Array<{ from: string; to: string }>;
      llmUsed: boolean;
    } | null = null;
    let lastAccumulated = '';

    const processSseLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload) return;
      try {
        const msg = JSON.parse(payload) as {
          delta?: string;
          text?: string;
          done?: boolean;
          calibratedText?: string;
          appliedGlossary?: Array<{ from: string; to: string }>;
          llmUsed?: boolean;
        };
        if (msg.done) {
          finalResult = {
            calibratedText: msg.calibratedText ?? (lastAccumulated || params.rawText.trim()),
            appliedGlossary: msg.appliedGlossary ?? [],
            llmUsed: Boolean(msg.llmUsed),
          };
        } else if (typeof msg.delta === 'string') {
          lastAccumulated = typeof msg.text === 'string' ? msg.text : lastAccumulated + msg.delta;
          onDelta(msg.delta, lastAccumulated);
        }
      } catch {
        // ignore malformed SSE chunk
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nlIdx = buf.indexOf('\n');
        while (nlIdx !== -1) {
          processSseLine(buf.slice(0, nlIdx));
          buf = buf.slice(nlIdx + 1);
          nlIdx = buf.indexOf('\n');
        }
      }
      buf += decoder.decode();
      if (buf.trim()) processSseLine(buf);
    } finally {
      reader.cancel().catch(() => {});
    }

    return (
      finalResult ?? {
        calibratedText: lastAccumulated.trim() || params.rawText.trim(),
        appliedGlossary: [],
        llmUsed: Boolean(lastAccumulated.trim()),
      }
    );
  }

  // --- Models ---
  listModels(): Promise<{ models: ModelProfile[] }> {
    return this.request('/api/models');
  }

  syncModels(): Promise<{ synced: boolean; count: number; models: ModelProfile[]; error?: string }> {
    return this.request('/api/models/sync', { method: 'POST', body: '{}' });
  }

  upsertModel(profile: ModelProfile): Promise<{ models: ModelProfile[] }> {
    return this.request('/api/models', { method: 'POST', body: JSON.stringify(profile) });
  }

  deleteModel(id: string): Promise<{ models: ModelProfile[] }> {
    return this.request(`/api/models/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  // --- Workspaces & Policy ---
  listWorkspaces(): Promise<{ workspaces: WorkspaceRecord[]; policy: WorkspacePolicy }> {
    return this.request('/api/workspaces');
  }

  openQuickChat(): Promise<{ workspace: WorkspaceRecord }> {
    return this.request('/api/workspaces/quick-chat', { method: 'POST', body: '{}' });
  }

  createQuickCode(runtimeId?: string): Promise<{ workspace: WorkspaceRecord }> {
    return this.request('/api/workspaces/quick-code', {
      method: 'POST',
      body: JSON.stringify(runtimeId ? { runtimeId } : {}),
    });
  }

  validateWorkspacePath(
    path: string,
    opts?: { mustExist?: boolean; kind?: 'code' | 'readonly-media' }
  ): Promise<PolicyValidationResult> {
    return this.request('/api/workspaces/validate-path', {
      method: 'POST',
      body: JSON.stringify({ path, ...opts }),
    });
  }

  updatePolicy(patch: Partial<WorkspacePolicy>): Promise<{ policy: WorkspacePolicy }> {
    return this.request('/api/workspaces/policy', { method: 'PUT', body: JSON.stringify(patch) });
  }

  createWorkspace(params: {
    action: 'create' | 'import' | 'clone';
    parentRoot?: string;
    name?: string;
    dirPath?: string;
    repoUrl?: string;
    gitInit?: boolean;
    defaultPermissionMode?: ExecutionMode;
  }): Promise<{ workspace: WorkspaceRecord }> {
    return this.request('/api/workspaces', { method: 'POST', body: JSON.stringify(params) });
  }

  updateWorkspace(id: string, patch: Partial<WorkspaceRecord>): Promise<{ workspace: WorkspaceRecord }> {
    return this.request(`/api/workspaces/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
  }

  renameWorkspace(
    id: string,
    params: { name: string; renameDir?: boolean }
  ): Promise<{ workspace: WorkspaceRecord; oldId: string }> {
    return this.request(`/api/workspaces/${id}/rename`, { method: 'POST', body: JSON.stringify(params) });
  }

  deleteWorkspace(
    id: string,
    deleteFiles = false
  ): Promise<{ ok: boolean; removedId: string; deletedPath?: string; hiddenPath?: string; policy: WorkspacePolicy }> {
    return this.request(`/api/workspaces/${id}?deleteFiles=${deleteFiles ? 'true' : 'false'}`, {
      method: 'DELETE',
    });
  }

  // --- Sessions ---
  listSessions(workspaceId?: string): Promise<{ sessions: SessionRecord[] }> {
    const q = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '';
    return this.request(`/api/sessions${q}`);
  }

  pruneEmptySessions(workspaceId?: string): Promise<{ removed: number }> {
    return this.request('/api/sessions/prune-empty', { method: 'POST', body: JSON.stringify({ workspaceId }) });
  }

  createSession(params: {
    workspaceId: string;
    kind?: 'chat' | 'code';
    runtimeId?: string;
    modelProfileId?: string;
    effortLevel?: EffortLevel;
    permissionMode?: ExecutionMode;
    title?: string;
  }): Promise<{ session: SessionRecord }> {
    return this.request('/api/sessions', { method: 'POST', body: JSON.stringify(params) });
  }

  deleteSession(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/sessions/${id}`, { method: 'DELETE' });
  }

  updateSession(
    id: string,
    patch: {
      title?: string;
      pinned?: boolean;
      modelProfileId?: string;
      effortLevel?: EffortLevel;
      permissionMode?: ExecutionMode;
    }
  ): Promise<{ session: SessionRecord }> {
    return this.request(`/api/sessions/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
  }

  batchSessions(params: {
    action: 'delete' | 'pin' | 'unpin' | 'export';
    sessionIds: string[];
    includeTools?: boolean;
  }): Promise<{
    ok: boolean;
    action: string;
    count: number;
    sessions?: SessionRecord[];
    filename?: string;
    markdown?: string;
  }> {
    return this.request('/api/sessions/batch', { method: 'POST', body: JSON.stringify(params) });
  }

  exportSession(
    id: string,
    includeTools = false
  ): Promise<{ ok: boolean; title: string; filename: string; markdown: string }> {
    return this.request(`/api/sessions/${id}/export?includeTools=${includeTools ? '1' : '0'}`);
  }

  shareSession(
    id: string,
    params: {
      mode?: 'system-text' | 'system-file' | 'save-sdcard';
      includeTools?: boolean;
      markdownOverride?: string;
      filenameOverride?: string;
      titleOverride?: string;
    }
  ): Promise<{ ok: boolean; mode: string; path?: string; filename?: string; error?: string }> {
    return this.request(`/api/sessions/${id}/share`, { method: 'POST', body: JSON.stringify(params) });
  }

  getSessionEvents(id: string, lastSeq = 0): Promise<{ session: SessionRecord; events: TurnEvent[] }> {
    return this.request(`/api/sessions/${id}/events?lastSeq=${lastSeq}`);
  }

  sendMessage(
    sessionId: string,
    payload: {
      prompt: string;
      modelProfileId?: string;
      effortLevel?: EffortLevel;
      permissionMode?: ExecutionMode;
      attachments?: MediaAttachment[];
      clientPrefs?: Partial<ClientPreferences>;
    }
  ): Promise<{
    accepted: boolean;
    handledSlash?: string;
    modelProfileId?: string;
    effortLevel?: EffortLevel;
    permissionMode?: ExecutionMode;
    session: SessionRecord;
    routeDecisions?: ModalityRouteDecision[];
  }> {
    return this.request(`/api/sessions/${sessionId}/messages`, { method: 'POST', body: JSON.stringify(payload) });
  }

  abortSession(sessionId: string): Promise<{ aborted: boolean }> {
    return this.request(`/api/sessions/${sessionId}/abort`, { method: 'POST', body: '{}' });
  }

  respondPermission(
    sessionId: string,
    requestId: string,
    body: { behavior: 'allow' | 'deny'; alwaysAllowTool?: boolean; message?: string }
  ): Promise<{ ok: boolean }> {
    return this.request(`/api/sessions/${sessionId}/permissions/${encodeURIComponent(requestId)}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  evaluateModality(modelProfileId: string, attachment: MediaAttachment): Promise<ModalityRouteDecision> {
    return this.request('/api/modality/route', {
      method: 'POST',
      body: JSON.stringify({ modelProfileId, attachment }),
    });
  }

  // --- Full File Manager & Git ---
  getFileTree(workspaceId: string): Promise<{ tree: FileTreeNode[] }> {
    return this.request(`/api/workspaces/${workspaceId}/files`);
  }

  readFile(workspaceId: string, filePath: string): Promise<{ path: string; content: string; size: number; isBinary: boolean }> {
    return this.request(`/api/workspaces/${workspaceId}/file?path=${encodeURIComponent(filePath)}`);
  }

  previewFile(filePath: string, workspaceId?: string): Promise<FilePreviewResult> {
    const qs = new URLSearchParams({ path: filePath });
    if (workspaceId) qs.set('workspaceId', workspaceId);
    return this.request(`/api/fs/preview?${qs.toString()}`);
  }

  writeFile(workspaceId: string, filePath: string, content: string): Promise<{ path: string; size: number }> {
    return this.request(`/api/workspaces/${workspaceId}/file`, {
      method: 'PUT',
      body: JSON.stringify({ path: filePath, content }),
    });
  }

  createFsEntry(workspaceId: string, path: string, kind: 'file' | 'directory', content = ''): Promise<{ path: string }> {
    return this.request(`/api/workspaces/${workspaceId}/fs/create`, {
      method: 'POST',
      body: JSON.stringify({ path, kind, content }),
    });
  }

  renameFsEntry(workspaceId: string, from: string, to: string): Promise<{ from: string; to: string }> {
    return this.request(`/api/workspaces/${workspaceId}/fs/rename`, {
      method: 'POST',
      body: JSON.stringify({ from, to }),
    });
  }

  deleteFsEntry(workspaceId: string, path: string): Promise<{ deleted: string }> {
    return this.request(`/api/workspaces/${workspaceId}/fs?path=${encodeURIComponent(path)}`, {
      method: 'DELETE',
    });
  }

  searchFs(workspaceId: string, q: string, mode: 'filename' | 'content'): Promise<{ hits: FileSearchHit[] }> {
    return this.request(`/api/workspaces/${workspaceId}/fs/search?q=${encodeURIComponent(q)}&mode=${mode}`);
  }

  getGitStatus(workspaceId: string): Promise<{ files: GitFileStatus[] }> {
    return this.request(`/api/workspaces/${workspaceId}/git/status`);
  }

  getGitDiff(workspaceId: string, file?: string): Promise<{ diff: string }> {
    const q = file ? `?file=${encodeURIComponent(file)}` : '';
    return this.request(`/api/workspaces/${workspaceId}/git/diff${q}`);
  }

  revertGitFile(workspaceId: string, file: string): Promise<{ ok: boolean }> {
    return this.request(`/api/workspaces/${workspaceId}/git/revert`, {
      method: 'POST',
      body: JSON.stringify({ file }),
    });
  }

  // --- Integrations ---
  getTargets(): Promise<{
    targets: DetectedTarget[];
    debugProxy: { running: boolean; proxyPort: number; targetPort: number | null };
  }> {
    return this.request('/api/targets');
  }

  setDebugProxy(targetPort: number | null): Promise<{ running: boolean; proxyPort: number; targetPort: number | null }> {
    return this.request('/api/debug-proxy', { method: 'POST', body: JSON.stringify({ targetPort }) });
  }

  listFeedback(workspaceId?: string): Promise<{ items: ContextAttachment[] }> {
    const q = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : '';
    return this.request(`/api/feedback${q}`);
  }

  deleteFeedback(id: string): Promise<{ ok: boolean }> {
    return this.request(`/api/feedback/${id}`, { method: 'DELETE' });
  }

  // --- WebSocket ---
  onMessage(cb: (msg: WsServerMessage) => void): () => void {
    this.wsListeners.add(cb);
    return () => this.wsListeners.delete(cb);
  }

  onStatus(cb: (connected: boolean) => void): () => void {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }

  private reconnectAttempt = 0;
  private pingTimer: number | null = null;
  private pongTimeoutTimer: number | null = null;

  private clearHeartbeat(): void {
    if (this.pingTimer) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimeoutTimer) {
      window.clearTimeout(this.pongTimeoutTimer);
      this.pongTimeoutTimer = null;
    }
  }

  connectWs(): void {
    if (!this.host.token) return;
    this.closedManually = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;

    const wsUrl =
      this.apiBase().replace(/^http:/, 'ws:').replace(/^https:/, 'wss:') +
      `/ws?token=${encodeURIComponent(this.host.token)}`;

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.connected = true;
      this.reconnectAttempt = 0;
      this.clearHeartbeat();
      this.pingTimer = window.setInterval(() => {
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        try {
          ws.send(JSON.stringify({ type: 'ping' }));
        } catch {
          return;
        }
        if (this.pongTimeoutTimer) window.clearTimeout(this.pongTimeoutTimer);
        this.pongTimeoutTimer = window.setTimeout(() => {
          if (this.ws === ws) ws.close();
        }, 10_000);
      }, 25_000);
      for (const cb of this.statusListeners) cb(true);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      if (this.pongTimeoutTimer) {
        window.clearTimeout(this.pongTimeoutTimer);
        this.pongTimeoutTimer = null;
      }
      try {
        const msg = JSON.parse(String(ev.data)) as WsServerMessage;
        if (msg.type === 'pong') return;
        for (const cb of this.wsListeners) cb(msg);
      } catch {
        // ignore
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.connected = false;
      this.clearHeartbeat();
      for (const cb of this.statusListeners) cb(false);
      if (!this.closedManually) {
        const baseDelay = Math.min(20_000, 1000 * Math.pow(2, this.reconnectAttempt));
        const jitter = Math.floor(Math.random() * 400);
        this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 5);
        this.reconnectTimer = window.setTimeout(() => this.connectWs(), baseDelay + jitter);
      }
    };
    ws.onerror = () => {};
  }

  sendWs(msg: WsClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  disconnectWs(): void {
    this.closedManually = true;
    this.clearHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.connected = false;
  }
}
