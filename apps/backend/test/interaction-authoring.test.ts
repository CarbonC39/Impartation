import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseWorldMap } from '@impartation/shared';
import { createTestVisual } from '../../../packages/shared/test-fixtures/world.js';

type TiledObject = {
  id: number; name: string; class?: string; type?: string; x: number; y: number;
  width?: number; height?: number; point?: boolean; gid?: number;
  properties?: { name: string; value: unknown }[];
};

const properties = (values: Record<string, unknown>) => Object.entries(values).map(([name, value]) => ({ name, value }));
function makeMap(interactions: TiledObject[], targetObjects: TiledObject[] = []): { layers: unknown[]; [key: string]: unknown } {
  return {
    orientation: 'orthogonal', infinite: false, width: 20, height: 20, tilewidth: 16, tileheight: 16,
    tilesets: [{ firstgid: 1, name: 'test', tilecount: 200 }],
    layers: [
      { name: 'spawns', type: 'objectgroup', objects: [{ id: 1, name: 'entry', point: true, x: 32, y: 32 }] },
      { name: 'collisions', type: 'objectgroup', objects: [] },
      { name: 'decor', type: 'objectgroup', objects: targetObjects },
      { name: 'interactions', type: 'objectgroup', objects: interactions },
    ],
  };
}

function selector(id: number, targetObjectId: number, variants = 'computer,book,drawing-board', x = 48, y = 48): TiledObject {
  return { id, name: `selector-${id}`, class: 'variantSelector', point: true, x, y,
    properties: properties({ action: 'sit', offsetX: 2, targetObjectId, variants }) };
}
function target(id: number, x = 48, y = 64, variants: Record<string, number> = {
  computer: 100, book: 101, 'drawing-board': 102,
}, gid: number | null = 100): TiledObject {
  return { id, name: `decor-${id}`, x, y, width: 16, height: 16, ...(gid === null ? {} : { gid }),
    properties: properties(Object.fromEntries(Object.entries(variants).map(([name, gid]) => [`variant.${name}`, gid]))) };
}
function parse(interactions: TiledObject[], targets: TiledObject[] = []) {
  return parseWorldMap(makeMap(interactions, targets));
}

test('variant selectors resolve stable numeric Tiled IDs and zero-based local tile IDs normalized to GIDs', () => {
  const world = parse([selector(20, 90)], [target(90)]);
  assert.equal(world.selectors.length, 1);
  assert.deepEqual(world.selectors[0], {
    id: '20', kind: 'variantSelector', name: 'selector-20', x: 48, y: 48,
    action: 'sit', offsetX: 2, offsetY: 0, targetObjectId: '90',
    variants: ['computer', 'book', 'drawing-board'],
  });
  assert.deepEqual(world.variantTargets, [{ id: '90', x: 48, y: 48, width: 16, height: 16, gid: 100,
    variants: { computer: 101, book: 102, 'drawing-board': 103 } }]);
  assert.equal(world.actions.length, 0);
});

test('single variant and grouped layer offsets are preserved in world coordinates', () => {
  const raw = makeMap([selector(20, 90, 'computer', 16, 16)], [target(90, 16, 32, { computer: 100 })]);
  raw.layers = [
    raw.layers[0]!, raw.layers[1]!,
    { name: 'offset-group', type: 'group', offsetx: 16, offsety: 32, layers: [
      { name: 'decor', type: 'objectgroup', objects: [target(90, 16, 32, { computer: 100 })] },
      { name: 'interactions', type: 'objectgroup', objects: [selector(20, 90, 'computer', 16, 16)] },
    ] },
  ];
  const world = parseWorldMap(raw);
  assert.deepEqual([world.selectors[0]?.x, world.selectors[0]?.y], [32, 48]);
  assert.deepEqual([world.variantTargets[0]?.x, world.variantTargets[0]?.y], [32, 48]);
  assert.deepEqual(world.variantTargets[0]?.variants, { computer: 101 });
});

