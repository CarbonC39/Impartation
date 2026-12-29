import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EMOTE_DISPLAY_MS,
  parseChatEmotes,
  type ChatMessage,
  type EmoteItem,
  type EmoteManifestResponse,
  type EmotePack,
} from '@impartation/shared';
import {
  BUILTIN_EMOJIS,
  BUILTIN_EMOJI_BY_CHAR,
  BUILTIN_EMOJI_CATEGORIES,
} from '../../frontend/src/emotes/builtinEmojis.js';
import {
  EMOTE_RECENT_STORAGE_KEY,
  MAX_RECENT_EXPRESSIONS,
  EmoteCatalog,
  insertIntoChatInput,
  loadRecentExpressions,
  recordRecentExpression,
  searchExpressions,
  type RecentExpression,
} from '../../frontend/src/emotes/catalog.js';
import {
  applyEmoteCompletion,
  ChatEmoteAutocomplete,
  findEmoteTrigger,
} from '../../frontend/src/emotes/autocomplete.js';
import { EmotePickerController } from '../../frontend/src/emotes/picker.js';
import { renderChatMessageNode } from '../../frontend/src/emotes/render.js';
import {
  EmoteBubbleManager,
  MIXED_BUBBLE_DISPLAY_MS,
  type PlayerOverlayAnchorLike,
} from '../../frontend/src/emotes/bubbles.js';
import {
  WorldOverlayHost,
  type CameraProjection,
} from '../../frontend/src/overlay/worldOverlayHost.js';

class FakeCanvasContext {
  readonly drawCalls: Array<{ image: unknown; dx: number; dy: number; dw: number; dh: number }> = [];
  clearRect(): void {}
  drawImage(image: unknown, dx: number, dy: number, dw: number, dh: number): void {
    this.drawCalls.push({ image, dx, dy, dw, dh });
  }
}

class FakeTextNode {
  readonly nodeType = 3;
  parentElement: FakeElement | null = null;
  constructor(public textContent: string) {}
  remove(): void {
    if (!this.parentElement) return;
    const index = this.parentElement.childNodes.indexOf(this);
    if (index >= 0) this.parentElement.childNodes.splice(index, 1);
    this.parentElement = null;
  }
}

class FakeElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Set<(event: Event) => void>>();
  readonly childNodes: Array<FakeElement | FakeTextNode> = [];
  parentElement: FakeElement | null = null;
  hidden = false;
  disabled = false;
  value = '';
  maxLength = 500;
  selectionStart: number | null = null;
  title = '';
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

  private _textContent = '';

  constructor(tag: string, readonly ownerDocument: FakeDocument) {
    this.tagName = tag.toUpperCase();
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((node): node is FakeElement => node instanceof FakeElement);
  }

  get textContent(): string {
    if (this.childNodes.length === 0) return this._textContent;
    return this.childNodes.map(node => node.textContent).join('');
  }

  set textContent(value: string) {
    for (const child of [...this.childNodes]) child.parentElement = null;
    this.childNodes.length = 0;
    this._textContent = value;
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

  append(...nodes: Array<FakeElement | FakeTextNode | string>): void {
    for (const raw of nodes) {
      const node = typeof raw === 'string' ? new FakeTextNode(raw) : raw;
      node.remove();
      node.parentElement = this;
      this.childNodes.push(node);
    }
  }

  replaceChildren(...nodes: FakeElement[]): void {
    this.textContent = '';
    for (const node of nodes) {
      this.append(...(node.tagName === '#FRAGMENT' ? [...node.childNodes] : [node]));
    }
  }

  focus(): void { this.ownerDocument.activeElement = this; }
  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }
  setSelectionRange(start: number): void { this.selectionStart = start; }

  replaceWith(replacement: FakeElement): void {
    const parent = this.parentElement;
    if (!parent) return;
    const index = parent.childNodes.indexOf(this);
    if (index === -1) return;
    replacement.remove();
    replacement.parentElement = parent;
    parent.childNodes[index] = replacement;
    this.parentElement = null;
  }

  remove(): void {
    if (!this.parentElement) return;
    const index = this.parentElement.childNodes.indexOf(this);
    if (index >= 0) this.parentElement.childNodes.splice(index, 1);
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

  dispatch(type: string): Event {
    const event = new Event(type, { cancelable: true });
    this.dispatchEvent(event);
    return event;
  }

  dispatchEvent(event: Event): void {
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) {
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

  findAllByTag(tagName: string): FakeElement[] {
    const upper = tagName.toUpperCase();
    const out: FakeElement[] = [];
    if (this.tagName === upper) out.push(this);
    for (const child of this.children) {
      out.push(...child.findAllByTag(upper));
    }
    return out;
  }

  findAllByClass(classToken: string): FakeElement[] {
    const out: FakeElement[] = [];
    if (this.className.split(/\s+/).includes(classToken)) out.push(this);
    for (const child of this.children) {
      out.push(...child.findAllByClass(classToken));
    }
    return out;
  }
}

class FakeDocument {
  readonly body: FakeElement;
  activeElement: FakeElement | null = null;

  constructor() {
    this.body = new FakeElement('body', this);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeTextNode {
    return new FakeTextNode(text);
  }

  createDocumentFragment(): FakeElement {
    return new FakeElement('#fragment', this);
  }

  addEventListener(): void {}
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
    shortcode: emoteId,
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
      makeEmoteItem('pixel', 'wave', { label: '挥手', shortcode: 'wave' }),
      makeEmoteItem('pixel', 'heart', { label: '比心', shortcode: '比心' }),
      makeEmoteItem('pixel', 'dance', { label: '跳舞', shortcode: 'dance', animated: true }),
      makeEmoteItem('pixel', 'party', { label: '派对', shortcode: 'party', animated: true }),
    ],
  };
  const smoothPack: EmotePack = {
    id: 'stickers',
    name: '贴纸包',
    pixelArt: false,
    source: 'world',
    emotes: [
      makeEmoteItem('stickers', 'ok', { label: '好的', shortcode: 'ok', width: 64, height: 64 }),
      makeEmoteItem('stickers', 'clap', { label: '鼓掌', shortcode: 'clap', animated: true, width: 64, height: 48 }),
      makeEmoteItem('stickers', 'coffee', { label: '咖啡', shortcode: 'coffee', width: 64, height: 64 }),
      makeEmoteItem('stickers', 'sleep', { label: '困了', shortcode: 'sleep', width: 64, height: 64 }),
    ],
  };
  return { packs: [pixelPack, smoothPack] };
}

function makeChatMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'msg-1',
    sessionId: 'player-a',
    name: '小明',
    text: '你好',
    sentAt: 10_000,
    privateAreaId: '',
    ...overrides,
  };
}

test('BUILTIN_EMOJIS provides a curated, duplicate-free set across all 4 categories with Chinese, English, and pinyin keywords', () => {
  assert.ok(BUILTIN_EMOJIS.length >= 120 && BUILTIN_EMOJIS.length <= 145, `expected ~120-140 emojis, got ${BUILTIN_EMOJIS.length}`);
  assert.equal(BUILTIN_EMOJI_BY_CHAR.size, BUILTIN_EMOJIS.length, 'every built-in emoji must be unique');

  const categoryIds = new Set(BUILTIN_EMOJI_CATEGORIES.map(c => c.id));
  const counts = new Map<string, number>();
  for (const entry of BUILTIN_EMOJIS) {
    assert.ok(categoryIds.has(entry.category));
    assert.ok(entry.label.trim().length > 0);
    assert.ok(entry.keywords.length >= 2);
    counts.set(entry.category, (counts.get(entry.category) ?? 0) + 1);
  }
  for (const category of BUILTIN_EMOJI_CATEGORIES) {
    assert.ok((counts.get(category.id) ?? 0) >= 20, `category ${category.id} should be well-stocked`);
  }

  const joy = BUILTIN_EMOJI_BY_CHAR.get('😂');
  assert.ok(joy);
  assert.ok(joy.keywords.includes('笑哭'));
  assert.ok(joy.keywords.includes('lol'));
  assert.ok(joy.keywords.includes('xiaoku'));
});

