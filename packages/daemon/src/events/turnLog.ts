import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  EffortLevel,
  ExecutionMode,
  SessionRecord,
  SessionStatus,
  TurnEvent,
  TurnEventType,
} from '@kalicode/shared';

function isPidAlive(pid?: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class TurnLogStore {
  private readonly sessionsDir: string;
  private readonly indexPath: string;
  private sessions: Map<string, SessionRecord> = new Map();
  private eventCache: Map<string, TurnEvent[]> = new Map();
  private listeners: Set<(ev: TurnEvent) => void> = new Set();
  private sessionListeners: Set<(s: SessionRecord) => void> = new Set();
  private indexFlushTimer?: NodeJS.Timeout;
  private indexDirty = false;
  private static readonly MAX_CACHED_SESSIONS = 16;
  private static readonly MAX_EVENTS_PER_SESSION = 2000;

  constructor(dataDir: string) {
    this.sessionsDir = path.join(dataDir, 'sessions');
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    this.indexPath = path.join(this.sessionsDir, 'index.json');
    this.loadAndRecover();
  }

  private loadAndRecover(): void {
    if (!fs.existsSync(this.indexPath)) return;
    try {
      const list = JSON.parse(fs.readFileSync(this.indexPath, 'utf-8')) as SessionRecord[];
      let mutated = false;
      for (const s of list) {
        // Crash recovery: any session left running whose PID is gone becomes 'interrupted'
        if (s.status === 'running' && !isPidAlive(s.pid)) {
          s.status = 'interrupted';
          s.pid = undefined;
          s.warmProcessAlive = false;
          s.updatedAt = Date.now();
          this.sessions.set(s.id, s);
          this.appendEvent(s.id, 'turn_interrupted', {
            reason: '宿主机进程在任务执行期间中断，可通过 --resume 继续',
          });
          mutated = true;
        } else {
          s.warmProcessAlive = false;
          this.sessions.set(s.id, s);
        }
      }
      if (mutated) this.saveIndex();
    } catch {
      // start clean if corrupted
    }
  }

  private saveIndex(): void {
    if (this.indexFlushTimer) {
      clearTimeout(this.indexFlushTimer);
      this.indexFlushTimer = undefined;
    }
    this.indexDirty = false;
    const arr = Array.from(this.sessions.values());
    const tmpPath = `${this.indexPath}.tmp`;
    const payload = JSON.stringify(arr);
    const fd = fs.openSync(tmpPath, 'w', 0o600);
    try {
      fs.writeFileSync(fd, payload, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, this.indexPath);
  }

  private scheduleSaveIndex(): void {
    this.indexDirty = true;
    if (this.indexFlushTimer) return;
    this.indexFlushTimer = setTimeout(() => {
      this.indexFlushTimer = undefined;
      if (this.indexDirty) {
        try {
          this.saveIndex();
        } catch {
          // keep dirty so next write retries
        }
      }
    }, 500);
  }

  flushIndex(): void {
    if (this.indexFlushTimer) {
      clearTimeout(this.indexFlushTimer);
      this.indexFlushTimer = undefined;
    }
    if (this.indexDirty) {
      this.saveIndex();
    }
  }

  private getEventFilePath(sessionId: string): string {
    const dir = path.join(this.sessionsDir, sessionId);
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, 'events.jsonl');
  }

  onEvent(cb: (ev: TurnEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  onSessionUpdated(cb: (s: SessionRecord) => void): () => void {
    this.sessionListeners.add(cb);
    return () => this.sessionListeners.delete(cb);
  }

  createSession(params: {
    workspaceId: string;
    kind?: 'chat' | 'code';
    runtimeId: string;
    modelProfileId: string;
    effortLevel?: EffortLevel;
    permissionMode: ExecutionMode;
    title?: string;
  }): SessionRecord {
    const now = Date.now();
    const record: SessionRecord = {
      id: 'sess_' + crypto.randomBytes(6).toString('hex'),
      workspaceId: params.workspaceId,
      kind: params.kind,
      title: params.title?.trim() || '新对话',
      runtimeId: params.runtimeId,
      modelProfileId: params.modelProfileId,
      effortLevel: params.effortLevel,
      permissionMode: params.permissionMode,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      warmProcessAlive: false,
      queuedCount: 0,
    };
    this.sessions.set(record.id, record);
    this.eventCache.set(record.id, []);
    this.saveIndex();
    this.emitSession(record);
    return record;
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.sessions.get(sessionId);
  }

  listSessions(workspaceId?: string): SessionRecord[] {
    const all = Array.from(this.sessions.values());
    const filtered = workspaceId ? all.filter((s) => s.workspaceId === workspaceId) : all;
    return filtered.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
  }

  updateSession(
    sessionId: string,
    patch: Partial<
      Pick<
        SessionRecord,
        | 'title'
        | 'kind'
        | 'pinned'
        | 'claudeSessionId'
        | 'modelProfileId'
        | 'effortLevel'
        | 'permissionMode'
        | 'status'
        | 'pid'
        | 'warmProcessAlive'
        | 'queuedCount'
      >
    >
  ): SessionRecord {
    const existing = this.sessions.get(sessionId);
    if (!existing) throw new Error(`会话不存在：${sessionId}`);
    const updated: SessionRecord = {
      ...existing,
      ...patch,
      updatedAt: Date.now(),
    };
    this.sessions.set(sessionId, updated);
    this.saveIndex();
    this.emitSession(updated);
    return updated;
  }

  deleteSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.eventCache.delete(sessionId);
    this.saveIndex();
    const dir = path.join(this.sessionsDir, sessionId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  migrateWorkspaceId(oldWorkspaceId: string, newWorkspaceId: string): number {
    if (oldWorkspaceId === newWorkspaceId) return 0;
    let moved = 0;
    for (const s of this.sessions.values()) {
      if (s.workspaceId === oldWorkspaceId) {
        s.workspaceId = newWorkspaceId;
        moved++;
      }
    }
    if (moved > 0) this.saveIndex();
    return moved;
  }

  deleteSessionsByWorkspace(workspaceId: string): string[] {
    const ids: string[] = [];
    for (const s of Array.from(this.sessions.values())) {
      if (s.workspaceId === workspaceId) {
        ids.push(s.id);
        this.deleteSession(s.id);
      }
    }
    return ids;
  }

  appendEvent(sessionId: string, type: TurnEventType, data: Record<string, unknown>): TurnEvent {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`会话不存在：${sessionId}`);
    const seq = session.lastSeq + 1;
    const ev: TurnEvent = {
      seq,
      sessionId,
      timestamp: Date.now(),
      type,
      data,
    };

    session.lastSeq = seq;
    session.updatedAt = ev.timestamp;
    this.sessions.set(sessionId, session);

    const cached = this.loadEvents(sessionId);
    const filePath = this.getEventFilePath(sessionId);
    fs.appendFileSync(filePath, JSON.stringify(ev) + '\n', 'utf-8');
    cached.push(ev);
    if (cached.length > TurnLogStore.MAX_EVENTS_PER_SESSION) cached.shift();

    this.scheduleSaveIndex();
    for (const cb of this.listeners) cb(ev);
    return ev;
  }

  private loadEvents(sessionId: string): TurnEvent[] {
    const existing = this.eventCache.get(sessionId);
    if (existing) {
      // Refresh LRU insertion order
      this.eventCache.delete(sessionId);
      this.eventCache.set(sessionId, existing);
      return existing;
    }
    const filePath = path.join(this.sessionsDir, sessionId, 'events.jsonl');
    const events: TurnEvent[] = [];
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const lines = raw.split('\n');
      const start = Math.max(0, lines.length - TurnLogStore.MAX_EVENTS_PER_SESSION - 1);
      for (let i = start; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        try {
          events.push(JSON.parse(line) as TurnEvent);
        } catch {
          // skip malformed line
        }
      }
    }
    if (this.eventCache.size >= TurnLogStore.MAX_CACHED_SESSIONS) {
      const oldestKey = this.eventCache.keys().next().value;
      if (oldestKey) this.eventCache.delete(oldestKey);
    }
    this.eventCache.set(sessionId, events);
    return events;
  }

  replaySince(sessionId: string, lastSeq: number): TurnEvent[] {
    const all = this.loadEvents(sessionId);
    return all.filter((e) => e.seq > lastSeq);
  }

  private emitSession(s: SessionRecord): void {
    for (const cb of this.sessionListeners) cb(s);
  }
}
