import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { InteractionRegistry, type InteractionDefinition } from '@impartation/shared';
import { createTestMap, createTestVisual, visualObjectProperty } from '../../../packages/shared/test-fixtures/world.js';
import { loadConfig } from '../src/config-schema.js';
import { loadServerPluginModule, readPluginArtifact } from '../src/plugin-runtime.js';
import { loadWorldRegistry } from '../src/world-loader.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

test('pure loader modules have zero module-level side effects under hostile env', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'impartation-pure-loaders-'));
  const uncreatedDbDir = join(tempDir, 'must-not-exist');
  const uncreatedDbPath = join(uncreatedDbDir, 'world.sqlite');
  const missingWorld = join(tempDir, 'missing');
  const readyPath = join(tempDir, 'ready.txt');
  try {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: 'production',
      PORT: 'not-a-number',
      SPACE_MAX_CLIENTS: '-5',
      REGISTRATION_MODE: 'code',
      DATABASE_PATH: uncreatedDbPath,
      WORLD_DIR: missingWorld,
    };
    const result = spawnSync(process.execPath, [
      '--import', 'tsx', '--input-type=module', '-e',
      `
      import { writeFileSync } from 'node:fs';
      const configMod = await import('./apps/backend/src/config-schema.ts');
      const dbMod = await import('./apps/backend/src/database.ts');
      const worldMod = await import('./apps/backend/src/world-loader.ts');
      const pluginMod = await import('./apps/backend/src/plugins/loader.ts');
      const validationMod = await import('./apps/backend/src/plugins/world-validation.ts');
      if (typeof configMod.loadConfig !== 'function') process.exit(2);
      if (typeof dbMod.openDatabase !== 'function') process.exit(3);
      if (typeof worldMod.loadWorldRegistry !== 'function') process.exit(4);
      if (typeof pluginMod.scanPluginsStatic !== 'function') process.exit(5);
      if (typeof validationMod.preparePlugins !== 'function') process.exit(6);
      writeFileSync(${JSON.stringify(readyPath)}, 'PURE_IMPORTS_OK');
      `,
    ], { cwd: repoRoot, env, encoding: 'utf8' });

    assert.equal(result.status, 0, `stderr=${result.stderr} stdout=${result.stdout}`);
    assert.equal(readFileSync(readyPath, 'utf8'), 'PURE_IMPORTS_OK');
    assert.equal(existsSync(uncreatedDbDir), false, 'Importing database.ts must not create DB directories or files');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('loadConfig validates passed env independently of process.env', () => {
  const dev = loadConfig({ PORT: '3001', SPACE_MAX_CLIENTS: '16' });
  assert.equal(dev.config.PORT, 3001);
  assert.equal(dev.config.SPACE_MAX_CLIENTS, 16);
  assert.equal(dev.voiceConfig.connectRadius, 320);
  assert.deepEqual(dev.voiceTurnUrls, []);

  assert.throws(
    () => loadConfig({ NODE_ENV: 'production' }),
    /Production requires a private IDENTITY_SECRET/,
  );

  const prod = loadConfig({
    NODE_ENV: 'production',
    IDENTITY_SECRET: 'production-secret-at-least-thirty-two-characters',
    IDENTITY_BASE_URL: 'https://space.example.test',
    IDENTITY_TRUSTED_ORIGINS: 'https://space.example.test',
  });
  assert.equal(prod.config.IDENTITY_BASE_URL, 'https://space.example.test');
});

