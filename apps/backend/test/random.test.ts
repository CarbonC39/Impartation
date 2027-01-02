import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import Database from 'better-sqlite3';
import {
  InteractionRegistry,
  type InteractionDefinition,
  parseWorldMap,
  Player,
  pluginManifestSchema,
  SpaceState,
  type ClientPluginContext,
  type ClientPluginModalControls,
  type PluginEventMessage,
  type PluginRequestContext,
  type PluginResponse,
  type RegisteredMap,
  type Zone,
} from '@impartation/shared';
import { createTestMap, createTestVisual, visualObjectProperty } from '../../../packages/shared/test-fixtures/world.js';
import randomClient from '../../../plugins/random/client.js';
import randomServer from '../../../plugins/random/server.js';
import {
  createRandomTimeline,
  formatActionLabel,
  formatActorLine,
  formatModeBadge,
  formatPendingLabel,
  formatReadyHint,
  formatResultSummary,
  parseRandomConfig,
  parseRandomResult,
  parseRandomRollPayload,
  parseRandomSnapshot,
  RANDOM_EVENT_ROLLED,
  RANDOM_MAX_HISTORY,
} from '../../../plugins/random/shared.js';
import type { SpaceClient } from '../src/interactions/context.js';
import type { LoadedPlugin, LoadedPluginRegistry } from '../src/plugins/loader.js';
import { PluginRoomHost } from '../src/plugins/room-host.js';

const repoRootUrl = new URL('../../../', import.meta.url);

function makeZone(overrides: Partial<Zone> & { properties?: Record<string, unknown> } = {}): Zone {
  return {
    id: overrides.id ?? 'random-desk',
    kind: overrides.kind ?? 'random',
    resourceId: overrides.resourceId ?? 'desk-dice',
    x: overrides.x ?? 160,
    y: overrides.y ?? 160,
    width: overrides.width ?? 64,
    height: overrides.height ?? 64,
    properties: overrides.properties ?? {},
  };
}

function makeMockPluginCtx(overrides: {
  mapId?: string;
  resourceId?: string;
  privateAreaId?: string;
  actorName?: string;
  zone?: Zone;
  valid?: boolean;
  revisionCounter?: { value: number };
  broadcasts?: Array<{ event: string; payload: unknown; revision: number }>;
} = {}): PluginRequestContext {
  const revisionCounter = overrides.revisionCounter ?? { value: 0 };
  const broadcasts = overrides.broadcasts ?? [];
  const zone = overrides.zone ?? makeZone();
  const mapId = overrides.mapId ?? 'lobby';
  const resourceId = overrides.resourceId ?? zone.resourceId;
  const privateAreaId = overrides.privateAreaId ?? '';
  return {
    spaceId: 'main',
    pluginId: 'random',
    signal: new AbortController().signal,
    actor: {
      sessionId: 's1',
      userId: 'u1',
      name: overrides.actorName ?? '小雨',
      role: 'member',
      mapId,
      privateAreaId,
    },
    zone,
    mapId,
    resourceId,
    kv: {
      get: () => undefined,
      set: () => { throw new Error('Random plugin must not write KV'); },
      delete: () => { throw new Error('Random plugin must not write KV'); },
      list: () => [],
    },
    participants: () => [],
    assertStillValid: async () => overrides.valid ?? true,
    broadcast: (event, payload, revision) => {
      broadcasts.push({ event, payload, revision });
    },
    nextRevision: () => {
      revisionCounter.value += 1;
      return revisionCounter.value;
    },
  };
}