test('stable semantic IDs do not depend on authored names and ordinary zones retain custom properties', () => {
  const authored = [
    { id: 20, name: 'renamed-selector', class: 'variantSelector', point: true, x: 48, y: 48,
      properties: properties({ action: 'sit', targetObjectId: 90, variants: 'book' }) },
    { id: 21, name: 'renamed-wardrobe', class: 'wardrobe', x: 80, y: 80, width: 32, height: 16,
      properties: properties({ visualObjectId: 91 }) },
    { id: 22, name: 'custom-zone', class: 'customZone', x: 128, y: 80, width: 32, height: 16,
      properties: properties({ visualObjectId: 92, theme: 'quiet', customFlag: true }) },
  ];
  const world = parse(authored, [target(90, 48, 64, { book: 102 }),
    createTestVisual(91, { x: 96, y: 88 }), createTestVisual(92, { x: 144, y: 88 })]);
  assert.equal(world.selectors[0]?.id, '20');
  assert.equal(world.zones.find(zone => zone.kind === 'wardrobe')?.id, '21');
  assert.deepEqual(world.zones.find(zone => zone.kind === 'customZone')?.properties,
    { visualObjectId: 92, theme: 'quiet', customFlag: true });
});

test('each active zone requires visualObjectId, including a zone with no registered handler', () => {
  const room = { id: 30, name: 'quiet-room', class: 'privateArea', x: 32, y: 64, width: 32, height: 32 };
  for (const [kind, config] of Object.entries({
    board: { resourceId: 'notes' },
    pomodoro: { resourceId: 'timer' },
    wardrobe: {},
    privateAreaControl: { areaObjectId: 30 },
    web: { resourceId: 'site' },
    attachment: { mode: 'single-unique', attachmentIds: 'party-crown' },
    customPlugin: { resourceId: 'custom' },
  })) {
    const zone = { ...room, id: 31, name: 'active-zone', class: kind, properties: properties(config) };
    assert.throws(() => parse([room, zone]), /requires visualObjectId/, kind);
  }
  const portal = { ...room, id: 32, name: 'portal', class: 'Portal', properties: properties({ targetMap: 'map', targetSpawn: 'entry' }) };
  assert.deepEqual(parse([room, portal]).zones.map(zone => zone.visual), [undefined, undefined]);
});

test('zone visuals cannot share a tile object with a variant selector', () => {
  const board = { id: 21, name: 'notes', class: 'board', x: 64, y: 64, width: 16, height: 16,
    properties: properties({ resourceId: 'notes', visualObjectId: 90 }) };
  assert.throws(() => parse([selector(20, 90), board], [target(90)]), /own decorative tile object/);
});

test('private areas are numeric-ID rectangles and reject overlap', () => {
  const world = parse([
    { id: 30, name: 'private-one', class: 'privateArea', x: 32, y: 64, width: 32, height: 32 },
    { id: 31, name: 'private-two', class: 'privateArea', x: 64, y: 64, width: 32, height: 32 },
  ]);
  assert.deepEqual(world.zones.filter(zone => zone.kind === 'privateArea').map(zone => zone.id), ['30', '31']);
  assert.throws(() => parse([
    { id: 30, name: 'one', class: 'privateArea', x: 32, y: 64, width: 32, height: 32 },
    { id: 31, name: 'overlap', class: 'privateArea', x: 48, y: 80, width: 32, height: 32 },
  ]), /Private areas must not overlap/);
});

test('attachment sources require known distinct IDs and the correct count for each mode', () => {
  const source = (mode: string, attachmentIds: string): TiledObject => ({
    id: 40, name: 'attachment-source', class: 'attachment', x: 32, y: 64, width: 32, height: 32,
    properties: properties({ mode, attachmentIds, visualObjectId: 90 }),
  });
  const decor = [createTestVisual(90, { x: 48, y: 80 })];
  assert.equal(parse([source('single-unique', 'party-crown')], decor).zones[0]?.kind, 'attachment');
  assert.equal(parse([source('multiple-unlimited-random', 'cookie,grape')], decor).zones[0]?.kind, 'attachment');
  for (const [mode, ids] of [
    ['single-unique', 'cookie,grape'], ['single-unlimited', 'unknown'],
    ['multiple-unlimited-random', 'cookie'], ['multiple-unlimited-random', 'cookie,cookie'],
  ]) assert.throws(() => parse([source(mode!, ids!)], decor));
});

