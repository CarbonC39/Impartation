import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { Zone } from '@impartation/shared';
import { SurfaceHost } from '../../frontend/src/overlay/surfaceHost.js';

class FakeStyle {
  private readonly props = new Map<string, string>();

  get left(): string { return this.props.get('left') ?? ''; }
  set left(v: string) { this.set('left', v); }
  get top(): string { return this.props.get('top') ?? ''; }
  set top(v: string) { this.set('top', v); }
  get maxHeight(): string { return this.props.get('max-height') ?? ''; }
  set maxHeight(v: string) { this.set('max-height', v); }
  get visibility(): string { return this.props.get('visibility') ?? ''; }
  set visibility(v: string) { this.set('visibility', v); }

  setProperty(name: string, value: string): void {
    this.set(name, value);
  }

  getPropertyValue(name: string): string {
    return this.props.get(name) ?? '';
  }

  removeProperty(name: string): string {
    const prev = this.props.get(name) ?? '';
    this.props.delete(name);
    return prev;
  }

  private set(name: string, value: string): void {
    if (value === '') this.props.delete(name);
    else this.props.set(name, value);
  }
}

class FakeClassList {
  private readonly tokens = new Set<string>();
  add(...names: string[]): void { for (const name of names) this.tokens.add(name); }
  remove(...names: string[]): void { for (const name of names) this.tokens.delete(name); }
  contains(name: string): boolean { return this.tokens.has(name); }
}

class FakeElement {
  readonly tagName: string;
  readonly style = new FakeStyle();
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string | undefined> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  hidden = false;
  textContent = '';
  type = '';
  value = '';
  innerHTML = '';
  isContentEditable = false;
  offsetWidth = 0;
  offsetHeight = 0;
  offsetLeft = 0;
  offsetTop = 0;
  shadowRoot: { activeElement: FakeElement | null } | null = null;

  get content(): { firstElementChild: FakeElement } {
    return { firstElementChild: this.ownerDocument.createElement('svg') };
  }

  constructor(tag: string, readonly ownerDocument: FakeDocument) {
    this.tagName = tag.toUpperCase();
  }

  get id(): string { return this.attributes.get('id') ?? ''; }
  set id(v: string) { this.attributes.set('id', v); }
  get className(): string { return this.attributes.get('class') ?? ''; }
  set className(v: string) { this.attributes.set('class', v); }

  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  addEventListener(): void {}
  removeEventListener(): void {}
  closest(): null { return null; }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }

  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  contains(target: FakeElement | null): boolean {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }
}

interface FakeVisualViewport {
  offsetLeft: number;
  offsetTop: number;
  width: number;
  height: number;
}

class FakeDocument {
  readonly documentElement: { clientWidth: number; clientHeight: number };
  readonly defaultView: {
    visualViewport?: FakeVisualViewport;
    addEventListener: () => void;
    removeEventListener: () => void;
  };
  activeElement: FakeElement | null = null;

  constructor(clientWidth: number, clientHeight: number, visualViewport?: FakeVisualViewport) {
    this.documentElement = { clientWidth, clientHeight };
    this.defaultView = {
      visualViewport,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
}

function makeZone(id: string): Zone {
  return {
    id,
    kind: 'timer',
    resourceId: id,
    x: 0,
    y: 0,
    width: 48,
    height: 48,
    properties: {},
    visual: { gid: 80, x: 16, y: 16, width: 16, height: 16 },
  };
}

function createHarness(width: number, height: number, viewport?: FakeVisualViewport, hudHeight = 48) {
  const doc = new FakeDocument(width, height, viewport);
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    value: doc,
    configurable: true,
    writable: true,
  });
  const restore = () => {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else delete (globalThis as { document?: unknown }).document;
  };
  const hostEl = doc.createElement('div');
  hostEl.hidden = true;
  const host = new SurfaceHost(
    hostEl as unknown as HTMLElement,
    () => hudHeight,
    () => {},
  );
  return { doc, hostEl, host, restore };
}

