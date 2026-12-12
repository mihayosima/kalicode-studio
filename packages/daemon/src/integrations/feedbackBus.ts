import crypto from 'node:crypto';
import type { ContextAttachment } from '@kalicode/shared';

export class FeedbackBus {
  private items: ContextAttachment[] = [];
  private listeners = new Set<(item: ContextAttachment) => void>();

  onFeedback(cb: (item: ContextAttachment) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  push(input: Omit<ContextAttachment, 'id' | 'createdAt'>): ContextAttachment {
    const item: ContextAttachment = {
      ...input,
      id: 'fb_' + crypto.randomBytes(5).toString('hex'),
      createdAt: Date.now(),
    };
    this.items.unshift(item);
    if (this.items.length > 50) this.items.pop();
    for (const cb of this.listeners) cb(item);
    return item;
  }

  list(workspaceId?: string): ContextAttachment[] {
    if (!workspaceId) return this.items;
    return this.items.filter((i) => !i.workspaceId || i.workspaceId === workspaceId);
  }

  remove(id: string): void {
    this.items = this.items.filter((i) => i.id !== id);
  }

  clear(): void {
    this.items = [];
  }
}
