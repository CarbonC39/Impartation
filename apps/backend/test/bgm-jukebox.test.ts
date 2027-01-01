import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { matchMaker } from '@colyseus/core';
import { Client, type Room } from '@colyseus/sdk';
import '@colyseus/testing';
import {
  pluginRequestSchema, worldRegistryResponseSchema,
  type PluginEventMessage, type PluginRequest,
} from '@impartation/shared';
import { createTestMap, createTestVisual, visualObjectProperty } from '../../../packages/shared/test-fixtures/world.js';
import { configSchema, loadConfig } from '../src/config-schema.js';
import { openDatabase } from '../src/database.js';
import { createPluginKvStore } from '../src/plugins/kv.js';
import type { SpaceRoom } from '../src/rooms/SpaceRoom.js';
import { loadWorldRegistry } from '../src/world-loader.js';
import { formatWorldCliUsage, runWorldCli } from '../src/world-cli.js';
import jukebox, { type JukeboxCatalogPage, type JukeboxPlaybackState } from '../../../plugins/jukebox/server.js';

const tiles = fileURLToPath(new URL('../../../assets/maps/tiles.png', import.meta.url));
const origin = 'http://localhost:5173';

function createMinimalWav(durationMs: number, sampleRate = 8000): Buffer {
  const dataSize = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate, 28); // byte rate (8-bit mono)
  buffer.writeUInt16LE(1, 32); // block align
  buffer.writeUInt16LE(8, 34); // bits per sample
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);
  buffer.fill(0x80, 44);
  return buffer;
}

function scratch(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'impartation-audio-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeRegistry(world: string, bgm?: string, bgmVolume?: number) {
  const path = join(world, 'registry.json');
  writeFileSync(path, JSON.stringify({
    emotes: { includeDefault: false },
    maps: [
      { id: 'lobby', file: 'maps/lobby.tmj', defaultSpawn: 'default', bgm, bgmVolume },
      { id: 'studio', file: 'maps/studio.tmj', defaultSpawn: 'default' },
    ],
    spaces: [{ id: 'main', name: 'Main', cover: '/cover.png', initialMap: 'lobby', maps: ['lobby', 'studio'] }],
  }));
  return path;
}

function writeMaps(world: string, withJukebox = false) {
  const dir = join(world, 'maps');
  mkdirSync(dir);
  copyFileSync(tiles, join(dir, 'tiles.png'));
  const lobby = createTestMap();
  if (withJukebox) {
    const resource = (value: string) => ({ name: 'resourceId', type: 'string' as const, value });
    lobby.layers[3].objects.push(
      { id: 20, name: 'public-deck', class: 'jukebox', x: 80, y: 400, width: 32, height: 32,
        properties: [resource('public'), { name: 'radiusTiles', type: 'float', value: 12 }, visualObjectProperty(120)] },
      { id: 21, name: 'private-deck', class: 'jukebox', x: 240, y: 400, width: 28, height: 32,
        properties: [resource('private'), visualObjectProperty(121)] },
      { id: 22, name: 'private-a', class: 'privateArea', x: 240, y: 380, width: 96, height: 80 },
      { id: 23, name: 'private-b', class: 'privateArea', x: 400, y: 400, width: 64, height: 64 },
      { id: 24, name: 'studio-door', class: 'Portal', x: 680, y: 400, width: 64, height: 64,
        properties: [
          { name: 'targetMap', type: 'string', value: 'studio' },
          { name: 'targetSpawn', type: 'string', value: 'default' },
        ] },
    );
    lobby.layers[4].objects.push(createTestVisual(120, { x: 96, y: 416 }), createTestVisual(121, { x: 244, y: 416 }));
  }
  writeFileSync(join(dir, 'lobby.tmj'), JSON.stringify(lobby));
  writeFileSync(join(dir, 'studio.tmj'), JSON.stringify(createTestMap()));
}

