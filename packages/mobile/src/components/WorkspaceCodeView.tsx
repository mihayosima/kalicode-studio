import { useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Edit3,
  FileCode2,
  FilePlus,
  Folder,
  FolderPlus,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { FileSearchHit, FileTreeNode, GitFileStatus, WorkspaceRecord } from '@kalicode/shared';
import type { KaliCodeClient } from '../api/client';
import { platformBridge } from '../platform/bridge';

interface WorkspaceCodeViewProps {
  client: KaliCodeClient;
  workspace: WorkspaceRecord;
  gitFiles: GitFileStatus[];
  filesOnly?: boolean;
  focusFileRequest?: { path: string; seq: number } | null;
  onRefreshGit: () => void;
  onAskAboutFile: (filePath: string) => void;
  onToast: (msg: string) => void;
  previewMock?: {
    tree: FileTreeNode[];
    diffs: Record<string, string>;
    files: Record<string, string>;
  };
}

export function WorkspaceCodeView({
  client,
  workspace,
  gitFiles,
  filesOnly = false,
  focusFileRequest,
  onRefreshGit,
  onAskAboutFile,
  onToast,
  previewMock,
}: WorkspaceCodeViewProps) {
  const [subTab, setSubTab] = useState<'diff' | 'files'>(
    filesOnly ? 'files' : gitFiles.length > 0 ? 'diff' : 'files'
  );
  const [tree, setTree] = useState<FileTreeNode[]>(previewMock?.tree ?? []);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ src: true, 'src/components': true });
  const [searchQ, setSearchQ] = useState('');
  const [searchMode, setSearchMode] = useState<'filename' | 'content'>('filename');
  const [searchHits, setSearchHits] = useState<FileSearchHit[]>([]);

  // Active full-pane file or diff viewer
  const [activeViewer, setActiveViewer] = useState<
    | { kind: 'diff'; path: string; diff: string }
    | { kind: 'file'; path: string; content: string; isBinary: boolean }
    | null
  >(null);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState('');
  const [wrapLines, setWrapLines] = useState(true);

  // Lightweight dialogs
  const [actionNode, setActionNode] = useState<FileTreeNode | null>(null);
  const [createModal, setCreateModal] = useState<{ kind: 'file' | 'directory'; baseDir: string } | null>(null);
  const [createName, setCreateName] = useState('');
  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  const loadTree = async () => {
    if (previewMock) {
      setTree(previewMock.tree);
      return;
    }
    try {
      const { tree: t } = await client.getFileTree(workspace.id);
      setTree(t);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (filesOnly) setSubTab('files');
  }, [filesOnly]);

  useEffect(() => {
    void loadTree();
  }, [workspace.id]);

  useEffect(() => {
    if (!focusFileRequest?.path) return;
    const rel = focusFileRequest.path.replace(workspace.path + '/', '').replace(/^\/+/, '');
    if (!filesOnly && gitFiles.some((f) => f.path === rel || focusFileRequest.path.endsWith(f.path))) {
      const matched = gitFiles.find((f) => f.path === rel || focusFileRequest.path.endsWith(f.path))!;
      setSubTab('diff');
      void openDiffViewer(matched.path);
    } else {
      setSubTab('files');
      void openFileViewer(rel);
    }
  }, [focusFileRequest?.seq]);

  useEffect(() => {
    if (!searchQ.trim() || previewMock) {
      setSearchHits([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      try {
        const { hits } = await client.searchFs(workspace.id, searchQ.trim(), searchMode);
        setSearchHits(hits);
      } catch {
        setSearchHits([]);
      }
    }, 220);
    return () => clearTimeout(timer);
  }, [searchQ, searchMode, workspace.id]);

  const openDiffViewer = async (filePath: string) => {
    platformBridge.haptic('light');
    if (previewMock) {
      setActiveViewer({ kind: 'diff', path: filePath, diff: previewMock.diffs[filePath] ?? '' });
      return;
    }
    try {
      const { diff } = await client.getGitDiff(workspace.id, filePath);
      setActiveViewer({ kind: 'diff', path: filePath, diff });
    } catch (e) {
      onToast(e instanceof Error ? e.message : '读取 Diff 失败');
    }
  };

  const openFileViewer = async (filePath: string) => {
    platformBridge.haptic('light');
    if (previewMock) {
      const content = previewMock.files[filePath] ?? '// 示例文件内容';
      setActiveViewer({ kind: 'file', path: filePath, content, isBinary: false });
      setEditDraft(content);
      setEditing(false);
      return;
    }
    try {
      const res = await client.readFile(workspace.id, filePath);
      setActiveViewer({ kind: 'file', path: res.path, content: res.content, isBinary: res.isBinary });
      setEditDraft(res.content);
      setEditing(false);
    } catch (e) {
      onToast(e instanceof Error ? e.message : '打开文件失败');
    }
  };

  const handleSaveFile = async () => {
    if (!activeViewer || activeViewer.kind !== 'file') return;
    if (previewMock) {
      setActiveViewer({ ...activeViewer, content: editDraft });
      setEditing(false);
      onToast('已保存');
      return;
    }
    try {
      await client.writeFile(workspace.id, activeViewer.path, editDraft);
      setActiveViewer({ ...activeViewer, content: editDraft });
      setEditing(false);
      onRefreshGit();
      onToast('已保存更改');
    } catch (e) {
      onToast(e instanceof Error ? e.message : '保存失败');
    }
  };

  const handleCreateEntry = async () => {
    if (!createModal || !createName.trim()) return;
    const rel = createModal.baseDir ? `${createModal.baseDir}/${createName.trim()}` : createName.trim();
    try {
      await client.createFsEntry(workspace.id, rel, createModal.kind, '');
      setCreateModal(null);
      setCreateName('');
      await loadTree();
      onRefreshGit();
      onToast(`已创建 ${rel}`);
    } catch (e) {
      onToast(e instanceof Error ? e.message : '创建失败');
    }
  };

  const handleRenameEntry = async () => {
    if (!renameTarget || !renameValue.trim() || renameTarget === renameValue.trim()) return;
    try {
      await client.renameFsEntry(workspace.id, renameTarget, renameValue.trim());
      setRenameTarget(null);
      await loadTree();
      onRefreshGit();
      onToast('已重命名');
    } catch (e) {
      onToast(e instanceof Error ? e.message : '重命名失败');
    }
  };

  const handleDeleteEntry = async (targetPath: string) => {
    try {
      await client.deleteFsEntry(workspace.id, targetPath);
      setActionNode(null);
      await loadTree();
      onRefreshGit();
      onToast('已删除');
    } catch (e) {
      onToast(e instanceof Error ? e.message : '删除失败');
    }
  };

  const renderTreeNodes = (nodes: FileTreeNode[], depth = 0): React.ReactNode => {
    return nodes.map((node) => {
      const isDir = node.type === 'directory';
      const isOpen = !!expanded[node.path];
      return (
        <div key={node.path}>
          <div
            style={{ paddingLeft: `${14 + depth * 16}px` }}
            className="pr-2 h-11 flex items-center justify-between gap-2 hover:bg-[var(--surface-2)] transition border-b border-[var(--line)]"
          >
            <button
              type="button"
              onClick={() => {
                if (isDir) setExpanded((prev) => ({ ...prev, [node.path]: !prev[node.path] }));
                else void openFileViewer(node.path);
              }}
              className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
            >
              {isDir ? (
                isOpen ? (
                  <ChevronDown className="w-3.5 h-3.5 text-[var(--fg-faint)] shrink-0" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-[var(--fg-faint)] shrink-0" />
                )
              ) : (
                <span className="w-3.5 shrink-0" />
              )}
              {isDir ? (
                <Folder className="w-4 h-4 text-[var(--fg-muted)] shrink-0" />
              ) : (
                <FileCode2 className="w-4 h-4 text-[var(--fg-faint)] shrink-0" />
              )}
              <span className="text-[13px] text-[var(--fg)] truncate">{node.name}</span>
            </button>
            <button
              type="button"
              onClick={() => setActionNode(node)}
              className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--fg-faint)] hover:text-[var(--fg)] cursor-pointer shrink-0"
            >
              <MoreHorizontal className="w-4 h-4" />
            </button>
          </div>
          {isDir && isOpen && node.children && renderTreeNodes(node.children, depth + 1)}
        </div>
      );
    });
  };

  // Fullscreen File / Diff Sub-View (clean slide-in feel)
  if (activeViewer) {
    const isDiff = activeViewer.kind === 'diff';
    const lines = isDiff ? activeViewer.diff.split('\n') : activeViewer.content.split('\n');
    return (
      <div className="h-full flex flex-col bg-[var(--bg)] anim-enter">
        <div className="px-3 h-12 flex items-center justify-between gap-2 border-b border-[var(--line)] shrink-0">
          <button
            type="button"
            onClick={() => {
              setActiveViewer(null);
              setEditing(false);
            }}
            className="inline-flex items-center gap-1 text-xs font-medium text-[var(--fg)] cursor-pointer shrink-0"
          >
            <ChevronLeft className="w-4 h-4 text-[var(--fg-muted)]" />
            <span>返回</span>
          </button>
          <span className="text-xs font-mono text-[var(--fg)] truncate px-2">{activeViewer.path}</span>
          <div className="flex items-center gap-1 shrink-0">
            {isDiff ? (
              <>
                <button
                  type="button"
                  onClick={() => setWrapLines((w) => !w)}
                  className={`px-2 py-1 rounded-lg text-[11px] cursor-pointer ${
                    wrapLines ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'bg-[var(--surface-2)] text-[var(--fg-muted)]'
                  }`}
                >
                  换行
                </button>
                <button
                  type="button"
                  onClick={() => void openFileViewer(activeViewer.path)}
                  className="px-2.5 py-1 rounded-lg bg-[var(--surface-2)] text-[11px] text-[var(--fg)] cursor-pointer"
                >
                  看原文
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    if (!window.confirm(`确定撤销 ${activeViewer.path} 的未提交改动吗？`)) return;
                    try {
                      if (!previewMock) {
                        await client.revertGitFile(workspace.id, activeViewer.path);
                        onRefreshGit();
                      }
                      setActiveViewer(null);
                      onToast('已撤销该文件改动');
                    } catch (err) {
                      onToast(err instanceof Error ? err.message : '撤销改动失败');
                    }
                  }}
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer"
                  title="撤销改动"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
              </>
            ) : editing ? (
              <button
                type="button"
                onClick={() => void handleSaveFile()}
                className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-[var(--cta-bg)] text-[var(--cta-fg)] text-xs font-medium cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                <span>保存</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => onAskAboutFile(activeViewer.path)}
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--accent)] hover:bg-[var(--accent-soft)] cursor-pointer"
                  title="让助手分析"
                >
                  <Sparkles className="w-4 h-4" />
                </button>
                {!activeViewer.isBinary && (
                  <button
                    type="button"
                    onClick={() => setEditing(true)}
                    className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--fg)] hover:bg-[var(--surface-2)] cursor-pointer"
                    title="编辑"
                  >
                    <Edit3 className="w-4 h-4" />
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-auto dark-scroll bg-[var(--code-bg)]">
          {!isDiff && editing ? (
            <textarea
              value={editDraft}
              onChange={(e) => setEditDraft(e.target.value)}
              spellCheck={false}
              className="w-full h-full p-4 bg-transparent text-[var(--fg)] font-mono text-xs leading-relaxed focus:outline-none resize-none"
            />
          ) : (
            <div className="py-2 font-mono text-[12px] leading-[1.6]">
              {lines.map((line, i) => {
                const isAdd = isDiff && line.startsWith('+') && !line.startsWith('+++');
                const isDel = isDiff && line.startsWith('-') && !line.startsWith('---');
                const isHunk = isDiff && line.startsWith('@@');
                return (
                  <div
                    key={i}
                    className={`flex px-3 ${
                      isAdd
                        ? 'bg-[var(--live-soft)] text-[var(--live)]'
                        : isDel
                        ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
                        : isHunk
                        ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'text-[var(--fg)]'
                    }`}
                  >
                    {!isDiff && (
                      <span className="w-9 pr-3 text-right text-[var(--fg-faint)] select-none shrink-0">
                        {i + 1}
                      </span>
                    )}
                    <span className={wrapLines ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'}>
                      {line || ' '}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col overflow-hidden">
      {/* Sub-toolbar: Diff vs All Files + Quick Create */}
      <div className="px-4 py-2.5 flex items-center justify-between gap-2 shrink-0">
        {filesOnly ? (
          <div className="min-w-0 flex items-center gap-1.5 text-xs font-medium text-[var(--fg-muted)]">
            <Folder className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate font-mono">{workspace.path}</span>
          </div>
        ) : (
          <div className="inline-flex p-0.5 rounded-xl bg-[var(--surface-1)] border border-[var(--line)]">
            <button
              type="button"
              onClick={() => setSubTab('diff')}
              className={`px-3 py-1 rounded-[10px] text-xs font-medium transition cursor-pointer ${
                subTab === 'diff' ? 'bg-[var(--surface-3)] text-[var(--fg)]' : 'text-[var(--fg-muted)]'
              }`}
            >
              待审改动{gitFiles.length > 0 ? ` (${gitFiles.length})` : ''}
            </button>
            <button
              type="button"
              onClick={() => setSubTab('files')}
              className={`px-3 py-1 rounded-[10px] text-xs font-medium transition cursor-pointer ${
                subTab === 'files' ? 'bg-[var(--surface-3)] text-[var(--fg)]' : 'text-[var(--fg-muted)]'
              }`}
            >
              全部文件
            </button>
          </div>
        )}

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setCreateModal({ kind: 'file', baseDir: '' })}
            title="新建文件"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--fg-muted)] hover:bg-[var(--surface-2)] hover:text-[var(--fg)] cursor-pointer"
          >
            <FilePlus className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setCreateModal({ kind: 'directory', baseDir: '' })}
            title="新建文件夹"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--fg-muted)] hover:bg-[var(--surface-2)] hover:text-[var(--fg)] cursor-pointer"
          >
            <FolderPlus className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => {
              void loadTree();
              onRefreshGit();
            }}
            title="刷新"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--fg-muted)] hover:bg-[var(--surface-2)] hover:text-[var(--fg)] cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto no-scrollbar px-4 pb-6 space-y-3">
        {subTab === 'diff' ? (
          gitFiles.length === 0 ? (
            <div className="py-16 text-center space-y-2">
              <div className="text-sm font-medium text-[var(--fg)]">工作区很干净</div>
              <div className="text-xs text-[var(--fg-muted)]">当前没有未提交的代码改动</div>
              <button
                type="button"
                onClick={() => setSubTab('files')}
                className="mt-2 px-4 py-2 rounded-xl bg-[var(--surface-2)] text-xs font-medium text-[var(--fg)] cursor-pointer"
              >
                浏览全部文件
              </button>
            </div>
          ) : (
            <div className="grouped-list">
              {gitFiles.map((f) => {
                const st = f.status.trim() || 'M';
                const badgeCls =
                  st.includes('A') || st.includes('?')
                    ? 'bg-[var(--live-soft)] text-[var(--live)]'
                    : st.includes('D')
                    ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
                    : 'bg-[var(--warn-soft)] text-[var(--warn)]';
                return (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => void openDiffViewer(f.path)}
                    className="grouped-row w-full px-4 py-3.5 flex items-center justify-between gap-3 text-left hover:bg-[var(--surface-2)] transition cursor-pointer pressable"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span
                        className={`w-6 h-6 rounded-md text-[11px] font-mono font-bold flex items-center justify-center shrink-0 ${badgeCls}`}
                      >
                        {st.slice(0, 1)}
                      </span>
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium text-[var(--fg)] truncate">
                          {f.path.split('/').pop()}
                        </div>
                        <div className="text-[11px] font-mono text-[var(--fg-muted)] truncate">{f.path}</div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {(f.additions !== undefined || f.deletions !== undefined) && (
                        <span className="text-[11px] font-mono">
                          <span className="text-[var(--live)]">+{f.additions ?? 0}</span>{' '}
                          <span className="text-[var(--danger)]">-{f.deletions ?? 0}</span>
                        </span>
                      )}
                      <ChevronRight className="w-4 h-4 text-[var(--fg-faint)]" />
                    </div>
                  </button>
                );
              })}
            </div>
          )
        ) : (
          <>
            {/* Search bar */}
            <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-[var(--surface-1)] border border-[var(--line)]">
              <Search className="w-3.5 h-3.5 text-[var(--fg-faint)] shrink-0" />
              <input
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                placeholder={searchMode === 'filename' ? '搜索文件名...' : '全文搜索代码 (rg)...'}
                className="flex-1 min-w-0 bg-transparent text-xs text-[var(--fg)] placeholder-[var(--fg-faint)] focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setSearchMode((m) => (m === 'filename' ? 'content' : 'filename'))}
                className="px-2 py-0.5 rounded-md bg-[var(--surface-2)] text-[11px] text-[var(--fg-muted)] shrink-0 cursor-pointer"
              >
                {searchMode === 'filename' ? '文件名' : '内容'}
              </button>
            </div>

            {searchQ.trim() ? (
              <div className="grouped-list">
                {searchHits.length === 0 ? (
                  <div className="p-6 text-center text-xs text-[var(--fg-muted)]">无匹配结果</div>
                ) : (
                  searchHits.map((h, i) => (
                    <button
                      key={`${h.path}-${i}`}
                      type="button"
                      onClick={() => void openFileViewer(h.path)}
                      className="grouped-row w-full px-4 py-3 text-left hover:bg-[var(--surface-2)] cursor-pointer"
                    >
                      <div className="text-xs font-mono text-[var(--fg)] truncate">
                        {h.path}
                        {h.line ? `:${h.line}` : ''}
                      </div>
                      {h.text && <div className="text-[11px] text-[var(--fg-muted)] truncate mt-0.5">{h.text}</div>}
                    </button>
                  ))
                )}
              </div>
            ) : (
              <div className="grouped-list">{renderTreeNodes(tree)}</div>
            )}
          </>
        )}
      </div>

      {/* Context Action Sheet for Tree Item */}
      {actionNode && (
        <div
          onClick={() => setActionNode(null)}
          className="fixed top-0 right-0 bottom-0 left-0 bg-black/55 z-50 flex items-end justify-center p-3"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl bg-[var(--surface-2)] border border-[var(--line-strong)] overflow-hidden anim-enter"
          >
            <div className="px-4 py-3 border-b border-[var(--line)] flex items-center justify-between">
              <span className="text-xs font-mono text-[var(--fg-muted)] truncate">{actionNode.path}</span>
              <button type="button" onClick={() => setActionNode(null)} className="text-[var(--fg-faint)]">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="divide-y divide-[var(--line)] text-sm">
              {actionNode.type === 'file' && (
                <button
                  type="button"
                  onClick={() => {
                    onAskAboutFile(actionNode.path);
                    setActionNode(null);
                  }}
                  className="w-full px-4 py-3.5 text-left text-[var(--fg)] hover:bg-[var(--surface-3)] cursor-pointer"
                >
                  让助手分析此文件
                </button>
              )}
              {actionNode.type === 'directory' && (
                <button
                  type="button"
                  onClick={() => {
                    setCreateModal({ kind: 'file', baseDir: actionNode.path });
                    setActionNode(null);
                  }}
                  className="w-full px-4 py-3.5 text-left text-[var(--fg)] hover:bg-[var(--surface-3)] cursor-pointer"
                >
                  在此目录下新建文件
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setRenameTarget(actionNode.path);
                  setRenameValue(actionNode.path);
                  setActionNode(null);
                }}
                className="w-full px-4 py-3.5 text-left text-[var(--fg)] hover:bg-[var(--surface-3)] cursor-pointer"
              >
                重命名 / 移动
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = actionNode.path;
                  if (!window.confirm(`确定删除 ${target} 吗？`)) return;
                  void handleDeleteEntry(target);
                }}
                className="w-full px-4 py-3.5 text-left text-[var(--danger)] hover:bg-[var(--danger-soft)] flex items-center gap-2 cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
                <span>删除</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Create Modal */}
      {createModal && (
        <div
          onClick={() => setCreateModal(null)}
          className="fixed top-0 right-0 bottom-0 left-0 bg-black/55 z-50 flex items-center justify-center p-5"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl bg-[var(--surface-2)] border border-[var(--line-strong)] p-4 space-y-3 anim-enter"
          >
            <div className="text-sm font-semibold text-[var(--fg)]">
              {createModal.kind === 'file' ? '新建文件' : '新建文件夹'}
            </div>
            <input
              autoFocus
              value={createName}
              onChange={(e) => setCreateName(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void handleCreateEntry()}
              placeholder={createModal.kind === 'file' ? '例如 src/utils.ts' : '例如 src/hooks'}
              className="w-full px-3 py-2.5 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] text-xs font-mono text-[var(--fg)] focus:outline-none"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCreateModal(null)}
                className="px-3.5 py-2 rounded-xl bg-[var(--surface-3)] text-xs text-[var(--fg)] cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleCreateEntry()}
                className="px-4 py-2 rounded-xl bg-[var(--cta-bg)] text-[var(--cta-fg)] text-xs font-medium cursor-pointer"
              >
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Rename Modal */}
      {renameTarget && (
        <div
          onClick={() => setRenameTarget(null)}
          className="fixed top-0 right-0 bottom-0 left-0 bg-black/55 z-50 flex items-center justify-center p-5"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl bg-[var(--surface-2)] border border-[var(--line-strong)] p-4 space-y-3 anim-enter"
          >
            <div className="text-sm font-semibold text-[var(--fg)]">重命名 / 移动</div>
            <input
              autoFocus
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void handleRenameEntry()}
              className="w-full px-3 py-2.5 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] text-xs font-mono text-[var(--fg)] focus:outline-none"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="px-3.5 py-2 rounded-xl bg-[var(--surface-3)] text-xs text-[var(--fg)] cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleRenameEntry()}
                className="px-4 py-2 rounded-xl bg-[var(--cta-bg)] text-[var(--cta-fg)] text-xs font-medium cursor-pointer"
              >
                确认
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
