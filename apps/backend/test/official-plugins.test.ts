import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SpaceState } from '@impartation/shared';
import { parseJukeboxProperties, parseRandomProperties } from '@impartation/shared/official-plugins';
import { createTestMap, createTestVisual, visualObjectProperty, type TiledObject } from '../../../packages/shared/test-fixtures/world.js';
import { openDatabase } from '../src/database.js';
import { buildInteractionDefinitions, createPluginRegistry, scanPluginsStatic } from '../src/plugins/loader.js';
import { PluginRoomHost } from '../src/plugins/room-host.js';
import { preparePlugins } from '../src/plugins/world-validation.js';
import { loadWorldRegistry } from '../src/world-loader.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const tilesPng = join(repoRoot, 'assets/maps/tiles.png');

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'impartation-official-plugins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function buildMap(extraZones: TiledObject[] = [], extraVisuals: TiledObject[] = [], stripWeb = true) {
  const map = createTestMap();
  if (stripWeb) {
    map.layers[3].objects = map.layers[3].objects.filter(obj => obj.class !== 'web');
    const keptVisualIds = new Set(
      map.layers[3].objects.flatMap(obj =>
        (obj.properties ?? []).filter(p => p.name === 'visualObjectId').map(p => Number(p.value)),
      ),
    );
    map.layers[4].objects = map.layers[4].objects.filter(obj => keptVisualIds.has(obj.id));
  }
  map.layers[3].objects.push(...extraZones);
  map.layers[4].objects.push(...extraVisuals);
  return map;
}

function writePublishedPlugin(
  baseDir: string,
  id: string,
  zoneKinds: string[],
  serverSource: string,
) {
  const dir = join(baseDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
    id,
    name: id,
    author: 'Tester',
    version: '2.0.0',
    apiVersion: 2,
    zoneKinds,
    server: true,
    client: { label: id, load: 'interaction', style: false },
  }));
  writeFileSync(join(dir, 'server.js'), serverSource);
  writeFileSync(join(dir, 'client.js'), 'export default { mount() {} };');
  return dir;
}

test('parseRandomProperties applies defaults and validates all bounds and types strictly', () => {
  assert.deepEqual(parseRandomProperties({}), {
    mode: 'dice',
    count: 1,
    sides: 6,
    min: 1,
    max: 100,
  });

  assert.deepEqual(
    parseRandomProperties({
      resourceId: 'dice-1',
      visualObjectId: 101,
      mode: 'integer',
      count: 10,
      sides: 100,
      min: -1_000_000,
      max: 1_000_000,
    }),
    { mode: 'integer', count: 10, sides: 100, min: -1_000_000, max: 1_000_000 },
  );

  assert.deepEqual(parseRandomProperties({ mode: 'coin', min: 5, max: 5 }), {
    mode: 'coin',
    count: 1,
    sides: 6,
    min: 5,
    max: 5,
  });

  // String sides must fail (no coercion).
  assert.throws(() => parseRandomProperties({ sides: '6' }), /"sides"/);
  assert.throws(() => parseRandomProperties({ sides: 1 }), /"sides"/);
  assert.throws(() => parseRandomProperties({ sides: 101 }), /"sides"/);
  assert.throws(() => parseRandomProperties({ sides: 4.5 }), /"sides"/);

  // Count bounds & type.
  assert.throws(() => parseRandomProperties({ count: '2' }), /"count"/);
  assert.throws(() => parseRandomProperties({ count: 0 }), /"count"/);
  assert.throws(() => parseRandomProperties({ count: 11 }), /"count"/);
  assert.throws(() => parseRandomProperties({ count: 1.5 }), /"count"/);

  // Mode validation.
  assert.throws(() => parseRandomProperties({ mode: 'spin' }), /"mode"/);
  assert.throws(() => parseRandomProperties({ mode: '' }), /"mode"/);
  assert.throws(() => parseRandomProperties({ mode: 1 }), /"mode"/);

  // Min/max bounds and inverted range.
  assert.throws(() => parseRandomProperties({ min: -1_000_001 }), /"min"/);
  assert.throws(() => parseRandomProperties({ max: 1_000_001 }), /"max"/);
  assert.throws(() => parseRandomProperties({ min: '1' }), /"min"/);
  assert.throws(() => parseRandomProperties({ max: '100' }), /"max"/);
  assert.throws(() => parseRandomProperties({ min: 50, max: 10 }), /"min"\/"max"/);
  assert.throws(() => parseRandomProperties({ min: 101 }), /"min"\/"max"/);
});