test('map BGM is resolved against the world root and counted by validate:world', async t => {
  const world = scratch(t);
  writeMaps(world);
  mkdirSync(join(world, '.audio'));
  const file = join(world, '.audio', 'theme.ogg');
  writeFileSync(file, Buffer.from('OggS'));
  const registry = writeRegistry(world, '.audio/theme.ogg', 0);

  const loaded = loadWorldRegistry(registry);
  assert.deepEqual([...loaded.bgms], [['lobby', file]]);
  const [lobby, studio] = worldRegistryResponseSchema.parse(loaded.registry).maps;
  assert.equal(lobby.bgmUrl, '/api/maps/lobby/bgm');
  assert.equal(lobby.bgmVolume, 0);
  assert.equal(studio.bgmUrl, undefined);
  assert.equal(studio.bgmVolume, undefined);
  assert.equal('bgm' in lobby, false);
  assert.equal(loadWorldRegistry(writeRegistry(world, '.audio/theme.ogg')).registry.maps[0].bgmVolume, undefined);
  const result = await runWorldCli(['--world', world], {});
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /Assets: 2 map asset\(s\), 0 cover\(s\), 1 bgm track\(s\) \(3 total\)/);
  assert.throws(() => loadWorldRegistry(writeRegistry(world, '.audio/theme.ogg', 1.01)), /bgmVolume/);
});

test('map BGM rejects symlinks escaping the world and disallowed file extensions', t => {
  const root = scratch(t);
  const world = join(root, 'world');
  mkdirSync(world);
  writeMaps(world);
  const outside = join(root, 'outside.mp3');
  writeFileSync(outside, Buffer.from('ID3'));
  symlinkSync(outside, join(world, 'escape.mp3'));
  assert.throws(() => loadWorldRegistry(writeRegistry(world, 'escape.mp3')), /map BGM.*outside world root/);

  writeFileSync(join(world, 'theme.txt'), 'audio fixture');
  assert.throws(() => loadWorldRegistry(writeRegistry(world, 'theme.txt')), /map BGM.*disallowed file extension/);
  symlinkSync('theme.txt', join(world, 'wrong-type.ogg'));
  assert.throws(() => loadWorldRegistry(writeRegistry(world, 'wrong-type.ogg')), /map BGM.*disallowed file extension/);
});

const removedEnv = {
  MAP_REGISTRY_PATH: '/missing/registry.json',
  EXTERNAL_TOOLS: '{',
  VOICE_CONNECT_RADIUS: 'invalid',
  VOICE_DISCONNECT_RADIUS: 'invalid',
};

test('legacy environment values are ignored by config and world validation', async t => {
  const world = scratch(t);
  writeMaps(world);
  writeRegistry(world);
  assert.deepEqual(loadConfig(removedEnv), loadConfig({}));
  const loaded = loadConfig({ ...removedEnv, WORLD_DIR: world, VOICE_CONNECT_RADIUS_TILES: '12', VOICE_DISCONNECT_RADIUS_TILES: '18' });
  assert.equal(loaded.config.WORLD_ROOT, world);
  assert.equal(loaded.voiceConfig.connectRadius, 192);
  assert.equal(loaded.voiceConfig.disconnectRadius, 288);
  const result = await runWorldCli([], { ...removedEnv, WORLD_DIR: world });
  assert.equal(result.exitCode, 0, result.stderr);
  for (const key of Object.keys(removedEnv)) {
    assert.equal(Object.hasOwn(configSchema.shape, key), false, key);
    assert.equal(formatWorldCliUsage().includes(key), false, key);
  }
});

test('only mapState requests may omit the zone ID', () => {
  const request = { pluginId: 'jukebox', command: 'play' };
  assert.ok(pluginRequestSchema.safeParse({ ...request, op: 'mapState' }).success);
  for (const op of ['open', 'command', 'close', 'resync']) {
    assert.equal(pluginRequestSchema.safeParse({ ...request, op }).success, false, op);
  }
});

