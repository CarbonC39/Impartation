import { cpSync, copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createTestMap, createTestVisual, visualObjectProperty } from '../../../packages/shared/test-fixtures/world';

const LOCAL_FIXTURE_PLUGIN_IDS = ['fixture.editor', 'fixture.map'] as const;

/** External plugins bundled in {@link createWorldFixture} and required via ENABLED_PLUGINS. */
export const WORLD_FIXTURE_ENABLED_PLUGINS = ['club-poll', ...LOCAL_FIXTURE_PLUGIN_IDS].join(',');

/** Test-only maps exercise the registry without adding destinations to the product map. */
export function createWorldFixture(): string {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-browser-world-'));
  const map = z.object({
    layers: z.array(z.object({ name: z.string(), type: z.string(), objects: z.array(z.record(z.string(), z.unknown())).optional() }).passthrough()),
    tilesets: z.array(z.object({ name: z.string(), image: z.string() }).passthrough()),
  }).passthrough().parse(createTestMap());
  copyFileSync(fileURLToPath(new URL('../../../assets/maps/tiles.png', import.meta.url)), join(directory, 'tiles.png'));
  const image = 'tiles.png';
  map.layers[0].name = 'floor';
  Object.assign(map.layers[0], { visible: true, opacity: 1, x: 0, y: 0 });
  map.layers.find(layer => layer.name === 'spawns')!.objects![0].name = 'entry';
  map.layers.find(layer => layer.name === 'interactions')!.objects!.push({
    name: 'to-studio', class: 'Portal', x: 704, y: 432, width: 48, height: 64,
    properties: [{ name: 'targetMap', value: 'studio' }, { name: 'targetSpawn', value: 'arrival' }],
  });
  const properties = (values: Record<string, unknown>) => Object.entries(values).map(([name, value]) => ({ name, value }));
  map.layers.find(layer => layer.name === 'interactions')!.objects!.push(
    { id: 20, name: 'sofa-selector', class: 'variantSelector', point: true, x: 360, y: 456,
      properties: properties({ action: 'sit', facing: 'down', targetObjectId: 90, variants: 'computer,book,drawing-board,empty' }) },
    { id: 32, name: 'selector-web', class: 'web', x: 352, y: 448, width: 32, height: 32,
      properties: [...properties({ resourceId: 'selector-canvas' }), visualObjectProperty(35)] },
    { id: 30, name: 'quiet-room', class: 'privateArea', x: 256, y: 432, width: 128, height: 64 },
    { id: 33, name: 'quiet-room-control', class: 'privateAreaControl', x: 320, y: 464, width: 64, height: 32,
      properties: [{ name: 'areaObjectId', type: 'object', value: 30 }, { name: 'visualObjectId', type: 'object', value: 34 }] },
    { id: 31, name: 'mirror', class: 'wardrobe', x: 320, y: 432, width: 32, height: 32, properties: [visualObjectProperty(36)] },
    { id: 191, name: 'native-crown', class: 'attachment', x: 416, y: 336, width: 48, height: 40,
      properties: [...properties({ mode: 'single-unique', attachmentIds: 'party-crown' }), visualObjectProperty(190)] },
  );
  map.layers.push({ name: 'variant-decor', type: 'objectgroup', objects: [
    createTestVisual(35, { x: 376, y: 456 }),
    createTestVisual(36, { x: 336, y: 440 }),
    { id: 34, name: 'quiet-room-control-visual', gid: 14, x: 368, y: 496, width: 16, height: 16 },
    { id: 190, name: 'source-visual', gid: 10, x: 432, y: 368, width: 16, height: 16 },
    { id: 90, name: 'sofa-item', gid: 8, x: 384, y: 448, width: 16, height: 16,
      properties: properties({ 'variant.computer': 6, 'variant.book': 18, 'variant.drawing-board': 31, 'variant.empty': -1 }) },
  ] });
  map.layers.push({ name: 'sorted-desk', type: 'tilelayer', width: 48, height: 32, visible: true, opacity: 1, x: 0, y: 0,
    properties: [{ name: 'ySort', type: 'bool', value: true }],
    data: Array.from({ length: 48 * 32 }, (_, index) => index === 27 * 48 + 24 ? 1 : 0),
  });
  Object.assign(map.tilesets[0], { image, imagewidth: 256, imageheight: 288, columns: 16, tilecount: 288 });
  writeFileSync(join(directory, 'entry.tmj'), JSON.stringify(map));
  writeFileSync(join(directory, 'atlas.tsj'), JSON.stringify({ ...map.tilesets[0], image }));
  const studio = {
    orientation: 'orthogonal', infinite: false, width: 24, height: 16, tilewidth: 16, tileheight: 16,
    tilesets: [{ firstgid: 1, source: 'atlas.tsj' }, { ...map.tilesets[0], firstgid: 289, name: 'details' }],
    layers: [
      { name: 'plugin-visuals', type: 'objectgroup', objects: [
        createTestVisual(201, { x: 96, y: 144 }),
        createTestVisual(202, { x: 152, y: 96 }),
        createTestVisual(203, { x: 232, y: 96 }),
      ] },
      { name: 'floor', type: 'tilelayer', width: 24, height: 16, data: Array.from({ length: 384 }, () => 1) },
      { name: 'artwork', type: 'group', layers: [
        { name: 'decorations', type: 'tilelayer', width: 24, height: 16, data: Array.from({ length: 384 }, () => 291), opacity: 0.5 },
      ] },
      { name: 'spawns', type: 'objectgroup', objects: [{ name: 'arrival', point: true, x: 96, y: 96 }] },
      { name: 'collisions', type: 'objectgroup', objects: [] },
      { name: 'interactions', type: 'objectgroup', objects: [{ name: 'return', class: 'Portal', x: 16, y: 64, width: 32, height: 64,
        properties: [{ name: 'targetMap', value: 'workspace' }, { name: 'targetSpawn', value: 'entry' }] },
        { name: 'test-poll', class: 'clubPoll', x: 80, y: 130, width: 32, height: 32, properties: [...properties({ resourceId: 'test-poll' }), visualObjectProperty(201)] },
        { name: 'test-editor', class: 'fixtureEditor', x: 128, y: 80, width: 48, height: 32, properties: [...properties({ resourceId: 'test-editor' }), visualObjectProperty(202)] },
        { name: 'test-map-plugin', class: 'fixtureMap', x: 216, y: 80, width: 32, height: 32, properties: [...properties({ resourceId: 'test-map-plugin' }), visualObjectProperty(203)] },
      ] },
    ],
  };
  writeFileSync(join(directory, 'studio.tmj'), JSON.stringify(studio));
  addOfficialPluginsFixture(directory);
  const registryPath = join(directory, 'registry.json');
  writeFileSync(registryPath, JSON.stringify({ maps: [
    { id: 'workspace', file: 'entry.tmj', defaultSpawn: 'entry' },
    { id: 'studio', file: 'studio.tmj', defaultSpawn: 'arrival' },
    { id: 'official-plugins', file: 'official-plugins.tmj', defaultSpawn: 'entry' },
  ], spaces: [{ id: 'main', name: 'Main', cover: 'tiles.png', initialMap: 'workspace', maps: ['workspace', 'studio', 'official-plugins'] }, { id: 'other', name: 'Other', cover: 'tiles.png', initialMap: 'studio', maps: ['workspace', 'studio'] }] }));
  mkdirSync(join(directory, 'plugins', 'web'), { recursive: true });
  writeFileSync(join(directory, 'plugins', 'web', 'config.json'), JSON.stringify({
    'shared-document': { url: 'https://tools.example/resources/shared-document' },
    'shared-canvas': { url: 'https://tools.example/resources/shared-canvas', mode: 'embed' },
    'selector-canvas': { url: 'https://tools.example/resources/shared-canvas', mode: 'embed' },
    'shared-drawing': { url: 'https://tools.example/resources/shared-drawing', mode: 'embed', manualExternalOpen: true },
  }));
  const plugins = join(directory, 'plugins');
  cpSync(fileURLToPath(new URL('../../../examples/plugins/dist/club-poll', import.meta.url)), join(plugins, 'club-poll'), { recursive: true });
  for (const id of LOCAL_FIXTURE_PLUGIN_IDS) {
    cpSync(fileURLToPath(new URL(`./fixtures/${id}`, import.meta.url)), join(plugins, id), { recursive: true });
  }
  const editorAssets = join(plugins, 'fixture.editor', 'assets', 'nested');
  mkdirSync(editorAssets, { recursive: true });
  copyFileSync(join(directory, 'tiles.png'), join(editorAssets, 'tiles.png'));
  copyFileSync(
    fileURLToPath(new URL('../../../node_modules/@fontsource/pixelify-sans/files/pixelify-sans-latin-400-normal.woff2', import.meta.url)),
    join(editorAssets, 'ui.woff2'),
  );
  return registryPath;
}

