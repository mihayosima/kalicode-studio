import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import chokidar, { type FSWatcher } from 'chokidar';
import type { FilePreviewResult, FileSearchHit, FileTreeNode, GitFileStatus } from '@kalicode/shared';
import type { WorkspaceManager } from '../workspace/manager.js';

const execFileAsync = promisify(execFile);

function lstatExists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

function parseGitPorcelainPath(rawPath: string): string {
  const arrowIdx = rawPath.lastIndexOf(' -> ');
  const candidate = arrowIdx >= 0 ? rawPath.slice(arrowIdx + 4) : rawPath;
  const trimmed = candidate.replace(/\r$/, '');
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
]);

export class FileAndGitService {
  private watchers = new Map<string, { watcher: FSWatcher; clearTimer: () => void }>();
  private changeListeners = new Set<(workspaceId: string, paths: string[]) => void>();

  constructor(private readonly wsManager: WorkspaceManager) {}

  onFsChanged(cb: (workspaceId: string, paths: string[]) => void): () => void {
    this.changeListeners.add(cb);
    return () => this.changeListeners.delete(cb);
  }

  ensureWatching(workspaceId: string): void {
    if (this.watchers.has(workspaceId)) return;
    const ws = this.wsManager.getWorkspace(workspaceId);
    if (!ws || ws.kind === 'quick-chat') return;

    let pending = new Set<string>();
    let timer: NodeJS.Timeout | undefined;
    const flush = () => {
      timer = undefined;
      if (pending.size === 0) return;
      const list = Array.from(pending);
      pending = new Set();
      for (const cb of this.changeListeners) cb(workspaceId, list);
    };

    const watcher = chokidar.watch(ws.path, {
      ignored: (p) => {
        const base = path.basename(p);
        return IGNORED_DIRS.has(base);
      },
      ignoreInitial: true,
      depth: 4,
    });

    const onEvent = (fullPath: string) => {
      const rel = path.relative(ws.path, fullPath).replace(/\\/g, '/');
      pending.add(rel);
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, 350);
    };

