import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type {
  ClientPluginMapContext,
  ClientPluginMusicStatus,
  ClientPluginMusicTrack,
  ClientPluginPlayerState,
  PluginEventMessage,
  PluginRequest,
  PluginResponse,
  RegisteredMap,
  Zone,
} from '@impartation/shared';
import { AudioMixer, type AudioMixerDocument } from '../../frontend/src/audio/mixer.js';
import {
  MusicController,
  computeMusicMix,
  type MusicAudioElementLike,
  type MusicControllerDocument,
} from '../../frontend/src/audio/music.js';
import { scopePluginAudio } from '../../frontend/src/plugins/audioScope.js';
import { PluginMapHost, type PluginMapHostRoom } from '../../frontend/src/interactions/plugin/mapHost.js';
import jukeboxClient from '../../../plugins/jukebox/client.js';

class FakeDocument extends EventTarget implements AudioMixerDocument, MusicControllerDocument {
  hidden = false;
}

class FakeAudioElement implements MusicAudioElementLike {
  src = '';
  loop = false;
  volume = 1;
  paused = true;
  preload = '';
  playCalls = 0;
  pauseCalls = 0;
  loadCalls = 0;
  rejectNextPlay = false;

  play(): Promise<void> {
    this.playCalls++;
    if (this.rejectNextPlay) {
      this.rejectNextPlay = false;
      this.paused = true;
      return Promise.reject(new Error('NotAllowedError: play blocked by autoplay policy'));
    }
    this.paused = false;
    return Promise.resolve();
  }

  pause(): void {
    this.pauseCalls++;
    this.paused = true;
  }

  load(): void {
    this.loadCalls++;
  }

  removeAttribute(name: string): void {
    if (name === 'src') this.src = '';
  }
}

function approxEqual(actual: number, expected: number, tolerance = 1e-6): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `Expected ${actual} to be within ${tolerance} of ${expected}`,
  );
}

function makeZone(overrides: Partial<Zone> & Pick<Zone, 'id' | 'x' | 'y' | 'width' | 'height'>): Zone {
  return {
    kind: 'jukebox',
    resourceId: overrides.id,
    properties: {},
    ...overrides,
  };
}

describe('computeMusicMix', () => {
  test('computes crossfade gains across weights, bgmVolumeScale, and mixer states', () => {
    const cases: Array<{
      music: number;
      scale: number;
      weight: number;
      bgm: number;
      fg: number;
    }> = [
      { music: 1, scale: 1, weight: 0, bgm: 1, fg: 0 },
      { music: 1, scale: 1, weight: 0.25, bgm: 0.75, fg: 0.25 },
      { music: 1, scale: 1, weight: 0.5, bgm: 0.5, fg: 0.5 },
      { music: 1, scale: 1, weight: 1, bgm: 0, fg: 1 },
      { music: 0.8, scale: 0.5, weight: 0, bgm: 0.4, fg: 0 },
      { music: 0.8, scale: 0.5, weight: 0.5, bgm: 0.2, fg: 0.4 },
      { music: 0.8, scale: 0.5, weight: 1, bgm: 0, fg: 0.8 },
      { music: 0, scale: 0.7, weight: 0.5, bgm: 0, fg: 0 },
    ];

    for (const c of cases) {
      const mix = computeMusicMix(c.music, c.scale, c.weight);
      approxEqual(mix.bgmGain, c.bgm);
      approxEqual(mix.foregroundGain, c.fg);
    }

    // Clamps out-of-range and non-finite inputs cleanly to [0, 1].
    assert.deepEqual(computeMusicMix(1.5, -0.4, 2), { bgmGain: 0, foregroundGain: 1 });
    assert.deepEqual(computeMusicMix(Number.NaN, 0.5, 0.5), { bgmGain: 0, foregroundGain: 0 });
  });
});

