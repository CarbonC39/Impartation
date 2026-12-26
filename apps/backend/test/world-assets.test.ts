import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { boot } from '@colyseus/testing';
import { loadConfig } from '../src/config-schema.js';
import { MAX_TEMPLATE_DEPTH, normalizeTiledMap, resolveTiledProject } from '../src/tiled-normalizer.js';
import {
  WORLD_IMAGE_EXTENSIONS,
  WORLD_TILED_DATA_EXTENSIONS,
  resolveSafeWorldPath,
  resolveWorldRoot,
} from '../src/world-assets.js';
import { MAX_WORLD_ASSETS, loadWorldRegistry } from '../src/world-loader.js';

// Minimal valid 1x1 transparent PNG bytes.
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex',
);

const defaultRegistryPath = fileURLToPath(new URL('../../../assets/maps/registry.json', import.meta.url));

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function createBaseMap(overrides: Record<string, unknown> = {}) {
  return {
    type: 'map',
    orientation: 'orthogonal',
    infinite: false,
    width: 8,
    height: 8,
    tilewidth: 16,
    tileheight: 16,
    tilesets: [
      {
        firstgid: 1,
        name: 'tiles',
        image: 'tiles.png',
        tilewidth: 16,
        tileheight: 16,
        columns: 1,
        tilecount: 1,
      },
    ],
    layers: [
      { name: 'floor', type: 'tilelayer', width: 8, height: 8, data: Array(64).fill(1) },
      { name: 'spawns', type: 'objectgroup', objects: [{ id: 1, name: 'default', point: true, x: 32, y: 32 }] },
      { name: 'collisions', type: 'objectgroup', objects: [] },
      { name: 'interactions', type: 'objectgroup', objects: [] },
    ],
    ...overrides,
  };
}

function writeMinimalWorld(
  worldDir: string,
  options: {
    cover?: string;
    extraSpaces?: Array<Record<string, unknown>>;
    mapFile?: string;
    mapData?: Record<string, unknown>;
    project?: string;
  } = {},
): string {
  mkdirSync(worldDir, { recursive: true });
  writeFileSync(join(worldDir, 'tiles.png'), TINY_PNG);
  const mapFile = options.mapFile ?? 'lobby.tmj';
  if (!mapFile.startsWith('..') && !mapFile.startsWith('/')) {
    mkdirSync(dirname(join(worldDir, mapFile)), { recursive: true });
    writeFileSync(join(worldDir, mapFile), JSON.stringify(options.mapData ?? createBaseMap()));
  }
  const registryPath = join(worldDir, 'registry.json');
  const registryPayload: Record<string, unknown> = {
    ...(options.project !== undefined ? { project: options.project } : {}),
    maps: [{ id: 'lobby', file: mapFile, defaultSpawn: 'default' }],
    spaces: [
      {
        id: 'main',
        name: 'Main Space',
        cover: options.cover ?? 'tiles.png',
        initialMap: 'lobby',
        maps: ['lobby'],
      },
      ...(options.extraSpaces ?? []),
    ],
  };
  writeFileSync(registryPath, JSON.stringify(registryPayload));
  return registryPath;
}

test('loadConfig resolves WORLD_DIR, legacy MAP_REGISTRY_PATH, default fallback, and rejects setting both', () => {
  const fallback = loadConfig({});
  assert.equal(fallback.config.WORLD_DIR, undefined);
  assert.equal(fallback.config.MAP_REGISTRY_PATH, defaultRegistryPath);
  assert.equal(fallback.config.WORLD_ROOT, dirname(defaultRegistryPath));

  const fromWorldDir = loadConfig({ WORLD_DIR: '  ./custom-world  ' });
  assert.equal(fromWorldDir.config.WORLD_DIR, './custom-world');
  assert.equal(fromWorldDir.config.WORLD_ROOT, resolve('./custom-world'));
  assert.equal(fromWorldDir.config.MAP_REGISTRY_PATH, join(resolve('./custom-world'), 'registry.json'));

  const fromLegacy = loadConfig({ MAP_REGISTRY_PATH: './legacy/world/custom-reg.json' });
  assert.equal(fromLegacy.config.WORLD_DIR, undefined);
  assert.equal(fromLegacy.config.MAP_REGISTRY_PATH, resolve('./legacy/world/custom-reg.json'));
  assert.equal(fromLegacy.config.WORLD_ROOT, dirname(resolve('./legacy/world/custom-reg.json')));

  assert.throws(
    () => loadConfig({ WORLD_DIR: './custom-world', MAP_REGISTRY_PATH: './legacy/registry.json' }),
    /WORLD_DIR and MAP_REGISTRY_PATH cannot both be set/,
  );

  assert.throws(() => loadConfig({ WORLD_DIR: '' }));
  assert.throws(() => loadConfig({ WORLD_DIR: '   ' }));
  assert.throws(() => loadConfig({ MAP_REGISTRY_PATH: '' }));
  assert.throws(() => loadConfig({ MAP_REGISTRY_PATH: '   ' }));
});

