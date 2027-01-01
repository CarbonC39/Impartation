import { DEFAULT_CLIENT_CONFIG } from '@impartation/shared';

export interface PlayerStatusSnapshot {
  readonly away: boolean;
  readonly focus: boolean;
}

export interface StatusControllerWindow {
  addEventListener(type: string, listener: (event: Event) => void, options?: AddEventListenerOptions): void;
}

export interface StatusControllerDocument {
  readonly hidden: boolean;
  hasFocus(): boolean;
  addEventListener(type: string, listener: (event: Event) => void, options?: AddEventListenerOptions): void;
}

export interface StatusControllerOptions {
  initialFocus?: boolean;
  blurEnabled?: boolean;
  blurDelayMs?: number;
  idleMs?: number;
  isConnected?: () => boolean;
  sendStatus?: (status: PlayerStatusSnapshot) => void;
  onChange?: (status: PlayerStatusSnapshot) => void;
  targetWindow?: StatusControllerWindow | null;
  targetDocument?: StatusControllerDocument | null;
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout?: (handle: ReturnType<typeof globalThis.setTimeout>) => void;
}

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;

/**
 * Tracks local away (window blur/hidden debounce + inactivity timeout) and explicit focus/DND state,
 * synchronizing changes with the active Space room on updates, connect, and reconnect recovery.
 */
export class StatusController {
  private readonly win?: StatusControllerWindow;
  private readonly doc?: StatusControllerDocument;
  private blurEnabled: boolean;
  private blurDelayMs: number;
  private idleMs: number;
  private readonly isConnected: () => boolean;
  private readonly sendStatus?: (status: PlayerStatusSnapshot) => void;
  private readonly onChange?: (status: PlayerStatusSnapshot) => void;
  private readonly scheduleTimeout: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  private readonly cancelTimeout: (handle: ReturnType<typeof globalThis.setTimeout>) => void;
  private readonly abortController = new AbortController();

  private blurAway = false;
  private windowBlurred = false;
  private idleAway = false;
  private focus: boolean;
  private lastAway = false;
  private lastFocus: boolean;
  private blurTimer?: ReturnType<typeof globalThis.setTimeout>;
  private idleTimer?: ReturnType<typeof globalThis.setTimeout>;
  private disposed = false;

  constructor(options: StatusControllerOptions = {}) {
    this.win = options.targetWindow === null
      ? undefined
      : options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.doc = options.targetDocument === null
      ? undefined
      : options.targetDocument ?? (typeof document !== 'undefined' ? document : undefined);
    this.blurEnabled = options.blurEnabled ?? true;
    this.blurDelayMs = Math.max(0, options.blurDelayMs ?? DEFAULT_CLIENT_CONFIG.away.blurDelayMs);
    this.idleMs = Math.max(0, options.idleMs ?? DEFAULT_CLIENT_CONFIG.away.idleMs);
    this.isConnected = options.isConnected ?? (() => true);
    this.sendStatus = options.sendStatus;
    this.onChange = options.onChange;
    this.scheduleTimeout = options.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.cancelTimeout = options.clearTimeout ?? (handle => globalThis.clearTimeout(handle));

    this.focus = Boolean(options.initialFocus);
    this.lastFocus = this.focus;

    const signal = this.abortController.signal;
    if (this.win) {
      this.win.addEventListener('blur', this.handleWindowBlur, { signal });
      this.win.addEventListener('focus', this.handleWindowFocus, { signal });
      for (const eventName of ACTIVITY_EVENTS) {
        this.win.addEventListener(eventName, this.handleActivity, { signal, passive: true, capture: true });
      }
    }
    if (this.doc) {
      this.doc.addEventListener('visibilitychange', this.handleVisibilityChange, { signal });
      if (this.doc.hidden || !this.doc.hasFocus()) {
        this.scheduleBlurAway();
      }
    }
    this.resetIdleTimer();
  }

  isAway(): boolean {
    return this.blurAway || this.idleAway;
  }

  isFocus(): boolean {
    return this.focus;
  }

  getState(): PlayerStatusSnapshot {
    return { away: this.isAway(), focus: this.focus };
  }