test('attachment source maps reject manual visual coordinates with or without an object reference', () => {
  const config = { mode: 'single-unique', attachmentIds: 'party-crown' };
  const source = { id: 40, name: 'attachment-source', class: 'attachment', x: 32, y: 64, width: 32, height: 32 };
  const decor = [createTestVisual(90, { x: 48, y: 80 })];
  const oldVisual = { visualGid: 82, visualX: 64, visualY: 96, visualWidth: 16, visualHeight: 32 };
  assert.throws(() => parse([{ ...source, properties: properties({ ...config, ...oldVisual }) }]), /Remove manual visual coordinates/);
  for (const field of properties(oldVisual)) {
    assert.throws(() => parse([{ ...source, properties: [...properties({ ...config, visualObjectId: 90 }), field] }], decor),
      /Remove manual visual coordinates/, field.name);
  }
});

test('parser rejects malformed variant declarations and unresolved or invalid targets', () => {
  assert.throws(() => parse([selector(20, 90, 'computer,computer')], [target(90)]), /Variants must be unique/);
  assert.throws(() => parse([selector(20, 90)], []));
  assert.throws(() => parse([selector(20, 90)], [target(90, 48, 64, { computer: -2, book: 102, 'drawing-board': 103 })]));
  assert.throws(() => parse([selector(20, 90)], [target(90, 48, 64, { computer: 100 })]));
  assert.throws(() => parse([selector(20, 90)], [target(90), target(90)]), /Duplicate variant target Tiled ID/);
});

test('variant targets support transparent rectangle and tile defaults with distinct Tiled origins', () => {
  const rectangle = parse([selector(20, 90, 'computer')], [target(90, 48, 64, { computer: 100 }, null)]);
  assert.deepEqual(rectangle.variantTargets, [{ id: '90', x: 48, y: 64, width: 16, height: 16, gid: 0,
    variants: { computer: 101 } }]);

  const transparentTile = parse([selector(20, 90, 'computer')], [target(90, 48, 64, { computer: -1 }, 0)]);
  assert.deepEqual(transparentTile.variantTargets, [{ id: '90', x: 48, y: 48, width: 16, height: 16, gid: 0,
    variants: { computer: 0 } }]);

  const opaqueTile = parse([selector(20, 90, 'computer')], [target(90, 48, 64, { computer: 100 }, 100)]);
  assert.deepEqual([opaqueTile.variantTargets[0]?.x, opaqueTile.variantTargets[0]?.y, opaqueTile.variantTargets[0]?.gid], [48, 48, 100]);
});

test('zero local ID selects the first tile and minus one selects transparency', () => {
  const world = parse([selector(20, 90, 'computer,empty')], [target(90, 48, 64, { computer: 0, empty: -1 })]);
  assert.deepEqual(world.variantTargets[0]?.variants, { computer: 1, empty: 0 });
});

test('multiple tilesets require an explicit unambiguous variantTileset and validate local IDs', () => {
  const prop = target(90, 48, 64, { computer: 0, book: 6, empty: -1 });
  const raw = makeMap([selector(20, 90, 'computer,book,empty')], [prop]);
  raw.tilesets = [{ firstgid: 1, name: 'floor', tilecount: 12 }, { firstgid: 101, name: 'props', tilecount: 72 }];
  assert.throws(() => parseWorldMap(raw), /variantTileset/);
  prop.properties!.push({ name: 'variantTileset', value: 'props' });
  assert.deepEqual(parseWorldMap(raw).variantTargets[0]?.variants, { computer: 101, book: 107, empty: 0 });
  prop.properties!.find(property => property.name === 'variant.computer')!.value = 72;
  assert.throws(() => parseWorldMap(raw));
  prop.properties!.find(property => property.name === 'variant.computer')!.value = 0;
  prop.properties!.find(property => property.name === 'variantTileset')!.value = 'missing';
  assert.throws(() => parseWorldMap(raw), /variantTileset/);
  prop.properties!.find(property => property.name === 'variantTileset')!.value = 3;
  assert.throws(() => parseWorldMap(raw));
});

