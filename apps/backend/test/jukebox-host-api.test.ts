import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  Player,
  SpaceState,
  type ClientPluginMapContext,
  type ClientPluginMusicStatus,
  type PluginEventMessage,
  type PluginRequest,
  type PluginResponse,
  type RegisteredMap,
  type ServerPluginInitContext,
  type Zone,
} from '@impartation/shared';
import { openDatabase } from '../src/database.js';
import type { SpaceClient } from '../src/interactions/context.js';
import type { LoadedPlugin } from '../src/plugins/loader.js';
import { PluginRoomHost } from '../src/plugins/room-host.js';
import { AudioMixer, type AudioMixerDocument } from '../../frontend/src/audio/mixer.js';
import {
  MusicController,
  computeTrackSeekSeconds,
  type MusicAudioElementLike,
  type MusicControllerDocument,
} from '../../frontend/src/audio/music.js';
import { PluginMapHost, type PluginMapHostRoom } from '../../frontend/src/interactions/plugin/mapHost.js';
import { scopePluginAudio } from '../../frontend/src/plugins/audioScope.js';
import {
  RoomServerClock,
  acquireRoomServerClock,
  type ServerClockRoomLike,
} from '../../frontend/src/serverClock.js';

class FakeDocument extends EventTarget implements AudioMixerDocument, MusicControllerDocument {
  hidden = false;
  visibilityState = 'visible';
}

class RichFakeAudioElement extends EventTarget implements MusicAudioElementLike {
  src = '';
  loop = false;
  volume = 1;
  paused = true;
  preload = '';
  currentTime = 0;
  duration = Number.NaN;
  readyState = 0;

  playCalls = 0;
  pauseCalls = 0;
  loadCalls = 0;
  seekHistory: number[] = [];

  nextPlayOutcome: 'resolve' | 'blocked' | 'unsupported' | 'abort' | 'defer' = 'resolve';
  private deferredPlay?: { resolve: () => void; reject: (err: unknown) => void };