  updateConfig(patch: { blurEnabled?: boolean; blurDelayMs?: number; idleMs?: number }): void {
    if (this.disposed) return;
    const blurEnabled = patch.blurEnabled ?? this.blurEnabled;
    const blurDelayMs = Math.max(0, patch.blurDelayMs ?? this.blurDelayMs);
    const idleMs = Math.max(0, patch.idleMs ?? this.idleMs);
    if (blurEnabled !== this.blurEnabled || blurDelayMs !== this.blurDelayMs) {
      this.blurEnabled = blurEnabled;
      this.blurDelayMs = blurDelayMs;
      this.clearBlurTimer();
      if (!blurEnabled) this.blurAway = false;
      else if (this.doc ? this.doc.hidden || !this.doc.hasFocus() : this.windowBlurred) this.scheduleBlurAway();
    }
    if (idleMs !== this.idleMs) {
      this.idleMs = idleMs;
      if (idleMs === 0) this.idleAway = false;
      this.resetIdleTimer();
    }
    this.emitIfChanged();
  }

  setFocus(value: boolean): void {
    if (this.disposed) return;
    const next = Boolean(value);
    if (this.focus === next) return;
    this.focus = next;
    this.emitIfChanged();
  }

  toggleFocus(): boolean {
    this.setFocus(!this.focus);
    return this.focus;
  }

  /** Pushes current status to the server on initial connect and reconnect recovery. */
  sync(): void {
    if (this.disposed) return;
    if (this.doc && !this.doc.hidden && this.doc.hasFocus()) {
      this.clearBlurTimer();
      if (this.blurAway) {
        this.blurAway = false;
        this.lastAway = this.isAway();
        this.onChange?.(this.getState());
      }
    }
    if (this.isConnected()) {
      this.sendStatus?.(this.getState());
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortController.abort();
    this.clearBlurTimer();
    this.clearIdleTimer();
  }

  private readonly handleWindowBlur = (): void => {
    if (this.disposed) return;
    this.windowBlurred = true;
    this.scheduleBlurAway();
  };

  private readonly handleWindowFocus = (): void => {
    if (this.disposed) return;
    this.windowBlurred = false;
    if (this.doc?.hidden) return;
    this.clearBlurTimer();
    this.blurAway = false;
    this.idleAway = false;
    this.resetIdleTimer();
    this.emitIfChanged();
  };

  private readonly handleVisibilityChange = (): void => {
    if (this.disposed || !this.doc) return;
    if (this.doc.hidden) {
      this.scheduleBlurAway();
      return;
    }
    if (this.doc.hasFocus()) {
      this.clearBlurTimer();
      this.blurAway = false;
      this.idleAway = false;
      this.resetIdleTimer();
      this.emitIfChanged();
    }
  };

  private readonly handleActivity = (): void => {
    if (this.disposed) return;
    this.idleAway = false;
    this.resetIdleTimer();
    this.emitIfChanged();
  };

  private scheduleBlurAway(): void {
    if (!this.blurEnabled || this.blurAway || this.blurTimer !== undefined) return;
    this.blurTimer = this.scheduleTimeout(() => {
      this.blurTimer = undefined;
      if (this.disposed) return;
      if (this.doc && !this.doc.hidden && this.doc.hasFocus()) return;
      this.blurAway = true;
      this.emitIfChanged();
    }, this.blurDelayMs);
  }

  private clearBlurTimer(): void {
    if (this.blurTimer === undefined) return;
    this.cancelTimeout(this.blurTimer);
    this.blurTimer = undefined;
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    if (this.disposed || this.idleMs <= 0 || this.idleAway) return;
    this.idleTimer = this.scheduleTimeout(() => {
      this.idleTimer = undefined;
      if (this.disposed) return;
      this.idleAway = true;
      this.emitIfChanged();
    }, this.idleMs);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === undefined) return;
    this.cancelTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private emitIfChanged(): void {
    const away = this.isAway();
    const focus = this.focus;
    if (away === this.lastAway && focus === this.lastFocus) return;
    this.lastAway = away;
    this.lastFocus = focus;
    const snapshot: PlayerStatusSnapshot = { away, focus };
    this.onChange?.(snapshot);
    if (this.isConnected()) {
      this.sendStatus?.(snapshot);
    }
  }
}
