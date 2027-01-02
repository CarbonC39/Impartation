import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type {
  ClientPluginContext,
  ClientPluginMapContext,
  ClientPluginModalControls,
  ClientPluginMusicStatus,
  ClientPluginMusicTrack,
  ClientPluginPlayerState,
  PluginEventMessage,
  PluginKvStore,
  PluginRequestContext,
  PluginResponse,
  PluginTimerHandle,
  ServerPluginInitContext,
  Zone,
} from '@impartation/shared';
import jukeboxServer, {
  type JukeboxCatalogPage,
  type JukeboxPlaybackState,
  type JukeboxTrack,
} from '../../../plugins/jukebox/server.js';
import jukeboxClient from '../../../plugins/jukebox/client.js';

type PublishedEvent = {
  resourceId: string;
  event: string;
  payload: unknown;
  revision: number;
};

function makeZone(overrides: Partial<Zone> & Pick<Zone, 'id' | 'resourceId'>): Zone {
  return {
    kind: 'jukebox',
    x: 0,
    y: 0,
    width: 32,
    height: 32,
    properties: {},
    ...overrides,
  };
}

function createNoopKv(): PluginKvStore {
  return {
    get: () => undefined,
    set: () => { throw new Error('jukebox must not persist playback state to kv'); },
    delete: () => false,
    list: () => [],
  };
}

interface ScheduledTask {
  id: number;
  dueAt: number;
  fn: () => void;
  cleared: boolean;
}

function createServerHarness(collections: Record<string, JukeboxTrack[]>, initialNow = 10_000) {
  let currentNow = initialNow;
  let nextTaskId = 1;
  const tasks: ScheduledTask[] = [];
  const activeHandles = new Set<number>();
  let maxConcurrentTimers = 0;
  const revisions = new Map<string, number>();
  const published: PublishedEvent[] = [];
  const controller = new AbortController();

  const init: ServerPluginInitContext = {
    spaceId: 'main',
    pluginId: 'jukebox',
    signal: controller.signal,
    kv: createNoopKv(),
    config: { collections },
    setTimeout(fn, ms): PluginTimerHandle {
      const id = nextTaskId++;
      const task: ScheduledTask = {
        id,
        dueAt: currentNow + Math.max(0, ms),
        fn,
        cleared: false,
      };
      tasks.push(task);
      activeHandles.add(id);
      if (activeHandles.size > maxConcurrentTimers) {
        maxConcurrentTimers = activeHandles.size;
      }
      return {
        clear() {
          if (task.cleared) return;
          task.cleared = true;
          activeHandles.delete(id);
        },
      };
    },
    setInterval() {
      throw new Error('jukebox server should use single setTimeout scheduler, not setInterval');
    },
    publishResource(resourceId, event, payload) {
      const nextRev = (revisions.get(resourceId) ?? 0) + 1;
      revisions.set(resourceId, nextRev);
      published.push({ resourceId, event, payload, revision: nextRev });
      return nextRev;
    },
  };

  const originalDateNow = Date.now;
  Date.now = () => currentNow;

  const instance = jukeboxServer.create(init);

  function makeCtx(zone: Zone, actorName = 'DJ', actorSignal?: AbortSignal): PluginRequestContext {
    return {
      spaceId: 'main',
      pluginId: 'jukebox',
      signal: actorSignal ?? new AbortController().signal,
      actor: {
        sessionId: `sess-${actorName}`,
        userId: `user-${actorName}`,
        name: actorName,
        role: 'member',
        mapId: 'lobby',
        privateAreaId: '',
      },
      zone,
      mapId: 'lobby',
      resourceId: zone.resourceId,
      kv: init.kv,
      participants: () => [],
      assertStillValid: async () => true,
      broadcast() {
        throw new Error('jukebox must use init.publishResource');
      },
      nextRevision(resourceId) {
        const nextRev = (revisions.get(resourceId) ?? 0) + 1;
        revisions.set(resourceId, nextRev);
        return nextRev;
      },
    };
  }

  function advanceTo(targetNow: number) {
    assert.ok(targetNow >= currentNow);
    while (true) {
      const ready = tasks
        .filter(task => !task.cleared && task.dueAt <= targetNow)
        .sort((a, b) => a.dueAt - b.dueAt || a.id - b.id)[0];
      if (!ready) break;
      currentNow = ready.dueAt;
      ready.cleared = true;
      activeHandles.delete(ready.id);
      ready.fn();
    }
    currentNow = targetNow;
  }

  /** Jump clock directly to targetNow BEFORE firing overdue timers (simulating background stall). */
  function stallJumpTo(targetNow: number) {
    assert.ok(targetNow >= currentNow);
    currentNow = targetNow;
    while (true) {
      const ready = tasks
        .filter(task => !task.cleared && task.dueAt <= currentNow)
        .sort((a, b) => a.dueAt - b.dueAt || a.id - b.id)[0];
      if (!ready) break;
      ready.cleared = true;
      activeHandles.delete(ready.id);
      ready.fn();
    }
  }

  function teardown() {
    instance.dispose?.();
    controller.abort();
    Date.now = originalDateNow;
  }

  return {
    instance,
    published,
    controller,
    makeCtx,
    advanceTo,
    stallJumpTo,
    getNow: () => currentNow,
    setNow: (ms: number) => { currentNow = ms; },
    getActiveTimerCount: () => activeHandles.size,
    getMaxConcurrentTimers: () => maxConcurrentTimers,
    teardown,
  };
}

