import { EMOTE_DISPLAY_MS, type ChatEmoteSegment } from '@impartation/shared';
import type { WorldOverlayHost } from '../overlay/worldOverlayHost.js';
import type { ResolvedEmote } from './catalog.js';
import { createEmoteMedia, isReducedMotionPreferred } from './media.js';

export const MAX_CONCURRENT_ANIMATED_EMOTES = 12;
export const MIXED_BUBBLE_DISPLAY_MS = 5000;

const MIXED_BUBBLE_MAX_TEXT_CHARS = 60;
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
  isPlayerOnCurrentMap: (sessionId: string) => boolean;
  maxConcurrentAnimated?: number;
  singleDisplayMs?: number;
  mixedDisplayMs?: number;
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
  private readonly isPlayerOnCurrentMap: (sessionId: string) => boolean;
  private readonly maxConcurrentAnimated: number;
  private readonly singleDisplayMs: number;
  private readonly mixedDisplayMs: number;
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
    this.isPlayerOnCurrentMap = options.isPlayerOnCurrentMap;
    this.maxConcurrentAnimated = options.maxConcurrentAnimated ?? MAX_CONCURRENT_ANIMATED_EMOTES;
    this.singleDisplayMs = options.singleDisplayMs ?? EMOTE_DISPLAY_MS;
    this.mixedDisplayMs = options.mixedDisplayMs ?? MIXED_BUBBLE_DISPLAY_MS;
    this.isDocumentHidden = options.isDocumentHidden ?? (() => (typeof document !== 'undefined' ? document.hidden : false));
    this.now = options.now ?? (() => Date.now());
    this.prefersReducedMotion = options.prefersReducedMotion ?? isReducedMotionPreferred;
    this.setTimeoutFn = options.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.clearTimeoutFn = options.clearTimeout ?? (handle => globalThis.clearTimeout(handle));
    this.doc = options.document ?? (typeof document !== 'undefined' ? document : undefined);
  }

  showSingleEmote(sessionId: string, resolved: ResolvedEmote, sentAt: number): boolean {
    if (!this.canShow(sessionId, sentAt, this.singleDisplayMs) || !this.doc) return false;

    const reducedMotion = this.prefersReducedMotion();
    const countsAsAnimated = resolved.item.animated && !reducedMotion;
    this.prepareSlot(sessionId, countsAsAnimated);

    const bubble = this.doc.createElement('div');
    bubble.className = 'emote-bubble';
    bubble.setAttribute('data-session-id', sessionId);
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

    this.mountBubble(sessionId, bubble, countsAsAnimated, this.singleDisplayMs);
    return true;
  }

  showMixedBubble(
    sessionId: string,
    segments: readonly ChatEmoteSegment<ResolvedEmote>[],
    sentAt: number,
  ): boolean {
    if (segments.length === 0) return false;
    if (!this.canShow(sessionId, sentAt, this.mixedDisplayMs) || !this.doc) return false;

    const reducedMotion = this.prefersReducedMotion();
    const hasAnimated = segments.some(
      segment => segment.type === 'emote' && segment.emote.item.animated,
    );
    const countsAsAnimated = hasAnimated && !reducedMotion;
    this.prepareSlot(sessionId, countsAsAnimated);

    const bubble = this.doc.createElement('div');
    bubble.className = 'emote-mixed-bubble';
    bubble.setAttribute('data-session-id', sessionId);
    bubble.setAttribute('data-bubble-kind', 'mixed');
    bubble.setAttribute('aria-hidden', 'true');

    const content = this.doc.createElement('span');
    content.className = 'emote-mixed-content';

    let charsUsed = 0;
    let truncated = false;

    for (const segment of segments) {
      if (truncated) break;
      if (segment.type === 'text') {
        const normalized = segment.text.replace(/\s+/g, ' ');
        if (!normalized) continue;
        const chars = [...normalized];
        const remaining = MIXED_BUBBLE_MAX_TEXT_CHARS - charsUsed;
        if (chars.length <= remaining) {
          content.append(this.doc.createTextNode(normalized));
          charsUsed += chars.length;
        } else {
          const clipped = `${chars.slice(0, Math.max(0, remaining)).join('')}…`;
          content.append(this.doc.createTextNode(clipped));
          charsUsed = MIXED_BUBBLE_MAX_TEXT_CHARS;
          truncated = true;
        }
      } else {
        const inline = this.doc.createElement('span');
        inline.className = 'emote-mixed-inline';
        inline.append(createEmoteMedia(this.doc, segment.emote, {
          reducedMotion,
          lazy: false,
          decorative: true,
        }));
        content.append(inline);
      }
    }

    bubble.append(content);
    this.mountBubble(sessionId, bubble, countsAsAnimated, this.mixedDisplayMs);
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

  private canShow(sessionId: string, sentAt: number, displayMs: number): boolean {
    if (this.disposed || !this.doc) return false;
    if (!this.isPlayerOnCurrentMap(sessionId)) return false;
    if (this.isDocumentHidden()) return false;

    const currentNow = this.now();
    if (this.resumeDrainUntil > 0) {
      if (currentNow <= this.resumeDrainUntil) {
        if (
          this.lastHiddenDurationMs >= displayMs ||
          currentNow - sentAt > displayMs
        ) {
          return false;
        }
      } else {
        this.resumeDrainUntil = 0;
        this.lastHiddenDurationMs = 0;
      }
    }

    return true;
  }

  private prepareSlot(sessionId: string, countsAsAnimated: boolean): void {
    const existing = this.active.get(sessionId);
    if (existing) {
      this.clearTimeoutFn(existing.timer);
      this.active.delete(sessionId);
    }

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
  }

  private mountBubble(
    sessionId: string,
    bubble: HTMLElement,
    countsAsAnimated: boolean,
    displayMs: number,
  ): void {
    const currentNow = this.now();
    const knownAnchor = this.lastPlayerAnchors?.get(sessionId);
    this.overlayHost.setAnchor(anchorIdFor(sessionId), {
      element: bubble,
      worldX: knownAnchor?.x ?? 0,
      worldY: knownAnchor?.y ?? 0,
      offsetY: knownAnchor?.hasStatusRow ? OFFSET_Y_WITH_STATUS_ROW : OFFSET_Y_DEFAULT,
      clampToViewport: false,
      interactive: false,
      hidden: !knownAnchor,
    });

    const timer = this.setTimeoutFn(() => {
      this.clearPlayer(sessionId);
    }, displayMs);

    this.active.set(sessionId, {
      sessionId,
      animated: countsAsAnimated,
      expiresAt: currentNow + displayMs,
      timer,
    });

    if (knownAnchor) {
      this.overlayHost.sync();
    }
  }
}
