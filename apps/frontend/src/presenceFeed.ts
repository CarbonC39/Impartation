import type { BuiltinSfxName, PresenceEvent, PresenceEventKind } from '@impartation/shared';
import type { PlaySfxOptions } from './audio/mixer.js';

const DEFAULT_BATCH_WINDOW_MS = 1200;

export interface PresenceFeedAudio {
  playSfx(name: BuiltinSfxName, options?: PlaySfxOptions): boolean;
}

export interface PresenceFeedOptions {
  onLine: (text: string, kind: PresenceEventKind) => void;
  audioMixer?: PresenceFeedAudio;
  soundEnabled?: boolean;
  visible?: boolean;
  batchWindowMs?: number;
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout?: (handle: ReturnType<typeof globalThis.setTimeout>) => void;
}

interface PendingBatch {
  readonly kind: PresenceEventKind;
  readonly entries: { userId: string; name: string }[];
  readonly timer: ReturnType<typeof globalThis.setTimeout>;
}

export function formatPresenceBatch(kind: PresenceEventKind, names: readonly string[]): string {
  const verb = kind === 'join' ? '加入了空间' : '离开了空间';
  if (names.length === 1) return `${names[0]} ${verb}`;
  if (names.length === 2) return `${names[0]}、${names[1]} ${verb}`;
  return `${names[0]}、${names[1]} 等 ${names.length} 人${verb}`;
}

/**
 * Coalesces rapid same-kind Space join/leave presence events into subtle system chat lines
 * and plays a soft social presence chime without speech bubbles, unread badges, or desktop notifications.
 */
export class PresenceFeed {
  private readonly onLine: (text: string, kind: PresenceEventKind) => void;
  private readonly audioMixer?: PresenceFeedAudio;
  private readonly batchWindowMs: number;
  private readonly scheduleTimeout: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  private readonly cancelTimeout: (handle: ReturnType<typeof globalThis.setTimeout>) => void;

  private pending?: PendingBatch;
  private soundEnabled: boolean;
  private visible: boolean;
  private disposed = false;

  constructor(options: PresenceFeedOptions) {
    this.onLine = options.onLine;
    this.audioMixer = options.audioMixer;
    this.soundEnabled = options.soundEnabled ?? true;
    this.visible = options.visible ?? true;
    this.batchWindowMs = Math.max(0, options.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS);
    this.scheduleTimeout = options.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.cancelTimeout = options.clearTimeout ?? (handle => globalThis.clearTimeout(handle));
  }

  push(event: PresenceEvent): void {
    if (this.disposed) return;
    if (!this.visible) {
      this.playSound(event.kind);
      return;
    }
    const displayName = event.name.trim() || '访客';

    if (this.pending && this.pending.kind !== event.kind) {
      this.flush();
    }

    if (!this.pending) {
      const timer = this.scheduleTimeout(() => {
        this.flush();
      }, this.batchWindowMs);
      this.pending = {
        kind: event.kind,
        entries: [{ userId: event.userId, name: displayName }],
        timer,
      };
      return;
    }

    const existing = this.pending.entries.find(entry => entry.userId === event.userId);
    if (existing) {
      existing.name = displayName;
    } else {
      this.pending.entries.push({ userId: event.userId, name: displayName });
    }
  }

  setSoundEnabled(enabled: boolean): void {
    this.soundEnabled = enabled;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!visible) this.clearPending();
  }

  flush(): void {
    if (this.disposed || !this.pending) return;
    const batch = this.pending;
    this.clearPending();
    if (batch.entries.length === 0) return;
    const text = formatPresenceBatch(batch.kind, batch.entries.map(entry => entry.name));
    this.onLine(text, batch.kind);
    this.playSound(batch.kind);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearPending();
  }

  private playSound(kind: PresenceEventKind): void {
    if (this.soundEnabled) this.audioMixer?.playSfx(kind === 'join' ? 'presenceJoin' : 'presenceLeave', { social: true });
  }

  private clearPending(): void {
    if (this.pending) {
      this.cancelTimeout(this.pending.timer);
      this.pending = undefined;
    }
  }
}
