import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { boot, type ColyseusTestServer } from '@colyseus/testing';
import { Client, type Room } from '@colyseus/sdk';
import {
  DEFAULT_APPEARANCE,
  Player,
  SpaceState,
  TICK_MS,
  stepMovement,
  type SpaceProtocol,
  type VoiceEnd,
  type VoiceOffer,
  type VoiceSignal,
} from '@impartation/shared';
import type { SpaceClient } from '../src/interactions/context.js';
import type { SpaceRoom } from '../src/rooms/SpaceRoom.js';
import { VoiceSignaling } from '../src/rooms/VoiceSignaling.js';
import { loadConfig } from '../src/config-schema.js';
import { MAX_MAP_PIXEL_SIZE, loadWorldRegistry } from '../src/world-loader.js';
import { runWorldCli } from '../src/world-cli.js';

const BUILTIN_TILES_PNG = fileURLToPath(new URL('../../../assets/maps/tiles.png', import.meta.url));
const directory = mkdtempSync(join(tmpdir(), 'workspace-tilesize-'));
copyFileSync(BUILTIN_TILES_PNG, join(directory, 'tiles.png'));

function makeMap16() {
  return {
    orientation: 'orthogonal',
    infinite: false,
    width: 32,
    height: 20,
    tilewidth: 16,
    tileheight: 16,
    tilesets: [
      { firstgid: 1, name: 'atlas16', image: 'tiles.png', tilewidth: 16, tileheight: 16, columns: 6, tilecount: 12 },
    ],
    layers: [
      { name: 'floor', type: 'tilelayer', width: 32, height: 20, data: Array.from({ length: 640 }, () => 1) },
      { name: 'spawns', type: 'objectgroup', objects: [{ id: 1, name: 'entry', point: true, x: 64, y: 64 }] },
      { name: 'collisions', type: 'objectgroup', objects: [] },
      {
        name: 'interactions',
        type: 'objectgroup',
        objects: [
          {
            id: 10,
            name: 'to-32',
            class: 'Portal',
            x: 96,
            y: 48,
            width: 32,
            height: 32,
            properties: [
              { name: 'targetMap', value: 'map32' },
              { name: 'targetSpawn', value: 'arrival' },
            ],
          },
        ],
      },
    ],
  };
}

function makeMap32(options: {
  widthTiles?: number;
  heightTiles?: number;
  tileset?: Record<string, unknown>;
  includePortal?: boolean;
} = {}) {
  const widthTiles = options.widthTiles ?? 32;
  const heightTiles = options.heightTiles ?? 20;
  const includePortal = options.includePortal ?? true;
  return {
    orientation: 'orthogonal',
    infinite: false,
    width: widthTiles,
    height: heightTiles,
    tilewidth: 32,
    tileheight: 32,
    tilesets: [
      options.tileset ?? {
        firstgid: 1,
        name: 'atlas32',
        image: 'tiles.png',
        tilewidth: 32,
        tileheight: 32,
        columns: 3,
        tilecount: 6,
      },
    ],
    layers: [
      {
        name: 'floor',
        type: 'tilelayer',
        width: widthTiles,
        height: heightTiles,
        data: Array.from({ length: widthTiles * heightTiles }, () => 1),
      },
      { name: 'spawns', type: 'objectgroup', objects: [{ id: 1, name: 'arrival', point: true, x: 128, y: 128 }] },
      { name: 'collisions', type: 'objectgroup', objects: [] },
      {
        name: 'decor',
        type: 'objectgroup',
        objects: [
          { id: 90, name: 'crown32', gid: 2, x: 256, y: 288, width: 32, height: 32 },
        ],
      },
      {
        name: 'interactions',
        type: 'objectgroup',
        objects: [
          ...(includePortal
            ? [{
                id: 20,
                name: 'to-16',
                class: 'Portal',
                x: 192,
                y: 96,
                width: 64,
                height: 64,
                properties: [
                  { name: 'targetMap', value: 'map16' },
                  { name: 'targetSpawn', value: 'entry' },
                ],
              }]
            : []),
          {
            id: 30,
            name: 'room32',
            class: 'privateArea',
            x: 320,
            y: 320,
            width: 128,
            height: 128,
          },
          {
            id: 40,
            name: 'crown-table',
            class: 'attachment',
            x: 224,
            y: 224,
            width: 64,
            height: 64,
            properties: [
              { name: 'mode', value: 'single-unique' },
              { name: 'attachmentIds', value: 'party-crown' },
              { name: 'visualObjectId', value: 90 },
            ],
          },
        ],
      },
    ],
  };
}