test('EmoteCatalog resolves shortcodes case-insensitively, manages recent history, and ranks unified search results', () => {
  const empty = new EmoteCatalog({ packs: [] });
  assert.equal(empty.isEmpty(), true);
  assert.equal(empty.getByShortcode('wave'), undefined);

  const catalog = new EmoteCatalog(makeSampleManifest());
  assert.equal(catalog.getByShortcode('wave')?.item.id, 'pixel:wave');
  assert.equal(catalog.getByShortcode('WAVE')?.item.id, 'pixel:wave');
  assert.equal(catalog.getByShortcode('比心')?.item.id, 'pixel:heart');
  assert.equal(catalog.getByShortcode('missing'), undefined);

  // Recent expressions persistence, deduplication, capping, and stale filtering
  const store = new Map<string, string>();
  const storage = {
    read: (key: string) => store.get(key) ?? null,
    write: (key: string, value: string) => { store.set(key, value); },
  };

  let recent: RecentExpression[] = [];
  recent = recordRecentExpression(recent, { kind: 'emoji', emoji: '😂' }, storage);
  recent = recordRecentExpression(recent, { kind: 'emote', id: 'pixel:wave' }, storage);
  recent = recordRecentExpression(recent, { kind: 'emoji', emoji: '😂' }, storage); // moves to front
  assert.deepEqual(recent, [
    { kind: 'emoji', emoji: '😂' },
    { kind: 'emote', id: 'pixel:wave' },
  ]);
  assert.equal(store.has(EMOTE_RECENT_STORAGE_KEY), true);

  // Cap at MAX_RECENT_EXPRESSIONS (12)
  for (const entry of BUILTIN_EMOJIS.slice(0, 15)) {
    recent = recordRecentExpression(recent, { kind: 'emoji', emoji: entry.emoji }, storage);
  }
  assert.equal(recent.length, MAX_RECENT_EXPRESSIONS);

  // Filters unknown emojis and removed custom emotes, handles malformed JSON
  store.set(EMOTE_RECENT_STORAGE_KEY, JSON.stringify([
    { kind: 'emoji', emoji: '☕' },
    { kind: 'emoji', emoji: 'NOT_A_BUILTIN' },
    { kind: 'emote', id: 'pixel:deleted' },
    { kind: 'emote', id: 'pixel:wave' },
    { kind: 'emoji', emoji: '☕' },
  ]));
  assert.deepEqual(loadRecentExpressions(catalog, storage), [
    { kind: 'emoji', emoji: '☕' },
    { kind: 'emote', id: 'pixel:wave' },
  ]);
  assert.deepEqual(loadRecentExpressions(catalog, { read: () => '{bad json' }), []);

  // Unified search: exact > prefix > substring, custom slight tie-break over built-in emoji
  const coffeeMatches = searchExpressions('coffee', catalog);
  assert.ok(coffeeMatches.length >= 2);
  assert.equal(coffeeMatches[0]?.kind, 'emote');
  assert.equal(coffeeMatches[0]?.kind === 'emote' && coffeeMatches[0].resolved.item.id, 'stickers:coffee');
  assert.ok(coffeeMatches.some(m => m.kind === 'emoji' && m.entry.emoji === '☕'));

  // Pinyin & Chinese keyword search
  const pinyinMatches = searchExpressions('kafei', catalog);
  assert.ok(pinyinMatches.some(m => m.kind === 'emoji' && m.entry.emoji === '☕'));

  const cnMatches = searchExpressions('笑哭', catalog);
  assert.equal(cnMatches[0]?.kind, 'emoji');
  assert.equal(cnMatches[0]?.kind === 'emoji' && cnMatches[0].entry.emoji, '😂');

  // Empty query returns []
  assert.deepEqual(searchExpressions('   ', catalog), []);
});

