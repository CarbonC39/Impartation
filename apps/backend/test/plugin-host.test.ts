import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { matchMaker } from '@colyseus/core';
import { Client, type Room } from '@colyseus/sdk';
import '@colyseus/testing';
import { WebSocketClient } from '@colyseus/ws-transport';
import {
  CORE_RESERVED_ZONE_KINDS, Player, pluginIdSchema, pluginManifestResponseSchema, pluginManifestSchema, SPACE_REPLACED_CLOSE_CODE,
  SpaceState,
  type PluginEventMessage, type PluginManifest, type PluginRequest, type PluginResponse, type PluginStageParticipant,
  type RegisteredMap, type ServerPluginModule,
} from '@impartation/shared';
import { createTestMap, createTestVisual, visualObjectProperty } from '../../../packages/shared/test-fixtures/world.js';
import { loadConfig } from '../src/config-schema.js';
import { openDatabase } from '../src/database.js';
import { normalizeWebToolsConfig } from '../src/interactions/web/config.js';
import {
  buildInteractionDefinitions, loadEnabledPlugins, scanPluginsStatic, DEFAULT_OFFICIAL_PLUGINS_DIR,
  MAX_PLUGIN_ASSETS_PER_PLUGIN, MAX_PLUGIN_CLIENT_BYTES, MAX_PLUGIN_PACKAGE_BYTES, MAX_PLUGIN_SERVER_BYTES,
  MAX_PLUGIN_STYLE_BYTES, MAX_TOTAL_PLUGINS_BYTES,
  readPluginConfig, type LoadedPlugin,
} from '../src/plugins/loader.js';
import type { SpaceClient } from '../src/interactions/context.js';
import { PluginRoomHost } from '../src/plugins/room-host.js';
import { preparePlugins } from '../src/plugins/world-validation.js';
import type { SpaceRoom } from '../src/rooms/SpaceRoom.js';
import { loadWorldRegistry } from '../src/world-loader.js';
import { runWorldCli } from '../src/world-cli.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const origin = 'http://localhost:5173';
const pollRequest = { pluginId: 'poll', zoneId: 'poll-desk' };
const webRequest = { pluginId: 'web', zoneId: 'web-desk' };
const privatePollRequest = { ...pollRequest, zoneId: 'private-poll' };
const privateWebRequest = { ...webRequest, zoneId: 'private-web' };
const webTool = { resourceId: 'desk-browser', url: 'https://tools.example/embed', mode: 'embed' };
const manifestBase = { name: 'Poll', author: 'Test Author', apiVersion: 2, version: '1', zoneKinds: ['pollZone'], server: true };
const client = { label: 'Open poll', load: 'interaction', style: true } as const;

function scratch(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'impartation-plugin-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writePlugin(world: string, id: string, overrides: Partial<PluginManifest> = {}) {
  const path = join(world, 'plugins', id);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'manifest.json'), JSON.stringify({ ...manifestBase, id, ...overrides }));
  return path;
}

test('enabled plugin configuration preserves order and validates IDs', () => {
  assert.deepEqual(loadConfig({}).config.enabledPlugins, []);
  assert.deepEqual(loadConfig({ ENABLED_PLUGINS: ' second, ,first, second ' }).config.enabledPlugins, ['second', 'first']);
  assert.throws(() => loadConfig({ ENABLED_PLUGINS: 'poll,../other' }), /Invalid plugin ID/);
  assert.deepEqual(loadConfig({ ENABLED_PLUGINS: 'poll,io.example.poll' }).config.enabledPlugins, ['poll', 'io.example.poll']);

  const maxSegment = `a${'b'.repeat(61)}c`;
  assert.equal(maxSegment.length, 63);
  for (const valid of ['a', 'a.b', 'web', 'club-poll', 'jukebox', 'fixture.editor', 'io.example.poll', maxSegment, `${maxSegment}.${maxSegment}`]) {
    assert.equal(pluginIdSchema.safeParse(valid).success, true, `Expected valid plugin ID: ${valid}`);
  }
  for (const invalid of [
    '', '1abc', '-abc', 'a-', 'a.-b', 'a.b-', 'a.--', 'a.1b', 'a..b', '.a', 'a.', 'A.b',
    'a'.repeat(64), `ok.${'a'.repeat(64)}`, `${'a'.repeat(63)}.${'b'.repeat(63)}.c`,
  ]) {
    assert.equal(pluginIdSchema.safeParse(invalid).success, false, `Expected invalid plugin ID: ${invalid}`);
  }
});

test('v2 manifests require attribution and validate optional public repository URLs', () => {
  const manifest = { ...manifestBase, id: 'io.example.poll' };
  assert.equal(pluginManifestSchema.parse({ ...manifest, author: '  Alice  ' }).author, 'Alice');
  for (const author of [undefined, ' ', 'a'.repeat(81)]) {
    assert.equal(pluginManifestSchema.safeParse({ ...manifest, author }).success, false);
  }
  for (const repository of ['x', 'http://example.com/poll', 'https://token@example.com/poll',
    'https://example.com/poll?', 'https://example.com/poll#', `https://example.com/${'a'.repeat(2048)}`]) {
    assert.equal(pluginManifestSchema.safeParse({ ...manifest, repository }).success, false);
  }
  assert.equal(pluginManifestSchema.parse({ ...manifest, repository: 'https://example.com/poll' }).repository, 'https://example.com/poll');
  assert.equal(pluginManifestSchema.safeParse({ ...manifest, id: 'a'.repeat(129) }).success, false);
  assert.equal(pluginManifestSchema.safeParse({ ...manifest, server: false }).success, false);
});

test('official plugins are discovered from plugins/dist with zero env vars and reject conflicting world packages', async t => {
  const world = scratch(t);
  const configDir = join(world, 'plugins', 'web');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), '{}');
  const { config } = loadConfig({ WORLD_DIR: world });
  const scannedIds = scanPluginsStatic(world, config.enabledPlugins).map(plugin => plugin.manifest.id);
  assert.ok(scannedIds.includes('web'));
  const loaded = await loadEnabledPlugins(world, config.enabledPlugins);
  assert.equal(loaded.zoneKindToPlugin.get('web'), loaded.plugins.get('web'));
  assert.equal(typeof loaded.plugins.get('web')?.server?.create, 'function');
  assert.match(loaded.plugins.get('web')?.descriptor.clientUrl ?? '', /^\/api\/plugins\/web\/client\.js/);
  assert.throws(() => scanPluginsStatic(world, ['web']), /Duplicate plugin ID "web"/);
  writeFileSync(join(configDir, 'manifest.json'), '{}');
  assert.throws(() => scanPluginsStatic(world, []), /Duplicate plugin ID "web"/);
});

test('web plugin reads its config file and enforces the host origin guard', t => {
  const world = scratch(t);
  assert.deepEqual(normalizeWebToolsConfig(readPluginConfig(world, 'web') ?? {}), []);

  const configDir = join(world, 'plugins', 'web');
  mkdirSync(configDir, { recursive: true });
  const file = join(configDir, 'config.json');
  const hostOrigin = new URL(loadConfig({ IDENTITY_BASE_URL: 'https://workspace.example/auth' }).config.IDENTITY_BASE_URL).origin;
  const entry = { mode: 'embed', url: 'https://tools.example/embed', allowSameOrigin: true };
  for (const config of [{ tools: { 'desk-browser': entry } }, { 'desk-browser': entry }]) {
    writeFileSync(file, JSON.stringify(config));
    assert.deepEqual(normalizeWebToolsConfig(readPluginConfig(world, 'web') ?? {}, hostOrigin), [{ resourceId: 'desk-browser', ...entry }]);
  }
  const sameOrigin = JSON.stringify({ 'desk-browser': { ...entry, url: 'https://workspace.example:443/tool' } });
  writeFileSync(file, sameOrigin);
  assert.throws(() => normalizeWebToolsConfig(readPluginConfig(world, 'web') ?? {}, hostOrigin), /allowSameOrigin cannot be enabled.*Impartation host origin/);
});

