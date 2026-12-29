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
import jukebox from '../../../examples/plugins/jukebox/server.js';

const example = fileURLToPath(new URL('../../../examples/plugins/jukebox/', import.meta.url));
const tiles = fileURLToPath(new URL('../../../assets/maps/tiles.png', import.meta.url));
const origin = 'http://localhost:5173';
const tracks = [
  { id: 'first', title: 'First', file: 'tracks/first.m4a' },
  { id: 'second', title: 'Second', file: 'tracks/second.webm' },
];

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
      { id: 21, name: 'private-deck', class: 'jukebox', x: 220, y: 400, width: 48, height: 32,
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

test('map BGM is resolved against the world root and counted by validate:world', t => {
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
  const result = runWorldCli(['--world', world], {});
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

test('legacy environment values are ignored by config and world validation', t => {
  const world = scratch(t);
  writeMaps(world);
  writeRegistry(world);
  assert.deepEqual(loadConfig(removedEnv), loadConfig({}));
  const loaded = loadConfig({ ...removedEnv, WORLD_DIR: world, VOICE_CONNECT_RADIUS_TILES: '12', VOICE_DISCONNECT_RADIUS_TILES: '18' });
  assert.equal(loaded.config.WORLD_ROOT, world);
  assert.equal(loaded.voiceConfig.connectRadius, 192);
  assert.equal(loaded.voiceConfig.disconnectRadius, 288);
  const result = runWorldCli([], { ...removedEnv, WORLD_DIR: world });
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

test('jukebox validates radius and normalizes empty or outdated selections', async t => {
  const zone = { id: 'deck', kind: 'jukebox', resourceId: 'desk', x: 0, y: 0, width: 16, height: 16, properties: {} };
  for (const radiusTiles of [undefined, 0, 16.5, 64]) {
    assert.doesNotThrow(() => jukebox.validateZone({ ...zone, properties: { radiusTiles } }));
  }
  for (const radiusTiles of [null, '12', -1, 65, NaN, Infinity]) {
    assert.throws(() => jukebox.validateZone({ ...zone, properties: { radiusTiles } }), /radiusTiles/);
  }

  const database = openDatabase(':memory:');
  t.after(() => database.close());
  const scope = { spaceId: 'main', pluginId: 'jukebox' };
  const kv = createPluginKvStore(database, scope);
  const init = { ...scope, kv, setTimeout: () => ({ clear() {} }), setInterval: () => ({ clear() {} }) };
  const instance = jukebox.create({ ...init, config: {} });
  const ctx = {
    ...scope, kv, mapId: 'lobby', zone, resourceId: zone.resourceId,
    actor: { sessionId: 'session', userId: 'user', name: 'DJ', role: 'member' as const, mapId: 'lobby', privateAreaId: '' },
    participants: () => [], assertStillValid: async () => true, broadcast() {}, nextRevision: () => 0,
  };
  assert.deepEqual(await instance.onOpen(ctx), {
    revision: 0, data: { tracks: [], state: { trackId: null, playing: false, loop: false, updatedBy: '', updatedAt: 0 } },
  });
  assert.deepEqual(await instance.onCommand(ctx, 'play', undefined), {
    ok: false, code: 'NO_TRACKS', message: '还没有配置可播放的曲目',
  });
  assert.equal(kv.get(ctx.resourceId, 'state'), undefined);

  const oldState = { trackId: 'removed', playing: true, loop: true, updatedBy: 'DJ', updatedAt: 123 };
  const { revision } = kv.set(ctx.resourceId, 'state', oldState);
  const remaining = tracks.slice(0, 1);
  assert.deepEqual(await jukebox.create({ ...init, config: { tracks: remaining } }).onOpen(ctx), {
    revision, data: { tracks: remaining, state: { ...oldState, trackId: 'first', playing: false } },
  });
});

describe('BGM and jukebox through the backend', { timeout: 30_000 }, () => {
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
    writeFileSync(join(world, '.audio', 'theme.wav'), Buffer.from('RIFF\x04\x00\x00\x00WAVE'));
    writeRegistry(world, '.audio/theme.wav', 0.4);
    const plugin = join(world, 'plugins', 'jukebox');
    mkdirSync(join(plugin, 'assets', 'tracks'), { recursive: true });
    for (const file of ['manifest.json', 'server.ts']) copyFileSync(join(example, file), join(plugin, file));
    // The production manifest requires a client entry. Wave 1 only exercises the server.
    writeFileSync(join(plugin, 'client.ts'), 'export default {};');
    for (const track of tracks) writeFileSync(join(plugin, 'assets', track.file), Buffer.from(track.id));
    writeFileSync(join(plugin, 'config.json'), JSON.stringify({ tracks: [
      ...tracks,
      { ...tracks[0], title: 'Duplicate' },
      ...['/absolute.mp3', '../escape.ogg', 'tracks/%2e%2e/out.wav', 'tracks\\name.mp3', 'tracks/wrong.txt']
        .map((file, index) => ({ id: `invalid${index}`, title: 'Invalid', file })),
      { id: '', title: 'Invalid', file: 'tracks/first.m4a' },
      { id: 'blank-title', title: ' ', file: 'tracks/first.m4a' },
    ] }));
    Object.assign(process.env, removedEnv, {
      WORLD_DIR: world, DATABASE_PATH: join(world, 'world.sqlite'), ENABLED_PLUGINS: 'jukebox',
    });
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

  test('serves registry BGM and plugin audio while ignoring legacy tool config', async () => {
    const registry = worldRegistryResponseSchema.parse(await (await fetch(`${endpoint}/api/world`)).json());
    const [lobby] = registry.maps;
    assert.equal(lobby.bgmUrl, '/api/maps/lobby/bgm');
    assert.equal(lobby.bgmVolume, 0.4);
    const response = await fetch(endpoint + lobby.bgmUrl);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^audio\//);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await response.text(), 'RIFF\x04\x00\x00\x00WAVE');
    for (const map of ['studio', 'unknown']) {
      assert.equal((await fetch(`${endpoint}/api/maps/${map}/bgm`)).status, 404);
    }
    for (const track of tracks) {
      const asset = await fetch(`${endpoint}/api/plugins/jukebox/assets/${track.file}`);
      assert.equal(asset.status, 200);
      assert.equal(await asset.text(), track.id);
    }
    assert.deepEqual(await (await fetch(`${endpoint}/api/tools`)).json(), []);
  });

  test('plays, pauses and loops tracks, delivers events beyond the zone, and restores state after room recreation', async () => {
    const actor = await joinRoom('DJ');
    const listener = await joinRoom('Listener');
    const elsewhere = await joinRoom('Studio');
    const actorEvents = eventsFor(actor);
    const listenerEvents = eventsFor(listener);
    const elsewhereEvents = eventsFor(elsewhere);
    place(actor, 96, 416);
    place(elsewhere, 704, 416);
    assert.equal((await elsewhere.request('portal', { zoneId: 'studio-door' })).ok, true);
    const initialState = { trackId: 'first', playing: false, loop: false, updatedBy: '', updatedAt: 0 };
    assert.deepEqual(await send(listener, 'mapState'), {
      ok: true, mapId: 'lobby', data: { tracks, zones: [{ zoneId: 'public-deck', resourceId: 'public', state: initialState }] },
    });
    const zoneId = 'public-deck';
    const opened = await send(actor, 'open', { zoneId });
    assert.equal(opened.revision, 0);
    assert.deepEqual(opened.data, { tracks, state: initialState });
    assert.equal((await send(listener, 'open', { zoneId })).code, 'OUT_OF_ZONE');
    assert.equal((await send(actor, 'command', { zoneId, command: 'selectTrack', payload: { trackId: 'missing' } })).code, 'UNKNOWN_TRACK');

    const actions = [
      { command: 'selectTrack', playing: true, loop: false },
      { command: 'pause', playing: false, loop: false },
      { command: 'play', playing: true, loop: false },
      { command: 'toggleLoop', playing: true, loop: true },
    ];
    for (const [index, { command, playing, loop }] of actions.entries()) {
      const result = await send(actor, 'command', { zoneId, command, payload: { trackId: 'second' } });
      assert.equal(result.ok, true, result.message);
      assert.equal(result.revision, index + 1);
      const { state } = result.data as { state: Record<string, unknown> };
      const { updatedAt, ...playback } = state;
      assert.ok(typeof updatedAt === 'number' && updatedAt > 0);
      assert.deepEqual(playback, { trackId: 'second', playing, loop, updatedBy: 'DJ' });
      await send(listener, 'mapState');
      assert.deepEqual(listenerEvents.at(-1), {
        pluginId: 'jukebox', mapId: 'lobby', resourceId: 'public', zoneId, event: 'jukebox:state',
        revision: result.revision, payload: result.data,
      });
    }
    assert.equal(listenerEvents.length, 4);
    assert.deepEqual(actorEvents.map(event => event.revision), [1, 1, 2, 2, 3, 3, 4, 4]);
    assert.equal((await send(elsewhere, 'mapState')).mapId, 'studio');
    assert.deepEqual(elsewhereEvents, []);

    const persisted = await send(actor, 'resync', { zoneId });
    const oldId = actor.roomId;
    await localRoom(actor).disconnect();
    const restarted = await joinRoom('Restarted');
    assert.notEqual(restarted.roomId, oldId);
    place(restarted, 96, 416);
    assert.deepEqual(await send(restarted, 'open', { zoneId }), persisted);

    await localRoom(restarted).disconnect();
  });

  test('map state and map broadcasts isolate a zone overlapping a private area', async () => {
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
    assert.deepEqual(eligible, [{
      pluginId: 'jukebox', mapId: 'lobby', zoneId: 'private-deck', resourceId: 'private',
      event: 'jukebox:state', revision: result.revision, payload: result.data,
    }]);
    assert.deepEqual(publicEvents, []);
    assert.deepEqual(otherEvents, []);
  });
});