describe('MusicController', () => {
  test('loops map BGM, swaps sources across maps, and stops cleanly on null', () => {
    const doc = new FakeDocument();
    const elements: FakeAudioElement[] = [];
    const mixer = new AudioMixer({ targetDocument: doc, storage: null, createAudioContext: () => undefined });
    mixer.setMasterVolume(1);
    mixer.setMusicVolume(0.8);

    const controller = new MusicController(mixer, {
      targetDocument: doc,
      rampMs: 0,
      createAudioElement: () => {
        const el = new FakeAudioElement();
        elements.push(el);
        return el;
      },
    });

    controller.setMapBgm('/api/maps/lobby/bgm', 0.5);
    assert.equal(elements.length, 1);
    const bgmEl = elements[0]!;
    assert.equal(bgmEl.src, '/api/maps/lobby/bgm');
    assert.equal(bgmEl.loop, true);
    assert.equal(bgmEl.paused, false);
    assert.equal(bgmEl.playCalls, 1);
    approxEqual(bgmEl.volume, 0.4);
    assert.deepEqual(controller.getSnapshot(), {
      bgmUrl: '/api/maps/lobby/bgm',
      bgmGain: 0.4,
      foregroundUrl: null,
      foregroundGain: 0,
      foregroundWeight: 0,
    });

    // Switching maps reuses/swaps URL cleanly and applies the new BGM volume scale.
    controller.setMapBgm('/api/maps/studio/bgm', 0.75);
    assert.equal(bgmEl.src, '/api/maps/studio/bgm');
    assert.equal(bgmEl.loop, true);
    assert.equal(bgmEl.playCalls, 2);
    approxEqual(bgmEl.volume, 0.6);

    // Clearing map BGM pauses and releases src.
    controller.setMapBgm(null);
    assert.equal(bgmEl.paused, true);
    assert.equal(bgmEl.src, '');
    assert.equal(bgmEl.volume, 0);
    assert.equal(controller.getSnapshot().bgmUrl, null);
    assert.equal(controller.getSnapshot().bgmGain, 0);

    controller.dispose();
    mixer.dispose();
  });

  test('crossfades map BGM with foreground track, reacts to AudioMixer sliders/mute, and arbitrates multiple sources', () => {
    const doc = new FakeDocument();
    const elements: FakeAudioElement[] = [];
    const mixer = new AudioMixer({ targetDocument: doc, storage: null, createAudioContext: () => undefined });
    mixer.setMasterVolume(1);
    mixer.setMusicVolume(1);

    const controller = new MusicController(mixer, {
      targetDocument: doc,
      rampMs: 0,
      createAudioElement: () => {
        const el = new FakeAudioElement();
        elements.push(el);
        return el;
      },
    });

    controller.setMapBgm('/api/maps/lobby/bgm', 1);
    const bgmEl = elements[0]!;
    approxEqual(bgmEl.volume, 1);

    // Foreground at weight 0.5 -> 50/50 mix.
    controller.setPluginTrack('jukebox', 'main', {
      url: '/api/plugins/jukebox/assets/tracks/lofi.mp3',
      loop: true,
      weight: 0.5,
    });
    assert.equal(elements.length, 2);
    const fgEl = elements[1]!;
    assert.equal(fgEl.src, '/api/plugins/jukebox/assets/tracks/lofi.mp3');
    assert.equal(fgEl.loop, true);
    assert.equal(fgEl.paused, false);
    approxEqual(bgmEl.volume, 0.5);
    approxEqual(fgEl.volume, 0.5);

    // Foreground at weight 1 -> BGM 0% / Jukebox 100%.
    controller.setPluginTrack('jukebox', 'main', {
      url: '/api/plugins/jukebox/assets/tracks/lofi.mp3',
      loop: false,
      weight: 1,
    });
    assert.equal(fgEl.loop, false);
    approxEqual(bgmEl.volume, 0);
    approxEqual(fgEl.volume, 1);

    // AudioMixer master & music sliders and mute immediately update both channels.
    controller.setPluginTrack('jukebox', 'main', {
      url: '/api/plugins/jukebox/assets/tracks/lofi.mp3',
      loop: true,
      weight: 0.5,
    });
    mixer.setMasterVolume(0.5);
    mixer.setMusicVolume(0.8);
    approxEqual(bgmEl.volume, 0.2);
    approxEqual(fgEl.volume, 0.2);

    mixer.setMuted(true);
    approxEqual(bgmEl.volume, 0);
    approxEqual(fgEl.volume, 0);

    mixer.setMuted(false);
    approxEqual(bgmEl.volume, 0.2);
    approxEqual(fgEl.volume, 0.2);

    // Second foreground source with higher weight wins cleanly; only one foreground element plays.
    controller.setPluginTrack('radio', 'deck', {
      url: '/api/plugins/radio/assets/stream.ogg',
      loop: true,
      weight: 0.8,
    });
    assert.equal(elements.length, 2);
    assert.equal(fgEl.src, '/api/plugins/radio/assets/stream.ogg');
    approxEqual(controller.getSnapshot().foregroundWeight, 0.8);
    approxEqual(bgmEl.volume, 0.4 * 0.2);
    approxEqual(fgEl.volume, 0.4 * 0.8);

    // Equal weight breaks ties deterministically by stable plugin/source key (`jukebox` < `radio`).
    controller.setPluginTrack('jukebox', 'main', {
      url: '/api/plugins/jukebox/assets/tracks/lofi.mp3',
      loop: true,
      weight: 0.8,
    });
    assert.equal(fgEl.src, '/api/plugins/jukebox/assets/tracks/lofi.mp3');

    // Clearing one plugin falls back to the remaining plugin; clearing all restores BGM to 100%.
    controller.clearPluginTracks('jukebox');
    assert.equal(fgEl.src, '/api/plugins/radio/assets/stream.ogg');

    controller.clearPluginTracks('radio');
    assert.equal(fgEl.paused, true);
    assert.equal(fgEl.src, '');
    assert.equal(controller.getSnapshot().foregroundUrl, null);
    assert.equal(controller.getSnapshot().foregroundWeight, 0);
    approxEqual(bgmEl.volume, 0.4);

    controller.dispose();
    mixer.dispose();
  });

  test('combines music duck requests across BGM and foreground tracks and releases them with each scope', () => {
    const mixer = new AudioMixer({ storage: null, createAudioContext: () => undefined });
    mixer.setMasterVolume(1);
    mixer.setMusicVolume(0.8);
    const music = new MusicController(mixer, { targetDocument: null, rampMs: 0 });
    music.setMapBgm('/map.mp3');
    const interaction = scopePluginAudio(music.pluginControls('jukebox', 'interaction'), () => true);
    const map = scopePluginAudio(music.pluginControls('jukebox', 'map'), () => true);
    map.controls.setMusicTrack?.('main', { url: '/foreground.mp3', weight: 0.25 });
    interaction.controls.setMusicTrack?.('main', { url: '/tool.mp3', weight: 0.1 });

    // Before ducking: BGM = 0.8 * 0.75 = 0.6, foreground = 0.8 * 0.25 = 0.2.
    approxEqual(music.getSnapshot().bgmGain, 0.6);
    approxEqual(music.getSnapshot().foregroundGain, 0.2);

    const unduck = map.controls.duckMusic(0.5);
    interaction.controls.duckMusic(0.2);
    // Min duck weight is 0.2 -> both BGM (0.6 * 0.2 = 0.12) and foreground (0.2 * 0.2 = 0.04) are ducked.
    approxEqual(music.getSnapshot().bgmGain, 0.12);
    approxEqual(music.getSnapshot().foregroundGain, 0.04);

    // duckMusic(0) silences both map BGM and foreground room music cleanly.
    const unduckMute = map.controls.duckMusic(0);
    approxEqual(music.getSnapshot().bgmGain, 0);
    approxEqual(music.getSnapshot().foregroundGain, 0);
    unduckMute();
    approxEqual(music.getSnapshot().bgmGain, 0.12);
    approxEqual(music.getSnapshot().foregroundGain, 0.04);

    interaction.release();
    approxEqual(music.getSnapshot().bgmGain, 0.3);
    approxEqual(music.getSnapshot().foregroundGain, 0.1);
    assert.equal(music.getSnapshot().foregroundUrl, '/foreground.mp3');
    unduck();
    unduck();
    approxEqual(music.getSnapshot().bgmGain, 0.6);
    approxEqual(music.getSnapshot().foregroundGain, 0.2);
    map.release();
    approxEqual(music.getSnapshot().bgmGain, 0.8);
    approxEqual(music.getSnapshot().foregroundGain, 0);

    music.dispose();
    mixer.dispose();
  });

  test('retries autoplay-blocked playback on next user gesture and cleans up on dispose', async () => {
    const doc = new FakeDocument();
    const elements: FakeAudioElement[] = [];
    const mixer = new AudioMixer({ targetDocument: doc, storage: null, createAudioContext: () => undefined });
    const controller = new MusicController(mixer, {
      targetDocument: doc,
      rampMs: 0,
      createAudioElement: () => {
        const el = new FakeAudioElement();
        el.rejectNextPlay = true;
        elements.push(el);
        return el;
      },
    });

    controller.setMapBgm('/api/maps/lobby/bgm', 1);
    const bgmEl = elements[0]!;
    assert.equal(bgmEl.playCalls, 1);
    // Allow rejection microtask to settle and mark pending retry.
    await Promise.resolve();
    assert.equal(bgmEl.paused, true);

    // Next user gesture retries playback automatically.
    doc.dispatchEvent(new Event('pointerdown'));
    await Promise.resolve();
    assert.equal(bgmEl.playCalls, 2);
    assert.equal(bgmEl.paused, false);

    // Foreground autoplay block also retries on keydown gesture.
    controller.pluginControls('jukebox', 'map').setMusicTrack?.('jukebox', {
      url: '/api/plugins/jukebox/assets/tracks/a.mp3',
      loop: true,
      weight: 0.9,
    });
    const fgEl = elements[1]!;
    assert.equal(fgEl.playCalls, 1);
    await Promise.resolve();
    assert.equal(fgEl.paused, true);

    doc.dispatchEvent(new Event('keydown'));
    await Promise.resolve();
    assert.equal(fgEl.playCalls, 2);
    assert.equal(fgEl.paused, false);

    // Dispose stops both elements and removes gesture listeners.
    controller.dispose();
    controller.dispose();
    assert.equal(bgmEl.paused, true);
    assert.equal(fgEl.paused, true);
    assert.equal(bgmEl.src, '');
    assert.equal(fgEl.src, '');

    const playCallsBefore = bgmEl.playCalls + fgEl.playCalls;
    doc.dispatchEvent(new Event('pointerdown'));
    doc.dispatchEvent(new Event('keydown'));
    assert.equal(bgmEl.playCalls + fgEl.playCalls, playCallsBefore);

    mixer.dispose();
  });
});