test('the identical web package and its world configuration work from both plugin roots', async t => {
  const world = scratch(t);
  const emptyOfficial = scratch(t);
  writeWorld(world);
  const webRegistryPath = join(world, 'web-only-registry.json');
  writeFileSync(webRegistryPath, JSON.stringify({
    maps: [{ id: 'annex', file: 'annex.tmj', defaultSpawn: 'default' }],
    spaces: [{ id: 'main', name: 'Main', cover: 'tiles.png', initialMap: 'annex', maps: ['annex'] }],
  }));
  const privateOverride = 'https://workspace.example/tool';
  const webDirectory = join(world, 'plugins', 'web');
  mkdirSync(webDirectory, { recursive: true });
  const configFile = join(webDirectory, 'config.json');
  const config = (url: string) => ({ tools: { [webTool.resourceId]: { mode: 'embed', url, allowSameOrigin: true } } });
  const hostOrigin = 'https://workspace.example';
  for (const source of ['official', 'world'] as const) {
    if (source === 'world') {
      for (const file of ['manifest.json', 'client.js', 'server.js', 'style.css']) {
        copyFileSync(join(DEFAULT_OFFICIAL_PLUGINS_DIR, 'web', file), join(webDirectory, file));
      }
    }
    const selected = source === 'world' ? ['web'] : [];
    const options = source === 'official' ? {} : { officialPluginsDir: emptyOfficial };
    const env = { IDENTITY_BASE_URL: hostOrigin };
    writeFileSync(configFile, JSON.stringify(config(privateOverride)));
    if (source === 'official') {
      assert.match((await runWorldCli(['--registry', webRegistryPath], env)).stderr, /allowSameOrigin cannot be enabled/);
    }
    writeFileSync(configFile, JSON.stringify(config(webTool.url)));
    const loaded = await loadEnabledPlugins(world, selected, options);
    const { registry } = loadWorldRegistry(webRegistryPath, buildInteractionDefinitions(loaded.plugins.values()), { worldRoot: world });
    await preparePlugins(loaded, registry, hostOrigin);
    const plugin = loaded.plugins.get('web');
    assert.deepEqual(plugin?.config, { tools: [{ ...webTool, allowSameOrigin: true }] });
    assert.match(plugin?.descriptor.styleUrl ?? '', /^\/api\/plugins\/web\/style\.css\?v=/);
  }
});

test('static and startup validation reject resources shared across privacy domains', async t => {
  const world = scratch(t);
  writeWorld(world, 'counter');
  const dir = writePlugin(world, 'poll');
  writeFileSync(join(dir, 'server.js'), 'export default { create() { return {}; }, prepare() { throw new Error("should not be called"); } };');
  const env = { ENABLED_PLUGINS: 'poll' };
  const diagnostic = /Plugin "poll" resource "counter" in Space "main" is shared across privacy domains.*lobby\/poll-desk.*lobby\/private-poll/;
  assert.match((await runWorldCli([world], env)).stderr, diagnostic);
  const loaded = await loadEnabledPlugins(world, ['poll']);
  const { registry } = loadWorldRegistry(join(world, 'registry.json'), buildInteractionDefinitions(loaded.plugins.values()), { worldRoot: world });
  await assert.rejects(preparePlugins(loaded, registry, origin), diagnostic);
});

test('plugin scanning confines files, caps input, and ignores disabled plugins', async t => {
  const root = scratch(t);
  const world = join(root, 'world');
  const emptyOfficial = join(root, 'official-empty');
  mkdirSync(world);
  mkdirSync(emptyOfficial);
  const opts = { officialPluginsDir: emptyOfficial };
  assert.deepEqual(scanPluginsStatic(world, [], opts), []);
  assert.throws(() => scanPluginsStatic(world, ['poll'], opts), /Missing plugins directory/);

  let plugin = writePlugin(world, 'poll', { id: 'mismatch' });
  assert.throws(() => scanPluginsStatic(world, ['poll'], opts), /does not match directory/);
  writePlugin(world, 'poll', { zoneKinds: ['board'] });
  assert.throws(() => scanPluginsStatic(world, ['poll'], opts), /reserved core zone kind/);
  plugin = writePlugin(world, 'poll', { server: true });
  writeFileSync(join(plugin, 'server.js'), 'export default { create() { return {}; } };');
  const disabled = writePlugin(world, 'duplicate', { server: true });
  writeFileSync(join(disabled, 'server.js'), 'throw new Error("Disabled plugin loaded"); export default {};');
  assert.throws(() => scanPluginsStatic(world, ['poll', 'duplicate'], opts), /Duplicate plugin zone kind/);
  const enabled = await loadEnabledPlugins(world, ['poll'], opts);
  assert.deepEqual([...enabled.plugins.keys()], ['poll']);
  assert.throws(() => scanPluginsStatic(world, ['missing'], opts), /Missing Plugin "missing" directory/);
  mkdirSync(join(world, 'plugins', 'empty'));
  assert.throws(() => scanPluginsStatic(world, ['empty'], opts), /manifest/);

  const outside = join(root, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(world, 'plugins', 'escape'));
  assert.throws(() => scanPluginsStatic(world, ['escape'], opts), /symbolic link/);
  const assets = join(plugin, 'assets');
  mkdirSync(assets);
  const outsideFile = join(root, 'outside.txt');
  writeFileSync(outsideFile, 'outside');
  const link = join(assets, 'entry.txt');
  symlinkSync(outsideFile, link);
  assert.throws(() => scanPluginsStatic(world, ['poll'], opts), /Plugin asset.*symbolic link/);
  rmSync(link);
  const privateFile = join(plugin, 'private.txt');
  writeFileSync(privateFile, 'outside the asset root');
  symlinkSync(privateFile, link);
  assert.throws(() => scanPluginsStatic(world, ['poll'], opts), /Plugin asset.*symbolic link/);
  rmSync(link);
  const disallowed = join(assets, 'index.html');
  writeFileSync(disallowed, '<html>');
  assert.throws(() => scanPluginsStatic(world, ['poll'], opts), /disallowed file extension/);
  rmSync(disallowed);
  writeFileSync(join(assets, '.secret.txt'), 'hidden');
  for (let index = 0; index < MAX_PLUGIN_ASSETS_PER_PLUGIN; index++) {
    writeFileSync(join(assets, `asset-${index}.txt`), '');
  }
  assert.equal(scanPluginsStatic(world, ['poll'], opts)[0]?.assets.size, MAX_PLUGIN_ASSETS_PER_PLUGIN);
  writeFileSync(join(assets, 'extra.txt'), '');
  assert.throws(() => scanPluginsStatic(world, ['poll'], opts), /exceed limit/);
  rmSync(assets, { recursive: true });
  writeFileSync(join(plugin, 'server.js'), '');
  truncateSync(join(plugin, 'server.js'), MAX_PLUGIN_SERVER_BYTES + 1);
  assert.throws(() => scanPluginsStatic(world, ['poll'], opts), /exceeds maximum allowed size/);

  writeFileSync(join(plugin, 'server.js'), 'export default { create: true };');
  await assert.rejects(loadEnabledPlugins(world, ['poll'], opts), /requires a default object export with create/);
  writeFileSync(join(plugin, 'server.js'), 'export default { create() { return {}; }, validateZone: true };');
  await assert.rejects(loadEnabledPlugins(world, ['poll'], opts), /validateZone/);
});

test('CORE_RESERVED_ZONE_KINDS reserves timer and blocks official and external plugins from claiming it', t => {
  const reservedKinds: readonly string[] = CORE_RESERVED_ZONE_KINDS;
  assert.ok(reservedKinds.includes('timer'));
  assert.equal(reservedKinds.includes('pomodoro'), false);

  const world = scratch(t);
  const emptyOfficial = scratch(t);
  const externalPlugin = writePlugin(world, 'poll', { zoneKinds: ['timer'] });
  writeFileSync(join(externalPlugin, 'server.js'), 'export default { create() { return {}; } };');
  assert.throws(
    () => scanPluginsStatic(world, ['poll'], { officialPluginsDir: emptyOfficial }),
    /Plugin "poll" declares reserved core zone kind "timer"/,
  );

  const officialDir = scratch(t);
  const officialTimerDir = join(officialDir, 'custom-timer');
  mkdirSync(officialTimerDir, { recursive: true });
  writeFileSync(
    join(officialTimerDir, 'manifest.json'),
    JSON.stringify({ ...manifestBase, id: 'custom-timer', zoneKinds: ['timer'] }),
  );
  writeFileSync(join(officialTimerDir, 'server.js'), 'export default { create() { return {}; } };');
  assert.throws(
    () => scanPluginsStatic(world, [], { officialPluginsDir: officialDir }),
    /Plugin "custom-timer" declares reserved core zone kind "timer"/,
  );
});

