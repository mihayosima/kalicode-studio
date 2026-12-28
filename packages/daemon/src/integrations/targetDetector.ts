import fs from 'node:fs';
import path from 'node:path';
import type { DetectedTarget, WorkspaceRecord } from '@kalicode/shared';

export interface TargetDetector {
  readonly id: string;
  scan(workspaces: WorkspaceRecord[], ignorePorts: Set<number>): Promise<DetectedTarget[]>;
}

function parseProcNetTcp(filePath: string): number[] {
  if (!fs.existsSync(filePath)) return [];
  const ports: number[] = [];
  try {
    const lines = fs.readFileSync(filePath, 'utf-8').split('\n').slice(1);
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      // 0A = TCP_LISTEN
      if (parts[3] !== '0A') continue;
      const localAddr = parts[1];
      const colonIdx = localAddr.lastIndexOf(':');
      if (colonIdx < 0) continue;
      const port = parseInt(localAddr.slice(colonIdx + 1), 16);
      if (Number.isFinite(port) && port >= 1024 && port <= 65535) {
        ports.push(port);
      }
    }
  } catch {
    // ignore
  }
  return ports;
}

export class PortTargetDetector implements TargetDetector {
  public readonly id = 'port-detector';

  async scan(_workspaces: WorkspaceRecord[], ignorePorts: Set<number>): Promise<DetectedTarget[]> {
    const allPorts = new Set<number>([
      ...parseProcNetTcp('/proc/net/tcp'),
      ...parseProcNetTcp('/proc/net/tcp6'),
    ]);

    const targets: DetectedTarget[] = [];
    for (const port of Array.from(allPorts).sort((a, b) => a - b)) {
      if (ignorePorts.has(port)) continue;
      // Filter common dev server port range (3000-9999, 1234, 8080, etc.) to avoid Android system ephemeral sockets
      if (port < 1024 || port > 10000) continue;
      targets.push({
        id: `port:${port}`,
        kind: 'web-server',
        label: `本地 Web 服务 :${port}`,
        uri: `http://127.0.0.1:${port}`,
        port,
        detectorId: this.id,
      });
    }
    return targets;
  }
}

const ARTIFACT_EXT_MAP: Record<string, { kind: DetectedTarget['kind']; labelPrefix: string }> = {
  '.apk': { kind: 'apk-artifact', labelPrefix: 'APK 安装包' },
  '.pdf': { kind: 'document', labelPrefix: 'PDF 文档' },
  '.html': { kind: 'document', labelPrefix: 'HTML 页面' },
};

export class ArtifactTargetDetector implements TargetDetector {
  public readonly id = 'artifact-detector';
  private lastScanAt = 0;
  private cached: DetectedTarget[] = [];
  private static readonly MIN_SCAN_INTERVAL_MS = 30_000;

  async scan(workspaces: WorkspaceRecord[]): Promise<DetectedTarget[]> {
    const now = Date.now();
    if (this.lastScanAt > 0 && now - this.lastScanAt < ArtifactTargetDetector.MIN_SCAN_INTERVAL_MS) {
      return this.cached;
    }
    this.lastScanAt = now;
    const targets: DetectedTarget[] = [];
    for (const ws of workspaces) {
      this.scanDir(ws, ws.path, 0, targets);
    }
    this.cached = targets;
    return targets;
  }

  private scanDir(ws: WorkspaceRecord, dir: string, depth: number, out: DetectedTarget[]): void {
    if (depth > 3 || out.length >= 25) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        this.scanDir(ws, full, depth + 1, out);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        const mapped = ARTIFACT_EXT_MAP[ext];
        if (!mapped) continue;
        const rel = path.relative(ws.path, full).replace(/\\/g, '/');
        out.push({
          id: `artifact:${ws.id}:${rel}`,
          kind: mapped.kind,
          label: `${mapped.labelPrefix} · ${entry.name}`,
          uri: `file://${full}`,
          workspaceId: ws.id,
          filePath: rel,
          detectorId: this.id,
        });
      }
    }
  }
}

export class TargetDetectorRegistry {
  private detectors = new Map<string, TargetDetector>();
  private lastTargets: DetectedTarget[] = [];
  private listeners = new Set<(targets: DetectedTarget[]) => void>();
  private pollTimer?: NodeJS.Timeout;

  constructor() {
    this.register(new PortTargetDetector());
    this.register(new ArtifactTargetDetector());
  }

  register(detector: TargetDetector): void {
    this.detectors.set(detector.id, detector);
  }

  onTargetsUpdated(cb: (targets: DetectedTarget[]) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  getLastTargets(): DetectedTarget[] {
    return this.lastTargets;
  }

  async scanNow(workspaces: WorkspaceRecord[], ignorePorts: Set<number>): Promise<DetectedTarget[]> {
    const all: DetectedTarget[] = [];
    for (const d of this.detectors.values()) {
      try {
        const items = await d.scan(workspaces, ignorePorts);
        all.push(...items);
      } catch {
        // isolate detector errors
      }
    }
    const prevKey = JSON.stringify(this.lastTargets);
    const nextKey = JSON.stringify(all);
    this.lastTargets = all;
    if (prevKey !== nextKey) {
      for (const cb of this.listeners) cb(all);
    }
    return all;
  }

  startPolling(
    getWorkspaces: () => Promise<WorkspaceRecord[]> | WorkspaceRecord[],
    ignorePorts: Set<number>,
    intervalMs = 4000,
    shouldPoll?: () => boolean
  ): void {
    if (this.pollTimer) return;
    let inFlight = false;
    const tick = async () => {
      if (inFlight) return;
      if (shouldPoll && !shouldPoll()) return;
      inFlight = true;
      try {
        const ws = await Promise.resolve(getWorkspaces()).catch(() => []);
        await this.scanNow(ws, ignorePorts);
      } finally {
        inFlight = false;
      }
    };
    void tick();
    this.pollTimer = setInterval(() => void tick(), intervalMs);
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }
}