test('insertIntoChatInput inserts at caret, replaces selection, enforces maxLength, and dispatches input', () => {
  let dispatched = 0;
  let inputValue = '你好世界';
  let selectionStart = 2;
  let selectionEnd = 2;
  const fakeInput = {
    get value() { return inputValue; },
    set value(next: string) { inputValue = next; },
    maxLength: 10,
    get selectionStart() { return selectionStart; },
    get selectionEnd() { return selectionEnd; },
    setSelectionRange(start: number, end: number) {
      selectionStart = start;
      selectionEnd = end;
    },
    dispatchEvent(event: Event) {
      if (event.type === 'input') dispatched++;
      return true;
    },
  } as unknown as HTMLInputElement;

  const currentValue = (): string => inputValue;
  insertIntoChatInput(fakeInput, '☕');
  assert.equal(currentValue(), '你好☕世界');
  assert.equal(selectionStart, 3);
  assert.equal(selectionEnd, 3);
  assert.equal(dispatched, 1);

  // Replace selected text
  selectionStart = 0;
  selectionEnd = 2;
  insertIntoChatInput(fakeInput, ':ok:');
  assert.equal(currentValue(), ':ok:☕世界');
  assert.equal(selectionStart, 4);

  // Refuses to corrupt atomic snippet when exceeding maxLength
  selectionStart = currentValue().length;
  selectionEnd = currentValue().length;
  insertIntoChatInput(fakeInput, ':very_long_shortcode:');
  assert.equal(currentValue(), ':ok:☕世界');
});

test('findEmoteTrigger and applyEmoteCompletion handle half-width/full-width colons, boundaries, and spacing', () => {
  // Start of input and after whitespace
  assert.deepEqual(findEmoteTrigger(':wav', 4), { start: 0, end: 4, query: 'wav' });
  assert.deepEqual(findEmoteTrigger('你好 ：咖啡', 6), { start: 3, end: 6, query: '咖啡' });
  assert.deepEqual(findEmoteTrigger('hi :ok world', 6), { start: 3, end: 6, query: 'ok' });

  // Non-triggers: timestamps, prose colons, empty query, double colons
  assert.equal(findEmoteTrigger('12:30', 5), null);
  assert.equal(findEmoteTrigger('注意：开心', 5), null);
  assert.equal(findEmoteTrigger(':', 1), null);
  assert.equal(findEmoteTrigger('：', 1), null);
  assert.equal(findEmoteTrigger(':wave:', 6), null);

  const catalog = new EmoteCatalog(makeSampleManifest());
  const wave = catalog.get('pixel:wave')!;
  const coffeeEmoji = BUILTIN_EMOJI_BY_CHAR.get('☕')!;

  // Custom emote adds trailing space when not followed by whitespace
  const t1 = findEmoteTrigger('hi :wav', 7)!;
  assert.deepEqual(
    applyEmoteCompletion('hi :wav', t1, { kind: 'emote', resolved: wave }),
    { value: 'hi :wave: ', cursor: 10 },
  );

  // Custom emote does NOT double-add trailing space if already followed by space
  const t2 = findEmoteTrigger('hi :wav there', 7)!;
  assert.deepEqual(
    applyEmoteCompletion('hi :wav there', t2, { kind: 'emote', resolved: wave }),
    { value: 'hi :wave: there', cursor: 9 },
  );

  // Custom emote omits trailing space if exact maxLength fits only shortcode
  assert.deepEqual(
    applyEmoteCompletion('hi :wav', t1, { kind: 'emote', resolved: wave }, 9),
    { value: 'hi :wave:', cursor: 9 },
  );

  // Unicode emoji replaces trigger directly without extra space
  const t3 = findEmoteTrigger('喝杯 ：咖啡', 6)!;
  assert.deepEqual(
    applyEmoteCompletion('喝杯 ：咖啡', t3, { kind: 'emoji', entry: coffeeEmoji }),
    { value: '喝杯 ☕', cursor: 4 },
  );
});

test('autocomplete refreshes on CJK IME commit and pointer selection preserves input focus', () => {
  const doc = new FakeDocument();
  const input = doc.createElement('input');
  const popup = doc.createElement('div');
  const catalog = new EmoteCatalog(makeSampleManifest());
  const autocomplete = new ChatEmoteAutocomplete({
    input: input as unknown as HTMLInputElement,
    popup: popup as unknown as HTMLElement,
    getCatalog: () => catalog,
  });
  input.focus();
  input.value = ':wav';
  input.dispatch('input');
  assert.equal(autocomplete.isOpen(), true);
  input.dispatch('compositionstart');
  input.value = '：开心';
  const enter = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', isComposing: false, keyCode: 13 }) as KeyboardEvent;
  assert.equal(autocomplete.handleKeyDown(enter), false);
  assert.equal(input.value, '：开心');
  input.dispatch('compositionend');
  const option = popup.findAllByClass('emote-ac-item')[0]!;
  assert.ok(option.textContent.includes('开心'));
  assert.equal(autocomplete.handleKeyDown(Object.assign(new Event('keydown'), { key: 'Enter', keyCode: 229 }) as KeyboardEvent), false);
  assert.equal(option.dispatch('pointerdown').defaultPrevented, true);
  assert.equal(doc.activeElement, input);
  option.dispatch('click');
  assert.equal(autocomplete.isOpen(), false);
  assert.equal(doc.activeElement, input);
  autocomplete.dispose();
});

