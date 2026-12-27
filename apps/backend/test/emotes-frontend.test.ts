import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EMOTE_DISPLAY_MS,
  type EmoteEvent,
  type EmoteItem,
  type EmoteManifestResponse,
  type EmotePack,
} from '@impartation/shared';
import {
  EMOTE_QUICKBAR_SIZE,
  EMOTE_QUICKBAR_STORAGE_KEY,
  EmoteCatalog,
  assignQuickbarSlot,
  loadQuickbarSlots,
  saveQuickbarSlots,
} from '../../frontend/src/emotes/catalog.js';
import {
  EmoteBubbleManager,
  type PlayerOverlayAnchorLike,
} from '../../frontend/src/emotes/bubbles.js';
import {
  WorldOverlayHost,
  type CameraProjection,
} from '../../frontend/src/overlay/worldOverlayHost.js';
import {
  InputRouter,
  type InputRouterDocument,
} from '../../frontend/src/overlay/inputRouter.js';

class FakeCanvasContext {
  readonly drawCalls: Array<{ image: unknown; dx: number; dy: number; dw: number; dh: number }> = [];
  clearRect(): void {}
  drawImage(image: unknown, dx: number, dy: number, dw: number, dh: number): void {
    this.drawCalls.push({ image, dx, dy, dw, dh });
  }
}

class FakeElement {
  readonly tagName: string;
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Set<(event: Event) => void>>();
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  hidden = false;
  textContent = '';
  type = '';
  src = '';
  alt = '';
  decoding = '';
  loading = '';
  draggable = false;
  complete = false;
  naturalWidth = 0;
  naturalHeight = 0;
  width = 0;
  height = 0;
  isContentEditable = false;
  offsetWidth = 66;
  offsetHeight = 66;
  readonly canvasContext = new FakeCanvasContext();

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

