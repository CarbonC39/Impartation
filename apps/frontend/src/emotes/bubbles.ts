import { EMOTE_DISPLAY_MS, type EmoteEvent } from '@impartation/shared';
import type { WorldOverlayHost } from '../overlay/worldOverlayHost.js';
import type { EmoteCatalog } from './catalog.js';
import { createEmoteMedia, isReducedMotionPreferred } from './media.js';

export const MAX_CONCURRENT_ANIMATED_EMOTES = 12;

const HIDDEN_DRAIN_THRESHOLD_MS = 1000;
const RESUME_DRAIN_WINDOW_MS = 250;
const OFFSET_Y_DEFAULT = -8;
const OFFSET_Y_WITH_STATUS_ROW = -30;

export type PlayerOverlayAnchorLike = {
  x: number;
  y: number;
  hasStatusRow: boolean;
};

export interface EmoteBubbleManagerOptions {
  overlayHost: WorldOverlayHost;
  getCatalog: () => EmoteCatalog;
  getCurrentMapId: () => string;
  maxConcurrentAnimated?: number;
  displayMs?: number;
  isDocumentHidden?: () => boolean;
  now?: () => number;
  prefersReducedMotion?: () => boolean;
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
  document?: Document;
}

interface ActiveEmoteBubble {
  sessionId: string;
  animated: boolean;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

function anchorIdFor(sessionId: string): string {
  return `emote:${sessionId}`;
}

export class EmoteBubbleManager {
  private readonly overlayHost: WorldOverlayHost;
  private readonly getCatalog: () => EmoteCatalog;
  private readonly getCurrentMapId: () => string;
  private readonly maxConcurrentAnimated: number;
  private readonly displayMs: number;
  private readonly isDocumentHidden: () => boolean;
  private readonly now: () => number;
  private readonly prefersReducedMotion: () => boolean;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (handle: ReturnType<typeof setTimeout>) => void;
  private readonly doc?: Document;

  private readonly active = new Map<string, ActiveEmoteBubble>();
  private lastPlayerAnchors?: ReadonlyMap<string, PlayerOverlayAnchorLike>;
  private hiddenAt?: number;
  private resumeDrainUntil = 0;
  private lastHiddenDurationMs = 0;
  private disposed = false;

  constructor(options: EmoteBubbleManagerOptions) {
    this.overlayHost = options.overlayHost;
    this.getCatalog = options.getCatalog;
    this.getCurrentMapId = options.getCurrentMapId;
    this.maxConcurrentAnimated = options.maxConcurrentAnimated ?? MAX_CONCURRENT_ANIMATED_EMOTES;
    this.displayMs = options.displayMs ?? EMOTE_DISPLAY_MS;
    this.isDocumentHidden = options.isDocumentHidden ?? (() => (typeof document !== 'undefined' ? document.hidden : false));
    this.now = options.now ?? (() => Date.now());
    this.prefersReducedMotion = options.prefersReducedMotion ?? isReducedMotionPreferred;
    this.setTimeoutFn = options.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.clearTimeoutFn = options.clearTimeout ?? (handle => globalThis.clearTimeout(handle));
    this.doc = options.document ?? (typeof document !== 'undefined' ? document : undefined);
  }