test('picker toggle and search selection restore chat focus, and expression buttons cancel pointer focus', () => {
  const doc = new FakeDocument();
  const input = doc.createElement('input');
  const toggle = doc.createElement('button');
  const panel = doc.createElement('div');
  const inserted: string[] = [];
  const picker = new EmotePickerController({
    toggleButton: toggle as unknown as HTMLButtonElement,
    pickerElement: panel as unknown as HTMLElement,
    anchorElement: panel as unknown as HTMLElement,
    catalog: new EmoteCatalog(makeSampleManifest()),
    onInsert: snippet => inserted.push(snippet),
    focusInput: () => {
      assert.notEqual(doc.activeElement, toggle);
      input.focus();
    },
  });
  picker.setConnected(true);
  toggle.focus();
  toggle.dispatch('click');
  assert.equal(picker.isOpen(), true);
  assert.equal(doc.activeElement, input);
  assert.equal(panel.findAllByClass('emote-emoji-btn')[0]!.dispatch('pointerdown').defaultPrevented, true);

  const search = panel.findAllByClass('emote-search')[0]!;
  search.focus();
  search.value = 'wave';
  search.dispatch('input');
  const customResult = panel.findAllByTag('button').find(button => button.dataset.emoteId === 'pixel:wave')!;
  assert.equal(customResult.dispatch('pointerdown').defaultPrevented, true);
  const searchEnter = (keyCode: number) => Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', keyCode });
  search.dispatch('compositionstart');
  search.dispatchEvent(searchEnter(13));
  search.dispatch('compositionend');
  search.dispatchEvent(searchEnter(229));
  assert.deepEqual(inserted, []);
  search.dispatchEvent(searchEnter(13));
  assert.deepEqual(inserted, [':wave:']);
  assert.equal(picker.isOpen(), false);
  assert.equal(doc.activeElement, input);
  picker.dispose();
});

test('renderChatMessageNode renders text-only, single-emote, and mixed messages safely with zero HTML injection', () => {
  const doc = new FakeDocument();
  const catalog = new EmoteCatalog(makeSampleManifest());
  const resolve = (code: string) => catalog.getByShortcode(code);

  // 1. text-only + XSS payload rendered as literal text only
  const xssText = 'hello <img src=x onerror=alert(1)> <script>bad()</script>';
  const textParsed = parseChatEmotes(xssText, resolve);
  assert.equal(textParsed.kind, 'text-only');
  const textLi = renderChatMessageNode(
    doc as unknown as Document,
    makeChatMessage({ text: xssText }),
    textParsed,
  ) as unknown as FakeElement;
  assert.equal(textLi.textContent, `小明：${xssText}`);
  assert.equal(textLi.findAllByTag('img').length, 0);
  assert.equal(textLi.findAllByTag('script').length, 0);

  // 2. single-emote (pixelArt=true) renders .chat-emote-sticker + .emote-pixel + title
  const singleParsed = parseChatEmotes('  :wave:  ', resolve);
  assert.equal(singleParsed.kind, 'single-emote');
  const singleLi = renderChatMessageNode(
    doc as unknown as Document,
    makeChatMessage({ text: '  :wave:  ', privateAreaId: 'room-1' }),
    singleParsed,
  ) as unknown as FakeElement;
  assert.ok(singleLi.className.includes('chat-private'));
  assert.ok(singleLi.className.includes('chat-single-emote'));
  assert.equal(singleLi.findAllByClass('chat-emote-sticker').length, 1);
  const singleImg = singleLi.findByTag('img')!;
  assert.equal(singleImg.src, '/api/emotes/pixel/wave');
  assert.equal(singleImg.title, '挥手 (:wave:)');
  assert.ok(singleImg.className.includes('emote-pixel'));
  assert.equal(singleLi.findAllByClass('chat-sender')[0]?.textContent, '［房间］小明：');

  // 3. mixed message renders text nodes + .chat-emote-inline with accurate pixelArt propagation & XSS safety
  const mixedText = '<b>hi</b> :wave: 和 :ok:';
  const mixedParsed = parseChatEmotes(mixedText, resolve);
  assert.equal(mixedParsed.kind, 'mixed');
  const mixedLi = renderChatMessageNode(
    doc as unknown as Document,
    makeChatMessage({ text: mixedText }),
    mixedParsed,
  ) as unknown as FakeElement;
  assert.equal(mixedLi.findAllByClass('chat-emote-inline').length, 2);
  assert.equal(mixedLi.findAllByTag('b').length, 0);
  assert.ok(mixedLi.textContent.includes('<b>hi</b> '));
  const imgs = mixedLi.findAllByTag('img');
  assert.equal(imgs.length, 2);
  assert.ok(imgs[0]!.className.includes('emote-pixel'));
  assert.equal(imgs[1]!.className.includes('emote-pixel'), false);
  assert.equal(imgs[1]!.title, '好的 (:ok:)');
});