test('plugin scanning enforces client/style, per-package, and aggregate disk byte budgets', t => {
  const world = scratch(t);
  const emptyOfficial = scratch(t);
  const opts = { officialPluginsDir: emptyOfficial };

  // Client entry allows up to 8 MiB (e.g., 3 MiB passes; 8 MiB + 1 fails).
  const rich = writePlugin(world, 'rich', { server: false, client, zoneKinds: ['richZone'] });
  const richClient = join(rich, 'client.js');
  const richStyle = join(rich, 'style.css');
  writeFileSync(richClient, '');
  truncateSync(richClient, 3 * 1024 * 1024);
  writeFileSync(richStyle, ':host {}');
  assert.equal(scanPluginsStatic(world, ['rich'], opts).length, 1);

  truncateSync(richClient, MAX_PLUGIN_CLIENT_BYTES + 1);
  assert.throws(() => scanPluginsStatic(world, ['rich'], opts), /client entry.*exceeds maximum allowed size/);
  truncateSync(richClient, 1024);

  truncateSync(richStyle, MAX_PLUGIN_STYLE_BYTES + 1);
  assert.throws(() => scanPluginsStatic(world, ['rich'], opts), /stylesheet.*exceeds maximum allowed size/);
  truncateSync(richStyle, 1024);

  // Per-package budget (32 MiB) counts manifest + client + server + style + assets via stat sizes.
  const richAssets = join(rich, 'assets');
  mkdirSync(richAssets, { recursive: true });
  const halfA = join(richAssets, 'part-a.bin.txt');
  const halfB = join(richAssets, 'part-b.bin.txt');
  writeFileSync(halfA, '');
  writeFileSync(halfB, '');
  const overHalfPackage = Math.floor(MAX_PLUGIN_PACKAGE_BYTES / 2) + 1024;
  truncateSync(halfA, overHalfPackage);
  truncateSync(halfB, overHalfPackage);
  assert.throws(() => scanPluginsStatic(world, ['rich'], opts), /package exceeds maximum allowed size/);
  rmSync(richAssets, { recursive: true, force: true });

  // Aggregate enabled plugins disk budget (128 MiB): 4 x 26 MiB passes, 5 x 26 MiB fails.
  const chunkSize = 26 * 1024 * 1024;
  assert.ok(chunkSize < MAX_PLUGIN_PACKAGE_BYTES);
  assert.ok(chunkSize * 4 < MAX_TOTAL_PLUGINS_BYTES);
  assert.ok(chunkSize * 5 > MAX_TOTAL_PLUGINS_BYTES);
  const packIds: string[] = [];
  for (let i = 1; i <= 5; i++) {
    const id = `pack-${i}`;
    packIds.push(id);
    const dir = writePlugin(world, id, { server: false, client: { label: `Pack ${i}`, load: 'interaction', style: false }, zoneKinds: [`packZone${i}`] });
    writeFileSync(join(dir, 'client.js'), 'export default { mount() {} };');
    const assetsDir = join(dir, 'assets');
    mkdirSync(assetsDir, { recursive: true });
    const blob = join(assetsDir, 'data.txt');
    writeFileSync(blob, '');
    truncateSync(blob, chunkSize);
  }
  assert.equal(scanPluginsStatic(world, packIds.slice(0, 4), opts).length, 4);
  assert.throws(() => scanPluginsStatic(world, packIds, opts), /Enabled plugins exceed total maximum allowed size/);
});

test('pure client plugins ignore local config and require only their declared artifacts', async t => {
  const world = scratch(t);
  const emptyOfficial = scratch(t);
  const opts = { officialPluginsDir: emptyOfficial };
  const id = 'io.example.poll';
  const path = writePlugin(world, id, { server: false, client });
  writeFileSync(join(path, 'client.js'), 'export default { mount() {} };');
  writeFileSync(join(path, 'config.json'), 'not JSON');
  assert.throws(() => scanPluginsStatic(world, [id], opts), /stylesheet.*style\.css/);
  writeFileSync(join(path, 'style.css'), ' '.repeat(MAX_PLUGIN_STYLE_BYTES + 1));
  assert.throws(() => scanPluginsStatic(world, [id], opts), /stylesheet.*exceeds maximum/);
  writeFileSync(join(path, 'style.css'), ':host {}');
  const plugin = (await loadEnabledPlugins(world, [id], opts)).plugins.get(id);
  assert.deepEqual(plugin?.config, {});
  assert.equal(plugin?.descriptor.server, false);
  assert.equal(plugin?.descriptor.label, client.label);
});

test('room disposal clears tracked timers and continues after a plugin disposal failure', t => {
  const database = openDatabase(':memory:');
  t.after(() => database.close());
  const scheduled = new Set<() => void>();
  const schedule = (fn: () => void) => {
    scheduled.add(fn);
    return { clear() { scheduled.delete(fn); } };
  };
  const disposed: string[] = [];
  const aborted: string[] = [];
  const plugins = new Map<string, LoadedPlugin>();
  for (const id of ['first', 'second']) {
    const descriptor = { id, name: id, apiVersion: 2 as const, author: 'Tester', version: '1', zoneKinds: [id], server: true };
    plugins.set(id, {
      descriptor, manifest: { ...descriptor }, assets: new Map(), config: {},
      server: {
        create(ctx) {
          ctx.signal.addEventListener('abort', () => aborted.push(id), { once: true });
          ctx.setTimeout(() => {}, 5000);
          ctx.setInterval(() => {}, 100);
          return { dispose() {
            disposed.push(id);
            if (id === 'first') throw new Error('Plugin cleanup failed');
          } };
        },
      },
    });
  }
  const host = new PluginRoomHost({
    spaceId: 'main', maps: new Map(), state: new SpaceState(), database,
    clock: { setTimeout: schedule, setInterval: schedule },
    plugins: { plugins, zoneKindToPlugin: new Map(), manifestResponse: { plugins: [] } },
    authorize: async () => undefined, getClient: () => undefined, getConnectionGeneration: () => 0,
  });
  host.initialize();
  assert.equal(scheduled.size, 4);
  host.dispose();
  host.dispose();
  assert.equal(scheduled.size, 0);
  assert.deepEqual(aborted, ['first', 'second']);
  assert.deepEqual(disposed, ['first', 'second']);
});

test('PluginRoomHost enforces per-plugin 32-timer cap and 100ms minimum setInterval period', t => {
  const database = openDatabase(':memory:');
  t.after(() => database.close());
  type Entry = { kind: 'setTimeout' | 'setInterval'; fn: () => void; ms: number; cleared: boolean };
  const entries: Entry[] = [];
  const clock = {
    setTimeout(fn: () => void, ms: number) {
      const entry: Entry = { kind: 'setTimeout', fn, ms, cleared: false };
      entries.push(entry);
      return { clear() { entry.cleared = true; } };
    },
    setInterval(fn: () => void, ms: number) {
      const entry: Entry = { kind: 'setInterval', fn, ms, cleared: false };
      entries.push(entry);
      return { clear() { entry.cleared = true; } };
    },
  };

  let initA!: Parameters<ServerPluginModule['create']>[0];
  let initB!: Parameters<ServerPluginModule['create']>[0];
  const makeLoaded = (id: string, capture: (ctx: Parameters<ServerPluginModule['create']>[0]) => void): LoadedPlugin => {
    const descriptor = { id, name: id, apiVersion: 2 as const, author: 'Tester', version: '1', zoneKinds: [id], server: true };
    return {
      descriptor,
      manifest: { ...descriptor },
      assets: new Map(),
      config: {},
      server: {
        create(ctx) {
          capture(ctx);
          return {};
        },
      },
    };
  };
  const plugins = new Map<string, LoadedPlugin>([
    ['alpha', makeLoaded('alpha', ctx => { initA = ctx; })],
    ['beta', makeLoaded('beta', ctx => { initB = ctx; })],
  ]);
  const host = new PluginRoomHost({
    spaceId: 'main',
    maps: new Map(),
    state: new SpaceState(),
    database,
    clock,
    plugins: { plugins, zoneKindToPlugin: new Map(), manifestResponse: { plugins: [] } },
    authorize: async () => undefined,
    getClient: () => undefined,
    getConnectionGeneration: () => 0,
  });
  host.initialize();

  // Minimum setInterval period is 100 ms.
  for (const invalidMs of [99, 50, 0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => initA.setInterval(() => {}, invalidMs), /setInterval period must be at least 100ms/);
  }
  const intervalHandle = initA.setInterval(() => {}, 100);
  const handles = [intervalHandle];
  for (let i = 1; i < 32; i++) {
    handles.push(initA.setTimeout(() => {}, 1000));
  }
  // 33rd active timer for alpha throws, while beta still has its own independent 32-timer quota.
  assert.throws(() => initA.setTimeout(() => {}, 1000), /exceeded active timer limit \(32\)/);
  const betaHandle = initB.setTimeout(() => {}, 1000);
  betaHandle.clear();

  // Clearing a timer releases its slot.
  intervalHandle.clear();
  const replacement = initA.setTimeout(() => {}, 500);
  assert.throws(() => initA.setTimeout(() => {}, 500), /exceeded active timer limit \(32\)/);

  // Firing a setTimeout releases its slot immediately (even before callback finishes).
  const firedEntry = entries.find(e => e.kind === 'setTimeout' && !e.cleared)!;
  firedEntry.fn();
  const afterFire = initA.setTimeout(() => {}, 500);
  assert.throws(() => initA.setTimeout(() => {}, 500), /exceeded active timer limit \(32\)/);
  replacement.clear();
  afterFire.clear();

  host.dispose();
  assert.equal(entries.every(e => e.cleared || e === firedEntry), true);
});