describe('plugins/jukebox/client.ts mountMap', () => {
  interface TestMapHarness {
    readonly ctx: ClientPluginMapContext;
    readonly trackCalls: Array<ClientPluginMusicTrack | null>;
    getFetchCount(): number;
    getRetryCount(): number;
    setNextMapState(data: unknown): void;
    emitPlayer(state: ClientPluginPlayerState): void;
    emitEvent(event: PluginEventMessage): void;
    emitMusicStatus(status: ClientPluginMusicStatus): void;
  }

  function makeState(overrides: {
    track?: { id: string; title: string; url: string; durationMs: number } | null;
    playing?: boolean;
    mode?: 'shuffle' | 'loop';
    loop?: boolean;
    playbackId?: string | null;
    startedAt?: number;
    requestedBy?: string;
    source?: 'manual' | 'auto' | 'none';
    collection?: string;
    trackCount?: number;
  }) {
    const track = overrides.track ?? null;
    const playing = overrides.playing ?? track !== null;
    const mode = overrides.mode ?? (overrides.loop ? 'loop' : 'shuffle');
    const trackCount = overrides.trackCount ?? (track ? 2 : 0);
    return {
      collection: overrides.collection ?? 'default',
      trackCount,
      playing,
      mode,
      loop: overrides.loop ?? (mode === 'loop' || trackCount <= 1),
      track: playing ? track : null,
      playbackId: playing ? (overrides.playbackId ?? 'pb-1') : null,
      startedAt: playing ? (overrides.startedAt ?? 1000) : 0,
      requestedBy: playing ? (overrides.requestedBy ?? 'DJ') : '',
      source: playing ? (overrides.source ?? 'manual') : 'none',
      updatedAt: 1000,
    };
  }

  function createHarness(options: {
    zones: Zone[];
    zoneAreas?: Record<string, string>;
    tileSize?: number;
    initialMapState: unknown;
    serverNow?: () => number;
  }): TestMapHarness {
    const tileSize = options.tileSize ?? 16;
    const zoneAreas = options.zoneAreas ?? {};
    const trackCalls: Array<ClientPluginMusicTrack | null> = [];
    const playerListeners = new Set<(state: ClientPluginPlayerState) => void>();
    const eventListeners = new Set<(event: PluginEventMessage) => void>();
    const statusListeners = new Set<(status: ClientPluginMusicStatus) => void>();
    let fetchCount = 0;
    let retryCount = 0;
    let mapStateData = options.initialMapState;

    const ctx: ClientPluginMapContext = {
      pluginId: 'jukebox',
      mapId: 'lobby',
      signal: new AbortController().signal,
      tileSize,
      zones: options.zones,
      zonePrivateAreaId: zoneId => zoneAreas[zoneId] ?? '',
      assetUrl: relativePath => `/api/plugins/jukebox/assets/${relativePath}`,
      serverNow: options.serverNow ?? (() => 10_000),
      fetchMapState: async () => {
        fetchCount++;
        return { ok: true, mapId: 'lobby', data: mapStateData };
      },
      onEvent: listener => {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
      onPlayerState: listener => {
        playerListeners.add(listener);
        return () => playerListeners.delete(listener);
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
          statusListeners.add(listener);
          return () => statusListeners.delete(listener);
        },
        retryPlayback() {
          retryCount++;
        },
      },
    };

    return {
      ctx,
      trackCalls,
      getFetchCount: () => fetchCount,
      getRetryCount: () => retryCount,
      setNextMapState(data) {
        mapStateData = data;
      },
      emitPlayer(state) {
        for (const listener of [...playerListeners]) listener(state);
      },
      emitEvent(event) {
        for (const listener of [...eventListeners]) listener(event);
      },
      emitMusicStatus(status) {
        for (const listener of [...statusListeners]) listener(status);
      },
    };
  }

  test('computes cosine spatial rolloff inside zone, at half radius, and outside radius with sync metadata', async () => {
    const zone = makeZone({
      id: 'deck',
      x: 100,
      y: 100,
      width: 32,
      height: 32,
      properties: { radiusTiles: 10 },
    });
    const harness = createHarness({
      zones: [zone],
      tileSize: 16,
      initialMapState: {
        zones: [{
          zoneId: 'deck',
          resourceId: 'deck',
          revision: 1,
          state: makeState({
            track: { id: 't1', title: 'Sunny', url: '/api/world/jukebox/default/sunny.mp3?v=1', durationMs: 120_000 },
            loop: true,
            playbackId: 'pb-sunny',
            startedAt: 5000,
          }),
        }],
      },
    });

    const cleanup = jukeboxClient.mountMap?.(harness.ctx);
    assert.equal(typeof cleanup, 'function');
    await Promise.resolve();

    // Inside zone -> weight 1 with full sync metadata.
    harness.emitPlayer({ x: 116, y: 116, privateAreaId: '' });
    assert.deepEqual(harness.trackCalls.at(-1), {
      url: '/api/world/jukebox/default/sunny.mp3?v=1',
      loop: true,
      weight: 1,
      playbackId: 'pb-sunny',
      startedAt: 5000,
      durationMs: 120_000,
    });

    // Half radius (5 tiles = 80px from right edge x=132 -> x=212) -> cos(pi/2)=0 => weight 0.5.
    harness.emitPlayer({ x: 212, y: 116, privateAreaId: '' });
    const mid = harness.trackCalls.at(-1);
    assert.ok(mid);
    assert.equal(mid.url, '/api/world/jukebox/default/sunny.mp3?v=1');
    assert.equal(mid.playbackId, 'pb-sunny');
    assert.equal(mid.startedAt, 5000);
    assert.equal(mid.durationMs, 120_000);
    approxEqual(mid.weight, 0.5);

    // Outside radius (10 tiles = 160px from right edge x=132 -> x=292) -> null.
    harness.emitPlayer({ x: 292, y: 116, privateAreaId: '' });
    assert.equal(harness.trackCalls.at(-1), null);

    // Cleanup explicitly clears foreground track.
    cleanup?.();
    assert.equal(harness.trackCalls.at(-1), null);
  });

  test('radiusTiles = 0 plays strictly inside the zone and mutes immediately outside', async () => {
    const zone = makeZone({
      id: 'booth',
      x: 0,
      y: 0,
      width: 32,
      height: 32,
      properties: { radiusTiles: 0 },
    });
    const harness = createHarness({
      zones: [zone],
      tileSize: 16,
      initialMapState: {
        zones: [{
          zoneId: 'booth',
          resourceId: 'booth',
          revision: 1,
          state: makeState({
            track: { id: 't1', title: 'Focus', url: '/api/world/jukebox/default/focus.ogg?v=1', durationMs: 60_000 },
            loop: false,
            mode: 'shuffle',
            playbackId: 'pb-focus',
            startedAt: 2000,
          }),
        }],
      },
    });

    const cleanup = jukeboxClient.mountMap?.(harness.ctx);
    await Promise.resolve();

    harness.emitPlayer({ x: 16, y: 16, privateAreaId: '' });
    assert.deepEqual(harness.trackCalls.at(-1), {
      url: '/api/world/jukebox/default/focus.ogg?v=1',
      loop: false,
      weight: 1,
      playbackId: 'pb-focus',
      startedAt: 2000,
      durationMs: 60_000,
    });

    harness.emitPlayer({ x: 33, y: 16, privateAreaId: '' });
    assert.equal(harness.trackCalls.at(-1), null);

    cleanup?.();
  });

  test('enforces private-area acoustic isolation and re-fetches mapState when entering a private room', async () => {
    const publicZone = makeZone({
      id: 'public-deck',
      x: 100,
      y: 100,
      width: 32,
      height: 32,
      properties: { radiusTiles: 20 },
    });
    const privateZone = makeZone({
      id: 'private-deck',
      x: 160,
      y: 100,
      width: 32,
      height: 32,
      properties: { radiusTiles: 20 },
    });

    const pubTrack = { id: 'pub', title: 'Public Song', url: '/api/world/jukebox/default/pub.mp3?v=1', durationMs: 90_000 };
    const privTrack = { id: 'priv', title: 'Private Song', url: '/api/world/jukebox/default/priv.mp3?v=1', durationMs: 80_000 };
    const harness = createHarness({
      zones: [publicZone, privateZone],
      zoneAreas: { 'public-deck': '', 'private-deck': 'room-a' },
      tileSize: 16,
      initialMapState: {
        zones: [{
          zoneId: 'public-deck',
          resourceId: 'public-deck',
          revision: 1,
          state: makeState({ track: pubTrack, loop: true, playbackId: 'pb-pub', startedAt: 1000 }),
        }],
      },
    });

    const cleanup = jukeboxClient.mountMap?.(harness.ctx);
    await Promise.resolve();
    assert.equal(harness.getFetchCount(), 1);

    // Standing in public area hears public jukebox.
    harness.emitPlayer({ x: 116, y: 116, privateAreaId: '' });
    assert.equal(harness.trackCalls.at(-1)?.url, pubTrack.url);

    // Prepare server mapState for when the player steps into private room-a.
    harness.setNextMapState({
      zones: [
        {
          zoneId: 'public-deck',
          resourceId: 'public-deck',
          revision: 1,
          state: makeState({ track: pubTrack, loop: true, playbackId: 'pb-pub', startedAt: 1000 }),
        },
        {
          zoneId: 'private-deck',
          resourceId: 'private-deck',
          revision: 2,
          state: makeState({ track: privTrack, loop: false, mode: 'shuffle', playbackId: 'pb-priv', startedAt: 2000, requestedBy: 'Host' }),
        },
      ],
    });

    // Entering room-a immediately mutes the public jukebox and triggers a mapState fetch for room-a!
    harness.emitPlayer({ x: 176, y: 116, privateAreaId: 'room-a' });
    assert.equal(harness.trackCalls.at(-1), null);
    assert.equal(harness.getFetchCount(), 2);

    // Once mapState resolves, the private-room jukebox starts playing at weight 1.
    await Promise.resolve();
    assert.deepEqual(harness.trackCalls.at(-1), {
      url: privTrack.url,
      loop: false,
      weight: 1,
      playbackId: 'pb-priv',
      startedAt: 2000,
      durationMs: 80_000,
    });

    // Stepping into a different private room mutes BOTH the public and room-a jukeboxes.
    harness.setNextMapState({
      zones: [{
        zoneId: 'public-deck',
        resourceId: 'public-deck',
        revision: 1,
        state: makeState({ track: pubTrack, loop: true, playbackId: 'pb-pub', startedAt: 1000 }),
      }],
    });
    harness.emitPlayer({ x: 176, y: 116, privateAreaId: 'room-b' });
    assert.equal(harness.trackCalls.at(-1), null);
    assert.equal(harness.getFetchCount(), 3);
    await Promise.resolve();
    assert.equal(harness.trackCalls.at(-1), null);

    cleanup?.();
  });

  test('picks the loudest playing jukebox among multiple zones and updates on live jukebox:state events', async () => {
    const west = makeZone({
      id: 'west',
      x: 0,
      y: 0,
      width: 32,
      height: 32,
      properties: { radiusTiles: 10 },
    });
    const east = makeZone({
      id: 'east',
      x: 128,
      y: 0,
      width: 32,
      height: 32,
      properties: { radiusTiles: 10 },
    });
    const westTrack = { id: 'w', title: 'West', url: '/api/world/jukebox/default/west.mp3?v=1', durationMs: 60_000 };
    const eastTrack = { id: 'e', title: 'East', url: '/api/world/jukebox/default/east.mp3?v=1', durationMs: 70_000 };
    const harness = createHarness({
      zones: [west, east],
      tileSize: 16,
      initialMapState: {
        zones: [
          { zoneId: 'west', resourceId: 'west', revision: 1, state: makeState({ track: westTrack, loop: true, playbackId: 'pb-w', startedAt: 1000 }) },
          { zoneId: 'east', resourceId: 'east', revision: 1, state: makeState({ track: eastTrack, loop: true, playbackId: 'pb-e', startedAt: 1000 }) },
        ],
      },
    });

    const cleanup = jukeboxClient.mountMap?.(harness.ctx);
    await Promise.resolve();

    // Closer to west (dist 16px vs 80px) -> west wins.
    harness.emitPlayer({ x: 48, y: 16, privateAreaId: '' });
    assert.equal(harness.trackCalls.at(-1)?.url, westTrack.url);

    // Closer to east (dist 16px vs 80px) -> east wins.
    harness.emitPlayer({ x: 112, y: 16, privateAreaId: '' });
    assert.equal(harness.trackCalls.at(-1)?.url, eastTrack.url);

    // Stopping east via live event falls back seamlessly to west.
    harness.emitEvent({
      pluginId: 'jukebox',
      mapId: 'lobby',
      zoneId: 'east',
      resourceId: 'east',
      revision: 2,
      event: 'jukebox:state',
      payload: {
        state: makeState({ track: null, playing: false, loop: true }),
      },
    });
    assert.equal(harness.trackCalls.at(-1)?.url, westTrack.url);

    cleanup?.();
  });

  test('integrates cleanly with PluginMapHost and MusicController end-to-end', async () => {
    const doc = new FakeDocument();
    const elements: FakeAudioElement[] = [];
    const mixer = new AudioMixer({ targetDocument: doc, storage: null, createAudioContext: () => undefined });
    mixer.setMasterVolume(1);
    mixer.setMusicVolume(1);
    const musicController = new MusicController(mixer, {
      targetDocument: doc,
      rampMs: 0,
      createAudioElement: () => {
        const el = new FakeAudioElement();
        elements.push(el);
        return el;
      },
    });

    const eventHandlers = new Set<(event: PluginEventMessage) => void>();
    let requests = 0;
    const room: PluginMapHostRoom = {
      connection: { isOpen: true },
      onMessage(_type, callback) {
        eventHandlers.add(callback);
        return () => eventHandlers.delete(callback);
      },
      async request(_type, req: PluginRequest): Promise<PluginResponse> {
        requests++;
        assert.equal(req.op, 'mapState');
        return {
          ok: true,
          mapId: 'lobby',
          data: {
            zones: [{
              zoneId: 'deck',
              resourceId: 'deck',
              revision: 1,
              state: makeState({
                track: { id: 'theme', title: 'Club', url: '/api/world/jukebox/default/club.mp3?v=1', durationMs: 90_000 },
                loop: true,
                playbackId: 'pb-club',
                startedAt: 1000,
              }),
            }],
          },
        };
      },
    };

    const host = new PluginMapHost({
      room,
      plugins: [{
        descriptor: {
          id: 'jukebox',
          name: '点唱机',
          version: '2.0.0',
          apiVersion: 2,
          author: 'Test',
          label: '点唱机',
          load: 'map',
          server: true,
          zoneKinds: ['jukebox'],
        },
        assetUrl: relativePath => `/api/plugins/jukebox/assets/${relativePath}`,
        loadModule: async () => jukeboxClient,
      }],
      musicController,
    });

    const entry: RegisteredMap = {
      id: 'lobby',
      url: '/api/maps/lobby',
      defaultSpawn: 'default',
      bgmUrl: '/api/maps/lobby/bgm',
      bgmVolume: 0.6,
      world: {
        width: 640,
        height: 480,
        tileSize: 16,
        spawns: { default: { x: 32, y: 32 } },
        collisions: [],
        zones: [
          makeZone({ id: 'deck', x: 100, y: 100, width: 32, height: 32, properties: { radiusTiles: 10 } }),
        ],
        actions: [],
        selectors: [],
        variantTargets: [],
      },
    };

    const flushMicrotasks = () => new Promise<void>(resolve => setImmediate(resolve));

    musicController.setMapBgm(entry.bgmUrl ?? null, entry.bgmVolume ?? 1);
    host.enterMap(entry);
    await flushMicrotasks();
    assert.equal(requests, 1);

    host.syncPlayerState(116, 116, '');
    approxEqual(musicController.getSnapshot().bgmGain, 0);
    approxEqual(musicController.getSnapshot().foregroundGain, 1);

    // Disconnect immediately clears plugin foreground audio and restores BGM gain.
    host.setConnected(false);
    assert.equal(musicController.getSnapshot().foregroundUrl, null);
    approxEqual(musicController.getSnapshot().bgmGain, 0.6);

    // Reconnect re-fetches mapState and restores foreground playback at the saved position.
    host.setConnected(true);
    await flushMicrotasks();
    assert.equal(requests, 2);
    approxEqual(musicController.getSnapshot().foregroundGain, 1);
    approxEqual(musicController.getSnapshot().bgmGain, 0);

    host.dispose();
    assert.equal(musicController.getSnapshot().foregroundUrl, null);
    musicController.dispose();
    mixer.dispose();
  });

  test('MusicController re-emits blocked status on track switch and retry, and scopePluginAudio cleans up synchronous release', async () => {
    const doc = new FakeDocument();
    const mixer = new AudioMixer({ targetDocument: doc, storage: null, createAudioContext: () => undefined });
    const elements: FakeAudioElement[] = [];
    const controller = new MusicController(mixer, {
      targetDocument: doc,
      rampMs: 0,
      createAudioElement: () => {
        const el = new FakeAudioElement();
        el.rejectNextPlay = true;
        elements.push(el);
        return el;
      },
    });
    const statuses: ClientPluginMusicStatus[] = [];
    const unsub = controller.onPluginMusicStatus('jukebox', status => {
      statuses.push(status);
    });

    // Track A blocked -> emits 'blocked'.
    controller.setPluginTrack('jukebox', 'map:deck', {
      url: '/api/jukebox/default/a',
      playbackId: 'pb-a',
      loop: false,
      weight: 1,
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(statuses.at(-1), 'blocked');

    // Retry Track A still blocked -> must emit 'blocked' again rather than suppressing it.
    elements[0]!.rejectNextPlay = true;
    const countBeforeRetry = statuses.length;
    controller.retryPluginPlayback('jukebox');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(statuses.length, countBeforeRetry + 1);
    assert.equal(statuses.at(-1), 'blocked');

    // Switch to Track B which is also blocked -> must emit 'blocked' again.
    elements[0]!.rejectNextPlay = true;
    const countBeforeSwitch = statuses.length;
    controller.setPluginTrack('jukebox', 'map:deck', {
      url: '/api/jukebox/default/b',
      playbackId: 'pb-b',
      loop: false,
      weight: 1,
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(statuses.length, countBeforeSwitch + 1);
    assert.equal(statuses.at(-1), 'blocked');

    unsub();

    // Synchronous release inside onMusicStatus initial callback must unsubscribe cleanly.
    let unsubscribed = false;
    let live = true;
    const scoped = scopePluginAudio(
      {
        playSfx() {},
        isSfxAudible: () => true,
        duckMusic: () => () => {},
        onMusicStatus: listener => {
          listener('blocked');
          return () => { unsubscribed = true; };
        },
      },
      () => live,
    );
    scoped.controls.onMusicStatus?.(() => {
      live = false;
      scoped.release();
    });
    assert.equal(unsubscribed, true);

    controller.dispose();
    mixer.dispose();
  });
});