test('SurfaceHost clamps height at bottom without losing input/focus when soft keyboard shrinks 375x667 viewport', t => {
  const viewport: FakeVisualViewport = { offsetLeft: 0, offsetTop: 0, width: 375, height: 667 };
  const { doc, hostEl, host, restore } = createHarness(375, 667, viewport, 48);
  t.after(restore);
  const zone = makeZone('focus-corner');
  let closedCount = 0;
  let inputRef: FakeElement | undefined;

  host.open({
    id: 'timer',
    title: '共享计时',
    variant: 'window',
    worldAnchor: host.anchorForZone(zone),
    zone,
    onClose: () => { closedCount += 1; },
    mount: body => {
      const input = doc.createElement('input');
      input.type = 'text';
      input.value = '开会前准备';
      inputRef = input;
      (body as unknown as FakeElement).append(input);
    },
  });

  const surface = hostEl.children[0]!;
  surface.offsetWidth = 351;
  surface.offsetHeight = 320;
  inputRef!.focus();

  const anchor = { left: 160, right: 208, top: 180, bottom: 228, centerX: 184, centerY: 204 };

  // Full 375x667 viewport: fits comfortably below anchor
  host.syncPosition(() => anchor);
  assert.equal(host.isOpen('timer'), true);
  assert.equal(surface.dataset.placement, 'below');
  assert.equal(surface.style.maxHeight, '');
  assert.equal(surface.style.getPropertyValue('--bubble-caret-x'), '172px');

  // Soft keyboard pops up: visualViewport shrinks to 350px tall -> neither above nor below fits 320px
  viewport.height = 350;
  host.syncPosition(() => anchor);
  assert.equal(host.isOpen('timer'), true);
  assert.equal(closedCount, 0);
  assert.equal(surface.dataset.placement, 'bottom');
  assert.equal(surface.style.getPropertyValue('--bubble-caret-x'), '');
  // safeTop = 48 + 8 = 56, fallbackSafeBottom = 350 - 12 = 338, maxHeight = 282
  assert.equal(surface.style.maxHeight, '282px');
  assert.equal(surface.style.top, '56px');
  assert.equal(surface.style.left, '12px');
  assert.equal(inputRef!.value, '开会前准备');
  assert.equal(doc.activeElement, inputRef);

  // Subsequent frame after browser applies maxHeight (offsetHeight now 282) does not oscillate
  surface.offsetHeight = 282;
  host.syncPosition(() => anchor);
  assert.equal(surface.dataset.placement, 'bottom');
  assert.equal(surface.style.maxHeight, '282px');

  // Soft keyboard closes: returns smoothly to normal anchored placement while keeping input & focus
  viewport.height = 667;
  surface.offsetHeight = 320;
  host.syncPosition(() => anchor);
  assert.equal(surface.dataset.placement, 'below');
  assert.equal(surface.style.maxHeight, '');
  assert.equal(inputRef!.value, '开会前准备');
  assert.equal(doc.activeElement, inputRef);
});

test('SurfaceHost keeps focused input open behind soft keyboard, including inside plugin ShadowRoot, and closes when unfocused or leaving zone', t => {
  const viewport: FakeVisualViewport = { offsetLeft: 0, offsetTop: 0, width: 375, height: 350 };
  const { doc, hostEl, host, restore } = createHarness(375, 667, viewport, 48);
  t.after(restore);
  const zone = makeZone('jukebox');
  let shadowHost: FakeElement | undefined;
  let shadowInput: FakeElement | undefined;

  host.open({
    id: 'plugin:jukebox',
    title: '点唱机',
    variant: 'window',
    worldAnchor: host.anchorForZone(zone),
    zone,
    mount: body => {
      const container = doc.createElement('div');
      const input = doc.createElement('input');
      input.type = 'text';
      input.value = '夜曲';
      container.shadowRoot = { activeElement: input };
      shadowHost = container;
      shadowInput = input;
      (body as unknown as FakeElement).append(container);
    },
  });

  const surface = hostEl.children[0]!;
  surface.offsetWidth = 351;
  surface.offsetHeight = 340;
  // Anchor is covered by soft keyboard (y=420..468 inside 667 layout viewport, outside 350 visualViewport)
  const coveredAnchor = { left: 160, right: 208, top: 420, bottom: 468, centerX: 184, centerY: 444 };

  // With ShadowRoot input focused -> stays docked & clamped at bottom of visualViewport
  doc.activeElement = shadowHost!;
  host.syncPosition(() => coveredAnchor);
  assert.equal(host.isOpen('plugin:jukebox'), true);
  assert.equal(surface.dataset.placement, 'bottom');
  assert.equal(surface.style.maxHeight, '282px');
  assert.equal(shadowInput!.value, '夜曲');

  // Tapping submit blurs input while soft keyboard is still up -> stays docked so tap is not swallowed
  doc.activeElement = null;
  host.syncPosition(() => coveredAnchor);
  assert.equal(host.isOpen('plugin:jukebox'), true);
  assert.equal(surface.dataset.placement, 'bottom');

  // Explicit zone leave always closes immediately even when input is focused
  assert.equal(host.close('plugin:jukebox'), true);
  assert.equal(host.isOpen('plugin:jukebox'), false);

  // Re-open without focused editable -> covered anchor closes surface
  host.open({
    id: 'plugin:jukebox',
    title: '点唱机',
    variant: 'window',
    worldAnchor: host.anchorForZone(zone),
    zone,
    mount: () => {},
  });
  const reopened = hostEl.children[0]!;
  reopened.offsetWidth = 351;
  reopened.offsetHeight = 340;
  doc.activeElement = null;
  host.syncPosition(() => coveredAnchor);
  assert.equal(host.isOpen('plugin:jukebox'), false);
});