test('parseJukeboxProperties applies defaults and validates collection name and radiusTiles', () => {
  assert.deepEqual(parseJukeboxProperties({}), {
    collection: 'default',
    radiusTiles: 10,
  });

  assert.deepEqual(
    parseJukeboxProperties({
      resourceId: 'jb-1',
      visualObjectId: 202,
      collection: 'cafe_lofi-2',
      radiusTiles: 0,
    }),
    { collection: 'cafe_lofi-2', radiusTiles: 0 },
  );

  assert.deepEqual(parseJukeboxProperties({ collection: '咖啡厅', radiusTiles: 64 }), {
    collection: '咖啡厅',
    radiusTiles: 64,
  });

  assert.deepEqual(parseJukeboxProperties({ collection: 'vol.1' }), {
    collection: 'vol.1',
    radiusTiles: 10,
  });

  for (const bad of ['', ' ', 'cafe ', '.', '..', '.hidden', '../outside', 'a/b', 'a\\b', 'a?b', '__proto__', 'constructor', 'prototype', 'a'.repeat(65), 123]) {
    assert.throws(() => parseJukeboxProperties({ collection: bad }), /"collection"/, `Expected invalid collection: ${String(bad)}`);
  }

  for (const bad of [-0.1, -1, 64.1, 65, Number.NaN, Number.POSITIVE_INFINITY, '10', null]) {
    assert.throws(() => parseJukeboxProperties({ radiusTiles: bad }), /"radiusTiles"/, `Expected invalid radiusTiles: ${String(bad)}`);
  }
});