test('resolveWorldRoot verifies existence, directory type, and resolves symlinks', () => {
  withTempDir('impartation-world-root-', root => {
    const worldDir = join(root, 'world');
    const linkDir = join(root, 'world-link');
    const filePath = join(root, 'file.txt');
    mkdirSync(worldDir);
    symlinkSync(worldDir, linkDir);
    writeFileSync(filePath, 'not a dir');

    assert.equal(resolveWorldRoot(worldDir), realpathSync(worldDir));
    assert.equal(resolveWorldRoot(linkDir), realpathSync(worldDir));
    assert.throws(() => resolveWorldRoot(join(root, 'missing')));
    assert.throws(() => resolveWorldRoot(filePath), /must be a directory/);
    assert.throws(() => resolveWorldRoot(''), /must not be empty/);
    assert.throws(() => resolveWorldRoot('   '), /must not be empty/);
    assert.throws(() => resolveWorldRoot(`${worldDir}\0`), /NUL/);
  });
});

test('resolveSafeWorldPath permits nested confined assets and rejects traversal, absolute paths, symlinks, non-files, bad extensions, and oversized files', () => {
  withTempDir('impartation-safe-path-', parent => {
    const worldRoot = join(parent, 'world');
    const siblingRoot = join(parent, 'world2');
    const outsideDir = join(parent, 'outside');
    mkdirSync(join(worldRoot, 'covers', 'nested'), { recursive: true });
    mkdirSync(siblingRoot, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const validNested = join(worldRoot, 'covers', 'nested', 'hero.PNG');
    const validRoot = join(worldRoot, 'tiles.webp');
    const inWorldSymlink = join(worldRoot, 'covers', 'alias.png');
    const outsidePng = join(outsideDir, 'secret.png');
    const siblingPng = join(siblingRoot, 'prefix-collision.png');
    const escapingFileLink = join(worldRoot, 'escape.png');
    const escapingDirLink = join(worldRoot, 'escape-dir');
    const svgFile = join(worldRoot, 'icon.svg');
    const tsFile = join(worldRoot, 'plugin.ts');
    const sqliteFile = join(worldRoot, 'db.sqlite');
    const envFile = join(worldRoot, '.env');
    const maskedSvgLink = join(worldRoot, 'masked.png');
    const oversizedPng = join(worldRoot, 'big.png');

    writeFileSync(validNested, TINY_PNG);
    writeFileSync(validRoot, TINY_PNG);
    writeFileSync(outsidePng, TINY_PNG);
    writeFileSync(siblingPng, TINY_PNG);
    writeFileSync(svgFile, '<svg></svg>');
    writeFileSync(tsFile, 'export const x = 1;');
    writeFileSync(sqliteFile, 'SQLite format 3');
    writeFileSync(envFile, 'SECRET=1');
    writeFileSync(oversizedPng, Buffer.alloc(128, 1));
    symlinkSync(validNested, inWorldSymlink);
    symlinkSync(outsidePng, escapingFileLink);
    symlinkSync(outsideDir, escapingDirLink);
    symlinkSync(svgFile, maskedSvgLink);

    // Valid nested & relative references inside worldRoot
    assert.equal(
      resolveSafeWorldPath(worldRoot, worldRoot, 'covers/nested/hero.PNG', {
        kind: 'image',
        allowedExtensions: WORLD_IMAGE_EXTENSIONS,
      }),
      realpathSync(validNested),
    );
    assert.equal(
      resolveSafeWorldPath(worldRoot, join(worldRoot, 'covers', 'nested'), '../../tiles.webp', {
        kind: 'image',
        allowedExtensions: WORLD_IMAGE_EXTENSIONS,
      }),
      realpathSync(validRoot),
    );
    assert.equal(
      resolveSafeWorldPath(worldRoot, worldRoot, 'covers/alias.png', {
        kind: 'image',
        allowedExtensions: WORLD_IMAGE_EXTENSIONS,
      }),
      realpathSync(validNested),
    );

    // Reject empty/whitespace, NUL byte, absolute paths (even inside worldRoot)
    assert.throws(() => resolveSafeWorldPath(worldRoot, worldRoot, '', { kind: 'image' }), /must not be empty/);
    assert.throws(() => resolveSafeWorldPath(worldRoot, worldRoot, '   ', { kind: 'image' }), /must not be empty/);
    assert.throws(() => resolveSafeWorldPath(worldRoot, worldRoot, 'tiles.webp\0', { kind: 'image' }), /NUL/);
    assert.throws(() => resolveSafeWorldPath(worldRoot, worldRoot, validNested, { kind: 'image' }), /must be relative/);
    assert.throws(() => resolveSafeWorldPath(worldRoot, worldRoot, '/etc/passwd', { kind: 'image' }), /must be relative/);

    // Reject ../ traversal and prefix-collision sibling paths
    assert.throws(
      () => resolveSafeWorldPath(worldRoot, worldRoot, '../outside/secret.png', {
        kind: 'image',
        allowedExtensions: WORLD_IMAGE_EXTENSIONS,
      }),
      /outside world root/,
    );
    assert.throws(
      () => resolveSafeWorldPath(worldRoot, worldRoot, '../world2/prefix-collision.png', {
        kind: 'image',
        allowedExtensions: WORLD_IMAGE_EXTENSIONS,
      }),
      /outside world root/,
    );
    assert.throws(
      () => resolveSafeWorldPath(worldRoot, worldRoot, '../nonexistent.png', {
        kind: 'image',
        allowedExtensions: WORLD_IMAGE_EXTENSIONS,
      }),
      /outside world root/,
    );

    // Reject escaping symlinks (file and directory)
    assert.throws(
      () => resolveSafeWorldPath(worldRoot, worldRoot, 'escape.png', {
        kind: 'image',
        allowedExtensions: WORLD_IMAGE_EXTENSIONS,
      }),
      /outside world root/,
    );
    assert.throws(
      () => resolveSafeWorldPath(worldRoot, worldRoot, 'escape-dir/secret.png', {
        kind: 'image',
        allowedExtensions: WORLD_IMAGE_EXTENSIONS,
      }),
      /outside world root/,
    );

    // Reject directories
    assert.throws(
      () => resolveSafeWorldPath(worldRoot, worldRoot, 'covers', { kind: 'image' }),
      /regular file/,
    );
    assert.throws(
      () => resolveSafeWorldPath(worldRoot, worldRoot, '.', { kind: 'image' }),
      /outside world root/,
    );

    // Reject disallowed extensions and symlink extension spoofing
    for (const disallowed of ['icon.svg', 'plugin.ts', 'db.sqlite', '.env', 'masked.png']) {
      assert.throws(
        () => resolveSafeWorldPath(worldRoot, worldRoot, disallowed, {
          kind: 'image',
          allowedExtensions: WORLD_IMAGE_EXTENSIONS,
        }),
        /disallowed file extension/,
        `Expected ${disallowed} to be rejected`,
      );
    }

    // Enforce maxBytes limit
    assert.equal(
      resolveSafeWorldPath(worldRoot, worldRoot, 'big.png', {
        kind: 'image',
        allowedExtensions: WORLD_IMAGE_EXTENSIONS,
        maxBytes: 128,
      }),
      realpathSync(oversizedPng),
    );
    assert.throws(
      () => resolveSafeWorldPath(worldRoot, worldRoot, 'big.png', {
        kind: 'image',
        allowedExtensions: WORLD_IMAGE_EXTENSIONS,
        maxBytes: 127,
      }),
      /exceeds maximum allowed size/,
    );

    // Tiled extensions include .tiled-project
    const projectFile = join(worldRoot, 'world.tiled-project');
    writeFileSync(projectFile, '{}');
    assert.equal(
      resolveSafeWorldPath(worldRoot, worldRoot, 'world.tiled-project', {
        kind: 'project',
        allowedExtensions: WORLD_TILED_DATA_EXTENSIONS,
      }),
      realpathSync(projectFile),
    );
  });
});

test('tiled-normalizer enforces worldRoot confinement and template nesting depth limit', () => {
  withTempDir('impartation-normalizer-confinement-', parent => {
    const worldRoot = join(parent, 'world');
    const outsideDir = join(parent, 'outside');
    mkdirSync(join(worldRoot, 'templates'), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const mapPath = join(worldRoot, 'map.tmj');
    const outsideProject = join(outsideDir, 'evil.tiled-project');
    const outsideTemplate = join(outsideDir, 'evil.tj');
    const outsideTileset = join(outsideDir, 'evil.tsj');
    writeFileSync(outsideProject, JSON.stringify({ propertyTypes: [] }));
    writeFileSync(outsideTemplate, JSON.stringify({ type: 'template', object: { id: 0, name: 'evil', x: 0, y: 0 } }));
    writeFileSync(outsideTileset, JSON.stringify({ type: 'tileset', name: 'evil', tilewidth: 16, tileheight: 16, tilecount: 1, columns: 1 }));

    const escapeTemplateLink = join(worldRoot, 'templates', 'escape.tj');
    symlinkSync(outsideTemplate, escapeTemplateLink);

    // Project escaping worldRoot rejected
    assert.throws(
      () => resolveTiledProject(join(worldRoot, 'registry.json'), '../outside/evil.tiled-project', worldRoot),
      /outside world root/,
    );
    assert.throws(
      () => normalizeTiledMap(createBaseMap(), mapPath, outsideProject, worldRoot),
      /outside world root/,
    );

    // External tileset escaping worldRoot rejected
    const badTilesetMap = createBaseMap({ tilesets: [{ firstgid: 1, source: '../outside/evil.tsj' }] });
    assert.throws(() => normalizeTiledMap(badTilesetMap, mapPath, undefined, worldRoot), /outside world root/);

    // Template escaping worldRoot via ../ or symlink rejected
    const badTemplateMap = createBaseMap({
      layers: [
        { name: 'objects', type: 'objectgroup', objects: [{ id: 1, name: 'x', x: 0, y: 0, template: '../outside/evil.tj' }] },
      ],
    });
    assert.throws(() => normalizeTiledMap(badTemplateMap, mapPath, undefined, worldRoot), /outside world root/);

    const badLinkTemplateMap = createBaseMap({
      layers: [
        { name: 'objects', type: 'objectgroup', objects: [{ id: 1, name: 'x', x: 0, y: 0, template: 'templates/escape.tj' }] },
      ],
    });
    assert.throws(() => normalizeTiledMap(badLinkTemplateMap, mapPath, undefined, worldRoot), /outside world root/);

    // Template nesting depth: MAX_TEMPLATE_DEPTH (16) passes, 17 fails
    for (let i = 1; i <= MAX_TEMPLATE_DEPTH + 1; i += 1) {
      const target = join(worldRoot, 'templates', `t${i}.tj`);
      const body = i === 1
        ? { type: 'template', object: { id: 0, name: 'leaf', x: 0, y: 0, width: 16, height: 16 } }
        : { type: 'template', object: { template: `t${i - 1}.tj` } };
      writeFileSync(target, JSON.stringify(body));
    }
    const maxDepthMap = createBaseMap({
      layers: [
        { name: 'objects', type: 'objectgroup', objects: [{ id: 1, name: 'ok', x: 0, y: 0, template: `templates/t${MAX_TEMPLATE_DEPTH}.tj` }] },
      ],
    });
    assert.doesNotThrow(() => normalizeTiledMap(maxDepthMap, mapPath, undefined, worldRoot));

    const tooDeepMap = createBaseMap({
      layers: [
        { name: 'objects', type: 'objectgroup', objects: [{ id: 1, name: 'deep', x: 0, y: 0, template: `templates/t${MAX_TEMPLATE_DEPTH + 1}.tj` }] },
      ],
    });
    assert.throws(() => normalizeTiledMap(tooDeepMap, mapPath, undefined, worldRoot), /nesting depth exceeds maximum/);
  });
});

test('loadWorldRegistry resolves relative Space covers, preserves legacy/external covers, and enforces confinement', () => {
  withTempDir('impartation-world-loader-covers-', parent => {
    const worldDir = join(parent, 'world');
    const outsideDir = join(parent, 'outside');
    mkdirSync(join(worldDir, 'covers'), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const coverFile = join(worldDir, 'covers', 'main.png');
    writeFileSync(coverFile, TINY_PNG);

    const registryPath = writeMinimalWorld(worldDir, {
      cover: 'covers/main.png',
      extraSpaces: [
        { id: 'legacy', name: 'Legacy', cover: '/maps/tiles.png', initialMap: 'lobby', maps: ['lobby'] },
        { id: 'remote', name: 'Remote', cover: 'https://cdn.example.test/cover.png', initialMap: 'lobby', maps: ['lobby'] },
        { id: 'remote-http', name: 'Remote HTTP', cover: 'http://cdn.example.test/cover.jpg', initialMap: 'lobby', maps: ['lobby'] },
      ],
    });

    const loaded = loadWorldRegistry(registryPath);
    assert.equal(loaded.worldRoot, realpathSync(worldDir));
    assert.equal(loaded.registry.spaces[0]?.cover, '/api/world/covers/main');
    assert.equal(loaded.covers.get('main'), realpathSync(coverFile));
    assert.equal(loaded.registry.spaces[1]?.cover, '/maps/tiles.png');
    assert.equal(loaded.covers.has('legacy'), false);
    assert.equal(loaded.registry.spaces[2]?.cover, 'https://cdn.example.test/cover.png');
    assert.equal(loaded.covers.has('remote'), false);
    assert.equal(loaded.registry.spaces[3]?.cover, 'http://cdn.example.test/cover.jpg');
    assert.equal(loaded.covers.has('remote-http'), false);

    // Reject .svg space cover
    writeFileSync(join(worldDir, 'covers', 'bad.svg'), '<svg></svg>');
    const svgCoverReg = writeMinimalWorld(worldDir, { cover: 'covers/bad.svg' });
    assert.throws(() => loadWorldRegistry(svgCoverReg), /disallowed file extension/);

    // Reject ../ escaping cover
    writeFileSync(join(outsideDir, 'cover.png'), TINY_PNG);
    const escapeCoverReg = writeMinimalWorld(worldDir, { cover: '../outside/cover.png' });
    assert.throws(() => loadWorldRegistry(escapeCoverReg), /outside world root/);

    // Reject symlink escaping cover
    symlinkSync(join(outsideDir, 'cover.png'), join(worldDir, 'covers', 'escape-cover.png'));
    const linkCoverReg = writeMinimalWorld(worldDir, { cover: 'covers/escape-cover.png' });
    assert.throws(() => loadWorldRegistry(linkCoverReg), /outside world root/);

    // Reject map file escaping worldRoot
    writeFileSync(join(outsideDir, 'outside.tmj'), JSON.stringify(createBaseMap()));
    const escapeMapReg = writeMinimalWorld(worldDir, { mapFile: '../outside/outside.tmj' });
    assert.throws(() => loadWorldRegistry(escapeMapReg), /outside world root/);

    // Reject map tileset image escaping worldRoot or using .svg or absolute path
    const badTilesetImageMap = createBaseMap({
      tilesets: [{ firstgid: 1, name: 'tiles', image: '../outside/cover.png', tilewidth: 16, tileheight: 16, columns: 1, tilecount: 1 }],
    });
    assert.throws(() => loadWorldRegistry(writeMinimalWorld(worldDir, { mapData: badTilesetImageMap })), /outside world root/);

    const absTilesetImageMap = createBaseMap({
      tilesets: [{ firstgid: 1, name: 'tiles', image: join(worldDir, 'tiles.png'), tilewidth: 16, tileheight: 16, columns: 1, tilecount: 1 }],
    });
    assert.throws(() => loadWorldRegistry(writeMinimalWorld(worldDir, { mapData: absTilesetImageMap })), /must be relative/);

    const svgTilesetImageMap = createBaseMap({
      tilesets: [{ firstgid: 1, name: 'tiles', image: 'covers/bad.svg', tilewidth: 16, tileheight: 16, columns: 1, tilecount: 1 }],
    });
    assert.throws(() => loadWorldRegistry(writeMinimalWorld(worldDir, { mapData: svgTilesetImageMap })), /disallowed file extension/);

    // Reject tile image in image-collection tileset escaping worldRoot
    const badTileImageMap = createBaseMap({
      tilesets: [
        { firstgid: 1, name: 'tiles', image: 'tiles.png', tilewidth: 16, tileheight: 16, columns: 1, tilecount: 1 },
        { firstgid: 2, name: 'props', tilewidth: 16, tileheight: 16, tilecount: 1, tiles: [{ id: 0, image: '../outside/cover.png' }] },
      ],
    });
    assert.throws(() => loadWorldRegistry(writeMinimalWorld(worldDir, { mapData: badTileImageMap })), /outside world root/);

    // Reject image layer image escaping worldRoot (inside nested group)
    const badImageLayerMap = createBaseMap();
    (badImageLayerMap.layers as unknown[]).push({
      name: 'art',
      type: 'group',
      layers: [{ name: 'backdrop', type: 'imagelayer', image: '../outside/cover.png' }],
    });
    assert.throws(() => loadWorldRegistry(writeMinimalWorld(worldDir, { mapData: badImageLayerMap })), /outside world root/);

    // Reject template escaping worldRoot
    writeFileSync(join(outsideDir, 'tmpl.tj'), JSON.stringify({ type: 'template', object: { id: 0, name: 'outside-obj', x: 0, y: 0 } }));
    const escapeTemplateMap = createBaseMap();
    (escapeTemplateMap.layers as unknown[]).push({
      name: 'decor',
      type: 'objectgroup',
      objects: [{ id: 10, name: 'inst', x: 16, y: 16, template: '../outside/tmpl.tj' }],
    });
    assert.throws(() => loadWorldRegistry(writeMinimalWorld(worldDir, { mapData: escapeTemplateMap })), /outside world root/);

    // Reject registry file itself outside explicit worldRoot
    const outsideReg = writeMinimalWorld(outsideDir);
    assert.throws(() => loadWorldRegistry(outsideReg, undefined, { worldRoot: worldDir }), /outside world root/);
  });
});

test('loadWorldRegistry enforces total world asset cap', () => {
  withTempDir('impartation-asset-cap-', worldDir => {
    const mapData = createBaseMap();
    const layers = mapData.layers as Record<string, unknown>[];
    for (let i = 0; i < MAX_WORLD_ASSETS; i += 1) {
      layers.push({ name: `img-${i}`, type: 'imagelayer', image: 'tiles.png' });
    }
    const registryPath = writeMinimalWorld(worldDir, { mapData });
    assert.throws(() => loadWorldRegistry(registryPath), /maximum asset limit/);
  });
});

test('backend serves hosted Space covers and map assets with X-Content-Type-Options: nosniff under WORLD_DIR', async () => {
  const worldDir = mkdtempSync(join(tmpdir(), 'impartation-http-covers-'));
  const previousEnv = {
    DATABASE_PATH: process.env.DATABASE_PATH,
    WORLD_DIR: process.env.WORLD_DIR,
    MAP_REGISTRY_PATH: process.env.MAP_REGISTRY_PATH,
    EXTERNAL_TOOLS: process.env.EXTERNAL_TOOLS,
  };
  let harness: Awaited<ReturnType<typeof boot>> | undefined;
  let dbClose: (() => void) | undefined;
  try {
    mkdirSync(join(worldDir, 'covers'), { recursive: true });
    writeFileSync(join(worldDir, 'covers', 'hero.png'), TINY_PNG);
    writeMinimalWorld(worldDir, { cover: 'covers/hero.png' });

    process.env.DATABASE_PATH = ':memory:';
    process.env.WORLD_DIR = worldDir;
    delete process.env.MAP_REGISTRY_PATH;
    process.env.EXTERNAL_TOOLS = '{}';

    const { server } = await import('../src/app.config.js');
    const { db } = await import('../src/db.js');
    dbClose = () => db.close();
    harness = await boot(server);
    const endpoint = 'http://127.0.0.1:2568';

    const worldResponse = await fetch(`${endpoint}/api/world`);
    assert.equal(worldResponse.status, 200);
    const worldJson = await worldResponse.json() as {
      spaces: Array<{ id: string; cover: string }>;
      maps: Array<{ id: string; url: string }>;
    };
    assert.equal(worldJson.spaces[0]?.cover, '/api/world/covers/main');

    const coverResponse = await fetch(`${endpoint}${worldJson.spaces[0]!.cover}`);
    assert.equal(coverResponse.status, 200);
    assert.equal(coverResponse.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await coverResponse.arrayBuffer()), TINY_PNG);

    const missingCover = await fetch(`${endpoint}/api/world/covers/nonexistent`);
    assert.equal(missingCover.status, 404);

    const mapJson = await (await fetch(`${endpoint}${worldJson.maps[0]!.url}`)).json() as {
      tilesets: Array<{ image: string }>;
    };
    const assetResponse = await fetch(`${endpoint}${mapJson.tilesets[0]!.image}`);
    assert.equal(assetResponse.status, 200);
    assert.equal(assetResponse.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await assetResponse.arrayBuffer()), TINY_PNG);
  } finally {
    if (harness) await harness.shutdown();
    dbClose?.();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(worldDir, { recursive: true, force: true });
  }
});
