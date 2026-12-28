import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  ExecutionMode,
  PolicyValidationResult,
  WorkspacePolicy,
  WorkspaceRecord,
} from '@kalicode/shared';
import type { ConfigStore } from '../config/store.js';
import { WorkspacePolicyEngine, resolveCanonicalPath } from './policy.js';

const execFileAsync = promisify(execFile);

function makeWorkspaceId(realPath: string): string {
  return 'ws_' + crypto.createHash('sha1').update(realPath).digest('hex').slice(0, 12);
}

async function inspectGit(dir: string): Promise<{ gitBranch?: string; dirtyCount?: number }> {
  if (!fs.existsSync(path.join(dir, '.git'))) return {};
  try {
    const [{ stdout: branchOut }, { stdout: statusOut }] = await Promise.all([
      execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, timeout: 3000 }),
      execFileAsync('git', ['status', '--porcelain'], { cwd: dir, timeout: 3000 }),
    ]);
    const lines = statusOut.split('\n').filter((l) => l.trim().length > 0);
    return {
      gitBranch: branchOut.trim() || 'HEAD',
      dirtyCount: lines.length,
    };
  } catch {
    return {};
  }
}

export class WorkspaceManager {
  public readonly policyEngine = new WorkspacePolicyEngine();

  constructor(private readonly store: ConfigStore) {}

  getPolicy(): WorkspacePolicy {
    return this.store.get().workspacePolicy;
  }

  updatePolicy(patch: Partial<WorkspacePolicy>): WorkspacePolicy {
    const updated = this.store.update({
      workspacePolicy: {
        ...this.store.get().workspacePolicy,
        ...patch,
      },
    });
    return updated.workspacePolicy;
  }

  validatePath(rawPath: string, opts?: { mustExist?: boolean; kind?: 'code' | 'readonly-media' }): PolicyValidationResult {
    return this.policyEngine.validatePath(rawPath, this.getPolicy(), opts);
  }

  /** Lightweight workspace list without spawning git subprocesses (for background target scanning). */
  listWorkspacesLight(): WorkspaceRecord[] {
    const cfg = this.store.get();
    const policy = cfg.workspacePolicy;
    const result: WorkspaceRecord[] = [];
    for (const ws of Object.values(cfg.workspaces)) {
      if (ws.kind === 'quick-chat') continue;
      const check = this.policyEngine.validatePath(ws.path, policy, { mustExist: true, kind: ws.kind });
      if (!check.allowed) continue;
      result.push(ws);
    }
    return result;
  }