describe('random plugin manifest and shared helpers', () => {
  test('manifest satisfies plugin API v2 schema', () => {
    const raw = JSON.parse(readFileSync(new URL('plugins/random/manifest.json', repoRootUrl), 'utf8'));
    const parsed = pluginManifestSchema.parse(raw);
    assert.equal(parsed.id, 'random');
    assert.equal(parsed.apiVersion, 2);
    assert.deepEqual(parsed.zoneKinds, ['random']);
    assert.equal(parsed.server, true);
    assert.equal(parsed.client?.load, 'interaction');
    assert.equal(parsed.client?.style, true);
  });

  test('parsers and formatters enforce ranges and clean Chinese labels', () => {
    const dice = parseRandomConfig({ mode: 'dice', count: 2, sides: 6, min: 1, max: 100 });
    assert.ok(dice);
    assert.equal(formatModeBadge(dice), '2D6');
    assert.equal(formatActionLabel(dice, false), '掷骰子');
    assert.equal(formatActionLabel(dice, true), '再掷一次');
    assert.equal(formatPendingLabel(dice), '掷骰中…');
    assert.equal(formatReadyHint(dice), '等待掷骰');

    const coin = parseRandomConfig({ mode: 'coin', count: 1, sides: 6, min: 1, max: 100 });
    assert.ok(coin);
    assert.equal(formatModeBadge(coin), '硬币');
    assert.equal(formatActionLabel(coin, false), '抛硬币');
    assert.equal(formatActionLabel(coin, true), '再抛一次');
    assert.equal(formatPendingLabel(coin), '抛币中…');
    assert.equal(formatReadyHint(coin), '等待抛币');

    const integer = parseRandomConfig({ mode: 'integer', count: 1, sides: 6, min: 1, max: 100 });
    assert.ok(integer);
    assert.equal(formatModeBadge(integer), '1–100');
    assert.equal(formatActionLabel(integer, false), '抽取 1–100');
    assert.equal(formatPendingLabel(integer), '抽取中…');
    assert.equal(formatReadyHint(integer), '等待抽取');

    assert.equal(parseRandomConfig({ mode: 'dice', count: 0, sides: 6, min: 1, max: 100 }), null);
    assert.equal(parseRandomConfig({ mode: 'dice', count: 1, sides: 101, min: 1, max: 100 }), null);
    assert.equal(parseRandomConfig({ mode: 'integer', count: 1, sides: 6, min: 10, max: 5 }), null);

    const diceRes = parseRandomResult({
      revision: 3,
      mode: 'dice',
      values: [4, 6],
      total: 10,
      actorName: '小雨',
      createdAt: 1000,
    });
    assert.ok(diceRes);
    assert.equal(formatResultSummary(diceRes), '4 + 6 = 10');
    assert.equal(formatActorLine('小雨', 'dice'), '小雨刚刚掷出');

    // Mismatched total rejected.
    assert.equal(parseRandomResult({
      revision: 3,
      mode: 'dice',
      values: [4, 6],
      total: 99,
      actorName: '小雨',
      createdAt: 1000,
    }), null);

    assert.equal(parseRandomSnapshot({ config: dice, history: [diceRes] })?.history.length, 1);
    assert.equal(parseRandomRollPayload({ result: diceRes, prevRevision: 3 }), null);
    assert.ok(parseRandomRollPayload({ result: diceRes, prevRevision: 2 }));
  });
});

describe('random timeline revision merging', () => {
  const roll = (revision: number, value: number, actorName = '小雨') => ({
    revision,
    mode: 'dice' as const,
    values: [value],
    total: value,
    actorName,
    createdAt: 1000 + revision,
  });

  test('broadcast before response deduplicates and animates only once', () => {
    const timeline = createRandomTimeline();
    const init = timeline.applySnapshot(10, [roll(10, 3)]);
    assert.equal(init.isNewLatest, false);

    const fromBroadcast = timeline.applyRoll(roll(11, 6, '小风'), 10);
    assert.equal(fromBroadcast.inserted, true);
    assert.equal(fromBroadcast.isNewLatest, true);
    assert.equal(fromBroadcast.needsResync, false);

    const fromResponse = timeline.applyRoll(roll(11, 6, '小风'), 10);
    assert.equal(fromResponse.inserted, false);
    assert.equal(fromResponse.isNewLatest, false);
    assert.equal(fromResponse.history.length, 2);
  });

  test('out-of-order concurrent roll flags gap and older response never overwrites latest', () => {
    const timeline = createRandomTimeline();
    timeline.applySnapshot(10, [roll(10, 2)]);

    const rev12 = timeline.applyRoll(roll(12, 5, '乙'), 11);
    assert.equal(rev12.inserted, true);
    assert.equal(rev12.isNewLatest, true);
    assert.equal(rev12.needsResync, true);
    assert.equal(timeline.getLatest()?.revision, 12);

    const rev11 = timeline.applyRoll(roll(11, 4, '甲'), 10);
    assert.equal(rev11.inserted, true);
    assert.equal(rev11.isNewLatest, false);
    assert.equal(rev11.needsResync, false);
    assert.equal(timeline.getLatest()?.revision, 12);
    assert.deepEqual(timeline.getHistory().map(item => item.revision), [12, 11, 10]);
  });

  test('resync fills missing records without replaying animation and preserves newer rolls', () => {
    const timeline = createRandomTimeline();
    timeline.applySnapshot(1, [roll(1, 1)]);
    const gap = timeline.applyRoll(roll(3, 6), 2);
    assert.equal(gap.needsResync, true);

    const newerDuringResync = timeline.applyRoll(roll(4, 2), 3);
    assert.equal(newerDuringResync.needsResync, true);

    const resynced = timeline.applySnapshot(3, [roll(3, 6), roll(2, 4), roll(1, 1)]);
    assert.equal(resynced.isNewLatest, false);
    assert.equal(resynced.needsResync, false);
    assert.deepEqual(timeline.getHistory().map(item => item.revision), [4, 3, 2, 1]);
  });

  test('history stays capped at 20 newest-first', () => {
    const timeline = createRandomTimeline();
    timeline.applySnapshot(0, []);
    for (let i = 1; i <= 25; i += 1) {
      timeline.applyRoll(roll(i, ((i - 1) % 6) + 1), i - 1);
    }
    const history = timeline.getHistory();
    assert.equal(history.length, RANDOM_MAX_HISTORY);
    assert.equal(history[0]?.revision, 25);
    assert.equal(history[history.length - 1]?.revision, 6);
  });
});

