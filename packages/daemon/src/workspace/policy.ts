import fs from 'node:fs';
import path from 'node:path';
import type { PolicyValidationResult, WorkspacePolicy } from '@kalicode/shared';

interface MountEntry {
  mountPoint: string;
  fsType: string;
  options: string[];
}

const UNSAFE_CODE_FS_TYPES = new Set(['sdcardfs', 'vfat', 'exfat', 'fat32', 'msdos', 'fuseblk']);

let cachedMounts: { at: number; entries: MountEntry[] } | null = null;
const MOUNTS_CACHE_TTL_MS = 15_000;

function readMounts(): MountEntry[] {
  if (process.platform !== 'linux') return [];
  const now = Date.now();
  if (cachedMounts && now - cachedMounts.at < MOUNTS_CACHE_TTL_MS) {
    return cachedMounts.entries;
  }
  try {
    const content = fs.readFileSync('/proc/mounts', 'utf-8');
    const entries: MountEntry[] = [];
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split(' ');
      if (parts.length < 4) continue;
      entries.push({
        mountPoint: parts[1].replace(/\\040/g, ' '),
        fsType: parts[2],
        options: parts[3].split(','),
      });
    }
    // Longest mount point first for most-specific match
    entries.sort((a, b) => b.mountPoint.length - a.mountPoint.length);
    cachedMounts = { at: now, entries };
    return entries;
  } catch {
    return cachedMounts?.entries ?? [];
  }
}

function normalizePath(p: string): string {
  const resolved = path.resolve(p);
  if (resolved.length > 1 && resolved.endsWith(path.sep)) {
    return resolved.slice(0, -1);
  }
  return resolved;
}

function isSameOrChild(candidate: string, parent: string): boolean {
  const c = normalizePath(candidate);
  const p = normalizePath(parent);
  if (p === path.sep) return true;
  return c === p || c.startsWith(p + path.sep);
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

const MAX_SYMLINK_DEPTH = 40;

/**
 * Resolves realpath even if the leaf directory doesn't exist yet.
 * Resolves symlinks component-by-component (including dangling symlinks),
 * so a symlink can never be mistaken for an ordinary in-workspace path.
 */
export function resolveCanonicalPath(targetPath: string): { realPath: string; exists: boolean; symlinked: boolean } {
  const normalized = normalizePath(targetPath);
  let segments = normalized.split(path.sep).filter(Boolean);
  let current: string = path.sep;
  let symlinked = false;
  let symlinkCount = 0;

  while (segments.length > 0) {
    const seg = segments.shift()!;
    if (seg === '.' || seg === '') continue;
    if (seg === '..') {
      current = path.dirname(current);
      continue;
    }

    const next = path.join(current, seg);
    const st = lstatOrNull(next);
    if (!st) {
      const restPath = normalizePath(path.join(current, seg, ...segments));
      return { realPath: restPath, exists: false, symlinked };
    }

    if (st.isSymbolicLink()) {
      symlinked = true;
      symlinkCount++;
      if (symlinkCount > MAX_SYMLINK_DEPTH) {
        throw new Error(`符号链接层级过多：${targetPath}`);
      }
      let linkTarget: string;
      try {
        linkTarget = fs.readlinkSync(next);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          return { realPath: normalizePath(path.join(current, seg, ...segments)), exists: false, symlinked };
        }
        throw err;
      }
      const resolvedTarget = path.isAbsolute(linkTarget) ? linkTarget : path.resolve(current, linkTarget);
      const targetSegments = normalizePath(resolvedTarget).split(path.sep).filter(Boolean);
      segments = [...targetSegments, ...segments];
      current = path.sep;
      continue;
    }

    if (!st.isDirectory() && segments.length > 0) {
      return { realPath: normalizePath(path.join(next, ...segments)), exists: false, symlinked };
    }
    current = next;
  }

  return { realPath: normalizePath(current), exists: true, symlinked };
}