const registryPath = join(directory, 'registry.json');
writeFileSync(join(directory, 'map16.tmj'), JSON.stringify(makeMap16()));
writeFileSync(join(directory, 'map32.tmj'), JSON.stringify(makeMap32()));
writeFileSync(
  registryPath,
  JSON.stringify({
    maps: [
      { id: 'map16', file: 'map16.tmj', defaultSpawn: 'entry' },
      { id: 'map32', file: 'map32.tmj', defaultSpawn: 'arrival' },
    ],
    spaces: [
      { id: 'mixed', name: 'Mixed Tiles', cover: 'tiles.png', initialMap: 'map16', maps: ['map16', 'map32'] },
    ],
  }),
);

process.env.DATABASE_PATH = ':memory:';
process.env.EXTERNAL_TOOLS = '{}';
process.env.MAP_REGISTRY_PATH = registryPath;
delete process.env.WORLD_DIR;
delete process.env.VOICE_CONNECT_RADIUS;
delete process.env.VOICE_DISCONNECT_RADIUS;
delete process.env.VOICE_CONNECT_RADIUS_TILES;
delete process.env.VOICE_DISCONNECT_RADIUS_TILES;

const { server } = await import('../src/app.config.js');
const { db } = await import('../src/db.js');

const endpoint = 'http://127.0.0.1:2568';
let harness: ColyseusTestServer<typeof server>;
const connections: Room<SpaceProtocol>[] = [];

before(async () => {
  harness = await boot(server);
});

