import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_APPEARANCE } from '@impartation/shared';
import {
  ToolStage,
  releaseToolFocus,
  type ToolStageDocumentLike,
  type ToolStagePlayerLike,
  type ToolStageRoomLike,
  type ToolStageWindowLike,
} from '../../frontend/src/overlay/toolStage.js';

type ListenerRecord = {
  type: string;
  listener: (event: Event) => void;
};

class FakeClassList {
  private readonly tokens = new Set<string>();

  add(...names: string[]): void {
    for (const name of names) this.tokens.add(name);
  }

  remove(...names: string[]): void {
    for (const name of names) this.tokens.delete(name);
  }

  contains(name: string): boolean {
    return this.tokens.has(name);
  }

  toggle(name: string, force?: boolean): boolean {
    const next = force ?? !this.tokens.has(name);
    if (next) this.tokens.add(name);
    else this.tokens.delete(name);
    return next;
  }
}

class FakeStyle {
  private readonly props = new Map<string, string>();
  order = '';
  zIndex = '';
  left = '';
  top = '';
  right = '';
  bottom = '';

  setProperty(name: string, value: string): void {
    this.props.set(name, value);
  }

  getPropertyValue(name: string): string {
    return this.props.get(name) ?? '';
  }
}

class FakeElement {
  readonly tagName: string;
  readonly style = new FakeStyle();
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly activeListeners = new Map<string, Set<(event: Event) => void>>();
  parentElement: FakeElement | null = null;
  hidden = false;
  textContent = '';
  width = 0;
  height = 0;
  blurred = false;

  constructor(tag: string, readonly ownerDocument: FakeDocument) {
    this.tagName = tag.toUpperCase();
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }

  set className(value: string) {
    this.attributes.set('class', value);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const child of [...this.children]) {
      child.parentElement = null;
    }
    this.children.length = 0;
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parentElement) return;
    const index = this.parentElement.children.indexOf(this);
    if (index >= 0) this.parentElement.children.splice(index, 1);
    this.parentElement = null;
  }

  querySelector(selector: string): FakeElement | null {
    if (selector.startsWith('.')) {
      const targetClass = selector.slice(1);
      for (const child of this.children) {
        if (child.className.split(/\s+/).includes(targetClass)) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
      return null;
    }
    const tag = selector.toUpperCase();
    for (const child of this.children) {
      if (child.tagName === tag) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }

  getBoundingClientRect(): DOMRect {
    return { left: 100, top: 100, width: 324, height: 340 } as DOMRect;
  }

  setPointerCapture(): void {}

  blur(): void {
    this.blurred = true;
    if (this.ownerDocument.activeElement === (this as unknown as EventTarget)) {
      this.ownerDocument.activeElement = null;
    }
  }

  addEventListener(type: string, listener: (event: Event) => void, options?: AddEventListenerOptions): void {
    if (options?.signal?.aborted) return;
    let set = this.activeListeners.get(type);
    if (!set) {
      set = new Set();
      this.activeListeners.set(type, set);
    }
    set.add(listener);
    if (options?.signal) {
      options.signal.addEventListener('abort', () => {
        this.activeListeners.get(type)?.delete(listener);
      }, { once: true });
    }
  }

  dispatch(type: string, event: Event = new Event(type)): void {
    for (const listener of [...(this.activeListeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  listenerCount(): number {
    let total = 0;
    for (const set of this.activeListeners.values()) total += set.size;
    return total;
  }
}

class FakeDocument implements ToolStageDocumentLike {
  readonly body: FakeElement;
  activeElement: EventTarget | null = null;

  constructor() {
    this.body = new FakeElement('body', this);
  }

  createElement(tag: string): HTMLElement {
    return new FakeElement(tag, this) as unknown as HTMLElement;
  }
}

class FakeWindow implements ToolStageWindowLike {
  innerWidth = 1200;
  innerHeight = 900;
  readonly activeListeners = new Map<string, Set<(event: Event) => void>>();
  readonly activeIntervals = new Map<number, () => void>();
  private nextTimerId = 1;

  addEventListener(type: string, listener: (event: Event) => void, options?: AddEventListenerOptions): void {
    if (options?.signal?.aborted) return;
    let set = this.activeListeners.get(type);
    if (!set) {
      set = new Set();
      this.activeListeners.set(type, set);
    }
    set.add(listener);
    if (options?.signal) {
      options.signal.addEventListener('abort', () => {
        this.activeListeners.get(type)?.delete(listener);
      }, { once: true });
    }
  }

  setInterval(handler: () => void): number {
    const id = this.nextTimerId++;
    this.activeIntervals.set(id, handler);
    return id;
  }

  clearInterval(id: number): void {
    this.activeIntervals.delete(id);
  }

  tickIntervals(): void {
    for (const handler of [...this.activeIntervals.values()]) {
      handler();
    }
  }

  listenerCount(): number {
    let total = 0;
    for (const set of this.activeListeners.values()) total += set.size;
    return total;
  }
}

class FakeRoom implements ToolStageRoomLike {
  readonly state: { players: Map<string, ToolStagePlayerLike> };
  readonly stateListeners = new Set<() => void>();
  readonly onStateChange: ToolStageRoomLike['onStateChange'];

  constructor(
    readonly sessionId: string,
    players: Record<string, Partial<ToolStagePlayerLike>>,
  ) {
    const map = new Map<string, ToolStagePlayerLike>();
    const defaultOutfit = JSON.stringify(DEFAULT_APPEARANCE);
    for (const [id, data] of Object.entries(players)) {
      map.set(id, {
        connected: data.connected ?? true,
        typing: data.typing ?? false,
        appearance: data.appearance ?? defaultOutfit,
      });
    }
    this.state = { players: map };

    const signal = ((callback: () => void) => {
      this.stateListeners.add(callback);
      return callback;
    }) as ToolStageRoomLike['onStateChange'];
    signal.remove = (callback: () => void) => {
      this.stateListeners.delete(callback);
    };
    this.onStateChange = signal;
  }

  emitStateChange(): void {
    for (const listener of [...this.stateListeners]) {
      listener();
    }
  }
}

function createFixture() {
  const doc = new FakeDocument();
  const win = new FakeWindow();
  const root = new FakeElement('div', doc);
  const seats = new FakeElement('span', doc);
  const grip = new FakeElement('span', doc);
  grip.className = 'resize-grip tool-stage-grip';
  const toggle = new FakeElement('button', doc);
  root.append(seats, grip);

  let previewDraws = 0;
  const stage = new ToolStage({
    root: root as unknown as HTMLElement,
    seats: seats as unknown as HTMLElement,
    toggle: toggle as unknown as HTMLButtonElement,
    grip: grip as unknown as HTMLElement,
    targetWindow: win,
    targetDocument: doc,
    drawPreview: async () => { previewDraws++; },
  });

  const seatOrder = () => [...seats.children]
    .sort((a, b) => Number(a.style.order) - Number(b.style.order))
    .map(node => node.dataset.session);

  const seatBySession = (id: string) => seats.children.find(node => node.dataset.session === id);

  return {
    doc,
    win,
    root,
    seats,
    grip,
    toggle,
    stage,
    seatOrder,
    seatBySession,
    getPreviewDraws: () => previewDraws,
  };
}

test('ToolStage seats participants center-outward (max 4, own always seated) and re-centers on leave', () => {
  const fixture = createFixture();
  const room = new FakeRoom('own', {
    own: {},
    a: {},
    b: {},
    c: {},
    d: {},
  });

  fixture.stage.attachRoom(room);
  assert.equal(fixture.stage.isActive(), false);
  assert.equal(fixture.root.hidden, true);

  // [own] -> initial arrival does not animate entering
  fixture.stage.show('plugin:web', [{ sessionId: 'own', joinedAt: 100 }]);
  assert.equal(fixture.stage.isActive('plugin:web'), true);
  assert.equal(fixture.stage.isActive('other'), false);
  assert.equal(fixture.root.hidden, false);
  assert.deepEqual(fixture.seatOrder(), ['own']);
  assert.equal(fixture.seatBySession('own')!.classList.contains('entering'), false);

  // [own, a] -> newcomer slides in from right (--enter-from = 1)
  fixture.stage.update('plugin:web', [
    { sessionId: 'own', joinedAt: 100 },
    { sessionId: 'a', joinedAt: 200 },
  ]);
  assert.deepEqual(fixture.seatOrder(), ['own', 'a']);
  assert.equal(fixture.seatBySession('a')!.classList.contains('entering'), true);
  assert.equal(fixture.seatBySession('a')!.style.getPropertyValue('--enter-from'), '1');

  // [b, own, a] -> 3rd arrival slides in from left (--enter-from = -1)
  fixture.stage.update('plugin:web', [
    { sessionId: 'own', joinedAt: 100 },
    { sessionId: 'a', joinedAt: 200 },
    { sessionId: 'b', joinedAt: 300 },
  ]);
  assert.deepEqual(fixture.seatOrder(), ['b', 'own', 'a']);
  assert.equal(fixture.seatBySession('b')!.classList.contains('entering'), true);
  assert.equal(fixture.seatBySession('b')!.style.getPropertyValue('--enter-from'), '-1');

  // [b, own, a, c] -> 4th arrival slides in from right (--enter-from = 1)
  fixture.stage.update('plugin:web', [
    { sessionId: 'own', joinedAt: 100 },
    { sessionId: 'a', joinedAt: 200 },
    { sessionId: 'b', joinedAt: 300 },
    { sessionId: 'c', joinedAt: 400 },
  ]);
  assert.deepEqual(fixture.seatOrder(), ['b', 'own', 'a', 'c']);
  assert.equal(fixture.seatBySession('c')!.style.getPropertyValue('--enter-from'), '1');

  // Max 4 seats, own always seated even when 5th in arrival order
  fixture.stage.update('plugin:web', [
    { sessionId: 'a', joinedAt: 10 },
    { sessionId: 'b', joinedAt: 20 },
    { sessionId: 'c', joinedAt: 30 },
    { sessionId: 'd', joinedAt: 40 },
    { sessionId: 'own', joinedAt: 50 },
  ]);
  assert.deepEqual(fixture.seatOrder(), ['c', 'a', 'b', 'own']);

  // Leaving re-centers the row
  fixture.stage.update('plugin:web', [
    { sessionId: 'own', joinedAt: 100 },
    { sessionId: 'b', joinedAt: 300 },
  ]);
  assert.deepEqual(fixture.seatOrder(), ['own', 'b']);

  // Wrong owner cannot update or hide active stage
  fixture.stage.update('other-plugin', [{ sessionId: 'own', joinedAt: 100 }]);
  assert.deepEqual(fixture.seatOrder(), ['own', 'b']);
  fixture.stage.hide('other-plugin');
  assert.equal(fixture.stage.isActive('plugin:web'), true);

  fixture.stage.dispose();
});

test('ToolStage polls typing/speaking, updates outfits on room state change, and blurs iframe via releaseToolFocus', () => {
  const fixture = createFixture();
  const speakingIds = new Set<string>();
  const room = new FakeRoom('own', {
    own: { typing: false },
    peer: { typing: true },
  });

  fixture.stage.attachRoom(room, id => speakingIds.has(id));
  fixture.stage.show('plugin:web', [
    { sessionId: 'own', joinedAt: 100 },
    { sessionId: 'peer', joinedAt: 200 },
  ]);

  assert.equal(fixture.seatBySession('peer')!.classList.contains('typing'), true);
  assert.equal(fixture.seatBySession('peer')!.classList.contains('speaking'), false);

  // Speaking suppresses typing dots
  speakingIds.add('peer');
  fixture.win.tickIntervals();
  assert.equal(fixture.seatBySession('peer')!.classList.contains('speaking'), true);
  assert.equal(fixture.seatBySession('peer')!.classList.contains('typing'), false);

  // Outfit update triggers preview redraw via room.onStateChange
  const drawsBefore = fixture.getPreviewDraws();
  room.state.players.set('peer', {
    connected: true,
    typing: false,
    appearance: JSON.stringify({
      ...DEFAULT_APPEARANCE,
      hair: { ...DEFAULT_APPEARANCE.hair, color: '#112233' },
    }),
  });
  room.emitStateChange();
  assert.equal(fixture.getPreviewDraws(), drawsBefore + 1);

  // releaseToolFocus blurs focused iframe
  const iframe = new FakeElement('iframe', fixture.doc);
  fixture.doc.activeElement = iframe as unknown as EventTarget;
  releaseToolFocus(fixture.doc);
  assert.equal(iframe.blurred, true);
  assert.equal(fixture.doc.activeElement, null);

  fixture.stage.dispose();
});

test('ToolStage leaks zero listeners and zero intervals across repeated room lifecycles and dispose()', () => {
  const fixture = createFixture();
  assert.ok(fixture.root.listenerCount() > 0);
  assert.ok(fixture.grip.listenerCount() > 0);
  assert.ok(fixture.toggle.listenerCount() > 0);
  assert.ok(fixture.win.listenerCount() > 0);

  const rooms: FakeRoom[] = [];
  for (let round = 0; round < 5; round++) {
    const room = new FakeRoom(`own-${round}`, {
      [`own-${round}`]: {},
      [`peer-${round}`]: {},
    });
    rooms.push(room);

    fixture.stage.attachRoom(room);
    assert.equal(room.stateListeners.size, 1);

    // Repeated show calls must deduplicate the polling interval
    fixture.stage.show('plugin:web', [{ sessionId: `own-${round}`, joinedAt: 1 }]);
    fixture.stage.show('plugin:web', [
      { sessionId: `own-${round}`, joinedAt: 1 },
      { sessionId: `peer-${round}`, joinedAt: 2 },
    ]);
    assert.equal(fixture.win.activeIntervals.size, 1);

    fixture.stage.update('plugin:web', [{ sessionId: `own-${round}`, joinedAt: 1 }]);
    assert.equal(fixture.win.activeIntervals.size, 1);

    fixture.stage.hide('plugin:web');
    assert.equal(fixture.win.activeIntervals.size, 0);
    assert.equal(fixture.seats.children.length, 0);

    fixture.stage.detachRoom();
    assert.equal(room.stateListeners.size, 0);
  }

  // Attaching a new room while active detaches the previous room cleanly
  const roomA = new FakeRoom('a', { a: {} });
  const roomB = new FakeRoom('b', { b: {} });
  fixture.stage.attachRoom(roomA);
  fixture.stage.show('plugin:web', [{ sessionId: 'a', joinedAt: 1 }]);
  assert.equal(fixture.win.activeIntervals.size, 1);

  fixture.stage.attachRoom(roomB);
  assert.equal(roomA.stateListeners.size, 0);
  assert.equal(roomB.stateListeners.size, 1);
  assert.equal(fixture.win.activeIntervals.size, 0);
  assert.equal(fixture.stage.isActive(), false);

  fixture.stage.show('plugin:web', [{ sessionId: 'b', joinedAt: 1 }]);
  assert.equal(fixture.win.activeIntervals.size, 1);

  // Dispose tears down ALL DOM, window, room listeners and intervals (idempotently)
  fixture.stage.dispose();
  fixture.stage.dispose();

  assert.equal(fixture.root.listenerCount(), 0);
  assert.equal(fixture.grip.listenerCount(), 0);
  assert.equal(fixture.toggle.listenerCount(), 0);
  assert.equal(fixture.win.listenerCount(), 0);
  assert.equal(fixture.win.activeIntervals.size, 0);
  assert.equal(fixture.seats.children.length, 0);
  assert.equal(roomB.stateListeners.size, 0);
  for (const room of rooms) {
    assert.equal(room.stateListeners.size, 0);
  }
});