  show(event: EmoteEvent): boolean {
    if (this.disposed || !this.doc) return false;
    if (event.mapId !== this.getCurrentMapId()) return false;
    if (this.isDocumentHidden()) return false;

    const currentNow = this.now();
    if (this.resumeDrainUntil > 0) {
      if (currentNow <= this.resumeDrainUntil) {
        if (
          this.lastHiddenDurationMs >= this.displayMs ||
          currentNow - event.sentAt > this.displayMs
        ) {
          return false;
        }
      } else {
        this.resumeDrainUntil = 0;
        this.lastHiddenDurationMs = 0;
      }
    }

    const resolved = this.getCatalog().get(event.emoteId);
    if (!resolved) return false;

    const existing = this.active.get(event.sessionId);
    if (existing) {
      this.clearTimeoutFn(existing.timer);
      this.active.delete(event.sessionId);
    }

    const reducedMotion = this.prefersReducedMotion();
    const countsAsAnimated = resolved.item.animated && !reducedMotion;

    if (countsAsAnimated && this.maxConcurrentAnimated > 0) {
      let animatedCount = 0;
      for (const entry of this.active.values()) {
        if (entry.animated) animatedCount++;
      }
      while (animatedCount >= this.maxConcurrentAnimated) {
        let oldestSessionId: string | undefined;
        for (const entry of this.active.values()) {
          if (entry.animated) {
            oldestSessionId = entry.sessionId;
            break;
          }
        }
        if (!oldestSessionId) break;
        this.clearPlayer(oldestSessionId);
        animatedCount--;
      }
    }

    const bubble = this.doc.createElement('div');
    bubble.className = 'emote-bubble';
    bubble.setAttribute('data-session-id', event.sessionId);
    bubble.setAttribute('data-emote-id', resolved.item.id);
    bubble.setAttribute('aria-hidden', 'true');

    const stage = this.doc.createElement('span');
    stage.className = 'emote-bubble-stage';
    const media = createEmoteMedia(this.doc, resolved, {
      reducedMotion,
      lazy: false,
      decorative: true,
    });
    stage.append(media);
    bubble.append(stage);

    const knownAnchor = this.lastPlayerAnchors?.get(event.sessionId);
    this.overlayHost.setAnchor(anchorIdFor(event.sessionId), {
      element: bubble,
      worldX: knownAnchor?.x ?? 0,
      worldY: knownAnchor?.y ?? 0,
      offsetY: knownAnchor?.hasStatusRow ? OFFSET_Y_WITH_STATUS_ROW : OFFSET_Y_DEFAULT,
      clampToViewport: false,
      interactive: false,
      hidden: !knownAnchor,
    });

    const timer = this.setTimeoutFn(() => {
      this.clearPlayer(event.sessionId);
    }, this.displayMs);

    this.active.set(event.sessionId, {
      sessionId: event.sessionId,
      animated: countsAsAnimated,
      expiresAt: currentNow + this.displayMs,
      timer,
    });

    if (knownAnchor) {
      this.overlayHost.sync();
    }

    return true;
  }

  onVisibilityChange(hidden: boolean): void {
    if (this.disposed) return;
    const currentNow = this.now();
    if (hidden) {
      if (this.hiddenAt === undefined) this.hiddenAt = currentNow;
      this.clearAll();
      return;
    }

    for (const [sessionId, entry] of [...this.active]) {
      if (entry.expiresAt <= currentNow) {
        this.clearPlayer(sessionId);
      }
    }

    if (this.hiddenAt !== undefined) {
      const hiddenDuration = Math.max(0, currentNow - this.hiddenAt);
      this.hiddenAt = undefined;
      this.lastHiddenDurationMs = hiddenDuration;
      this.resumeDrainUntil = hiddenDuration >= HIDDEN_DRAIN_THRESHOLD_MS
        ? currentNow + RESUME_DRAIN_WINDOW_MS
        : 0;
    }
  }

  syncAnchors(playerAnchors: ReadonlyMap<string, PlayerOverlayAnchorLike>): void {
    if (this.disposed) return;
    this.lastPlayerAnchors = playerAnchors;
    if (this.active.size === 0) return;

    for (const sessionId of [...this.active.keys()]) {
      const anchor = playerAnchors.get(sessionId);
      if (!anchor) {
        this.clearPlayer(sessionId);
        continue;
      }
      this.overlayHost.updateAnchor(anchorIdFor(sessionId), {
        worldX: anchor.x,
        worldY: anchor.y,
        offsetY: anchor.hasStatusRow ? OFFSET_Y_WITH_STATUS_ROW : OFFSET_Y_DEFAULT,
        hidden: false,
      });
    }
  }

  hasActive(sessionId: string): boolean {
    return this.active.has(sessionId);
  }

  clearPlayer(sessionId: string): void {
    const entry = this.active.get(sessionId);
    if (!entry) return;
    this.clearTimeoutFn(entry.timer);
    this.active.delete(sessionId);
    this.overlayHost.removeAnchor(anchorIdFor(sessionId));
  }

  clearAll(): void {
    for (const [sessionId, entry] of this.active) {
      this.clearTimeoutFn(entry.timer);
      this.overlayHost.removeAnchor(anchorIdFor(sessionId));
    }
    this.active.clear();
    this.lastPlayerAnchors = undefined;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearAll();
  }
}