describe('random server plugin module', () => {
  test('validateZone and prepare reject malformed properties', () => {
    const invalidCases: Record<string, unknown>[] = [
      { mode: 'lottery' },
      { sides: '6' },
      { count: 11 },
      { count: 0 },
      { sides: 1 },
      { sides: 101 },
      { mode: 'integer', min: 50, max: 10 },
      { mode: 'integer', min: -1_000_001, max: 0 },
    ];
    for (const props of invalidCases) {
      const zone = makeZone({ properties: props });
      assert.throws(() => randomServer.validateZone?.(zone));
      assert.throws(() => randomServer.prepare?.({
        config: {},
        hostOrigin: 'http://localhost:5173',
        references: [{ spaceId: 'main', mapId: 'lobby', privateAreaId: '', zone }],
      }));
    }
    assert.doesNotThrow(() => randomServer.validateZone?.(makeZone()));
  });

  test('default D6, multi-dice, coin, integer endpoints, and negative ranges', async () => {
    const signal = new AbortController().signal;
    let publishedRevision = 0;
    const instance = randomServer.create({
      spaceId: 'main',
      pluginId: 'random',
      signal,
      config: {},
      kv: {
        get: () => undefined,
        set: () => { throw new Error('must not persist'); },
        delete: () => { throw new Error('must not persist'); },
        list: () => [],
      },
      setTimeout: () => ({ clear() {} }),
      setInterval: () => ({ clear() {} }),
      publishResource: () => {
        if (signal.aborted) return 0;
        publishedRevision += 1;
        return publishedRevision;
      },
    });

    // Default D6 (no props)
    const d6Res = await instance.onCommand?.(makeMockPluginCtx({ zone: makeZone() }), 'roll', undefined);
    assert.equal(d6Res?.ok, true);
    const d6Payload = parseRandomRollPayload(d6Res?.data);
    assert.ok(d6Payload);
    assert.equal(d6Payload.result.mode, 'dice');
    assert.equal(d6Payload.result.values.length, 1);
    assert.ok(d6Payload.result.values[0]! >= 1 && d6Payload.result.values[0]! <= 6);
    assert.equal(d6Payload.result.total, d6Payload.result.values[0]);

    // Multi-dice 5D12
    const multiZone = makeZone({ id: 'multi', resourceId: 'multi', properties: { mode: 'dice', count: 5, sides: 12 } });
    const multiRes = await instance.onCommand?.(makeMockPluginCtx({ zone: multiZone }), 'roll', undefined);
    const multiPayload = parseRandomRollPayload(multiRes?.data);
    assert.ok(multiPayload);
    assert.equal(multiPayload.result.values.length, 5);
    assert.ok(multiPayload.result.values.every(v => v >= 1 && v <= 12));
    assert.equal(multiPayload.result.total, multiPayload.result.values.reduce((a, b) => a + b, 0));

    // Coin
    const coinZone = makeZone({ id: 'coin', resourceId: 'coin', properties: { mode: 'coin' } });
    const coinRev = { value: 0 };
    for (let i = 0; i < 10; i += 1) {
      const coinRes = await instance.onCommand?.(makeMockPluginCtx({ zone: coinZone, revisionCounter: coinRev }), 'roll', undefined);
      const coinPayload = parseRandomRollPayload(coinRes?.data);
      assert.ok(coinPayload);
      assert.equal(coinPayload.result.mode, 'coin');
      assert.equal(coinPayload.result.values.length, 1);
      assert.ok(coinPayload.result.values[0] === 0 || coinPayload.result.values[0] === 1);
    }

    // Integer equal endpoints (including negative)
    const fixedZone = makeZone({ id: 'fixed', resourceId: 'fixed', properties: { mode: 'integer', min: -42, max: -42 } });
    const fixedRes = await instance.onCommand?.(makeMockPluginCtx({ zone: fixedZone }), 'roll', undefined);
    const fixedPayload = parseRandomRollPayload(fixedRes?.data);
    assert.ok(fixedPayload);
    assert.deepEqual(fixedPayload.result.values, [-42]);

    // Integer full bounds
    const fullZone = makeZone({ id: 'full', resourceId: 'full', properties: { mode: 'integer', min: -1_000_000, max: 1_000_000 } });
    const fullRes = await instance.onCommand?.(makeMockPluginCtx({ zone: fullZone }), 'roll', undefined);
    const fullPayload = parseRandomRollPayload(fullRes?.data);
    assert.ok(fullPayload);
    assert.ok(fullPayload.result.values[0]! >= -1_000_000 && fullPayload.result.values[0]! <= 1_000_000);

    // Unknown command and out-of-zone abort
    const badCmd = await instance.onCommand?.(makeMockPluginCtx(), 'clear', undefined);
    assert.equal(badCmd?.ok, false);
    assert.equal(badCmd?.code, 'UNKNOWN_COMMAND');

    const broadcasts: Array<{ event: string; payload: unknown; revision: number }> = [];
    const revCounter = { value: 10 };
    const leftZone = await instance.onCommand?.(
      makeMockPluginCtx({ valid: false, broadcasts, revisionCounter: revCounter }),
      'roll',
      undefined,
    );
    assert.equal(leftZone?.ok, false);
    assert.equal(leftZone?.code, 'OUT_OF_ZONE');
    assert.equal(broadcasts.length, 0);
    assert.equal(revCounter.value, 10);

    // History cap and dispose
    const capZone = makeZone({ id: 'cap', resourceId: 'cap' });
    const capRev = { value: 0 };
    for (let i = 0; i < 24; i += 1) {
      await instance.onCommand?.(makeMockPluginCtx({ zone: capZone, revisionCounter: capRev }), 'roll', undefined);
    }
    const snap = await instance.onOpen?.(makeMockPluginCtx({ zone: capZone }));
    const parsedSnap = parseRandomSnapshot(snap?.data);
    assert.equal(parsedSnap?.history.length, 20);

    // Private area bucket isolation
    const privSnap = await instance.onOpen?.(makeMockPluginCtx({ zone: capZone, privateAreaId: 'room-a' }));
    assert.equal(parseRandomSnapshot(privSnap?.data)?.history.length, 0);

    instance.dispose?.();
    const afterDispose = await instance.onOpen?.(makeMockPluginCtx({ zone: capZone }));
    assert.equal(parseRandomSnapshot(afterDispose?.data)?.history.length, 0);
  });
});

