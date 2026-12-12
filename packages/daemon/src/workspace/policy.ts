import fs from 'node:fs';
import path from 'node:path';
import type { PolicyValidationResult, WorkspacePolicy } from '@kalicode/shared';

interface MountEntry {
  mountPoint: string;
  fsType: string;
  options: string[];
}

const UNSAFE_CODE_FS_TYPES = new Set(['sdcardfs', 'vfat', 'exfat', 'fat32', 'msdos', 'fuseblk']);

function readMounts(): MountEntry[] {
  if (process.platform !== 'linux') return [];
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
    return entries;
  } catch {
    return [];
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

/**
 * Resolves realpath even if the leaf directory doesn't exist yet
 * (resolving the deepest existing ancestor so symlinks cannot escape).
 */
export function resolveCanonicalPath(targetPath: string): { realPath: string; exists: boolean; symlinked: boolean } {
  const normalized = normalizePath(targetPath);
  if (fs.existsSync(normalized)) {
    const real = normalizePath(fs.realpathSync(normalized));
    return { realPath: real, exists: true, symlinked: real !== normalized };
  }

  const missingSegments: string[] = [];
  let cursor = normalized;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  const baseReal = fs.existsSync(cursor) ? normalizePath(fs.realpathSync(cursor)) : cursor;
  const realPath = normalizePath(path.join(baseReal, ...missingSegments));
  return { realPath, exists: false, symlinked: realPath !== normalized };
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

    const kind = opts?.kind ?? 'code';
    const inputNorm = normalizePath(rawPath.trim());
    const { realPath, exists, symlinked } = resolveCanonicalPath(inputNorm);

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

  /**
   * Ensures a file path accessed within an active workspace never escapes workspace.realPath
   * nor enters any denied path.
   */
  resolveScopedFile(workspaceRealPath: string, relativeOrAbsPath: string, policy: WorkspacePolicy): string {
    const candidate = path.isAbsolute(relativeOrAbsPath)
      ? relativeOrAbsPath
      : path.join(workspaceRealPath, relativeOrAbsPath);
    const { realPath } = resolveCanonicalPath(candidate);

    if (!isSameOrChild(realPath, workspaceRealPath)) {
      throw new Error(`路径越界拒绝访问：${relativeOrAbsPath}`);
    }

    for (const denied of [...policy.hardDeniedPaths, ...policy.deniedPaths]) {
      const d = normalizePath(denied);
      if (d === path.sep) continue;
      if (isSameOrChild(realPath, d)) {
        throw new Error(`路径命中黑名单拒绝访问：${d}`);
      }
    }

    return realPath;
  }
}
