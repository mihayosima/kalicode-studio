export type ExecutionMode =
  | 'plan'
  | 'acceptEdits'
  | 'bypassPermissions'
  | 'auto'
  | 'manual'
  | 'dontAsk';

export type EffortLevel = 'low' | 'medium' | 'high' | 'max';

export type BackgroundPolicy = 'power-save' | 'kill-on-close' | 'keep-running';

export type VoicePostProcessMode = 'clean-fluent' | 'prompt-refine' | 'raw';

export type AsrProviderId = 'deepseek-cloud' | 'local-sensevoice';

export interface VoicePostProcessRouteConfig {
  provider: 'inherit' | 'custom';
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  hasApiKey?: boolean;
  disableThinking?: boolean;
}

export type ModalityKind = 'text' | 'image' | 'audio' | 'video' | 'document' | 'log';

export interface ModelCapabilities {
  text: true;
  image: boolean;
  audio: boolean;
  video: boolean;
  document: boolean;
  thinking: boolean;
  tools: boolean;
}

export interface ModelProfile {
  id: string;
  name: string;
  description: string;
  provider: string;
  model: string;
  baseUrl?: string;
  apiType: 'anthropic-compatible' | 'openai-compatible';
  capabilities: ModelCapabilities;
  contextWindow?: number;
  maxOutputTokens?: number;
  effortLevels?: EffortLevel[];
  defaultEffort?: EffortLevel;
  syncedFromApi?: boolean;
  isDefault?: boolean;
}

export interface HostProfile {
  id: string;
  name: string;
  baseUrl: string;
  token: string;
  osUser?: string;
  description?: string;
}

export interface WorkspacePolicy {
  allowedRoots: string[];
  deniedPaths: string[];
  hardDeniedPaths: string[];
  blockNoExecMounts: boolean;
  allowReadonlyMediaRoots: boolean;
}

export interface PolicyValidationResult {
  allowed: boolean;
  realPath?: string;
  reason?: string;
  code:
    | 'OK'
    | 'OUTSIDE_ALLOWED_ROOTS'
    | 'HARD_DENIED'
    | 'CUSTOM_DENIED'
    | 'NOEXEC_MOUNT'
    | 'SYMLINK_ESCAPE'
    | 'NOT_FOUND'
    | 'INVALID_PATH';
  mountFsType?: string;
  mountOptions?: string[];
}

export interface WorkspaceRecord {
  id: string;
  name: string;
  path: string;
  kind: 'code' | 'quick-chat' | 'readonly-media';
  pinned: boolean;
  lastOpenedAt: number;
  defaultRuntime: string;
  defaultModelProfileId: string;
  defaultEffort?: EffortLevel;
  defaultPermissionMode: ExecutionMode;
  gitBranch?: string;
  dirtyCount?: number;
  runningSessionId?: string | null;
  activePorts?: number[];
}

export type SessionStatus = 'idle' | 'running' | 'interrupted' | 'error';

export interface SessionRecord {
  id: string;
  workspaceId: string;
  kind?: 'chat' | 'code';
  claudeSessionId?: string;
  title: string;
  pinned?: boolean;
  runtimeId: string;
  modelProfileId: string;
  effortLevel?: EffortLevel;
  permissionMode: ExecutionMode;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
  lastSeq: number;
  pid?: number;
  warmProcessAlive?: boolean;
  queuedCount?: number;
}

export interface RuntimeProcessInfo {
  id: string;
  kind: 'claude-cli' | 'codex-cli' | 'agy-cli' | 'asr-worker' | 'pty';
  pid: number;
  label: string;
  workspaceId?: string;
  workspaceName?: string;
  sessionId?: string;
  status: 'running' | 'warm-idle' | 'loaded' | 'standby';
  startedAt: number;
  idleSec?: number;
  rssMb?: number;
}

export interface SlashCommandInfo {
  name: string;
  description: string;
  source: 'builtin' | 'cli' | 'workspace';
  argsHint?: string;
}

export interface AndroidMcpConfig {
  enabled: boolean;
  tier1Readonly: boolean;
  tier2AppLink: boolean;
  tier3UiControl: boolean;
}

export interface AndroidMcpBridgeHealth {
  ok: boolean;
  role?: string;
  rootAvailable?: boolean;
  accessibilityConnected?: boolean;
  notificationConnected?: boolean;
  foregroundPackage?: string;
  model?: string;
  androidVersion?: string;
  romVersion?: string;
  screenWidth?: number;
  screenHeight?: number;
  uptimeMs?: number;
  error?: string;
}

export interface AndroidMcpStatus {
  config: AndroidMcpConfig;
  mcpServerReady: boolean;
  mcpServerPath?: string;
  bridge: AndroidMcpBridgeHealth;
}

export interface MediaAttachment {
  id: string;
  kind: Exclude<ModalityKind, 'text'>;
  name: string;
  mime: string;
  path?: string;
  url?: string;
  base64Data?: string;
  textContent?: string;
  meta?: Record<string, unknown>;
}

export interface PendingPermissionRequest {
  requestId: string;
  sessionId: string;
  toolName: string;
  input: Record<string, unknown>;
  description?: string;
  createdAt: number;
}

export interface ContextAttachment {
  id: string;
  source: 'web-console' | 'share-inbound' | 'process-stderr' | 'logcat' | 'manual';
  title: string;
  summary: string;
  content: string;
  createdAt: number;
  workspaceId?: string;
  media?: MediaAttachment;
}