test('on-demand loading skips unreferenced official and external plugins and scopes room instances per Space', async t => {
  const root = scratch(t);
  const officialDir = join(root, 'official');
  const world = join(root, 'world');
  mkdirSync(officialDir, { recursive: true });
  mkdirSync(join(world, 'plugins'), { recursive: true });
  copyFileSync(tilesPng, join(world, 'tiles.png'));

  const createLogPath = join(root, 'created.log');
  const unreferencedOfficialMarker = join(root, 'unreferenced-official.marker');
  const unreferencedExternalMarker = join(root, 'unreferenced-external.marker');

  // Official plugin A IS referenced in space-with-plugin ONLY.
  writePublishedPlugin(officialDir, 'random', ['random'], `
    import { appendFileSync } from 'node:fs';
    export default {
      validateZone(zone) {
        if (!zone.resourceId) throw new Error('missing resourceId');
      },
      prepare({ references }) {
        return { refCount: references.length };
      },
      create({ spaceId }) {
        appendFileSync(${JSON.stringify(createLogPath)}, spaceId + '\\n');
        return {};
      },
    };
  `);

  // Official plugin B is NOT referenced anywhere -> must NEVER be imported or executed.
  writePublishedPlugin(officialDir, 'unused-official', ['unusedOfficial'], `
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(unreferencedOfficialMarker)}, 'executed');
    throw new Error('Unreferenced official plugin must not execute');
  `);

  // External plugin C is enabled via ENABLED_PLUGINS, but NOT referenced -> must NEVER be imported or executed.
  writePublishedPlugin(join(world, 'plugins'), 'unused-external', ['unusedExternal'], `
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(unreferencedExternalMarker)}, 'executed');
    throw new Error('Unreferenced external plugin must not execute');
  `);

  const mapWithPlugin = buildMap(
    [{
      id: 90, name: 'dice-table', class: 'random', x: 320, y: 360, width: 32, height: 32,
      properties: [{ name: 'resourceId', type: 'string', value: 'dice-1' }, visualObjectProperty(190)],
    }],
    [createTestVisual(190, { x: 336, y: 376 })],
  );
  const mapWithoutPlugin = buildMap();

  writeFileSync(join(world, 'with-plugin.tmj'), JSON.stringify(mapWithPlugin));
  writeFileSync(join(world, 'without-plugin.tmj'), JSON.stringify(mapWithoutPlugin));
  writeFileSync(join(world, 'registry.json'), JSON.stringify({
    maps: [
      { id: 'map-a', file: 'with-plugin.tmj', defaultSpawn: 'default' },
      { id: 'map-b', file: 'without-plugin.tmj', defaultSpawn: 'default' },
    ],
    spaces: [
      { id: 'space-a', name: 'Space A', cover: 'tiles.png', initialMap: 'map-a', maps: ['map-a'] },
      { id: 'space-b', name: 'Space B', cover: 'tiles.png', initialMap: 'map-b', maps: ['map-b'] },
    ],
  }));

  const scanned = scanPluginsStatic(world, ['unused-external'], { officialPluginsDir: officialDir });
  assert.deepEqual(scanned.map(p => p.manifest.id), ['random', 'unused-official', 'unused-external']);
  const registryState = createPluginRegistry(scanned);
  const definitions = buildInteractionDefinitions(scanned);
  const { registry } = loadWorldRegistry(join(world, 'registry.json'), definitions, { worldRoot: world });

  // Neither unreferenced plugin executed before or during preparePlugins.
  await preparePlugins(registryState, registry, 'http://localhost:5173');
  assert.equal(existsSync(unreferencedOfficialMarker), false);
  assert.equal(existsSync(unreferencedExternalMarker), false);

  // Only the referenced plugin is loaded and exposed in manifestResponse.
  assert.deepEqual([...registryState.plugins.keys()], ['random']);
  assert.deepEqual(registryState.manifestResponse.plugins.map(p => p.id), ['random']);
  assert.deepEqual([...(registryState.spacePlugins?.get('space-a') ?? [])], ['random']);
  assert.deepEqual([...(registryState.spacePlugins?.get('space-b') ?? [])], []);

  // Room host creates the plugin instance ONLY in space-a, NOT in space-b.
  const database = openDatabase(':memory:');
  t.after(() => database.close());
  const clock = { setTimeout: () => ({ clear() {} }), setInterval: () => ({ clear() {} }) };
  const hostA = new PluginRoomHost({
    spaceId: 'space-a',
    maps: new Map(registry.maps.map(m => [m.id, m])),
    state: new SpaceState(),
    database,
    clock,
    plugins: registryState,
    authorize: async () => undefined,
    getClient: () => undefined,
    getConnectionGeneration: () => 0,
  });
  const hostB = new PluginRoomHost({
    spaceId: 'space-b',
    maps: new Map(registry.maps.map(m => [m.id, m])),
    state: new SpaceState(),
    database,
    clock,
    plugins: registryState,
    authorize: async () => undefined,
    getClient: () => undefined,
    getConnectionGeneration: () => 0,
  });

  hostA.initialize();
  hostB.initialize();
  t.after(() => { hostA.dispose(); hostB.dispose(); });

  assert.equal(readFileSync(createLogPath, 'utf8'), 'space-a\n');
});

test('official plugin scanner rejects unexpected source files in published official directory', t => {
  const root = scratch(t);
  const officialDir = join(root, 'official');
  const world = join(root, 'world');
  mkdirSync(officialDir, { recursive: true });
  mkdirSync(world, { recursive: true });

  const dir = writePublishedPlugin(officialDir, 'web', ['web'], 'export default { create() { return {}; } };');
  writeFileSync(join(dir, 'server.ts'), 'export default {};');
  assert.throws(
    () => scanPluginsStatic(world, [], { officialPluginsDir: officialDir }),
    /Published official plugin "web" contains unexpected file "server\.ts"/,
  );
});