test('PluginRoomHost enforces non-close rate/in-flight limits, close exemption, and 64 KiB response cap', async t => {
  const database = openDatabase(':memory:');
  t.after(() => database.close());
  database.prepare("INSERT INTO profiles (user_id, name, role, updated_at) VALUES ('u1', 'Alice', 'member', 0)").run();

  const state = new SpaceState();
  const player = new Player();
  player.userId = 'u1';
  player.name = 'Alice';
  player.role = 'member';
  player.mapId = 'lobby';
  player.x = 50;
  player.y = 50;
  player.connected = true;
  state.players.set('s1', player);

  const map: RegisteredMap = {
    id: 'lobby',
    url: '/api/maps/lobby',
    defaultSpawn: 'default',
    world: {
      width: 320,
      height: 320,
      tileSize: 16,
      spawns: { default: { x: 50, y: 50 } },
      collisions: [],
      zones: [{ id: 'z1', kind: 'demo', resourceId: 'res1', x: 0, y: 0, width: 100, height: 100, properties: {} }],
      actions: [],
      selectors: [],
      variantTargets: [],
    },
  };

  let mode: 'ok' | 'hold' | 'oversized' = 'ok';
  const waiters: Array<() => void> = [];
  let closeCalls = 0;

  const descriptor = { id: 'demo', name: 'Demo', apiVersion: 2 as const, author: 'Tester', version: '1', zoneKinds: ['demo'], server: true };
  const loaded: LoadedPlugin = {
    descriptor,
    manifest: { ...descriptor },
    assets: new Map(),
    config: {},
    server: {
      create() {
        const waitIfHolding = () => mode === 'hold' ? new Promise<void>(resolve => waiters.push(resolve)) : Promise.resolve();
        const dataFor = () => mode === 'oversized' ? 'x'.repeat(65_536) : { ok: true };
        return {
          async onMapState() {
            await waitIfHolding();
            return dataFor();
          },
          async onOpen() {
            await waitIfHolding();
            return { revision: 1, data: dataFor() };
          },
          async onResync() {
            await waitIfHolding();
            return { revision: 1, data: dataFor() };
          },
          async onCommand() {
            await waitIfHolding();
            return { ok: true, revision: 2, data: dataFor() };
          },
          onClose() {
            closeCalls++;
          },
        };
      },
    },
  };

  const client = { sessionId: 's1', send() {} } as unknown as SpaceClient;
  const host = new PluginRoomHost({
    spaceId: 'main',
    maps: new Map([['lobby', map]]),
    state,
    database,
    clock: { setTimeout: () => ({ clear() {} }), setInterval: () => ({ clear() {} }) },
    plugins: {
      plugins: new Map([['demo', loaded]]),
      zoneKindToPlugin: new Map([['demo', loaded]]),
      manifestResponse: { plugins: [descriptor] },
    },
    authorize: async () => ({ id: 'u1', username: 'alice', name: 'Alice', role: 'member' as const, avatar: 'mint', appearance: {} } as unknown as ReturnType<typeof import('../src/identity.js').activeProfile>),
    getClient: id => (id === 's1' ? client : undefined),
    getConnectionGeneration: () => 1,
  });
  host.initialize();
  t.after(() => host.dispose());

  // 1. 64 KiB serialized response cap applies to open, resync, command, and mapState.
  mode = 'oversized';
  assert.equal((await host.handleRequest(client, { pluginId: 'demo', op: 'mapState' })).code, 'PAYLOAD_TOO_LARGE');
  assert.equal((await host.handleRequest(client, { pluginId: 'demo', zoneId: 'z1', op: 'open' })).code, 'PAYLOAD_TOO_LARGE');
  assert.equal((await host.handleRequest(client, { pluginId: 'demo', zoneId: 'z1', op: 'resync' })).code, 'PAYLOAD_TOO_LARGE');
  assert.equal((await host.handleRequest(client, { pluginId: 'demo', zoneId: 'z1', op: 'command', command: 'big' })).code, 'PAYLOAD_TOO_LARGE');

  // Reset per-connection window for clean rate-limit & in-flight assertions.
  host.releasePlayer('s1');
  closeCalls = 0;

  // 2. Max 4 in-flight requests across non-close ops; 5th returns RATE_LIMITED; close ALWAYS bypasses.
  mode = 'ok';
  assert.equal((await host.handleRequest(client, { pluginId: 'demo', zoneId: 'z1', op: 'open' })).ok, true);
  mode = 'hold';
  const inflight = [
    host.handleRequest(client, { pluginId: 'demo', op: 'mapState' }),
    host.handleRequest(client, { pluginId: 'demo', zoneId: 'z1', op: 'resync' }),
    host.handleRequest(client, { pluginId: 'demo', zoneId: 'z1', op: 'open' }),
    host.handleRequest(client, { pluginId: 'demo', zoneId: 'z1', op: 'command', command: 'act' }),
  ];
  // Wait a microtask tick so all 4 enter authorize/handler.
  await Promise.resolve();
  assert.equal((await host.handleRequest(client, { pluginId: 'demo', op: 'mapState' })).code, 'RATE_LIMITED');
  // close bypasses the 4 in-flight cap and closes the active subscription immediately.
  assert.equal((await host.handleRequest(client, { pluginId: 'demo', zoneId: 'z1', op: 'close' })).ok, true);
  assert.equal(closeCalls, 1);
  while (waiters.length) waiters.shift()!();
  await Promise.all(inflight);

  // 3. Per-connection 10 requests/sec cap across non-close ops (open/resync/mapState); close ALWAYS bypasses.
  host.releasePlayer('s1');
  mode = 'ok';
  assert.equal((await host.handleRequest(client, { pluginId: 'demo', zoneId: 'z1', op: 'open' })).ok, true);
  for (let i = 0; i < 9; i++) {
    const op = i % 2 === 0 ? 'mapState' : 'resync';
    const req = op === 'mapState' ? { pluginId: 'demo', op } : { pluginId: 'demo', zoneId: 'z1', op };
    assert.equal((await host.handleRequest(client, req)).ok, true, `Request ${i + 2} should succeed`);
  }
  assert.equal((await host.handleRequest(client, { pluginId: 'demo', op: 'mapState' })).code, 'RATE_LIMITED');
  assert.equal((await host.handleRequest(client, { pluginId: 'demo', zoneId: 'z1', op: 'resync' })).code, 'RATE_LIMITED');
  assert.equal((await host.handleRequest(client, { pluginId: 'demo', zoneId: 'z1', op: 'open' })).code, 'RATE_LIMITED');
  // Even after exhausting the 10 req/s cap, close succeeds and triggers onClose.
  const closeBefore = closeCalls;
  assert.equal((await host.handleRequest(client, { pluginId: 'demo', zoneId: 'z1', op: 'close' })).ok, true);
  assert.equal(closeCalls, closeBefore + 1);
});

