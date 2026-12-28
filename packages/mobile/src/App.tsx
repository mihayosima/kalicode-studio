import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDown,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Folder,
  FolderGit2,
  GitBranch,
  History,
  MessageSquare,
  MoreHorizontal,
  Pin,
  Plus,
  Search,
  Settings,
  Share2,
  Sparkles,
  SquarePen,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AsrWorkerStatus,
  ClientPreferences,
  ContextAttachment,
  DetectedTarget,
  EffortLevel,
  ExecutionMode,
  FileTreeNode,
  GitFileStatus,
  HostInfo,
  HostProfile,
  MediaAttachment,
  ModelProfile,
  PendingPermissionRequest,
  RuntimeProcessInfo,
  SessionRecord,
  SlashCommandInfo,
  TurnEvent,
  WorkspacePolicy,
  WorkspaceRecord,
} from '@kalicode/shared';
import { KaliCodeClient } from './api/client';
import { applyTheme, platformBridge } from './platform/bridge';
import { MarkdownView } from './components/MarkdownView';
import { FilePreviewSheet, type FilePreviewState } from './components/FilePreviewSheet';
import { StructuredToolSteps, type ToolStepItem } from './components/StructuredToolSteps';
import { HoldToTalkComposer, type PendingAttachmentItem } from './components/HoldToTalkComposer';
import { PermissionPromptCard } from './components/PermissionPromptCard';
import { WorkspaceCodeView } from './components/WorkspaceCodeView';
import { WorkspaceRunView } from './components/WorkspaceRunView';
import { ActivityView } from './components/ActivityView';
import { NativeSettingsView, type SettingsSubpage } from './components/NativeSettingsView';
import {
  EFFORT_LABELS,
  formatShortPath,
  ModelEffortModeSheet,
  NewSessionPickerSheet,
  NewWorkspaceSheet,
  type QuickSheetKind,
  runtimeShortLabel,
  SessionHistorySheet,
  ShareSessionSheet,
  WorkspaceManageSheet,
} from './components/Sheets';

interface RenderedTurn {
  id: string;
  userPrompt: string;
  attachments?: MediaAttachment[];
  thinking: string[];
  tools: ToolStepItem[];
  assistantTexts: string[];
  slashNotice?: string;
  done: boolean;
  durationMs?: number;
  error?: string;
  interrupted?: string;
}

function foldEventsToTurns(events: TurnEvent[]): RenderedTurn[] {
  const turns: RenderedTurn[] = [];
  let current: RenderedTurn | null = null;

  for (const ev of events) {
    if (ev.type === 'slash_notice') {
      turns.push({
        id: `sl_${ev.seq}`,
        userPrompt: String(ev.data.command ?? ''),
        thinking: [],
        tools: [],
        assistantTexts: [],
        slashNotice: String(ev.data.message ?? ''),
        done: true,
      });
      current = null;
      continue;
    }

    if (ev.type === 'turn_start') {
      const rawAtts = Array.isArray(ev.data.attachments) ? (ev.data.attachments as MediaAttachment[]) : undefined;
      current = {
        id: `t_${ev.seq}`,
        userPrompt: String(ev.data.prompt ?? ''),
        attachments: rawAtts,
        thinking: [],
        tools: [],
        assistantTexts: [],
        done: false,
      };
      turns.push(current);
      continue;
    }

    if (!current) {
      if (ev.type === 'turn_interrupted') {
        turns.push({
          id: `t_${ev.seq}`,
          userPrompt: '',
          thinking: [],
          tools: [],
          assistantTexts: [],
          done: true,
          interrupted: String(ev.data.reason ?? '任务中断'),
        });
      }
      continue;
    }

    if (ev.type === 'thinking' && typeof ev.data.text === 'string') {
      current.thinking.push(ev.data.text);
    } else if (ev.type === 'tool_use') {
      current.tools.push({
        id: typeof ev.data.id === 'string' ? ev.data.id : undefined,
        name: String(ev.data.name ?? 'Tool'),
        input: ev.data.input,
      });
    } else if (ev.type === 'tool_result') {
      const targetId = typeof ev.data.toolUseId === 'string' ? ev.data.toolUseId : '';
      const matched = targetId
        ? current.tools.find((t) => t.id === targetId)
        : current.tools[current.tools.length - 1];
      if (matched) {
        matched.result = String(ev.data.content ?? '');
        matched.isError = Boolean(ev.data.isError);
      }
    } else if (ev.type === 'assistant_text' && typeof ev.data.text === 'string') {
      current.assistantTexts.push(ev.data.text);
    } else if (ev.type === 'turn_done') {
      current.done = true;
      if (typeof ev.data.durationMs === 'number') current.durationMs = ev.data.durationMs;
      if (current.assistantTexts.length === 0 && typeof ev.data.result === 'string' && ev.data.result) {
        current.assistantTexts.push(ev.data.result);
      }
    } else if (ev.type === 'turn_error') {
      current.done = true;
      current.error = String(ev.data.message ?? ev.data.result ?? '执行失败');
    } else if (ev.type === 'turn_interrupted') {
      current.done = true;
      current.interrupted = String(ev.data.reason ?? '任务中断');
    }
  }

  return turns;
}

function isPreviewMode(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('preview') === '1';
  } catch {
    return false;
  }
}

const PREVIEW_MODELS: ModelProfile[] = [
  {
    id: 'deepseek-flash',
    name: 'DeepSeek-V4.1-Flash',
    description: '1M 上下文 · 支持识图 · 支持 low/high/max 质量档位',
    provider: 'deepseek',
    model: 'deepseek-flash',
    apiType: 'anthropic-compatible',
    contextWindow: 1048576,
    maxOutputTokens: 393216,
    effortLevels: ['low', 'high', 'max'],
    defaultEffort: 'high',
    syncedFromApi: true,
    isDefault: true,
    capabilities: { text: true, image: true, audio: false, video: false, document: false, thinking: true, tools: true },
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek-V4-Pro',
    description: '1M 上下文 · 支持识图 · 支持 low/high/max 质量档位',
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    apiType: 'anthropic-compatible',
    contextWindow: 1048576,
    maxOutputTokens: 393216,
    effortLevels: ['low', 'high', 'max'],
    defaultEffort: 'high',
    syncedFromApi: true,
    capabilities: { text: true, image: true, audio: false, video: false, document: false, thinking: true, tools: true },
  },
];

const PREVIEW_WORKSPACES: WorkspaceRecord[] = [
  {
    id: 'ws_quick_chat',
    name: 'Chat',
    path: '/home/dev/.kalicode/quick-chat',
    kind: 'quick-chat',
    pinned: false,
    lastOpenedAt: Date.now() - 60000,
    defaultRuntime: 'claude-code',
    defaultModelProfileId: 'deepseek-flash',
    defaultEffort: 'high',
    defaultPermissionMode: 'bypassPermissions',
  },
  {
    id: 'ws_1',
    name: 'verify-step1',
    path: '/home/dev/workspace/verify-step1',
    kind: 'code',
    pinned: true,
    lastOpenedAt: Date.now() - 120000,
    defaultRuntime: 'claude-code',
    defaultModelProfileId: 'deepseek-flash',
    defaultEffort: 'high',
    defaultPermissionMode: 'bypassPermissions',
    gitBranch: 'main',
    dirtyCount: 3,
    runningSessionId: 'sess_demo',
    activePorts: [5173],
  },
  {
    id: 'ws_2',
    name: 'mobile-dashboard',
    path: '/home/dev/workspace/mobile-dashboard',
    kind: 'code',
    pinned: false,
    lastOpenedAt: Date.now() - 3600000,
    defaultRuntime: 'claude-code',
    defaultModelProfileId: 'deepseek-v4-pro',
    defaultEffort: 'high',
    defaultPermissionMode: 'bypassPermissions',
    gitBranch: 'feat/auth',
    dirtyCount: 0,
  },
  {
    id: 'ws_3',
    name: 'fastapi-notes',
    path: '/home/dev/workspace/fastapi-notes',
    kind: 'code',
    pinned: false,
    lastOpenedAt: Date.now() - 86400000,
    defaultRuntime: 'claude-code',
    defaultModelProfileId: 'deepseek-flash',
    defaultEffort: 'low',
    defaultPermissionMode: 'plan',
    gitBranch: 'master',
    dirtyCount: 1,
  },
];

const PREVIEW_SESSIONS: SessionRecord[] = [
  {
    id: 'sess_demo',
    workspaceId: 'ws_1',
    kind: 'code',
    title: '把登录页的验证码输入框间距调大一点',
    pinned: true,
    runtimeId: 'claude-code',
    modelProfileId: 'deepseek-flash',
    effortLevel: 'high',
    permissionMode: 'bypassPermissions',
    status: 'idle',
    createdAt: Date.now() - 600000,
    updatedAt: Date.now() - 120000,
    lastSeq: 9,
  },
  {
    id: 'sess_chat_default',
    workspaceId: 'ws_quick_chat',
    kind: 'chat',
    title: '看看手机电量、Wi-Fi 和通知栏消息',
    runtimeId: 'claude-code',
    modelProfileId: 'deepseek-flash',
    effortLevel: 'high',
    permissionMode: 'bypassPermissions',
    status: 'idle',
    createdAt: Date.now() - 1800000,
    updatedAt: Date.now() - 480000,
    lastSeq: 4,
  },
  {
    id: 'sess_chat_custom',
    workspaceId: 'ws_2',
    kind: 'chat',
    title: '整理 mobile-dashboard 接口文档要点',
    runtimeId: 'claude-code',
    modelProfileId: 'deepseek-v4-pro',
    effortLevel: 'high',
    permissionMode: 'bypassPermissions',
    status: 'idle',
    createdAt: Date.now() - 7200000,
    updatedAt: Date.now() - 3600000,
    lastSeq: 6,
  },
  {
    id: 'sess_code_notes',
    workspaceId: 'ws_3',
    kind: 'code',
    title: '优化 SQLite 查询索引与分页性能',
    runtimeId: 'claude-code',
    modelProfileId: 'deepseek-flash',
    effortLevel: 'low',
    permissionMode: 'plan',
    status: 'idle',
    createdAt: Date.now() - 90000000,
    updatedAt: Date.now() - 86400000,
    lastSeq: 8,
  },
];

const PREVIEW_EVENTS: TurnEvent[] = [
  { seq: 1, sessionId: 'sess_demo', timestamp: Date.now() - 30000, type: 'turn_start', data: { prompt: '把登录页的验证码输入框间距调大一点，顺便跑一下打包确认没报错' } },
  {
    seq: 2,
    sessionId: 'sess_demo',
    timestamp: Date.now() - 29000,
    type: 'thinking',
    data: {
      text: '先检查 src/LoginPage.tsx 的验证码网格布局。\n目前 6 格验证码使用 grid-cols-6 gap-2，在移动端单手点击略显拥挤。\n1. 将 gap-2 改为 gap-3.5，提升视觉分隔感。\n2. 将输入格高度从 h-11 提高到 h-[52px]，增大触控热区。\n3. 修改后执行 npm run build 验证 TypeScript 类型和 Vite 产物。\n4. 确认无额外样式冲突或溢出问题。\n5. 汇总修改点返回给用户。',
    },
  },
  { seq: 3, sessionId: 'sess_demo', timestamp: Date.now() - 28000, type: 'tool_use', data: { id: 't1', name: 'Read', input: { file_path: '/home/dev/workspace/verify-step1/src/LoginPage.tsx' } } },
  { seq: 4, sessionId: 'sess_demo', timestamp: Date.now() - 27000, type: 'tool_result', data: { toolUseId: 't1', content: 'Read 142 lines', isError: false } },
  { seq: 5, sessionId: 'sess_demo', timestamp: Date.now() - 25000, type: 'tool_use', data: { id: 't2', name: 'Edit', input: { file_path: '/home/dev/workspace/verify-step1/src/LoginPage.tsx' } } },
  { seq: 6, sessionId: 'sess_demo', timestamp: Date.now() - 24000, type: 'tool_result', data: { toolUseId: 't2', content: 'Updated LoginPage.tsx', isError: false } },
  { seq: 7, sessionId: 'sess_demo', timestamp: Date.now() - 21000, type: 'tool_use', data: { id: 't3', name: 'Bash', input: { command: 'npm run build' } } },
  { seq: 8, sessionId: 'sess_demo', timestamp: Date.now() - 18000, type: 'tool_result', data: { toolUseId: 't3', content: '✓ built in 2.41s (0 errors)', isError: false } },
  {
    seq: 9,
    sessionId: 'sess_demo',
    timestamp: Date.now() - 17000,
    type: 'assistant_text',
    data: {
      text: '已调整 `src/LoginPage.tsx:6` 中验证码输入格的间距与触摸热区，详细测试报告已写入 `/home/dev/.kalicode/quick-chat/tool-issues.md`，并完成构建验证：\n\n- 网格间距由 `gap-2` 调整为 `gap-3.5`\n- 单个输入格高度提升至 `52px`，单手点按更舒适\n- `npm run build` 已通过，无 TypeScript 或打包报错',
    },
  },
  { seq: 10, sessionId: 'sess_demo', timestamp: Date.now() - 16500, type: 'turn_done', data: { durationMs: 3800 } },
];

const PREVIEW_GIT_FILES: GitFileStatus[] = [
  { path: 'src/LoginPage.tsx', status: 'M', staged: false, additions: 14, deletions: 6 },
  { path: 'src/styles/tokens.css', status: 'M', staged: false, additions: 5, deletions: 2 },
  { path: 'src/hooks/useOtp.ts', status: 'A', staged: false, additions: 38, deletions: 0 },
];