test('startup preparePlugins rejects unregistered zone kinds and invalid official properties with map and object context', async t => {
  const root = scratch(t);
  const officialDir = join(root, 'official');
  const world = join(root, 'world');
  mkdirSync(officialDir, { recursive: true });
  mkdirSync(world, { recursive: true });
  copyFileSync(tilesPng, join(world, 'tiles.png'));
  writePublishedPlugin(officialDir, 'random', ['random'], 'export default { create() { return {}; } };');

  const writeSingleMapWorld = (zone: TiledObject) => {
    const map = buildMap([zone], [createTestVisual(190, { x: 336, y: 376 })]);
    writeFileSync(join(world, 'lobby.tmj'), JSON.stringify(map));
    writeFileSync(join(world, 'registry.json'), JSON.stringify({
      maps: [{ id: 'lobby', file: 'lobby.tmj', defaultSpawn: 'default' }],
      spaces: [{ id: 'main', name: 'Main', cover: 'tiles.png', initialMap: 'lobby', maps: ['lobby'] }],
    }));
  };

  // Unregistered kind.
  writeSingleMapWorld({
    id: 90, name: 'mystery-desk', class: 'unregisteredPlugin', x: 320, y: 360, width: 32, height: 32,
    properties: [{ name: 'resourceId', type: 'string', value: 'm1' }, visualObjectProperty(190)],
  });
  const scanned = scanPluginsStatic(world, [], { officialPluginsDir: officialDir });
  const registryState = createPluginRegistry(scanned);
  const { registry } = loadWorldRegistry(join(world, 'registry.json'), buildInteractionDefinitions(scanned), { worldRoot: world });
  await assert.rejects(
    preparePlugins(registryState, registry, 'http://localhost:5173'),
    /Unregistered interaction kind "unregisteredPlugin" on object "mystery-desk" in map "lobby".*ENABLED_PLUGINS/,
  );

  // Invalid official random property (sides as string).
  writeSingleMapWorld({
    id: 90, name: 'bad-dice', class: 'random', x: 320, y: 360, width: 32, height: 32,
    properties: [
      { name: 'resourceId', type: 'string', value: 'd1' },
      { name: 'sides', type: 'string', value: '6' },
      visualObjectProperty(190),
    ],
  });
  const loadedBad = loadWorldRegistry(join(world, 'registry.json'), buildInteractionDefinitions(scanned), { worldRoot: world });
  await assert.rejects(
    preparePlugins(createPluginRegistry(scanned), loadedBad.registry, 'http://localhost:5173'),
    /Map "lobby", object "bad-dice" \(random\).*"sides"/,
  );

  // Conflicting random configs on same resourceId in one Space fail statically.
  const mapConflictRandom = buildMap(
    [
      {
        id: 90, name: 'dice-a', class: 'random', x: 320, y: 360, width: 32, height: 32,
        properties: [{ name: 'resourceId', type: 'string', value: 'shared-rng' }, { name: 'sides', type: 'float', value: 6 }, visualObjectProperty(190)],
      },
      {
        id: 91, name: 'dice-b', class: 'random', x: 360, y: 360, width: 32, height: 32,
        properties: [{ name: 'resourceId', type: 'string', value: 'shared-rng' }, { name: 'sides', type: 'float', value: 20 }, visualObjectProperty(191)],
      },
    ],
    [createTestVisual(190, { x: 336, y: 376 }), createTestVisual(191, { x: 376, y: 376 })],
  );
  writeFileSync(join(world, 'lobby.tmj'), JSON.stringify(mapConflictRandom));
  const loadedConflictRandom = loadWorldRegistry(join(world, 'registry.json'), buildInteractionDefinitions(scanned), { worldRoot: world });
  await assert.rejects(
    preparePlugins(createPluginRegistry(scanned), loadedConflictRandom.registry, 'http://localhost:5173'),
    /Plugin "random" resource "shared-rng" in Space "main" has conflicting configurations/,
  );
});