test('EmoteBubbleManager handles single & mixed overhead bubbles, cross-map guard, replacement, animated cap, reduced motion, visibility, and anchor sync', () => {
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
  const onCurrentMap = new Set(['player-a', 'player-b', 'player-c', 'player-d']);
  let docHidden = false;
  let reducedMotion = false;

  const manager = new EmoteBubbleManager({
    overlayHost,
    isPlayerOnCurrentMap: sessionId => onCurrentMap.has(sessionId),
    maxConcurrentAnimated: 2,
    isDocumentHidden: () => docHidden,
    now: timers.now,
    prefersReducedMotion: () => reducedMotion,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    document: doc as unknown as Document,
  });

  const wave = catalog.get('pixel:wave')!;
  const heart = catalog.get('pixel:heart')!;
  const dance = catalog.get('pixel:dance')!;
  const party = catalog.get('pixel:party')!;
  const ok = catalog.get('stickers:ok')!;
  const clap = catalog.get('stickers:clap')!;

  // Cross-map player ignored for both single and mixed bubbles
  assert.equal(manager.showSingleEmote('remote-player', wave, timers.now()), false);
  assert.equal(
    manager.showMixedBubble('remote-player', [{ type: 'text', text: 'hi ' }, { type: 'emote', emote: wave, raw: ':wave:' }], timers.now()),
    false,
  );
  assert.equal(container.children.length, 0);

  const anchors = new Map<string, PlayerOverlayAnchorLike>([
    ['player-a', { x: 400, y: 300, hasStatusRow: false }],
    ['player-b', { x: 420, y: 300, hasStatusRow: true }],
    ['player-c', { x: 440, y: 300, hasStatusRow: false }],
    ['player-d', { x: 460, y: 300, hasStatusRow: false }],
  ]);
  manager.syncAnchors(anchors);

  // Single emote: pixelArt gets .emote-pixel, non-pixel does not
  assert.equal(manager.showSingleEmote('player-a', wave, timers.now()), true);
  assert.equal(manager.hasActive('player-a'), true);
  const bubbleA1 = container.children[0]!;
  const imgA1 = bubbleA1.findByTag('img')!;
  assert.equal(imgA1.src, '/api/emotes/pixel/wave');
  assert.equal(imgA1.className.includes('emote-pixel'), true);
  assert.equal(bubbleA1.style.transform, 'translate3d(367px, 226px, 0)');

  assert.equal(manager.showSingleEmote('player-b', ok, timers.now()), true);
  const bubbleB = container.children[1]!;
  assert.equal(bubbleB.findByTag('img')!.className.includes('emote-pixel'), false);
  assert.equal(bubbleB.style.transform, 'translate3d(407px, 204px, 0)');

  // Mixed bubble replaces player-a's single bubble and lasts MIXED_BUBBLE_DISPLAY_MS (5000ms)
  const longText = '一'.repeat(70);
  const mixedParsed = parseChatEmotes(`你好 :wave: ${longText} :ok:`, code => catalog.getByShortcode(code));
  timers.advance(2000);
  assert.equal(manager.showMixedBubble('player-a', mixedParsed.segments, timers.now()), true);
  assert.equal(bubbleA1.parentElement, null);
  const mixedBubble = container.children.find(el => el.getAttribute('data-session-id') === 'player-a')!;
  assert.equal(mixedBubble.className, 'emote-mixed-bubble');
  assert.equal(mixedBubble.findAllByClass('emote-mixed-inline').length, 1);
  assert.ok(mixedBubble.textContent.endsWith('…'));
  assert.ok([...mixedBubble.textContent].length <= 61);

  // player-b expires at +1500ms (total 3500ms), while player-a's mixed bubble stays alive until +5000ms
  timers.advance(1600);
  assert.equal(manager.hasActive('player-b'), false);
  assert.equal(manager.hasActive('player-a'), true);
  timers.advance(3500);
  assert.equal(manager.hasActive('player-a'), false);
  assert.equal(container.children.length, 0);
  assert.equal(timers.active.size, 0);

  // Concurrent animated cap evicts oldest animated bubble across single and mixed while keeping static untouched
  assert.equal(manager.showSingleEmote('player-a', heart, timers.now()), true); // static
  assert.equal(manager.showSingleEmote('player-b', dance, timers.now()), true); // anim #1
  assert.equal(
    manager.showMixedBubble('player-c', [{ type: 'text', text: 'go ' }, { type: 'emote', emote: party, raw: ':party:' }], timers.now()),
    true,
  ); // anim #2
  assert.equal(manager.showSingleEmote('player-d', clap, timers.now()), true); // anim #3 -> evicts player-b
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
  assert.equal(bubbleAUpdated.style.transform, 'translate3d(367px, 204px, 0)');

  // Reduced motion freezes animated emote onto <canvas> on load (single & mixed) and preserves .emote-pixel
  manager.clearAll();
  reducedMotion = true;
  manager.syncAnchors(anchors);
  assert.equal(manager.showSingleEmote('player-a', dance, timers.now()), true);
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

  assert.equal(
    manager.showMixedBubble('player-b', [{ type: 'text', text: '嗨 ' }, { type: 'emote', emote: dance, raw: ':dance:' }], timers.now()),
    true,
  );
  const reducedMixed = container.children.find(el => el.getAttribute('data-session-id') === 'player-b')!;
  const mixedAnimImg = reducedMixed.findByTag('img')!;
  mixedAnimImg.naturalWidth = 32;
  mixedAnimImg.naturalHeight = 32;
  mixedAnimImg.dispatch('load');
  assert.ok(reducedMixed.findByTag('canvas'), 'mixed animated emote should also freeze to <canvas> under reduced motion');
  reducedMotion = false;

  // Visibility hidden clears active bubbles and ignores events while hidden; post-resume stale events are dropped
  docHidden = true;
  manager.onVisibilityChange(true);
  assert.equal(manager.hasActive('player-a'), false);
  assert.equal(container.children.length, 0);
  assert.equal(timers.active.size, 0);
  assert.equal(manager.showSingleEmote('player-a', wave, timers.now()), false);

  timers.advance(MIXED_BUBBLE_DISPLAY_MS + 1000);
  docHidden = false;
  manager.onVisibilityChange(false);
  manager.syncAnchors(anchors);
  assert.equal(manager.showSingleEmote('player-a', wave, timers.now() - 100), false);
  timers.advance(300);
  assert.equal(manager.showSingleEmote('player-a', wave, timers.now()), true);
  assert.equal(manager.hasActive('player-a'), true);

  // Verify EMOTE_DISPLAY_MS single bubble expiry
  timers.advance(EMOTE_DISPLAY_MS);
  assert.equal(manager.hasActive('player-a'), false);

  // dispose cleans up everything and ignores subsequent calls
  assert.equal(manager.showSingleEmote('player-a', wave, timers.now()), true);
  manager.dispose();
  manager.dispose();
  assert.equal(timers.active.size, 0);
  assert.equal(container.children.length, 0);
  assert.equal(manager.showSingleEmote('player-a', wave, timers.now()), false);
  overlayHost.dispose();
});