export class WorkspacePolicyEngine {
  validatePath(
    rawPath: string,
    policy: WorkspacePolicy,
    opts?: { mustExist?: boolean; kind?: 'code' | 'readonly-media' }
  ): PolicyValidationResult {
    if (!rawPath || typeof rawPath !== 'string' || !path.isAbsolute(rawPath.trim())) {
      return {
        allowed: false,
        code: 'INVALID_PATH',
        reason: '工作区路径必须是绝对路径',
      };
    }

    const kind = String(opts?.kind ?? 'code');
    if (kind !== 'code' && kind !== 'readonly-media') {
      return {
        allowed: false,
        code: 'INVALID_PATH',
        reason: '工作区类型非法，仅支持 code 或 readonly-media',
      };
    }
    const inputNorm = normalizePath(rawPath.trim());
    let resolved: { realPath: string; exists: boolean; symlinked: boolean };
    try {
      resolved = resolveCanonicalPath(inputNorm);
    } catch (err) {
      return {
        allowed: false,
        code: 'INVALID_PATH',
        reason: err instanceof Error ? err.message : '路径解析失败',
      };
    }
    const { realPath, exists, symlinked } = resolved;

    if (opts?.mustExist && !exists) {
      return {
        allowed: false,
        realPath,
        code: 'NOT_FOUND',
        reason: `目录不存在：${realPath}`,
      };
    }

    // 1. Immutable Hard Denylist check (exact match for '/', subtree for others)
    for (const denied of policy.hardDeniedPaths) {
      const d = normalizePath(denied);
      if (d === path.sep) {
        if (realPath === path.sep) {
          return {
            allowed: false,
            realPath,
            code: 'HARD_DENIED',
            reason: '根目录 / 属于不可覆盖的系统硬黑名单',
          };
        }
        continue;
      }
      if (isSameOrChild(realPath, d)) {
        return {
          allowed: false,
          realPath,
          code: symlinked ? 'SYMLINK_ESCAPE' : 'HARD_DENIED',
          reason: symlinked
            ? `检测到软链接逃逸：实际目标 ${realPath} 命中硬黑名单 ${d}`
            : `命中不可覆盖的系统硬黑名单：${d}`,
        };
      }
    }

    // 2. Custom user denylist check
    for (const denied of policy.deniedPaths) {
      if (!denied.trim()) continue;
      const d = resolveCanonicalPath(denied).realPath;
      if (isSameOrChild(realPath, d)) {
        return {
          allowed: false,
          realPath,
          code: symlinked ? 'SYMLINK_ESCAPE' : 'CUSTOM_DENIED',
          reason: symlinked
            ? `检测到软链接逃逸：实际目标 ${realPath} 命中自定义黑名单 ${d}`
            : `命中自定义黑名单目录：${d}`,
        };
      }
    }

    // 3. Allowlist root check
    const canonicalRoots = policy.allowedRoots
      .filter((r) => r.trim())
      .map((r) => resolveCanonicalPath(r).realPath);

    const underAllowed = canonicalRoots.some((root) => isSameOrChild(realPath, root));
    if (!underAllowed) {
      return {
        allowed: false,
        realPath,
        code: symlinked ? 'SYMLINK_ESCAPE' : 'OUTSIDE_ALLOWED_ROOTS',
        reason: symlinked
          ? `软链接目标 ${realPath} 超出白名单根目录范围`
          : `目录 ${realPath} 不在白名单根目录（${canonicalRoots.join(', ')}）内`,
      };
    }

    // 4. Linux mount check (block noexec / sdcardfs / vfat for code workspaces)
    if (policy.blockNoExecMounts && kind === 'code') {
      const mounts = readMounts();
      const matched = mounts.find((m) => isSameOrChild(realPath, m.mountPoint));
      if (matched) {
        const isNoExec = matched.options.includes('noexec');
        const isUnsafeFs = UNSAFE_CODE_FS_TYPES.has(matched.fsType);
        if (isNoExec || isUnsafeFs) {
          return {
            allowed: false,
            realPath,
            code: 'NOEXEC_MOUNT',
            mountFsType: matched.fsType,
            mountOptions: matched.options,
            reason: `挂载点 ${matched.mountPoint} 为 ${matched.fsType}（${isNoExec ? 'noexec' : '不支持软链/权限'}），禁止作为代码工作区`,
          };
        }
      }
    }

    return {
      allowed: true,
      realPath,
      code: 'OK',
    };
  }

  public findDeniedPath(realPath: string, policy: WorkspacePolicy): string | null {
    for (const denied of policy.hardDeniedPaths) {
      if (!denied || !denied.trim()) continue;
      const raw = normalizePath(denied);
      if (raw === path.sep) continue;
      const canonical = resolveCanonicalPath(denied).realPath;
      if (isSameOrChild(realPath, raw) || isSameOrChild(realPath, canonical)) return denied;
    }
    for (const denied of policy.deniedPaths) {
      if (!denied || !denied.trim()) continue;
      const raw = normalizePath(denied);
      const canonical = resolveCanonicalPath(denied).realPath;
      if (isSameOrChild(realPath, raw) || isSameOrChild(realPath, canonical)) return denied;
    }
    return null;
  }

  /**
   * Ensures a file path accessed within an active workspace never escapes workspace.realPath
   * nor enters any denied path. Symlinks (including dangling symlinks) are resolved first.
   */
  resolveScopedFile(workspaceRealPath: string, relativeOrAbsPath: string, policy: WorkspacePolicy): string {
    if (!relativeOrAbsPath || typeof relativeOrAbsPath !== 'string') {
      throw new Error('文件路径无效');
    }
    const workspaceNorm = normalizePath(workspaceRealPath);
    const candidate = path.isAbsolute(relativeOrAbsPath)
      ? relativeOrAbsPath
      : path.join(workspaceNorm, relativeOrAbsPath);
    const { realPath } = resolveCanonicalPath(candidate);

    if (!isSameOrChild(realPath, workspaceNorm)) {
      throw new Error(`路径越界拒绝访问：${relativeOrAbsPath}`);
    }

    const denied = this.findDeniedPath(realPath, policy);
    if (denied) {
      throw new Error(`路径命中黑名单拒绝访问：${denied}`);
    }

    return realPath;
  }

  /**
   * Resolves an entry path (directory entry) inside the workspace without following
   * the leaf symlink. Useful for rename/delete so operations affect the link itself.
   */
  resolveScopedEntry(workspaceRealPath: string, relativeOrAbsPath: string, policy: WorkspacePolicy): string {
    if (!relativeOrAbsPath || typeof relativeOrAbsPath !== 'string') {
      throw new Error('文件路径无效');
    }
    const workspaceNorm = normalizePath(workspaceRealPath);
    const joined = path.isAbsolute(relativeOrAbsPath)
      ? normalizePath(relativeOrAbsPath)
      : normalizePath(path.join(workspaceNorm, relativeOrAbsPath));
    const parentReal = resolveCanonicalPath(path.dirname(joined)).realPath;
    const leaf = path.basename(joined);
    if (!leaf || leaf === '.' || leaf === '..') {
      throw new Error('文件路径无效');
    }
    const entryPath = normalizePath(path.join(parentReal, leaf));
    if (!isSameOrChild(entryPath, workspaceNorm)) {
      throw new Error(`路径越界拒绝访问：${relativeOrAbsPath}`);
    }
    const denied = this.findDeniedPath(entryPath, policy);
    if (denied) {
      throw new Error(`路径命中黑名单拒绝访问：${denied}`);
    }
    return entryPath;
  }
}