// Lightweight DOM mock for testing plugins/jukebox/client.ts panel UI without a browser.
class FakeClassList {
  private readonly set = new Set<string>();
  add(...names: string[]): void { for (const name of names) if (name) this.set.add(name); }
  remove(...names: string[]): void { for (const name of names) this.set.delete(name); }
  contains(name: string): boolean { return this.set.has(name); }
  toString(): string { return [...this.set].join(' '); }
  setFromString(value: string): void {
    this.set.clear();
    for (const token of value.split(/\s+/)) if (token) this.set.add(token);
  }
}

class FakeNode extends EventTarget {
  parentElement: FakeElement | null = null;
  children: FakeElement[] = [];
  readonly ownerDocument: FakeDocument;

  constructor(ownerDocument: FakeDocument) {
    super();
    this.ownerDocument = ownerDocument;
  }

  append(...nodes: Array<FakeNode | string>): void {
    for (const node of nodes) {
      if (typeof node === 'string') continue;
      if (node instanceof FakeDocumentFragment) {
        const items = [...node.children];
        node.children = [];
        for (const child of items) this.append(child);
        continue;
      }
      if (node instanceof FakeElement) {
        node.parentElement = this instanceof FakeElement ? this : null;
        this.children.push(node);
      }
    }
  }

  replaceChildren(...nodes: Array<FakeNode | string>): void {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.append(...nodes);
  }
}

class FakeDocumentFragment extends FakeNode {}

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string | undefined> = {};
  readonly attributes = new Map<string, string>();
  hidden = false;
  disabled = false;
  type = '';
  title = '';
  scrollTop = 0;
  private _textContent = '';

  constructor(tagName: string, ownerDocument: FakeDocument) {
    super(ownerDocument);
    this.tagName = tagName.toUpperCase();
  }

  get className(): string { return this.classList.toString(); }
  set className(value: string) { this.classList.setFromString(value); }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map(child => child.textContent).join('');
  }
  set textContent(value: string) {
    this._textContent = value;
    for (const child of this.children) child.parentElement = null;
    this.children = [];
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === 'class') this.className = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  closest(selector: string): FakeElement | null {
    let cursor: FakeElement | null = this;
    const upper = selector.toUpperCase();
    while (cursor) {
      if (cursor.tagName === upper) return cursor;
      cursor = cursor.parentElement;
    }
    return null;
  }

  click(): void {
    let cursor: FakeElement | null = this;
    while (cursor) {
      const evt = new Event('click');
      Object.defineProperty(evt, 'target', { value: this, configurable: true });
      cursor.dispatchEvent(evt);
      cursor = cursor.parentElement;
    }
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const matches: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      if (predicate(node)) matches.push(node);
      for (const child of node.children) visit(child);
    };
    visit(this);
    return matches;
  }

  find(predicate: (el: FakeElement) => boolean): FakeElement | undefined {
    return this.findAll(predicate)[0];
  }
}

class FakeDocument {
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  createDocumentFragment(): FakeDocumentFragment {
    return new FakeDocumentFragment(this);
  }
}