test('variant targets reject invalid or missing variant GID bindings and unsupported shapes', () => {
  for (const invalid of [-2, 1.5]) {
    assert.throws(() => parse([selector(20, 90, 'computer')], [target(90, 48, 64, { computer: invalid })]));
  }
  assert.throws(() => parse([selector(20, 90, 'computer,book')], [target(90, 48, 64, { computer: 100 })]));
  for (const shape of [
    { point: true }, { ellipse: true }, { polygon: [{ x: 0, y: 0 }] }, { rotation: 45 },
  ]) {
    assert.throws(() => parse([selector(20, 90, 'computer')], [{ ...target(90, 48, 64, { computer: 100 }), ...shape }]));
  }
});

test('parser rejects duplicate action anchors and multiple selectors claiming one target', () => {
  assert.throws(() => parse([
    selector(20, 90),
    { id: 21, name: 'sit-anchor', class: 'action', point: true, x: 49, y: 49,
      properties: properties({ action: 'sit' }) },
  ], [target(90)]), /Only one anchor per action and grid tile/);
  assert.throws(() => parse([selector(20, 90), selector(21, 90, 'computer', 64, 48)], [target(90)]),
    /Variant targets must have one selector/);
});

test('semantic properties reject duplicate keys, invalid shapes, and invalid wardrobe definitions', () => {
  assert.throws(() => parse([{ ...selector(20, 90), point: false, width: 16, height: 16 }], [target(90)]), /Variant selectors must be points/);
  assert.throws(() => parse([{ id: 20, name: 'wardrobe', class: 'wardrobe', x: 80, y: 80, width: 32, height: 16,
    properties: [{ name: 'unexpected', value: true }, { name: 'unexpected', value: false }] }]), /Duplicate semantic property/);
  assert.throws(() => parse([{ ...selector(20, 90), properties: [
    { name: 'action', value: 'sit' }, { name: 'action', value: 'sit' },
    { name: 'targetObjectId', value: 90 }, { name: 'variants', value: 'computer' },
  ] }]), /Duplicate semantic property/);
  assert.throws(() => parse([selector(20, 90)], [{ ...target(90), properties: [
    { name: 'variant.computer', value: 101 }, { name: 'variant.computer', value: 102 },
    { name: 'variant.book', value: 102 }, { name: 'variant.drawing-board', value: 103 },
  ] }]), /Duplicate target property/);
});


test('attachment visual references use native tile-object GIDs and bottom-left coordinates, including group offsets', () => {
  const source: TiledObject = { id: 50, name: 'native-source', class: 'attachment', x: 32, y: 32, width: 32, height: 32,
    properties: properties({ mode: 'single-unique', attachmentIds: 'party-crown', visualObjectId: 90 }) };
  const tile = { id: 90, name: 'crown', gid: 82, x: 64.5, y: 96.5, width: 16, height: 16 };
  const map = makeMap([source]);
  map.layers.push({ name: 'decoration', type: 'group', offsetx: 16, offsety: 8, layers: [
    { name: 'source-visuals', type: 'objectgroup', objects: [tile] },
  ] });
  const zone = parseWorldMap(map).zones[0]!;
  assert.deepEqual(zone.properties, { mode: 'single-unique', attachmentIds: 'party-crown', visualObjectId: 90 });
  assert.deepEqual(zone.visual, { gid: 82, x: 80.5, y: 88.5, width: 16, height: 16 });
  const wideZone = parse([source], [{ ...tile, width: 32, height: 24 }]).zones[0]!;
  assert.deepEqual(wideZone.visual, { gid: 82, x: 64.5, y: 72.5, width: 32, height: 24 });
  assert.throws(() => parse([source]), /visualObjectId 90 does not reference a Tiled object/);
  assert.throws(() => parse([source], [{ ...tile, width: 0 }]));
  assert.throws(() => parse([source], [{ ...tile, height: 0 }]));
  assert.throws(() => parse([source], [{ ...tile, x: 304, width: 32 }]), /stay inside map bounds/);
  assert.throws(() => parse([source], [{ ...tile, gid: 0x80000052 }]));
  assert.throws(() => parse([source], [{ ...tile, y: 8 }]));
  assert.throws(() => parse([source, { ...source, id: 51, name: 'duplicate-owner' }], [tile]), /own decorative/);
});
