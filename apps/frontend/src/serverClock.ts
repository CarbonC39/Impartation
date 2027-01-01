export interface ServerClockRoomLike {
  readonly state?: { readonly serverTime?: number };
  readonly onStateChange?: {
    (callback: () => void): unknown;
    remove?(callback: () => void): unknown;
  };
}

export interface RoomServerClockOptions {
  monotonicNow?: () => number;
  fallbackNow?: () => number;
}

function defaultMonotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Estimates authoritative server time in milliseconds from room `state.serverTime`
 * samples and the local monotonic clock (`performance.now()`), independent of
 * client wall-clock offset and independent of whether any timer zone exists.
 */
export class RoomServerClock {
  private readonly room: ServerClockRoomLike;
  private readonly monotonicNow: () => number;
  private readonly fallbackNow: () => number;
  private readonly unsubscribe?: () => void;

  private connected = true;
  private disposed = false;
  private lastRawSample?: number;
  private anchorServerTime?: number;
  private anchorMonotonicMs = 0;

  private readonly handleStateChange = (): void => {
    this.observe();
  };

  constructor(room: ServerClockRoomLike, options: RoomServerClockOptions = {}) {
    this.room = room;
    this.monotonicNow = options.monotonicNow ?? defaultMonotonicNow;
    this.fallbackNow = options.fallbackNow ?? (() => Date.now());
    this.observe();
    const result = room.onStateChange?.(this.handleStateChange);
    if (typeof result === 'function') {
      this.unsubscribe = result as () => void;
    }
  }

  hasSample(): boolean {
    this.observe();
    return this.anchorServerTime !== undefined;
  }

  observe(): void {
    if (this.disposed || !this.connected) return;
    const sample = this.room.state?.serverTime;
    if (typeof sample !== 'number' || !Number.isFinite(sample) || sample <= 0) return;
    if (sample === this.lastRawSample) return;
    this.lastRawSample = sample;
    this.anchorServerTime = sample;
    this.anchorMonotonicMs = this.monotonicNow();
  }

  setConnected(connected: boolean): void {
    if (this.disposed || this.connected === connected) return;
    this.connected = connected;
    if (connected) {
      this.observe();
    }
  }

  now(): number {
    this.observe();
    if (this.anchorServerTime === undefined) {
      return this.fallbackNow();
    }
    const elapsed = Math.max(0, this.monotonicNow() - this.anchorMonotonicMs);
    return this.anchorServerTime + elapsed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof this.room.onStateChange?.remove === 'function') {
      this.room.onStateChange.remove(this.handleStateChange);
    } else {
      this.unsubscribe?.();
    }
  }
}

interface SharedRoomClockEntry {
  clock: RoomServerClock;
  refs: number;
}

const roomClocks = new WeakMap<object, SharedRoomClockEntry>();

/**
 * Acquires a ref-counted `RoomServerClock` shared across all plugin hosts
 * (map host and interaction panels) attached to the same room instance.
 */
export function acquireRoomServerClock(room: ServerClockRoomLike): {
  clock: RoomServerClock;
  release(): void;
} {
  let entry = roomClocks.get(room);
  if (!entry) {
    entry = { clock: new RoomServerClock(room), refs: 0 };
    roomClocks.set(room, entry);
  }
  entry.refs++;
  let released = false;
  return {
    clock: entry.clock,
    release: () => {
      if (released) return;
      released = true;
      entry.refs--;
      if (entry.refs <= 0) {
        if (roomClocks.get(room) === entry) {
          roomClocks.delete(room);
        }
        entry.clock.dispose();
      }
    },
  };
}