test('loadWorldRegistry forwards custom InteractionRegistry definitions to parseWorldMap', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'impartation-world-loader-'));
  try {
    copyFileSync(fileURLToPath(new URL('../../../assets/maps/tiles.png', import.meta.url)), join(tempDir, 'tiles.png'));
    const source = createTestMap();
    source.layers[3].objects.push({
      id: 99,
      name: 'plugin-kiosk',
      class: 'pluginKiosk',
      x: 320,
      y: 320,
      width: 32,
      height: 32,
      properties: [{ name: 'topic', type: 'string', value: 'announcements' }, visualObjectProperty(199)],
    });
    source.layers[4].objects.push(createTestVisual(199, { x: 336, y: 336 }));
    const map = {
      ...source,
      tilesets: source.tilesets.map(tileset => ({
        ...tileset,
        image: 'tiles.png',
      })),
    };
    writeFileSync(join(tempDir, 'lobby.tmj'), JSON.stringify(map));
    const registryPath = join(tempDir, 'registry.json');
    writeFileSync(registryPath, JSON.stringify({
      maps: [{ id: 'lobby', file: 'lobby.tmj', defaultSpawn: 'default' }],
      spaces: [{ id: 'main', name: 'Main', cover: 'tiles.png', initialMap: 'lobby', maps: ['lobby'] }],
    }));

    const seenTopics: string[] = [];
    const acceptingDefinitions = new InteractionRegistry<InteractionDefinition>().register('pluginKiosk', {
      validate(zone) {
        if (typeof zone.properties.topic !== 'string' || !zone.properties.topic) {
          throw new Error('pluginKiosk requires topic');
        }
        seenTopics.push(zone.properties.topic);
      },
    });
    const loaded = loadWorldRegistry(registryPath, acceptingDefinitions);
    assert.deepEqual(seenTopics, ['announcements']);
    assert.equal(loaded.registry.maps[0]?.world.zones.some(z => z.kind === 'pluginKiosk'), true);

    const rejectingDefinitions = new InteractionRegistry<InteractionDefinition>().register('pluginKiosk', {
      validate() {
        throw new Error('custom plugin zone rejected');
      },
    });
    assert.throws(() => loadWorldRegistry(registryPath, rejectingDefinitions), /custom plugin zone rejected/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('client artifacts are served byte for byte with stable content hashes', t => {
  const root = mkdtempSync(join(tmpdir(), 'impartation-artifacts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = Buffer.from('/* 中文 */\r\nexport default { mount() {} };\n');
  const js = join(root, 'client.js');
  const css = join(root, 'style.css');
  writeFileSync(js, source);
  writeFileSync(css, source);
  const first = readPluginArtifact(js);
  assert.deepEqual(first.code, source);
  assert.equal(readPluginArtifact(css).hash, first.hash);
  writeFileSync(js, Buffer.concat([source, Buffer.from(' ')]));
  assert.notEqual(readPluginArtifact(js).hash, first.hash);
});

test('Node loads v2 ESM and builtin imports with no tsx or node_modules in the plugin directory', t => {
  const root = mkdtempSync(join(tmpdir(), 'impartation-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'io.example.standalone');
  mkdirSync(directory);
  writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}');
  const file = join(directory, 'server.js');
  writeFileSync(file, `
    import { basename } from 'node:path';
    export default {
      create() { return { onMapState() { return basename('/example/value'); } }; }
    };
  `);
  const loader = new URL('../src/plugin-runtime.ts', import.meta.url).href;
  const resultPath = join(root, 'result.txt');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { writeFileSync } from 'node:fs';
    import { loadServerPluginModule } from ${JSON.stringify(loader)};
    const server = await loadServerPluginModule('io.example.standalone', ${JSON.stringify(file)});
    writeFileSync(${JSON.stringify(resultPath)}, server.create({}).onMapState({}));
  `], { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(resultPath, 'utf8'), 'value');
});

test('server entry loading checks default exports and reloads changed content', async t => {
  const root = mkdtempSync(join(tmpdir(), 'impartation-server-modules-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'server.js');
  writeFileSync(file, 'export default { create() { return {}; } };');
  const first = await loadServerPluginModule('test', file);
  assert.equal(await loadServerPluginModule('test', file), first);
  writeFileSync(file, 'export default { create() { return {}; }, prepare() { return {}; } };');
  assert.notEqual(await loadServerPluginModule('test', file), first);
  writeFileSync(file, 'export const create = () => ({});');
  await assert.rejects(loadServerPluginModule('test', file), /"test" requires a default object export with create/);
  writeFileSync(file, 'export default { create() { return {}; }, prepare: "invalid" };');
  await assert.rejects(loadServerPluginModule('test', file), /prepare to be functions/);
  const brokenUrl = pathToFileURL(join(root, 'missing.js'));
  writeFileSync(file, `import '${brokenUrl.href}'; export default { create() { return {}; } };`);
  await assert.rejects(loadServerPluginModule('test', file), /Could not load server.js for plugin "test"/);
});
