import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createTestMap, createTestVisual, visualObjectProperty, type TiledObject } from '../../../packages/shared/test-fixtures/world.js';
import { DEFAULT_WORLD_REGISTRY_PATH, parseWorldCliArgs, runWorldCli } from '../src/world-cli.js';
import { png } from './emote-fixtures.js';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const BUILTIN_TILES_PNG = fileURLToPath(new URL('../../../assets/maps/tiles.png', import.meta.url));

function createHostileEnv(
  uncreatedDbDir: string,
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    NODE_ENV: 'production',
    DATABASE_PATH: join(uncreatedDbDir, 'nested', 'should-not-be-created.sqlite'),
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function runCliSubprocess(args: string[], env: NodeJS.ProcessEnv, cwd = REPO_ROOT) {
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', 'apps/backend/src/world-cli.ts', ...args],
    { cwd, env, encoding: 'utf8', timeout: 20_000 },
  );
}

interface TempWorldOptions {
  cover?: string;
  createCover?: boolean;
  defaultSpawn?: string;
  tilesetImage?: string;
  extraInteractionObjects?: TiledObject[];
  extraVisuals?: TiledObject[];
}

function createTempWorld(rootDir: string, options: TempWorldOptions = {}) {
  const worldDir = join(rootDir, 'world');
  mkdirSync(join(worldDir, 'covers'), { recursive: true });
  copyFileSync(BUILTIN_TILES_PNG, join(worldDir, 'tiles.png'));

  const cover = options.cover ?? 'covers/main.png';
  if (options.createCover !== false && !cover.startsWith('..')) {
    const coverTarget = join(worldDir, cover);
    mkdirSync(dirname(coverTarget), { recursive: true });
    if (cover.endsWith('.svg')) {
      writeFileSync(coverTarget, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    } else {
      copyFileSync(BUILTIN_TILES_PNG, coverTarget);
    }
  }

  const source = createTestMap();
  source.layers[3].objects.push(...(options.extraInteractionObjects ?? []));
  source.layers[4].objects.push(...(options.extraVisuals ?? []));
  const map = {
    ...source,
    tilesets: source.tilesets.map(tileset => ({
      ...tileset,
      image: options.tilesetImage ?? 'tiles.png',
    })),
  };

  writeFileSync(join(worldDir, 'lobby.tmj'), JSON.stringify(map));
  const registryPath = join(worldDir, 'registry.json');
  writeFileSync(
    registryPath,
    JSON.stringify({
      maps: [
        {
          id: 'lobby',
          file: 'lobby.tmj',
          defaultSpawn: options.defaultSpawn ?? 'default',
        },
      ],
      spaces: [
        {
          id: 'studio',
          name: 'Studio',
          cover,
          initialMap: 'lobby',
          maps: ['lobby'],
        },
      ],
    }),
  );

  return { worldDir, registryPath };
}

test('world CLI counts accepted emotes and reports skipped files on stderr', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'world-cli-emotes-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const { worldDir } = createTempWorld(scratch);
  const pack = join(worldDir, 'emotes', 'test');
  mkdirSync(pack, { recursive: true });
  writeFileSync(join(pack, 'valid.png'), png());
  writeFileSync(join(pack, 'spoof.png'), '<svg/>');
  const result = runCliSubprocess(['--world', worldDir], createHostileEnv(join(scratch, 'no-db')));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^  Emotes: 1 pack\(s\), 1 emote\(s\)$/m);
  assert.match(result.stderr, /spoof\.png.*PNG signature mismatch/);
  assert.doesNotMatch(result.stdout, /spoof\.png/);
});