describe('PluginRoomHost integration', () => {
  function setupDb() {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE profiles (user_id TEXT PRIMARY KEY, role TEXT NOT NULL);
      CREATE TABLE plugin_kv (
        space_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (space_id, plugin_id, resource_id, key)
      );
      CREATE TABLE plugin_resource_revisions (
        space_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        PRIMARY KEY (space_id, plugin_id, resource_id)
      );
      INSERT INTO profiles (user_id, role) VALUES ('u1', 'member'), ('u2', 'member'), ('u3', 'member');
    `);
    return db;
  }

  function createRandomMap() {
    const raw = createTestMap();
    raw.layers[3].objects.push(
      {
        id: 201,
        name: 'public-dice',
        class: 'random',
        x: 320,
        y: 320,
        width: 96,
        height: 96,
        properties: [
          { name: 'resourceId', type: 'string', value: 'pub-dice' },
          { name: 'mode', type: 'string', value: 'dice' },
          { name: 'count', type: 'float', value: 2 },
          { name: 'sides', type: 'float', value: 6 },
          visualObjectProperty(301),
        ],
      },
      {
        id: 202,
        name: 'private-room-a',
        class: 'privateArea',
        x: 560,
        y: 320,
        width: 128,
        height: 128,
      },
      {
        id: 203,
        name: 'private-dice',
        class: 'random',
        x: 580,
        y: 340,
        width: 64,
        height: 64,
        properties: [
          { name: 'resourceId', type: 'string', value: 'priv-dice' },
          { name: 'mode', type: 'string', value: 'coin' },
          visualObjectProperty(302),
        ],
      },
    );
    raw.layers[4].objects.push(
      createTestVisual(301, { x: 352, y: 352 }),
      createTestVisual(302, { x: 608, y: 368 }),
    );
    const definitions = new InteractionRegistry<InteractionDefinition>().register('random', {
      validate(zone) {
        randomServer.validateZone?.(zone);
      },
    });
    const world = parseWorldMap(raw, definitions);
    const maps = new Map<string, RegisteredMap>([['lobby', { id: 'lobby', url: '/maps/lobby.tmj', defaultSpawn: 'default', world }]]);
    return maps;
  }

  function makeHarness(db: Database.Database) {
    const maps = createRandomMap();
    const state = new SpaceState();
    const clients = new Map<string, SpaceClient>();
    const received = new Map<string, PluginEventMessage[]>();
    const profiles = new Map<string, { id: string; name: string; role: 'member' | 'admin' }>();

    const addPlayer = (sessionId: string, userId: string, name: string, x: number, y: number, privateAreaId = '') => {
      const player = new Player();
      player.userId = userId;
      player.name = name;
      player.role = 'member';
      player.mapId = 'lobby';
      player.privateAreaId = privateAreaId;
      player.connected = true;
      player.x = x;
      player.y = y;
      state.players.set(sessionId, player);
      profiles.set(sessionId, { id: userId, name, role: 'member' });
      const inbox: PluginEventMessage[] = [];
      received.set(sessionId, inbox);
      clients.set(sessionId, {
        sessionId,
        send(type: string, message: unknown) {
          if (type === 'plugin:event') inbox.push(message as PluginEventMessage);
        },
      } as SpaceClient);
      return player;
    };

    const plugin: LoadedPlugin = {
      manifest: {
        id: 'random',
        author: 'Test',
        name: 'Random',
        version: '2.0.0',
        apiVersion: 2,
        zoneKinds: ['random'],
        server: true,
        client: { label: '掷骰子', load: 'interaction', style: true },
      },
      descriptor: {
        id: 'random',
        author: 'Test',
        name: 'Random',
        version: '2.0.0',
        apiVersion: 2,
        zoneKinds: ['random'],
        server: true,
        label: '掷骰子',
        load: 'interaction',
        clientUrl: '/api/plugins/random/client.js',
        clientHash: 'hash',
        styleUrl: '/api/plugins/random/style.css',
        styleHash: 'shash',
      },
      config: {},
      server: randomServer,
      assets: new Map(),
    };
    const registry: LoadedPluginRegistry = {
      plugins: new Map([['random', plugin]]),
      zoneKindToPlugin: new Map([['random', plugin]]),
      manifestResponse: { plugins: [plugin.descriptor] },
    };
    const host = new PluginRoomHost({
      spaceId: 'main',
      maps,
      state,
      database: db,
      plugins: registry,
      clock: {
        setTimeout: () => ({ clear() {} }),
        setInterval: () => ({ clear() {} }),
      },
      authorize: async client => profiles.get(client.sessionId) as Awaited<ReturnType<typeof import('../src/identity.js').activeProfile>>,
      getClient: sessionId => clients.get(sessionId),
      getConnectionGeneration: () => 1,
    });
    host.initialize();
    return { host, clients, received, state, addPlayer };
  }

  test('dual clients share rolls, dedupe operationId, isolate private area, and reset on room recreation', async () => {
    const db = setupDb();
    try {
      const h1 = makeHarness(db);
      h1.addPlayer('s1', 'u1', '小雨', 360, 360);
      h1.addPlayer('s2', 'u2', '小风', 360, 360);
      h1.addPlayer('s3', 'u3', '阿木', 600, 360, '202');

      const c1 = h1.clients.get('s1')!;
      const c2 = h1.clients.get('s2')!;
      const c3 = h1.clients.get('s3')!;

      assert.equal((await h1.host.handleRequest(c1, { pluginId: 'random', zoneId: 'public-dice', op: 'open' })).ok, true);
      assert.equal((await h1.host.handleRequest(c2, { pluginId: 'random', zoneId: 'public-dice', op: 'open' })).ok, true);
      const s3Open = await h1.host.handleRequest(c3, { pluginId: 'random', zoneId: 'private-dice', op: 'open' });
      assert.equal(s3Open.ok, true, JSON.stringify(s3Open));

      // Duplicate operationId executes once.
      const [dupA, dupB] = await Promise.all([
        h1.host.handleRequest(c1, { pluginId: 'random', zoneId: 'public-dice', op: 'command', command: 'roll', operationId: 'op-1' }),
        h1.host.handleRequest(c1, { pluginId: 'random', zoneId: 'public-dice', op: 'command', command: 'roll', operationId: 'op-1' }),
      ]);
      assert.equal(dupA.ok, true);
      assert.equal(dupB.ok, true);
      assert.equal(dupA.revision, dupB.revision);
      assert.deepEqual(dupA.data, dupB.data);
      assert.equal(h1.received.get('s1')?.length, 1);
      assert.equal(h1.received.get('s2')?.length, 1);
      assert.deepEqual(h1.received.get('s1')?.[0]?.payload, h1.received.get('s2')?.[0]?.payload);
      // Private area player must NOT receive public roll.
      assert.equal(h1.received.get('s3')?.length, 0);

      // Concurrent rolls by two clients yield distinct ordered revisions.
      const [r1, r2] = await Promise.all([
        h1.host.handleRequest(c1, { pluginId: 'random', zoneId: 'public-dice', op: 'command', command: 'roll', operationId: 'op-2' }),
        h1.host.handleRequest(c2, { pluginId: 'random', zoneId: 'public-dice', op: 'command', command: 'roll', operationId: 'op-3' }),
      ]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.notEqual(r1.revision, r2.revision);
      assert.equal(h1.received.get('s1')?.length, 3);
      assert.equal(h1.received.get('s2')?.length, 3);

      // Private roll stays inside room-a.
      const privRoll = await h1.host.handleRequest(c3, { pluginId: 'random', zoneId: 'private-dice', op: 'command', command: 'roll', operationId: 'op-priv' });
      assert.equal(privRoll.ok, true);
      assert.equal(h1.received.get('s3')?.length, 1);
      assert.equal(h1.received.get('s1')?.length, 3);
      assert.equal(h1.received.get('s2')?.length, 3);

      // Player moving out of zone cannot roll.
      const p2 = h1.state.players.get('s2')!;
      p2.x = 120;
      p2.y = 120;
      const outRes = await h1.host.handleRequest(c2, { pluginId: 'random', zoneId: 'public-dice', op: 'command', command: 'roll', operationId: 'op-out' });
      assert.equal(outRes.ok, false);
      assert.equal(outRes.code, 'OUT_OF_ZONE');

      h1.host.dispose();

      // Recreating the room resets in-memory history.
      const h2 = makeHarness(db);
      h2.addPlayer('s1', 'u1', '小雨', 360, 360);
      const reopened = await h2.host.handleRequest(h2.clients.get('s1')!, { pluginId: 'random', zoneId: 'public-dice', op: 'open' });
      assert.equal(reopened.ok, true);
      assert.equal(parseRandomSnapshot(reopened.data)?.history.length, 0);
      h2.host.dispose();
    } finally {
      db.close();
    }
  });
});

describe('random client plugin lifecycle', () => {
  class MockClassList {
    private readonly set = new Set<string>();
    add(...names: string[]) { for (const name of names) this.set.add(name); }
    remove(...names: string[]) { for (const name of names) this.set.delete(name); }
    toggle(name: string, force?: boolean) {
      if (force === undefined) {
        if (this.set.has(name)) { this.set.delete(name); return false; }
        this.set.add(name); return true;
      }
      if (force) this.set.add(name); else this.set.delete(name);
      return force;
    }
    contains(name: string) { return this.set.has(name); }
  }

  class MockElement {
    tagName: string;
    className = '';
    textContent = '';
    hidden = false;
    disabled = false;
    type = '';
    scrollTop = 0;
    offsetWidth = 0;
    innerHTML = '';
    children: MockElement[] = [];
    attributes = new Map<string, string>();
    listeners = new Map<string, Array<() => void>>();
    classList = new MockClassList();
    ownerDocument: MockDocument;

    constructor(tagName: string, doc: MockDocument) {
      this.tagName = tagName;
      this.ownerDocument = doc;
    }
    append(...nodes: unknown[]) {
      for (const node of nodes) {
        if (node instanceof MockElement) this.children.push(node);
      }
    }
    replaceChildren(...nodes: unknown[]) {
      this.children = [];
      this.append(...nodes);
    }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    getAttribute(name: string) { return this.attributes.get(name); }
    addEventListener(type: string, fn: () => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    click() {
      if (this.disabled) return;
      for (const fn of this.listeners.get('click') ?? []) fn();
    }
    find(predicate: (el: MockElement) => boolean): MockElement | undefined {
      if (predicate(this)) return this;
      for (const child of this.children) {
        const hit = child.find(predicate);
        if (hit) return hit;
      }
      return undefined;
    }
  }

  class MockDocument {
    createElement(tag: string) { return new MockElement(tag, this); }
    createElementNS(_ns: string, tag: string) { return new MockElement(tag, this); }
  }

  const flush = () => new Promise(resolve => setTimeout(resolve, 0));

  test('opens without auto-rolling, deduplicates rapid clicks and broadcast-before-response, and triggers resync on gap', async () => {
    const doc = new MockDocument();
    const body = doc.createElement('div');
    const titles: string[] = [];
    const subtitles: string[] = [];
    const statuses: string[] = [];
    const controls: ClientPluginModalControls = {
      setTitle: title => titles.push(title),
      setSubtitle: sub => subtitles.push(sub),
      setStatus: status => statuses.push(status),
      close: () => {},
    };

    const eventListeners = new Set<(event: PluginEventMessage) => void>();
    let commandCalls = 0;
    let resyncCalls = 0;
    let resolveCommand!: (res: PluginResponse) => void;
    const config = { mode: 'dice' as const, count: 2, sides: 6, min: 1, max: 100 };

    const ctx: ClientPluginContext = {
      pluginId: 'random',
      signal: new AbortController().signal,
      zone: makeZone({ properties: { title: '骰子桌', mode: 'dice', count: 2, sides: 6 } }),
      assetUrl: path => path,
      open: async () => ({
        ok: true,
        revision: 0,
        data: { config, history: [] },
      }),
      resync: async () => {
        resyncCalls += 1;
        return {
          ok: true,
          revision: 3,
          data: {
            config,
            history: [
              { revision: 3, mode: 'dice', values: [5, 5], total: 10, actorName: '乙', createdAt: 3000 },
              { revision: 2, mode: 'dice', values: [2, 3], total: 5, actorName: '甲', createdAt: 2000 },
              { revision: 1, mode: 'dice', values: [4, 6], total: 10, actorName: '小雨', createdAt: 1000 },
            ],
          },
        };
      },
      command: () => {
        commandCalls += 1;
        return new Promise<PluginResponse>(resolve => {
          resolveCommand = resolve;
        });
      },
      closeSession: async () => {},
      onEvent: listener => {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
      serverNow: () => Date.now(),
      isConnected: () => true,
    };

    const unmount = randomClient.mount(
      body as unknown as HTMLElement,
      controls,
      ctx,
    );
    await flush();

    assert.equal(commandCalls, 0, 'opening panel must not auto-roll');
    assert.equal(titles.at(-1), '骰子桌');
    assert.equal(subtitles.at(-1), '2D6');

    const actionBtn = body.find(el => el.className === 'random-plugin-primary')!;
    const historyToggle = body.find(el => el.className === 'random-plugin-history-toggle')!;
    const historyPanel = body.find(el => el.className === 'random-plugin-history-panel')!;
    const historyCount = body.find(el => el.className === 'random-plugin-history-count')!;
    const stageContent = body.find(el => el.className === 'random-plugin-stage-content')!;

    // Initial ready state shows no fictional total.
    assert.equal(stageContent.find(el => el.className === 'random-plugin-total'), undefined);
    assert.equal(historyCount.textContent, '0');

    // Rapid double click sends only one command.
    actionBtn.click();
    actionBtn.click();
    assert.equal(commandCalls, 1);
    assert.equal(actionBtn.disabled, true);

    // Broadcast arrives BEFORE command response.
    const rev1Payload = {
      result: { revision: 1, mode: 'dice', values: [4, 6], total: 10, actorName: '小雨', createdAt: 1000 },
      prevRevision: 0,
    };
    for (const listener of eventListeners) {
      listener({
        pluginId: 'random',
        mapId: 'lobby',
        zoneId: 'random-desk',
        resourceId: 'desk-dice',
        revision: 1,
        event: RANDOM_EVENT_ROLLED,
        payload: rev1Payload,
      });
    }
    assert.equal(historyCount.textContent, '1');
    assert.equal(stageContent.find(el => el.className === 'random-plugin-total')?.textContent, '10');

    // Late command response for same revision deduplicates.
    resolveCommand({ ok: true, revision: 1, data: { ...rev1Payload, config } });
    await flush();
    assert.equal(historyCount.textContent, '1');
    assert.equal(actionBtn.disabled, false);

    // Expanding history does not replay pop animation.
    stageContent.classList.remove('is-pop');
    historyToggle.click();
    assert.equal(historyPanel.hidden, false);
    assert.equal(historyToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(stageContent.classList.contains('is-pop'), false);

    // Gap (revision 3 arrives with prevRevision=2 while contiguous=1) triggers resync.
    for (const listener of eventListeners) {
      listener({
        pluginId: 'random',
        mapId: 'lobby',
        zoneId: 'random-desk',
        resourceId: 'desk-dice',
        revision: 3,
        event: RANDOM_EVENT_ROLLED,
        payload: {
          result: { revision: 3, mode: 'dice', values: [5, 5], total: 10, actorName: '乙', createdAt: 3000 },
          prevRevision: 2,
        },
      });
    }
    await flush();
    assert.equal(resyncCalls, 1);
    assert.equal(historyCount.textContent, '3');

    assert.equal(statuses.at(-1), '');
    unmount?.();
  });

  test('default D6 and non-pip modes avoid redundant stage labels', async () => {
    const mountWith = async (
      properties: Record<string, unknown>,
      config: { mode: 'dice' | 'coin' | 'integer'; count: number; sides: number; min: number; max: number },
      result: { revision: number; mode: 'dice' | 'coin' | 'integer'; values: number[]; total?: number; actorName: string; createdAt: number },
    ) => {
      const doc = new MockDocument();
      const body = doc.createElement('div');
      const subtitles: string[] = [];
      const controls: ClientPluginModalControls = {
        setTitle: () => {},
        setSubtitle: sub => subtitles.push(sub),
        setStatus: () => {},
        close: () => {},
      };
      const ctx: ClientPluginContext = {
        pluginId: 'random',
        signal: new AbortController().signal,
        zone: makeZone({ properties }),
        assetUrl: path => path,
        open: async () => ({ ok: true, revision: 0, data: { config, history: [] } }),
        resync: async () => ({ ok: true, revision: 0, data: { config, history: [] } }),
        command: async () => ({ ok: true, revision: result.revision, data: { result, prevRevision: 0, config } }),
        closeSession: async () => {},
        onEvent: () => () => {},
        serverNow: () => Date.now(),
        isConnected: () => true,
      };
      const unmount = randomClient.mount(body as unknown as HTMLElement, controls, ctx);
      await flush();
      return { body, subtitles, unmount };
    };

    // Default D6: pip face + point readout, short ready hint.
    const d6 = await mountWith(
      {},
      { mode: 'dice', count: 1, sides: 6, min: 1, max: 100 },
      { revision: 1, mode: 'dice', values: [4], total: 4, actorName: '小雨', createdAt: 1000 },
    );
    assert.equal(d6.subtitles.at(-1), '1D6');
    assert.equal(d6.body.find(el => el.className === 'random-plugin-hint')?.textContent, '等待掷骰');
    d6.body.find(el => el.className === 'random-plugin-primary')?.click();
    await flush();
    assert.ok(d6.body.find(el => el.getAttribute('class') === 'random-plugin-die-svg'));
    assert.equal(d6.body.find(el => el.className === 'random-plugin-total')?.textContent, '4 点');
    assert.equal(d6.body.find(el => el.className === 'random-plugin-equation'), undefined);
    d6.unmount?.();

    // Single D20: numeric die chip only, no redundant "17 点".
    const d20 = await mountWith(
      { mode: 'dice', count: 1, sides: 20 },
      { mode: 'dice', count: 1, sides: 20, min: 1, max: 100 },
      { revision: 1, mode: 'dice', values: [17], total: 17, actorName: '小雨', createdAt: 1000 },
    );
    d20.body.find(el => el.className === 'random-plugin-primary')?.click();
    await flush();
    assert.equal(d20.body.find(el => el.className === 'random-plugin-die')?.textContent, '17');
    assert.equal(d20.body.find(el => el.className === 'random-plugin-total'), undefined);
    d20.unmount?.();

    // Multi D20: equation is already visible in chip row, so no duplicate equation line.
    const multiD20 = await mountWith(
      { mode: 'dice', count: 2, sides: 20 },
      { mode: 'dice', count: 2, sides: 20, min: 1, max: 100 },
      { revision: 1, mode: 'dice', values: [12, 17], total: 29, actorName: '小雨', createdAt: 1000 },
    );
    multiD20.body.find(el => el.className === 'random-plugin-primary')?.click();
    await flush();
    assert.equal(multiD20.body.find(el => el.className === 'random-plugin-equation'), undefined);
    assert.equal(multiD20.body.find(el => el.className === 'random-plugin-total')?.textContent, '29');
    multiD20.unmount?.();

    // Integer: header already shows range, so no redundant range caption in stage.
    const intRun = await mountWith(
      { mode: 'integer', min: 1, max: 100 },
      { mode: 'integer', count: 1, sides: 6, min: 1, max: 100 },
      { revision: 1, mode: 'integer', values: [42], actorName: '小雨', createdAt: 1000 },
    );
    intRun.body.find(el => el.className === 'random-plugin-primary')?.click();
    await flush();
    assert.equal(intRun.body.find(el => el.className === 'random-plugin-integer')?.textContent, '42');
    assert.equal(intRun.body.find(el => el.className === 'random-plugin-range-caption'), undefined);
    intRun.unmount?.();
  });

  test('server prepare rejects zones sharing (spaceId, resourceId) with conflicting configs', () => {
    const z1 = makeZone({ id: 'r1', resourceId: 'shared-dice', properties: { mode: 'dice', sides: 6 } });
    const z2 = makeZone({ id: 'r2', resourceId: 'shared-dice', properties: { mode: 'dice', sides: 20 } });
    assert.throws(
      () => randomServer.prepare?.({
        config: {},
        hostOrigin: 'http://localhost:5173',
        references: [
          { spaceId: 'main', mapId: 'lobby', privateAreaId: '', zone: z1 },
          { spaceId: 'main', mapId: 'lobby', privateAreaId: '', zone: z2 },
        ],
      }),
      /conflicting configurations/,
    );
  });

  test('parseRandomRollPayload rejects malformed config instead of silently dropping it', () => {
    assert.equal(
      parseRandomRollPayload({
        result: { revision: 1, mode: 'dice', values: [4], total: 4, actorName: '小雨', createdAt: 1000 },
        prevRevision: 0,
        config: { mode: 'invalid', count: 1, sides: 6, min: 1, max: 100 },
      }),
      null,
    );
  });
});
