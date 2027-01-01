import { appearanceSchema, type JoinOptions, type PluginStageParticipant } from '@impartation/shared';
import { avatarDefinition } from '../characters.js';
import { readJsonPreference, readPreference, writePreference } from '../preferences.js';
import { deepActiveElement } from './inputRouter.js';

const LAYOUT_KEY = 'virtual-workspace-tool-desk';
const VISIBLE_KEY = 'virtual-workspace-tool-desk-visible';
const EDGE = 8;
const MIN_WIDTH = 160;
const MAX_WIDTH = 800;
const SEATS = 4;
// Everyone at the desk uses the front-facing seated pose.
const SEATED_FRAME = avatarDefinition('mint').actions.sit.down;
// Character width as a share of the desk: large when alone, shrinking so a row of overlapping
// characters (each covering 0.82 of its width, plus 0.18 at the ends) fills at most 0.95 of the desk.
const seatScale = (seats: number) => Math.min(0.62, 0.95 / (0.82 * seats + 0.18));

type Layout = { left?: number; top?: number; width?: number };
type Rect = { left: number; top: number; width: number; height: number };

export interface ToolStagePlayerLike {
  readonly connected: boolean;
  readonly typing: boolean;
  readonly appearance: string;
}

export interface ToolStageRoomLike {
  readonly sessionId: string;
  readonly state?: {
    readonly players?: {
      get(sessionId: string): ToolStagePlayerLike | undefined;
    };
  };
  readonly onStateChange: {
    (callback: () => void): unknown;
    remove(callback: () => void): unknown;
  };
}

export interface ToolStageWindowLike {
  readonly innerWidth: number;
  readonly innerHeight: number;
  addEventListener(type: string, listener: (event: Event) => void, options?: AddEventListenerOptions): void;
  setInterval(handler: () => void, timeout?: number): number;
  clearInterval(id: number): void;
}

export interface ToolStageDocumentLike {
  readonly activeElement: EventTarget | null;
  readonly body: { readonly classList: Pick<DOMTokenList, 'add' | 'remove'> } | null;
  createElement(tagName: string): HTMLElement;
  getElementById?(id: string): HTMLElement | null;
}

export type ToolStageDrawPreview = (
  canvas: HTMLCanvasElement,
  appearance: JoinOptions['appearance'],
  frameIndex: number,
) => Promise<void>;

export interface ToolStageOptions {
  root?: HTMLElement;
  seats?: HTMLElement;
  toggle?: HTMLButtonElement;
  grip?: HTMLElement;
  targetWindow?: ToolStageWindowLike;
  targetDocument?: ToolStageDocumentLike;
  drawPreview?: ToolStageDrawPreview;
}

let cachedDrawPreview: Promise<ToolStageDrawPreview> | undefined;
function defaultDrawPreview(
  canvas: HTMLCanvasElement,
  appearance: JoinOptions['appearance'],
  frameIndex: number,
): Promise<void> {
  if (typeof Image === 'undefined') return Promise.resolve();
  if (!cachedDrawPreview) {
    cachedDrawPreview = import('../appearancePreview.js').then(module => module.drawAppearancePreview);
  }
  return cachedDrawPreview.then(draw => draw(canvas, appearance, frameIndex));
}