  play(): Promise<void> {
    this.playCalls++;
    const outcome = this.nextPlayOutcome;
    if (outcome !== 'defer') {
      this.nextPlayOutcome = 'resolve';
    }
    if (outcome === 'defer') {
      this.nextPlayOutcome = 'resolve';
      return new Promise<void>((resolve, reject) => {
        this.deferredPlay = { resolve, reject };
      });
    }
    if (outcome === 'blocked') {
      this.paused = true;
      const err = new Error('Autoplay prevented');
      err.name = 'NotAllowedError';
      return Promise.reject(err);
    }
    if (outcome === 'unsupported') {
      this.paused = true;
      const err = new Error('Media not supported');
      err.name = 'NotSupportedError';
      return Promise.reject(err);
    }
    if (outcome === 'abort') {
      const err = new Error('Play interrupted');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    this.paused = false;
    return Promise.resolve();
  }

  resolveDeferredPlay(): void {
    const pending = this.deferredPlay;
    this.deferredPlay = undefined;
    if (!pending) return;
    this.paused = false;
    pending.resolve();
  }

  rejectDeferredPlay(name = 'NotAllowedError', message = 'Blocked'): void {
    const pending = this.deferredPlay;
    this.deferredPlay = undefined;
    if (!pending) return;
    this.paused = true;
    const err = new Error(message);
    err.name = name;
    pending.reject(err);
  }

  pause(): void {
    this.pauseCalls++;
    this.paused = true;
  }

  load(): void {
    this.loadCalls++;
    this.readyState = 0;
  }

  removeAttribute(name: string): void {
    if (name === 'src') {
      this.src = '';
      this.readyState = 0;
    }
  }

  finishMetadata(durationSec: number): void {
    this.duration = durationSec;
    this.readyState = 1;
    this.dispatchEvent(new Event('loadedmetadata'));
  }

  emitError(): void {
    this.dispatchEvent(new Event('error'));
  }
}

function createFakeClockRoom(initialServerTime = 0) {
  const listeners = new Set<() => void>();
  const state = { serverTime: initialServerTime };
  const onStateChange = Object.assign(
    (cb: () => void) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    {
      remove(cb: () => void) {
        listeners.delete(cb);
      },
    },
  );
  const room: ServerClockRoomLike = { state, onStateChange };
  return {
    room,
    state,
    listenerCount: () => listeners.size,
    emitStateChange(nextServerTime?: number) {
      if (nextServerTime !== undefined) state.serverTime = nextServerTime;
      for (const cb of [...listeners]) cb();
    },
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

function makeZone(overrides: Partial<Zone> & Pick<Zone, 'id' | 'x' | 'y' | 'width' | 'height'>): Zone {
  return {
    kind: 'jukebox',
    resourceId: overrides.id,
    properties: {},
    ...overrides,
  };
}

function makeMap(id: string, zones: Zone[]): RegisteredMap {
  return {
    id,
    url: `/api/maps/${id}`,
    defaultSpawn: 'default',
    world: {
      width: 640,
      height: 480,
      tileSize: 16,
      spawns: { default: { x: 16, y: 16 } },
      collisions: [],
      zones,
      actions: [],
      selectors: [],
      variantTargets: [],
    },
  };
}

describe('RoomServerClock', () => {
  test('tracks server time using monotonic clock independent of local wall clock and non-timer patches', () => {
    const fakeRoom = createFakeClockRoom(1_700_000_000_000);
    let mono = 5_000;
    let wallClockA = 1_700_000_030_000; // +30s skewed
    let wallClockB = 1_699_999_970_000; // -30s skewed

    const clockA = new RoomServerClock(fakeRoom.room, {
      monotonicNow: () => mono,
      fallbackNow: () => wallClockA,
    });
    const clockB = new RoomServerClock(fakeRoom.room, {
      monotonicNow: () => mono + 12_345, // different process uptime origin
      fallbackNow: () => wallClockB,
    });

    assert.equal(clockA.hasSample(), true);
    assert.equal(clockB.hasSample(), true);
    assert.equal(clockA.now(), 1_700_000_000_000);
    assert.equal(clockB.now(), 1_700_000_000_000);

    // Advance 450ms and emit an unrelated state patch with the SAME serverTime: must NOT rewind!
    mono += 450;
    wallClockA += 99_999;
    wallClockB -= 99_999;
    fakeRoom.emitStateChange();
    assert.equal(clockA.now(), 1_700_000_000_450);
    assert.equal(clockB.now(), 1_700_000_000_450);

    // New serverTime sample arrives 550ms later (total +1000ms).
    mono += 550;
    fakeRoom.emitStateChange(1_700_000_001_000);
    assert.equal(clockA.now(), 1_700_000_001_000);
    assert.equal(clockB.now(), 1_700_000_001_000);

    // Advance 30s without patches (e.g. background tab): monotonic clock keeps estimating accurately.
    mono += 30_000;
    assert.equal(clockA.now(), 1_700_000_031_000);
    assert.equal(clockB.now(), 1_700_000_031_000);

    // Disconnecting freezes observation of stale state until reconnected with a new sample.
    clockA.setConnected(false);
    fakeRoom.state.serverTime = 1_700_000_001_500;
    mono += 2_000;
    assert.equal(clockA.now(), 1_700_000_033_000);

    clockA.setConnected(true);
    fakeRoom.emitStateChange(1_700_000_033_100);
    assert.equal(clockA.now(), 1_700_000_033_100);

    clockA.dispose();
    clockB.dispose();
    assert.equal(fakeRoom.listenerCount(), 0);
  });

  test('shares a single ref-counted RoomServerClock per room via acquireRoomServerClock', () => {
    const fakeRoom = createFakeClockRoom(1_700_000_000_000);
    const first = acquireRoomServerClock(fakeRoom.room);
    const second = acquireRoomServerClock(fakeRoom.room);

    assert.equal(first.clock, second.clock);
    assert.equal(fakeRoom.listenerCount(), 1);

    first.release();
    first.release(); // idempotent
    assert.equal(fakeRoom.listenerCount(), 1);

    second.release();
    assert.equal(fakeRoom.listenerCount(), 0);
  });
});

describe('computeTrackSeekSeconds', () => {
  test('handles unscheduled, late join, loop wrap, non-loop end clamp, and small negative skew', () => {
    assert.equal(computeTrackSeekSeconds({ loop: false }, 100_000, 120), undefined);
    assert.equal(computeTrackSeekSeconds({ startedAt: 100_000, durationMs: 180_000, loop: false }, 130_000, 180), 30);
    assert.equal(computeTrackSeekSeconds({ startedAt: 100_000, durationMs: 180_000, loop: false }, 99_700, 180), 0);
    assert.equal(computeTrackSeekSeconds({ startedAt: 100_000, durationMs: 180_000, loop: true }, 310_000, 180), 30);
    assert.equal(computeTrackSeekSeconds({ startedAt: 100_000, durationMs: 180_000, loop: false }, 310_000, 180), 180);
  });
});

describe('MusicController jukebox sync extensions', () => {
  test('seeks on loadedmetadata with fresh server time and ignores stale callbacks after rapid switches', async () => {
    const doc = new FakeDocument();
    const elements: RichFakeAudioElement[] = [];
    let serverNowMs = 1_700_000_010_000;
    const mixer = new AudioMixer({ targetDocument: doc, storage: null, createAudioContext: () => undefined });
    const controller = new MusicController(mixer, {
      targetDocument: doc,
      rampMs: 0,
      serverNow: () => serverNowMs,
      createAudioElement: () => {
        const el = new RichFakeAudioElement();
        elements.push(el);
        return el;
      },
    });

    const mapAudio = controller.pluginControls('jukebox', 'map');
    const statuses: ClientPluginMusicStatus[] = [];
    const unsub = mapAudio.onMusicStatus!(status => statuses.push(status));
    assert.deepEqual(statuses, ['idle']);

    // Track 1 starts loading (readyState = 0) with deferred play().
    mapAudio.setMusicTrack!('jukebox', {
      url: '/tracks/first.mp3',
      playbackId: 'pb-1',
      startedAt: 1_700_000_000_000,
      durationMs: 120_000,
      loop: false,
      weight: 0.8,
    });
    const fgEl = elements[0]!;
    assert.equal(fgEl.readyState, 0);
    assert.equal(fgEl.currentTime, 0); // not seekable yet

    // Rapidly switch to Track 2 before Track 1 metadata finishes!
    fgEl.nextPlayOutcome = 'defer';
    mapAudio.setMusicTrack!('jukebox', {
      url: '/tracks/second.mp3',
      playbackId: 'pb-2',
      startedAt: 1_700_000_005_000,
      durationMs: 120_000,
      loop: false,
      weight: 0.8,
    });

    // Advance server time by 2s while Track 2 metadata loads -> seek must use fresh serverNow (12s - 5s = 7s).
    serverNowMs += 2_000;
    fgEl.finishMetadata(120);
    assert.equal(fgEl.currentTime, 7);

    // Track 2 play resolves -> status becomes playing.
    fgEl.resolveDeferredPlay();
    await flushMicrotasks();
    assert.equal(statuses.at(-1), 'playing');

    // Movement updates weight ONLY (same url, playbackId, startedAt): must NOT re-seek or call play() again.
    const playCallsBeforeMove = fgEl.playCalls;
    fgEl.currentTime = 14.2;
    serverNowMs += 10_000;
    mapAudio.setMusicTrack!('jukebox', {
      url: '/tracks/second.mp3',
      playbackId: 'pb-2',
      startedAt: 1_700_000_005_000,
      durationMs: 120_000,
      loop: false,
      weight: 0.4,
    });
    assert.equal(fgEl.playCalls, playCallsBeforeMove);
    assert.equal(fgEl.currentTime, 14.2);

    // Same-URL replay with a NEW playbackId / startedAt MUST seek to the new timeline and replay!
    serverNowMs = 1_700_000_050_000;
    mapAudio.setMusicTrack!('jukebox', {
      url: '/tracks/second.mp3',
      playbackId: 'pb-3',
      startedAt: 1_700_000_049_000,
      durationMs: 120_000,
      loop: false,
      weight: 0.4,
    });
    assert.equal(fgEl.playCalls, playCallsBeforeMove + 1);
    assert.equal(fgEl.currentTime, 1);

    unsub();
    controller.dispose();
    mixer.dispose();
  });

  test('reports blocked/error across map & panel scopes, restores BGM on error, and supports retryPlayback', async () => {
    const doc = new FakeDocument();
    const elements: RichFakeAudioElement[] = [];
    let serverNowMs = 1_700_000_005_000;
    const mixer = new AudioMixer({ targetDocument: doc, storage: null, createAudioContext: () => undefined });
    mixer.setMasterVolume(1);
    mixer.setMusicVolume(1);

    const controller = new MusicController(mixer, {
      targetDocument: doc,
      rampMs: 0,
      serverNow: () => serverNowMs,
      createAudioElement: () => {
        const el = new RichFakeAudioElement();
        elements.push(el);
        return el;
      },
    });

    controller.setMapBgm('/maps/lobby/bgm.ogg', 0.8);
    const bgmEl = elements[0]!;
    assert.equal(bgmEl.volume, 0.8);

    const mapScope = scopePluginAudio(controller.pluginControls('jukebox', 'map'), () => true);

    // Start foreground track whose autoplay is blocked.
    const nextEl = new RichFakeAudioElement();
    nextEl.readyState = 1;
    nextEl.duration = 90;
    nextEl.nextPlayOutcome = 'blocked';
    // Inject by intercepting createAudioElement via a fresh controller? Already have elements array:
    // Use controller's created element by configuring after first call or pre-priming:
    mapScope.controls.setMusicTrack!('jukebox', {
      url: '/tracks/rain.mp3',
      playbackId: 'pb-rain',
      startedAt: 1_700_000_000_000,
      durationMs: 90_000,
      loop: true,
      weight: 1,
    });
    const fgEl = elements[1]!;
    fgEl.readyState = 1;
    fgEl.duration = 90;
    // Trigger blocked on a new playback instance.
    fgEl.nextPlayOutcome = 'blocked';
    mapScope.controls.setMusicTrack!('jukebox', {
      url: '/tracks/rain.mp3',
      playbackId: 'pb-rain-2',
      startedAt: 1_700_000_000_000,
      durationMs: 90_000,
      loop: true,
      weight: 1,
    });
    await flushMicrotasks();

    // Panel opens AFTER playback was already blocked -> immediately receives 'blocked'!
    let panelLive = true;
    const panelScope = scopePluginAudio(controller.pluginControls('jukebox', 'interaction'), () => panelLive);
    const panelStatuses: ClientPluginMusicStatus[] = [];
    panelScope.controls.onMusicStatus!(status => panelStatuses.push(status));
    assert.deepEqual(panelStatuses, ['blocked']);

    // 20 seconds pass before user clicks "点击收听" (retryPlayback) in the panel -> re-seeks to 25s and plays!
    serverNowMs += 20_000;
    panelScope.controls.retryPlayback!();
    await flushMicrotasks();
    assert.equal(fgEl.currentTime, 25);
    assert.equal(fgEl.paused, false);
    assert.equal(panelStatuses.at(-1), 'playing');
    assert.equal(controller.getSnapshot().bgmGain, 0);
    assert.equal(controller.getSnapshot().foregroundGain, 1);

    // Closing the panel unsubscribes panel's status listener WITHOUT stopping map playback.
    panelLive = false;
    panelScope.release();
    assert.equal(controller.getSnapshot().foregroundUrl, '/tracks/rain.mp3');

    // Media load error immediately transitions to 'error' AND restores Map BGM!
    const mapStatuses: ClientPluginMusicStatus[] = [];
    mapScope.controls.onMusicStatus!(status => mapStatuses.push(status));
    assert.deepEqual(mapStatuses, ['playing']);

    fgEl.emitError();
    assert.equal(mapStatuses.at(-1), 'error');
    assert.equal(fgEl.paused, true);
    assert.equal(controller.getSnapshot().bgmGain, 0.8);
    assert.equal(controller.getSnapshot().foregroundGain, 0);
    assert.equal(panelStatuses.at(-1), 'playing'); // panel listener was already released

    // Random document gesture does NOT spam retries on errored audio.
    const loadCallsBeforeGesture = fgEl.loadCalls;
    doc.dispatchEvent(new Event('keydown'));
    assert.equal(fgEl.loadCalls, loadCallsBeforeGesture);

    // Explicit retryPlayback reloads the track, re-seeks on metadata, and restores foreground mix!
    serverNowMs += 5_000; // now 30s elapsed
    mapScope.controls.retryPlayback!();
    assert.equal(fgEl.loadCalls, loadCallsBeforeGesture + 1);
    fgEl.finishMetadata(90);
    await flushMicrotasks();
    assert.equal(fgEl.currentTime, 30);
    assert.equal(mapStatuses.at(-1), 'playing');
    assert.equal(controller.getSnapshot().bgmGain, 0);
    assert.equal(controller.getSnapshot().foregroundGain, 1);

    mapScope.release();
    assert.equal(controller.getSnapshot().bgmGain, 0.8);
    assert.equal(controller.getSnapshot().foregroundGain, 0);
    controller.dispose();
    mixer.dispose();
  });

  test('recovers playback offset on visibilitychange after background suspension', async () => {
    const doc = new FakeDocument();
    const elements: RichFakeAudioElement[] = [];
    let serverNowMs = 1_700_000_005_000;
    const mixer = new AudioMixer({ targetDocument: doc, storage: null, createAudioContext: () => undefined });
    const controller = new MusicController(mixer, {
      targetDocument: doc,
      rampMs: 0,
      serverNow: () => serverNowMs,
      createAudioElement: () => {
        const el = new RichFakeAudioElement();
        el.readyState = 1;
        el.duration = 60;
        elements.push(el);
        return el;
      },
    });

    const controls = controller.pluginControls('jukebox', 'map');
    controls.setMusicTrack!('jukebox', {
      url: '/tracks/loop.mp3',
      playbackId: 'pb-loop',
      startedAt: 1_700_000_000_000,
      durationMs: 60_000,
      loop: true,
      weight: 0.9,
    });
    await flushMicrotasks();
    const fgEl = elements[0]!;
    assert.equal(fgEl.currentTime, 5);

    // Tab goes hidden and OS pauses/throttles audio for 130 seconds (2 full loops + 10s -> offset 15s).
    doc.hidden = true;
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    fgEl.pause();
    serverNowMs += 130_000; // total 135s % 60s = 15s

    // Tab returns visible -> seeks to 15s and resumes!
    const playCallsBefore = fgEl.playCalls;
    doc.hidden = false;
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    assert.equal(fgEl.currentTime, 15);
    assert.equal(fgEl.playCalls, playCallsBefore + 1);
    assert.equal(fgEl.paused, false);

    // Small drift (< 0.5s) while actively playing does NOT cause unnecessary seek jitter.
    fgEl.currentTime = 15.2;
    serverNowMs += 100; // expected 15.1s (diff 0.1s < 0.5s)
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(fgEl.currentTime, 15.2);

    controller.dispose();
    mixer.dispose();
  });

  test('aligns two clients with 30s local clock skew entering 30s apart via PluginMapHost', async () => {
    const startedAt = 1_700_000_000_000;
    let serverTime = startedAt + 10_000;
    let monoA = 1_000;
    let monoB = 50_000;

    const createClientRig = (getMono: () => number) => {
      const doc = new FakeDocument();
      const elements: RichFakeAudioElement[] = [];
      const mixer = new AudioMixer({ targetDocument: doc, storage: null, createAudioContext: () => undefined });
      const musicController = new MusicController(mixer, {
        targetDocument: doc,
        rampMs: 0,
        createAudioElement: () => {
          const el = new RichFakeAudioElement();
          el.readyState = 1;
          el.duration = 180;
          elements.push(el);
          return el;
        },
      });
      const stateListeners = new Set<() => void>();
      const state = { serverTime };
      const room: PluginMapHostRoom = {
        connection: { isOpen: true },
        state,
        onStateChange: Object.assign(
          (cb: () => void) => { stateListeners.add(cb); return () => stateListeners.delete(cb); },
          { remove(cb: () => void) { stateListeners.delete(cb); } },
        ),
        onMessage: () => () => {},
        request: async (_type, _req: PluginRequest): Promise<PluginResponse> => ({ ok: true, data: {} }),
      };
      const clock = new RoomServerClock(room, { monotonicNow: getMono });
      let mountedCtx: ClientPluginMapContext | undefined;
      const host = new PluginMapHost({
        room,
        musicController,
        serverNow: () => clock.now(),
        plugins: [{
          descriptor: {
            id: 'jukebox',
            name: 'Jukebox',
            version: '1.0.0',
            apiVersion: 2,
            author: 'Test',
            label: 'Jukebox',
            load: 'map',
            server: true,
            zoneKinds: ['jukebox'],
          },
          assetUrl: rel => `/assets/${rel}`,
          loadModule: async () => ({
            mountMap(ctx) {
              mountedCtx = ctx;
              ctx.audio?.setMusicTrack?.('jukebox', {
                url: '/assets/song.mp3',
                playbackId: 'pb-shared',
                startedAt,
                durationMs: 180_000,
                loop: false,
                weight: 1,
              });
            },
            mount() {},
          }),
        }],
      });
      const entry = makeMap('lobby', [makeZone({ id: 'deck', x: 0, y: 0, width: 32, height: 32 })]);
      return {
        host,
        clock,
        musicController,
        mixer,
        elements,
        entry,
        getCtx: () => mountedCtx,
        pushServerTime(next: number) {
          state.serverTime = next;
          for (const cb of [...stateListeners]) cb();
        },
      };
    };

    const clientA = createClientRig(() => monoA);
    clientA.host.enterMap(clientA.entry);
    await flushMicrotasks();
    assert.equal(clientA.getCtx()?.serverNow(), startedAt + 10_000);
    assert.equal(clientA.elements[0]!.currentTime, 10);

    // 30 seconds pass: Client A advances to 40s, Client B enters the listening area 30s later.
    monoA += 30_000;
    serverTime += 30_000;
    clientA.elements[0]!.currentTime += 30;
    clientA.pushServerTime(serverTime);

    const clientB = createClientRig(() => monoB);
    clientB.host.enterMap(clientB.entry);
    await flushMicrotasks();

    assert.equal(clientB.getCtx()?.serverNow(), startedAt + 40_000);
    assert.equal(clientB.elements[0]!.currentTime, 40);
    assert.ok(Math.abs(clientA.elements[0]!.currentTime - clientB.elements[0]!.currentTime) <= 1);

    clientA.host.dispose();
    clientA.clock.dispose();
    clientA.musicController.dispose();
    clientA.mixer.dispose();
    clientB.host.dispose();
    clientB.clock.dispose();
    clientB.musicController.dispose();
    clientB.mixer.dispose();
  });
});

describe('PluginRoomHost publishResource', () => {
  test('deduplicates per map, isolates private areas, runs after requester leaves, and stops on dispose', async t => {
    const database = openDatabase(':memory:');
    t.after(() => database.close());

    const state = new SpaceState();
    const sent = new Map<string, PluginEventMessage[]>();
    const clients = new Map<string, SpaceClient>();

    const addPlayer = (sessionId: string, mapId: string, privateAreaId: string, connected = true) => {
      const player = new Player();
      player.userId = `user-${sessionId}`;
      player.name = sessionId;
      player.role = 'member';
      player.mapId = mapId;
      player.privateAreaId = privateAreaId;
      player.connected = connected;
      state.players.set(sessionId, player);
      sent.set(sessionId, []);
      clients.set(sessionId, {
        sessionId,
        send(type: string, message: unknown) {
          if (type === 'plugin:event') sent.get(sessionId)!.push(message as PluginEventMessage);
        },
      } as unknown as SpaceClient);
    };

    // Lobby: public listener, private room-a listener, private room-b listener, disconnected player
    addPlayer('pub-lobby', 'lobby', '', true);
    addPlayer('room-a-lobby', 'lobby', 'room-a', true);
    addPlayer('room-b-lobby', 'lobby', 'room-b', true);
    addPlayer('offline-lobby', 'lobby', '', false);
    // Studio: public listener on second map
    addPlayer('pub-studio', 'studio', '', true);

    const lobbyMap = makeMap('lobby', [
      // Two zones on lobby sharing the SAME public resourceId -> must send ONCE per map!
      makeZone({ id: 'pub-z1', resourceId: 'shared-pub', x: 0, y: 0, width: 32, height: 32 }),
      makeZone({ id: 'pub-z2', resourceId: 'shared-pub', x: 64, y: 0, width: 32, height: 32 }),
      // Private area room-a and private jukebox inside it
      { id: 'room-a', kind: 'privateArea', resourceId: 'room-a', x: 200, y: 0, width: 100, height: 100, properties: {} },
      makeZone({ id: 'priv-z1', resourceId: 'vip-deck', x: 210, y: 10, width: 32, height: 32 }),
      // Another plugin's zone
      { id: 'other-z1', kind: 'random', resourceId: 'dice-table', x: 400, y: 0, width: 32, height: 32, properties: {} },
    ]);
    const studioMap = makeMap('studio', [
      makeZone({ id: 'studio-pub-z1', resourceId: 'shared-pub', x: 0, y: 0, width: 32, height: 32 }),
    ]);

    let scheduledFn: (() => void) | undefined;
    let cleared = false;
    let initCtx!: ServerPluginInitContext;
    const descriptor = {
      id: 'jukebox',
      name: 'Jukebox',
      apiVersion: 2 as const,
      author: 'Test',
      version: '1',
      zoneKinds: ['jukebox'],
      server: true,
    };
    const loaded: LoadedPlugin = {
      descriptor,
      manifest: { ...descriptor },
      assets: new Map(),
      config: {},
      server: {
        create(ctx) {
          initCtx = ctx;
          return {};
        },
      },
    };

    const host = new PluginRoomHost({
      spaceId: 'main',
      maps: new Map([['lobby', lobbyMap], ['studio', studioMap]]),
      state,
      database,
      clock: {
        setTimeout(fn) {
          scheduledFn = fn;
          return { clear() { cleared = true; } };
        },
        setInterval() {
          return { clear() {} };
        },
      },
      plugins: {
        plugins: new Map([['jukebox', loaded]]),
        zoneKindToPlugin: new Map([['jukebox', loaded]]),
        manifestResponse: { plugins: [] },
      },
      authorize: async () => undefined,
      getClient: sessionId => clients.get(sessionId),
      getConnectionGeneration: () => 1,
    });
    host.initialize();

    // 1. Public resource shared across two zones on lobby + one zone on studio:
    //    allocates revision 1 and sends ONCE per map (deduplicated on lobby).
    const rev1 = initCtx.publishResource('shared-pub', 'jukebox:state', { trackId: 't1' });
    assert.equal(rev1, 1);
    assert.equal(sent.get('pub-lobby')!.length, 1);
    assert.equal(sent.get('pub-lobby')![0]!.mapId, 'lobby');
    assert.equal(sent.get('pub-lobby')![0]!.resourceId, 'shared-pub');
    assert.equal(sent.get('pub-lobby')![0]!.revision, 1);
    assert.equal(sent.get('pub-studio')!.length, 1);
    assert.equal(sent.get('pub-studio')![0]!.mapId, 'studio');
    assert.equal(sent.get('pub-studio')![0]!.revision, 1);
    assert.equal(sent.get('offline-lobby')!.length, 0);

    // 2. Private resource in room-a: ONLY connected players inside lobby/room-a receive it!
    const privRev1 = initCtx.publishResource('vip-deck', 'jukebox:state', { trackId: 'secret' });
    assert.equal(privRev1, 1);
    assert.equal(sent.get('room-a-lobby')!.filter(e => e.resourceId === 'vip-deck').length, 1);
    assert.equal(sent.get('pub-lobby')!.filter(e => e.resourceId === 'vip-deck').length, 0);
    assert.equal(sent.get('room-b-lobby')!.filter(e => e.resourceId === 'vip-deck').length, 0);
    assert.equal(sent.get('pub-studio')!.filter(e => e.resourceId === 'vip-deck').length, 0);

    // 3. Rejects nonexistent resource, another plugin's resource, or oversized payload without advancing revision.
    assert.throws(() => initCtx.publishResource('unknown-deck', 'jukebox:state', {}), /资源不在当前操作范围内/);
    assert.throws(() => initCtx.publishResource('dice-table', 'jukebox:state', {}), /资源不在当前操作范围内/);
    assert.throws(
      () => initCtx.publishResource('shared-pub', 'jukebox:state', { huge: 'x'.repeat(20_000) }),
      /within 16384 bytes/,
    );
    assert.equal(sent.get('pub-lobby')!.length, 1);

    // 4. Server-scheduled auto-advance works with ZERO active subscriptions (even after requester left).
    let scheduledRev = 0;
    initCtx.setTimeout(() => {
      scheduledRev = initCtx.publishResource('shared-pub', 'jukebox:state', { trackId: 't2' });
    }, 5000);
    assert.ok(scheduledFn);
    scheduledFn!();
    assert.equal(scheduledRev, 2);
    assert.equal(sent.get('pub-lobby')!.at(-1)?.revision, 2);
    assert.deepEqual(sent.get('pub-lobby')!.at(-1)?.payload, { trackId: 't2' });

    // 5. After dispose(), pending timers are cleared and publishResource is a no-op returning 0.
    initCtx.setTimeout(() => {
      initCtx.publishResource('shared-pub', 'jukebox:state', { trackId: 'should-not-send' });
    }, 5000);
    const countBeforeDispose = sent.get('pub-lobby')!.length;
    host.dispose();
    assert.equal(cleared, true);
    assert.equal(initCtx.publishResource('shared-pub', 'jukebox:state', { trackId: 'after-dispose' }), 0);
    assert.equal(sent.get('pub-lobby')!.length, countBeforeDispose);
  });
});