after(async () => {
  await Promise.all(connections.filter(room => room.connection.isOpen).map(room => room.leave()));
  await harness.shutdown();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function connect(name: string) {
  const response = await fetch(`${endpoint}/api/register`, {
    method: 'POST',
    headers: { Origin: endpoint, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: `ts_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
      password: 'password1234',
      displayName: name,
    }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const cookie = response.headers.getSetCookie().map(entry => entry.split(';')[0]).join('; ');
  const room = await new Client(endpoint, { headers: { Cookie: cookie } }).joinOrCreate<SpaceProtocol>('space', {
    name,
    avatar: 'mint',
    appearance: DEFAULT_APPEARANCE,
    spaceId: 'mixed',
  });
  room.onMessage('chat', () => {});
  await room.waitForInitialState();
  connections.push(room);
  return room;
}

async function waitForPatches(room: Room<SpaceProtocol>, count: number) {
  for (let i = 0; i < count; i += 1) {
    await new Promise<void>(resolve => room.onStateChange.once(() => resolve()));
  }
}

test('portal transition 16x16 -> 32x32 -> 16x16 preserves proportional movement speed', async () => {
  const alice = await connect('SpeedRunner');
  const room = harness.getRoomById<SpaceRoom>(alice.roomId);
  const player = room.state.players.get(alice.sessionId)!;

  assert.equal(player.mapId, 'map16');
  assert.deepEqual([player.x, player.y], [64, 64]);

  // Exact single-tick step ratio on the loaded room maps: 32x32 covers 2x map pixels = same logical tiles.
  const world16 = room['maps'].get('map16')!.world;
  const world32 = room['maps'].get('map32')!.world;
  const step16 = stepMovement(world16, { x: 64, y: 64 }, { x: 1, y: 0 }, TICK_MS).x - 64;
  const step32 = stepMovement(world32, { x: 128, y: 128 }, { x: 1, y: 0 }, TICK_MS).x - 128;
  assert.equal(step32, step16 * 2);
  assert.equal(step32 / world32.tileSize, step16 / world16.tileSize);

  // Live room movement on 16x16: measure displacement over 4 steady patches while moving right.
  player.x = 64;
  player.y = 160;
  alice.send('input', { x: 1, y: 0 });
  await waitForPatches(alice, 1);
  const start16 = player.x;
  await waitForPatches(alice, 4);
  const dx16 = player.x - start16;
  alice.send('input', { x: 0, y: 0 });
  assert.ok(dx16 > 0, `expected positive movement on map16, got ${dx16}`);

  // Portal 16x16 -> 32x32
  player.x = 112;
  player.y = 64;
  const to32 = await alice.request('portal', { zoneId: 'to-32' });
  assert.equal(to32.ok, true, to32.message);
  assert.equal(player.mapId, 'map32');
  assert.deepEqual([player.x, player.y], [128, 128]);

  // Live room movement on 32x32: measure displacement over 4 steady patches.
  player.x = 128;
  player.y = 160;
  alice.send('input', { x: 1, y: 0 });
  await waitForPatches(alice, 1);
  const start32 = player.x;
  await waitForPatches(alice, 4);
  const dx32 = player.x - start32;
  alice.send('input', { x: 0, y: 0 });
  assert.ok(dx32 > 0, `expected positive movement on map32, got ${dx32}`);

  // Logical tile speed on 32x32 matches 16x16 (~2x map pixels per tick).
  const pixelRatio = dx32 / dx16;
  assert.ok(
    pixelRatio > 1.6 && pixelRatio < 2.4,
    `expected 32x32 movement speed to be ~2x map pixels of 16x16 (dx16=${dx16}, dx32=${dx32}, ratio=${pixelRatio})`,
  );

  // Wait past interaction throttle (500ms) and portal back 32x32 -> 16x16.
  await new Promise(resolve => setTimeout(resolve, 550));
  player.x = 224;
  player.y = 128;
  const to16 = await alice.request('portal', { zoneId: 'to-16' });
  assert.equal(to16.ok, true, to16.message);
  assert.equal(player.mapId, 'map16');
  assert.deepEqual([player.x, player.y], [64, 64]);
});

test('private area locked border footprint on 32x32 scales to 24x16 px (0.75 x 0.5 tiles)', async () => {
  const bob = await connect('Host32');
  const alice = await connect('Outsider32');
  const room = harness.getRoomById<SpaceRoom>(bob.roomId);
  const bobPlayer = room.state.players.get(bob.sessionId)!;
  const alicePlayer = room.state.players.get(alice.sessionId)!;

  // Move both players onto map32 via portal.
  bobPlayer.x = 112;
  bobPlayer.y = 64;
  assert.equal((await bob.request('portal', { zoneId: 'to-32' })).ok, true);
  alicePlayer.x = 112;
  alicePlayer.y = 64;
  assert.equal((await alice.request('portal', { zoneId: 'to-32' })).ok, true);

  // Bob enters privateArea 30 ([320..448] x [320..448]) and locks it.
  await new Promise(resolve => setTimeout(resolve, 550));
  bobPlayer.x = 360;
  bobPlayer.y = 360;
  room['interactions'].access.tick();
  assert.equal(bobPlayer.privateAreaId, '30');
  const lockRes = await bob.request('privateArea', { areaId: '30', operation: 'lock', locked: true });
  assert.equal(lockRes.ok, true, lockRes.message);

  const access = room['interactions'].access;
  // On 32x32, footprint is 24x16 px (halfWidth = 12, height = 16).
  // Left border x = 320: at x = 308 footprint right edge is 320 (no overlap); at x = 309 it is 321 (blocked).
  assert.equal(access.canEnter('map32', alice.sessionId, { x: 308, y: 360 }), true);
  assert.equal(access.canEnter('map32', alice.sessionId, { x: 309, y: 360 }), false);

  // Bottom border y = 448: at y = 464 footprint top edge is 448 (no overlap); at y = 463 it is 447 (blocked).
  assert.equal(access.canEnter('map32', alice.sessionId, { x: 360, y: 464 }), true);
  assert.equal(access.canEnter('map32', alice.sessionId, { x: 360, y: 463 }), false);

  // Straddling outsider may retreat away from the locked border, but cannot advance inward.
  assert.equal(access.canMove('map32', alice.sessionId, { x: 309, y: 360 }, { x: 308, y: 360 }), true);
  assert.equal(access.canMove('map32', alice.sessionId, { x: 309, y: 360 }, { x: 310, y: 360 }), false);

  // Live movement into the locked left wall stops with 12px (0.375 tile) clearance from x = 320.
  alicePlayer.x = 290;
  alicePlayer.y = 360;
  alice.send('input', { x: 1, y: 0 });
  await waitForPatches(alice, 4);
  alice.send('input', { x: 0, y: 0 });
  assert.ok(
    alicePlayer.x <= 308,
    `expected outsider to stop at or before x=308 (12px half-footprint clearance), got ${alicePlayer.x}`,
  );
});

test('voice signaling on 32x32 scales connect (20 tiles = 640px) and disconnect (24 tiles = 768px) radii', async () => {
  const first = await connect('VoiceA');
  const second = await connect('VoiceB');
  const [initiator, receiver] = first.sessionId < second.sessionId ? [first, second] : [second, first];
  const room = harness.getRoomById<SpaceRoom>(initiator.roomId);
  const initPlayer = room.state.players.get(initiator.sessionId)!;
  const recvPlayer = room.state.players.get(receiver.sessionId)!;

  const receivedOffers: VoiceSignal<VoiceOffer>[] = [];
  const endedOnInit: VoiceSignal<VoiceEnd>[] = [];
  const endedOnRecv: VoiceSignal<VoiceEnd>[] = [];
  receiver.onMessage('voiceOffer', payload => receivedOffers.push(payload));
  receiver.onMessage('voiceEnd', payload => endedOnRecv.push(payload));
  initiator.onMessage('voiceAnswer', () => {});
  initiator.onMessage('voiceEnd', payload => endedOnInit.push(payload));

  // Move both onto map32 via portal and enable voice.
  initPlayer.x = 112;
  initPlayer.y = 64;
  assert.equal((await initiator.request('portal', { zoneId: 'to-32' })).ok, true);
  recvPlayer.x = 112;
  recvPlayer.y = 64;
  assert.equal((await receiver.request('portal', { zoneId: 'to-32' })).ok, true);
  assert.equal(await initiator.request('voiceEnabled', { enabled: true }), true);
  assert.equal(await receiver.request('voiceEnabled', { enabled: true }), true);

  const connectionId = randomUUID();
  const offer: VoiceOffer = { peerId: receiver.sessionId, connectionId, sdp: 'v=0\r\noffer' };

  // Beyond 20 tiles on 32x32 (650px > 640px): offer must be rejected.
  initPlayer.x = 64;
  initPlayer.y = 128;
  recvPlayer.x = 64 + 650;
  recvPlayer.y = 128;
  assert.equal(await initiator.request('voiceOffer', offer), false);

  // Exactly 20 tiles on 32x32 (640px, well beyond 16px baseline 320px): offer must succeed.
  recvPlayer.x = 64 + 640;
  assert.equal(await initiator.request('voiceOffer', offer), true);
  assert.equal(
    await receiver.request('voiceAnswer', { peerId: initiator.sessionId, connectionId, sdp: 'v=0\r\nanswer' }),
    true,
  );
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(receivedOffers.length, 1);
  assert.equal(receivedOffers[0]?.sessionId, initiator.sessionId);

  // At 24 tiles on 32x32 (768px): pair stays connected on tick.
  recvPlayer.x = 64 + 768;
  room['voice'].tick();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(endedOnInit.length, 0);
  assert.equal(endedOnRecv.length, 0);

  // Beyond 24 tiles on 32x32 (769px > 768px): tick disconnects both peers.
  recvPlayer.x = 64 + 769;
  room['voice'].tick();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(endedOnInit.length, 1);
  assert.equal(endedOnRecv.length, 1);
  assert.equal(endedOnInit[0]?.peerId, receiver.sessionId);
  assert.equal(endedOnRecv[0]?.peerId, initiator.sessionId);

  // Backwards compatibility: VoiceSignaling without tileSizeForMap defaults to 16px baseline.
  const unitState = new SpaceState({ spaceId: 'unit', serverTime: 0 });
  const pa = new Player({ name: 'a', avatar: 'mint', userId: 'ua', mapId: 'm', x: 0, y: 0, voiceEnabled: true });
  const pb = new Player({ name: 'b', avatar: 'mint', userId: 'ub', mapId: 'm', x: 321, y: 0, voiceEnabled: true });
  unitState.players.set('a', pa);
  unitState.players.set('b', pb);
  const fakeClients = new Map<string, SpaceClient>([
    ['a', { sessionId: 'a', send: () => {} } as unknown as SpaceClient],
    ['b', { sessionId: 'b', send: () => {} } as unknown as SpaceClient],
  ]);
  const defaultSignaling = new VoiceSignaling(
    unitState,
    { iceServers: [], connectRadius: 320, disconnectRadius: 384, maxPeers: 6, scanIntervalMs: 1000 },
    id => fakeClients.get(id),
  );
  assert.equal(defaultSignaling.offer('a', { peerId: 'b', connectionId: randomUUID(), sdp: 'o' }), false);
  pb.x = 320;
  assert.equal(defaultSignaling.offer('a', { peerId: 'b', connectionId: randomUUID(), sdp: 'o' }), true);
});

test('loadWorldRegistry validates 32x32 native attachment visuals, enforces atlas alignment/type, and guards max map pixel size', () => {
  // Valid mixed 16x16 + 32x32 world with native 32x32 attachment visual object.
  const loaded = loadWorldRegistry(registryPath);
  const map32 = loaded.registry.maps.find(map => map.id === 'map32')!;
  assert.equal(map32.world.tileSize, 32);
  const attachmentZone = map32.world.zones.find(zone => zone.kind === 'attachment')!;
  assert.equal(attachmentZone.properties.visualObjectId, 90);
  assert.equal(attachmentZone.properties.visualGid, 2);
  assert.equal(attachmentZone.properties.visualX, 256);
  assert.equal(attachmentZone.properties.visualY, 256);
  assert.equal(attachmentZone.properties.visualWidth, 32);
  assert.equal(attachmentZone.properties.visualHeight, 32);

  const scratch = mkdtempSync(join(tmpdir(), 'workspace-tilesize-loader-'));
  try {
    copyFileSync(BUILTIN_TILES_PNG, join(scratch, 'tiles.png'));
    const writeSingleWorld = (name: string, mapObj: Record<string, unknown>) => {
      const mapFile = `${name}.tmj`;
      const regFile = join(scratch, `${name}-registry.json`);
      writeFileSync(join(scratch, mapFile), JSON.stringify(mapObj));
      writeFileSync(regFile, JSON.stringify({
        maps: [{ id: name, file: mapFile, defaultSpawn: 'arrival' }],
        spaces: [{ id: 'test', name: 'Test', cover: 'tiles.png', initialMap: name, maps: [name] }],
      }));
      return regFile;
    };

    // Disallowed atlas objectalignment on 32x32 native attachment visual is rejected.
    const badAlignReg = writeSingleWorld('bad-align', makeMap32({
      includePortal: false,
      tileset: {
        firstgid: 1,
        name: 'atlas32',
        image: 'tiles.png',
        tilewidth: 32,
        tileheight: 32,
        columns: 3,
        tilecount: 6,
        objectalignment: 'center',
      },
    }));
    assert.throws(() => loadWorldRegistry(badAlignReg), /Attachment source.*requires an atlas tile GID/);

    // Explicit bottomleft alignment on 32x32 atlas is accepted.
    const goodAlignReg = writeSingleWorld('good-align', makeMap32({
      includePortal: false,
      tileset: {
        firstgid: 1,
        name: 'atlas32',
        image: 'tiles.png',
        tilewidth: 32,
        tileheight: 32,
        columns: 3,
        tilecount: 6,
        objectalignment: 'bottomleft',
      },
    }));
    assert.equal(loadWorldRegistry(goodAlignReg).registry.maps[0]?.world.tileSize, 32);

    // Non-atlas image collection tileset (no `image` atlas) is rejected for attachment visual.
    const collectionReg = writeSingleWorld('collection', makeMap32({
      includePortal: false,
      tileset: {
        firstgid: 1,
        name: 'collection32',
        tilewidth: 32,
        tileheight: 32,
        columns: 0,
        tilecount: 2,
        tiles: [
          { id: 0, image: 'tiles.png' },
          { id: 1, image: 'tiles.png' },
        ],
      },
    }));
    assert.throws(() => loadWorldRegistry(collectionReg), /Attachment source.*requires an atlas tile GID/);

    // Boundary map at exactly MAX_MAP_PIXEL_SIZE (256 * 32 = 8192px) succeeds.
    const boundaryTiles = MAX_MAP_PIXEL_SIZE / 32;
    const boundaryReg = writeSingleWorld('boundary', {
      orientation: 'orthogonal',
      infinite: false,
      width: boundaryTiles,
      height: 10,
      tilewidth: 32,
      tileheight: 32,
      tilesets: [{ firstgid: 1, name: 'atlas32', image: 'tiles.png', tilewidth: 32, tileheight: 32, columns: 3, tilecount: 6 }],
      layers: [
        { name: 'spawns', type: 'objectgroup', objects: [{ id: 1, name: 'arrival', point: true, x: 64, y: 64 }] },
        { name: 'collisions', type: 'objectgroup', objects: [] },
        { name: 'interactions', type: 'objectgroup', objects: [] },
      ],
    });
    assert.equal(loadWorldRegistry(boundaryReg).registry.maps[0]?.world.width, MAX_MAP_PIXEL_SIZE);

    // Oversized map (> 8192px) is rejected cleanly.
    const oversizedReg = writeSingleWorld('oversized', {
      orientation: 'orthogonal',
      infinite: false,
      width: boundaryTiles + 1,
      height: 10,
      tilewidth: 32,
      tileheight: 32,
      tilesets: [{ firstgid: 1, name: 'atlas32', image: 'tiles.png', tilewidth: 32, tileheight: 32, columns: 3, tilecount: 6 }],
      layers: [
        { name: 'spawns', type: 'objectgroup', objects: [{ id: 1, name: 'arrival', point: true, x: 64, y: 64 }] },
        { name: 'collisions', type: 'objectgroup', objects: [] },
        { name: 'interactions', type: 'objectgroup', objects: [] },
      ],
    });
    assert.throws(
      () => loadWorldRegistry(oversizedReg),
      new RegExp(`exceed maximum allowed size of ${MAX_MAP_PIXEL_SIZE}px`),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('VOICE_CONNECT_RADIUS_TILES and VOICE_DISCONNECT_RADIUS_TILES parse to baseline 16px units and reject px conflicts', () => {
  const defaults = loadConfig({});
  assert.equal(defaults.voiceConfig.connectRadius, 320);
  assert.equal(defaults.voiceConfig.disconnectRadius, 384);

  const tiles = loadConfig({
    VOICE_CONNECT_RADIUS_TILES: '15',
    VOICE_DISCONNECT_RADIUS_TILES: '25',
  });
  assert.equal(tiles.voiceConfig.connectRadius, 240);
  assert.equal(tiles.voiceConfig.disconnectRadius, 400);
  assert.equal(tiles.config.VOICE_CONNECT_RADIUS, 240);
  assert.equal(tiles.config.VOICE_DISCONNECT_RADIUS, 400);

  const connectOnlyTiles = loadConfig({ VOICE_CONNECT_RADIUS_TILES: '10' });
  assert.equal(connectOnlyTiles.voiceConfig.connectRadius, 160);
  assert.equal(connectOnlyTiles.voiceConfig.disconnectRadius, 384);

  // Mutual exclusion with pixel env vars.
  assert.throws(
    () => loadConfig({ VOICE_CONNECT_RADIUS: '320', VOICE_CONNECT_RADIUS_TILES: '20' }),
    /VOICE_CONNECT_RADIUS and VOICE_CONNECT_RADIUS_TILES cannot both be set/,
  );
  assert.throws(
    () => loadConfig({ VOICE_DISCONNECT_RADIUS: '384', VOICE_DISCONNECT_RADIUS_TILES: '24' }),
    /VOICE_DISCONNECT_RADIUS and VOICE_DISCONNECT_RADIUS_TILES cannot both be set/,
  );

  // Ordering and positive bounds validation still apply after tile conversion.
  assert.throws(
    () => loadConfig({ VOICE_CONNECT_RADIUS_TILES: '24', VOICE_DISCONNECT_RADIUS_TILES: '20' }),
    /disconnectRadius must be greater than connectRadius/,
  );
  assert.throws(() => loadConfig({ VOICE_CONNECT_RADIUS_TILES: '0' }));
  assert.throws(() => loadConfig({ VOICE_DISCONNECT_RADIUS_TILES: '-2' }));
});

test('world-cli prints tile dimensions cleanly for mixed 16x16 and 32x32 world', () => {
  const result = runWorldCli(['--world', directory]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /World validation passed\./);
  assert.match(result.stdout, /map16 \(512x320px\) \[16x16 tiles\]/);
  assert.match(result.stdout, /map32 \(1024x640px\) \[32x32 tiles\]/);
});