test('server boot evaluates enabled plugins and validates the world before opening the database', t => {
  const world = scratch(t);
  const path = writePlugin(world, 'poll', { server: true });
  const marker = 'Plugin zone rejected before database open';
  writeFileSync(join(path, 'server.js'), `export default {
    create() { return {}; },
    validateZone() { throw new Error(${JSON.stringify(marker)}); }
  };`);
  writeWorld(world);
  const database = join(world, 'db-must-not-exist', 'world.sqlite');
  const result = spawnSync(process.execPath, [
    '--import', 'tsx', '--input-type=module', '-e', "await import('./apps/backend/src/app.config.ts')",
  ], {
    cwd: repoRoot, encoding: 'utf8', timeout: 10_000,
    env: { PATH: process.env.PATH, WORLD_DIR: world, DATABASE_PATH: database, ENABLED_PLUGINS: 'poll' },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, new RegExp(marker));
  assert.equal(existsSync(database), false);
});

test('prepare errors identify a field and suppress configuration values before opening the database', t => {
  const world = scratch(t);
  writeWorld(world);
  const path = writePlugin(world, 'poll');
  const value = 'private value to omit';
  writeFileSync(join(path, 'config.json'), JSON.stringify({ service: { endpoint: value } }));
  writeFileSync(join(path, 'server.js'), `export default {
    create() { return {}; },
    prepare({ config }) { throw Object.assign(new Error(config.service.endpoint), { field: 'service.endpoint' }); }
  };`);
  const database = join(world, 'db-must-not-exist', 'world.sqlite');
  const result = spawnSync(process.execPath, [
    '--import', 'tsx', '--input-type=module', '-e', "await import('./apps/backend/src/app.config.ts')",
  ], {
    cwd: repoRoot, encoding: 'utf8', timeout: 10_000,
    env: { PATH: process.env.PATH, WORLD_DIR: world, DATABASE_PATH: database, ENABLED_PLUGINS: 'poll' },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Plugin "poll" failed to prepare configuration field "service.endpoint"/);
  assert.doesNotMatch(result.stderr, new RegExp(value));
  assert.equal(existsSync(database), false);
});

function writeWorld(world: string, privateResource = 'private-counter') {
  copyFileSync(join(repoRoot, 'assets/maps/tiles.png'), join(world, 'tiles.png'));
  const source = createTestMap();
  source.layers[3].objects.push({ id: 104, name: 'web-desk', class: 'web', x: 344, y: 360, width: 18, height: 60,
    properties: [{ name: 'resourceId', type: 'string', value: webTool.resourceId }, visualObjectProperty(204)] });
  source.layers[4].objects.push(createTestVisual(204, { x: 368, y: 390 }));
  writeFileSync(join(world, 'annex.tmj'), JSON.stringify(source));
  source.layers[3].objects.push(
    { id: 100, name: 'overlap-board', class: 'board', x: 310, y: 360, width: 100, height: 60,
      properties: [{ name: 'resourceId', type: 'string', value: 'overlap-board' }, visualObjectProperty(200)] },
    { id: 101, name: 'poll-desk', class: 'pollZone', x: 344, y: 360, width: 18, height: 60,
      properties: [{ name: 'resourceId', type: 'string', value: 'counter' }, visualObjectProperty(201)] },
    { id: 102, name: 'quiet-area', class: 'privateArea', x: 362, y: 360, width: 30, height: 60 },
    { id: 105, name: 'private-poll', class: 'pollZone', x: 362, y: 360, width: 30, height: 60,
      properties: [{ name: 'resourceId', type: 'string', value: privateResource }, visualObjectProperty(205)] },
    { id: 106, name: 'private-web', class: 'web', x: 362, y: 360, width: 30, height: 60,
      properties: [{ name: 'resourceId', type: 'string', value: 'private-browser' }, visualObjectProperty(206)] },
    { id: 103, name: 'align-outside-poll', class: 'action', x: 352, y: 383, width: 0, height: 0, point: true,
      properties: [{ name: 'action', type: 'string', value: 'sit' }, { name: 'offsetX', type: 'float', value: -12 }] },
  );
  source.layers[4].objects.push(createTestVisual(200, { x: 336, y: 390 }), createTestVisual(201, { x: 368, y: 374 }),
    createTestVisual(205, { x: 376, y: 374 }), createTestVisual(206, { x: 376, y: 390 }));
  writeFileSync(join(world, 'lobby.tmj'), JSON.stringify(source));
  writeFileSync(join(world, 'registry.json'), JSON.stringify({
    maps: [
      { id: 'lobby', file: 'lobby.tmj', defaultSpawn: 'default' },
      { id: 'annex', file: 'annex.tmj', defaultSpawn: 'default' },
    ],
    spaces: [
      { id: 'main', name: 'Main', cover: 'tiles.png', initialMap: 'lobby', maps: ['lobby', 'annex'] },
      { id: 'other', name: 'Other', cover: 'tiles.png', initialMap: 'lobby', maps: ['lobby'] },
    ],
  }));
}

const serverSource = `
export default {
  validateZone(zone) {
    if (!['counter', 'private-counter'].includes(zone.resourceId)) throw new Error('Expected counter resource');
  },
  prepare({ config, hostOrigin, references }) {
    if (!Object.isFrozen(config) || !Object.isFrozen(references[0].zone.properties)) throw { field: 'config' };
    if (config.secret !== 'server-only') throw { field: 'secret' };
    if (hostOrigin !== 'http://localhost:5173') throw { field: 'hostOrigin' };
    if (references.length !== 4 || !references.some(ref => ref.privateAreaId === '102')) throw { field: 'references' };
    return { configured: true };
  },
  create(init) {
    if (init.config.configured !== true) throw new Error('Missing private plugin config');
    const waiting = new Map();
    const count = (ctx) => ctx.kv.get(ctx.resourceId, 'count')?.value ?? 0;
    let revision = 0;
    const snapshot = (ctx) => ({
      revision: ctx.kv.get(ctx.resourceId, 'snapshot-revision')?.value ?? 0,
      data: count(ctx),
    });
    return {
      onOpen: snapshot,
      onResync(ctx, since) {
        return { ...snapshot(ctx), data: { count: count(ctx), since } };
      },
      async onCommand(ctx, command, payload) {
        if (command === 'release' && typeof payload === 'string') {
          waiting.get(payload)?.();
          return { ok: true };
        }
        if (command === 'hold' || command === 'hold-without-assert') {
          await new Promise(resume => {
            waiting.set(ctx.actor.sessionId, resume);
            init.kv.set('audit', 'waiting-' + ctx.actor.sessionId, true);
          });
          waiting.delete(ctx.actor.sessionId);
          if (command === 'hold') init.kv.set('audit', 'valid-' + ctx.actor.sessionId, await ctx.assertStillValid());
          ctx.kv.set(ctx.resourceId, 'stale-mutation', true);
          return { ok: true };
        }
        if (command === 'oversized-event') {
          ctx.broadcast('oversized', 'x'.repeat(16_384), revision);
          return { ok: true };
        }
        if (command === 'fail') throw new Error('Internal plugin failure');
        if (command === 'other-resource') return { ok: true, data: ctx.kv.get('private-counter', 'count') };
        if (command === 'reserve-revision') return { ok: true, revision: ctx.nextRevision(ctx.resourceId) };
        const data = count(ctx) + 1;
        revision = ctx.nextRevision(ctx.resourceId);
        ctx.kv.set(ctx.resourceId, 'count', data);
        ctx.kv.set(ctx.resourceId, 'snapshot-revision', revision);
        ctx.broadcast('count', data, revision);
        return { ok: true, revision, data };
      },
      onClose(ctx) {
        if (!ctx.signal.aborted) throw new Error('Subscription signal must abort first');
        const key = 'closed-' + ctx.actor.sessionId;
        init.kv.set('audit', key, (init.kv.get('audit', key)?.value ?? 0) + 1);
        ctx.kv.set(ctx.resourceId, 'stale-close-mutation', true);
      },
    };
  },
};
`;

async function until(predicate: () => boolean, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for plugin test state');
    await delay(10);
  }
}

function rawStatus(endpoint: string, path: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const target = new URL(endpoint);
    get({ hostname: target.hostname, port: target.port, path }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
}

type BackendServer = typeof import('../src/app.config.js').server;
type TestRoom = Room<SpaceRoom>;

async function identity(endpoint: string) {
  const response = await fetch(endpoint + '/api/register', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: `user_${randomUUID().replaceAll('-', '').slice(0, 16)}`, password: 'password1234', displayName: 'Plugin Tester' }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.headers.getSetCookie().map(cookie => cookie.split(';')[0]).join('; ');
}

async function joinSpace(endpoint: string, cookie: string, spaceId = 'main') {
  const room = await new Client<BackendServer>(endpoint, { headers: { Cookie: cookie } })
    .joinOrCreate('space', { spaceId, name: 'Plugin Tester' });
  room.onMessage('plugin:event', () => {});
  room.reconnection.minUptime = 0;
  await room.waitForInitialState();
  return room;
}

function request(room: TestRoom, op: PluginRequest['op'], options: Partial<PluginRequest> = {}) {
  return room.request('plugin:request', { ...pollRequest, op, ...options });
}

function requestWeb(room: TestRoom, op: PluginRequest['op'], scope = webRequest) {
  return request(room, op, scope);
}

function webParticipants(response: PluginResponse, resourceId = webTool.resourceId): PluginStageParticipant[] {
  assert.equal(response.ok, true);
  const { participants, tool } = response.data as { participants: PluginStageParticipant[]; tool: unknown };
  assert.deepEqual(tool, { ...webTool, resourceId });
  return participants;
}

function participantEvents(room: TestRoom) {
  const events: PluginEventMessage[] = [];
  room.onMessage('plugin:event', event => {
    if (event.pluginId === 'web' && event.event === 'participants') events.push(event);
  });
  return events;
}

function playerFor(room: TestRoom) {
  const player = (matchMaker.getLocalRoomById(room.roomId) as SpaceRoom | undefined)?.state.players.get(room.sessionId);
  assert.ok(player);
  return player;
}

describe('plugins over HTTP and real SpaceRoom WebSockets', { timeout: 90_000 }, () => {
  let world: string;
  let endpoint: string;
  let server: BackendServer;
  let db: typeof import('../src/db.js').db;
  let setRole: typeof import('../src/identity.js').setRole;
  let serverStopped = false;
  const rooms: TestRoom[] = [];

  before(async () => {
    world = mkdtempSync(join(tmpdir(), 'impartation-live-plugins-'));
    writeWorld(world);
    const dir = writePlugin(world, 'poll', { server: true, client });
    writeFileSync(join(dir, 'server.js'), serverSource);
    writeFileSync(join(dir, 'client.js'), 'export default { mount() {} };');
    writeFileSync(join(dir, 'style.css'), ':host { display: block; }');
    mkdirSync(join(dir, 'assets', 'icons'), { recursive: true });
    writeFileSync(join(dir, 'assets', 'icons', 'poll.txt'), 'poll asset');
    writeFileSync(join(dir, 'assets', '.hidden.txt'), 'hidden');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ secret: 'server-only' }));
    writePlugin(world, 'disabled', { server: true, client });
    mkdirSync(join(world, 'plugins', 'web'));
    const { resourceId, ...tool } = webTool;
    writeFileSync(join(world, 'plugins', 'web', 'config.json'), JSON.stringify({ tools: { [resourceId]: tool, 'private-browser': tool } }));
    process.env.WORLD_DIR = world;
    process.env.DATABASE_PATH = join(world, 'world.sqlite');
    process.env.ENABLED_PLUGINS = 'poll';
    ({ server } = await import('../src/app.config.js'));
    ({ db } = await import('../src/db.js'));
    ({ setRole } = await import('../src/identity.js'));
    await server.listen(0, '127.0.0.1');
    const address = server.transport.server?.address();
    assert.ok(address && typeof address === 'object');
    endpoint = `http://127.0.0.1:${address.port}`;
  });

  async function stopServer() {
    if (serverStopped) return;
    serverStopped = true;
    await server?.gracefullyShutdown(false);
    db?.close();
  }

  afterEach(async () => {
    await Promise.all(rooms.splice(0).filter(room => room.connection.isOpen).map(room => room.leave()));
    if (serverStopped) return;
    await Promise.all(matchMaker.disconnectAll());
    db.prepare('DELETE FROM plugin_kv').run();
    db.prepare('DELETE FROM plugin_resource_revisions').run();
  });

  after(async () => {
    try { await stopServer(); }
    finally { rmSync(world, { recursive: true, force: true }); }
  });

  async function joinRoom(cookie?: string, spaceId?: string) {
    const room = await joinSpace(endpoint, cookie ?? await identity(endpoint), spaceId);
    rooms.push(room);
    return room;
  }

  function readStored(spaceId: string, resourceId: string, key: string): unknown {
    const value = db.prepare<[string, string, string], { value: string }>(`
      SELECT value_json AS value FROM plugin_kv WHERE space_id = ? AND plugin_id = 'poll' AND resource_id = ? AND key = ?
    `).get(spaceId, resourceId, key)?.value;
    return value === undefined ? undefined : JSON.parse(value);
  }

  const closed = (sessionId: string) => readStored('main', 'audit', 'closed-' + sessionId);
  const waiting = (sessionId: string) => readStored('main', 'audit', 'waiting-' + sessionId);

  test('serves enabled descriptors, hashed JavaScript and only allowlisted assets', async () => {
    const response = await fetch(endpoint + '/api/plugins/manifest');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const { plugins } = pluginManifestResponseSchema.parse(await response.json());
    assert.deepEqual(plugins.map(plugin => plugin.id), ['web', 'poll']);
    const [, plugin] = plugins;
    assert.match(plugin.clientHash ?? '', /^[0-9a-f]{16}$/);
    assert.equal(plugin.clientUrl, `/api/plugins/poll/client.js?v=${plugin.clientHash}`);
    assert.equal(plugin.assetsBaseUrl, '/api/plugins/poll/assets/');

    const client = await fetch(endpoint + plugin.clientUrl);
    assert.equal(client.status, 200);
    assert.equal(client.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(client.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(client.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    const code = await client.text();
    assert.equal(code, 'export default { mount() {} };');
    for (const suffix of ['', '?v=stale']) {
      const uncached = await fetch(endpoint + '/api/plugins/poll/client.js' + suffix);
      assert.equal(uncached.headers.get('cache-control'), 'no-store');
      assert.equal(await uncached.text(), code);
    }
    const asset = await fetch(endpoint + plugin.assetsBaseUrl + 'icons/poll.txt');
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await asset.text(), 'poll asset');
    assert.match(plugin.styleHash ?? '', /^[0-9a-f]{16}$/);
    assert.equal(plugin.styleUrl, `/api/plugins/poll/style.css?v=${plugin.styleHash}`);
    const style = await fetch(endpoint + plugin.styleUrl);
    assert.equal(style.headers.get('content-type'), 'text/css; charset=utf-8');
    assert.equal(style.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(style.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await style.text(), ':host { display: block; }');
    assert.equal((await fetch(endpoint + '/api/plugins/poll/style.css?v=stale')).headers.get('cache-control'), 'no-store');
    for (const path of [
      '/api/plugins/poll/server.js', '/api/plugins/poll/client.ts', '/api/plugins/poll/client.js.map', '/api/plugins/poll/manifest.json',
      '/api/plugins/poll/config.json', '/api/plugins/web/config.json', '/api/plugins/poll/assets/private.json',
      '/api/plugins/disabled/client.js', '/api/plugins/disabled/assets/icons/poll.txt',
      '/api/plugins/poll/assets/missing.txt', '/api/plugins/poll/assets/.hidden.txt',
      '/api/plugins/poll/assets/../server.js', '/api/plugins/poll/assets/%2e%2e%2fserver.js',
      '/api/plugins/poll/assets/icons/%2e%2e/icons/poll.txt',
      '/api/plugins/poll/assets/%2e%2e%5cserver.js',
    ]) {
      assert.equal(await rawStatus(endpoint, path), 404, path);
    }
    assert.equal((await fetch(endpoint + '/api/tools')).status, 404);
  });

  test('malformed requests return errors and keep the socket connected', async () => {
    const room = await joinRoom();
    assert.equal((await room.request('plugin:request', { ...pollRequest, op: 'invalid' } as unknown as PluginRequest)).code, 'BAD_REQUEST');
    assert.equal((await request(room, 'command')).code, 'BAD_REQUEST');
    assert.equal((await request(room, 'open', { payload: '票'.repeat(700) })).code, 'PAYLOAD_TOO_LARGE');
    assert.equal((await request(room, 'open', { pluginId: 'disabled' })).code, 'UNKNOWN_PLUGIN');
    assert.equal(room.connection.isOpen, true);
    assert.deepEqual(await request(room, 'open'), {
      ok: true, mapId: 'lobby', zoneId: 'poll-desk', resourceId: 'counter', revision: 0, data: 0,
    });
  });

  test('commands advance revision, broadcast snapshots, throttle, and deduplicate retries', async () => {
    const alice = await joinRoom();
    const bob = await joinRoom();
    const events: PluginEventMessage[] = [];
    bob.onMessage('plugin:event', event => events.push(event));
    assert.equal((await request(alice, 'open')).revision, 0);
    assert.equal((await request(bob, 'open')).revision, 0);
    const input = { command: 'increment', operationId: 'click-one' };
    const [first, retry] = await Promise.all([request(alice, 'command', input), request(alice, 'command', input)]);
    assert.deepEqual(first, retry);
    assert.deepEqual(first, { ok: true, mapId: 'lobby', zoneId: 'poll-desk', resourceId: 'counter', revision: 1, data: 1 });
    await until(() => events.length === 1);
    assert.deepEqual(events, [{ ...pollRequest, mapId: 'lobby', resourceId: 'counter', revision: 1, event: 'count', payload: 1 }]);
    assert.equal(readStored('main', 'counter', 'count'), 1);
    assert.deepEqual((await request(bob, 'resync', { sinceRevision: 0 })).data, { count: 1, since: 0 });
    assert.equal((await request(alice, 'command', { command: 'oversized-event' })).ok, true);
    assert.equal((await request(alice, 'command', { command: 'fail' })).code, 'PLUGIN_ERROR');
    assert.equal((await request(alice, 'command', { command: 'increment' })).revision, 2);
    assert.equal((await request(alice, 'command', { command: 'increment' })).revision, 3);
    assert.deepEqual(await request(alice, 'command', input), first);
    assert.equal((await request(alice, 'command', { command: 'increment' })).code, 'RATE_LIMITED');
    await until(() => events.length >= 3);
    assert.deepEqual(events.map(event => event.revision), [1, 2, 3]);
  });

  test('movement, action alignment, transfer, and leave invalidate subscriptions immediately', async () => {
    const walker = await joinRoom();
    const actor = await joinRoom();
    const traveler = await joinRoom();
    const leaver = await joinRoom();
    for (const room of [walker, actor, traveler, leaver]) assert.equal((await request(room, 'open')).ok, true);

    walker.send('input', { x: -1, y: 0 });
    await until(() => closed(walker.sessionId) === 1);
    assert.equal(playerFor(walker).zoneId, 'overlap-board');
    assert.equal((await request(walker, 'command', { command: 'increment' })).code, 'OUT_OF_ZONE');

    assert.equal((await actor.request('activateAction', { action: 'sit' })).ok, true);
    assert.equal(closed(actor.sessionId), 1);
    assert.equal((await request(actor, 'command', { command: 'increment' })).code, 'OUT_OF_ZONE');
    assert.equal((await actor.request('cancelAction', {})).ok, true);

    assert.equal((await traveler.request('quickTravel', { mapId: 'annex' })).ok, true);
    assert.equal(closed(traveler.sessionId), 1);
    assert.equal((await request(traveler, 'command', { command: 'increment' })).code, 'OUT_OF_ZONE');
    assert.equal((await request(traveler, 'close')).ok, true);
    assert.equal(closed(traveler.sessionId), 1);

    await leaver.leave();
    await until(() => closed(leaver.sessionId) === 1);
    assert.equal(readStored('main', 'counter', 'stale-close-mutation'), undefined);
  });

  test('drop and takeover release subscriptions before the next connection can receive events', async () => {
    const cookie = await identity(endpoint);
    const first = await joinRoom(cookie);
    const peer = await joinRoom();
    assert.equal((await request(first, 'open')).ok, true);
    const serverClient = matchMaker.getLocalRoomById(first.roomId)?.clients.find(client => client.sessionId === first.sessionId);
    assert.ok(serverClient instanceof WebSocketClient);
    const reconnected = new Promise<void>(resolve => first.onReconnect.once(() => resolve()));
    serverClient.ref.terminate();
    await until(() => closed(first.sessionId) === 1);
    await reconnected;

    const events: PluginEventMessage[] = [];
    first.onMessage('plugin:event', event => events.push(event));
    assert.equal((await request(peer, 'command', { command: 'increment' })).ok, true);
    assert.equal((await request(first, 'open')).ok, true);
    assert.deepEqual(events, []);
    const disconnected = new Promise<number>(resolve => first.onLeave.once(code => resolve(code)));
    const replacement = await joinRoom(cookie);
    assert.equal(await disconnected, SPACE_REPLACED_CLOSE_CODE);
    assert.equal(closed(first.sessionId), 2);
    assert.equal(first.connection.isOpen, false);

    const replacementEvents: PluginEventMessage[] = [];
    replacement.onMessage('plugin:event', event => replacementEvents.push(event));
    assert.equal((await request(peer, 'command', { command: 'increment' })).ok, true);
    assert.equal((await request(replacement, 'open')).ok, true);
    assert.deepEqual(replacementEvents, []);
    assert.equal((await request(replacement, 'close')).ok, true);
    assert.equal(closed(replacement.sessionId), 1);
  });

  test('awaited commands fail stale authorization and cannot write after zone exit or demotion', async () => {
    const walker = await joinRoom();
    const admin = await joinRoom();
    const otherAdmin = await joinRoom();
    const peer = await joinRoom();
    assert.equal(setRole(playerFor(admin).userId, 'admin'), true);
    assert.equal(setRole(playerFor(otherAdmin).userId, 'admin'), true);

    for (const [room, command, invalidate] of [
      [walker, 'hold', async () => {
        walker.send('input', { x: -1, y: 0 });
        await until(() => closed(walker.sessionId) === 1);
      }],
      [admin, 'hold', () => { assert.equal(setRole(playerFor(admin).userId, 'member'), true); }],
      [otherAdmin, 'hold-without-assert', () => { assert.equal(setRole(playerFor(otherAdmin).userId, 'member'), true); }],
    ] as const) {
      const input = { command, operationId: 'waiting' };
      const pending = request(room, 'command', input);
      const settled = Promise.all([pending, request(room, 'command', input)]);
      void settled.catch(() => {});
      await until(() => waiting(room.sessionId) === true);
      await invalidate();
      assert.equal((await request(peer, 'command', { command: 'release', payload: room.sessionId })).ok, true);
      const [response, retry] = await settled;
      assert.equal(response.code, 'STALE_WRITE');
      assert.deepEqual(retry, response);
      assert.equal(readStored('main', 'audit', 'valid-' + room.sessionId), command === 'hold' ? false : undefined);
      assert.equal(readStored('main', 'counter', 'stale-mutation'), undefined);
    }
  });

  test('private and public subscribers receive events only within their audience on the same map', async () => {
    const publicRoom = await joinRoom();
    const privateRoom = await joinRoom();
    privateRoom.send('input', { x: 1, y: 0 });
    await until(() => playerFor(privateRoom).privateAreaId === '102');
    privateRoom.send('input', { x: 0, y: 0 });
    await until(() => playerFor(privateRoom).motion === 'idle');

    const publicEvents: PluginEventMessage[] = [];
    const privateEvents: PluginEventMessage[] = [];
    publicRoom.onMessage('plugin:event', event => publicEvents.push(event));
    privateRoom.onMessage('plugin:event', event => privateEvents.push(event));
    assert.equal((await request(publicRoom, 'open')).ok, true);
    assert.equal((await request(publicRoom, 'open', privatePollRequest)).code, 'OUT_OF_ZONE');
    assert.equal((await request(privateRoom, 'open', privatePollRequest)).ok, true);
    assert.equal((await request(publicRoom, 'command', { command: 'increment' })).revision, 1);
    assert.equal((await request(privateRoom, 'command', { ...privatePollRequest, command: 'increment' })).revision, 1);
    assert.equal((await request(publicRoom, 'command', { command: 'other-resource' })).code, 'INVALID_KEY');
    await Promise.all([request(publicRoom, 'resync'), request(privateRoom, 'resync', privatePollRequest)]);
    assert.deepEqual(publicEvents.map(event => event.revision), [1]);
    assert.deepEqual(privateEvents.map(event => [event.resourceId, event.revision]), [['private-counter', 1]]);
  });

  test('web participants retain their seat on reopen and resync and get a new seat after closing', async t => {
    const first = await joinRoom();
    const second = await joinRoom();
    const third = await joinRoom();
    const firstSnapshot = await requestWeb(first, 'open');
    const initial = webParticipants(firstSnapshot);
    assert.equal(initial[0].sessionId, first.sessionId);
    assert.ok(initial[0].joinedAt > 0);

    await until(() => Date.now() > initial[0].joinedAt);
    const sameTime = Date.now();
    const now = t.mock.method(Date, 'now', () => sameTime);
    const remaining = [second, third].sort((a, b) => b.sessionId.localeCompare(a.sessionId));
    const events = participantEvents(first);
    try {
      assert.equal((await request(second, 'command', { ...webRequest, command: 'unused' })).code, 'UNSUPPORTED_COMMAND');
      assert.deepEqual(await requestWeb(first, 'resync'), firstSnapshot);
      for (const room of remaining) assert.equal((await requestWeb(room, 'open')).ok, true);
    } finally {
      now.mock.restore();
    }
    await until(() => events.length === 2);
    const expected = [...initial, ...remaining.slice().reverse().map(room => ({ sessionId: room.sessionId, joinedAt: sameTime }))];
    const reopened = await requestWeb(first, 'open');
    assert.deepEqual(webParticipants(reopened), expected);
    assert.deepEqual(events[1].payload, { participants: expected });
    assert.equal(reopened.revision, events[1].revision);
    assert.deepEqual(await requestWeb(first, 'resync'), reopened);
    assert.equal(events.length, 2);

    const peerEvents = participantEvents(second);
    assert.equal((await requestWeb(first, 'close')).ok, true);
    await until(() => peerEvents.length === 1);
    assert.deepEqual(peerEvents[0].payload, { participants: expected.slice(1) });
    assert.ok(peerEvents[0].revision > reopened.revision!);
    await until(() => Date.now() > sameTime);
    const next = webParticipants(await requestWeb(first, 'open'));
    assert.deepEqual(next.slice(0, 2), expected.slice(1));
    assert.equal(next[2].sessionId, first.sessionId);
    assert.ok(next[2].joinedAt > sameTime);
    assert.deepEqual(db.prepare("SELECT revision FROM plugin_resource_revisions WHERE plugin_id = 'web'").all(), []);
  });

  test('web presence clears on zone exit, map travel, socket drop, and leave', async () => {
    const viewer = await joinRoom();
    const peer = await joinRoom();
    const initial = webParticipants(await requestWeb(peer, 'open'));
    const peerEvents = participantEvents(peer);
    const open = async () => {
      const participants = webParticipants(await requestWeb(viewer, 'open'));
      assert.deepEqual(participants.map(participant => participant.sessionId), [peer.sessionId, viewer.sessionId]);
    };
    const departure = async (count: number) => {
      await until(() => peerEvents.length === count);
      assert.deepEqual(peerEvents.at(-1)?.payload, { participants: initial });
    };

    await open();
    viewer.send('input', { x: -1, y: 0 });
    await departure(2);
    assert.equal((await requestWeb(viewer, 'resync')).code, 'OUT_OF_ZONE');
    viewer.send('input', { x: 0, y: 0 });
    await until(() => playerFor(viewer).motion === 'idle');
    playerFor(viewer).x = 352;

    await open();
    assert.equal((await viewer.request('quickTravel', { mapId: 'annex' })).ok, true);
    await departure(4);
    assert.deepEqual(webParticipants(await requestWeb(viewer, 'open')).map(p => p.sessionId), [viewer.sessionId]);
    assert.deepEqual(webParticipants(await requestWeb(peer, 'resync')), initial);
    assert.equal(peerEvents.length, 4);
    await delay(510);
    assert.equal((await viewer.request('quickTravel', { mapId: 'lobby' })).ok, true);

    await open();
    const socket = matchMaker.getLocalRoomById(viewer.roomId)?.clients.find(client => client.sessionId === viewer.sessionId);
    assert.ok(socket instanceof WebSocketClient);
    const reconnected = new Promise<void>(resolve => viewer.onReconnect.once(() => resolve()));
    socket.ref.terminate();
    await departure(6);
    await reconnected;
    assert.deepEqual(webParticipants(await requestWeb(peer, 'resync')), initial);

    await open();
    await viewer.leave();
    await departure(8);
  });

  test('web snapshots and participant broadcasts isolate public and private viewers after a border crossing', async () => {
    const publicRoom = await joinRoom();
    const privateRoom = await joinRoom();
    const crossing = await joinRoom();
    for (const room of [privateRoom, crossing]) {
      room.send('input', { x: 1, y: 0 });
      await until(() => playerFor(room).privateAreaId === '102');
      room.send('input', { x: 0, y: 0 });
      await until(() => playerFor(room).motion === 'idle');
    }

    const publicEvents = participantEvents(publicRoom);
    const privateEvents = participantEvents(privateRoom);
    const publicParticipants = webParticipants(await requestWeb(publicRoom, 'open'));
    const privateParticipants = webParticipants(await requestWeb(privateRoom, 'open', privateWebRequest), 'private-browser');
    assert.deepEqual(publicParticipants.map(p => p.sessionId), [publicRoom.sessionId]);
    assert.deepEqual(privateParticipants.map(p => p.sessionId), [privateRoom.sessionId]);
    const beforeCrossing = webParticipants(await requestWeb(crossing, 'open', privateWebRequest), 'private-browser');
    assert.deepEqual(beforeCrossing.map(p => p.sessionId), [privateRoom.sessionId, crossing.sessionId]);
    await until(() => privateEvents.length === 2);
    assert.deepEqual(privateEvents[1].payload, { participants: beforeCrossing });
    assert.deepEqual(webParticipants(await requestWeb(publicRoom, 'resync')), publicParticipants);
    assert.deepEqual(publicEvents.map(event => event.payload), [{ participants: publicParticipants }]);

    crossing.send('input', { x: -1, y: 0 });
    await until(() => playerFor(crossing).privateAreaId === '' && privateEvents.length === 3);
    crossing.send('input', { x: 0, y: 0 });
    assert.deepEqual(privateEvents[2].payload, { participants: privateParticipants });
    const afterCrossing = webParticipants(await requestWeb(crossing, 'open'));
    assert.deepEqual(afterCrossing.map(p => p.sessionId), [publicRoom.sessionId, crossing.sessionId]);
    assert.ok(afterCrossing[1].joinedAt > beforeCrossing[1].joinedAt);
    await until(() => publicEvents.length === 2);
    assert.deepEqual(publicEvents[1].payload, { participants: afterCrossing });
    assert.deepEqual(webParticipants(await requestWeb(privateRoom, 'resync', privateWebRequest), 'private-browser'), privateParticipants);
    assert.equal(privateEvents.length, 3);
  });

  test('Space KV and resource revisions survive room disposal and a fresh server process', async () => {
    db.prepare(`INSERT INTO plugin_kv (space_id, plugin_id, resource_id, key, value_json, revision, updated_at)
      VALUES ('main', 'poll', 'counter', 'legacy', 'true', 40, 0)`).run();
    const main = await joinRoom();
    const other = await joinRoom(undefined, 'other');
    const command = { command: 'increment' };
    const reserve = { command: 'reserve-revision' };
    assert.equal((await request(main, 'command', command)).revision, 41);
    assert.equal((await request(main, 'command', reserve)).revision, 42);
    assert.equal((await request(other, 'open')).data, 0);
    assert.equal((await request(other, 'command', command)).revision, 1);
    assert.equal(readStored('main', 'counter', 'count'), 1);
    assert.equal(readStored('other', 'counter', 'count'), 1);

    const oldRoomId = main.roomId;
    await main.leave();
    await until(() => !matchMaker.getLocalRoomById(oldRoomId));
    const recreated = await joinRoom();
    assert.notEqual(recreated.roomId, oldRoomId);
    assert.equal((await request(recreated, 'open')).data, 1);
    assert.equal((await request(recreated, 'command', command)).revision, 43);
    assert.equal((await request(recreated, 'command', reserve)).revision, 44);
    assert.equal(readStored('other', 'counter', 'count'), 1);
    await Promise.all([recreated.leave(), other.leave()]);
    await stopServer();

    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      const { server } = await import('./apps/backend/src/app.config.ts');
      const { db } = await import('./apps/backend/src/db.ts');
      await server.listen(0, '127.0.0.1');
      process.send(server.transport.server.address().port);
      process.on('message', async () => {
        await server.gracefullyShutdown(false);
        db.close();
        process.exit(0);
      });
    `], { cwd: repoRoot, env: process.env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let port: number | undefined;
    let errors = '';
    child.on('message', value => { if (typeof value === 'number') port = value; });
    child.stderr?.setEncoding('utf8').on('data', (value: string) => { errors += value; });
    const exit = once(child, 'exit');
    try {
      await until(() => port !== undefined || child.exitCode !== null, 10_000);
      assert.ok(port, errors);
      const fresh = `http://127.0.0.1:${port}`;
      const room = await joinSpace(fresh, await identity(fresh));
      try {
        assert.equal((await request(room, 'open')).data, 2);
        const next: PluginResponse = await request(room, 'command', command);
        assert.equal(next.revision, 45);
        assert.equal(next.data, 3);
      } finally {
        await room.leave();
      }
    } finally {
      if (child.connected) child.send('stop');
      const forceStop = setTimeout(() => child.kill('SIGKILL'), 5000);
      try { assert.deepEqual(await exit, [0, null], errors); }
      finally { clearTimeout(forceStop); }
    }
  });
});