const PREVIEW_TREE: FileTreeNode[] = [
  { name: 'tool-issues.md', path: 'tool-issues.md', type: 'file' },
  {
    name: 'src',
    path: 'src',
    type: 'directory',
    children: [
      { name: 'LoginPage.tsx', path: 'src/LoginPage.tsx', type: 'file' },
      { name: 'App.tsx', path: 'src/App.tsx', type: 'file' },
      {
        name: 'hooks',
        path: 'src/hooks',
        type: 'directory',
        children: [{ name: 'useOtp.ts', path: 'src/hooks/useOtp.ts', type: 'file' }],
      },
    ],
  },
  { name: 'package.json', path: 'package.json', type: 'file' },
  { name: 'README.md', path: 'README.md', type: 'file' },
];

const PREVIEW_DIFFS: Record<string, string> = {
  'src/LoginPage.tsx': [
    '@@ -42,8 +42,8 @@ export function LoginPage() {',
    '   return (',
    '-    <div className="grid grid-cols-6 gap-2 mt-4">',
    '+    <div className="grid grid-cols-6 gap-3.5 mt-5">',
    '       {digits.map((d, idx) => (',
    '-        <input key={idx} className="h-11 rounded-lg text-center" />',
    '+        <input key={idx} className="h-[52px] rounded-xl text-center text-lg font-mono" />',
    '       ))}',
    '     </div>',
  ].join('\n'),
};