export interface ClientPreferences {
  glossary: Array<{ from: string; to: string }>;
  calibrationMode: 'faithful' | 'prompt-enhance';
  asrProvider: AsrProviderId;
  voicePostProcessMode: VoicePostProcessMode;
  voiceAutoSend: boolean;
  hapticsEnabled: boolean;
  fullscreenImmersive: boolean;
  defaultLanding: 'last-workspace' | 'hub';
  fontSize: 'sm' | 'md' | 'lg';
  theme: 'system' | 'light' | 'dark';
  customTemplates: Array<{ id: string; name: string; prompt: string }>;
}

export type TurnEventType =
  | 'turn_start'
  | 'system_init'
  | 'thinking'
  | 'tool_use'
  | 'tool_result'
  | 'assistant_text'
  | 'turn_done'
  | 'turn_error'
  | 'turn_interrupted'
  | 'modality_routed'
  | 'slash_notice';

export interface TurnEvent {
  seq: number;
  sessionId: string;
  timestamp: number;
  type: TurnEventType;
  data: Record<string, unknown>;
}

export type DetectedTargetKind = 'web-server' | 'apk-artifact' | 'document' | 'media' | 'deep-link';

export interface DetectedTarget {
  id: string;
  kind: DetectedTargetKind;
  label: string;
  uri: string;
  workspaceId?: string;
  port?: number;
  filePath?: string;
  detectorId: string;
  meta?: Record<string, unknown>;
}

export interface FileTreeNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  gitStatus?: string;
  children?: FileTreeNode[];
}

export interface FileSearchHit {
  path: string;
  matchType: 'filename' | 'content';
  line?: number;
  text?: string;
}

export interface GitFileStatus {
  path: string;
  status: string;
  staged: boolean;
  additions?: number;
  deletions?: number;
}

export interface ModalityRouteDecision {
  attachmentId: string;
  kind: Exclude<ModalityKind, 'text'>;
  strategy: 'direct-pass' | 'transcode' | 'unsupported';
  transcoderId?: string;
  reason: string;
}

export interface AsrWorkerStatus {
  running: boolean;
  pid?: number;
  engine: string;
  modelReady: boolean;
  loaded: boolean;
  rssMb: number;
  idleSec: number;
  idleTtlSec: number;
}

export interface HostInfo {
  name: string;
  version: string;
  osUser: string;
  uid: number;
  platform: string;
  arch: string;
  nodeVersion: string;
  backgroundPolicy: BackgroundPolicy;
  defaultPermissionMode: ExecutionMode;
  idleSessionTtlMs: number;
  maxWarmGlobal: number;
  androidMcp: AndroidMcpConfig;
  voicePostProcess?: Omit<VoicePostProcessRouteConfig, 'apiKey'> & { hasApiKey: boolean };
  asrIdleTtlSec?: number;
  runtimes: Array<{
    id: string;
    name: string;
    supportedModes: ExecutionMode[];
    installed?: boolean;
    authenticated?: boolean;
    authHint?: string;
    version?: string;
  }>;
  asrProviders: Array<{ id: string; name: string; ready: boolean; mode: 'local-worker' | 'cloud' }>;
  debugProxyPort?: number;
}

// WebSocket Wire Protocol
export type WsClientMessage =
  | { type: 'subscribe_session'; sessionId: string; lastSeq: number }
  | { type: 'unsubscribe_session'; sessionId: string }
  | { type: 'subscribe_workspace'; workspaceId: string }
  | { type: 'client_foreground'; foreground: boolean }
  | { type: 'pty_open'; workspaceId: string; cols?: number; rows?: number }
  | { type: 'pty_input'; ptyId: string; data: string }
  | { type: 'pty_resize'; ptyId: string; cols: number; rows: number }
  | { type: 'pty_close'; ptyId: string }
  | { type: 'ping' };

export type WsServerMessage =
  | { type: 'replay_batch'; sessionId: string; events: TurnEvent[]; session: SessionRecord }
  | { type: 'turn_event'; event: TurnEvent }
  | { type: 'stream_delta'; sessionId: string; kind: 'text' | 'thinking'; delta: string }
  | { type: 'permission_request'; request: PendingPermissionRequest }
  | { type: 'permission_resolved'; sessionId: string; requestId: string; behavior: 'allow' | 'deny' }
  | { type: 'session_updated'; session: SessionRecord }
  | { type: 'workspace_updated'; workspace: WorkspaceRecord }
  | { type: 'targets_updated'; targets: DetectedTarget[] }
  | { type: 'processes_updated'; processes: RuntimeProcessInfo[] }
  | { type: 'slash_commands_updated'; commands: SlashCommandInfo[] }
  | { type: 'feedback_received'; item: ContextAttachment }
  | { type: 'fs_changed'; workspaceId: string; paths: string[] }
  | { type: 'pty_opened'; ptyId: string; workspaceId: string }
  | { type: 'pty_data'; ptyId: string; data: string }
  | { type: 'pty_exit'; ptyId: string; code: number | null }
  | { type: 'pong' }
  | { type: 'error'; message: string };

export interface FilePreviewResult {
  ok: true;
  path: string;
  displayPath: string;
  name: string;
  workspaceRelativePath?: string;
  kind: 'text' | 'markdown' | 'image' | 'binary';
  mimeType: string;
  size: number;
  content: string;
  truncated?: boolean;
}