test('jukebox validates radius and collection and keeps playback state in memory', async t => {
  const zone = { id: 'deck', kind: 'jukebox', resourceId: 'desk', x: 0, y: 0, width: 16, height: 16, properties: {} };
  for (const radiusTiles of [undefined, 0, 16.5, 64]) {
    assert.doesNotThrow(() => jukebox.validateZone({ ...zone, properties: { radiusTiles } }));
  }
  for (const radiusTiles of [null, '12', -1, 65, NaN, Infinity]) {
    assert.throws(() => jukebox.validateZone({ ...zone, properties: { radiusTiles } }), /radiusTiles/);
  }
  for (const collection of [undefined, 'default', 'cafe', 'lofi_01']) {
    assert.doesNotThrow(() => jukebox.validateZone({ ...zone, properties: { collection } }));
  }
  for (const collection of [null, 123, '', '  ', '.', '..', '.hidden', '../escape', 'a/b', 'a\\b']) {
    assert.throws(() => jukebox.validateZone({ ...zone, properties: { collection } }), /collection/);
  }

  const database = openDatabase(':memory:');
  t.after(() => database.close());
  const scope = { spaceId: 'main', pluginId: 'jukebox' };
  const kv = createPluginKvStore(database, scope);
  const controller = new AbortController();
  t.after(() => controller.abort());
  let rev = 0;
  const init = {
    ...scope,
    signal: controller.signal,
    kv,
    setTimeout: () => ({ clear() {} }),
    setInterval: () => ({ clear() {} }),
    publishResource: () => ++rev,
  };
  const instance = jukebox.create({ ...init, config: { collections: {} } });
  const ctx = {
    ...scope, signal: controller.signal, kv, mapId: 'lobby', zone, resourceId: zone.resourceId,
    actor: { sessionId: 'session', userId: 'user', name: 'DJ', role: 'member' as const, mapId: 'lobby', privateAreaId: '' },
    participants: () => [], assertStillValid: async () => true, broadcast() {}, nextRevision: () => ++rev,
  };
  assert.deepEqual(await instance.onOpen?.(ctx), {
    revision: 0,
    data: {
      state: {
        collection: 'default',
        trackCount: 0,
        playing: false,
        mode: 'shuffle',
        loop: true,
        track: null,
        playbackId: null,
        startedAt: 0,
        requestedBy: '',
        source: 'none',
        updatedAt: 0,
      },
      page: { offset: 0, limit: 20, total: 0, hasMore: false, items: [] },
    },
  });
  assert.deepEqual(await instance.onCommand?.(ctx, 'play', undefined), {
    ok: false, code: 'NO_TRACKS', message: '曲库里还没有可播放的音乐',
  });
  assert.equal(kv.get(ctx.resourceId, 'state'), undefined);
});