test('parseWorldCliArgs resolves flags, positional paths, env vars, and default built-in registry', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'world-cli-parse-'));
  try {
    const existingDir = join(scratch, 'my-world');
    mkdirSync(existingDir);

    assert.deepEqual(parseWorldCliArgs(['--help'], {}, scratch), { kind: 'help' });
    assert.deepEqual(parseWorldCliArgs(['-h'], {}, scratch), { kind: 'help' });

    assert.deepEqual(parseWorldCliArgs(['--world', existingDir], {}, scratch), {
      kind: 'validate',
      enabledPlugins: [],
      worldRoot: existingDir,
      registryPath: join(existingDir, 'registry.json'),
    });

    assert.deepEqual(parseWorldCliArgs([`--world=${existingDir}`], {}, scratch), {
      kind: 'validate',
      enabledPlugins: [],
      worldRoot: existingDir,
      registryPath: join(existingDir, 'registry.json'),
    });

    const customReg = join(existingDir, 'custom.json');
    assert.deepEqual(parseWorldCliArgs(['--registry', customReg], {}, scratch), {
      kind: 'validate',
      enabledPlugins: [],
      worldRoot: existingDir,
      registryPath: customReg,
    });

    assert.deepEqual(parseWorldCliArgs([existingDir], {}, scratch), {
      kind: 'validate',
      enabledPlugins: [],
      worldRoot: existingDir,
      registryPath: join(existingDir, 'registry.json'),
    });

    assert.deepEqual(parseWorldCliArgs([customReg], {}, scratch), {
      kind: 'validate',
      enabledPlugins: [],
      worldRoot: existingDir,
      registryPath: customReg,
    });

    assert.deepEqual(parseWorldCliArgs([], { WORLD_DIR: existingDir }, scratch), {
      kind: 'validate',
      enabledPlugins: [],
      worldRoot: existingDir,
      registryPath: join(existingDir, 'registry.json'),
    });

    assert.deepEqual(parseWorldCliArgs([], {}, scratch), {
      kind: 'validate',
      enabledPlugins: [],
      worldRoot: dirname(DEFAULT_WORLD_REGISTRY_PATH),
      registryPath: DEFAULT_WORLD_REGISTRY_PATH,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('world-cli subprocess validates built-in world under hostile env without creating DB directory', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'world-cli-hostile-'));
  const uncreatedDbDir = join(scratch, 'db-must-not-exist');
  try {
    const env = createHostileEnv(uncreatedDbDir);

    const helpResult = runCliSubprocess(['--help'], env);
    assert.equal(helpResult.status, 0, helpResult.stderr);
    assert.match(helpResult.stdout, /Usage:/);
    assert.match(helpResult.stdout, /--world <dir>/);
    assert.match(helpResult.stdout, /--registry <file>/);
    assert.doesNotMatch(helpResult.stdout, /OFFICIAL_PLUGINS/);
    assert.equal(existsSync(uncreatedDbDir), false);

    const defaultResult = runCliSubprocess([], env);
    assert.equal(defaultResult.status, 0, defaultResult.stderr);
    assert.match(defaultResult.stdout, /World validation passed\./);
    assert.match(defaultResult.stdout, /Spaces \(\d+\):.*main/);
    assert.match(defaultResult.stdout, /Maps \(\d+\):.*lobby \(\d+x\d+px\)/);
    assert.match(defaultResult.stdout, /Assets: \d+ map asset\(s\), \d+ cover\(s\)/);
    assert.equal(existsSync(uncreatedDbDir), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('world-cli subprocess validates temp world via --world, positional dir, --registry, and env vars', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'world-cli-valid-'));
  const uncreatedDbDir = join(scratch, 'db-must-not-exist');
  try {
    const { worldDir, registryPath } = createTempWorld(scratch);
    const env = createHostileEnv(uncreatedDbDir);

    for (const [args, envOverrides] of [
      [['--world', worldDir], {}],
      [[worldDir], {}],
      [['--registry', registryPath], {}],
      [[registryPath], {}],
      [[], { WORLD_DIR: worldDir }],
    ] as Array<[string[], Record<string, string>]>) {
      const result = runCliSubprocess(args, createHostileEnv(uncreatedDbDir, envOverrides));
      assert.equal(result.status, 0, `Expected exit 0 for args=${JSON.stringify(args)}: ${result.stderr}`);
      assert.match(result.stdout, /Spaces \(1\): studio/);
      assert.match(result.stdout, /Maps \(1\): lobby \(\d+x\d+px\)/);
      assert.match(result.stdout, /Assets: 1 map asset\(s\), 1 cover\(s\), 0 bgm track\(s\) \(2 total\)/);
    }

    // Also verify pure in-process helper returns identical success without side effects.
    const inProcess = await runWorldCli(['--world', worldDir], env);
    assert.equal(inProcess.exitCode, 0, inProcess.stderr);
    assert.match(inProcess.stdout, /Spaces \(1\): studio/);
    assert.equal(existsSync(uncreatedDbDir), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('world-cli subprocess fails with exit code 1 on invalid worlds and invalid CLI invocations', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'world-cli-invalid-'));
  const uncreatedDbDir = join(scratch, 'db-must-not-exist');
  try {
    const env = createHostileEnv(uncreatedDbDir);

    // 1. Missing default spawn
    const missingSpawnRoot = join(scratch, 'missing-spawn');
    const missingSpawn = createTempWorld(missingSpawnRoot, { defaultSpawn: 'nonexistent' });
    const missingSpawnRes = runCliSubprocess(['--world', missingSpawn.worldDir], env);
    assert.equal(missingSpawnRes.status, 1);
    assert.match(missingSpawnRes.stderr, /Unknown default spawn/i);

    // 2. Broken Portal
    const brokenPortalRoot = join(scratch, 'broken-portal');
    const brokenPortal = createTempWorld(brokenPortalRoot, {
      extraInteractionObjects: [{
        id: 99,
        name: 'bad-portal',
        class: 'Portal',
        x: 64,
        y: 64,
        width: 32,
        height: 32,
        properties: [
          { name: 'targetMap', type: 'string', value: 'missing-map' },
          { name: 'targetSpawn', type: 'string', value: 'default' },
        ],
      }],
    });
    const brokenPortalRes = runCliSubprocess(['--world', brokenPortal.worldDir], env);
    assert.equal(brokenPortalRes.status, 1);
    assert.match(brokenPortalRes.stderr, /Invalid Portal destination/i);

    // 3. Escaping ../ asset path
    const outsidePng = join(scratch, 'outside.png');
    copyFileSync(BUILTIN_TILES_PNG, outsidePng);
    const traversalRoot = join(scratch, 'traversal');
    const traversal = createTempWorld(traversalRoot, { tilesetImage: '../../outside.png' });
    const traversalRes = runCliSubprocess(['--world', traversal.worldDir], env);
    assert.equal(traversalRes.status, 1);
    assert.match(traversalRes.stderr, /outside world root/i);

    // 4. Escaping symlink asset path
    const symlinkRoot = join(scratch, 'symlink');
    const symlinkWorld = createTempWorld(symlinkRoot, { tilesetImage: 'escape.png' });
    symlinkSync(outsidePng, join(symlinkWorld.worldDir, 'escape.png'));
    const symlinkRes = runCliSubprocess(['--world', symlinkWorld.worldDir], env);
    assert.equal(symlinkRes.status, 1);
    assert.match(symlinkRes.stderr, /outside world root/i);

    // 5. Missing Space cover
    const missingCoverRoot = join(scratch, 'missing-cover');
    const missingCover = createTempWorld(missingCoverRoot, {
      cover: 'covers/missing.png',
      createCover: false,
    });
    const missingCoverRes = runCliSubprocess(['--world', missingCover.worldDir], env);
    assert.equal(missingCoverRes.status, 1);
    assert.match(missingCoverRes.stderr, /space cover/i);

    // 6. Disallowed .svg Space cover
    const svgCoverRoot = join(scratch, 'svg-cover');
    const svgCover = createTempWorld(svgCoverRoot, { cover: 'covers/logo.svg' });
    const svgCoverRes = runCliSubprocess(['--world', svgCover.worldDir], env);
    assert.equal(svgCoverRes.status, 1);
    assert.match(svgCoverRes.stderr, /disallowed file extension/i);

    // 7. CLI argument & env errors
    const validRoot = join(scratch, 'valid');
    const validWorld = createTempWorld(validRoot);

    const bothFlags = runCliSubprocess(['--world', validWorld.worldDir, '--registry', validWorld.registryPath], env);
    assert.equal(bothFlags.status, 1);
    assert.match(bothFlags.stderr, /Cannot specify both --world and --registry/);

    const unknownFlag = runCliSubprocess(['--unknown-flag'], env);
    assert.equal(unknownFlag.status, 1);
    assert.match(unknownFlag.stderr, /Unknown option: --unknown-flag/);

    const missingValue = runCliSubprocess(['--world'], env);
    assert.equal(missingValue.status, 1);
    assert.match(missingValue.stderr, /Missing value for --world/);

    const extraPositional = runCliSubprocess([validWorld.worldDir, 'extra'], env);
    assert.equal(extraPositional.status, 1);
    assert.match(extraPositional.stderr, /Unexpected extra argument: extra/);

    assert.equal(existsSync(uncreatedDbDir), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('world CLI requires explicit external plugin authorization and checks artifacts without executing them', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'world-cli-plugins-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const pluginZone: TiledObject = {
    id: 99, name: 'poll-kiosk', class: 'poll', x: 320, y: 360, width: 32, height: 32,
    properties: [{ name: 'resourceId', type: 'string', value: 'daily-poll' }, visualObjectProperty(199)],
  };
  const extraVisuals = [createTestVisual(199, { x: 336, y: 376 })];
  const { worldDir } = createTempWorld(scratch, { extraInteractionObjects: [pluginZone], extraVisuals });
  const pluginDir = join(worldDir, 'plugins', 'poll');
  mkdirSync(pluginDir, { recursive: true });
  const manifest = { id: 'poll', name: 'Poll', author: 'Tester', apiVersion: 2, version: '1', zoneKinds: ['poll'], server: true, client: { label: 'Poll', load: 'interaction', style: true } };
  const manifestPath = join(pluginDir, 'manifest.json');
  const serverPath = join(pluginDir, 'server.js');
  const clientPath = join(pluginDir, 'client.js');
  const stylePath = join(pluginDir, 'style.css');
  writeFileSync(stylePath, ':host {}');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const unevaluatedSource = "throw new Error('CLI executed plugin code');\nexport default {};";
  writeFileSync(serverPath, unevaluatedSource);
  writeFileSync(clientPath, unevaluatedSource);

  const uncreatedDbDir = join(scratch, 'no-db');
  const env = createHostileEnv(uncreatedDbDir);

  // Without ENABLED_PLUGINS or --plugins, external plugins are NOT auto-discovered.
  const unauthorized = runCliSubprocess(['--world', worldDir], env);
  assert.equal(unauthorized.status, 1);
  assert.match(unauthorized.stderr, /Unregistered interaction kind "poll" on object "poll-kiosk" in map "lobby"/);
  assert.match(unauthorized.stderr, /ENABLED_PLUGINS/);

  for (const args of [['--plugins', 'poll, poll'], ['--plugins=poll']]) {
    const explicit = await runWorldCli(['--world', worldDir, ...args], { ...env, ENABLED_PLUGINS: 'missing' });
    assert.equal(explicit.exitCode, 0, explicit.stderr);
    assert.match(explicit.stdout, /Plugins \(2\): web, poll/);
  }
  assert.match((await runWorldCli([worldDir], { ...env, ENABLED_PLUGINS: 'poll' })).stdout, /Plugins \(2\): web, poll/);
  assert.match((await runWorldCli([worldDir, '--plugins='], env)).stderr, /Unregistered interaction kind "poll"/);
  assert.match((await runWorldCli([worldDir, '--plugins=../poll'], env)).stderr, /Invalid plugin ID/);

  // Explicit --plugins= passes on a world without external zones.
  const builtinOnly = createTempWorld(join(scratch, 'web-only'));
  assert.match((await runWorldCli([builtinOnly.worldDir, '--plugins='], env)).stdout, /Plugins \(1\): web/);

  writeFileSync(manifestPath, JSON.stringify({ ...manifest, apiVersion: 1 }));
  assert.match((await runWorldCli([worldDir, '--plugins=poll'], env)).stderr, /Invalid plugin manifest.*apiVersion/s);
  writeFileSync(manifestPath, JSON.stringify(manifest));

  writeFileSync(serverPath, "import './dependency.js';\nexport default {};");
  writeFileSync(clientPath, 'export default { broken: ( };');
  assert.equal((await runWorldCli([worldDir, '--plugins=poll'], env)).exitCode, 0);
  rmSync(stylePath);
  assert.match((await runWorldCli([worldDir, '--plugins=poll'], env)).stderr, /stylesheet.*style.css/);
  writeFileSync(stylePath, ':host {}');

  const invalidWorld = createTempWorld(join(scratch, 'bad-resource'), {
    extraInteractionObjects: [{ ...pluginZone,
      properties: [{ name: 'resourceId', type: 'string', value: '   ' }, visualObjectProperty(199)] }],
    extraVisuals,
  });
  mkdirSync(join(invalidWorld.worldDir, 'plugins', 'poll'), { recursive: true });
  writeFileSync(join(invalidWorld.worldDir, 'plugins', 'poll', 'manifest.json'), JSON.stringify({ ...manifest, client: undefined }));
  writeFileSync(join(invalidWorld.worldDir, 'plugins', 'poll', 'server.js'), unevaluatedSource);
  const invalidResource = await runWorldCli([invalidWorld.worldDir, '--plugins=poll'], env);
  assert.equal(invalidResource.exitCode, 1);
  assert.match(invalidResource.stderr, /Too small/);
  assert.equal(existsSync(uncreatedDbDir), false);
});

test('world CLI validates official web zones, config-only directory, and rejects official ID conflicts', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'world-cli-official-web-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const { worldDir } = createTempWorld(scratch);
  const env = createHostileEnv(join(scratch, 'no-db'), { IDENTITY_BASE_URL: 'https://workspace.example/' });
  const configDir = join(worldDir, 'plugins', 'web');
  mkdirSync(configDir, { recursive: true });
  const file = join(configDir, 'config.json');
  const tool = { url: 'https://tools.example/editor', mode: 'embed', allowSameOrigin: true };
  writeFileSync(file, JSON.stringify({ tools: { 'shared-canvas': tool } }));
  const valid = runCliSubprocess(['--world', worldDir], env);
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /Plugins \(1\): web/);

  writeFileSync(file, JSON.stringify({ 'shared-canvas': { ...tool, url: 'https://workspace.example/editor' } }));
  assert.match((await runWorldCli([worldDir], env)).stderr, /allowSameOrigin cannot be enabled/);
  writeFileSync(file, JSON.stringify({ 'shared-canvas': { ...tool, mode: 'invalid' } }));
  assert.equal((await runWorldCli([worldDir], env)).exitCode, 1);
  writeFileSync(file, JSON.stringify({ 'message-wall': tool }));
  assert.match((await runWorldCli([worldDir], env)).stderr, /message-wall must match a web interaction resource/);

  writeFileSync(file, ' '.repeat(64 * 1024 + 1));
  assert.match((await runWorldCli([worldDir], env)).stderr, /web plugin config.*exceeds maximum allowed size/);
  const outside = join(scratch, 'outside.json');
  writeFileSync(outside, '{}');
  rmSync(file);
  symlinkSync(outside, file);
  assert.match((await runWorldCli([worldDir], env)).stderr, /web plugin config.*symbolic link/);
  rmSync(file);

  // Conflicting manifest.json or --plugins=web fails clearly.
  assert.match((await runWorldCli([worldDir, '--plugins=web'], env)).stderr, /Duplicate plugin ID "web"/);
  writeFileSync(join(configDir, 'manifest.json'), '{}');
  assert.match((await runWorldCli([worldDir], env)).stderr, /Duplicate plugin ID "web"/);
  rmSync(join(configDir, 'manifest.json'));

  const invalidZone = createTempWorld(join(scratch, 'invalid-zone'), { extraInteractionObjects: [
    { id: 99, name: 'unconfigured', class: 'web', x: 320, y: 360, width: 32, height: 32, properties: [visualObjectProperty(199)] },
  ], extraVisuals: [createTestVisual(199, { x: 336, y: 376 })] });
  assert.match((await runWorldCli([invalidZone.worldDir], env)).stderr, /Too small/);
});

test('world CLI validates official random/jukebox Tiled properties statically and reports jukebox warnings', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'world-cli-official-props-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const env = createHostileEnv(join(scratch, 'no-db'));
  const visuals = [createTestVisual(199, { x: 336, y: 376 })];

  // String sides on random zone fails statically with map, object, and property name.
  const badSides = createTempWorld(join(scratch, 'bad-sides'), {
    extraInteractionObjects: [{
      id: 99, name: 'dice-table', class: 'random', x: 320, y: 360, width: 32, height: 32,
      properties: [
        { name: 'resourceId', type: 'string', value: 'dice-1' },
        { name: 'sides', type: 'string', value: '6' },
        visualObjectProperty(199),
      ],
    }],
    extraVisuals: visuals,
  });
  const badSidesRes = await runWorldCli([badSides.worldDir], env);
  assert.equal(badSidesRes.exitCode, 1);
  assert.match(badSidesRes.stderr, /Map "lobby", object "dice-table" \(random\).*"sides"/);

  // Inverted min/max fails statically.
  const badRange = createTempWorld(join(scratch, 'bad-range'), {
    extraInteractionObjects: [{
      id: 99, name: 'rng-table', class: 'random', x: 320, y: 360, width: 32, height: 32,
      properties: [
        { name: 'resourceId', type: 'string', value: 'rng-1' },
        { name: 'mode', type: 'string', value: 'integer' },
        { name: 'min', type: 'float', value: 50 },
        { name: 'max', type: 'float', value: 10 },
        visualObjectProperty(199),
      ],
    }],
    extraVisuals: visuals,
  });
  const badRangeRes = await runWorldCli([badRange.worldDir], env);
  assert.equal(badRangeRes.exitCode, 1);
  assert.match(badRangeRes.stderr, /Map "lobby", object "rng-table" \(random\).*"min"\/"max"/);

  // Invalid jukebox collection name fails statically.
  const badCollection = createTempWorld(join(scratch, 'bad-collection'), {
    extraInteractionObjects: [{
      id: 99, name: 'cafe-jukebox', class: 'jukebox', x: 320, y: 360, width: 32, height: 32,
      properties: [
        { name: 'resourceId', type: 'string', value: 'jb-1' },
        { name: 'collection', type: 'string', value: '../secret' },
        visualObjectProperty(199),
      ],
    }],
    extraVisuals: visuals,
  });
  const badCollectionRes = await runWorldCli([badCollection.worldDir], env);
  assert.equal(badCollectionRes.exitCode, 1);
  assert.match(badCollectionRes.stderr, /Map "lobby", object "cafe-jukebox" \(jukebox\).*"collection"/);

  // Out-of-bounds radiusTiles fails statically.
  const badRadius = createTempWorld(join(scratch, 'bad-radius'), {
    extraInteractionObjects: [{
      id: 99, name: 'cafe-jukebox', class: 'jukebox', x: 320, y: 360, width: 32, height: 32,
      properties: [
        { name: 'resourceId', type: 'string', value: 'jb-1' },
        { name: 'radiusTiles', type: 'float', value: 65 },
        visualObjectProperty(199),
      ],
    }],
    extraVisuals: visuals,
  });
  const badRadiusRes = await runWorldCli([badRadius.worldDir], env);
  assert.equal(badRadiusRes.exitCode, 1);
  assert.match(badRadiusRes.stderr, /Map "lobby", object "cafe-jukebox" \(jukebox\).*"radiusTiles"/);

  // Conflicting jukebox collections on same resourceId in one Space fail statically in CLI.
  const conflictJukebox = createTempWorld(join(scratch, 'conflict-jukebox'), {
    extraInteractionObjects: [
      {
        id: 98, name: 'jb-a', class: 'jukebox', x: 320, y: 360, width: 32, height: 32,
        properties: [
          { name: 'resourceId', type: 'string', value: 'shared-jb' },
          { name: 'collection', type: 'string', value: 'cafe' },
          visualObjectProperty(199),
        ],
      },
      {
        id: 99, name: 'jb-b', class: 'jukebox', x: 360, y: 360, width: 32, height: 32,
        properties: [
          { name: 'resourceId', type: 'string', value: 'shared-jb' },
          { name: 'collection', type: 'string', value: 'lofi' },
          visualObjectProperty(200),
        ],
      },
    ],
    extraVisuals: [...visuals, createTestVisual(200, { x: 376, y: 376 })],
  });
  const conflictJukeboxRes = await runWorldCli([conflictJukebox.worldDir], env);
  assert.equal(conflictJukeboxRes.exitCode, 1);
  assert.match(conflictJukeboxRes.stderr, /conflicting collections "cafe".*"lofi"/);

  // Valid jukebox zone with Unicode collection scans world audio/jukebox/<collection>/ and reports skipped files on stderr.
  const validJukebox = createTempWorld(join(scratch, 'valid-jukebox'), {
    extraInteractionObjects: [{
      id: 99, name: 'cafe-jukebox', class: 'jukebox', x: 320, y: 360, width: 32, height: 32,
      properties: [
        { name: 'resourceId', type: 'string', value: 'jb-1' },
        { name: 'collection', type: 'string', value: '咖啡厅' },
        { name: 'radiusTiles', type: 'float', value: 8 },
        visualObjectProperty(199),
      ],
    }],
    extraVisuals: visuals,
  });
  const cafeDir = join(validJukebox.worldDir, 'audio', 'jukebox', '咖啡厅');
  mkdirSync(cafeDir, { recursive: true });
  writeFileSync(join(cafeDir, 'notes.txt'), 'not audio');
  const validRes = await runWorldCli([validJukebox.worldDir], env);
  assert.equal(validRes.exitCode, 0, validRes.stderr);
  assert.match(validRes.stdout, /Plugins \(2\): jukebox, web/);
  assert.match(validRes.stdout, /Jukebox: 1 collection\(s\), 0 track\(s\): 咖啡厅 \(0 track\(s\)\)/);
  assert.match(validRes.stderr, /notes\.txt/);
});
