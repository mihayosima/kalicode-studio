import { useEffect, useState } from 'react';
import {
  Check,
  ChevronRight,
  Copy,
  Download,
  Edit3,
  EyeOff,
  FileText,
  FolderCode,
  FolderPlus,
  MessageSquare,
  Pin,
  Share2,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  EffortLevel,
  ExecutionMode,
  HostInfo,
  ModelProfile,
  PolicyValidationResult,
  SessionRecord,
  WorkspacePolicy,
  WorkspaceRecord,
} from '@kalicode/shared';
import type { KaliCodeClient } from '../api/client';
import { MODE_LABELS, platformBridge } from '../platform/bridge';

export type QuickSheetKind = null | 'model' | 'workspace' | 'history' | 'new-session' | 'share';

export function formatShortPath(p?: string | null): string {
  if (!p) return '';
  return p.replace(/^\/home\/[^/]+/, '~');
}

export const EFFORT_LABELS: Record<EffortLevel, { label: string; hint: string }> = {
  low: { label: '低', hint: '快速' },
  medium: { label: '中', hint: '均衡' },
  high: { label: '高', hint: '推荐' },
  max: { label: '极高', hint: '深度' },
};

function SheetFrame({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <>
      <div
        onClick={onClose}
        className={`fixed top-0 right-0 bottom-0 left-0 bg-black/50 backdrop-blur-[3px] z-40 transition-opacity duration-200 ${
          open ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
        }`}
      />
      <section
        aria-hidden={!open}
        className={`fixed left-0 right-0 bottom-0 max-h-[84vh] bg-[var(--surface-2)] border-t border-[var(--line-strong)] rounded-t-[26px] z-50 flex flex-col transition-transform duration-300 spring-ease max-w-2xl mx-auto will-change-transform ${
          open ? 'translate-y-0' : 'translate-y-full pointer-events-none'
        }`}
      >
        <div className="pt-2.5 pb-1 flex justify-center shrink-0">
          <div className="w-9 h-1 rounded-full bg-[var(--surface-3)]" />
        </div>
        <div className="px-5 py-2.5 flex items-center justify-between shrink-0">
          <h3 className="text-[15px] font-semibold text-[var(--fg)]">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full flex items-center justify-center hover:bg-[var(--surface-3)] text-[var(--fg-muted)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-4 pb-6 pt-1 overflow-y-auto no-scrollbar flex-1 space-y-5 text-xs">{children}</div>
      </section>
    </>
  );
}

export function runtimeShortLabel(rtId?: string): string {
  if (rtId === 'codex') return 'Codex';
  if (rtId === 'agy') return 'AGY';
  return 'Claude';
}

// 1. Model + Effort + Mode Sheet (Engine locked per session — read-only badge inside chat!)
export function ModelEffortModeSheet({
  open,
  onClose,
  runtimes,
  activeRuntimeId,
  models,
  activeModelId,
  onSelectModel,
  activeEffort,
  onSelectEffort,
  activeMode,
  onSelectMode,
  onManageWorkspace,
}: {
  open: boolean;
  onClose: () => void;
  runtimes?: HostInfo['runtimes'];
  activeRuntimeId?: string;
  models: ModelProfile[];
  activeModelId: string;
  onSelectModel: (id: string) => void;
  activeEffort: EffortLevel;
  onSelectEffort: (effort: EffortLevel) => void;
  activeMode: ExecutionMode;
  onSelectMode: (mode: ExecutionMode) => void;
  onManageWorkspace?: () => void;
}) {
  const rtId = activeRuntimeId ?? 'claude-code';
  const isSubscriptionCli = rtId === 'codex' || rtId === 'agy';
  const currentModel = models.find((m) => m.id === activeModelId) ?? models[0];
  const effortOptions: EffortLevel[] = isSubscriptionCli
    ? ['low', 'medium', 'high', 'max']
    : currentModel?.effortLevels?.length
    ? currentModel.effortLevels
    : ['low', 'high', 'max'];
  const activeRuntime = runtimes?.find((r) => r.id === rtId);
  const modeOrder: ExecutionMode[] = activeRuntime?.supportedModes?.length
    ? activeRuntime.supportedModes.filter((m) => m in MODE_LABELS)
    : ['acceptEdits', 'bypassPermissions', 'plan', 'auto', 'manual'];

  return (
    <SheetFrame open={open} title={isSubscriptionCli ? `${runtimeShortLabel(rtId)} 设置` : '模型与权限'} onClose={onClose}>
      <div className="grouped-list px-4 py-3 flex items-center justify-between">
        <span className="text-[13px] font-medium text-[var(--fg)]">
          {rtId === 'codex' ? 'Codex CLI' : rtId === 'agy' ? 'Antigravity CLI' : 'Claude Code'}
        </span>
        <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-[var(--accent-soft)] text-[var(--accent)]">
          {isSubscriptionCli ? '订阅' : 'API'}
        </span>
      </div>

      {!isSubscriptionCli && (
        <div className="space-y-2">
          <div className="px-1 text-xs font-medium text-[var(--fg-muted)]">模型</div>
          <div className="grouped-list">
            {models.map((m) => {
              const selected = m.id === activeModelId;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    platformBridge.haptic('light');
                    onSelectModel(m.id);
                  }}
                  className="grouped-row w-full px-4 py-3.5 flex items-center justify-between text-left hover:bg-[var(--surface-2)] transition cursor-pointer"
                >
                  <div className="min-w-0 pr-3">
                    <div className="text-[14px] font-medium text-[var(--fg)] flex items-center gap-2">
                      <span className="truncate">{m.name}</span>
                      {m.capabilities.image && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface-2)] text-[var(--fg-muted)] shrink-0">
                          识图
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-[var(--fg-muted)] mt-0.5 truncate">{m.description}</div>
                  </div>
                  {selected && <Check className="w-4 h-4 text-[var(--accent)] shrink-0" />}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="space-y-2">
        <div className="px-1 text-xs font-medium text-[var(--fg-muted)]">推理强度</div>
        <div className={`grid ${effortOptions.length === 4 ? 'grid-cols-4' : 'grid-cols-3'} gap-2`}>
          {effortOptions.map((lvl) => {
            const selected = activeEffort === lvl;
            const meta = EFFORT_LABELS[lvl];
            return (
              <button
                key={lvl}
                type="button"
                onClick={() => {
                  platformBridge.haptic('light');
                  onSelectEffort(lvl);
                }}
                className={`py-2.5 px-2 rounded-xl border text-center transition cursor-pointer pressable ${
                  selected
                    ? 'bg-[var(--accent-soft)] border-[var(--accent-line)] text-[var(--fg)]'
                    : 'bg-[var(--surface-1)] border-[var(--line)] text-[var(--fg-muted)]'
                }`}
              >
                <div className={`text-[13px] font-semibold ${selected ? 'text-[var(--accent)]' : 'text-[var(--fg)]'}`}>
                  {meta.label}
                </div>
                <div className="text-[10px] text-[var(--fg-muted)] mt-0.5">{meta.hint}</div>
              </button>
            );
          })}
        </div>
      </div>

      <div className="space-y-2">
        <div className="px-1 text-xs font-medium text-[var(--fg-muted)]">执行权限模式</div>
        <div className="grouped-list">
          {modeOrder.map((m) => {
            const selected = m === activeMode;
            const meta = MODE_LABELS[m];
            return (
              <button
                key={m}
                type="button"
                onClick={() => {
                  platformBridge.haptic('light');
                  onSelectMode(m);
                }}
                className="grouped-row w-full px-4 py-3 flex items-center justify-between text-left hover:bg-[var(--surface-2)] transition cursor-pointer"
              >
                <div>
                  <div className="text-[14px] font-medium text-[var(--fg)] flex items-center gap-2">
                    <span>{meta.label}</span>
                    <span className="text-[11px] font-mono text-[var(--fg-faint)]">{m}</span>
                  </div>
                  <div className="text-[11px] text-[var(--fg-muted)] mt-0.5">{meta.desc}</div>
                </div>
                {selected && <Check className="w-4 h-4 text-[var(--accent)] shrink-0" />}
              </button>
            );
          })}
        </div>
      </div>

      {onManageWorkspace && (
        <div className="grouped-list">
          <button
            type="button"
            onClick={() => {
              platformBridge.haptic('light');
              onClose();
              onManageWorkspace();
            }}
            className="w-full px-4 py-3.5 flex items-center justify-between text-left hover:bg-[var(--surface-2)] transition cursor-pointer"
          >
            <span className="text-[14px] font-medium text-[var(--fg)]">管理项目</span>
            <ChevronRight className="w-4 h-4 text-[var(--fg-faint)] shrink-0" />
          </button>
        </div>
      )}
    </SheetFrame>
  );
}

// 2. New / Clone / Import Workspace Sheet
export function NewWorkspaceSheet({
  open,
  onClose,
  client,
  policy,
  onWorkspaceCreated,
}: {
  open: boolean;
  onClose: () => void;
  client: KaliCodeClient;
  policy: WorkspacePolicy | null;
  onWorkspaceCreated: (ws: WorkspaceRecord) => void;
}) {
  const [tab, setTab] = useState<'create' | 'clone' | 'import'>('create');
  const [name, setName] = useState('');
  const [gitInit, setGitInit] = useState(false);
  const [repoUrl, setRepoUrl] = useState('');
  const [importPath, setImportPath] = useState('');
  const [validation, setValidation] = useState<PolicyValidationResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const defaultRoot = policy?.allowedRoots[0] ?? '/home/dev/workspace';

  const handleSubmit = async () => {
    setBusy(true);
    setErr('');
    try {
      let res: { workspace: WorkspaceRecord };
      if (tab === 'create') {
        res = await client.createWorkspace({ action: 'create', parentRoot: defaultRoot, name, gitInit });
      } else if (tab === 'clone') {
        res = await client.createWorkspace({ action: 'clone', parentRoot: defaultRoot, repoUrl, name: name || undefined });
      } else {
        res = await client.createWorkspace({ action: 'import', dirPath: importPath, name: name || undefined });
      }
      platformBridge.haptic('medium');
      setName('');
      setGitInit(false);
      setRepoUrl('');
      setImportPath('');
      setValidation(null);
      onWorkspaceCreated(res.workspace);
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SheetFrame open={open} title="新建或导入项目" onClose={onClose}>
      <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-[var(--surface-1)] border border-[var(--line)]">
        {(
          [
            ['create', '新建空白'],
            ['clone', 'Git 克隆'],
            ['import', '导入目录'],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => {
              setTab(k);
              setErr('');
              setValidation(null);
            }}
            className={`py-2 rounded-lg text-xs font-medium cursor-pointer transition ${
              tab === k ? 'bg-[var(--surface-3)] text-[var(--fg)]' : 'text-[var(--fg-muted)]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {err && <div className="p-3 rounded-xl bg-[var(--danger-soft)] text-[var(--danger)]">{err}</div>}

      {tab === 'create' && (
        <div className="space-y-3">
          <div className="text-[11px] font-mono text-[var(--fg-muted)] px-0.5 truncate">
            {formatShortPath(defaultRoot)}/
          </div>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="目录名称，例如 my-app"
            className="w-full px-3.5 py-3 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] text-sm text-[var(--fg)] focus:outline-none"
          />
          <label className="flex items-center justify-between gap-3 px-3.5 py-3 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] cursor-pointer">
            <span className="text-[13px] font-medium text-[var(--fg)]">初始化 Git 仓库</span>
            <input
              type="checkbox"
              checked={gitInit}
              onChange={(e) => setGitInit(e.target.checked)}
              className="w-4 h-4 accent-[var(--accent)]"
            />
          </label>
          <button
            type="button"
            disabled={busy || !name.trim()}
            onClick={handleSubmit}
            className="w-full py-3 rounded-xl bg-[var(--cta-bg)] text-[var(--cta-fg)] text-sm font-medium disabled:opacity-40 cursor-pointer"
          >
            {busy ? '创建中...' : '创建'}
          </button>
        </div>
      )}

      {tab === 'clone' && (
        <div className="space-y-3">
          <input
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
            placeholder="https://github.com/user/repo.git"
            className="w-full px-3.5 py-3 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] text-sm text-[var(--fg)] focus:outline-none"
          />
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="目录名称（可选）"
            className="w-full px-3.5 py-3 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] text-sm text-[var(--fg)] focus:outline-none"
          />
          <button
            type="button"
            disabled={busy || !repoUrl.trim()}
            onClick={handleSubmit}
            className="w-full py-3 rounded-xl bg-[var(--cta-bg)] text-[var(--cta-fg)] text-sm font-medium disabled:opacity-40 cursor-pointer"
          >
            {busy ? '克隆中...' : '克隆并进入'}
          </button>
        </div>
      )}

      {tab === 'import' && (
        <div className="space-y-3">
          <div className="flex gap-2">
            <input
              value={importPath}
              onChange={(e) => setImportPath(e.target.value)}
              placeholder="输入绝对路径..."
              className="flex-1 min-w-0 px-3.5 py-2.5 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] font-mono text-xs text-[var(--fg)] focus:outline-none"
            />
            <button
              type="button"
              onClick={async () => {
                if (!importPath.trim()) return;
                const r = await client.validateWorkspacePath(importPath.trim(), { mustExist: false, kind: 'code' });
                setValidation(r);
              }}
              className="px-3.5 py-2 rounded-xl bg-[var(--surface-3)] text-[var(--fg)] shrink-0 cursor-pointer"
            >
              检测
            </button>
          </div>
          {validation && (
            <div
              className={`p-3 rounded-xl ${
                validation.allowed
                  ? 'bg-[var(--live-soft)] text-[var(--live)]'
                  : 'bg-[var(--danger-soft)] text-[var(--danger)]'
              }`}
            >
              {validation.allowed ? '路径符合安全白名单规范' : validation.reason}
            </div>
          )}
          <button
            type="button"
            disabled={busy || !importPath.trim()}
            onClick={handleSubmit}
            className="w-full py-3 rounded-xl bg-[var(--cta-bg)] text-[var(--cta-fg)] text-sm font-medium disabled:opacity-40 cursor-pointer"
          >
            {busy ? '导入中...' : '校验并导入'}
          </button>
        </div>
      )}
    </SheetFrame>
  );
}

// 3. Session History Sheet (Scoped to Current Workspace)
export function SessionHistorySheet({
  open,
  onClose,
  workspaceName,
  sessions,
  activeSessionId,
  onSelectSession,
  onDeleteSession,
  onNewSession,
}: {
  open: boolean;
  onClose: () => void;
  workspaceName: string;
  sessions: SessionRecord[];
  activeSessionId: string | null;
  onSelectSession: (s: SessionRecord) => void;
  onDeleteSession: (id: string) => void;
  onNewSession: () => void;
}) {
  const nonEmpty = sessions.filter((s) => s.lastSeq > 0 || s.id === activeSessionId);

  return (
    <SheetFrame open={open} title={`历史对话 · ${workspaceName}`} onClose={onClose}>
      <button
        type="button"
        onClick={() => {
          onNewSession();
          onClose();
        }}
        className="w-full py-3 rounded-xl bg-[var(--cta-bg)] text-[var(--cta-fg)] text-xs font-semibold cursor-pointer pressable"
      >
        开启新对话
      </button>

      {nonEmpty.length === 0 ? (
        <div className="py-8 text-center text-[var(--fg-muted)]">当前项目暂无历史对话</div>
      ) : (
        <div className="grouped-list">
          {nonEmpty.map((s) => {
            const active = s.id === activeSessionId;
            return (
              <div key={s.id} className="grouped-row px-4 py-3 flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    platformBridge.haptic('light');
                    onSelectSession(s);
                    onClose();
                  }}
                  className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                >
                  <MessageSquare
                    className={`w-4 h-4 shrink-0 ${active ? 'text-[var(--accent)]' : 'text-[var(--fg-faint)]'}`}
                  />
                  <div className="min-w-0">
                    <div
                      className={`text-[13px] truncate ${
                        active ? 'font-semibold text-[var(--fg)]' : 'text-[var(--fg)]'
                      }`}
                    >
                      {s.title}
                    </div>
                    <div className="text-[11px] text-[var(--fg-muted)]">
                      {s.modelProfileId}
                      {s.effortLevel ? ` · ${EFFORT_LABELS[s.effortLevel]?.label ?? s.effortLevel}` : ''}
                    </div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => onDeleteSession(s.id)}
                  className="p-2 text-[var(--fg-faint)] hover:text-[var(--danger)] cursor-pointer shrink-0"
                  title="删除对话"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </SheetFrame>
  );
}

// 4. Native Workspace Management Sheet (Pin / Rename / Remove / Delete)
export function WorkspaceManageSheet({
  workspace,
  onClose,
  onTogglePin,
  onRename,
  onDelete,
  onToast,
}: {
  workspace: WorkspaceRecord | null;
  onClose: () => void;
  onTogglePin: (ws: WorkspaceRecord) => Promise<void>;
  onRename: (ws: WorkspaceRecord, newName: string, renameDir: boolean) => Promise<void>;
  onDelete: (ws: WorkspaceRecord, deleteFiles: boolean) => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [renameDir, setRenameDir] = useState(false);
  const [confirmPurge, setConfirmPurge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (workspace) {
      setNameDraft(workspace.name);
      setRenaming(false);
      setRenameDir(false);
      setConfirmPurge(false);
      setErr('');
      setBusy(false);
    }
  }, [workspace?.id]);

  const handleRenameSubmit = async () => {
    if (!workspace || !nameDraft.trim()) return;
    setBusy(true);
    setErr('');
    try {
      await onRename(workspace, nameDraft.trim(), renameDir);
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '重命名失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSubmit = async (deleteFiles: boolean) => {
    if (!workspace) return;
    setBusy(true);
    setErr('');
    try {
      await onDelete(workspace, deleteFiles);
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '删除失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <SheetFrame open={Boolean(workspace)} title="管理项目" onClose={onClose}>
      {workspace && (
        <div className="space-y-4">
          <div className="grouped-list px-4 py-3 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[15px] font-semibold text-[var(--fg)] truncate">{workspace.name}</div>
              <div className="text-[11px] font-mono text-[var(--fg-muted)] truncate mt-0.5">{workspace.path}</div>
            </div>
            <button
              type="button"
              onClick={async () => {
                await platformBridge.copyText(workspace.path);
                platformBridge.haptic('light');
                onToast('已复制项目路径');
              }}
              className="w-9 h-9 rounded-xl bg-[var(--surface-2)] flex items-center justify-center text-[var(--fg-muted)] hover:text-[var(--fg)] shrink-0 cursor-pointer pressable"
              title="复制路径"
            >
              <Copy className="w-4 h-4" />
            </button>
          </div>

          {err && <div className="p-3 rounded-xl bg-[var(--danger-soft)] text-[var(--danger)]">{err}</div>}

          <div className="grouped-list">
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                platformBridge.haptic('light');
                await onTogglePin(workspace);
                onClose();
              }}
              className="grouped-row grouped-row-icon w-full px-4 py-3.5 flex items-center justify-between text-left hover:bg-[var(--surface-2)] transition cursor-pointer"
            >
              <div className="flex items-center gap-3">
                <div className="w-7 h-7 rounded-lg bg-[var(--surface-2)] flex items-center justify-center shrink-0">
                  <Pin className="w-4 h-4 text-[var(--fg-muted)]" />
                </div>
                <span className="text-[14px] font-medium text-[var(--fg)]">
                  {workspace.pinned ? '取消置顶' : '置顶项目'}
                </span>
              </div>
              {workspace.pinned && <span className="text-xs text-[var(--accent)]">已置顶</span>}
            </button>

            <button
              type="button"
              onClick={() => {
                platformBridge.haptic('light');
                setRenaming((v) => !v);
                setConfirmPurge(false);
                setErr('');
              }}
              className="grouped-row grouped-row-icon w-full px-4 py-3.5 flex items-center justify-between text-left hover:bg-[var(--surface-2)] transition cursor-pointer"
            >
              <div className="flex items-center gap-3">
                <div className="w-7 h-7 rounded-lg bg-[var(--surface-2)] flex items-center justify-center shrink-0">
                  <Edit3 className="w-4 h-4 text-[var(--fg-muted)]" />
                </div>
                <span className="text-[14px] font-medium text-[var(--fg)]">重命名项目</span>
              </div>
              <ChevronRight
                className={`w-4 h-4 text-[var(--fg-faint)] transition-transform ${renaming ? 'rotate-90' : ''}`}
              />
            </button>

            {renaming && (
              <div className="grouped-row px-4 py-3.5 space-y-3 bg-[var(--bg)]">
                <input
                  autoFocus
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && void handleRenameSubmit()}
                  placeholder="输入新的项目名称"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] text-sm text-[var(--fg)] focus:outline-none"
                />
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-medium text-[var(--fg)]">同步重命名磁盘目录</span>
                  <button
                    type="button"
                    onClick={() => {
                      platformBridge.haptic('light');
                      setRenameDir((v) => !v);
                    }}
                    className={`w-11 h-6 rounded-full p-0.5 transition-colors cursor-pointer shrink-0 ${
                      renameDir ? 'bg-[var(--accent)]' : 'bg-[var(--surface-3)]'
                    }`}
                  >
                    <div
                      className={`w-5 h-5 rounded-full bg-white transition-transform ${
                        renameDir ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setRenaming(false)}
                    className="px-3.5 py-2 rounded-xl bg-[var(--surface-2)] text-xs text-[var(--fg)] cursor-pointer"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={busy || !nameDraft.trim()}
                    onClick={() => void handleRenameSubmit()}
                    className="px-4 py-2 rounded-xl bg-[var(--cta-bg)] text-[var(--cta-fg)] text-xs font-medium disabled:opacity-40 cursor-pointer"
                  >
                    {busy ? '保存中...' : '保存名称'}
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="grouped-list">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                platformBridge.haptic('medium');
                void handleDeleteSubmit(false);
              }}
              className="grouped-row grouped-row-icon w-full px-4 py-3.5 flex items-center justify-between text-left hover:bg-[var(--surface-2)] transition cursor-pointer"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-7 h-7 rounded-lg bg-[var(--surface-2)] flex items-center justify-center shrink-0">
                  <EyeOff className="w-4 h-4 text-[var(--fg-muted)]" />
                </div>
                <div className="min-w-0">
                  <div className="text-[14px] font-medium text-[var(--fg)]">移出列表</div>
                  <div className="text-[11px] text-[var(--fg-muted)]">保留本地文件</div>
                </div>
              </div>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() => {
                platformBridge.haptic('heavy');
                setConfirmPurge((v) => !v);
                setRenaming(false);
                setErr('');
              }}
              className="grouped-row grouped-row-icon w-full px-4 py-3.5 flex items-center justify-between text-left hover:bg-[var(--danger-soft)] transition cursor-pointer"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-7 h-7 rounded-lg bg-[var(--danger-soft)] flex items-center justify-center shrink-0">
                  <Trash2 className="w-4 h-4 text-[var(--danger)]" />
                </div>
                <div className="min-w-0">
                  <div className="text-[14px] font-medium text-[var(--danger)]">彻底删除项目</div>
                  <div className="text-[11px] text-[var(--fg-muted)]">删除目录及关联对话</div>
                </div>
              </div>
            </button>

            {confirmPurge && (
              <div className="grouped-row px-4 py-3.5 space-y-3 bg-[var(--danger-soft)]">
                <div className="text-xs text-[var(--fg)] leading-relaxed">
                  确认永久删除 <span className="font-mono font-semibold text-[var(--danger)]">{workspace.path}</span> ？
                  该操作会终止后台任务、清空本项目全部历史对话且不可恢复。
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setConfirmPurge(false)}
                    className="px-3.5 py-2 rounded-xl bg-[var(--surface-2)] text-xs text-[var(--fg)] cursor-pointer"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDeleteSubmit(true)}
                    className="px-4 py-2 rounded-xl bg-[var(--danger)] text-white text-xs font-semibold disabled:opacity-40 cursor-pointer"
                  >
                    {busy ? '删除中...' : '确认彻底删除'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </SheetFrame>
  );
}

// 5. New Session Picker Sheet (Engine + Chat/Code + Quick Isolated Dir / Existing Dir)
export function NewSessionPickerSheet({
  open,
  onClose,
  initialKind = 'chat',
  runtimes,
  defaultRuntimeId = 'claude-code',
  workspaces,
  onCreateSession,
  onCreateWorkspace,
}: {
  open: boolean;
  onClose: () => void;
  initialKind?: 'chat' | 'code';
  runtimes?: HostInfo['runtimes'];
  defaultRuntimeId?: string;
  workspaces: WorkspaceRecord[];
  onCreateSession: (kind: 'chat' | 'code', workspace: WorkspaceRecord | null, runtimeId: string) => void;
  onCreateWorkspace: (kind: 'chat' | 'code') => void;
}) {
  const [kind, setKind] = useState<'chat' | 'code'>(initialKind);
  const [runtimeId, setRuntimeId] = useState<string>(defaultRuntimeId);

  useEffect(() => {
    if (open) {
      setKind(initialKind);
      setRuntimeId(defaultRuntimeId);
    }
  }, [open, initialKind, defaultRuntimeId]);

  const codeWorkspaces = workspaces.filter((w) => w.kind !== 'quick-chat');

  return (
    <SheetFrame open={open} title="新建会话" onClose={onClose}>
      <div className="grid grid-cols-2 gap-1 p-1 rounded-2xl bg-[var(--surface-1)] border border-[var(--line)]">
        {(
          [
            ['chat', 'Chat'],
            ['code', 'Code'],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => {
              platformBridge.haptic('light');
              setKind(k);
            }}
            className={`py-2 rounded-xl text-[13px] font-semibold cursor-pointer transition inline-flex items-center justify-center gap-1.5 pressable ${
              kind === k ? 'bg-[var(--surface-3)] text-[var(--fg)]' : 'text-[var(--fg-muted)]'
            }`}
          >
            {k === 'chat' ? <Sparkles className="w-3.5 h-3.5" /> : <FolderCode className="w-3.5 h-3.5" />}
            <span>{label}</span>
          </button>
        ))}
      </div>

      {runtimes && runtimes.length > 0 && (
        <div className="space-y-2">
          <div className="px-1 text-xs font-medium text-[var(--fg-muted)]">引擎</div>
          <div className="grid grid-cols-3 gap-2">
            {runtimes.map((rt) => {
              const selected = runtimeId === rt.id;
              const disabled = rt.installed === false;
              const label = runtimeShortLabel(rt.id);
              const sub =
                rt.installed === false
                  ? '未安装'
                  : rt.authenticated === false
                  ? '待登录'
                  : rt.id === 'claude-code'
                  ? 'API'
                  : '订阅';
              return (
                <button
                  key={rt.id}
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    platformBridge.haptic('light');
                    setRuntimeId(rt.id);
                  }}
                  className={`py-2.5 px-2 rounded-xl border text-center transition cursor-pointer pressable disabled:opacity-45 ${
                    selected
                      ? 'bg-[var(--accent-soft)] border-[var(--accent-line)]'
                      : 'bg-[var(--surface-1)] border-[var(--line)]'
                  }`}
                >
                  <div className={`text-[13px] font-semibold ${selected ? 'text-[var(--accent)]' : 'text-[var(--fg)]'}`}>
                    {label}
                  </div>
                  <div className={`text-[10px] mt-0.5 ${rt.authenticated === false ? 'text-[var(--warn)]' : 'text-[var(--fg-muted)]'}`}>
                    {sub}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="space-y-2">
        <div className="px-1 text-xs font-medium text-[var(--fg-muted)]">目录</div>
        <div className="grouped-list">
          <button
            type="button"
            onClick={() => {
              platformBridge.haptic('light');
              onClose();
              onCreateSession(kind, null, runtimeId);
            }}
            className="grouped-row grouped-row-icon w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-[var(--surface-2)] transition cursor-pointer pressable"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              {kind === 'chat' ? (
                <Sparkles className="w-4 h-4 text-[var(--accent)] shrink-0" />
              ) : (
                <FolderPlus className="w-4 h-4 text-[var(--accent)] shrink-0" />
              )}
              <div className="min-w-0">
                <div className="text-[14px] font-medium text-[var(--fg)] truncate">
                  {kind === 'chat' ? '快速 Chat' : '快速 Code'}
                </div>
                <div className="text-[11px] font-mono text-[var(--fg-muted)] truncate">
                  {kind === 'chat' ? '~/.kalicode/quick-chat' : '~/workspace/quick-code/…'}
                </div>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-[var(--fg-faint)] shrink-0" />
          </button>

          {codeWorkspaces.map((ws) => (
            <button
              key={ws.id}
              type="button"
              onClick={() => {
                platformBridge.haptic('light');
                onClose();
                onCreateSession(kind, ws, runtimeId);
              }}
              className="grouped-row grouped-row-icon w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-[var(--surface-2)] transition cursor-pointer pressable"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <FolderCode className="w-4 h-4 text-[var(--fg-muted)] shrink-0" />
                <div className="min-w-0">
                  <div className="text-[14px] font-medium text-[var(--fg)] truncate">{ws.name}</div>
                  <div className="text-[11px] font-mono text-[var(--fg-muted)] truncate">
                    {formatShortPath(ws.path)}
                  </div>
                </div>
              </div>
              <ChevronRight className="w-4 h-4 text-[var(--fg-faint)] shrink-0" />
            </button>
          ))}
        </div>
      </div>

      <button
        type="button"
        onClick={() => {
          platformBridge.haptic('light');
          onClose();
          onCreateWorkspace(kind);
        }}
        className="w-full py-3 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] text-[13px] font-medium text-[var(--fg)] inline-flex items-center justify-center gap-2 cursor-pointer pressable"
      >
        <FolderPlus className="w-4 h-4 text-[var(--fg-muted)]" />
        <span>新建或导入目录</span>
      </button>
    </SheetFrame>
  );
}

// 6. Share Session Sheet (Single or Batch Export)
export function ShareSessionSheet({
  open,
  onClose,
  client,
  target,
  onToast,
}: {
  open: boolean;
  onClose: () => void;
  client: KaliCodeClient;
  target: {
    sessionId: string;
    title: string;
    batchMarkdown?: string;
    batchFilename?: string;
    batchCount?: number;
  } | null;
  onToast: (msg: string) => void;
}) {
  const [includeTools, setIncludeTools] = useState(false);
  const [busy, setBusy] = useState(false);

  const runAction = async (kind: 'copy' | 'system-file' | 'system-text' | 'save-sdcard') => {
    if (!target) return;
    setBusy(true);
    try {
      if (kind === 'copy') {
        const md =
          target.batchMarkdown ??
          (await client.exportSession(target.sessionId, includeTools)).markdown;
        await platformBridge.copyText(md);
        platformBridge.haptic('light');
        onToast('已复制 Markdown 到剪贴板');
        onClose();
        return;
      }

      const res = await client.shareSession(target.sessionId, {
        mode: kind,
        includeTools,
        markdownOverride: target.batchMarkdown,
        filenameOverride: target.batchFilename,
        titleOverride: target.title,
      });
      platformBridge.haptic('medium');
      if (kind === 'save-sdcard') {
        onToast(`已导出到 ${res.path || '/sdcard/Download/KaliCode/sessions/'}`);
      } else {
        onToast('已调起 Android 系统分享');
      }
      onClose();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '分享失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <SheetFrame open={open && Boolean(target)} title="分享会话" onClose={onClose}>
      {target && (
        <div className="space-y-4">
          <div className="grouped-list px-4 py-3">
            <div className="text-[14px] font-semibold text-[var(--fg)] truncate">{target.title}</div>
            {target.batchCount && (
              <div className="text-[11px] text-[var(--fg-muted)] mt-0.5">{target.batchCount} 个会话</div>
            )}
          </div>

          {!target.batchMarkdown && (
            <label className="flex items-center justify-between gap-3 px-4 py-3 rounded-2xl bg-[var(--surface-1)] border border-[var(--line)] cursor-pointer">
              <span className="text-[13px] font-medium text-[var(--fg)]">附带工具调用记录</span>
              <input
                type="checkbox"
                checked={includeTools}
                onChange={(e) => setIncludeTools(e.target.checked)}
                className="w-4 h-4 accent-[var(--accent)]"
              />
            </label>
          )}

          <div className="grouped-list">
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction('system-file')}
              className="grouped-row grouped-row-icon w-full px-4 py-3.5 flex items-center gap-3 text-left hover:bg-[var(--surface-2)] transition cursor-pointer disabled:opacity-40"
            >
              <div className="w-8 h-8 rounded-lg bg-[var(--accent-soft)] flex items-center justify-center shrink-0">
                <Share2 className="w-4 h-4 text-[var(--accent)]" />
              </div>
              <span className="text-[14px] font-medium text-[var(--fg)]">分享 Markdown 文件</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction('system-text')}
              className="grouped-row grouped-row-icon w-full px-4 py-3.5 flex items-center gap-3 text-left hover:bg-[var(--surface-2)] transition cursor-pointer disabled:opacity-40"
            >
              <div className="w-8 h-8 rounded-lg bg-[var(--surface-2)] flex items-center justify-center shrink-0">
                <FileText className="w-4 h-4 text-[var(--fg-muted)]" />
              </div>
              <span className="text-[14px] font-medium text-[var(--fg)]">分享纯文本</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction('copy')}
              className="grouped-row grouped-row-icon w-full px-4 py-3.5 flex items-center gap-3 text-left hover:bg-[var(--surface-2)] transition cursor-pointer disabled:opacity-40"
            >
              <div className="w-8 h-8 rounded-lg bg-[var(--surface-2)] flex items-center justify-center shrink-0">
                <Copy className="w-4 h-4 text-[var(--fg-muted)]" />
              </div>
              <span className="text-[14px] font-medium text-[var(--fg)]">复制 Markdown</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction('save-sdcard')}
              className="grouped-row grouped-row-icon w-full px-4 py-3.5 flex items-center gap-3 text-left hover:bg-[var(--surface-2)] transition cursor-pointer disabled:opacity-40"
            >
              <div className="w-8 h-8 rounded-lg bg-[var(--surface-2)] flex items-center justify-center shrink-0">
                <Download className="w-4 h-4 text-[var(--fg-muted)]" />
              </div>
              <div className="min-w-0">
                <div className="text-[14px] font-medium text-[var(--fg)]">保存到下载目录</div>
                <div className="text-[11px] font-mono text-[var(--fg-muted)] truncate">/sdcard/Download/KaliCode/sessions/</div>
              </div>
            </button>
          </div>
        </div>
      )}
    </SheetFrame>
  );
}
