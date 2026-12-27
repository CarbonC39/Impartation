import { randomUUID } from 'node:crypto';
import type { PresenceEvent, PresenceEventKind } from '@impartation/shared';

type ReplacementTimer = { clear(): void };
type PresenceEntry =
  | { state: 'Online' | 'Reconnecting'; sessionId: string; name: string }
  | { state: 'Replacing'; oldSessionId: string; name: string; token: number; timer: ReplacementTimer };

type PresenceOptions = {
  emit(event: PresenceEvent, excludeSessionId?: string): void;
  setTimeout(fn: () => void, ms: number): ReplacementTimer;
  replacementGraceMs?: number;
  now?: () => number;
  createId?: () => string;
};

/** A Space owns one tracker. Its keys are verified account IDs. */
export class PresenceTracker {
  private readonly entries = new Map<string, PresenceEntry>();
  private readonly replacementGraceMs: number;
  private readonly now: () => number;
  private readonly createId: () => string;
  private replacementToken = 0;

  constructor(private readonly options: PresenceOptions) {
    this.replacementGraceMs = options.replacementGraceMs ?? 6000;
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? randomUUID;
  }

  onJoin(userId: string, sessionId: string, name: string): void {
    const entry = this.entries.get(userId);
    if (entry?.state === 'Replacing') entry.timer.clear();
    this.entries.set(userId, { state: 'Online', sessionId, name });
    if (!entry) this.emit('join', userId, name, sessionId);
  }

  onDrop(userId: string, sessionId: string, allowReconnect: boolean): void {
    const entry = this.entries.get(userId);
    if (allowReconnect && entry?.state === 'Online' && entry.sessionId === sessionId) entry.state = 'Reconnecting';
  }

  onReconnect(userId: string, sessionId: string, name?: string): void {
    const entry = this.entries.get(userId);
    if (!entry || entry.state === 'Replacing' || entry.sessionId !== sessionId) return;
    entry.state = 'Online';
    entry.name = name ?? entry.name;
  }

  beginReplacement(userId: string, oldSessionId: string, name?: string): number | undefined {
    const entry = this.entries.get(userId);
    if (!entry || (entry.state !== 'Replacing' && entry.sessionId !== oldSessionId)) return;
    if (entry.state === 'Replacing') entry.timer.clear();
    const token = ++this.replacementToken;
    const timer = this.options.setTimeout(() => this.cancelReplacement(userId, token), this.replacementGraceMs);
    this.entries.set(userId, { state: 'Replacing', oldSessionId, name: name ?? entry.name, token, timer });
    return token;
  }

  cancelReplacement(userId: string, token: number): void {
    const entry = this.entries.get(userId);
    if (entry?.state !== 'Replacing' || entry.token !== token) return;
    entry.timer.clear();
    this.entries.delete(userId);
    this.emit('leave', userId, entry.name);
  }

  onLeave(userId: string, sessionId: string, latestName?: string): void {
    const entry = this.entries.get(userId);
    if (!entry || entry.state === 'Replacing' || entry.sessionId !== sessionId) return;
    this.entries.delete(userId);
    this.emit('leave', userId, latestName ?? entry.name, sessionId);
  }

  updateName(userId: string, name: string): void {
    const entry = this.entries.get(userId);
    if (entry) entry.name = name;
  }

  getState(userId: string): 'Absent' | PresenceEntry['state'] {
    return this.entries.get(userId)?.state ?? 'Absent';
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      if (entry.state === 'Replacing') entry.timer.clear();
    }
    this.entries.clear();
  }

  private emit(kind: PresenceEventKind, userId: string, name: string, excludeSessionId?: string): void {
    this.options.emit({ id: this.createId(), kind, userId, name, sentAt: this.now() }, excludeSessionId);
  }
}