  async listWorkspaces(): Promise<WorkspaceRecord[]> {
    const cfg = this.store.get();
    const policy = cfg.workspacePolicy;
    const map: Record<string, WorkspaceRecord> = { ...cfg.workspaces };
    let mutated = false;

    // Auto-discover direct subdirectories under allowedRoots
    for (const root of policy.allowedRoots) {
      if (!fs.existsSync(root)) continue;
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'quick-code') continue;
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const full = path.join(root, entry.name);
        const check = this.policyEngine.validatePath(full, policy, { mustExist: true, kind: 'code' });
        if (!check.allowed || !check.realPath) continue;

        const id = makeWorkspaceId(check.realPath);
        if (!map[id]) {
          map[id] = {
            id,
            name: entry.name,
            path: check.realPath,
            kind: 'code',
            pinned: false,
            lastOpenedAt: 0,
            defaultRuntime: 'claude-code',
            defaultModelProfileId: this.store.getModelProfile().id,
            defaultPermissionMode: cfg.defaultPermissionMode ?? 'bypassPermissions',
          };
          mutated = true;
        }
      }
    }

    // Filter out workspaces that no longer exist or violate updated policy
    const validRecords: WorkspaceRecord[] = [];
    for (const ws of Object.values(map)) {
      if (ws.kind === 'quick-chat') {
        if (!fs.existsSync(ws.path)) fs.mkdirSync(ws.path, { recursive: true });
        validRecords.push({ ...ws, gitBranch: undefined, dirtyCount: 0 });
        continue;
      }
      const check = this.policyEngine.validatePath(ws.path, policy, { mustExist: true, kind: ws.kind });
      if (!check.allowed) continue;
      const gitInfo = await inspectGit(ws.path);
      validRecords.push({
        ...ws,
        gitBranch: gitInfo.gitBranch,
        dirtyCount: gitInfo.dirtyCount,
      });
    }

    if (mutated) {
      this.store.update({ workspaces: map });
    }

    validRecords.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.lastOpenedAt !== b.lastOpenedAt) return b.lastOpenedAt - a.lastOpenedAt;
      return a.name.localeCompare(b.name);
    });

    return validRecords;
  }

  getWorkspace(id: string): WorkspaceRecord | undefined {
    const ws = this.store.get().workspaces[id];
    if (!ws) return undefined;
    if (ws.kind === 'quick-chat') {
      if (!fs.existsSync(ws.path)) fs.mkdirSync(ws.path, { recursive: true });
      return ws;
    }
    const check = this.policyEngine.validatePath(ws.path, this.getPolicy(), { mustExist: true, kind: ws.kind });
    if (!check.allowed) return undefined;
    return ws;
  }

  ensureQuickChatWorkspace(): WorkspaceRecord {
    const cfg = this.store.get();
    const existing = Object.values(cfg.workspaces).find((w) => w.kind === 'quick-chat');
    if (existing) {
      if (!fs.existsSync(existing.path)) fs.mkdirSync(existing.path, { recursive: true });
      return existing;
    }
    const dir = path.join(this.store.dataDir, 'quick-chat');
    fs.mkdirSync(dir, { recursive: true });
    const id = 'ws_quick_chat';
    const record: WorkspaceRecord = {
      id,
      name: 'Chat',
      path: dir,
      kind: 'quick-chat',
      pinned: false,
      lastOpenedAt: Date.now(),
      defaultRuntime: 'claude-code',
      defaultModelProfileId: this.store.getModelProfile().id,
      defaultPermissionMode: cfg.defaultPermissionMode ?? 'bypassPermissions',
    };
    this.store.update({
      workspaces: {
        ...cfg.workspaces,
        [id]: record,
      },
    });
    return record;
  }

  async createQuickCodeWorkspace(defaultRuntime = 'claude-code'): Promise<WorkspaceRecord> {
    const policy = this.getPolicy();
    const baseRoot = policy.allowedRoots[0];
    const quickRoot = path.join(baseRoot, 'quick-code');
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
    const suffix = crypto.randomBytes(2).toString('hex');
    const folderName = `${stamp}-${suffix}`;
    const targetPath = path.join(quickRoot, folderName);

    const check = this.policyEngine.validatePath(targetPath, policy, { mustExist: false, kind: 'code' });
    if (!check.allowed || !check.realPath) {
      throw new Error(check.reason ?? '路径未通过工作区策略校验');
    }

    fs.mkdirSync(check.realPath, { recursive: true });
    await execFileAsync('git', ['init', '-q'], { cwd: check.realPath, timeout: 5000 }).catch(() => {});

    const rec = await this.registerValidatedWorkspace(check.realPath, {
      name: folderName,
      kind: 'code',
    });
    if (defaultRuntime && rec.defaultRuntime !== defaultRuntime) {
      return this.updateWorkspaceMeta(rec.id, { defaultRuntime });
    }
    return rec;
  }

  async createWorkspace(params: {
    parentRoot?: string;
    name: string;
    gitInit?: boolean;
    defaultPermissionMode?: ExecutionMode;
  }): Promise<WorkspaceRecord> {
    const cleanName = params.name.trim().replace(/[\\/]+/g, '');
    if (!cleanName || cleanName === '.' || cleanName === '..') {
      throw new Error('无效的项目名称');
    }
    const policy = this.getPolicy();
    const root = params.parentRoot?.trim() || policy.allowedRoots[0];
    const targetPath = path.join(root, cleanName);

    const check = this.policyEngine.validatePath(targetPath, policy, { mustExist: false, kind: 'code' });
    if (!check.allowed || !check.realPath) {
      throw new Error(check.reason ?? '路径未通过工作区策略校验');
    }

    fs.mkdirSync(check.realPath, { recursive: true });
    if (params.gitInit === true && !fs.existsSync(path.join(check.realPath, '.git'))) {
      await execFileAsync('git', ['init', '-q'], { cwd: check.realPath, timeout: 5000 }).catch(() => {});
    }

    return this.registerValidatedWorkspace(check.realPath, {
      name: cleanName,
      defaultPermissionMode: params.defaultPermissionMode,
    });
  }

  async importWorkspace(params: {
    dirPath: string;
    name?: string;
    kind?: 'code' | 'readonly-media';
    defaultPermissionMode?: ExecutionMode;
  }): Promise<WorkspaceRecord> {
    const kind = params.kind ?? 'code';
    if (kind !== 'code' && kind !== 'readonly-media') {
      throw new Error('无效的工作区类型，仅支持 code 或 readonly-media');
    }
    const check = this.policyEngine.validatePath(params.dirPath, this.getPolicy(), {
      mustExist: true,
      kind,
    });
    if (!check.allowed || !check.realPath) {
      throw new Error(check.reason ?? '路径未通过工作区策略校验');
    }
    const stat = fs.statSync(check.realPath);
    if (!stat.isDirectory()) {
      throw new Error('所选路径不是目录');
    }
    return this.registerValidatedWorkspace(check.realPath, {
      name: params.name?.trim() || path.basename(check.realPath),
      kind,
      defaultPermissionMode: params.defaultPermissionMode,
    });
  }

  async cloneWorkspace(params: {
    parentRoot?: string;
    repoUrl: string;
    name?: string;
  }): Promise<WorkspaceRecord> {
    const url = params.repoUrl.trim();
    if (!url || !/^(https?:\/\/|git@|ssh:\/\/)/.test(url)) {
      throw new Error('仅支持 https:// 或 git@/ssh:// 格式的 Git 仓库地址');
    }
    const rawDerived =
      params.name?.trim() ||
      path
        .basename(url.replace(/\/+$/, ''))
        .replace(/\.git$/i, '');
    const derivedName = rawDerived.replace(/[\\/]+/g, '').trim();
    if (!derivedName || derivedName === '.' || derivedName === '..') throw new Error('无法解析仓库目录名');

    const root = params.parentRoot?.trim() || this.getPolicy().allowedRoots[0];
    const targetPath = path.join(root, derivedName);
    const check = this.policyEngine.validatePath(targetPath, this.getPolicy(), { mustExist: false, kind: 'code' });
    if (!check.allowed || !check.realPath) {
      throw new Error(check.reason ?? '目标目录未通过工作区策略校验');
    }
    if (fs.existsSync(check.realPath)) {
      throw new Error(`目录已存在：${check.realPath}`);
    }

    fs.mkdirSync(path.dirname(check.realPath), { recursive: true });
    await execFileAsync('git', ['clone', '--depth', '1', '--', url, check.realPath], { timeout: 120000 });

    return this.registerValidatedWorkspace(check.realPath, { name: derivedName });
  }

  private async registerValidatedWorkspace(
    realPath: string,
    opts: { name?: string; kind?: 'code' | 'readonly-media'; defaultPermissionMode?: ExecutionMode }
  ): Promise<WorkspaceRecord> {
    const canonical = resolveCanonicalPath(realPath).realPath;
    const id = makeWorkspaceId(canonical);
    const cfg = this.store.get();
    const existing = cfg.workspaces[id];
    const gitInfo = await inspectGit(canonical);

    const record: WorkspaceRecord = {
      id,
      name: opts.name ?? existing?.name ?? path.basename(canonical),
      path: canonical,
      kind: opts.kind ?? existing?.kind ?? 'code',
      pinned: existing?.pinned ?? false,
      lastOpenedAt: Date.now(),
      defaultRuntime: existing?.defaultRuntime ?? 'claude-code',
      defaultModelProfileId: existing?.defaultModelProfileId ?? this.store.getModelProfile().id,
      defaultPermissionMode:
        opts.defaultPermissionMode ?? existing?.defaultPermissionMode ?? cfg.defaultPermissionMode ?? 'bypassPermissions',
      ...gitInfo,
    };

    this.store.update({
      workspaces: {
        ...cfg.workspaces,
        [id]: record,
      },
    });
    return record;
  }

  updateWorkspaceMeta(
    id: string,
    patch: Partial<Pick<WorkspaceRecord, 'name' | 'pinned' | 'lastOpenedAt' | 'defaultModelProfileId' | 'defaultEffort' | 'defaultPermissionMode' | 'defaultRuntime'>> | Record<string, unknown>
  ): WorkspaceRecord {
    const cfg = this.store.get();
    const existing = cfg.workspaces[id];
    if (!existing) throw new Error(`工作区不存在：${id}`);

    // Only whitelisted metadata fields may be patched; never allow id/path/kind mutation.
    const raw = patch as Record<string, unknown>;
    const safe: Partial<Pick<WorkspaceRecord, 'name' | 'pinned' | 'lastOpenedAt' | 'defaultModelProfileId' | 'defaultEffort' | 'defaultPermissionMode' | 'defaultRuntime'>> = {};
    if (typeof raw.name === 'string' && raw.name.trim()) safe.name = raw.name.trim();
    if (typeof raw.pinned === 'boolean') safe.pinned = raw.pinned;
    if (typeof raw.lastOpenedAt === 'number' && Number.isFinite(raw.lastOpenedAt)) safe.lastOpenedAt = raw.lastOpenedAt;
    if (typeof raw.defaultModelProfileId === 'string') safe.defaultModelProfileId = raw.defaultModelProfileId;
    if (typeof raw.defaultEffort === 'string' && ['low', 'medium', 'high', 'max'].includes(raw.defaultEffort)) {
      safe.defaultEffort = raw.defaultEffort as WorkspaceRecord['defaultEffort'];
    }
    if (
      typeof raw.defaultPermissionMode === 'string' &&
      ['plan', 'acceptEdits', 'bypassPermissions', 'auto', 'manual', 'dontAsk'].includes(raw.defaultPermissionMode)
    ) {
      safe.defaultPermissionMode = raw.defaultPermissionMode as ExecutionMode;
    }
    if (typeof raw.defaultRuntime === 'string' && raw.defaultRuntime.trim()) safe.defaultRuntime = raw.defaultRuntime.trim();

    const updated: WorkspaceRecord = { ...existing, ...safe };
    this.store.update({
      workspaces: {
        ...cfg.workspaces,
        [id]: updated,
      },
    });
    return updated;
  }

  async renameWorkspace(
    id: string,
    newName: string,
    renameDir = false
  ): Promise<{ workspace: WorkspaceRecord; oldId: string }> {
    const cfg = this.store.get();
    const existing = cfg.workspaces[id];
    if (!existing) throw new Error(`工作区不存在：${id}`);

    const cleanName = newName.trim();
    if (!cleanName || cleanName === '.' || cleanName === '..') {
      throw new Error('项目名称不能为空或非法');
    }

    if (!renameDir) {
      const updated = this.updateWorkspaceMeta(id, { name: cleanName });
      return { workspace: updated, oldId: id };
    }

    if (/[\\/]/.test(cleanName)) {
      throw new Error('重命名磁盘目录时，项目名不能包含斜杠');
    }

    const parentDir = path.dirname(existing.path);
    const targetPath = path.join(parentDir, cleanName);
    if (targetPath === existing.path) {
      const updated = this.updateWorkspaceMeta(id, { name: cleanName });
      return { workspace: updated, oldId: id };
    }

    const check = this.policyEngine.validatePath(targetPath, this.getPolicy(), {
      mustExist: false,
      kind: existing.kind === 'quick-chat' ? 'code' : existing.kind,
    });
    if (!check.allowed || !check.realPath) {
      throw new Error(check.reason ?? '目标目录未通过安全策略校验');
    }
    if (fs.existsSync(check.realPath)) {
      throw new Error(`目标目录已存在：${check.realPath}`);
    }

    fs.renameSync(existing.path, check.realPath);
    const newId = makeWorkspaceId(check.realPath);
    const gitInfo = await inspectGit(check.realPath);
    const updated: WorkspaceRecord = {
      ...existing,
      id: newId,
      name: cleanName,
      path: check.realPath,
      ...gitInfo,
    };

    const nextMap = { ...cfg.workspaces };
    delete nextMap[id];
    nextMap[newId] = updated;
    this.store.update({ workspaces: nextMap });
    return { workspace: updated, oldId: id };
  }

  deleteWorkspace(id: string, deleteFiles = false): { removedId: string; deletedPath?: string; hiddenPath?: string } {
    const cfg = this.store.get();
    const existing = cfg.workspaces[id];
    if (!existing) throw new Error(`工作区不存在：${id}`);

    const nextMap = { ...cfg.workspaces };
    delete nextMap[id];

    if (!deleteFiles) {
      // Hide from auto-discovery by adding to custom deniedPaths (files remain untouched on disk)
      const nextDenied = Array.from(new Set([...cfg.workspacePolicy.deniedPaths, existing.path]));
      this.store.update({
        workspaces: nextMap,
        workspacePolicy: {
          ...cfg.workspacePolicy,
          deniedPaths: nextDenied,
        },
      });
      return { removedId: id, hiddenPath: existing.path };
    }

    // Strict safety guard before rm -rf: must pass policy AND be a strict child of an allowedRoot
    const policy = this.getPolicy();
    const check = this.policyEngine.validatePath(existing.path, policy, {
      mustExist: true,
      kind: existing.kind === 'quick-chat' ? 'code' : existing.kind,
    });
    if (!check.allowed || !check.realPath) {
      throw new Error(check.reason ?? '目标目录未通过安全删除校验');
    }

    const isStrictChildOfAllowedRoot = policy.allowedRoots.some((root) => {
      const resolvedRoot = resolveCanonicalPath(root).realPath;
      return check.realPath !== resolvedRoot && check.realPath!.startsWith(resolvedRoot + path.sep);
    });
    if (!isStrictChildOfAllowedRoot) {
      throw new Error('安全拦截：仅允许彻底删除受控工作区根目录下的子项目目录');
    }

    fs.rmSync(check.realPath, { recursive: true, force: true });
    this.store.update({ workspaces: nextMap });
    return { removedId: id, deletedPath: check.realPath };
  }
}