describe('BGM and official jukebox through the backend', { timeout: 30_000 }, () => {
  type Backend = typeof import('../src/app.config.js').server;
  type TestRoom = Room<SpaceRoom>;
  let world: string;
  let endpoint: string;
  let server: Backend | undefined;
  let database: typeof import('../src/db.js').db | undefined;
  const rooms: TestRoom[] = [];

  before(async () => {
    world = mkdtempSync(join(tmpdir(), 'impartation-live-audio-'));
    writeMaps(world, true);
    mkdirSync(join(world, '.audio'));
    writeFileSync(join(world, '.audio', 'theme.wav'), createMinimalWav(1000));
    writeRegistry(world, '.audio/theme.wav', 0.4);

    const jukeboxLibrary = join(world, 'audio', 'jukebox', 'default');
    mkdirSync(jukeboxLibrary, { recursive: true });
    writeFileSync(join(jukeboxLibrary, '01-first.wav'), createMinimalWav(2000));
    writeFileSync(join(jukeboxLibrary, '02-second.wav'), createMinimalWav(3000));
    writeFileSync(join(jukeboxLibrary, '.hidden.wav'), createMinimalWav(1000));
    writeFileSync(join(jukeboxLibrary, 'corrupt.mp3'), Buffer.from('not-an-audio-file'));

    Object.assign(process.env, removedEnv, {
      WORLD_DIR: world, DATABASE_PATH: join(world, 'world.sqlite'),
    });
    delete process.env.ENABLED_PLUGINS;
    ({ server } = await import('../src/app.config.js'));
    ({ db: database } = await import('../src/db.js'));
    await server.listen(0, '127.0.0.1');
    const address = server.transport.server?.address();
    assert.ok(address && typeof address === 'object');
    endpoint = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    try {
      await Promise.all(rooms.filter(room => room.connection.isOpen).map(room => room.leave()));
      await server?.gracefullyShutdown(false);
    } finally {
      database?.close();
      rmSync(world, { recursive: true, force: true });
    }
  });

  async function joinRoom(displayName: string) {
    const response = await fetch(`${endpoint}/api/register`, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: `dj_${randomUUID().slice(0, 8)}`, password: 'password1234', displayName }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    const room = await new Client<Backend>(endpoint, { headers: { Cookie: cookie } })
      .joinOrCreate('space', { spaceId: 'main', name: displayName });
    room.onMessage('presence', () => {});
    await room.waitForInitialState();
    rooms.push(room);
    return room;
  }

  function localRoom(room: TestRoom): SpaceRoom {
    const local = matchMaker.getLocalRoomById(room.roomId) as SpaceRoom | undefined;
    assert.ok(local);
    return local;
  }

  function place(room: TestRoom, x: number, y: number) {
    const local = localRoom(room);
    const player = local.state.players.get(room.sessionId);
    assert.ok(player);
    Object.assign(player, { x, y });
    local['interactions'].access.syncPlayer(room.sessionId, player);
  }

  function eventsFor(room: TestRoom) {
    const events: PluginEventMessage[] = [];
    room.onMessage('plugin:event', event => events.push(event));
    return events;
  }

  function send(room: TestRoom, op: PluginRequest['op'], options: Partial<PluginRequest> = {}) {
    return room.request('plugin:request', { pluginId: 'jukebox', op, ...options });
  }

  test('serves registry BGM while ignoring legacy tool config', async () => {
    const registry = worldRegistryResponseSchema.parse(await (await fetch(`${endpoint}/api/world`)).json());
    const [lobby] = registry.maps;
    assert.equal(lobby.bgmUrl, '/api/maps/lobby/bgm');
    assert.equal(lobby.bgmVolume, 0.4);
    const response = await fetch(endpoint + lobby.bgmUrl);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^audio\//);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    for (const map of ['studio', 'unknown']) {
      assert.equal((await fetch(`${endpoint}/api/maps/${map}/bgm`)).status, 404);
    }
    assert.equal((await fetch(`${endpoint}/api/tools`)).status, 404);
  });

  test('plays, switches mode, delivers lightweight map events, serves versioned audio, and resets idle after room recreation', async () => {
    const actor = await joinRoom('DJ');
    const listener = await joinRoom('Listener');
    const elsewhere = await joinRoom('Studio');
    const actorEvents = eventsFor(actor);
    const listenerEvents = eventsFor(listener);
    const elsewhereEvents = eventsFor(elsewhere);
    place(actor, 96, 416);
    place(elsewhere, 704, 416);
    assert.equal((await elsewhere.request('portal', { zoneId: 'studio-door' })).ok, true);

    const mapStateRes = await send(listener, 'mapState');
    assert.equal(mapStateRes.ok, true);
    assert.equal(mapStateRes.mapId, 'lobby');
    const mapData = mapStateRes.data as { zones: Array<{ zoneId: string; resourceId: string; state: JukeboxPlaybackState }> };
    assert.equal('tracks' in (mapStateRes.data as Record<string, unknown>), false);
    assert.equal(mapData.zones.length, 1);
    assert.equal(mapData.zones[0]!.zoneId, 'public-deck');
    assert.equal(mapData.zones[0]!.state.playing, false);
    assert.equal(mapData.zones[0]!.state.trackCount, 2);

    const zoneId = 'public-deck';
    const opened = await send(actor, 'open', { zoneId });
    assert.equal(opened.ok, true);
    assert.equal(opened.revision, 0);
    const openData = opened.data as { state: JukeboxPlaybackState; page: JukeboxCatalogPage };
    assert.equal(openData.page.total, 2);
    assert.equal(openData.page.items.length, 2);
    const [firstTrack, secondTrack] = openData.page.items;
    assert.ok(firstTrack && secondTrack);

    assert.equal((await send(listener, 'open', { zoneId })).code, 'OUT_OF_ZONE');
    assert.equal((await send(actor, 'command', { zoneId, command: 'selectTrack', payload: { trackId: 'missing' } })).code, 'UNKNOWN_TRACK');

    const selected = await send(actor, 'command', { zoneId, command: 'selectTrack', payload: { trackId: secondTrack.id } });
    assert.equal(selected.ok, true, selected.message);
    assert.equal(selected.revision, 1);
    const selectedState = (selected.data as { state: JukeboxPlaybackState }).state;
    assert.equal(selectedState.playing, true);
    assert.equal(selectedState.track?.id, secondTrack.id);
    assert.equal(selectedState.requestedBy, 'DJ');
    assert.equal(selectedState.source, 'manual');
    assert.ok(selectedState.playbackId);
    assert.ok(selectedState.startedAt > 0);
    assert.ok(selectedState.track?.url);

    // Verify served jukebox world audio URL and Range support.
    const audioRes = await fetch(endpoint + selectedState.track!.url);
    assert.equal(audioRes.status, 200);
    assert.match(audioRes.headers.get('content-type') ?? '', /^audio\//);
    assert.equal(audioRes.headers.get('x-content-type-options'), 'nosniff');
    const rangeRes = await fetch(endpoint + selectedState.track!.url, { headers: { Range: 'bytes=0-15' } });
    assert.equal(rangeRes.status, 206);
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 16);

    // Switch to loop mode preserving current track, then stop.
    const looped = await send(actor, 'command', { zoneId, command: 'setMode', payload: { mode: 'loop' } });
    assert.equal(looped.ok, true);
    assert.equal(looped.revision, 2);
    const loopedState = (looped.data as { state: JukeboxPlaybackState }).state;
    assert.equal(loopedState.mode, 'loop');
    assert.equal(loopedState.loop, true);
    assert.equal(loopedState.track?.id, secondTrack.id);

    const stopped = await send(actor, 'command', { zoneId, command: 'stop' });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.revision, 3);
    assert.equal((stopped.data as { state: JukeboxPlaybackState }).state.playing, false);

    await send(listener, 'mapState');
    assert.deepEqual(listenerEvents.map(event => event.revision), [1, 2, 3]);
    assert.deepEqual(actorEvents.map(event => event.revision), [1, 2, 3]);
    assert.equal((await send(elsewhere, 'mapState')).mapId, 'studio');
    assert.deepEqual(elsewhereEvents, []);

    // In-memory state resets to idle when room is recreated.
    await send(actor, 'command', { zoneId, command: 'selectTrack', payload: { trackId: firstTrack.id } });
    const oldId = actor.roomId;
    await localRoom(actor).disconnect();
    const restarted = await joinRoom('Restarted');
    assert.notEqual(restarted.roomId, oldId);
    place(restarted, 96, 416);
    const reopened = await send(restarted, 'open', { zoneId });
    assert.equal(reopened.ok, true);
    assert.equal((reopened.data as { state: JukeboxPlaybackState }).state.playing, false);
    assert.equal((reopened.data as { state: JukeboxPlaybackState }).state.track, null);

    await localRoom(restarted).disconnect();
  });

  test('map state and map broadcasts isolate a zone inside a private area', async () => {
    const actor = await joinRoom('Private DJ');
    const sameArea = await joinRoom('Private listener');
    const outside = await joinRoom('Public listener');
    const otherArea = await joinRoom('Other private listener');
    place(actor, 256, 416);
    place(sameArea, 304, 416);
    place(outside, 224, 416);
    place(otherArea, 432, 432);
    const visibleZones = async (room: TestRoom) => {
      const response = await send(room, 'mapState');
      assert.equal(response.ok, true);
      return (response.data as { zones: { zoneId: string }[] }).zones.map(zone => zone.zoneId);
    };
    assert.deepEqual(await visibleZones(sameArea), ['public-deck', 'private-deck']);
    assert.deepEqual(await visibleZones(outside), ['public-deck']);
    assert.deepEqual(await visibleZones(otherArea), ['public-deck']);

    eventsFor(actor);
    const eligible = eventsFor(sameArea);
    const publicEvents = eventsFor(outside);
    const otherEvents = eventsFor(otherArea);
    const result = await send(actor, 'command', { zoneId: 'private-deck', command: 'play' });
    assert.equal(result.ok, true, result.message);
    await Promise.all([visibleZones(sameArea), visibleZones(outside), visibleZones(otherArea)]);
    assert.equal(eligible.length, 1);
    assert.equal(eligible[0]!.resourceId, 'private');
    assert.equal(eligible[0]!.event, 'jukebox:state');
    assert.equal(eligible[0]!.revision, result.revision);
    assert.deepEqual(publicEvents, []);
    assert.deepEqual(otherEvents, []);
  });
});