test('SurfaceHost still closes when anchor leaves the full layout viewport even with focus', t => {
  const viewport: FakeVisualViewport = { offsetLeft: 0, offsetTop: 0, width: 375, height: 350 };
  const { doc, hostEl, host, restore } = createHarness(375, 667, viewport, 48);
  t.after(restore);
  const zone = makeZone('focus-corner');
  let inputRef: FakeElement | undefined;

  host.open({
    id: 'timer',
    title: '共享计时',
    variant: 'window',
    worldAnchor: host.anchorForZone(zone),
    zone,
    mount: body => {
      const input = doc.createElement('input');
      inputRef = input;
      (body as unknown as FakeElement).append(input);
    },
  });
  const surface = hostEl.children[0]!;
  surface.offsetWidth = 351;
  surface.offsetHeight = 300;
  inputRef!.focus();

  host.syncPosition(() => ({ left: -200, right: -150, top: 100, bottom: 148, centerX: -175, centerY: 124 }));
  assert.equal(host.isOpen('timer'), false);
});

test('lobby.tmj binds new timer/random tiles with unique visualObjectId and no collisions or overlaps', () => {
  const mapPath = path.resolve(import.meta.dirname, '../../../assets/maps/lobby.tmj');
  const map = JSON.parse(fs.readFileSync(mapPath, 'utf8')) as {
    width: number;
    height: number;
    tilewidth: number;
    tileheight: number;
    nextobjectid: number;
    tilesets: Array<{ firstgid: number; image: string; columns: number; tilecount: number }>;
    layers: Array<{
      name: string;
      type: string;
      data?: number[];
      objects?: Array<{
        id: number;
        name: string;
        type?: string;
        class?: string;
        gid?: number;
        x: number;
        y: number;
        width: number;
        height: number;
        properties?: Array<{ name: string; type: string; value: unknown }>;
      }>;
    }>;
  };

  const propMap = (obj: { properties?: Array<{ name: string; value: unknown }> }) =>
    new Map((obj.properties ?? []).map(p => [p.name, p.value]));
  const rectOf = (obj: { x: number; y: number; width: number; height: number; gid?: number }) => ({
    x: obj.x,
    y: obj.gid ? obj.y - obj.height : obj.y,
    w: obj.width,
    h: obj.height,
  });
  const overlaps = (a: ReturnType<typeof rectOf>, b: ReturnType<typeof rectOf>) =>
    a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

  const tileset = map.tilesets[0]!;
  assert.equal(tileset.firstgid, 1);
  assert.equal(tileset.image, 'tiles.png');

  const interactions = map.layers.find(l => l.name === 'interactions')!.objects!;
  const visuals = map.layers.find(l => l.name === 'interaction-visuals')!.objects!;
  const collisions = map.layers.find(l => l.name === 'collisions')!.objects!;

  // All object IDs across all object layers are strictly unique and < nextobjectid
  const ids = new Set<number>();
  for (const layer of map.layers) {
    if (layer.type !== 'objectgroup') continue;
    for (const obj of layer.objects ?? []) {
      assert.equal(ids.has(obj.id), false, `duplicate object id ${obj.id}`);
      assert.equal(obj.id < map.nextobjectid, true, `id ${obj.id} >= nextobjectid ${map.nextobjectid}`);
      ids.add(obj.id);
    }
  }

  // Old removed timer gid 203 is not referenced anywhere
  for (const layer of map.layers) {
    for (const gid of layer.data ?? []) {
      assert.notEqual(gid & 0x1fffffff, 203, `stale gid 203 in tile layer ${layer.name}`);
    }
    for (const obj of layer.objects ?? []) {
      if (obj.gid) assert.notEqual(obj.gid & 0x1fffffff, 203, `stale gid 203 on object ${obj.id}`);
    }
  }

  // focus-corner is now timer with mode=pomodoro and new gid=80
  const focus = interactions.find(o => o.name === 'focus-corner')!;
  assert.equal(focus.class || focus.type, 'timer');
  const focusProps = propMap(focus);
  assert.equal(focusProps.get('mode'), 'pomodoro');
  assert.equal(focusProps.get('resourceId'), 'focus-corner');
  const focusVisual = visuals.find(o => o.id === focusProps.get('visualObjectId'))!;
  assert.equal(focusVisual.gid, 80);

  // dice-table is default D6 random with exclusive visualObjectId and new gid=96
  const dice = interactions.find(o => o.name === 'dice-table')!;
  assert.equal(dice.class || dice.type, 'random');
  const diceProps = propMap(dice);
  assert.equal(diceProps.get('resourceId'), 'dice-table');
  const diceVisualId = diceProps.get('visualObjectId');
  const diceVisual = visuals.find(o => o.id === diceVisualId)!;
  assert.equal(diceVisual.gid, 96);

  // visualObjectId is exclusive across all interactions
  const usedVisualIds = new Set<unknown>();
  for (const obj of interactions) {
    const vid = propMap(obj).get('visualObjectId');
    if (vid === undefined) continue;
    assert.equal(usedVisualIds.has(vid), false, `shared visualObjectId ${String(vid)}`);
    usedVisualIds.add(vid);
  }

  // Dice table visual does not overlap any furniture tile, collision, or other visual
  const diceRect = rectOf(diceVisual);
  const diceTileX = diceRect.x / map.tilewidth;
  const diceTileY = diceRect.y / map.tileheight;
  assert.equal(Number.isInteger(diceTileX) && Number.isInteger(diceTileY), true);
  for (const layerName of ['furniture', 'furniture2', 'furniture3', 'wall1', 'wall2']) {
    const layer = map.layers.find(l => l.name === layerName)!;
    assert.equal(layer.data![diceTileY * map.width + diceTileX], 0, `dice visual overlaps ${layerName}`);
  }
  for (const c of collisions) {
    assert.equal(overlaps(diceRect, rectOf(c)), false, `dice visual overlaps collision ${c.id}`);
  }
  for (const v of visuals) {
    if (v.id === diceVisual.id) continue;
    assert.equal(overlaps(diceRect, rectOf(v)), false, `dice visual overlaps visual ${v.id}`);
  }
  // Dice zone does not overlap any other interaction zone or collision
  const diceZoneRect = rectOf(dice);
  for (const other of interactions) {
    if (other.id === dice.id) continue;
    const otherRect = rectOf(other);
    if (otherRect.w === 0 && otherRect.h === 0) continue;
    assert.equal(overlaps(diceZoneRect, otherRect), false, `dice zone overlaps ${other.name}`);
  }
  for (const c of collisions) {
    assert.equal(overlaps(diceZoneRect, rectOf(c)), false, `dice zone overlaps collision ${c.id}`);
  }
  // All 8 adjacent tiles around the dice table are walkable (no collision, no furniture)
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if (dx === 0 && dy === 0) continue;
      const tileRect = {
        x: (diceTileX + dx) * map.tilewidth,
        y: (diceTileY + dy) * map.tileheight,
        w: map.tilewidth,
        h: map.tileheight,
      };
      for (const c of collisions) {
        assert.equal(overlaps(tileRect, rectOf(c)), false, `approach tile (${diceTileX + dx},${diceTileY + dy}) blocked by ${c.id}`);
      }
    }
  }
});