function requireElement<T extends HTMLElement>(doc: ToolStageDocumentLike, id: string): T {
  const node = doc.getElementById?.(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
}

/**
 * Keys typed after clicking into an embedded page stay with that page. Grabbing the tool's own frame
 * hands the keyboard back to the map; the pointerdown handlers cancel the browser's own focus change.
 */
export function releaseToolFocus(doc: Pick<ToolStageDocumentLike, 'activeElement'> | undefined = typeof document !== 'undefined' ? document : undefined): void {
  const active = doc && deepActiveElement(doc);
  if (!active || typeof active !== 'object') return;
  if (typeof HTMLIFrameElement !== 'undefined' && active instanceof HTMLIFrameElement) {
    active.blur();
    return;
  }
  const candidate = active as { tagName?: unknown; blur?: () => void };
  if (typeof candidate.tagName === 'string' && candidate.tagName.toUpperCase() === 'IFRAME' && typeof candidate.blur === 'function') {
    candidate.blur();
  }
}

/**
 * A fixed-length desk above an open embedded tool, seating up to four people who have the same tool open,
 * ordered by `joinedAt` then `sessionId`, so everyone sees the same row: first in the middle, then right,
 * left, far right. Characters shrink as the row fills; a newcomer slides in from its side while the others
 * make room. Seated characters show typing dots while composing chat and bounce while speaking.
 *
 * Host-managed and room-reusable: attach/detach rooms across joins and abort all DOM/window listeners on dispose.
 */
export class ToolStage {
  private readonly doc: ToolStageDocumentLike;
  private readonly win: ToolStageWindowLike;
  private readonly root: HTMLElement;
  private readonly seats: HTMLElement;
  private readonly toggle: HTMLButtonElement;
  private readonly drawPreview: ToolStageDrawPreview;
  private readonly controller = new AbortController();
  private layout: Layout = {};
  private visible = readPreference(VISIBLE_KEY) !== 'false';
  private activeOwner?: string;
  private participants: PluginStageParticipant[] = [];
  private shown = '';
  private seated = new Map<string, HTMLElement>();
  private status?: number;
  private room?: ToolStageRoomLike;
  private speaking: (sessionId: string) => boolean = () => false;
  private disposed = false;
  private readonly refresh = () => {
    if (!this.disposed && this.activeOwner) this.render(false);
  };

  constructor(options: ToolStageOptions = {}) {
    const doc = options.targetDocument ?? options.root?.ownerDocument ?? document;
    const win: ToolStageWindowLike = options.targetWindow ?? window;
    this.doc = doc;
    this.win = win;
    this.root = options.root ?? requireElement(doc, 'tool-stage');
    this.seats = options.seats ?? requireElement(doc, 'tool-stage-seats');
    this.toggle = options.toggle ?? requireElement<HTMLButtonElement>(doc, 'tool-stage-toggle');
    this.drawPreview = options.drawPreview ?? defaultDrawPreview;

    const saved = readJsonPreference(LAYOUT_KEY);
    if (saved && typeof saved === 'object') {
      for (const key of ['left', 'top', 'width'] as const) {
        const value = (saved as Record<string, unknown>)[key];
        if (typeof value === 'number' && Number.isFinite(value)) this.layout[key] = value;
      }
    }

    const grip = options.grip ?? this.root.querySelector<HTMLElement>('.tool-stage-grip');
    if (!grip) throw new Error('Missing tool stage grip');

    const listenerOptions: AddEventListenerOptions = { signal: this.controller.signal };
    this.track(this.root, (start, dx, dy) => {
      this.layout.left = start.left + dx;
      this.layout.top = start.top + dy;
    }, event => event.target !== grip, listenerOptions);

    this.track(grip, (start, dx, dy) => {
      // Keep the bottom-right corner in place; the larger drag axis wins.
      const scaledY = dy * start.width / start.height;
      const width = clampWidth(start.width - (Math.abs(dx) > Math.abs(scaledY) ? dx : scaledY));
      this.layout.width = width;
      this.layout.left = start.left + start.width - width;
      this.layout.top = start.top + start.height - width * start.height / start.width;
    }, () => true, listenerOptions);

    this.toggle.addEventListener('click', () => {
      this.visible = !this.visible;
      writePreference(VISIBLE_KEY, String(this.visible));
      releaseToolFocus(this.doc);
      this.toggle.blur(); // Return keyboard movement to the map.
      this.sync();
    }, listenerOptions);

    this.win.addEventListener('resize', () => {
      if (!this.root.hidden) this.apply();
    }, listenerOptions);

    this.sync();
  }

  attachRoom(room: ToolStageRoomLike, speaking: (sessionId: string) => boolean = () => false): void {
    if (this.disposed) return;
    this.detachRoom();
    this.room = room;
    this.speaking = speaking;
    room.onStateChange(this.refresh);
  }

  detachRoom(): void {
    this.hide();
    if (this.room) {
      this.room.onStateChange.remove(this.refresh);
      this.room = undefined;
    }
    this.speaking = () => false;
  }

  show(ownerId: string, participants: readonly PluginStageParticipant[]): void {
    if (this.disposed || !this.room) return;
    const isNewOwner = this.activeOwner !== ownerId;
    if (isNewOwner) {
      this.seats.replaceChildren();
      this.seated.clear();
      this.shown = '';
    }
    this.activeOwner = ownerId;
    this.participants = [...participants];
    if (this.status === undefined) {
      this.status = this.win.setInterval(() => this.animate(), 100);
    }
    this.render(isNewOwner);
    this.animate();
    this.sync();
  }

  update(ownerId: string, participants: readonly PluginStageParticipant[]): void {
    if (this.disposed || this.activeOwner !== ownerId) return;
    this.participants = [...participants];
    this.render(false);
    this.animate();
  }

  hide(ownerId?: string): void {
    if (ownerId !== undefined && this.activeOwner !== ownerId) return;
    this.activeOwner = undefined;
    this.participants = [];
    this.shown = '';
    if (this.status !== undefined) {
      this.win.clearInterval(this.status);
      this.status = undefined;
    }
    this.seats.replaceChildren();
    this.seated.clear();
    this.sync();
  }

  isActive(ownerId?: string): boolean {
    if (ownerId === undefined) return this.activeOwner !== undefined;
    return this.activeOwner === ownerId;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachRoom();
    this.controller.abort();
    this.root.classList.remove('adjusting');
    this.doc.body?.classList.remove('tool-adjusting');
  }

  private sync(): void {
    this.root.hidden = !(this.activeOwner !== undefined && this.visible);
    this.toggle.textContent = this.visible ? '隐藏小人' : '显示小人';
    this.toggle.setAttribute('aria-pressed', String(this.visible));
    if (!this.root.hidden) this.apply();
  }

  /** Typing and speaking change without a seat change, so they are polled while the tool is open. */
  private animate(): void {
    const players = this.room?.state?.players;
    for (const [id, seat] of this.seated) {
      const player = players?.get(id);
      const speaking = Boolean(player?.connected) && this.speaking(id);
      seat.classList.toggle('speaking', speaking);
      seat.classList.toggle('typing', Boolean(player?.connected && player.typing) && !speaking);
    }
  }

  /** Re-lays the row only when the seated people or their outfits change, not on every movement tick. */
  private render(initial = false): void {
    const players = this.room?.state?.players;
    const ownId = this.room?.sessionId;
    if (!players || !ownId || !this.activeOwner) return;
    const own = players.get(ownId);
    if (!own) return;

    const joinedBySession = new Map<string, number>();
    for (const participant of this.participants) {
      const player = players.get(participant.sessionId);
      if (!player?.connected && participant.sessionId !== ownId) continue;
      const existing = joinedBySession.get(participant.sessionId);
      if (existing === undefined || participant.joinedAt < existing) {
        joinedBySession.set(participant.sessionId, participant.joinedAt);
      }
    }
    // Always ensure the local character is seated even if not yet echoed in participants.
    if (!joinedBySession.has(ownId)) {
      joinedBySession.set(ownId, Number.MAX_SAFE_INTEGER);
    }

    const present = [...joinedBySession.entries()]
      .sort(([idA, atA], [idB, atB]) => atA - atB || idA.localeCompare(idB))
      .map(([id]) => id);
    const arrival = present.slice(0, SEATS);
    if (!arrival.includes(ownId)) arrival[SEATS - 1] = ownId;

    const row: string[] = [];
    arrival.forEach((id, index) => {
      if (index % 2) row.push(id);
      else row.unshift(id);
    });

    const key = row.map(id => `${id}:${players.get(id)?.appearance ?? '{}'}`).join('|');
    if (key === this.shown) return;
    this.shown = key;

    for (const [id, seat] of this.seated) {
      if (!row.includes(id)) {
        seat.remove();
        this.seated.delete(id);
      }
    }

    // Seats stay in the DOM and are placed with `order`, so their size transitions keep running.
    row.forEach((id, position) => {
      let seat = this.seated.get(id);
      if (!seat) {
        seat = this.doc.createElement('span');
        seat.className = 'tool-stage-seat';
        seat.dataset.session = id;
        if (!initial) {
          // Left-hand seats (the third arrival) slide in from the left, the others from the right.
          seat.classList.add('entering');
          seat.style.setProperty('--enter-from', arrival.indexOf(id) === 2 ? '-1' : '1');
          seat.addEventListener('animationend', () => seat!.classList.remove('entering'), {
            once: true,
            signal: this.controller.signal,
          });
        }
        const canvas = this.doc.createElement('canvas') as HTMLCanvasElement;
        canvas.width = 16;
        canvas.height = 24;
        seat.append(canvas);
        this.seats.append(seat);
        this.seated.set(id, seat);
      }
      seat.style.order = String(position);
      // Earlier arrivals sit nearer the middle and draw in front, so neighbours tuck slightly behind.
      seat.style.zIndex = String(SEATS - arrival.indexOf(id));
      const outfit = players.get(id)?.appearance ?? '{}';
      if (seat.dataset.outfit === outfit) return;
      seat.dataset.outfit = outfit;
      const canvas = seat.querySelector('canvas');
      if (!canvas) return;
      try {
        void this.drawPreview(canvas, appearanceSchema.parse(JSON.parse(outfit)), SEATED_FRAME).catch(() => {
          canvas.hidden = true;
        });
      } catch {
        canvas.hidden = true;
      }
    });

    this.root.style.setProperty('--seat-scale', String(seatScale(row.length)));
    if (!this.root.hidden) this.apply();
  }

  private track(
    target: HTMLElement,
    update: (start: Rect, dx: number, dy: number) => void,
    accept: (event: PointerEvent) => boolean,
    listenerOptions: AddEventListenerOptions,
  ): void {
    let drag: { id: number; x: number; y: number; start: Rect } | undefined;
    target.addEventListener('pointerdown', event => {
      if (drag || event.button !== 0 || !accept(event)) return;
      event.preventDefault();
      event.stopPropagation();
      releaseToolFocus(this.doc);
      const rect = this.root.getBoundingClientRect();
      drag = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        start: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      };
      try { target.setPointerCapture(event.pointerId); } catch { /* Pointer already released. */ }
      this.root.classList.add('adjusting');
      this.doc.body?.classList.add('tool-adjusting');
    }, listenerOptions);

    target.addEventListener('pointermove', event => {
      if (drag?.id !== event.pointerId) return;
      update(drag.start, event.clientX - drag.x, event.clientY - drag.y);
      this.apply();
    }, listenerOptions);

    const end = (event: PointerEvent) => {
      if (drag?.id !== event.pointerId) return;
      drag = undefined;
      this.root.classList.remove('adjusting');
      this.doc.body?.classList.remove('tool-adjusting');
      writePreference(LAYOUT_KEY, JSON.stringify(this.layout));
    };
    target.addEventListener('pointerup', end, listenerOptions);
    target.addEventListener('pointercancel', end, listenerOptions);
    target.addEventListener('lostpointercapture', end, listenerOptions);
  }

  /** Until first dragged the stage keeps its CSS bottom-right anchor; afterwards it stays on screen. */
  private apply(): void {
    const style = this.root.style;
    if (this.layout.width !== undefined) {
      this.layout.width = Math.round(clampWidth(this.layout.width));
      style.setProperty('--stage-width', `${this.layout.width}px`);
    }
    if (this.layout.left === undefined || this.layout.top === undefined) return;
    const rect = this.root.getBoundingClientRect();
    this.layout.left = Math.round(Math.min(Math.max(EDGE, this.layout.left), Math.max(EDGE, this.win.innerWidth - rect.width - EDGE)));
    this.layout.top = Math.round(Math.min(Math.max(EDGE, this.layout.top), Math.max(EDGE, this.win.innerHeight - rect.height - EDGE)));
    Object.assign(style, { left: `${this.layout.left}px`, top: `${this.layout.top}px`, right: 'auto', bottom: 'auto' });
  }
}

function clampWidth(width: number): number {
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width));
}