    watcher.on('add', onEvent).on('change', onEvent).on('unlink', onEvent);
    this.watchers.set(workspaceId, {
      watcher,
      clearTimer: () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        pending.clear();
      },
    });
  }

  async closeWatcher(workspaceId: string): Promise<void> {
    const entry = this.watchers.get(workspaceId);
    if (!entry) return;
    this.watchers.delete(workspaceId);
    entry.clearTimer();
    await entry.watcher.close().catch(() => {});
  }

  async closeAllWatchers(): Promise<void> {
    const entries = Array.from(this.watchers.values());
    this.watchers.clear();
    for (const entry of entries) {
      entry.clearTimer();
      await entry.watcher.close().catch(() => {});
    }
  }

  async getFileTree(workspaceId: string, maxDepth = 4): Promise<FileTreeNode[]> {
    const ws = this.wsManager.getWorkspace(workspaceId);
    if (!ws) throw new Error(`工作区不存在或不符合策略：${workspaceId}`);

    const gitStatuses = new Map<string, string>();
    for (const item of await this.getGitStatus(workspaceId)) {
      gitStatuses.set(item.path, item.status);
    }

    const walk = (dir: string, depth: number): FileTreeNode[] => {
      if (depth > maxDepth) return [];
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return [];
      }

      const nodes: FileTreeNode[] = [];
      for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const rel = path.relative(ws.path, full).replace(/\\/g, '/');
        if (entry.isDirectory()) {
          nodes.push({
            name: entry.name,
            path: rel,
            type: 'directory',
            children: walk(full, depth + 1),
          });
        } else if (entry.isFile()) {
          let size: number | undefined;
          try {
            size = fs.statSync(full).size;
          } catch {
            // ignore
          }
          nodes.push({
            name: entry.name,
            path: rel,
            type: 'file',
            size,
            gitStatus: gitStatuses.get(rel),
          });
        }
      }

      nodes.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return nodes;
    };

    return walk(ws.path, 0);
  }

  readFile(workspaceId: string, relPath: string): { path: string; content: string; size: number; isBinary: boolean } {
    const ws = this.wsManager.getWorkspace(workspaceId);
    if (!ws) throw new Error(`工作区不存在：${workspaceId}`);
    const full = this.wsManager.policyEngine.resolveScopedFile(ws.path, relPath, this.wsManager.getPolicy());
    const stat = fs.statSync(full);
    if (!stat.isFile()) throw new Error('目标不是普通文件');
    if (stat.size > 1024 * 1024) {
      throw new Error(`文件过大 (${(stat.size / 1024 / 1024).toFixed(1)}MB)，超过在线阅读上限 1MB`);
    }
    const buf = fs.readFileSync(full);
    const isBinary = buf.subarray(0, 512).includes(0);
    return {
      path: path.relative(ws.path, full).replace(/\\/g, '/'),
      content: isBinary ? buf.toString('base64') : buf.toString('utf-8'),
      size: stat.size,
      isBinary,
    };
  }

  previewPath(rawInput: string, workspaceId?: string): FilePreviewResult {
    const cleaned = this.normalizePreviewPath(rawInput);
    if (!cleaned) throw new Error('文件路径不能为空');

    const ws = workspaceId ? this.wsManager.getWorkspace(workspaceId) : undefined;
    const policy = this.wsManager.getPolicy();
    let candidate: string;
    if (cleaned.startsWith('~/')) {
      candidate = path.resolve(os.homedir(), cleaned.slice(2));
    } else if (path.isAbsolute(cleaned)) {
      candidate = path.resolve(cleaned);
    } else if (ws) {
      candidate = path.resolve(ws.path, cleaned);
    } else {
      candidate = path.resolve(os.homedir(), cleaned);
    }

    let resolved: string;
    try {
      const realResolved = fs.existsSync(candidate) ? fs.realpathSync(candidate) : candidate;
      const denied = this.wsManager.policyEngine.findDeniedPath(realResolved, policy);
      if (denied) {
        throw new Error(`安全拦截：禁止预览受保护路径 (${denied})`);
      }
      if (ws && !path.isAbsolute(cleaned)) {
        resolved = this.wsManager.policyEngine.resolveScopedFile(ws.path, cleaned, policy);
      } else {
        resolved = realResolved;
      }
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }

    if (!fs.existsSync(resolved)) {
      throw new Error(`文件不存在：${cleaned}`);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`目标不是文件：${cleaned}`);
    }

    const ext = path.extname(resolved).toLowerCase();
    const imageMimeMap: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.bmp': 'image/bmp',
    };

    let workspaceRelativePath: string | undefined;
    if (ws) {
      const wsRoot = path.resolve(ws.path);
      const rel = path.relative(wsRoot, resolved);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        workspaceRelativePath = rel.replace(/\\/g, '/');
      }
    }

    const displayPath = workspaceRelativePath ?? resolved;
    const name = path.basename(resolved);

    if (imageMimeMap[ext]) {
      if (stat.size > 4 * 1024 * 1024) {
        throw new Error(`图片过大 (${(stat.size / 1024 / 1024).toFixed(1)}MB)，超过在线预览上限 4MB`);
      }
      const buf = fs.readFileSync(resolved);
      return {
        ok: true,
        path: resolved,
        displayPath,
        name,
        workspaceRelativePath,
        kind: 'image',
        mimeType: imageMimeMap[ext],
        size: stat.size,
        content: buf.toString('base64'),
      };
    }

    const maxBytes = 512 * 1024;
    const readLen = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(readLen);
    if (readLen > 0) {
      const fd = fs.openSync(resolved, 'r');
      try {
        fs.readSync(fd, buf, 0, readLen, 0);
      } finally {
        fs.closeSync(fd);
      }
    }
    const isBinary = buf.subarray(0, 512).includes(0);
    if (isBinary) {
      return {
        ok: true,
        path: resolved,
        displayPath,
        name,
        workspaceRelativePath,
        kind: 'binary',
        mimeType: 'application/octet-stream',
        size: stat.size,
        content: '',
      };
    }

    const isMd = ext === '.md' || ext === '.mdx' || ext === '.markdown';
    return {
      ok: true,
      path: resolved,
      displayPath,
      name,
      workspaceRelativePath,
      kind: isMd ? 'markdown' : 'text',
      mimeType: isMd ? 'text/markdown' : 'text/plain',
      size: stat.size,
      content: buf.toString('utf-8'),
      truncated: stat.size > maxBytes,
    };
  }

  private normalizePreviewPath(raw: string): string {
    let p = (raw || '').trim();
    if (!p) return '';
    if (p.startsWith('file://')) {
      p = p.replace(/^file:\/\/\/?/, '/');
      try {
        p = decodeURIComponent(p);
      } catch {
        // ignore invalid percent-encoding
      }
    }
    // Strip trailing #L10 or :10 or :10:5 line suffixes if caller passed them
    p = p.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '');
    return p.trim();
  }

  private assertNotGitInternal(workspaceRoot: string, absPath: string, actionLabel: string): void {
    const rel = path.relative(workspaceRoot, absPath).replace(/\\/g, '/');
    if (rel === '.git' || rel.startsWith('.git/')) {
      throw new Error(`安全保护：禁止${actionLabel} .git 核心目录`);
    }
  }

  writeFile(workspaceId: string, relPath: string, content: string): { path: string; size: number } {
    const ws = this.wsManager.getWorkspace(workspaceId);
    if (!ws) throw new Error(`工作区不存在：${workspaceId}`);
    if (ws.kind === 'readonly-media') throw new Error('只读工作区禁止写入文件');
    const full = this.wsManager.policyEngine.resolveScopedFile(ws.path, relPath, this.wsManager.getPolicy());
    this.assertNotGitInternal(ws.path, full, '修改');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf-8');
    return {
      path: path.relative(ws.path, full).replace(/\\/g, '/'),
      size: Buffer.byteLength(content, 'utf-8'),
    };
  }

  createEntry(workspaceId: string, relPath: string, kind: 'file' | 'directory', content = ''): { path: string } {
    const ws = this.wsManager.getWorkspace(workspaceId);
    if (!ws) throw new Error(`工作区不存在：${workspaceId}`);
    if (ws.kind === 'readonly-media') throw new Error('只读工作区禁止创建文件');
    const clean = relPath.trim().replace(/^\/+/, '');
    if (!clean) throw new Error('名称不能为空');
    const policy = this.wsManager.getPolicy();
    const entry = this.wsManager.policyEngine.resolveScopedEntry(ws.path, clean, policy);
    this.assertNotGitInternal(ws.path, entry, '创建');
    if (lstatExists(entry)) throw new Error(`目标已存在：${clean}`);
    const full = this.wsManager.policyEngine.resolveScopedFile(ws.path, clean, policy);
    this.assertNotGitInternal(ws.path, full, '创建');

    if (kind === 'directory') {
      fs.mkdirSync(full, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf-8');
    }
    return { path: path.relative(ws.path, full).replace(/\\/g, '/') };
  }

  renameEntry(workspaceId: string, fromPath: string, toPath: string): { from: string; to: string } {
    const ws = this.wsManager.getWorkspace(workspaceId);
    if (!ws) throw new Error(`工作区不存在：${workspaceId}`);
    if (ws.kind === 'readonly-media') throw new Error('只读工作区禁止重命名');
    const policy = this.wsManager.getPolicy();
    const src = this.wsManager.policyEngine.resolveScopedEntry(ws.path, fromPath, policy);
    const dst = this.wsManager.policyEngine.resolveScopedEntry(ws.path, toPath, policy);
    if (path.resolve(src) === path.resolve(ws.path)) throw new Error('禁止重命名工作区根目录');
    this.assertNotGitInternal(ws.path, src, '重命名');
    this.assertNotGitInternal(ws.path, dst, '重命名到');
    if (!lstatExists(src)) throw new Error(`源路径不存在：${fromPath}`);
    if (lstatExists(dst)) throw new Error(`目标路径已存在：${toPath}`);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(src, dst);
    return {
      from: path.relative(ws.path, src).replace(/\\/g, '/'),
      to: path.relative(ws.path, dst).replace(/\\/g, '/'),
    };
  }

  deleteEntry(workspaceId: string, relPath: string): { deleted: string } {
    const ws = this.wsManager.getWorkspace(workspaceId);
    if (!ws) throw new Error(`工作区不存在：${workspaceId}`);
    if (ws.kind === 'readonly-media') throw new Error('只读工作区禁止删除');
    const full = this.wsManager.policyEngine.resolveScopedEntry(ws.path, relPath, this.wsManager.getPolicy());
    const rel = path.relative(ws.path, full).replace(/\\/g, '/');
    if (!rel || rel === '.' || rel === '.git' || rel.startsWith('.git/')) {
      throw new Error('安全保护：禁止删除工作区根目录或 .git 核心目录');
    }
    if (!lstatExists(full)) throw new Error(`目标不存在：${relPath}`);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) {
      fs.unlinkSync(full);
    } else {
      fs.rmSync(full, { recursive: true, force: true });
    }
    return { deleted: rel };
  }

  async searchWorkspace(workspaceId: string, query: string, mode: 'filename' | 'content'): Promise<FileSearchHit[]> {
    const ws = this.wsManager.getWorkspace(workspaceId);
    if (!ws) throw new Error(`工作区不存在：${workspaceId}`);
    const q = query.trim();
    if (!q) return [];

    if (mode === 'content') {
      try {
        const { stdout } = await execFileAsync(
          'rg',
          ['--null', '--no-heading', '--line-number', '--max-count', '4', '--max-filesize', '512K', '-i', '--', q, '.'],
          { cwd: ws.path, timeout: 6000, maxBuffer: 512 * 1024 }
        );
        const hits: FileSearchHit[] = [];
        for (const line of stdout.split('\n')) {
          if (!line.trim()) continue;
          const nul = line.indexOf('\0');
          if (nul < 0) continue;
          const rest = line.slice(nul + 1);
          const colon = rest.indexOf(':');
          if (colon < 0) continue;
          const filePath = line.slice(0, nul).replace(/^\.\//, '');
          const lineNum = Number(rest.slice(0, colon));
          const text = rest.slice(colon + 1).trim().slice(0, 160);
          hits.push({ path: filePath, matchType: 'content', line: lineNum, text });
          if (hits.length >= 60) break;
        }
        return hits;
      } catch {
        return [];
      }
    }

    // Fuzzy filename search across tree
    const tree = await this.getFileTree(workspaceId, 6);
    const hits: FileSearchHit[] = [];
    const ql = q.toLowerCase();
    const visit = (nodes: FileTreeNode[]) => {
      for (const n of nodes) {
        if (n.type === 'file' && n.path.toLowerCase().includes(ql)) {
          hits.push({ path: n.path, matchType: 'filename' });
          if (hits.length >= 60) return;
        }
        if (n.children) visit(n.children);
      }
    };
    visit(tree);
    return hits;
  }

  async getGitStatus(workspaceId: string): Promise<GitFileStatus[]> {
    const ws = this.wsManager.getWorkspace(workspaceId);
    if (!ws || !fs.existsSync(path.join(ws.path, '.git'))) return [];
    try {
      const { stdout } = await execFileAsync('git', ['status', '--porcelain'], {
        cwd: ws.path,
        timeout: 4000,
      });
      const result: GitFileStatus[] = [];
      for (const line of stdout.split('\n')) {
        if (line.length < 4) continue;
        const x = line[0];
        const y = line[1];
        const filePath = parseGitPorcelainPath(line.slice(3));
        const status = (x !== ' ' ? x : y) || '?';
        result.push({
          path: filePath,
          status: status === '?' ? 'U' : status,
          staged: x !== ' ' && x !== '?',
        });
      }
      return result;
    } catch {
      return [];
    }
  }

  async getGitDiff(workspaceId: string, filePath?: string): Promise<string> {
    const ws = this.wsManager.getWorkspace(workspaceId);
    if (!ws || !fs.existsSync(path.join(ws.path, '.git'))) return '';
    let relPath: string | undefined;
    if (filePath) {
      const full = this.wsManager.policyEngine.resolveScopedFile(ws.path, filePath, this.wsManager.getPolicy());
      relPath = path.relative(ws.path, full);
    }
    try {
      const args = ['diff', 'HEAD'];
      if (relPath) args.push('--', relPath);
      const { stdout } = await execFileAsync('git', args, {
        cwd: ws.path,
        timeout: 5000,
        maxBuffer: 2 * 1024 * 1024,
      });
      if (stdout.trim()) return stdout;

      // Fallback for untracked file or unborn HEAD
      if (relPath) {
        const read = this.readFile(workspaceId, relPath);
        if (!read.isBinary) {
          const lines = read.content.split('\n').map((l) => '+' + l).join('\n');
          return `--- /dev/null\n+++ b/${read.path}\n@@ -0,0 +1,${read.content.split('\n').length} @@\n${lines}`;
        }
      }
      return '';
    } catch {
      // Unborn HEAD fallback
      try {
        const args = ['diff'];
        if (relPath) args.push('--', relPath);
        const { stdout } = await execFileAsync('git', args, { cwd: ws.path, timeout: 4000 });
        return stdout;
      } catch {
        return '';
      }
    }
  }

  async revertFile(workspaceId: string, filePath: string): Promise<void> {
    const ws = this.wsManager.getWorkspace(workspaceId);
    if (!ws || !fs.existsSync(path.join(ws.path, '.git'))) {
      throw new Error('当前工作区未初始化 Git');
    }
    if (ws.kind === 'readonly-media') throw new Error('只读工作区禁止还原文件');
    const full = this.wsManager.policyEngine.resolveScopedFile(ws.path, filePath, this.wsManager.getPolicy());
    const rel = path.relative(ws.path, full);
    await execFileAsync('git', ['checkout', '--', rel], { cwd: ws.path, timeout: 5000 });
  }
}