describe('plugins/jukebox/server.ts', () => {
  const threeTracks: JukeboxTrack[] = [
    { id: 't1', title: 'Rainy Night', url: '/api/world/jukebox/default/t1.ogg?v=1', durationMs: 10_000 },
    { id: 't2', title: 'Afternoon Tea', url: '/api/world/jukebox/default/t2.ogg?v=1', durationMs: 12_000 },
    { id: 't3', title: 'Seaside', url: '/api/world/jukebox/default/t3.ogg?v=1', durationMs: 8_000 },
  ];

  test('prepare validates collection consistency per (spaceId, resourceId) and normalizes tracks', () => {
    const zoneA = makeZone({ id: 'z1', resourceId: 'shared-deck', properties: { collection: 'cafe' } });
    const zoneB = makeZone({ id: 'z2', resourceId: 'shared-deck', properties: { collection: 'jazz' } });
    const zoneC = makeZone({ id: 'z3', resourceId: 'shared-deck', properties: { collection: 'cafe' } });

    assert.throws(
      () => jukeboxServer.prepare?.({
        config: { collections: { cafe: threeTracks } },
        hostOrigin: 'http://localhost:5173',
        references: [
          { spaceId: 'main', mapId: 'lobby', privateAreaId: '', zone: zoneA },
          { spaceId: 'main', mapId: 'studio', privateAreaId: '', zone: zoneB },
        ],
      }),
      /conflicting collections/,
    );

    // Same resourceId in same Space with matching collection, or in different Space with different collection, is allowed.
    const prepared = jukeboxServer.prepare?.({
      config: {
        collections: {
          cafe: [
            ...threeTracks,
            { id: 't1', title: 'Duplicate', url: '/dup.ogg', durationMs: 5000 },
            { id: 'bad-dur', title: 'Zero', url: '/zero.ogg', durationMs: 0 },
            { id: 'bad-url', title: 'Bad', url: 'javascript:alert(1)', durationMs: 5000 },
          ],
          '../escape': threeTracks,
        },
      },
      hostOrigin: 'http://localhost:5173',
      references: [
        { spaceId: 'main', mapId: 'lobby', privateAreaId: '', zone: zoneA },
        { spaceId: 'main', mapId: 'studio', privateAreaId: '', zone: zoneC },
        { spaceId: 'other', mapId: 'lobby', privateAreaId: '', zone: zoneB },
      ],
    });
    assert.ok(prepared);
    const collections = prepared.collections as Record<string, JukeboxTrack[]>;
    assert.deepEqual(Object.keys(collections), ['cafe']);
    assert.deepEqual(collections.cafe, threeTracks);
  });

  test('auto-advances through two full shared shuffle rounds without back-to-back repeat and without request context', async t => {
    const h = createServerHarness({ default: threeTracks }, 100_000);
    t.after(() => h.teardown());
    const zone = makeZone({ id: 'deck', resourceId: 'cafe' });

    const requesterAbort = new AbortController();
    const ctx = h.makeCtx(zone, 'Xiaoyu', requesterAbort.signal);
    const startRes = await h.instance.onCommand?.(ctx, 'selectTrack', { trackId: 't1' });
    assert.equal(startRes?.ok, true);
    assert.equal(startRes?.revision, 1);

    // Requester immediately leaves / disconnects (aborting request context).
    requesterAbort.abort();

    // Advance across 6 full track durations (2 complete rounds of 3 tracks + 1 into round 3).
    const playedSequence: Array<{ trackId: string; startedAt: number; source: string; requestedBy: string; playbackId: string }> = [];
    const firstState = (startRes?.data as { state: JukeboxPlaybackState }).state;
    playedSequence.push({
      trackId: firstState.track!.id,
      startedAt: firstState.startedAt,
      source: firstState.source,
      requestedBy: firstState.requestedBy,
      playbackId: firstState.playbackId!,
    });

    for (let step = 0; step < 6; step++) {
      const current = (h.published.at(-1)!.payload as { state: JukeboxPlaybackState }).state;
      const expectedEnd = current.startedAt + current.track!.durationMs;
      h.advanceTo(expectedEnd);
      const next = (h.published.at(-1)!.payload as { state: JukeboxPlaybackState }).state;
      playedSequence.push({
        trackId: next.track!.id,
        startedAt: next.startedAt,
        source: next.source,
        requestedBy: next.requestedBy,
        playbackId: next.playbackId!,
      });
      assert.equal(next.startedAt, expectedEnd, 'auto-advance timeline must stay drift-free');
      assert.equal(next.source, 'auto');
      assert.equal(next.requestedBy, '');
    }

    // Round 1 (indices 0..2) and Round 2 (indices 3..5) must each contain all 3 distinct tracks.
    assert.equal(new Set(playedSequence.slice(0, 3).map(p => p.trackId)).size, 3);
    assert.equal(new Set(playedSequence.slice(3, 6).map(p => p.trackId)).size, 3);
    // Boundary between rounds must never repeat the same track back-to-back.
    assert.notEqual(playedSequence[2]!.trackId, playedSequence[3]!.trackId);
    assert.notEqual(playedSequence[5]!.trackId, playedSequence[6]!.trackId);
    // Every playback start gets a unique playbackId.
    assert.equal(new Set(playedSequence.map(p => p.playbackId)).size, playedSequence.length);
  });

  test('shares a single earliest-deadline timer across multiple jukeboxes and catches up across stalled tracks', async t => {
    const h = createServerHarness({ default: threeTracks }, 50_000);
    t.after(() => h.teardown());
    const deckA = makeZone({ id: 'deck-a', resourceId: 'res-a' });
    const deckB = makeZone({ id: 'deck-b', resourceId: 'res-b' });

    // Start deckA on t2 (12s -> due 62_000), then deckB on t3 (8s -> due 58_000).
    await h.instance.onCommand?.(h.makeCtx(deckA, 'Alice'), 'selectTrack', { trackId: 't2' });
    await h.instance.onCommand?.(h.makeCtx(deckB, 'Bob'), 'selectTrack', { trackId: 't3' });
    assert.equal(h.getActiveTimerCount(), 1);
    assert.equal(h.getMaxConcurrentTimers(), 1);

    // At 58_000, deckB advances first while deckA stays on t2.
    h.advanceTo(58_000);
    assert.equal(h.published.at(-1)?.resourceId, 'res-b');
    assert.equal(h.getActiveTimerCount(), 1);

    // Stop deckA -> deckB still keeps the single active timer.
    await h.instance.onCommand?.(h.makeCtx(deckA, 'Alice'), 'stop', undefined);
    assert.equal(h.getActiveTimerCount(), 1);

    // Simulate a 45-second background stall: deckB jumps directly to the active track at t = 103_000 in ONE publish.
    const countBeforeStall = h.published.length;
    h.stallJumpTo(103_000);
    assert.equal(h.published.length, countBeforeStall + 1);
    const caughtUp = (h.published.at(-1)!.payload as { state: JukeboxPlaybackState }).state;
    assert.equal(caughtUp.playing, true);
    assert.ok(caughtUp.track);
    assert.ok(caughtUp.startedAt <= 103_000);
    assert.ok(caughtUp.startedAt + caughtUp.track.durationMs > 103_000);

    // Stop deckB -> zero active timers remain.
    await h.instance.onCommand?.(h.makeCtx(deckB, 'Bob'), 'stop', undefined);
    assert.equal(h.getActiveTimerCount(), 0);
  });

  test('mode switching preserves current track and normalizes loop-to-shuffle schedule without immediate skip', async t => {
    const h = createServerHarness({ default: threeTracks }, 10_000);
    t.after(() => h.teardown());
    const zone = makeZone({ id: 'deck', resourceId: 'cafe' });
    const ctx = h.makeCtx(zone, 'DJ');

    const startRes = await h.instance.onCommand?.(ctx, 'selectTrack', { trackId: 't1' });
    const initialPlaybackId = (startRes?.data as { state: JukeboxPlaybackState }).state.playbackId;
    assert.equal(h.getActiveTimerCount(), 1);

    // Duplicate selectTrack while playing is rejected.
    const dupRes = await h.instance.onCommand?.(ctx, 'selectTrack', { trackId: 't1' });
    assert.equal(dupRes?.ok, false);
    assert.equal(dupRes?.code, 'ALREADY_PLAYING');

    // Switch shuffle -> loop: keeps track and playbackId, cancels timer.
    const loopRes = await h.instance.onCommand?.(ctx, 'setMode', { mode: 'loop' });
    const loopState = (loopRes?.data as { state: JukeboxPlaybackState }).state;
    assert.equal(loopState.mode, 'loop');
    assert.equal(loopState.loop, true);
    assert.equal(loopState.track?.id, 't1');
    assert.equal(loopState.playbackId, initialPlaybackId);
    assert.equal(loopState.requestedBy, 'DJ');
    assert.equal(h.getActiveTimerCount(), 0);

    // Let it loop for 2.5 cycles (25_000ms -> now = 35_000; 5_000ms into 3rd loop of 10_000ms t1).
    h.advanceTo(35_000);

    // Switch loop -> shuffle: must NOT skip immediately; startedAt normalizes to 30_000 so it finishes at 40_000!
    const shuffleRes = await h.instance.onCommand?.(ctx, 'setMode', { mode: 'shuffle' });
    const shuffleState = (shuffleRes?.data as { state: JukeboxPlaybackState }).state;
    assert.equal(shuffleState.mode, 'shuffle');
    assert.equal(shuffleState.loop, false);
    assert.equal(shuffleState.track?.id, 't1');
    assert.equal(shuffleState.startedAt, 30_000);
    assert.equal(h.getActiveTimerCount(), 1);

    // At 39_999 still playing t1; at 40_000 advances to a different track!
    h.advanceTo(39_999);
    assert.equal((h.published.at(-1)!.payload as { state: JukeboxPlaybackState }).state.track?.id, 't1');
    h.advanceTo(40_000);
    const nextState = (h.published.at(-1)!.payload as { state: JukeboxPlaybackState }).state;
    assert.notEqual(nextState.track?.id, 't1');
    assert.equal(nextState.startedAt, 40_000);
  });

  test('single-track collection always loops and rejects next', async t => {
    const h = createServerHarness({ solo: [threeTracks[0]!] }, 10_000);
    t.after(() => h.teardown());
    const zone = makeZone({ id: 'solo-deck', resourceId: 'solo', properties: { collection: 'solo' } });
    const ctx = h.makeCtx(zone, 'DJ');

    const playRes = await h.instance.onCommand?.(ctx, 'play', undefined);
    const state = (playRes?.data as { state: JukeboxPlaybackState }).state;
    assert.equal(state.playing, true);
    assert.equal(state.loop, true);
    assert.equal(h.getActiveTimerCount(), 0);

    const nextRes = await h.instance.onCommand?.(ctx, 'next', undefined);
    assert.equal(nextRes?.ok, false);
    assert.equal(nextRes?.code, 'SINGLE_TRACK');
  });

  test('respects API v2 response and event budgets with paginated large catalogs', async t => {
    const largeCatalog: JukeboxTrack[] = Array.from({ length: 150 }, (_, idx) => ({
      id: `track-${String(idx + 1).padStart(3, '0')}`,
      title: `很长的曲目标题测试编号_${idx + 1}_咖啡厅氛围音乐合集`,
      url: `/api/world/jukebox/large/track-${idx + 1}.ogg?v=abcdef1234567890`,
      durationMs: 180_000,
    }));
    const h = createServerHarness({ large: largeCatalog }, 20_000);
    t.after(() => h.teardown());
    const zone = makeZone({ id: 'big', resourceId: 'big', properties: { collection: 'large' } });
    const ctx = h.makeCtx(zone, 'DJ');

    await h.instance.onCommand?.(ctx, 'selectTrack', { trackId: 'track-100' });

    const mapSnapshot = await h.instance.onMapState?.({
      spaceId: 'main',
      pluginId: 'jukebox',
      actor: ctx.actor,
      mapId: 'lobby',
      zones: [zone],
      kv: ctx.kv,
    });
    assert.equal('tracks' in (mapSnapshot as Record<string, unknown>), false);
    assert.ok(Buffer.byteLength(JSON.stringify(mapSnapshot), 'utf8') < 4_096);

    const openSnapshot = await h.instance.onOpen?.(ctx);
    assert.ok(openSnapshot);
    assert.ok(Buffer.byteLength(JSON.stringify(openSnapshot), 'utf8') < 65_536);
    const openData = openSnapshot.data as { state: JukeboxPlaybackState; page: JukeboxCatalogPage };
    assert.equal(openData.state.track?.id, 'track-100');
    assert.equal(openData.page.offset, 0);
    assert.equal(openData.page.total, 150);
    assert.equal(openData.page.items.length, 20);
    assert.equal(openData.page.hasMore, true);
    // Catalog items omit redundant url field to stay compact.
    assert.equal('url' in openData.page.items[0]!, false);

    // Paginate to last page without bumping revision or publishing events.
    const publishCountBefore = h.published.length;
    const lastPageRes = await h.instance.onCommand?.(ctx, 'listTracks', { offset: 140, limit: 20 });
    assert.equal(lastPageRes?.ok, true);
    assert.equal(h.published.length, publishCountBefore);
    const lastPage = (lastPageRes?.data as { page: JukeboxCatalogPage }).page;
    assert.equal(lastPage.offset, 140);
    assert.equal(lastPage.items.length, 10);
    assert.equal(lastPage.hasMore, false);

    // Invalid pagination payloads rejected cleanly.
    const invalidPage = await h.instance.onCommand?.(ctx, 'listTracks', { offset: -1, limit: 999 });
    assert.equal(invalidPage?.ok, false);
    assert.equal(invalidPage?.code, 'INVALID_PAYLOAD');

    // Event payload stays well under 16 KiB.
    assert.ok(Buffer.byteLength(JSON.stringify(h.published.at(-1)!.payload), 'utf8') < 2_048);
  });
});