  replaceWith(replacement: FakeElement): void {
    const parent = this.parentElement;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index === -1) return;
    replacement.remove();
    replacement.parentElement = parent;
    parent.children[index] = replacement;
    this.parentElement = null;
  }

  remove(): void {
    if (!this.parentElement) return;
    const index = this.parentElement.children.indexOf(this);
    if (index >= 0) this.parentElement.children.splice(index, 1);
    this.parentElement = null;
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  dispatch(type: string): void {
    const event = new Event(type);
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  getContext(kind: string): FakeCanvasContext | null {
    return this.tagName === 'CANVAS' && kind === '2d' ? this.canvasContext : null;
  }

  findByTag(tagName: string): FakeElement | undefined {
    const upper = tagName.toUpperCase();
    if (this.tagName === upper) return this;
    for (const child of this.children) {
      const found = child.findByTag(upper);
      if (found) return found;
    }
    return undefined;
  }
}

class FakeDocument {
  readonly body: FakeElement;

  constructor() {
    this.body = new FakeElement('body', this);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
}

class FakeTimers {
  private nextId = 1;
  readonly active = new Map<number, { fn: () => void; runAt: number }>();
  nowMs = 10_000;

  readonly now = (): number => this.nowMs;

  readonly setTimeout = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = this.nextId++;
    this.active.set(id, { fn, runAt: this.nowMs + ms });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  readonly clearTimeout = (handle: ReturnType<typeof setTimeout>): void => {
    this.active.delete(handle as unknown as number);
  };

  advance(ms: number): void {
    this.nowMs += ms;
    while (true) {
      let nextEntry: [number, { fn: () => void; runAt: number }] | undefined;
      for (const entry of this.active.entries()) {
        if (entry[1].runAt <= this.nowMs && (!nextEntry || entry[1].runAt < nextEntry[1].runAt)) {
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      this.active.delete(nextEntry[0]);
      nextEntry[1].fn();
    }
  }
}

function makeEmoteItem(
  packId: string,
  emoteId: string,
  overrides: Partial<EmoteItem> = {},
): EmoteItem {
  return {
    id: `${packId}:${emoteId}`,
    packId,
    emoteId,
    label: emoteId,
    url: `/api/emotes/${packId}/${emoteId}`,
    mimeType: overrides.animated ? 'image/gif' : 'image/png',
    width: 32,
    height: 32,
    animated: false,
    frameCount: overrides.animated ? 4 : 1,
    ...overrides,
  };
}

function makeSampleManifest(): EmoteManifestResponse {
  const pixelPack: EmotePack = {
    id: 'pixel',
    name: '像素小表情',
    pixelArt: true,
    source: 'world',
    emotes: [
      makeEmoteItem('pixel', 'wave', { label: '挥手' }),
      makeEmoteItem('pixel', 'heart', { label: '比心' }),
      makeEmoteItem('pixel', 'dance', { label: '跳舞', animated: true }),
      makeEmoteItem('pixel', 'party', { label: '派对', animated: true }),
    ],
  };
  const smoothPack: EmotePack = {
    id: 'stickers',
    name: '贴纸包',
    pixelArt: false,
    source: 'world',
    emotes: [
      makeEmoteItem('stickers', 'ok', { label: '好的', width: 64, height: 64 }),
      makeEmoteItem('stickers', 'clap', { label: '鼓掌', animated: true, width: 64, height: 48 }),
      makeEmoteItem('stickers', 'coffee', { label: '咖啡', width: 64, height: 64 }),
      makeEmoteItem('stickers', 'sleep', { label: '困了', width: 64, height: 64 }),
    ],
  };
  return { packs: [pixelPack, smoothPack] };
}

function makeEmoteEvent(overrides: Partial<EmoteEvent> = {}): EmoteEvent {
  return {
    eventId: 'evt-1',
    sessionId: 'player-a',
    userId: 'user-a',
    name: '小明',
    emoteId: 'pixel:wave',
    mapId: 'hall',
    sentAt: 10_000,
    ...overrides,
  };
}

function createKeydownEvent(
  key: string,
  options: {
    repeat?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    isComposing?: boolean;
    defaultPrevented?: boolean;
  } = {},
): Event & {
  key: string;
  repeat: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing: boolean;
} {
  const event = new Event('keydown', { cancelable: true }) as Event & {
    key: string;
    repeat: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    isComposing: boolean;
  };
  event.key = key;
  event.repeat = options.repeat ?? false;
  event.ctrlKey = options.ctrlKey ?? false;
  event.metaKey = options.metaKey ?? false;
  event.altKey = options.altKey ?? false;
  event.isComposing = options.isComposing ?? false;
  if (options.defaultPrevented) event.preventDefault();
  return event;
}

test('EmoteCatalog parses manifest, handles empty state, and manages quickbar persistence cleanly', () => {
  const empty = new EmoteCatalog({ packs: [] });
  assert.equal(empty.isEmpty(), true);
  assert.equal(empty.allEmotes.length, 0);
  assert.equal(empty.get('pixel:wave'), undefined);
  assert.deepEqual(loadQuickbarSlots(empty, { read: () => null }), [null, null, null, null, null, null]);

  const catalog = new EmoteCatalog(makeSampleManifest());
  assert.equal(catalog.isEmpty(), false);
  assert.equal(catalog.packs.length, 2);
  assert.equal(catalog.allEmotes.length, 8);
  assert.equal(catalog.get('pixel:wave')?.pack.pixelArt, true);
  assert.equal(catalog.get('stickers:ok')?.pack.pixelArt, false);

  // Default fill uses catalog order up to EMOTE_QUICKBAR_SIZE (6)
  const defaultSlots = loadQuickbarSlots(catalog, { read: () => null });
  assert.equal(defaultSlots.length, EMOTE_QUICKBAR_SIZE);
  assert.deepEqual(defaultSlots, [
    'pixel:wave',
    'pixel:heart',
    'pixel:dance',
    'pixel:party',
    'stickers:ok',
    'stickers:clap',
  ]);

  // Catalog with fewer than 6 emotes leaves remaining slots null
  const smallCatalog = new EmoteCatalog({
    packs: [{
      id: 'mini',
      name: '迷你',
      pixelArt: true,
      source: 'world',
      emotes: [makeEmoteItem('mini', 'a'), makeEmoteItem('mini', 'b')],
    }],
  });
  assert.deepEqual(loadQuickbarSlots(smallCatalog, { read: () => null }), [
    'mini:a',
    'mini:b',
    null,
    null,
    null,
    null,
  ]);

  // Preserves valid saved slots, prunes removed IDs, and refills remaining empty slots without duplicates
  const savedStore = new Map<string, string>();
  const storage = {
    read: (key: string) => savedStore.get(key) ?? null,
    write: (key: string, value: string) => { savedStore.set(key, value); },
  };
  saveQuickbarSlots(['stickers:coffee', 'deleted:gone', 'pixel:heart', 'stickers:coffee', null, 'stickers:sleep'], storage);
  assert.equal(savedStore.has(EMOTE_QUICKBAR_STORAGE_KEY), true);
  const loaded = loadQuickbarSlots(catalog, storage);
  assert.deepEqual(loaded, [
    'stickers:coffee',
    'pixel:wave',
    'pixel:heart',
    'pixel:dance',
    'pixel:party',
    'stickers:sleep',
  ]);
  assert.equal(new Set(loaded).size, EMOTE_QUICKBAR_SIZE);

  // Malformed storage falls back to catalog defaults
  assert.deepEqual(loadQuickbarSlots(catalog, { read: () => '{bad json' }), defaultSlots);

  // assignQuickbarSlot swaps existing emote to prevent duplicates
  const swapped = assignQuickbarSlot(defaultSlots, 0, 'stickers:ok');
  assert.deepEqual(swapped, [
    'stickers:ok',
    'pixel:heart',
    'pixel:dance',
    'pixel:party',
    'pixel:wave',
    'stickers:clap',
  ]);
  const replaced = assignQuickbarSlot(swapped, 1, 'stickers:coffee');
  assert.equal(replaced[1], 'stickers:coffee');
  assert.equal(new Set(replaced).size, EMOTE_QUICKBAR_SIZE);
  assert.deepEqual(assignQuickbarSlot(replaced, 99, 'pixel:wave'), replaced);
});

test('InputRouter dispatches 1-6 quick emotes only when map input is allowed', () => {
  const doc = new FakeDocument();
  const win = new EventTarget();
  let mapOpen = true;
  let modalOpen = false;
  let hidden = false;
  let focused = true;
  let activeElement: EventTarget | null = doc.createElement('canvas') as unknown as EventTarget;

  const triggered: number[] = [];
  let acceptQuickEmote = true;

  const targetDocument: InputRouterDocument = {
    get hidden() { return hidden; },
    get activeElement() { return activeElement; },
    hasFocus: () => focused,
  };

  const router = new InputRouter({
    isMapOpen: () => mapOpen,
    isModalOpen: () => modalOpen,
    closeModal: () => false,
    activatePrimaryEntry: () => false,
    activateFallbackAction: () => {},
    onQuickEmote: slotIndex => {
      triggered.push(slotIndex);
      return acceptQuickEmote;
    },
    targetWindow: win,
    targetDocument,
  });

  // Keys 1..6 fire slot indices 0..5 and call preventDefault when handled
  for (let i = 1; i <= 6; i++) {
    const ev = createKeydownEvent(String(i));
    win.dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, true);
  }
  assert.deepEqual(triggered, [0, 1, 2, 3, 4, 5]);

  // Does not preventDefault when handler returns false
  triggered.length = 0;
  acceptQuickEmote = false;
  const unhandled = createKeydownEvent('1');
  win.dispatchEvent(unhandled);
  assert.equal(unhandled.defaultPrevented, false);
  assert.deepEqual(triggered, [0]);
  acceptQuickEmote = true;

  // Out-of-range digits ignored
  triggered.length = 0;
  for (const key of ['0', '7', '9', 'F1', 'a']) {
    const ev = createKeydownEvent(key);
    win.dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, false);
  }
  assert.deepEqual(triggered, []);

  // Blocked for modifier keys and repeat
  for (const opts of [{ repeat: true }, { ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
    const ev = createKeydownEvent('2', opts);
    win.dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, false);
  }
  assert.deepEqual(triggered, []);

  // Blocked inside text input, textarea, select, contentEditable
  const textInput = doc.createElement('input');
  textInput.type = 'text';
  activeElement = textInput as unknown as EventTarget;
  win.dispatchEvent(createKeydownEvent('1'));

  activeElement = doc.createElement('textarea') as unknown as EventTarget;
  win.dispatchEvent(createKeydownEvent('2'));

  activeElement = doc.createElement('select') as unknown as EventTarget;
  win.dispatchEvent(createKeydownEvent('3'));

  const editableDiv = doc.createElement('div');
  editableDiv.isContentEditable = true;
  activeElement = editableDiv as unknown as EventTarget;
  win.dispatchEvent(createKeydownEvent('4'));
  assert.deepEqual(triggered, []);

  // Allowed on non-text checkbox input
  const checkbox = doc.createElement('input');
  checkbox.type = 'checkbox';
  activeElement = checkbox as unknown as EventTarget;
  win.dispatchEvent(createKeydownEvent('3'));
  assert.deepEqual(triggered, [2]);

  activeElement = doc.createElement('canvas') as unknown as EventTarget;
  triggered.length = 0;

  // Blocked during IME composition
  win.dispatchEvent(new Event('compositionstart'));
  win.dispatchEvent(createKeydownEvent('1'));
  win.dispatchEvent(new Event('compositionend'));
  win.dispatchEvent(createKeydownEvent('1', { isComposing: true }));
  assert.deepEqual(triggered, []);

  // Blocked when modal is open, map closed, document hidden, or unfocused
  modalOpen = true;
  win.dispatchEvent(createKeydownEvent('1'));
  modalOpen = false;

  mapOpen = false;
  win.dispatchEvent(createKeydownEvent('1'));
  mapOpen = true;

  hidden = true;
  win.dispatchEvent(createKeydownEvent('1'));
  hidden = false;

  focused = false;
  win.dispatchEvent(createKeydownEvent('1'));
  focused = true;

  assert.deepEqual(triggered, []);

  router.dispose();
  win.dispatchEvent(createKeydownEvent('1'));
  assert.deepEqual(triggered, []);
});

test('EmoteBubbleManager handles rendering, pixelArt, replacement, animated cap, reduced motion, visibility, and anchor sync', () => {
  const doc = new FakeDocument();
  const container = doc.createElement('div');
  const overlayHost = new WorldOverlayHost(container as unknown as HTMLElement);
  const camera: CameraProjection = {
    scrollX: 0,
    scrollY: 0,
    zoomX: 2,
    zoomY: 2,
    width: 800,
    height: 600,
    originX: 0.5,
    originY: 0.5,
  };
  const fakeCanvas = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 } as DOMRect),
  } as unknown as HTMLCanvasElement;
  overlayHost.attachCamera({ getCamera: () => camera, getCanvas: () => fakeCanvas });

  const catalog = new EmoteCatalog(makeSampleManifest());
  const timers = new FakeTimers();
  let currentMapId = 'hall';
  let docHidden = false;
  let reducedMotion = false;

  const manager = new EmoteBubbleManager({
    overlayHost,
    getCatalog: () => catalog,
    getCurrentMapId: () => currentMapId,
    maxConcurrentAnimated: 2,
    isDocumentHidden: () => docHidden,
    now: timers.now,
    prefersReducedMotion: () => reducedMotion,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    document: doc as unknown as Document,
  });

  // Cross-map event ignored
  assert.equal(manager.show(makeEmoteEvent({ mapId: 'garden', sentAt: timers.now() })), false);
  assert.equal(container.children.length, 0);

  // Unknown emote ignored
  assert.equal(manager.show(makeEmoteEvent({ emoteId: 'pixel:unknown', sentAt: timers.now() })), false);
  assert.equal(container.children.length, 0);

  // Pixel art emote gets .emote-pixel class; non-pixel emote does not
  const anchors = new Map<string, PlayerOverlayAnchorLike>([
    ['player-a', { x: 400, y: 300, hasStatusRow: false }],
    ['player-b', { x: 420, y: 300, hasStatusRow: true }],
    ['player-c', { x: 440, y: 300, hasStatusRow: false }],
    ['player-d', { x: 460, y: 300, hasStatusRow: false }],
  ]);
  manager.syncAnchors(anchors);

  assert.equal(manager.show(makeEmoteEvent({ sessionId: 'player-a', emoteId: 'pixel:wave', sentAt: timers.now() })), true);
  assert.equal(manager.hasActive('player-a'), true);
  assert.equal(container.children.length, 1);
  const bubbleA1 = container.children[0]!;
  const imgA1 = bubbleA1.findByTag('img')!;
  assert.equal(imgA1.src, '/api/emotes/pixel/wave');
  assert.equal(imgA1.className.includes('emote-pixel'), true);
  // Anchor (400, 300) at center of 800x600 camera -> viewport (400, 300), offsetY -8 -> y=292, width/height 66 -> (367, 226)
  assert.equal(bubbleA1.hidden, false);
  assert.equal(bubbleA1.style.transform, 'translate3d(367px, 226px, 0)');

  assert.equal(manager.show(makeEmoteEvent({ sessionId: 'player-b', emoteId: 'stickers:ok', sentAt: timers.now() })), true);
  const bubbleB = container.children[1]!;
  const imgB = bubbleB.findByTag('img')!;
  assert.equal(imgB.className.includes('emote-pixel'), false);
  // hasStatusRow=true -> offsetY=-30 -> projected (440, 300) + offsetY(-30) = (440, 270) -> (407, 204)
  assert.equal(bubbleB.style.transform, 'translate3d(407px, 204px, 0)');

  // Same-player replacement cancels previous timer and creates a fresh DOM bubble element
  timers.advance(2000);
  assert.equal(manager.show(makeEmoteEvent({ sessionId: 'player-a', emoteId: 'pixel:heart', sentAt: timers.now() })), true);
  assert.equal(container.children.length, 2);
  assert.equal(bubbleA1.parentElement, null);
  assert.equal(timers.active.size, 2);
  // Old timer would have expired at +1500ms; player-b expires at +1500ms, player-a stays alive!
  timers.advance(1600);
  assert.equal(manager.hasActive('player-b'), false);
  assert.equal(manager.hasActive('player-a'), true);
  assert.equal(container.children.length, 1);
  // Remaining ~1900ms expires player-a
  timers.advance(2000);
  assert.equal(manager.hasActive('player-a'), false);
  assert.equal(container.children.length, 0);
  assert.equal(timers.active.size, 0);

  // Concurrent animated cap evicts oldest animated bubble while keeping static bubbles untouched
  assert.equal(manager.show(makeEmoteEvent({ sessionId: 'player-a', emoteId: 'pixel:wave', sentAt: timers.now() })), true); // static
  assert.equal(manager.show(makeEmoteEvent({ sessionId: 'player-b', emoteId: 'pixel:dance', sentAt: timers.now() })), true); // anim #1
  assert.equal(manager.show(makeEmoteEvent({ sessionId: 'player-c', emoteId: 'pixel:party', sentAt: timers.now() })), true); // anim #2
  assert.equal(manager.show(makeEmoteEvent({ sessionId: 'player-d', emoteId: 'stickers:clap', sentAt: timers.now() })), true); // anim #3 -> evicts player-b
  assert.equal(manager.hasActive('player-a'), true);
  assert.equal(manager.hasActive('player-b'), false);
  assert.equal(manager.hasActive('player-c'), true);
  assert.equal(manager.hasActive('player-d'), true);

  // syncAnchors removes bubbles for players who left the map and updates offsets dynamically
  const updatedAnchors = new Map<string, PlayerOverlayAnchorLike>([
    ['player-a', { x: 400, y: 300, hasStatusRow: true }],
    ['player-c', { x: 440, y: 300, hasStatusRow: false }],
  ]);
  manager.syncAnchors(updatedAnchors);
  overlayHost.sync();
  assert.equal(manager.hasActive('player-d'), false);
  assert.equal(manager.hasActive('player-a'), true);
  const bubbleAUpdated = container.children.find(el => el.getAttribute('data-session-id') === 'player-a')!;
  // player-a now hasStatusRow=true -> offsetY=-30 -> y=270, height=66 -> ty=204
  assert.equal(bubbleAUpdated.style.transform, 'translate3d(367px, 204px, 0)');

  // Reduced motion freezes animated emote onto <canvas> on load and preserves .emote-pixel
  manager.clearAll();
  reducedMotion = true;
  manager.syncAnchors(anchors);
  assert.equal(manager.show(makeEmoteEvent({ sessionId: 'player-a', emoteId: 'pixel:dance', sentAt: timers.now() })), true);
  const reducedBubble = container.children[0]!;
  const animImg = reducedBubble.findByTag('img')!;
  animImg.naturalWidth = 32;
  animImg.naturalHeight = 32;
  animImg.dispatch('load');
  const frozenCanvas = reducedBubble.findByTag('canvas');
  assert.ok(frozenCanvas, 'animated emote should freeze to <canvas> under reduced motion');
  assert.equal(reducedBubble.findByTag('img'), undefined);
  assert.equal(frozenCanvas.width, 32);
  assert.equal(frozenCanvas.height, 32);
  assert.equal(frozenCanvas.className.includes('emote-pixel'), true);
  assert.equal(frozenCanvas.canvasContext.drawCalls.length, 1);
  reducedMotion = false;

  // Tab hidden clears active bubbles and ignores events while hidden; post-resume stale events are dropped
  docHidden = true;
  manager.onVisibilityChange(true);
  assert.equal(manager.hasActive('player-a'), false);
  assert.equal(container.children.length, 0);
  assert.equal(timers.active.size, 0);
  assert.equal(manager.show(makeEmoteEvent({ sessionId: 'player-a', sentAt: timers.now() })), false);

  // Stay hidden longer than EMOTE_DISPLAY_MS, then resume
  timers.advance(EMOTE_DISPLAY_MS + 1000);
  docHidden = false;
  manager.onVisibilityChange(false);
  manager.syncAnchors(anchors);
  // Event arriving immediately during 250ms resume drain is dropped (no burst)
  assert.equal(manager.show(makeEmoteEvent({ sessionId: 'player-a', sentAt: timers.now() - 100 })), false);
  // After 250ms drain window passes, fresh events show normally
  timers.advance(300);
  assert.equal(manager.show(makeEmoteEvent({ sessionId: 'player-a', sentAt: timers.now() })), true);
  assert.equal(manager.hasActive('player-a'), true);

  // dispose cleans up all timers and DOM anchors, and ignores subsequent calls
  manager.dispose();
  manager.dispose();
  assert.equal(timers.active.size, 0);
  assert.equal(container.children.length, 0);
  assert.equal(manager.show(makeEmoteEvent({ sessionId: 'player-a', sentAt: timers.now() })), false);
  overlayHost.dispose();
});