export function App() {
  const preview = useMemo(() => isPreviewMode(), []);

  const [hosts, setHosts] = useState<HostProfile[]>(() => platformBridge.loadHosts());
  const [activeHostId, setActiveHostId] = useState<string>(() => platformBridge.getActiveHostId());
  const [prefs, setPrefs] = useState<ClientPreferences>(() => platformBridge.loadPreferences());

  const activeHost = useMemo(
    () => hosts.find((h) => h.id === activeHostId) ?? hosts[0],
    [hosts, activeHostId]
  );
  const clientInitRef = useRef<KaliCodeClient | null>(null);
  if (!clientInitRef.current) {
    clientInitRef.current = new KaliCodeClient(activeHost);
  }
  const clientRef = useRef<KaliCodeClient>(clientInitRef.current);

  // Level 1 Tabs & Navigation
  const [homeTab, setHomeTab] = useState<'projects' | 'activity' | 'settings'>('projects');
  const [sessionFilter, setSessionFilter] = useState<'all' | 'chat' | 'code' | 'workspaces'>('all');
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedSessionIds, setSelectedSessionIds] = useState<string[]>([]);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [shareTarget, setShareTarget] = useState<{
    sessionId: string;
    title: string;
    batchMarkdown?: string;
    batchFilename?: string;
    batchCount?: number;
  } | null>(null);
  const [settingsSubpage, setSettingsSubpage] = useState<SettingsSubpage>(null);
  const [projectSearch, setProjectSearch] = useState('');
  const [allSessions, setAllSessions] = useState<SessionRecord[]>(preview ? PREVIEW_SESSIONS : []);
  const [activeSessionKind, setActiveSessionKind] = useState<'chat' | 'code'>('code');
  const [newSessionPickerKind, setNewSessionPickerKind] = useState<'chat' | 'code'>('chat');
  const [pendingWorkspaceKind, setPendingWorkspaceKind] = useState<'chat' | 'code'>('code');
  const longPressTimerRef = useRef<number | null>(null);

  // Level 2 Workspace Segment
  const [wsSegment, setWsSegment] = useState<'agent' | 'code' | 'run'>('agent');
  const [focusFileRequest, setFocusFileRequest] = useState<{ path: string; seq: number } | null>(null);

  // Domain State
  const [wsConnected, setWsConnected] = useState(preview);
  const [hostInfo, setHostInfo] = useState<HostInfo | null>(
    preview
      ? {
          name: 'OnePlus 7 Pro · Kali',
          version: '0.4.0',
          osUser: 'dev',
          uid: 20000,
          platform: 'linux',
          arch: 'arm64',
          nodeVersion: 'v22.20.0',
          backgroundPolicy: 'power-save',
          defaultPermissionMode: 'bypassPermissions',
          idleSessionTtlMs: 180000,
          maxWarmGlobal: 2,
          androidMcp: { enabled: false, tier1Readonly: true, tier2AppLink: false, tier3UiControl: false },
          voicePostProcess: { provider: 'inherit', baseUrl: '', model: '', hasApiKey: false, disableThinking: true },
          asrIdleTtlSec: 600,
          runtimes: [
            { id: 'claude-code', name: 'Claude Code CLI', supportedModes: ['plan', 'acceptEdits', 'bypassPermissions', 'auto', 'manual'], installed: true, authenticated: true, version: '2.1.346' },
            { id: 'codex', name: 'Codex CLI', supportedModes: ['plan', 'acceptEdits', 'bypassPermissions', 'auto'], installed: true, authenticated: false, authHint: 'codex login --device-auth', version: '0.180.0' },
            { id: 'agy', name: 'Antigravity CLI', supportedModes: ['plan', 'acceptEdits', 'bypassPermissions', 'auto'], installed: true, authenticated: false, authHint: 'agy login --no-browser', version: '1.6.4' },
          ],
          asrProviders: [
            { id: 'deepseek-cloud', name: 'DeepSeek 云端 ASR', ready: true, mode: 'cloud' },
            { id: 'local-sensevoice', name: '本地离线 SenseVoice-Small (int8)', ready: true, mode: 'local-worker' },
          ],
        }
      : null
  );
  const [models, setModels] = useState<ModelProfile[]>(preview ? PREVIEW_MODELS : []);
  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>(preview ? PREVIEW_WORKSPACES : []);
  const [policy, setPolicy] = useState<WorkspacePolicy | null>(
    preview
      ? {
          allowedRoots: ['/home/dev/workspace'],
          deniedPaths: [],
          hardDeniedPaths: ['/etc', '/root'],
          blockNoExecMounts: true,
          allowReadonlyMediaRoots: false,
        }
      : null
  );
  const [processes, setProcesses] = useState<RuntimeProcessInfo[]>(
    preview
      ? [
          {
            id: 'cli:sess_demo',
            kind: 'claude-cli',
            pid: 28412,
            label: 'verify-step1 (acceptEdits)',
            workspaceId: 'ws_1',
            workspaceName: 'verify-step1',
            sessionId: 'sess_demo',
            status: 'warm-idle',
            startedAt: Date.now() - 45000,
            idleSec: 16,
            rssMb: 142.4,
          },
        ]
      : []
  );
  const [asrStatus, setAsrStatus] = useState<AsrWorkerStatus | null>(
    preview
      ? {
          running: false,
          engine: 'sherpa-onnx-sense-voice-int8',
          modelReady: true,
          loaded: false,
          rssMb: 0,
          idleSec: 0,
          idleTtlSec: 600,
        }
      : null
  );
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>(
    preview
      ? [
          { name: '/model', description: '切换模型', source: 'builtin' },
          { name: '/effort', description: '切换思考质量档位', source: 'builtin', argsHint: '[low|high|max]' },
          { name: '/mode', description: '切换执行权限模式', source: 'builtin' },
          { name: '/review', description: '审查当前代码改动', source: 'cli' },
          { name: '/clear', description: '开启新对话', source: 'builtin' },
        ]
      : []
  );

  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[]>(preview ? PREVIEW_SESSIONS : []);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [events, setEvents] = useState<TurnEvent[]>([]);

  const [activeRuntimeId, setActiveRuntimeId] = useState<string>('claude-code');
  const [activeModelId, setActiveModelId] = useState<string>('deepseek-flash');
  const [activeEffort, setActiveEffort] = useState<EffortLevel>('high');
  const [activeMode, setActiveMode] = useState<ExecutionMode>('bypassPermissions');
  const [streaming, setStreaming] = useState<{ text: string; thinking: string }>({ text: '', thinking: '' });
  const [pendingPermissions, setPendingPermissions] = useState<PendingPermissionRequest[]>([]);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  const [gitFiles, setGitFiles] = useState<GitFileStatus[]>(preview ? PREVIEW_GIT_FILES : []);
  const [targets, setTargets] = useState<DetectedTarget[]>(
    preview
      ? [{ id: 'web:5173', kind: 'web-server', label: 'Vite Dev Server', uri: 'http://127.0.0.1:5173', port: 5173, detectorId: 'port' }]
      : []
  );
  const [debugProxy, setDebugProxy] = useState<{ running: boolean; proxyPort: number; targetPort: number | null }>({
    running: false,
    proxyPort: 8788,
    targetPort: null,
  });
  const [feedbackItems, setFeedbackItems] = useState<ContextAttachment[]>([]);

  const [quickSheet, setQuickSheet] = useState<QuickSheetKind>(null);
  const [manageTargetWs, setManageTargetWs] = useState<WorkspaceRecord | null>(null);
  const [inputText, setInputText] = useState('');
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachmentItem[]>([]);
  const [banner, setBanner] = useState('');
  const [bootError, setBootError] = useState('');
  const [retryNonce, setRetryNonce] = useState(0);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [filePreview, setFilePreview] = useState<FilePreviewState | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const activeSessionIdRef = useRef<string | null>(null);
  const activeWorkspaceIdRef = useRef<string | null>(null);
  const lastSeqRef = useRef<number>(0);

  const navRef = useRef({
    filePreviewOpen: false,
    lightboxOpen: false,
    quickSheet: null as QuickSheetKind,
    manageOpen: false,
    confirmBatchDelete: false,
    multiSelectMode: false,
    activeWorkspaceId: null as string | null,
    wsSegment: 'agent' as 'agent' | 'code' | 'run',
    homeTab: 'projects' as 'projects' | 'activity' | 'settings',
    settingsSubpage: null as SettingsSubpage,
  });
  navRef.current = {
    filePreviewOpen: Boolean(filePreview),
    lightboxOpen: Boolean(lightboxUrl),
    quickSheet,
    manageOpen: Boolean(manageTargetWs),
    confirmBatchDelete,
    multiSelectMode,
    activeWorkspaceId,
    wsSegment,
    homeTab,
    settingsSubpage,
  };

  activeSessionIdRef.current = activeSessionId;
  activeWorkspaceIdRef.current = activeWorkspaceId;

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId) ?? null,
    [workspaces, activeWorkspaceId]
  );
  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );
  const activeModel = useMemo(
    () => models.find((m) => m.id === activeModelId) ?? models[0] ?? null,
    [models, activeModelId]
  );
  const turns = useMemo(() => foldEventsToTurns(events), [events]);

  const slashSuggestions = useMemo(() => {
    const trimmed = inputText.trimStart();
    if (!trimmed.startsWith('/') || trimmed.includes('\n') || trimmed.includes(' ')) return [];
    const token = trimmed.toLowerCase();
    return slashCommands.filter((c) => c.name.toLowerCase().startsWith(token)).slice(0, 7);
  }, [inputText, slashCommands]);

  const showToast = (msg: string) => {
    setBanner(msg);
    window.setTimeout(() => setBanner((cur) => (cur === msg ? '' : cur)), 2400);
  };

  useEffect(() => {
    applyTheme(prefs.theme, prefs.fullscreenImmersive);
  }, [prefs.theme, prefs.fullscreenImmersive]);

  // Layered Android Back Navigation
  useEffect(() => {
    return platformBridge.onAndroidBack(() => {
      const n = navRef.current;
      if (n.filePreviewOpen) {
        setFilePreview(null);
      } else if (n.lightboxOpen) {
        setLightboxUrl(null);
      } else if (n.manageOpen) {
        setManageTargetWs(null);
      } else if (n.quickSheet) {
        setQuickSheet(null);
      } else if (n.confirmBatchDelete) {
        setConfirmBatchDelete(false);
      } else if (n.multiSelectMode) {
        setMultiSelectMode(false);
        setSelectedSessionIds([]);
        setConfirmBatchDelete(false);
      } else if (n.activeWorkspaceId) {
        if (n.wsSegment !== 'agent') setWsSegment('agent');
        else leaveWorkspace();
      } else if (n.homeTab === 'settings' && n.settingsSubpage) {
        setSettingsSubpage(null);
      } else if (n.homeTab !== 'projects') {
        setHomeTab('projects');
      } else {
        platformBridge.minimizeApp();
      }
    });
  }, []);

  const handleOpenFileFromMessage = async (rawPath: string, line?: number) => {
    const clean = rawPath.trim();
    if (!clean) return;
    setFilePreview({ requestPath: clean, targetLine: line, loading: true, data: null, error: '' });

    if (preview) {
      const mockFiles: Record<string, { name: string; kind: 'text' | 'markdown'; content: string; rel?: string }> = {
        'src/LoginPage.tsx': {
          name: 'LoginPage.tsx',
          kind: 'text',
          rel: 'src/LoginPage.tsx',
          content:
            'import { useState } from "react";\n\nexport function LoginPage() {\n  const [digits, setDigits] = useState(["", "", "", "", "", ""]);\n  return (\n    <div className="grid grid-cols-6 gap-3.5 mt-5">\n      {digits.map((d, idx) => (\n        <input key={idx} className="h-[52px] rounded-xl text-center text-lg font-mono" />\n      ))}\n    </div>\n  );\n}\n',
        },
        'tool-issues.md': {
          name: 'tool-issues.md',
          kind: 'markdown',
          rel: 'tool-issues.md',
          content:
            '# Android MCP 工具测试报告\n\n## 一、验证概况\n\n- 已测试 41 个 MCP 工具\n- 关联代码：`src/LoginPage.tsx:6`\n\n```bash\ncurl http://127.0.0.1:8790/health\n```\n',
        },
      };
      const hitKey = Object.keys(mockFiles).find((k) => clean === k || clean.endsWith('/' + k));
      const hit = hitKey ? mockFiles[hitKey] : null;
      if (hit) {
        setFilePreview({
          requestPath: clean,
          targetLine: line,
          loading: false,
          error: '',
          data: {
            ok: true,
            path: clean,
            displayPath: hit.rel ?? clean,
            name: hit.name,
            workspaceRelativePath: hit.rel,
            kind: hit.kind,
            mimeType: hit.kind === 'markdown' ? 'text/markdown' : 'text/plain',
            size: hit.content.length,
            content: hit.content,
          },
        });
      } else {
        setFilePreview({
          requestPath: clean,
          targetLine: line,
          loading: false,
          data: null,
          error: `预览模式下无此示例文件：${clean}`,
        });
      }
      return;
    }

    try {
      const res = await clientRef.current.previewFile(clean, activeWorkspaceIdRef.current ?? undefined);
      setFilePreview((cur) =>
        cur && cur.requestPath === clean
          ? { requestPath: clean, targetLine: line, loading: false, data: res, error: '' }
          : cur
      );
    } catch (err) {
      setFilePreview((cur) =>
        cur && cur.requestPath === clean
          ? {
              requestPath: clean,
              targetLine: line,
              loading: false,
              data: null,
              error: err instanceof Error ? err.message : '读取文件失败',
            }
          : cur
      );
    }
  };

  const leaveWorkspace = () => {
    platformBridge.haptic('light');
    setFilePreview(null);
    if (activeSessionIdRef.current && !preview) {
      clientRef.current.sendWs({ type: 'unsubscribe_session', sessionId: activeSessionIdRef.current });
    }
    setActiveWorkspaceId(null);
    setActiveSessionId(null);
    setInputText('');
    setPendingAttachments([]);
    setPendingPermissions([]);
    setStreaming({ text: '', thinking: '' });
    setWsSegment('agent');
    setShowScrollBottom(false);
    if (!preview) {
      void Promise.all([
        clientRef.current.listWorkspaces().then((res) => setWorkspaces(res.workspaces)),
        clientRef.current.listSessions().then((res) => setAllSessions(res.sessions)),
      ]).catch(() => {});
    }
  };

  const refreshRuntimeState = async () => {
    if (preview) return;
    try {
      const [pRes, vRes, tRes] = await Promise.all([
        clientRef.current.listProcesses(),
        clientRef.current.getVoiceStatus(),
        clientRef.current.getTargets(),
      ]);
      setProcesses(pRes.processes);
      setAsrStatus(vRes.status);
      setTargets(tRes.targets);
      setDebugProxy(tRes.debugProxy);
    } catch {
      // ignore
    }
  };

  const refreshHostInfo = async () => {
    if (preview) return;
    try {
      setHostInfo(await clientRef.current.getHostInfo());
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (preview) return;
    let cancelled = false;
    const client = new KaliCodeClient(activeHost);
    clientRef.current = client;
    setBootError('');

    const init = async () => {
      void platformBridge.startKeepAlive();
      if (activeHost.baseUrl.includes('127.0.0.1')) {
        const healthy = await client.checkHealth();
        if (!healthy) {
          await platformBridge.ensureLocalDaemonRunning();
        }
      }
      let token = await client.bootstrapLocalTokenIfNeeded();
      if (!token && activeHost.baseUrl.includes('127.0.0.1')) {
        const booted = await platformBridge.ensureLocalDaemonRunning();
        if (booted) token = await client.bootstrapLocalTokenIfNeeded();
      }
      if (cancelled) return;
      if (token && token !== activeHost.token) {
        const updatedHosts = hosts.map((h) => (h.id === activeHost.id ? { ...h, token } : h));
        setHosts(updatedHosts);
        platformBridge.saveHosts(updatedHosts);
      }

      try {
        const [info, modelRes, wsRes, allSessRes, targetRes, fbRes, procRes, slashRes, asrRes] = await Promise.all([
          client.getHostInfo(),
          client.listModels(),
          client.listWorkspaces(),
          client.listSessions(),
          client.getTargets(),
          client.listFeedback(),
          client.listProcesses(),
          client.listSlashCommands(),
          client.getVoiceStatus().catch(() => ({ status: null })),
        ]);
        if (cancelled) return;
        setHostInfo(info);
        setModels(modelRes.models);
        if (modelRes.models.length > 0) {
          const def = modelRes.models.find((m) => m.isDefault) ?? modelRes.models[0];
          setActiveModelId(def.id);
          setActiveEffort(def.defaultEffort ?? 'high');
        }
        setWorkspaces(wsRes.workspaces);
        setAllSessions(allSessRes.sessions);
        setPolicy(wsRes.policy);
        setTargets(targetRes.targets);
        setDebugProxy(targetRes.debugProxy);
        setFeedbackItems(fbRes.items);
        setProcesses(procRes.processes);
        setSlashCommands(slashRes.commands);
        setAsrStatus(asrRes.status);

        client.connectWs();

        // Background sync real provider /models (local offline SenseVoice is strictly manual-only)
        void client
          .syncModels()
          .then((s) => {
            if (!cancelled && s.synced && s.models.length > 0) setModels(s.models);
          })
          .catch(() => {});

        const pendingOpen = await platformBridge.consumePendingOpenSession();
        if (pendingOpen?.sessionId) {
          const pendingSess = allSessRes.sessions.find((s) => s.id === pendingOpen.sessionId);
          if (pendingSess) {
            void handleOpenSessionFromHome(pendingSess, wsRes.workspaces);
          } else {
            void returnToSessionByIdRef.current(pendingOpen.sessionId, pendingOpen.workspaceId);
          }
        } else if (prefs.defaultLanding === 'last-workspace') {
          const lastId = platformBridge.loadLastWorkspaceId();
          const matched = wsRes.workspaces.find((w) => w.id === lastId);
          if (matched) void selectWorkspace(matched, client);
        }
      } catch (err) {
        if (!cancelled) {
          setBootError(err instanceof Error ? err.message : '无法连接到宿主服务');
        }
      }
    };

    const unsubStatus = client.onStatus((ok) => {
      setWsConnected(ok);
      if (ok) {
        client.sendWs({ type: 'client_foreground', foreground: document.visibilityState === 'visible' });
        if (activeWorkspaceIdRef.current) {
          client.sendWs({ type: 'subscribe_workspace', workspaceId: activeWorkspaceIdRef.current });
        }
        if (activeSessionIdRef.current) {
          client.sendWs({
            type: 'subscribe_session',
            sessionId: activeSessionIdRef.current,
            lastSeq: lastSeqRef.current,
          });
        }
      }
    });

    const unsubMsg = client.onMessage((msg) => {
      if (msg.type === 'replay_batch') {
        if (msg.sessionId !== activeSessionIdRef.current) return;
        const incomingMax = msg.events.reduce((m, e) => (e.seq > m ? e.seq : m), lastSeqRef.current);
        if (incomingMax > lastSeqRef.current) {
          lastSeqRef.current = incomingMax;
          platformBridge.saveSessionLastSeq(msg.sessionId, incomingMax);
        }
        setEvents((prev) => {
          const seen = new Set(prev.map((e) => e.seq));
          const merged = [...prev];
          for (const ev of msg.events) if (!seen.has(ev.seq)) merged.push(ev);
          merged.sort((a, b) => a.seq - b.seq);
          return merged;
        });
        setSessions((prev) => prev.map((s) => (s.id === msg.session.id ? msg.session : s)));
      } else if (msg.type === 'turn_event') {
        if (msg.event.sessionId !== activeSessionIdRef.current) return;
        if (msg.event.seq > lastSeqRef.current) {
          lastSeqRef.current = msg.event.seq;
          platformBridge.saveSessionLastSeq(msg.event.sessionId, msg.event.seq);
        }
        setEvents((prev) => {
          if (prev.some((e) => e.seq === msg.event.seq)) return prev;
          return [...prev, msg.event];
        });
        if (msg.event.type === 'assistant_text') {
          setStreaming((prev) => ({ ...prev, text: '' }));
        } else if (msg.event.type === 'thinking') {
          setStreaming((prev) => ({ ...prev, thinking: '' }));
        } else if (
          msg.event.type === 'turn_start' ||
          msg.event.type === 'turn_done' ||
          msg.event.type === 'turn_error' ||
          msg.event.type === 'turn_interrupted'
        ) {
          setStreaming({ text: '', thinking: '' });
        }
        if (msg.event.type === 'turn_done' && activeWorkspaceIdRef.current) {
          void refreshGitStatus(activeWorkspaceIdRef.current);
          platformBridge.haptic('light');
        }
      } else if (msg.type === 'stream_delta') {
        if (msg.sessionId !== activeSessionIdRef.current) return;
        setStreaming((prev) =>
          msg.kind === 'text'
            ? { ...prev, text: prev.text + msg.delta }
            : { ...prev, thinking: prev.thinking + msg.delta }
        );
      } else if (msg.type === 'permission_request') {
        if (msg.request.sessionId !== activeSessionIdRef.current) return;
        platformBridge.haptic('heavy');
        setPendingPermissions((prev) =>
          prev.some((p) => p.requestId === msg.request.requestId) ? prev : [...prev, msg.request]
        );
      } else if (msg.type === 'permission_resolved') {
        if (msg.sessionId !== activeSessionIdRef.current) return;
        setPendingPermissions((prev) => prev.filter((p) => p.requestId !== msg.requestId));
      } else if (msg.type === 'session_updated') {
        if (msg.session.workspaceId === activeWorkspaceIdRef.current) {
          setSessions((prev) => {
            const exists = prev.some((s) => s.id === msg.session.id);
            return exists
              ? prev.map((s) => (s.id === msg.session.id ? msg.session : s))
              : [msg.session, ...prev];
          });
        }
        setAllSessions((prev) => {
          const exists = prev.some((s) => s.id === msg.session.id);
          return exists
            ? prev.map((s) => (s.id === msg.session.id ? msg.session : s))
            : [msg.session, ...prev];
        });
      } else if (msg.type === 'targets_updated') {
        setTargets(msg.targets);
      } else if (msg.type === 'processes_updated') {
        setProcesses(msg.processes);
      } else if (msg.type === 'slash_commands_updated') {
        void client.listSlashCommands(activeWorkspaceIdRef.current ?? undefined).then((r) => setSlashCommands(r.commands));
      } else if (msg.type === 'feedback_received') {
        setFeedbackItems((prev) => [msg.item, ...prev.filter((i) => i.id !== msg.item.id)]);
        showToast(`捕获外部报错：${msg.item.title}`);
      } else if (msg.type === 'fs_changed') {
        if (msg.workspaceId === activeWorkspaceIdRef.current) {
          void refreshGitStatus(msg.workspaceId);
        }
      }
    });

    const onVisibility = () => {
      const fg = document.visibilityState === 'visible';
      if (fg) {
        client.connectWs();
        client.sendWs({ type: 'client_foreground', foreground: true });
        if (activeSessionIdRef.current) {
          client.sendWs({
            type: 'subscribe_session',
            sessionId: activeSessionIdRef.current,
            lastSeq: lastSeqRef.current,
          });
        }
      } else {
        client.sendWs({ type: 'client_foreground', foreground: false });
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    void init();
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
      unsubStatus();
      unsubMsg();
      client.disconnectWs();
    };
  }, [activeHost.id, activeHost.baseUrl, preview, retryNonce]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !activeWorkspaceId || wsSegment !== 'agent') return;
    if (nearBottomRef.current) el.scrollTop = el.scrollHeight;
    else setShowScrollBottom(true);
  }, [events.length, streaming.text.length, streaming.thinking.length, pendingPermissions.length, activeWorkspaceId, wsSegment]);

  const handleChatScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    nearBottomRef.current = dist < 110;
    setShowScrollBottom(dist > 160);
  };

  const refreshGitStatus = async (wsId: string) => {
    if (preview) return;
    try {
      const { files } = await clientRef.current.getGitStatus(wsId);
      setGitFiles(files);
    } catch {
      setGitFiles([]);
    }
  };

  const getSessionKind = (sess?: SessionRecord | null, ws?: WorkspaceRecord | null): 'chat' | 'code' => {
    if (sess?.kind === 'chat' || sess?.kind === 'code') return sess.kind;
    if (ws?.kind === 'quick-chat' || sess?.workspaceId === 'ws_quick_chat') return 'chat';
    return 'code';
  };

  const selectWorkspace = async (
    ws: WorkspaceRecord,
    overrideClient?: KaliCodeClient,
    kindOverride?: 'chat' | 'code'
  ) => {
    const resolvedKind: 'chat' | 'code' = kindOverride ?? (ws.kind === 'quick-chat' ? 'chat' : 'code');
    setActiveWorkspaceId(ws.id);
    setActiveSessionKind(resolvedKind);
    setWsSegment('agent');
    setInputText('');
    setPendingAttachments([]);
    setPendingPermissions([]);
    setStreaming({ text: '', thinking: '' });
    platformBridge.saveLastWorkspaceId(ws.id);
    setActiveRuntimeId(ws.defaultRuntime || 'claude-code');
    setActiveModelId(ws.defaultModelProfileId || models[0]?.id || 'deepseek-flash');
    setActiveEffort(ws.defaultEffort || 'high');
    setActiveMode(ws.defaultPermissionMode || hostInfo?.defaultPermissionMode || 'bypassPermissions');
    nearBottomRef.current = true;
    setShowScrollBottom(false);

    if (preview) {
      const matched = allSessions.find((s) => s.workspaceId === ws.id);
      if (matched && !kindOverride) {
        setActiveSessionId(matched.id);
        setActiveSessionKind(getSessionKind(matched, ws));
        setEvents(PREVIEW_EVENTS);
      } else {
        setActiveSessionId(null);
        setEvents([]);
      }
      setGitFiles(PREVIEW_GIT_FILES);
      return;
    }

    const cli = overrideClient ?? clientRef.current;
    cli.sendWs({ type: 'subscribe_workspace', workspaceId: ws.id });
    void refreshGitStatus(ws.id);
    void cli.listSlashCommands(ws.id).then((r) => setSlashCommands(r.commands)).catch(() => {});

    const { sessions: list } = await cli.listSessions(ws.id);
    setSessions(list);
    const recent = list.find((s) => s.lastSeq > 0);
    if (recent && !kindOverride) {
      await openSession(recent, cli);
    } else {
      setActiveSessionId(null);
      setEvents([]);
      lastSeqRef.current = 0;
    }
  };

  const openSession = async (session: SessionRecord, overrideClient?: KaliCodeClient) => {
    const ws = workspaces.find((w) => w.id === session.workspaceId) ?? activeWorkspace;
    setActiveSessionId(session.id);
    setActiveSessionKind(getSessionKind(session, ws));
    setActiveRuntimeId(session.runtimeId || ws?.defaultRuntime || 'claude-code');
    setActiveModelId(session.modelProfileId);
    setActiveEffort(session.effortLevel ?? 'high');
    setActiveMode(session.permissionMode);
    nearBottomRef.current = true;

    if (preview) {
      setEvents(PREVIEW_EVENTS);
      return;
    }

    const cli = overrideClient ?? clientRef.current;
    if (activeSessionId && activeSessionId !== session.id) {
      cli.sendWs({ type: 'unsubscribe_session', sessionId: activeSessionId });
    }
    setEvents([]);
    setPendingPermissions([]);
    setStreaming({ text: '', thinking: '' });
    lastSeqRef.current = 0;

    const { events: hist } = await cli.getSessionEvents(session.id, 0);
    setEvents(hist);
    const maxSeq = hist.length ? hist[hist.length - 1].seq : 0;
    lastSeqRef.current = maxSeq;
    platformBridge.saveSessionLastSeq(session.id, maxSeq);
    cli.sendWs({ type: 'subscribe_session', sessionId: session.id, lastSeq: maxSeq });
  };

  const handleNewChatDraft = () => {
    platformBridge.haptic('light');
    if (activeSessionId && !preview) {
      clientRef.current.sendWs({ type: 'unsubscribe_session', sessionId: activeSessionId });
    }
    setActiveSessionId(null);
    setEvents([]);
    setPendingPermissions([]);
    setStreaming({ text: '', thinking: '' });
    lastSeqRef.current = 0;
    setInputText('');
    setPendingAttachments([]);
    setActiveMode(
      activeWorkspace?.defaultPermissionMode ?? hostInfo?.defaultPermissionMode ?? 'bypassPermissions'
    );
    setWsSegment('agent');
  };

  const handleOpenQuickChat = async (startBlank = true, runtimeOverride?: string) => {
    platformBridge.haptic('light');
    if (preview) {
      const mockQuick: WorkspaceRecord = workspaces.find((w) => w.id === 'ws_quick_chat') ?? {
        id: 'ws_quick_chat',
        name: 'Chat',
        path: '/home/dev/.kalicode/quick-chat',
        kind: 'quick-chat',
        pinned: false,
        lastOpenedAt: Date.now(),
        defaultRuntime: runtimeOverride ?? activeRuntimeId,
        defaultModelProfileId: models[0]?.id || 'deepseek-flash',
        defaultPermissionMode: hostInfo?.defaultPermissionMode ?? 'bypassPermissions',
      };
      setWorkspaces((prev) => (prev.some((w) => w.id === mockQuick.id) ? prev : [mockQuick, ...prev]));
      await selectWorkspace(mockQuick, undefined, 'chat');
      if (runtimeOverride) setActiveRuntimeId(runtimeOverride);
      if (startBlank) handleNewChatDraft();
      return;
    }
    try {
      const { workspace } = await clientRef.current.openQuickChat();
      setWorkspaces((prev) => (prev.some((w) => w.id === workspace.id) ? prev : [workspace, ...prev]));
      await selectWorkspace(workspace, undefined, 'chat');
      if (runtimeOverride) setActiveRuntimeId(runtimeOverride);
      if (startBlank) handleNewChatDraft();
    } catch (e) {
      showToast(e instanceof Error ? e.message : '新建 Chat 失败');
    }
  };

  const handleOpenQuickCode = async (runtimeOverride?: string) => {
    platformBridge.haptic('light');
    const rt = runtimeOverride ?? 'claude-code';
    if (preview) {
      const id = `ws_qc_${Date.now()}`;
      const mockCode: WorkspaceRecord = {
        id,
        name: 'quick-demo',
        path: '/home/dev/workspace/quick-code/quick-demo',
        kind: 'code',
        pinned: false,
        lastOpenedAt: Date.now(),
        defaultRuntime: rt,
        defaultModelProfileId: models[0]?.id || 'deepseek-flash',
        defaultPermissionMode: hostInfo?.defaultPermissionMode ?? 'bypassPermissions',
      };
      setWorkspaces((prev) => [mockCode, ...prev]);
      await selectWorkspace(mockCode, undefined, 'code');
      setActiveRuntimeId(rt);
      handleNewChatDraft();
      return;
    }
    try {
      const { workspace } = await clientRef.current.createQuickCode(rt);
      setWorkspaces((prev) => [workspace, ...prev.filter((w) => w.id !== workspace.id)]);
      await selectWorkspace(workspace, undefined, 'code');
      setActiveRuntimeId(rt);
      handleNewChatDraft();
    } catch (e) {
      showToast(e instanceof Error ? e.message : '新建 Code 失败');
    }
  };

  const handleOpenSessionFromHome = async (sess: SessionRecord, workspacePool?: WorkspaceRecord[]) => {
    platformBridge.haptic('light');
    const wsList = workspacePool ?? workspaces;
    let ws = wsList.find((w) => w.id === sess.workspaceId);
    if (!ws && sess.workspaceId === 'ws_quick_chat' && !preview) {
      try {
        const res = await clientRef.current.openQuickChat();
        ws = res.workspace;
        setWorkspaces((prev) => (prev.some((w) => w.id === ws!.id) ? prev : [ws!, ...prev]));
      } catch {
        // ignore
      }
    }
    if (!ws) {
      showToast('目录已不存在');
      return;
    }
    setActiveWorkspaceId(ws.id);
    setActiveSessionKind(getSessionKind(sess, ws));
    setWsSegment('agent');
    setInputText('');
    setPendingAttachments([]);
    setPendingPermissions([]);
    setStreaming({ text: '', thinking: '' });
    platformBridge.saveLastWorkspaceId(ws.id);
    if (!preview) {
      const cli = clientRef.current;
      cli.sendWs({ type: 'subscribe_workspace', workspaceId: ws.id });
      void refreshGitStatus(ws.id);
      void cli.listSlashCommands(ws.id).then((r) => setSlashCommands(r.commands)).catch(() => {});
      const { sessions: list } = await cli.listSessions(ws.id);
      setSessions(list);
    }
    await openSession(sess);
  };

  const returnToSessionByIdRef = useRef<(sessionId: string, workspaceId?: string) => Promise<void>>(async () => {});
  returnToSessionByIdRef.current = async (sessionId: string, workspaceId?: string) => {
    if (!sessionId) return;
    setLightboxUrl(null);
    setQuickSheet(null);
    setManageTargetWs(null);
    setMultiSelectMode(false);
    setSelectedSessionIds([]);
    setConfirmBatchDelete(false);

    if (activeSessionIdRef.current === sessionId && (!workspaceId || activeWorkspaceIdRef.current === workspaceId)) {
      setWsSegment('agent');
      if (!preview) {
        try {
          const { events: delta } = await clientRef.current.getSessionEvents(sessionId, lastSeqRef.current);
          if (delta.length > 0) {
            setEvents((prev) => {
              const seen = new Set(prev.map((e) => e.seq));
              const merged = [...prev, ...delta.filter((e) => !seen.has(e.seq))];
              return merged;
            });
            const maxSeq = delta[delta.length - 1].seq;
            lastSeqRef.current = maxSeq;
            platformBridge.saveSessionLastSeq(sessionId, maxSeq);
          }
        } catch {
          // ignore
        }
      }
      return;
    }

    let wsPool = workspaces;
    let targetSess =
      sessions.find((s) => s.id === sessionId) ??
      allSessions.find((s) => s.id === sessionId) ??
      null;

    if ((!targetSess || !wsPool.some((w) => w.id === targetSess!.workspaceId)) && !preview) {
      try {
        const [wsRes, sRes] = await Promise.all([
          clientRef.current.listWorkspaces(),
          clientRef.current.listSessions(),
        ]);
        wsPool = wsRes.workspaces;
        setWorkspaces(wsRes.workspaces);
        setAllSessions(sRes.sessions);
        targetSess = sRes.sessions.find((s) => s.id === sessionId) ?? null;
      } catch {
        // ignore
      }
    }

    if (targetSess) {
      await handleOpenSessionFromHome(targetSess, wsPool);
    }
  };

  useEffect(() => {
    const off = platformBridge.onOpenSession(({ sessionId, workspaceId }) => {
      void returnToSessionByIdRef.current(sessionId, workspaceId);
    });
    return off;
  }, []);

  const toggleSelectSession = (id: string) => {
    platformBridge.haptic('light');
    setSelectedSessionIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const exitMultiSelect = () => {
    setMultiSelectMode(false);
    setSelectedSessionIds([]);
    setConfirmBatchDelete(false);
  };

  const handleBatchAction = async (action: 'delete' | 'pin' | 'unpin' | 'share') => {
    if (selectedSessionIds.length === 0) return;
    if (action === 'share') {
      if (preview) {
        setShareTarget({
          sessionId: selectedSessionIds[0],
          title: `合并导出 ${selectedSessionIds.length} 个会话`,
          batchMarkdown: `# 合并导出 (${selectedSessionIds.length})\n`,
          batchFilename: 'kalicode_preview.md',
          batchCount: selectedSessionIds.length,
        });
        setQuickSheet('share');
        return;
      }
      try {
        const res = await clientRef.current.batchSessions({ action: 'export', sessionIds: selectedSessionIds });
        setShareTarget({
          sessionId: selectedSessionIds[0],
          title: `合并导出 ${res.count} 个会话`,
          batchMarkdown: res.markdown ?? '',
          batchFilename: res.filename,
          batchCount: res.count,
        });
        setQuickSheet('share');
      } catch (e) {
        showToast(e instanceof Error ? e.message : '合并导出失败');
      }
      return;
    }

    if (preview) {
      const targetSet = new Set(selectedSessionIds);
      if (action === 'delete') {
        setAllSessions((prev) => prev.filter((s) => !targetSet.has(s.id)));
        setSessions((prev) => prev.filter((s) => !targetSet.has(s.id)));
        showToast(`已删除 ${selectedSessionIds.length} 个会话`);
      } else {
        const nextPin = action === 'pin';
        setAllSessions((prev) => prev.map((s) => (targetSet.has(s.id) ? { ...s, pinned: nextPin } : s)));
        showToast(nextPin ? `已置顶 ${selectedSessionIds.length} 个会话` : `已取消置顶`);
      }
      exitMultiSelect();
      return;
    }

    try {
      const res = await clientRef.current.batchSessions({ action, sessionIds: selectedSessionIds });
      if (action === 'delete') {
        const deletedSet = new Set(selectedSessionIds);
        setAllSessions((prev) => prev.filter((s) => !deletedSet.has(s.id)));
        setSessions((prev) => prev.filter((s) => !deletedSet.has(s.id)));
        showToast(`已删除 ${res.count} 个会话`);
        exitMultiSelect();
      } else {
        const updatedMap = new Map((res.sessions ?? []).map((s) => [s.id, s]));
        setAllSessions((prev) => prev.map((s) => updatedMap.get(s.id) ?? s));
        setSessions((prev) => prev.map((s) => updatedMap.get(s.id) ?? s));
        showToast(action === 'pin' ? `已置顶 ${res.count} 个会话` : `已取消置顶 ${res.count} 个会话`);
        exitMultiSelect();
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : '批量操作失败');
    }
  };

  const handleRespondPermission = async (
    request: PendingPermissionRequest,
    behavior: 'allow' | 'deny',
    alwaysAllowTool = false
  ) => {
    setPendingPermissions((prev) => prev.filter((p) => p.requestId !== request.requestId));
    if (preview) return;
    try {
      await clientRef.current.respondPermission(request.sessionId, request.requestId, {
        behavior,
        alwaysAllowTool,
      });
    } catch (e) {
      showToast(e instanceof Error ? e.message : '权限响应失败');
    }
  };

  const handleDeleteSession = async (id: string) => {
    if (!preview) await clientRef.current.deleteSession(id);
    setSessions((prev) => prev.filter((s) => s.id !== id));
    setAllSessions((prev) => prev.filter((s) => s.id !== id));
    if (activeSessionId === id) {
      setActiveSessionId(null);
      setEvents([]);
      lastSeqRef.current = 0;
    }
  };

  const handleSlashSelect = (cmd: SlashCommandInfo) => {
    platformBridge.haptic('light');
    if (cmd.name === '/model' || cmd.name === '/mode' || cmd.name === '/effort') {
      setInputText('');
      setQuickSheet('model');
      return;
    }
    if (cmd.name === '/clear') {
      handleNewChatDraft();
      showToast('已开启新对话');
      return;
    }
    if (cmd.name === '/stop') {
      setInputText('');
      void handleAbort();
      return;
    }
    if (cmd.argsHint) setInputText(`${cmd.name} `);
    else {
      setInputText('');
      void handleSend(cmd.name);
    }
  };

  const handleSend = async (overridePrompt?: string) => {
    const prompt = (overridePrompt ?? inputText).trim();
    if (!prompt && pendingAttachments.length === 0) return;
    if (!activeWorkspace) return;

    if (prompt === '/model' || prompt === '/mode' || prompt === '/effort') {
      setInputText('');
      setQuickSheet('model');
      return;
    }
    if (prompt === '/clear') {
      handleNewChatDraft();
      showToast('已开启新对话');
      return;
    }
    if (prompt === '/stop') {
      setInputText('');
      void handleAbort();
      return;
    }

    platformBridge.haptic('medium');
    nearBottomRef.current = true;

    if (preview) {
      const nextSeq = (events[events.length - 1]?.seq ?? 0) + 1;
      setInputText('');
      setPendingAttachments([]);
      setEvents((prev) => [
        ...prev,
        { seq: nextSeq, sessionId: 'sess_demo', timestamp: Date.now(), type: 'turn_start', data: { prompt } },
        {
          seq: nextSeq + 1,
          sessionId: 'sess_demo',
          timestamp: Date.now(),
          type: 'assistant_text',
          data: { text: `已收到指令（${activeModel?.name} · ${EFFORT_LABELS[activeEffort].label}质量）：${prompt}` },
        },
        { seq: nextSeq + 2, sessionId: 'sess_demo', timestamp: Date.now(), type: 'turn_done', data: { durationMs: 1200 } },
      ]);
      return;
    }

    let targetSessionId = activeSessionIdRef.current ?? activeSessionId;
    if (!targetSessionId) {
      try {
        const { session } = await clientRef.current.createSession({
          workspaceId: activeWorkspace.id,
          kind: activeSessionKind,
          runtimeId: activeRuntimeId,
          modelProfileId: activeModelId,
          effortLevel: activeEffort,
          permissionMode: activeMode,
        });
        setSessions((prev) => [session, ...prev]);
        setAllSessions((prev) => [session, ...prev.filter((s) => s.id !== session.id)]);
        targetSessionId = session.id;
        setActiveSessionId(session.id);
        activeSessionIdRef.current = session.id;
        lastSeqRef.current = 0;
        clientRef.current.sendWs({ type: 'subscribe_session', sessionId: session.id, lastSeq: 0 });
      } catch (e) {
        showToast(e instanceof Error ? e.message : '创建会话失败');
        return;
      }
    }

    const restoreText = overridePrompt !== undefined ? prompt : inputText;
    const prevPending = pendingAttachments;
    const attachments = pendingAttachments.map((p) => p.att);
    setInputText('');
    setPendingAttachments([]);
    setStreaming({ text: '', thinking: '' });

    try {
      const res = await clientRef.current.sendMessage(targetSessionId, {
        prompt,
        modelProfileId: activeModelId,
        effortLevel: activeEffort,
        permissionMode: activeMode,
        attachments: attachments.length ? attachments : undefined,
        clientPrefs: prefs,
      });
      if (res.modelProfileId) setActiveModelId(res.modelProfileId);
      if (res.effortLevel) setActiveEffort(res.effortLevel);
      if (res.permissionMode) setActiveMode(res.permissionMode);
    } catch (e) {
      setInputText(restoreText);
      setPendingAttachments(prevPending);
      showToast(e instanceof Error ? e.message : '发送失败，已保留输入内容');
    }
  };

  const handleAbort = async () => {
    if (!activeSessionId || preview) return;
    platformBridge.haptic('heavy');
    await clientRef.current.abortSession(activeSessionId);
    showToast('已停止当前任务');
  };

  // Optional demo voice ribbon state via query param (?preview=1&voice=recording|cancel|calibrating)
  const demoVoiceState = useMemo(() => {
    if (!preview) return undefined;
    const v = new URLSearchParams(window.location.search).get('voice');
    if (v === 'recording') {
      return {
        phase: 'recording' as const,
        cancelZone: false,
        partialText: '把首页的、把首页那个登录按钮颜色稍微调亮一点',
      };
    }
    if (v === 'cancel') {
      return {
        phase: 'recording' as const,
        cancelZone: true,
        partialText: '嗯那个我想改一下...',
      };
    }
    if (v === 'calibrating') {
      return {
        phase: 'calibrating' as const,
        partialText: '把首页的、把首页那个登录按钮，不对，还是改注册按钮吧',
      };
    }
    if (v === 'undo') {
      return {
        phase: 'idle' as const,
        hasUndo: true,
      };
    }
    return undefined;
  }, [preview]);

  const webTargets = targets.filter((t) => t.kind === 'web-server' && t.port);
  const cliCount = processes.filter((p) => p.kind === 'claude-cli').length;
  const isRunning = activeSession?.status === 'running';

  const filteredWorkspaces = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    const codeOnly = workspaces.filter((w) => w.kind !== 'quick-chat');
    const list = q
      ? codeOnly.filter((w) => w.name.toLowerCase().includes(q) || w.path.toLowerCase().includes(q))
      : codeOnly;
    return [...list].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0);
    });
  }, [workspaces, projectSearch]);

  const handleTogglePinWorkspace = async (ws: WorkspaceRecord) => {
    const nextPinned = !ws.pinned;
    if (preview) {
      setWorkspaces((prev) => prev.map((w) => (w.id === ws.id ? { ...w, pinned: nextPinned } : w)));
    } else {
      const { workspace: updated } = await clientRef.current.updateWorkspace(ws.id, { pinned: nextPinned });
      setWorkspaces((prev) => prev.map((w) => (w.id === ws.id ? updated : w)));
    }
    showToast(nextPinned ? '已置顶项目' : '已取消置顶');
  };

  const handleRenameWorkspace = async (ws: WorkspaceRecord, newName: string, renameDir: boolean) => {
    if (preview) {
      setWorkspaces((prev) => prev.map((w) => (w.id === ws.id ? { ...w, name: newName } : w)));
      showToast('已重命名项目');
      return;
    }
    const { workspace: updated, oldId } = await clientRef.current.renameWorkspace(ws.id, {
      name: newName,
      renameDir,
    });
    setWorkspaces((prev) => prev.map((w) => (w.id === oldId ? updated : w)));
    if (oldId !== updated.id) {
      setSessions((prev) => prev.map((s) => (s.workspaceId === oldId ? { ...s, workspaceId: updated.id } : s)));
      setAllSessions((prev) => prev.map((s) => (s.workspaceId === oldId ? { ...s, workspaceId: updated.id } : s)));
    }
    if (activeWorkspaceId === oldId) {
      setActiveWorkspaceId(updated.id);
      platformBridge.saveLastWorkspaceId(updated.id);
    }
    showToast(renameDir ? '已重命名项目及磁盘目录' : '已重命名项目');
  };

  const handleDeleteWorkspace = async (ws: WorkspaceRecord, deleteFiles: boolean) => {
    if (!preview) {
      const res = await clientRef.current.deleteWorkspace(ws.id, deleteFiles);
      if (res.policy) setPolicy(res.policy);
    }
    setWorkspaces((prev) => prev.filter((w) => w.id !== ws.id));
    if (activeWorkspaceId === ws.id) {
      setActiveWorkspaceId(null);
      setActiveSessionId(null);
      setSessions([]);
      setEvents([]);
      setWsSegment('agent');
    }
    setAllSessions((prev) => prev.filter((s) => s.workspaceId !== ws.id));
    if (platformBridge.loadLastWorkspaceId() === ws.id) {
      platformBridge.saveLastWorkspaceId(null);
    }
    showToast(deleteFiles ? '已彻底删除项目' : '已从列表移出（保留本地文件）');
  };

  const workspaceMap = useMemo(() => {
    const m = new Map<string, WorkspaceRecord>();
    for (const w of workspaces) m.set(w.id, w);
    return m;
  }, [workspaces]);

  const filteredSessions = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    const list = allSessions.filter((s) => {
      if (s.lastSeq === 0 && s.status !== 'running') return false;
      const ws = workspaceMap.get(s.workspaceId);
      const isChat = getSessionKind(s, ws) === 'chat';
      if (sessionFilter === 'chat' && !isChat) return false;
      if (sessionFilter === 'code' && isChat) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        (ws?.name.toLowerCase().includes(q) ?? false) ||
        (ws?.path.toLowerCase().includes(q) ?? false) ||
        (isChat && 'chat'.includes(q))
      );
    });
    return [...list].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
  }, [allSessions, workspaceMap, sessionFilter, projectSearch]);

  const formatRelTime = (ts: number) => {
    const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
    if (diffMin < 1) return '刚刚';
    if (diffMin < 60) return `${diffMin} 分钟前`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr} 小时前`;
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 7) return `${diffDay} 天前`;
    return new Date(ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
  };

  const shortModelLabel = (activeModel?.name ?? activeModelId)
    .replace(/^DeepSeek-/i, '')
    .replace(/^DeepSeek\s+/i, '');

  return (
    <div className="h-full w-full flex flex-col bg-[var(--bg)] text-[var(--fg)] overflow-hidden relative">
      {/* Global Non-Intrusive Toast */}
      {banner && (
        <div className="fixed top-3 left-0 right-0 z-50 flex justify-center pointer-events-none px-4">
          <div className="px-3.5 py-2 rounded-full bg-[var(--surface-2)] border border-[var(--line-strong)] text-xs text-[var(--fg)] anim-enter">
            {banner}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* LEVEL 1: NATIVE 3-TAB HOME (项目 / 运行中 / 设置)                     */}
      {/* ===================================================================== */}
      {!activeWorkspace ? (
        <>
          <div className="flex-1 min-h-0 overflow-hidden">
            {homeTab === 'projects' && (
              <div className="h-full overflow-y-auto no-scrollbar px-4 pt-3 pb-28 max-w-2xl mx-auto space-y-4">
                {/* Large Native Editorial Header */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <h1 className="text-[26px] font-bold tracking-tight text-[var(--fg)]">
                      {multiSelectMode ? `已选 ${selectedSessionIds.length} 项` : '会话'}
                    </h1>
                    {!multiSelectMode && (
                      <span
                        title={wsConnected ? '已连接宿主' : '重连中'}
                        className={`w-2 h-2 rounded-full ${wsConnected ? 'bg-[var(--live)]' : 'bg-[var(--warn)]'}`}
                      />
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {sessionFilter !== 'workspaces' && filteredSessions.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          platformBridge.haptic('light');
                          if (multiSelectMode) exitMultiSelect();
                          else setMultiSelectMode(true);
                        }}
                        className={`h-9 px-3 rounded-full text-xs font-medium cursor-pointer pressable ${
                          multiSelectMode
                            ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                            : 'bg-[var(--surface-1)] border border-[var(--line)] text-[var(--fg-muted)]'
                        }`}
                      >
                        {multiSelectMode ? '完成' : '多选'}
                      </button>
                    )}
                    {!multiSelectMode && (
                      <button
                        type="button"
                        onClick={() => {
                          platformBridge.haptic('light');
                          if (sessionFilter === 'workspaces') {
                            setPendingWorkspaceKind('code');
                            setQuickSheet('workspace');
                          } else {
                            setNewSessionPickerKind(sessionFilter === 'code' ? 'code' : 'chat');
                            setQuickSheet('new-session');
                          }
                        }}
                        aria-label="新建会话"
                        className="w-9 h-9 rounded-full bg-[var(--cta-bg)] text-[var(--cta-fg)] flex items-center justify-center cursor-pointer pressable"
                      >
                        <Plus className="w-5 h-5" />
                      </button>
                    )}
                  </div>
                </div>

                {bootError && (
                  <div className="w-full px-3.5 py-2.5 rounded-xl bg-[var(--danger-soft)] flex items-center justify-between gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        setHomeTab('settings');
                        setSettingsSubpage('hosts');
                      }}
                      className="text-left text-[var(--danger)] min-w-0 flex-1 truncate cursor-pointer"
                    >
                      连接异常：{bootError}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        platformBridge.haptic('light');
                        setRetryNonce((n) => n + 1);
                      }}
                      className="px-2.5 py-1 rounded-lg bg-[var(--cta-bg)] text-[var(--cta-fg)] font-medium shrink-0 cursor-pointer pressable"
                    >
                      重试连接
                    </button>
                  </div>
                )}

                {/* Native Search & Filter Controls (Hidden while multi-selecting) */}
                {!multiSelectMode && (
                  <>
                    <div className="flex items-center gap-2 px-3.5 h-10 rounded-xl bg-[var(--surface-1)] border border-[var(--line)]">
                      <Search className="w-4 h-4 text-[var(--fg-faint)] shrink-0" />
                      <input
                        value={projectSearch}
                        onChange={(e) => setProjectSearch(e.target.value)}
                        placeholder={sessionFilter === 'workspaces' ? '搜索工作区...' : '搜索会话或目录...'}
                        className="flex-1 min-w-0 bg-transparent text-[13px] text-[var(--fg)] placeholder-[var(--fg-faint)] focus:outline-none"
                      />
                    </div>

                    <div className="grid grid-cols-4 gap-1 p-1 rounded-xl bg-[var(--surface-1)] border border-[var(--line)]">
                      {(
                        [
                          ['all', '全部'],
                          ['chat', 'Chat'],
                          ['code', 'Code'],
                          ['workspaces', '工作区'],
                        ] as const
                      ).map(([k, label]) => (
                        <button
                          key={k}
                          type="button"
                          onClick={() => {
                            platformBridge.haptic('light');
                            if (k === 'workspaces') exitMultiSelect();
                            setSessionFilter(k);
                          }}
                          className={`py-1.5 rounded-lg text-xs font-medium cursor-pointer transition ${
                            sessionFilter === k ? 'bg-[var(--surface-3)] text-[var(--fg)]' : 'text-[var(--fg-muted)]'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </>
                )}

                {/* Quick New Chat & New Code Dual Action Strip (Fully Aligned) */}
                {sessionFilter !== 'workspaces' && !multiSelectMode && !projectSearch.trim() && (
                  <div className="grid grid-cols-2 gap-2.5 anim-enter">
                    <button
                      type="button"
                      onClick={() => void handleOpenQuickChat(true)}
                      className="px-3.5 py-3 rounded-2xl bg-[var(--surface-1)] border border-[var(--line)] hover:border-[var(--accent-line)] flex items-center gap-2.5 text-left transition cursor-pointer pressable"
                    >
                      <div className="w-8 h-8 rounded-xl bg-[var(--accent-soft)] flex items-center justify-center shrink-0">
                        <Sparkles className="w-4 h-4 text-[var(--accent)]" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-semibold text-[var(--fg)] tracking-tight truncate">新建 Chat</div>
                        <div className="text-[10.5px] font-mono text-[var(--fg-muted)] truncate">quick-chat</div>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleOpenQuickCode()}
                      className="px-3.5 py-3 rounded-2xl bg-[var(--surface-1)] border border-[var(--line)] hover:border-[var(--accent-line)] flex items-center gap-2.5 text-left transition cursor-pointer pressable"
                    >
                      <div className="w-8 h-8 rounded-xl bg-[var(--surface-2)] flex items-center justify-center shrink-0">
                        <FolderGit2 className="w-4 h-4 text-[var(--fg)]" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-semibold text-[var(--fg)] tracking-tight truncate">新建 Code</div>
                        <div className="text-[10.5px] font-mono text-[var(--fg-muted)] truncate">独立目录</div>
                      </div>
                    </button>
                  </div>
                )}

                {/* SESSION FEED (全部 / Chat / Code) */}
                {sessionFilter !== 'workspaces' ? (
                  <section className="space-y-2">
                    <div className="px-1 flex items-center justify-between text-xs text-[var(--fg-muted)]">
                      <span className="font-medium">
                        {projectSearch.trim()
                          ? '搜索结果'
                          : sessionFilter === 'chat'
                          ? 'Chat 会话'
                          : sessionFilter === 'code'
                          ? 'Code 会话'
                          : '全部会话'}
                      </span>
                      <span>{filteredSessions.length} 条</span>
                    </div>

                    {filteredSessions.length === 0 ? (
                      <div className="grouped-list px-4 py-10 text-center">
                        <div className="text-sm font-medium text-[var(--fg-muted)]">暂无会话</div>
                      </div>
                    ) : (
                      <div className="grouped-list">
                        {filteredSessions.map((sess) => {
                          const ws = workspaceMap.get(sess.workspaceId);
                          const isChat = getSessionKind(sess, ws) === 'chat';
                          const dirPath = formatShortPath(
                            ws?.path ?? (sess.workspaceId === 'ws_quick_chat' ? '/home/dev/.kalicode/quick-chat' : '')
                          );
                          const selected = selectedSessionIds.includes(sess.id);
                          const running = sess.status === 'running';
                          return (
                            <div
                              key={sess.id}
                              onPointerDown={() => {
                                if (multiSelectMode) return;
                                longPressTimerRef.current = window.setTimeout(() => {
                                  platformBridge.haptic('medium');
                                  setMultiSelectMode(true);
                                  setSelectedSessionIds([sess.id]);
                                }, 480);
                              }}
                              onPointerUp={() => {
                                if (longPressTimerRef.current) {
                                  clearTimeout(longPressTimerRef.current);
                                  longPressTimerRef.current = null;
                                }
                              }}
                              onPointerCancel={() => {
                                if (longPressTimerRef.current) {
                                  clearTimeout(longPressTimerRef.current);
                                  longPressTimerRef.current = null;
                                }
                              }}
                              className={`grouped-row grouped-row-icon flex items-center ${
                                selected ? 'bg-[var(--accent-soft)]' : ''
                              }`}
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  if (multiSelectMode) toggleSelectSession(sess.id);
                                  else void handleOpenSessionFromHome(sess);
                                }}
                                className="flex-1 min-w-0 px-4 py-3.5 flex items-center gap-3 text-left hover:bg-[var(--surface-2)] transition cursor-pointer"
                              >
                                {multiSelectMode ? (
                                  <div
                                    className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 ${
                                      selected
                                        ? 'bg-[var(--accent)] border-[var(--accent)] text-white'
                                        : 'border-[var(--line-strong)] bg-[var(--surface-2)]'
                                    }`}
                                  >
                                    {selected && <Check className="w-3.5 h-3.5" strokeWidth={2.8} />}
                                  </div>
                                ) : (
                                  <div className="w-9 h-9 rounded-xl bg-[var(--surface-2)] flex items-center justify-center shrink-0 relative">
                                    {isChat ? (
                                      <Sparkles className="w-4 h-4 text-[var(--accent)]" />
                                    ) : (
                                      <FolderGit2 className="w-4 h-4 text-[var(--fg-muted)]" />
                                    )}
                                    {running && (
                                      <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-[var(--live)] border-2 border-[var(--surface-1)]" />
                                    )}
                                  </div>
                                )}

                                <div className="min-w-0 flex-1">
                                  <div className="text-[14px] font-medium text-[var(--fg)] truncate flex items-center gap-1.5">
                                    <span className="truncate">{sess.title}</span>
                                    {sess.pinned && <Pin className="w-3 h-3 text-[var(--accent)] shrink-0" />}
                                  </div>
                                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--fg-muted)] mt-1 min-w-0">
                                    <span
                                      className={`px-1.5 py-0.5 rounded font-medium shrink-0 ${
                                        isChat
                                          ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                                          : 'bg-[var(--surface-2)] text-[var(--fg-muted)]'
                                      }`}
                                    >
                                      {isChat ? 'Chat' : 'Code'}
                                    </span>
                                    <span className="px-1.5 py-0.5 rounded bg-[var(--surface-2)] text-[var(--fg-muted)] font-mono text-[10px] shrink-0">
                                      {runtimeShortLabel(sess.runtimeId)}
                                    </span>
                                    {dirPath && <span className="font-mono truncate min-w-0">{dirPath}</span>}
                                    <span className="shrink-0 tabular-nums">· {formatRelTime(sess.updatedAt)}</span>
                                  </div>
                                </div>
                              </button>

                              {!multiSelectMode && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    platformBridge.haptic('light');
                                    setShareTarget({ sessionId: sess.id, title: sess.title });
                                    setQuickSheet('share');
                                  }}
                                  aria-label={`分享 ${sess.title}`}
                                  className="w-11 h-14 flex items-center justify-center text-[var(--fg-faint)] hover:text-[var(--fg)] hover:bg-[var(--surface-2)] transition shrink-0 cursor-pointer"
                                >
                                  <Share2 className="w-4 h-4" />
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                ) : (
                  /* WORKSPACE MANAGEMENT VIEW (Code Workspaces) */
                  <section className="space-y-2">
                    <div className="px-1 flex items-center justify-between text-xs text-[var(--fg-muted)]">
                      <span className="font-medium">Code 工作区目录</span>
                      <button
                        type="button"
                        onClick={() => setQuickSheet('workspace')}
                        className="text-[var(--accent)] font-medium cursor-pointer"
                      >
                        + 新建 / 导入
                      </button>
                    </div>
                    {filteredWorkspaces.length === 0 ? (
                      <div className="grouped-list px-4 py-10 text-center">
                        <div className="text-sm font-medium text-[var(--fg-muted)]">暂无工作区</div>
                      </div>
                    ) : (
                      <div className="grouped-list">
                        {filteredWorkspaces.map((ws) => (
                          <div key={ws.id} className="grouped-row grouped-row-icon flex items-center">
                            <button
                              type="button"
                              onClick={() => {
                                platformBridge.haptic('light');
                                void selectWorkspace(ws);
                              }}
                              className="flex-1 min-w-0 px-4 py-3.5 flex items-center gap-3 text-left hover:bg-[var(--surface-2)] transition cursor-pointer pressable"
                            >
                              <div className="w-8 h-8 rounded-lg bg-[var(--surface-2)] flex items-center justify-center shrink-0 relative">
                                <Folder className="w-4 h-4 text-[var(--fg-muted)]" />
                                {ws.runningSessionId && (
                                  <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-[var(--live)]" />
                                )}
                              </div>
                              <div className="min-w-0 flex-1">
                                <div className="text-[15px] font-medium text-[var(--fg)] truncate flex items-center gap-1.5">
                                  <span className="truncate">{ws.name}</span>
                                  {ws.pinned && <Pin className="w-3 h-3 text-[var(--accent)] shrink-0" />}
                                </div>
                                <div className="flex items-center gap-2 text-xs text-[var(--fg-muted)] mt-0.5">
                                  {ws.gitBranch ? (
                                    <span className="inline-flex items-center gap-1 font-mono">
                                      <GitBranch className="w-3 h-3" />
                                      {ws.gitBranch}
                                    </span>
                                  ) : (
                                    <span className="truncate font-mono">{ws.path}</span>
                                  )}
                                  {!!ws.dirtyCount && (
                                    <span className="text-[var(--warn)]">{ws.dirtyCount} 处改动</span>
                                  )}
                                </div>
                              </div>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                platformBridge.haptic('light');
                                setManageTargetWs(ws);
                              }}
                              aria-label={`管理 ${ws.name}`}
                              className="w-11 h-14 flex items-center justify-center text-[var(--fg-faint)] hover:text-[var(--fg)] hover:bg-[var(--surface-2)] transition shrink-0 cursor-pointer"
                            >
                              <MoreHorizontal className="w-4 h-4" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                )}
              </div>
            )}

            {homeTab === 'activity' && (
              <ActivityView
                processes={processes}
                targets={targets}
                asrStatus={asrStatus}
                onRefresh={() => void refreshRuntimeState()}
                onKillProcess={async (id) => {
                  platformBridge.haptic('medium');
                  if (preview) {
                    setProcesses((prev) => prev.filter((p) => p.id !== id));
                  } else {
                    const res = await clientRef.current.killProcess(id);
                    setProcesses(res.processes);
                  }
                  showToast('已停止进程');
                }}
                onSleepAll={async () => {
                  platformBridge.haptic('light');
                  if (preview) {
                    setProcesses([]);
                  } else {
                    const res = await clientRef.current.sleepAllProcesses();
                    setProcesses(res.processes);
                  }
                  showToast('已休眠全部空闲进程');
                }}
                onKillAll={async () => {
                  platformBridge.haptic('heavy');
                  if (preview) {
                    setProcesses([]);
                  } else {
                    const res = await clientRef.current.killAllProcesses(true);
                    setProcesses(res.processes);
                  }
                  showToast('已终止全部后台进程');
                }}
                onWarmupAsr={async () => {
                  if (!preview) {
                    const r = await clientRef.current.warmupVoice();
                    setAsrStatus(r.status);
                  }
                  showToast('本地语音模型已预热');
                }}
                onUnloadAsr={async () => {
                  if (!preview) {
                    const r = await clientRef.current.unloadVoice(true);
                    setAsrStatus(r.status);
                  } else if (asrStatus) {
                    setAsrStatus({ ...asrStatus, running: false, loaded: false, rssMb: 0 });
                  }
                  showToast('已停止离线引擎并释放内存');
                }}
              />
            )}

            {homeTab === 'settings' && (
              <NativeSettingsView
                subpage={settingsSubpage}
                onChangeSubpage={setSettingsSubpage}
                client={clientRef.current}
                hosts={hosts}
                activeHostId={activeHostId}
                hostInfo={hostInfo}
                models={models}
                policy={policy}
                asrStatus={asrStatus}
                prefs={prefs}
                onUpdatePrefs={(p) => {
                  setPrefs(p);
                  platformBridge.savePreferences(p);
                }}
                onModelsUpdated={(m) => {
                  setModels(m);
                  if (m.length > 0 && !m.some((x) => x.id === activeModelId)) {
                    setActiveModelId(m[0].id);
                    setActiveEffort(m[0].defaultEffort ?? 'high');
                  }
                }}
                onSwitchHost={(id) => {
                  setActiveHostId(id);
                  platformBridge.setActiveHostId(id);
                }}
                onAddHost={(h) => {
                  const next = [...hosts, h];
                  setHosts(next);
                  platformBridge.saveHosts(next);
                }}
                onRefreshHost={() => void refreshHostInfo()}
                onRefreshAsr={() => void refreshRuntimeState()}
                onPolicyUpdated={setPolicy}
                onPruneEmptySessions={async () => {
                  if (!preview) await clientRef.current.pruneEmptySessions();
                }}
                onToast={showToast}
              />
            )}
          </div>

          {/* NATIVE BOTTOM BAR (Switches cleanly to Batch Action Bar in multi-select mode) */}
          {multiSelectMode && homeTab === 'projects' ? (
            <div className="min-h-[60px] bg-[var(--surface-1)] border-t border-[var(--line-strong)] shrink-0 px-3 py-2 flex items-center anim-enter">
              <div className="max-w-2xl mx-auto w-full">
                {confirmBatchDelete ? (
                  <div className="flex items-center justify-between gap-2 px-1">
                    <span className="text-xs text-[var(--danger)] font-medium">
                      删除选中的 {selectedSessionIds.length} 个会话？
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setConfirmBatchDelete(false)}
                        className="px-3.5 py-2 rounded-xl bg-[var(--surface-2)] text-xs text-[var(--fg)] cursor-pointer"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleBatchAction('delete')}
                        className="px-3.5 py-2 rounded-xl bg-[var(--danger)] text-white text-xs font-semibold cursor-pointer"
                      >
                        删除
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        const allIds = filteredSessions.map((s) => s.id);
                        setSelectedSessionIds(
                          selectedSessionIds.length === allIds.length ? [] : allIds
                        );
                      }}
                      className="px-3 py-2 rounded-xl bg-[var(--surface-2)] text-xs text-[var(--fg)] font-medium cursor-pointer"
                    >
                      {selectedSessionIds.length === filteredSessions.length && filteredSessions.length > 0
                        ? '全不选'
                        : '全选'}
                    </button>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={selectedSessionIds.length === 0}
                        onClick={() => void handleBatchAction('pin')}
                        className="px-3 py-2 rounded-xl bg-[var(--surface-2)] text-xs text-[var(--fg)] inline-flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                      >
                        <Pin className="w-3.5 h-3.5" />
                        <span>置顶</span>
                      </button>
                      <button
                        type="button"
                        disabled={selectedSessionIds.length === 0}
                        onClick={() => void handleBatchAction('share')}
                        className="px-3 py-2 rounded-xl bg-[var(--accent-soft)] text-xs text-[var(--accent)] font-medium inline-flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                      >
                        <Share2 className="w-3.5 h-3.5" />
                        <span>分享</span>
                      </button>
                      <button
                        type="button"
                        disabled={selectedSessionIds.length === 0}
                        onClick={() => setConfirmBatchDelete(true)}
                        className="px-3 py-2 rounded-xl bg-[var(--danger-soft)] text-xs text-[var(--danger)] font-medium inline-flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>删除</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <nav className="h-[60px] bg-[var(--bg)] border-t border-[var(--line)] shrink-0">
              <div className="max-w-2xl mx-auto h-full grid grid-cols-3">
                {(
                  [
                    { id: 'projects' as const, label: '会话', icon: MessageSquare },
                    { id: 'activity' as const, label: '运行中', icon: Activity, badge: cliCount + webTargets.length },
                    { id: 'settings' as const, label: '设置', icon: Settings },
                  ] as const
                ).map((t) => {
                  const Icon = t.icon;
                  const active = homeTab === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => {
                        platformBridge.haptic('light');
                        if (t.id === 'activity') void refreshRuntimeState();
                        setSettingsSubpage(null);
                        setHomeTab(t.id);
                      }}
                      className={`flex flex-col items-center justify-center gap-1 cursor-pointer transition ${
                        active ? 'text-[var(--fg)]' : 'text-[var(--fg-faint)]'
                      }`}
                    >
                      <div className="relative">
                        <Icon className="w-5 h-5" strokeWidth={active ? 2.2 : 1.8} />
                        {'badge' in t && t.badge > 0 && (
                          <span className="absolute -top-1 -right-2 min-w-[15px] h-[15px] px-1 rounded-full bg-[var(--accent)] text-white text-[10px] font-semibold flex items-center justify-center">
                            {t.badge}
                          </span>
                        )}
                      </div>
                      <span className="text-[11px] font-medium">{t.label}</span>
                    </button>
                  );
                })}
              </div>
            </nav>
          )}
        </>
      ) : (
        /* ===================================================================== */
        /* LEVEL 2: FOCUSED WORKSPACE (对话 / 代码 / 运行)                       */
        /* ===================================================================== */
        <>
          {/* Glass 48px Header (OnePlus 7 Pro 90Hz) */}
          <header className="glass-bar px-2.5 h-12 flex items-center justify-between gap-2 shrink-0 max-w-2xl w-full mx-auto">
            <button
              type="button"
              onClick={leaveWorkspace}
              className="h-9 px-2 rounded-xl flex items-center gap-0.5 text-[14px] font-medium text-[var(--fg)] hover:bg-[var(--surface-1)] cursor-pointer shrink-0 pressable"
            >
              <ChevronLeft className="w-4 h-4 text-[var(--fg-muted)]" />
              <span>返回</span>
            </button>

            <button
              type="button"
              onClick={() => {
                platformBridge.haptic('light');
                setQuickSheet('model');
              }}
              className="min-w-0 flex-1 px-2 py-1 rounded-xl hover:bg-[var(--surface-1)] transition text-center cursor-pointer pressable"
            >
              <div className="text-[13.5px] font-semibold tracking-tight text-[var(--fg)] flex items-center justify-center gap-1.5 leading-tight">
                <span className="truncate">
                  {activeSessionKind === 'chat' ? 'Chat' : activeWorkspace.name}
                </span>
                <span className="text-[10.5px] font-medium px-1.5 py-0.5 rounded bg-[var(--surface-2)] text-[var(--fg-muted)] shrink-0">
                  {activeRuntimeId === 'codex' || activeRuntimeId === 'agy'
                    ? runtimeShortLabel(activeRuntimeId)
                    : shortModelLabel}
                </span>
                <ChevronDown className="w-3 h-3 text-[var(--fg-faint)] shrink-0" />
              </div>
              <div className="text-[10.5px] font-mono text-[var(--fg-muted)] truncate leading-tight mt-0.5">
                {formatShortPath(activeWorkspace.path)}
              </div>
            </button>

            <div className="flex items-center gap-0.5 shrink-0">
              {activeSessionId && turns.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    platformBridge.haptic('light');
                    setShareTarget({
                      sessionId: activeSessionId,
                      title: activeSession?.title || activeWorkspace.name,
                    });
                    setQuickSheet('share');
                  }}
                  aria-label="分享会话"
                  className="w-9 h-9 rounded-lg flex items-center justify-center text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-1)] cursor-pointer pressable"
                >
                  <Share2 className="w-4 h-4" />
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  platformBridge.haptic('light');
                  setQuickSheet('history');
                }}
                aria-label="历史对话"
                className="w-9 h-9 rounded-lg flex items-center justify-center text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-1)] cursor-pointer pressable"
              >
                <History className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={handleNewChatDraft}
                aria-label="新对话"
                className="w-9 h-9 rounded-lg flex items-center justify-center text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-1)] cursor-pointer pressable"
              >
                <SquarePen className="w-4 h-4" />
              </button>
            </div>
          </header>

          {/* Clean Native Workspace Switcher: 3 segments for Code, 2 segments (对话 / 文件) for Chat */}
          {activeSessionKind === 'code' && activeWorkspace.kind !== 'quick-chat' ? (
            <div className="px-4 pb-2 border-b border-[var(--line)] shrink-0 max-w-2xl w-full mx-auto">
              <div className="grid grid-cols-3 p-0.5 rounded-xl bg-[var(--surface-1)] border border-[var(--line)]">
                <button
                  type="button"
                  onClick={() => {
                    platformBridge.haptic('light');
                    setWsSegment('agent');
                  }}
                  className={`py-1.5 rounded-[10px] text-xs font-medium transition cursor-pointer ${
                    wsSegment === 'agent' ? 'bg-[var(--surface-3)] text-[var(--fg)]' : 'text-[var(--fg-muted)]'
                  }`}
                >
                  对话
                </button>
                <button
                  type="button"
                  onClick={() => {
                    platformBridge.haptic('light');
                    setWsSegment('code');
                  }}
                  className={`py-1.5 rounded-[10px] text-xs font-medium transition inline-flex items-center justify-center gap-1.5 cursor-pointer ${
                    wsSegment === 'code' ? 'bg-[var(--surface-3)] text-[var(--fg)]' : 'text-[var(--fg-muted)]'
                  }`}
                >
                  <span>代码</span>
                  {gitFiles.length > 0 && (
                    <span className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-full bg-[var(--warn-soft)] text-[var(--warn)]">
                      {gitFiles.length}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    platformBridge.haptic('light');
                    setWsSegment('run');
                  }}
                  className={`py-1.5 rounded-[10px] text-xs font-medium transition inline-flex items-center justify-center gap-1.5 cursor-pointer ${
                    wsSegment === 'run' ? 'bg-[var(--surface-3)] text-[var(--fg)]' : 'text-[var(--fg-muted)]'
                  }`}
                >
                  <span>运行</span>
                  {webTargets.length > 0 && <span className="w-1.5 h-1.5 rounded-full bg-[var(--live)]" />}
                </button>
              </div>
            </div>
          ) : (
            <div className="px-4 pb-2 border-b border-[var(--line)] shrink-0 max-w-2xl w-full mx-auto">
              <div className="grid grid-cols-2 p-0.5 rounded-xl bg-[var(--surface-1)] border border-[var(--line)]">
                <button
                  type="button"
                  onClick={() => {
                    platformBridge.haptic('light');
                    setWsSegment('agent');
                  }}
                  className={`py-1.5 rounded-[10px] text-xs font-medium transition cursor-pointer ${
                    wsSegment === 'agent' ? 'bg-[var(--surface-3)] text-[var(--fg)]' : 'text-[var(--fg-muted)]'
                  }`}
                >
                  对话
                </button>
                <button
                  type="button"
                  onClick={() => {
                    platformBridge.haptic('light');
                    setWsSegment('code');
                  }}
                  className={`py-1.5 rounded-[10px] text-xs font-medium transition cursor-pointer ${
                    wsSegment === 'code' ? 'bg-[var(--surface-3)] text-[var(--fg)]' : 'text-[var(--fg-muted)]'
                  }`}
                >
                  文件
                </button>
              </div>
            </div>
          )}

          {/* Segment Content */}
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            {wsSegment === 'agent' && (
              <>
                <main
                  ref={scrollRef}
                  onScroll={handleChatScroll}
                  className="flex-1 overflow-y-auto no-scrollbar px-4 py-3"
                >
                  <div className="max-w-2xl mx-auto">
                    {activeSession?.status === 'interrupted' && (
                      <div className="mb-4 px-3.5 py-2.5 rounded-xl bg-[var(--warn-soft)] flex items-center justify-between gap-2 text-xs">
                        <span className="text-[var(--fg)]">上次任务因后台进程中断而暂停</span>
                        <button
                          type="button"
                          onClick={() => void handleSend('请继续刚才被中断的未完成任务。')}
                          className="px-3 py-1 rounded-lg bg-[var(--cta-bg)] text-[var(--cta-fg)] font-medium shrink-0 cursor-pointer"
                        >
                          继续
                        </button>
                      </div>
                    )}

                    {turns.length === 0 ? (
                      <div className="py-10 space-y-5 anim-enter">
                        <div className="space-y-1 px-1">
                          <h2 className="text-[22px] font-bold tracking-tight text-[var(--fg)]">
                            {activeSessionKind === 'chat' ? 'Chat' : activeWorkspace.name}
                          </h2>
                          <div className="text-[11px] font-mono text-[var(--fg-muted)] truncate">
                            {formatShortPath(activeWorkspace.path)}
                          </div>
                        </div>

                        {/* Engine picker only before first message — locks once session starts */}
                        {!activeSessionId && hostInfo?.runtimes && hostInfo.runtimes.length > 0 && (
                          <div className="grid grid-cols-3 gap-2">
                            {hostInfo.runtimes.map((rt) => {
                              const selected = activeRuntimeId === rt.id;
                              const disabled = rt.installed === false;
                              return (
                                <button
                                  key={rt.id}
                                  type="button"
                                  disabled={disabled}
                                  onClick={() => {
                                    platformBridge.haptic('light');
                                    setActiveRuntimeId(rt.id);
                                  }}
                                  className={`py-2 px-2 rounded-xl border text-center transition cursor-pointer pressable disabled:opacity-40 ${
                                    selected
                                      ? 'bg-[var(--accent-soft)] border-[var(--accent-line)]'
                                      : 'bg-[var(--surface-1)] border-[var(--line)]'
                                  }`}
                                >
                                  <div className={`text-[12.5px] font-semibold ${selected ? 'text-[var(--accent)]' : 'text-[var(--fg)]'}`}>
                                    {runtimeShortLabel(rt.id)}
                                  </div>
                                  <div className={`text-[10px] mt-0.5 ${rt.authenticated === false ? 'text-[var(--warn)]' : 'text-[var(--fg-muted)]'}`}>
                                    {rt.installed === false ? '未安装' : rt.authenticated === false ? '待登录' : rt.id === 'claude-code' ? 'API' : '订阅'}
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        )}

                        <div className="grouped-list">
                          {(activeSessionKind === 'chat'
                            ? [
                                '查电量、网络和通知',
                                '看今天日程',
                                '截屏查看当前界面',
                              ]
                            : [
                                '梳理项目结构',
                                '检查潜在 Bug',
                                '审查最近改动',
                              ]
                          ).map((prompt) => (
                            <button
                              key={prompt}
                              type="button"
                              onClick={() => void handleSend(prompt)}
                              className="grouped-row w-full px-4 py-3.5 flex items-center justify-between gap-3 text-left text-[13.5px] text-[var(--fg)] hover:bg-[var(--surface-2)] transition cursor-pointer pressable"
                            >
                              <span>{prompt}</span>
                              <ChevronRight className="w-4 h-4 text-[var(--fg-faint)] shrink-0" />
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-6 pb-4">
                        {turns.map((turn, turnIdx) => {
                          const isActiveTurn = !turn.done && turnIdx === turns.length - 1;
                          const imageAtts = (turn.attachments ?? []).filter((a) => a.kind === 'image' && (a.url || a.base64Data));
                          const otherAtts = (turn.attachments ?? []).filter((a) => !(a.kind === 'image' && (a.url || a.base64Data)));
                          return (
                          <div key={turn.id} className="space-y-3.5 anim-enter">
                            {(turn.userPrompt || imageAtts.length > 0 || otherAtts.length > 0) && (
                              <div className="flex flex-col items-end gap-2">
                                {imageAtts.length > 0 && (
                                  <div className="flex flex-wrap justify-end gap-2 max-w-[85%]">
                                    {imageAtts.map((img) => {
                                      const src = img.base64Data || clientRef.current.resolveUploadUrl(img.url);
                                      return (
                                        <button
                                          key={img.id}
                                          type="button"
                                          onClick={() => setLightboxUrl(src)}
                                          className="rounded-2xl overflow-hidden border border-[var(--line-strong)] bg-[var(--surface-1)] cursor-pointer pressable"
                                        >
                                          <img
                                            src={src}
                                            alt={img.name}
                                            className="max-w-[220px] max-h-[220px] object-cover block"
                                          />
                                        </button>
                                      );
                                    })}
                                  </div>
                                )}
                                {otherAtts.length > 0 && (
                                  <div className="flex flex-wrap justify-end gap-1.5 max-w-[85%]">
                                    {otherAtts.map((att) => (
                                      <span
                                        key={att.id}
                                        className="px-2.5 py-1 rounded-xl bg-[var(--surface-2)] border border-[var(--line)] text-[11px] text-[var(--fg-muted)]"
                                      >
                                        📎 {att.name}
                                      </span>
                                    ))}
                                  </div>
                                )}
                                {turn.userPrompt && (
                                  <div
                                    style={{
                                      backgroundColor: 'var(--user-bubble)',
                                      color: 'var(--user-bubble-fg)',
                                    }}
                                    className="max-w-[85%] rounded-[20px] rounded-br-[6px] px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap break-words"
                                  >
                                    {turn.userPrompt}
                                  </div>
                                )}
                              </div>
                            )}

                            {turn.slashNotice ? (
                              <div className="px-3.5 py-3 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] text-xs font-mono text-[var(--fg)] whitespace-pre-wrap leading-relaxed">
                                {turn.slashNotice}
                              </div>
                            ) : (
                              <div className="space-y-3">
                                <StructuredToolSteps
                                  thinking={turn.thinking}
                                  liveThinking={isActiveTurn ? streaming.thinking : undefined}
                                  tools={turn.tools}
                                  done={turn.done}
                                  durationMs={turn.durationMs}
                                  onInspectFile={
                                    activeWorkspace.kind === 'quick-chat'
                                      ? undefined
                                      : (fp) => {
                                          setFocusFileRequest({ path: fp, seq: Date.now() });
                                          setWsSegment('code');
                                        }
                                  }
                                />

                                {turn.assistantTexts.length > 0 && (
                                  <MarkdownView
                                    text={turn.assistantTexts.join('\n\n')}
                                    onOpenFile={(p, l) => void handleOpenFileFromMessage(p, l)}
                                  />
                                )}

                                {isActiveTurn && streaming.text && (
                                  <MarkdownView
                                    text={streaming.text}
                                    streaming
                                    onOpenFile={(p, l) => void handleOpenFileFromMessage(p, l)}
                                  />
                                )}

                                {turn.error && (
                                  <div className="p-3 rounded-xl bg-[var(--danger-soft)] text-xs text-[var(--danger)] whitespace-pre-wrap">
                                    {turn.error}
                                  </div>
                                )}

                                {turn.interrupted && (
                                  <div className="p-3 rounded-xl bg-[var(--warn-soft)] text-xs text-[var(--warn)]">
                                    {turn.interrupted}
                                  </div>
                                )}

                                {turn.done && turn.assistantTexts.length > 0 && (
                                  <div className="flex items-center gap-2 pt-0.5">
                                    <button
                                      type="button"
                                      onClick={async () => {
                                        await platformBridge.copyText(turn.assistantTexts.join('\n\n'));
                                        platformBridge.haptic('light');
                                        showToast('已复制回复');
                                      }}
                                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] text-[var(--fg-muted)] hover:bg-[var(--surface-1)] hover:text-[var(--fg)] cursor-pointer"
                                    >
                                      <Copy className="w-3 h-3" />
                                      <span>复制</span>
                                    </button>
                                    {activeWorkspace.kind !== 'quick-chat' && gitFiles.length > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => setWsSegment('code')}
                                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] text-[var(--accent)] hover:bg-[var(--accent-soft)] cursor-pointer"
                                      >
                                        <span>审查 {gitFiles.length} 处改动 ›</span>
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                        })}
                      </div>
                    )}
                  </div>
                </main>

                {showScrollBottom && (
                  <button
                    type="button"
                    onClick={() => {
                      nearBottomRef.current = true;
                      setShowScrollBottom(false);
                      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
                    }}
                    aria-label="回到底部"
                    className="fixed right-4 bottom-20 z-30 w-9 h-9 rounded-full bg-[var(--surface-2)] border border-[var(--line-strong)] text-[var(--fg)] flex items-center justify-center cursor-pointer anim-enter pressable"
                  >
                    <ArrowDown className="w-4 h-4" />
                  </button>
                )}

                {pendingPermissions.length > 0 && (
                  <PermissionPromptCard
                    request={pendingPermissions[0]}
                    onRespond={(behavior, alwaysAllowTool) =>
                      void handleRespondPermission(pendingPermissions[0], behavior, alwaysAllowTool)
                    }
                  />
                )}

                <HoldToTalkComposer
                  client={clientRef.current}
                  workspace={activeWorkspace}
                  prefs={prefs}
                  inputText={inputText}
                  onChangeInput={setInputText}
                  pendingAttachments={pendingAttachments}
                  onAddAttachment={(item) => setPendingAttachments((prev) => [...prev, item])}
                  onRemoveAttachment={(idx) => setPendingAttachments((prev) => prev.filter((_, i) => i !== idx))}
                  slashSuggestions={slashSuggestions}
                  onSelectSlash={handleSlashSelect}
                  isRunning={isRunning}
                  onSend={(p) => void handleSend(p)}
                  onAbort={() => void handleAbort()}
                  onToast={showToast}
                  activeModelId={activeModelId}
                  demoVoiceState={demoVoiceState}
                />
              </>
            )}

            {wsSegment === 'code' && (
              <WorkspaceCodeView
                client={clientRef.current}
                workspace={activeWorkspace}
                gitFiles={gitFiles}
                filesOnly={activeSessionKind === 'chat' || activeWorkspace.kind === 'quick-chat'}
                focusFileRequest={focusFileRequest}
                onRefreshGit={() => void refreshGitStatus(activeWorkspace.id)}
                onAskAboutFile={(fp) => {
                  setInputText((prev) => `${prev ? prev + ' ' : ''}请帮我分析文件 ${fp}：`);
                  setWsSegment('agent');
                }}
                onToast={showToast}
                previewMock={
                  preview
                    ? {
                        tree: PREVIEW_TREE,
                        diffs: PREVIEW_DIFFS,
                        files: {
                          'tool-issues.md':
                            '# Android MCP 工具测试报告\n\n## 一、验证概况\n\n- 已测试 41 个 MCP 工具\n- 关联代码：`src/LoginPage.tsx:6`\n',
                          'src/LoginPage.tsx':
                            'import { useState } from "react";\n\nexport function LoginPage() {\n  const [digits, setDigits] = useState(["", "", "", "", "", ""]);\n  return (\n    <div className="grid grid-cols-6 gap-3.5 mt-5">\n      {digits.map((d, idx) => (\n        <input key={idx} className="h-[52px] rounded-xl text-center text-lg font-mono" />\n      ))}\n    </div>\n  );\n}\n',
                        },
                      }
                    : undefined
                }
              />
            )}

            {wsSegment === 'run' && (
              <WorkspaceRunView
                client={clientRef.current}
                workspace={activeWorkspace}
                targets={targets}
                debugProxy={debugProxy}
                feedbackItems={feedbackItems}
                onRefresh={() => void refreshRuntimeState()}
                onAttachFeedback={(item) => {
                  setPendingAttachments((prev) => [
                    ...prev,
                    {
                      att: {
                        id: item.id,
                        kind: 'log',
                        name: `${item.source}: ${item.title}`,
                        mime: 'text/plain',
                        textContent: item.content,
                      },
                      summary: item.title,
                    },
                  ]);
                  setWsSegment('agent');
                  showToast('已将报错附加到对话');
                }}
                previewTerminalOutput={
                  preview
                    ? 'dev@kali:~/workspace/verify-step1$ git status -s\n M src/LoginPage.tsx\n M src/styles/tokens.css\n?? src/hooks/useOtp.ts\ndev@kali:~/workspace/verify-step1$ npm run dev\n\n  VITE v6.4.6  ready in 312 ms\n  ➜  Local:   http://127.0.0.1:5173/\n'
                    : undefined
                }
              />
            )}
          </div>
        </>
      )}

      {/* NATIVE BOTTOM SHEETS */}
      <ModelEffortModeSheet
        open={quickSheet === 'model'}
        onClose={() => setQuickSheet(null)}
        runtimes={hostInfo?.runtimes}
        activeRuntimeId={activeRuntimeId}
        models={models}
        activeModelId={activeModelId}
        onSelectModel={async (id) => {
          setActiveModelId(id);
          const found = models.find((m) => m.id === id);
          if (found?.defaultEffort && !found.effortLevels?.includes(activeEffort)) {
            setActiveEffort(found.defaultEffort);
          }
          if (activeWorkspace && !preview) {
            const wsId = activeWorkspace.id;
            setWorkspaces((prev) => prev.map((w) => (w.id === wsId ? { ...w, defaultModelProfileId: id } : w)));
            await clientRef.current.updateWorkspace(wsId, { defaultModelProfileId: id }).catch(() => {});
          }
        }}
        activeEffort={activeEffort}
        onSelectEffort={async (effort) => {
          setActiveEffort(effort);
          if (activeWorkspace && !preview) {
            const wsId = activeWorkspace.id;
            setWorkspaces((prev) => prev.map((w) => (w.id === wsId ? { ...w, defaultEffort: effort } : w)));
            await clientRef.current.updateWorkspace(wsId, { defaultEffort: effort }).catch(() => {});
          }
        }}
        activeMode={activeMode}
        onSelectMode={async (mode) => {
          setActiveMode(mode);
          if (activeWorkspace && !preview) {
            await clientRef.current.updateWorkspace(activeWorkspace.id, { defaultPermissionMode: mode }).catch(() => {});
          }
        }}
        onManageWorkspace={
          activeWorkspace && activeWorkspace.kind !== 'quick-chat'
            ? () => setManageTargetWs(activeWorkspace)
            : undefined
        }
      />

      <WorkspaceManageSheet
        workspace={manageTargetWs}
        onClose={() => setManageTargetWs(null)}
        onTogglePin={handleTogglePinWorkspace}
        onRename={handleRenameWorkspace}
        onDelete={handleDeleteWorkspace}
        onToast={showToast}
      />

      <NewWorkspaceSheet
        open={quickSheet === 'workspace'}
        onClose={() => setQuickSheet(null)}
        client={clientRef.current}
        policy={policy}
        onWorkspaceCreated={(ws) => {
          setWorkspaces((prev) => [ws, ...prev.filter((x) => x.id !== ws.id)]);
          void selectWorkspace(ws, undefined, pendingWorkspaceKind);
        }}
      />

      <NewSessionPickerSheet
        open={quickSheet === 'new-session'}
        onClose={() => setQuickSheet(null)}
        initialKind={newSessionPickerKind}
        runtimes={hostInfo?.runtimes}
        defaultRuntimeId={activeRuntimeId}
        workspaces={workspaces}
        onCreateSession={async (kind, ws, rtId) => {
          if (!ws) {
            if (kind === 'chat') await handleOpenQuickChat(true, rtId);
            else await handleOpenQuickCode(rtId);
            return;
          }
          await selectWorkspace(ws, undefined, kind);
          setActiveRuntimeId(rtId);
          handleNewChatDraft();
        }}
        onCreateWorkspace={(kind) => {
          setPendingWorkspaceKind(kind);
          setQuickSheet('workspace');
        }}
      />

      <ShareSessionSheet
        open={quickSheet === 'share'}
        onClose={() => {
          setQuickSheet(null);
          setShareTarget(null);
        }}
        client={clientRef.current}
        target={shareTarget}
        onToast={showToast}
      />

      {activeWorkspace && (
        <SessionHistorySheet
          open={quickSheet === 'history'}
          onClose={() => setQuickSheet(null)}
          workspaceName={activeWorkspace.name}
          sessions={sessions}
          activeSessionId={activeSessionId}
          onSelectSession={(s) => void openSession(s)}
          onDeleteSession={(id) => void handleDeleteSession(id)}
          onNewSession={handleNewChatDraft}
        />
      )}

      {/* File Preview Sheet (triggered by clicking file paths in Agent responses) */}
      <FilePreviewSheet
        state={filePreview}
        onClose={() => setFilePreview(null)}
        onOpenFile={(p, l) => void handleOpenFileFromMessage(p, l)}
        onOpenInWorkspace={(relPath) => {
          setWsSegment('code');
          setFocusFileRequest({ path: relPath, seq: Date.now() });
        }}
        onToast={showToast}
      />

      {/* Fullscreen Image Lightbox */}
      {lightboxUrl && (
        <div
          onClick={() => setLightboxUrl(null)}
          className="fixed top-0 right-0 bottom-0 left-0 z-50 bg-black/90 flex items-center justify-center p-4 anim-enter"
        >
          <button
            type="button"
            onClick={() => setLightboxUrl(null)}
            aria-label="关闭图片预览"
            className="fixed top-4 right-4 w-10 h-10 rounded-full bg-white/15 text-white flex items-center justify-center cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
          <img
            src={lightboxUrl}
            alt=""
            onClick={(e) => e.stopPropagation()}
            className="max-w-full max-h-[88vh] object-contain rounded-xl"
          />
        </div>
      )}
    </div>
  );
}