/** Generate a minimal standard silent 16-bit mono PCM WAV buffer for jukebox E2E tests. */
function createSilentWavBuffer(durationMs: number, sampleRate = 8000): Buffer {
  const channels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const samples = Math.max(1, Math.round((durationMs / 1000) * sampleRate));
  const dataSize = samples * channels * bytesPerSample;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  buffer.writeUInt16LE(channels * bytesPerSample, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

/** Self-contained test map and silent WAV library for official Random & Jukebox E2E tests. */
function addOfficialPluginsFixture(directory: string): void {
  const map = {
    type: 'map',
    orientation: 'orthogonal',
    infinite: false,
    width: 32,
    height: 18,
    tilewidth: 16,
    tileheight: 16,
    tilesets: [{ firstgid: 1, source: 'atlas.tsj' }],
    layers: [
      { name: 'floor', type: 'tilelayer', width: 32, height: 18, visible: true, opacity: 1, x: 0, y: 0,
        data: Array.from({ length: 32 * 18 }, () => 1) },
      { name: 'spawns', type: 'objectgroup', objects: [
        { id: 1, name: 'entry', point: true, x: 256, y: 144, width: 0, height: 0 },
      ] },
      { name: 'collisions', type: 'objectgroup', objects: [] },
      { name: 'plugin-visuals', type: 'objectgroup', objects: [
        createTestVisual(301, { x: 144, y: 144 }),
        createTestVisual(302, { x: 368, y: 144 }),
      ] },
      { name: 'interactions', type: 'objectgroup', objects: [
        { id: 3010, name: 'dice-table', class: 'random', x: 112, y: 120, width: 64, height: 48,
          properties: [
            { name: 'resourceId', type: 'string', value: 'official-random-dice' },
            visualObjectProperty(301),
          ] },
        { id: 3020, name: 'e2e-jukebox', class: 'jukebox', x: 336, y: 120, width: 64, height: 48,
          properties: [
            { name: 'resourceId', type: 'string', value: 'official-jukebox' },
            { name: 'collection', type: 'string', value: 'official-e2e' },
            { name: 'radiusTiles', type: 'float', value: 12 },
            visualObjectProperty(302),
          ] },
      ] },
    ],
  };
  writeFileSync(join(directory, 'official-plugins.tmj'), JSON.stringify(map));

  const jukeboxDir = join(directory, 'audio', 'jukebox', 'official-e2e');
  mkdirSync(jukeboxDir, { recursive: true });
  writeFileSync(join(jukeboxDir, '01-dawn.wav'), createSilentWavBuffer(3_000));
  writeFileSync(join(jukeboxDir, '02-dusk.wav'), createSilentWavBuffer(3_000));
  writeFileSync(join(jukeboxDir, '03-ambient.wav'), createSilentWavBuffer(20_000));
}