describe('plugins/jukebox/client.ts panel UI, local mute, blocked/error recovery, and scroll preservation', () => {
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));

  function createPanelAndMapFixture(options: {
    tracks: JukeboxTrack[];
    collection?: string;
    initialPlayingTrackId?: string | null;
    serverNow?: () => number;
    pageLimit?: number;
  }) {
    const doc = new FakeDocument();
    const body = doc.createElement('div');
    const zone = makeZone({
      id: 'cafe-deck',
      resourceId: 'cafe',
      x: 100,
      y: 100,
      width: 32,
      height: 32,
      properties: { collection: options.collection ?? 'default', radiusTiles: 10 },
    });

    const trackCalls: Array<ClientPluginMusicTrack | null> = [];
    const mapPlayerListeners = new Set<(state: ClientPluginPlayerState) => void>();
    const mapEventListeners = new Set<(event: PluginEventMessage) => void>();
    const mapStatusListeners = new Set<(status: ClientPluginMusicStatus) => void>();
    const panelEventListeners = new Set<(event: PluginEventMessage) => void>();
    const sentCommands: Array<{ command: string; payload: unknown }> = [];
    let mapRetryCalls = 0;
    let subtitle = '';
    let statusMessage = '';
    let resyncCalls = 0;

    const initialTrack = options.initialPlayingTrackId
      ? options.tracks.find(t => t.id === options.initialPlayingTrackId) ?? null
      : null;

    let currentState: JukeboxPlaybackState = {
      collection: options.collection ?? 'default',
      trackCount: options.tracks.length,
      playing: initialTrack !== null,
      mode: 'shuffle',
      loop: options.tracks.length <= 1,
      track: initialTrack,
      playbackId: initialTrack ? 'pb-init' : null,
      startedAt: initialTrack ? 10_000 : 0,
      requestedBy: initialTrack ? 'Xiaoyu' : '',
      source: initialTrack ? 'manual' : 'none',
      updatedAt: 10_000,
    };
    const pageLimit = options.pageLimit ?? 20;
    const makePage = (offset: number, limit = pageLimit): JukeboxCatalogPage => {
      const items = options.tracks.slice(offset, offset + limit).map(({ id, title, durationMs }) => ({
        id, title, durationMs,
      }));
      return {
        offset,
        limit,
        total: options.tracks.length,
        hasMore: offset + items.length < options.tracks.length,
        items,
      };
    };

    const mapAbort = new AbortController();
    const mapCtx: ClientPluginMapContext = {
      pluginId: 'jukebox',
      mapId: 'lobby',
      signal: mapAbort.signal,
      tileSize: 16,
      zones: [zone],
      zonePrivateAreaId: () => '',
      assetUrl: p => p,
      serverNow: options.serverNow ?? (() => 15_000),
      fetchMapState: async () => ({
        ok: true,
        mapId: 'lobby',
        data: {
          zones: [{ zoneId: zone.id, resourceId: zone.resourceId, revision: 1, state: currentState }],
        },
      }),
      onEvent: listener => {
        mapEventListeners.add(listener);
        return () => mapEventListeners.delete(listener);
      },
      onPlayerState: listener => {
        mapPlayerListeners.add(listener);
        return () => mapPlayerListeners.delete(listener);
      },
      isConnected: () => true,
      audio: {
        playSfx() {},
        isSfxAudible: () => true,
        duckMusic: () => () => {},
        setMusicTrack(_sourceId, track) {
          trackCalls.push(track);
        },
        onMusicStatus(listener) {
          mapStatusListeners.add(listener);
          return () => mapStatusListeners.delete(listener);
        },
        retryPlayback() {
          mapRetryCalls++;
        },
      },
    };

    const panelAbort = new AbortController();
    const panelCtx: ClientPluginContext = {
      pluginId: 'jukebox',
      signal: panelAbort.signal,
      zone,
      assetUrl: p => p,
      serverNow: options.serverNow ?? (() => 15_000),
      open: async () => ({
        ok: true,
        revision: 1,
        data: { state: currentState, page: makePage(0) },
      }),
      resync: async () => {
        resyncCalls++;
        return { ok: true, revision: 5, data: { state: currentState, page: makePage(0) } };
      },
      command: async (command, payload): Promise<PluginResponse> => {
        sentCommands.push({ command, payload });
        if (command === 'listTracks') {
          const { offset = 0, limit = pageLimit } = (payload ?? {}) as { offset?: number; limit?: number };
          return { ok: true, revision: 1, data: { page: makePage(offset, limit) } };
        }
        return { ok: true, revision: 2, data: { state: currentState } };
      },
      closeSession: async () => {},
      onEvent: listener => {
        panelEventListeners.add(listener);
        return () => panelEventListeners.delete(listener);
      },
      isConnected: () => true,
      audio: {
        playSfx() {},
        isSfxAudible: () => true,
        duckMusic: () => () => {},
      },
    };

    const controls: ClientPluginModalControls = {
      setTitle() {},
      setSubtitle(value) { subtitle = value; },
      setStatus(value) { statusMessage = value; },
      close() {},
    };

    const mapCleanup = jukeboxClient.mountMap?.(mapCtx);
    const panelCleanup = jukeboxClient.mount(body as unknown as HTMLElement, controls, panelCtx);

    return {
      body,
      trackCalls,
      sentCommands,
      getMapRetryCalls: () => mapRetryCalls,
      getSubtitle: () => subtitle,
      getStatusMessage: () => statusMessage,
      getResyncCalls: () => resyncCalls,
      emitPlayer(player: ClientPluginPlayerState) {
        for (const fn of [...mapPlayerListeners]) fn(player);
      },
      emitMusicStatus(status: ClientPluginMusicStatus) {
        for (const fn of [...mapStatusListeners]) fn(status);
      },
      emitStateEvent(state: JukeboxPlaybackState, revision: number) {
        currentState = state;
        const msg: PluginEventMessage = {
          pluginId: 'jukebox',
          mapId: 'lobby',
          zoneId: zone.id,
          resourceId: zone.resourceId,
          revision,
          event: 'jukebox:state',
          payload: { state },
        };
        for (const fn of [...mapEventListeners]) fn(msg);
        for (const fn of [...panelEventListeners]) fn(msg);
      },
      cleanup() {
        panelCleanup?.();
        mapCleanup?.();
        panelAbort.abort();
        mapAbort.abort();
      },
    };
  }

  test('displays actionable directory hint for empty collection', async t => {
    const f = createPanelAndMapFixture({ tracks: [], collection: 'cafe-jazz' });
    t.after(() => f.cleanup());
    await flush();

    const empty = f.body.find(el => el.classList.contains('jukebox-empty'));
    assert.ok(empty && !empty.hidden);
    assert.match(empty.textContent, /audio\/jukebox\/cafe-jazz\//);
  });

  test('local mute releases only local audio without sending server commands and cleans up on unmount', async t => {
    const tracks: JukeboxTrack[] = [
      { id: 't1', title: 'Rain', url: '/audio/t1.ogg', durationMs: 60_000 },
      { id: 't2', title: 'Sun', url: '/audio/t2.ogg', durationMs: 60_000 },
    ];
    const f = createPanelAndMapFixture({ tracks, initialPlayingTrackId: 't1' });
    t.after(() => f.cleanup());
    await flush();

    f.emitPlayer({ x: 116, y: 116, privateAreaId: '' });
    assert.equal(f.trackCalls.at(-1)?.url, '/audio/t1.ogg');

    // Click local mute -> audio clears locally, zero commands sent to server.
    const muteBtn = f.body.find(el => el.dataset.jukeboxAction === 'toggleLocalMute');
    assert.ok(muteBtn);
    assert.equal(muteBtn.getAttribute('aria-pressed'), 'false');
    muteBtn.click();
    assert.equal(muteBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(f.trackCalls.at(-1), null);
    assert.equal(f.sentCommands.length, 0);
    assert.equal(f.getSubtitle(), '本机已静音');

    // Unmute -> audio resumes locally with sync metadata.
    muteBtn.click();
    assert.equal(muteBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(f.trackCalls.at(-1)?.url, '/audio/t1.ogg');
    assert.equal(f.trackCalls.at(-1)?.playbackId, 'pb-init');
    assert.equal(f.sentCommands.length, 0);

    // Mute again then unmount both map and panel -> module shared mute state is pruned cleanly.
    muteBtn.click();
    assert.equal(f.trackCalls.at(-1), null);
    f.cleanup();

    const f2 = createPanelAndMapFixture({ tracks, initialPlayingTrackId: 't1' });
    t.after(() => f2.cleanup());
    await flush();
    f2.emitPlayer({ x: 116, y: 116, privateAreaId: '' });
    assert.equal(f2.trackCalls.at(-1)?.url, '/audio/t1.ogg', 'mute state must be cleared after full cleanup');
  });

  test('blocked and error statuses show local recovery banner without mutating shared server state', async t => {
    const tracks: JukeboxTrack[] = [
      { id: 't1', title: 'Rain', url: '/audio/t1.ogg', durationMs: 60_000 },
      { id: 't2', title: 'Sun', url: '/audio/t2.ogg', durationMs: 60_000 },
    ];
    const f = createPanelAndMapFixture({ tracks, initialPlayingTrackId: 't1' });
    t.after(() => f.cleanup());
    await flush();

    f.emitPlayer({ x: 116, y: 116, privateAreaId: '' });

    // Autoplay blocked -> banner shows "点击收听"; clicking invokes retryPlayback locally only.
    f.emitMusicStatus('blocked');
    const banner = f.body.find(el => el.classList.contains('jukebox-banner'));
    const retryBtn = f.body.find(el => el.dataset.jukeboxAction === 'retryLocal');
    assert.ok(banner && !banner.hidden);
    assert.equal(retryBtn?.textContent, '点击收听');
    retryBtn?.click();
    assert.equal(f.getMapRetryCalls(), 1);
    assert.equal(f.sentCommands.length, 0);
    assert.equal(banner.hidden, true);

    // Load error -> shows failure banner, NEVER sends stop/next command to server.
    f.emitMusicStatus('error');
    assert.equal(banner.hidden, false);
    assert.equal(banner.dataset.kind, 'error');
    assert.equal(retryBtn?.textContent, '重试收听');
    assert.equal(f.sentCommands.length, 0);
  });

  test('live state updates mutate rows in place without resetting scroll position and support pagination', async t => {
    const tracks: JukeboxTrack[] = Array.from({ length: 25 }, (_, i) => ({
      id: `t${i + 1}`,
      title: `Song ${i + 1}`,
      url: `/audio/t${i + 1}.ogg`,
      durationMs: 120_000,
    }));
    const f = createPanelAndMapFixture({ tracks, initialPlayingTrackId: 't1' });
    t.after(() => f.cleanup());
    await flush();

    const trackList = f.body.find(el => el.classList.contains('jukebox-tracks'));
    assert.ok(trackList);
    assert.equal(trackList.children.length, 20);
    const firstRowBefore = trackList.children[0];
    const secondRowBtnBefore = trackList.children[1]?.find(el => el.tagName === 'BUTTON');
    assert.equal(secondRowBtnBefore?.textContent, '立即播放');
    assert.equal(secondRowBtnBefore?.disabled, false);

    // Simulate user scrolled down the list.
    trackList.scrollTop = 140;

    // Another user switches to t2 via live event (auto-advance or manual).
    f.emitStateEvent({
      collection: 'default',
      trackCount: 25,
      playing: true,
      mode: 'shuffle',
      loop: false,
      track: tracks[1]!,
      playbackId: 'pb-2',
      startedAt: 14_000,
      requestedBy: '',
      source: 'auto',
      updatedAt: 14_000,
    }, 2);

    // Scroll position and row DOM nodes are preserved in place!
    assert.equal(trackList.scrollTop, 140);
    assert.equal(trackList.children[0], firstRowBefore);
    assert.equal(secondRowBtnBefore?.textContent, '播放中');
    assert.equal(secondRowBtnBefore?.disabled, true);
    const meta = f.body.find(el => el.classList.contains('jukebox-meta'));
    assert.match(meta?.textContent ?? '', /随机播放/);

    // Next page fetches page 2 via listTracks command.
    const nextPageBtn = f.body.find(el => el.dataset.jukeboxAction === 'nextPage');
    assert.ok(nextPageBtn && !nextPageBtn.disabled);
    nextPageBtn.click();
    await flush();
    assert.deepEqual(f.sentCommands.at(-1), { command: 'listTracks', payload: { offset: 20, limit: 20 } });
    assert.equal(trackList.children.length, 5);
    assert.equal(trackList.scrollTop, 0);

    // Revision gap triggers resync automatically.
    f.emitStateEvent({
      collection: 'default',
      trackCount: 25,
      playing: true,
      mode: 'loop',
      loop: true,
      track: tracks[2]!,
      playbackId: 'pb-5',
      startedAt: 15_000,
      requestedBy: 'Alice',
      source: 'manual',
      updatedAt: 15_000,
    }, 5);
    await flush();
    assert.equal(f.getResyncCalls(), 1);
  });

  test('two devices with 30s local clock skew entering 30s apart align to the same server timeline', async t => {
    const track: JukeboxTrack = { id: 't1', title: 'Sync Song', url: '/audio/t1.ogg', durationMs: 120_000 };
    let serverTime = 100_000;
    const sharedState: JukeboxPlaybackState = {
      collection: 'default',
      trackCount: 1,
      playing: true,
      mode: 'loop',
      loop: true,
      track,
      playbackId: 'pb-sync',
      startedAt: 100_000,
      requestedBy: 'DJ',
      source: 'manual',
      updatedAt: 100_000,
    };

    // Device 1 enters at t=100_000 (local clock +30s ahead does not affect serverNow).
    const f1 = createPanelAndMapFixture({
      tracks: [track],
      initialPlayingTrackId: 't1',
      serverNow: () => serverTime,
    });
    t.after(() => f1.cleanup());
    await flush();
    f1.emitStateEvent(sharedState, 2);
    assert.equal(f1.body.find(el => el.classList.contains('jukebox-time'))?.textContent, '00:00 / 02:00');

    // 30s later, Device 2 enters (local clock -30s behind, still synced to serverTime=130_000).
    serverTime = 130_000;
    const f2 = createPanelAndMapFixture({
      tracks: [track],
      initialPlayingTrackId: 't1',
      serverNow: () => serverTime,
    });
    t.after(() => f2.cleanup());
    await flush();
    f1.emitStateEvent(sharedState, 2);
    f2.emitStateEvent(sharedState, 2);

    assert.equal(f1.body.find(el => el.classList.contains('jukebox-time'))?.textContent, '00:30 / 02:00');
    assert.equal(f2.body.find(el => el.classList.contains('jukebox-time'))?.textContent, '00:30 / 02:00');
  });

  test('server rejects reserved collection names like constructor and never hits Object.prototype', () => {
    const badZone = makeZone({ id: 'jb-proto', resourceId: 'jb-proto', properties: { collection: 'constructor' } });
    assert.throws(() => jukeboxServer.validateZone?.(badZone), /collection/);
    const instance = jukeboxServer.create({
      spaceId: 'main',
      pluginId: 'jukebox',
      config: { collections: {} },
      kv: createNoopKv(),
      signal: new AbortController().signal,
      setTimeout: () => ({ clear() {} }),
      setInterval: () => ({ clear() {} }),
      publishResource: () => 1,
    });
    const res = instance.onOpen?.({
      spaceId: 'main',
      pluginId: 'jukebox',
      mapId: 'lobby',
      zone: badZone,
      resourceId: 'jb-proto',
      kv: createNoopKv(),
      signal: new AbortController().signal,
      participants: () => [],
      actor: { sessionId: 's1', userId: 'u1', name: 'Alice', role: 'member', mapId: 'lobby', privateAreaId: '' },
      assertStillValid: async () => true,
      broadcast: () => {},
      nextRevision: () => 1,
    });
    assert.ok(res && !(res instanceof Promise));
    const data = res.data as { state: JukeboxPlaybackState; page: JukeboxCatalogPage };
    assert.equal(data.state.trackCount, 0);
    assert.deepEqual(data.page.items, []);
    instance.dispose?.();
  });

  test('jukebox:state broadcast arriving before ctx.open() settles does not discard initial catalog page', async () => {
    const tracks: JukeboxTrack[] = [
      { id: 't1', title: 'Rain', url: '/audio/t1.ogg', durationMs: 60_000 },
      { id: 't2', title: 'Sun', url: '/audio/t2.ogg', durationMs: 60_000 },
    ];
    const zone = makeZone({ id: 'jb-race', resourceId: 'jb-race' });
    const doc = new FakeDocument();
    const body = doc.createElement('div');
    const eventListeners = new Set<(event: PluginEventMessage) => void>();
    let resolveOpen!: (res: PluginResponse) => void;
    const openPromise = new Promise<PluginResponse>(resolve => { resolveOpen = resolve; });

    const ctx: ClientPluginContext = {
      pluginId: 'jukebox',
      zone,
      assetUrl: p => p,
      signal: new AbortController().signal,
      open: () => openPromise,
      resync: async () => ({ ok: true, revision: 2, data: {} }),
      command: async () => ({ ok: true, revision: 2, data: {} }),
      closeSession: async () => {},
      onEvent: listener => {
        eventListeners.add(listener);
        return () => { eventListeners.delete(listener); };
      },
      serverNow: () => 10_000,
      isConnected: () => true,
    };
    const controls: ClientPluginModalControls = {
      setTitle() {},
      setSubtitle() {},
      setStatus() {},
      close() {},
    };
    const unmount = jukeboxClient.mount(body as unknown as HTMLElement, controls, ctx);
    try {
      // Broadcast rev 2 arrives while ctx.open() (rev 1) is still in flight.
      const rev2State: JukeboxPlaybackState = {
        collection: 'default',
        trackCount: 2,
        playing: true,
        mode: 'shuffle',
        loop: false,
        track: tracks[1]!,
        playbackId: 'pb-2',
        startedAt: 10_000,
        requestedBy: 'Bob',
        source: 'manual',
        updatedAt: 10_000,
      };
      for (const fn of eventListeners) {
        fn({
          pluginId: 'jukebox',
          mapId: 'lobby',
          zoneId: zone.id,
          resourceId: zone.resourceId,
          revision: 2,
          event: 'jukebox:state',
          payload: { state: rev2State },
        });
      }

      // Now ctx.open() settles with older rev 1 + initial catalog page.
      resolveOpen({
        ok: true,
        revision: 1,
        data: {
          state: { ...rev2State, track: tracks[0]!, playbackId: 'pb-1', requestedBy: 'Alice' },
          page: {
            offset: 0,
            limit: 20,
            total: 2,
            hasMore: false,
            items: tracks.map(({ id, title, durationMs }) => ({ id, title, durationMs })),
          },
        },
      });
      await flush();

      // Catalog page must be populated AND newer rev 2 state preserved.
      const rows = body.findAll(el => el.classList.contains('jukebox-track-row'));
      assert.equal(rows.length, 2);
      const status = body.find(el => el.classList.contains('jukebox-status'))?.textContent;
      assert.match(status ?? '', /Sun/);
    } finally {
      unmount?.();
    }
  });
});
