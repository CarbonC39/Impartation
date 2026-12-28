import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { createTestMap } from '../../../packages/shared/test-fixtures/world.js';
import { parseWorldMap, stepMovement, canStand, contains, TILE_SIZE, MIN_TILE_SIZE, MAX_TILE_SIZE,
  PLAYER_SPEED_TILES, PLAYER_FOOTPRINT_TILES, physicsFor, PLAYER_FOOTPRINT, PLAYER_SPEED, TICK_MS,
  InteractionRegistry, validateMapRegistry, validateWorldRegistry, spaceDefinitionSchema,
  worldRegistryResponseSchema, voiceRadiusForTileSize, canHear, canConnectVoice,
  type InteractionDefinition, type VoicePosition } from '@impartation/shared';
import { standsOnAction, findActionAnchor, actionFacingMatches, canAlignAction, movementFacing } from '@impartation/shared';

const raw: unknown = createTestMap();
const authoredRaw: unknown = JSON.parse(readFileSync(new URL('../../../assets/maps/lobby.tmj', import.meta.url), 'utf8'));
const world = parseWorldMap(raw);
const spawn = world.spawns.default;
const record = (value: unknown) => z.record(z.string(), z.unknown()).parse(value);
const array = (value: unknown) => z.array(z.unknown()).parse(value);
function setProperty(object: Record<string, unknown>, name: string, value: unknown) {
  const properties = array(object.properties).map(record);
  const index = properties.findIndex(property => property.name === name);
  if (index < 0) properties.push({ name, value });
  else properties[index] = { ...properties[index], value };
  object.properties = properties;
}
function mutate(change: (map: Record<string, unknown>, layers: Record<string, unknown>[]) => void) {
  const map = record(structuredClone(raw));
  const layers = array(map.layers).map(record);
  map.layers = layers;
  change(map, layers);
  return map;
}
const objects = (layer: Record<string, unknown>) => array(layer.objects).map(record);

test('authored Tiled source supplies map geometry and action anchors', () => {
  const authoredWorld = parseWorldMap(authoredRaw);
  for (const point of Object.values(authoredWorld.spawns)) assert.equal(canStand(authoredWorld, point.x, point.y), true);
  for (const anchor of authoredWorld.actions) {
    assert.equal(canStand(authoredWorld, anchor.x + anchor.offsetX, anchor.y + anchor.offsetY), true);
  }
});

test('deterministic fixture supplies named spawns, collision geometry and interaction resources', () => {
  assert.deepEqual(spawn, { x: 352, y: 384 });
  assert.deepEqual([world.width, world.height], [768, 512]);
  assert.equal(world.collisions.length, 1);
  assert.deepEqual(world.zones.map(zone => zone.kind), ['web', 'web', 'board', 'pomodoro', 'web', 'web']);
  assert.equal(world.zones[0].resourceId, 'lounge-screen');
  assert.equal(contains(world.zones[0], 64, 64), true);
  assert.equal(contains(world.zones[0], 224, 64), false);
});

test('movement normalizes diagonals, clamps ticks, slides along walls and blocks edges', () => {
  const diagonal = stepMovement(world, spawn, { x: 1, y: 1 }, 5000);
  assert.ok(Math.abs(Math.hypot(diagonal.x - spawn.x, diagonal.y - spawn.y) - PLAYER_SPEED * TICK_MS / 1000) < 0.0001);
  const slide = stepMovement(world, { x: 310, y: 250 }, { x: 1, y: 1 }, TICK_MS);
  assert.equal(slide.x, 310); assert.ok(slide.y > 250);
  assert.deepEqual(PLAYER_FOOTPRINT, { width: 12, height: 8 });
  assert.ok(PLAYER_SPEED * TICK_MS / 1000 < Math.min(PLAYER_FOOTPRINT.width, PLAYER_FOOTPRINT.height));
  assert.deepEqual(stepMovement(world, spawn, { x: 0, y: 0 }, 50), spawn);
  assert.deepEqual(stepMovement(world, spawn, { x: 1, y: 1 }, -50), spawn);
});

test('ground footprint permits edge contact, blocks wall entry and respects map bounds', () => {
  const map = { ...world, width: 64, height: 64,
    collisions: [{ x: 16, y: 16, width: 16, height: 16 }] };
  // The footprint is [x-6, x+6] by [y-8, y]; touching the top or bottom is allowed.
  assert.equal(canStand(map, 24, 16), true);
  assert.equal(canStand(map, 24, 16.01), false);
  assert.equal(canStand(map, 24, 40), true);
  assert.equal(canStand(map, 24, 39.99), false);
  assert.equal(canStand(map, 10, 24), true);
  assert.equal(canStand(map, 10.01, 24), false);
  assert.equal(canStand(map, 38, 24), true);
  assert.equal(canStand(map, 37.99, 24), false);
  assert.equal(canStand(map, 6, 32), true);
  assert.equal(canStand(map, 5.99, 32), false);
  assert.equal(canStand(map, 58, 32), true);
  assert.equal(canStand(map, 58.01, 32), false);
  assert.equal(canStand({ ...map, collisions: [] }, 32, 8), true);
  assert.equal(canStand({ ...map, collisions: [] }, 32, 7.99), false);
  assert.equal(canStand({ ...map, collisions: [] }, 32, 64), true);
  assert.equal(canStand({ ...map, collisions: [] }, 32, 64.01), false);
});

test('movement cannot cross a thin wall and fits through a 16px clear passage', () => {
  const thinWall = { ...world, width: 128, height: 64,
    collisions: [{ x: 48, y: 0, width: 1, height: 64 }] };
  let position = { x: 35, y: 32 };
  for (let i = 0; i < 8; i += 1) position = stepMovement(thinWall, position, { x: 1, y: 0 }, TICK_MS);
  assert.ok(position.x <= 42);
  assert.equal(canStand(thinWall, 42, 32), true);
  assert.equal(canStand(thinWall, 42.01, 32), false);

  const thinHorizontalWall = { ...world, width: 128, height: 64,
    collisions: [{ x: 0, y: 32, width: 128, height: 1 }] };
  let verticalPosition = { x: 64, y: 20 };
  for (let i = 0; i < 8; i += 1) verticalPosition = stepMovement(thinHorizontalWall, verticalPosition, { x: 0, y: 1 }, TICK_MS);
  assert.ok(verticalPosition.y <= 32);
  assert.equal(canStand(thinHorizontalWall, 64, 32), true);
  assert.equal(canStand(thinHorizontalWall, 64, 32.01), false);

  const passage = { ...world, width: 64, height: 64,
    collisions: [{ x: 0, y: 0, width: 24, height: 64 }, { x: 40, y: 0, width: 24, height: 64 }] };
  assert.equal(canStand(passage, 32, 32), true);
  let passagePosition = { x: 32, y: 24 };
  for (let i = 0; i < 3; i += 1) passagePosition = stepMovement(passage, passagePosition, { x: 0, y: -1 }, TICK_MS);
  assert.ok(passagePosition.y < 24);
  const upperY = passagePosition.y;
  for (let i = 0; i < 5; i += 1) passagePosition = stepMovement(passage, passagePosition, { x: 0, y: 1 }, TICK_MS);
  assert.ok(passagePosition.y > upperY);
  assert.equal(passagePosition.x, 32);
});

test('action anchors normalize to action objects with optional facing, offsets and linkage', () => {
  const action = world.actions[0];
  assert.deepEqual(action, { id: 'lobby-seat-1', kind: 'action', action: 'sit', x: 408, y: 392,
    facing: 'up', offsetX: 0, offsetY: 0, linkedObjectId: 'desk-1' });
  assert.equal(standsOnAction(action, { x: 400, y: 384.01 }), true);
  assert.equal(standsOnAction(action, { x: 415.99, y: 399.99 }), true);
  assert.equal(standsOnAction(action, { x: 399.99, y: 392 }), true);
  assert.equal(standsOnAction(action, { x: 416, y: 392 }), true);
  assert.equal(standsOnAction(action, { x: 408, y: 400 }), true);

  const noFacing = parseWorldMap(mutate((_map, layers) => {
    const list = objects(layers[3]);
    const object = list.find(item => item.name === 'lobby-seat-1')!;
    object.properties = array(object.properties).map(record).filter(property => property.name !== 'facing');
    layers[3].objects = list;
  }));
  assert.equal(noFacing.actions[0].facing, undefined);

  const offsets = parseWorldMap(mutate((_map, layers) => {
    const list = objects(layers[3]);
    const object = list.find(item => item.name === 'lobby-seat-1')!;
    setProperty(object, 'offsetX', -4);
    setProperty(object, 'offsetY', 6);
    layers[3].objects = list;
  }));
  assert.deepEqual([offsets.actions[0].offsetX, offsets.actions[0].offsetY], [-4, 6]);
  const offset = parseWorldMap(mutate((map, layers) => {
    map.layers = [layers[0], { type: 'group', offsetx: 16, offsety: 16, layers: layers.slice(1) }];
  }));
  assert.deepEqual([offset.actions[0].x, offset.actions[0].y], [424, 408]);
});

test('anchor tiles require ground-footprint area overlap, including across tile boundaries', () => {
  const anchor = world.actions[0]; // tile [400,416) × [384,400)
  for (const position of [{ x: 394, y: 392 }, { x: 422, y: 392 }, { x: 408, y: 384 }, { x: 408, y: 408 }]) {
    assert.equal(standsOnAction(anchor, position), false, 'edge-only contact does not overlap');
  }
  for (const position of [{ x: 394.01, y: 392 }, { x: 421.99, y: 392 }, { x: 408, y: 384.01 }, { x: 408, y: 407.99 }]) {
    assert.equal(standsOnAction(anchor, position), true);
  }
});

test('nearest overlapping anchor is deterministic and is checked before facing', () => {
  const first = world.actions[0];
  const second = { ...first, id: 'zz-adjacent', x: 424, facing: 'down' as const };
  const map = { ...world, actions: [first, second] };
  assert.equal(findActionAnchor(map, { x: 415, y: 392 }, 'sit')?.id, first.id);
  assert.equal(findActionAnchor(map, { x: 417, y: 392 }, 'sit')?.id, second.id);
  assert.equal(findActionAnchor(map, { x: 416, y: 392 }, 'sit')?.id, first.id);
  assert.equal(findActionAnchor({ ...map, actions: [second, first] }, { x: 416, y: 392 }, 'sit')?.id, first.id);
  assert.equal(findActionAnchor(map, { x: 416, y: 392 }, 'wave'), undefined);
  assert.equal(actionFacingMatches(first, 'up'), true);
  for (const facing of ['down', 'left', 'right']) assert.equal(actionFacingMatches(first, facing), false);
  assert.equal(actionFacingMatches({ ...first, facing: undefined }, 'left'), true);
  const offset = { ...first, offsetX: 48 };
  assert.equal(findActionAnchor({ ...world, actions: [offset] }, {
    x: 456, y: 392, action: 'sit', actionTargetId: first.id,
  }, 'sit')?.id, first.id, 'animation updates retain an already active offset anchor');
});

test('action alignment cannot cross thin walls or forbidden areas between clear endpoints', () => {
  const clear = { ...world, collisions: [] };
  const from = { x: 64, y: 64 }; const to = { x: 96, y: 64 };
  assert.equal(canAlignAction(clear, from, to), true);
  assert.equal(canAlignAction({ ...clear, collisions: [{ x: 80, y: 48, width: 1, height: 32 }] }, from, to), false);
  assert.equal(canAlignAction(clear, from, to, position => position.x < 76 || position.x > 84), false);
  assert.equal(canAlignAction(clear, from, from, () => false), false);
});

test('movement facing retains zero direction and resolves cardinal and diagonal input', () => {
  assert.equal(movementFacing({ x: 0, y: 0 }, 'left'), 'left');
  assert.equal(movementFacing({ x: 1, y: 0 }, 'down'), 'right');
  assert.equal(movementFacing({ x: -1, y: 0 }, 'down'), 'left');
  assert.equal(movementFacing({ x: 0, y: -1 }, 'right'), 'up');
  assert.equal(movementFacing({ x: 1, y: 1 }, 'up'), 'down');
});

for (const [name, changes] of Object.entries({
  rectangle: { point: false, width: 16, height: 16 },
  'missing action': { properties: [] },
  'invalid facing': { properties: [{ name: 'action', value: 'sit' }, { name: 'facing', value: 'north' }] },
  'invalid action': { properties: [{ name: 'action', value: 'Bad action' }] },
  'blocked anchor': { x: 350, y: 250 },
  'out of bounds': { x: -1 },
  'duplicate authored id': { name: 'message-wall' },
})) test(`action authoring rejects ${name}`, () => {
  assert.throws(() => parseWorldMap(mutate((_map, layers) => {
    const list = objects(layers[3]);
    Object.assign(list.find(object => object.name === 'lobby-seat-1')!, changes);
    layers[3].objects = list;
  })));
});

test('action offsets must be finite and end on walkable ground', () => {
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => parseWorldMap(mutate((_map, layers) => {
      const list = objects(layers[3]);
      const object = list.find(item => item.name === 'lobby-seat-1')!;
      setProperty(object, 'offsetX', value);
      layers[3].objects = list;
    })));
  }
  for (const [offsetX, offsetY] of [[400, 0], [0, -100]]) {
    assert.throws(() => parseWorldMap(mutate((_map, layers) => {
      const list = objects(layers[3]);
      const object = list.find(item => item.name === 'lobby-seat-1')!;
      setProperty(object, 'offsetX', offsetX);
      setProperty(object, 'offsetY', offsetY);
      layers[3].objects = list;
    })));
  }
});

test('different actions may share a tile but duplicate same-action tile anchors are rejected', () => {
  const sharedTile = (action: string) => mutate((_map, layers) => {
    const list = objects(layers[3]);
    const object = list.find(item => item.name === 'lobby-seat-2')!;
    object.x = 410; object.y = 395;
    setProperty(object, 'action', action);
    layers[3].objects = list;
  });
  assert.equal(parseWorldMap(sharedTile('wave')).actions.length, 2);
  assert.throws(() => parseWorldMap(sharedTile('sit')));
});

test('action linkedObjectId accepts numeric Tiled references and an unset reference', () => {
  for (const [value, expected] of [[9, '9'], [0, undefined]] as const) {
    const parsed = parseWorldMap(mutate((_map, layers) => {
      const list = objects(layers[3]);
      setProperty(list.find(object => object.name === 'lobby-seat-1')!, 'linkedObjectId', value);
      layers[3].objects = list;
    }));
    assert.equal(parsed.actions[0].linkedObjectId, expected);
  }
});

test('point interactions require the explicit action class', () => {
  assert.throws(() => parseWorldMap(mutate((_map, layers) => {
    const list = objects(layers[3]);
    const object = list.find(item => item.name === 'lobby-seat-1')!;
    object.class = 'seat';
    object.properties = array(object.properties).map(record).filter(property => property.name !== 'action');
    layers[3].objects = list;
  })), /Zone interactions must be rectangles/);
});

test('semantic validation accepts independent visual layers, multiple/external tilesets and decorative shapes', () => {
  const map = mutate((map, layers) => {
    layers[0].name = 'floor';
    layers.push({ name: 'floor', type: 'tilelayer', data: 'encoded', encoding: 'base64', compression: 'zlib' });
    layers.push({ name: 'art', type: 'objectgroup', objects: [{ ellipse: true, rotation: 45, x: 1, y: 1 }] });
    layers.push({ name: 'backdrop', type: 'imagelayer', image: 'sky.png' });
    map.tilesets = [{ firstgid: 1, source: 'tiles.tsj' }, { firstgid: 200, name: 'decoration', tiles: [] }];
  });
  assert.deepEqual(parseWorldMap(map), world);
  assert.deepEqual(parseWorldMap(mutate((map, layers) => { layers.shift(); delete map.tilesets; })), world);
});

test('semantic layers support nested groups and offsets, including named spawn selection', () => {
  const map = mutate((map, layers) => {
    const spawns = objects(layers[1]); spawns[0].name = 'arrival';
    layers[1].objects = spawns;
    const grouped = layers.slice(1);
    map.layers = [layers[0], { type: 'group', name: 'world', offsetx: 16, offsety: 16, layers: grouped }];
  });
  const parsed = parseWorldMap(map);
  assert.deepEqual(parsed.spawns.arrival, { x: 368, y: 400 });
  assert.equal(parsed.spawns.default, undefined);
  assert.equal(parsed.zones[0].x, world.zones[0].x + 16);
  assert.equal(parsed.collisions[0].y, world.collisions[0].y + 16);
});

test('interaction kinds are extensible and only registered semantics are validated', () => {
  const definitions = new InteractionRegistry<InteractionDefinition>().register('custom', {
    validate: zone => { z.string().min(1).parse(zone.properties.destination); },
  });
  const map = mutate((_map, layers) => {
    layers[3].objects = [{ name: 'custom-zone', class: 'custom', x: 16, y: 16, width: 32, height: 32,
      properties: [{ name: 'destination', value: 'work' }] }];
  });
  assert.equal(parseWorldMap(map, definitions).zones[0].kind, 'custom');
  assert.equal(parseWorldMap(map).zones[0].properties.destination, 'work');
  const broken = structuredClone(map);
  const layers = array(broken.layers).map(record); const zones = objects(layers[3]);
  zones[0].properties = []; layers[3].objects = zones; broken.layers = layers;
  assert.throws(() => parseWorldMap(broken, definitions));
  assert.throws(() => definitions.register('custom', { validate() {} }));
});

test('registry chooses initial map and named spawn and resolves every Portal destination', () => {
  const withPortal = mutate((_map, layers) => {
    layers[3].objects = [{ name: 'door', class: 'Portal', x: 16, y: 16, width: 32, height: 32,
      properties: [{ name: 'targetMap', value: 'studio' }, { name: 'targetSpawn', value: 'arrival' }] }];
  });
  const home = parseWorldMap(withPortal);
  const studio = { ...world, spawns: { arrival: spawn } };
  const registry = { initialMap: 'home', maps: [
    { id: 'home', url: '/home.json', defaultSpawn: 'default', world: home },
    { id: 'studio', url: '/studio.json', defaultSpawn: 'arrival', world: studio },
  ] };
  assert.equal(validateMapRegistry(registry), registry);
  assert.throws(() => validateMapRegistry({ ...registry, initialMap: 'missing' }));
  assert.throws(() => validateMapRegistry({ ...registry, maps: [registry.maps[0]] }));
  assert.throws(() => validateMapRegistry({ ...registry, maps: [...registry.maps, registry.maps[0]] }));
  assert.throws(() => validateMapRegistry({ ...registry, maps: [registry.maps[0], { ...registry.maps[1], defaultSpawn: 'missing' }] }));
  assert.throws(() => validateMapRegistry({ ...registry, maps: [registry.maps[0], { ...registry.maps[1], world: { ...studio, spawns: { other: spawn } } }] }));
});

for (const [name, change] of Object.entries({
  'non-square tile size': (map: Record<string, unknown>) => { map.tilewidth = 32; map.tileheight = 16; },
  'tile size below minimum': (map: Record<string, unknown>) => { map.tilewidth = 7; map.tileheight = 7; },
  'tile size above maximum': (map: Record<string, unknown>) => { map.tilewidth = 65; map.tileheight = 65; },
  'infinite world': (map: Record<string, unknown>) => { map.infinite = true; },
  'missing semantic layer': (_map: Record<string, unknown>, layers: Record<string, unknown>[]) => { layers.pop(); },
  'duplicate semantic layers': (_map: Record<string, unknown>, layers: Record<string, unknown>[]) => { layers.push(layers[1]); },
  'spawn in wall': (_map: Record<string, unknown>, layers: Record<string, unknown>[]) => { const list = objects(layers[1]); list[0].x = 350; list[0].y = 250; layers[1].objects = list; },
  'rotated collision': (_map: Record<string, unknown>, layers: Record<string, unknown>[]) => { const list = objects(layers[2]); list[0].rotation = 45; layers[2].objects = list; },
  'zero-area collision': (_map: Record<string, unknown>, layers: Record<string, unknown>[]) => { const list = objects(layers[2]); list[0].width = 0; layers[2].objects = list; },
  'polygon collision': (_map: Record<string, unknown>, layers: Record<string, unknown>[]) => { const list = objects(layers[2]); list[0].polygon = [{ x: 0, y: 0 }]; layers[2].objects = list; },
  'duplicate interaction IDs': (_map: Record<string, unknown>, layers: Record<string, unknown>[]) => { const list = objects(layers[3]); list[1].name = list[0].name; layers[3].objects = list; },
  'missing board resource': (_map: Record<string, unknown>, layers: Record<string, unknown>[]) => { const list = objects(layers[3]); list[2].properties = []; layers[3].objects = list; },
  'missing web resource': (_map: Record<string, unknown>, layers: Record<string, unknown>[]) => { const list = objects(layers[3]); list[0].properties = []; layers[3].objects = list; },
  'out-of-bounds interaction': (_map: Record<string, unknown>, layers: Record<string, unknown>[]) => { const list = objects(layers[3]); list[0].width = 9999; layers[3].objects = list; },
})) test(`project semantics reject ${name}`, () => assert.throws(() => parseWorldMap(mutate(change))));


test('Space registry preserves display order and validates member maps and Portal boundaries', () => {
  const maps = ['home', 'studio'].map(id => ({ id, url: `/${id}.json`, defaultSpawn: 'default', world }));
  const spaces = [
    { id: 'z-space', name: 'First', cover: '/covers/first.png', initialMap: 'studio', maps: ['studio', 'home'] },
    { id: 'a-space', name: 'Second', description: 'Optional', cover: '/covers/second.png', initialMap: 'home', maps: ['home'] },
  ];
  const registry = { maps, spaces };
  assert.equal(validateWorldRegistry(registry), registry);
  assert.deepEqual(registry.spaces.map(space => space.id), ['z-space', 'a-space']);
  assert.throws(() => validateWorldRegistry({ maps, spaces: [] }));
  assert.throws(() => validateWorldRegistry({ maps, spaces: [spaces[0], spaces[0]] }));
  for (const changes of [{ maps: ['missing'] }, { initialMap: 'studio' }, { maps: ['home', 'home'] }]) {
    assert.throws(() => validateWorldRegistry({ maps, spaces: [{ ...spaces[1], ...changes }] }));
  }
  assert.throws(() => validateWorldRegistry({ maps: [...maps, maps[0]], spaces }));
  for (const changes of [{ id: 'has spaces' }, { name: '' }, { cover: '' }, { maps: [] }]) {
    assert.equal(spaceDefinitionSchema.safeParse({ ...spaces[0], ...changes }).success, false);
  }
  const home = { ...world, zones: [{ id: 'door', kind: 'Portal', resourceId: 'door', x: 16, y: 16, width: 32, height: 32,
    properties: { targetMap: 'studio', targetSpawn: 'default' } }] };
  const withPortal = [{ ...maps[0], world: home }, maps[1]];
  assert.throws(() => validateWorldRegistry({ maps: withPortal, spaces: [spaces[1]] }), /Invalid Portal/);
  assert.equal(validateWorldRegistry({ maps: withPortal, spaces: [spaces[0]] }).spaces.length, 1);
});

const SQUARE_TILE_SIZES = [8, 16, 21, 24, 32, 48, 64] as const;

test('square tile sizes from 8 to 64 parse dimensions, tileSize, registry schema, and action grid dedup', () => {
  assert.equal(TILE_SIZE, 16);
  assert.equal(MIN_TILE_SIZE, 8);
  assert.equal(MAX_TILE_SIZE, 64);
  for (const tileSize of SQUARE_TILE_SIZES) {
    const rawSized = createTestMap(tileSize);
    const parsed = parseWorldMap(rawSized);
    assert.equal(parsed.tileSize, tileSize);
    assert.equal(parsed.width, rawSized.width * tileSize);
    assert.equal(parsed.height, rawSized.height * tileSize);
    assert.equal(canStand(parsed, parsed.spawns.default.x, parsed.spawns.default.y), true);

    const validated = worldRegistryResponseSchema.parse({
      spaces: [{ id: 'main', name: 'Main', cover: '/cover.png', initialMap: 'map', maps: ['map'] }],
      maps: [{ id: 'map', url: '/map.json', defaultSpawn: 'default', world: parsed }],
    });
    assert.equal(validated.maps[0].world.tileSize, tileSize);
    assert.equal(
      worldRegistryResponseSchema.safeParse({
        spaces: [{ id: 'main', name: 'Main', cover: '/cover.png', initialMap: 'map', maps: ['map'] }],
        maps: [{ id: 'map', url: '/map.json', defaultSpawn: 'default', world: { ...parsed, tileSize: MIN_TILE_SIZE - 1 } }],
      }).success,
      false,
    );
    assert.equal(
      worldRegistryResponseSchema.safeParse({
        spaces: [{ id: 'main', name: 'Main', cover: '/cover.png', initialMap: 'map', maps: ['map'] }],
        maps: [{ id: 'map', url: '/map.json', defaultSpawn: 'default', world: { ...parsed, tileSize: MAX_TILE_SIZE + 1 } }],
      }).success,
      false,
    );

    // Same-action anchors inside one tileSize×tileSize cell are rejected; one tile apart is allowed.
    const sameTile = structuredClone(rawSized);
    sameTile.layers[3].objects.push({
      id: 99, name: 'same-tile-seat', class: 'action',
      x: 25 * tileSize + 1, y: 24 * tileSize + 1, width: 0, height: 0, point: true,
      properties: [{ name: 'action', type: 'string', value: 'sit' }],
    });
    assert.throws(() => parseWorldMap(sameTile), /Only one anchor per action and grid tile/);

    const nextTile = structuredClone(rawSized);
    nextTile.layers[3].objects.push({
      id: 99, name: 'next-tile-seat', class: 'action',
      x: 26 * tileSize + 1, y: 24 * tileSize + 1, width: 0, height: 0, point: true,
      properties: [{ name: 'action', type: 'string', value: 'sit' }],
    });
    assert.equal(parseWorldMap(nextTile).actions.length, 3);
  }
});

test('physicsFor scales movement, footprint clearance, thin-wall anti-tunneling, action overlap, and alignment across square tile sizes', () => {
  for (const tileSize of SQUARE_TILE_SIZES) {
    const phys = physicsFor(tileSize);
    assert.equal(phys.speed, tileSize * PLAYER_SPEED_TILES);
    assert.equal(phys.footprint.width, tileSize * PLAYER_FOOTPRINT_TILES.width);
    assert.equal(phys.footprint.height, tileSize * PLAYER_FOOTPRINT_TILES.height);
    assert.equal(phys.alignmentStep, tileSize * 0.25);

    const parsed = parseWorldMap(createTestMap(tileSize));
    const start = parsed.spawns.default;
    const expectedStep = phys.speed * TICK_MS / 1000;
    assert.ok(expectedStep < Math.min(phys.footprint.width, phys.footprint.height));

    // Movement distance per tick (cardinal and diagonal) scales linearly with tileSize.
    const movedRight = stepMovement(parsed, start, { x: 1, y: 0 }, TICK_MS);
    assert.ok(Math.abs((movedRight.x - start.x) - expectedStep) < 1e-9);
    const movedDiag = stepMovement(parsed, start, { x: 1, y: 1 }, 5000);
    assert.ok(Math.abs(Math.hypot(movedDiag.x - start.x, movedDiag.y - start.y) - expectedStep) < 1e-9);

    // Footprint wall edge contact and blocking.
    const boxMap = {
      ...parsed,
      width: 6 * tileSize,
      height: 6 * tileSize,
      collisions: [{ x: 2 * tileSize, y: 2 * tileSize, width: tileSize, height: tileSize }],
    };
    const halfW = phys.footprint.width / 2;
    const h = phys.footprint.height;
    assert.equal(canStand(boxMap, 2.5 * tileSize, 2 * tileSize), true);
    assert.equal(canStand(boxMap, 2.5 * tileSize, 2 * tileSize + 0.01), false);
    assert.equal(canStand(boxMap, 2.5 * tileSize, 3 * tileSize + h), true);
    assert.equal(canStand(boxMap, 2.5 * tileSize, 3 * tileSize + h - 0.01), false);
    assert.equal(canStand(boxMap, 2 * tileSize - halfW, 2.5 * tileSize), true);
    assert.equal(canStand(boxMap, 2 * tileSize - halfW + 0.01, 2.5 * tileSize), false);
    assert.equal(canStand(boxMap, 3 * tileSize + halfW, 2.5 * tileSize), true);
    assert.equal(canStand(boxMap, 3 * tileSize + halfW - 0.01, 2.5 * tileSize), false);

    // Fits cleanly through a 1-tile-wide clear passage.
    const passage = {
      ...parsed,
      width: 5 * tileSize,
      height: 5 * tileSize,
      collisions: [
        { x: 0, y: 0, width: 2 * tileSize, height: 5 * tileSize },
        { x: 3 * tileSize, y: 0, width: 2 * tileSize, height: 5 * tileSize },
      ],
    };
    assert.equal(canStand(passage, 2.5 * tileSize, 2.5 * tileSize), true);
    const stepped = stepMovement(passage, { x: 2.5 * tileSize, y: 2.5 * tileSize }, { x: 0, y: 1 }, TICK_MS);
    assert.ok(stepped.y > 2.5 * tileSize);

    // Thin-wall anti-tunneling (1px vertical and horizontal walls).
    const verticalThinWall = {
      ...parsed,
      width: 8 * tileSize,
      height: 4 * tileSize,
      collisions: [{ x: 3 * tileSize, y: 0, width: 1, height: 4 * tileSize }],
    };
    let pos = { x: 2 * tileSize, y: 2 * tileSize };
    for (let i = 0; i < 12; i += 1) pos = stepMovement(verticalThinWall, pos, { x: 1, y: 0 }, TICK_MS);
    assert.ok(pos.x <= 3 * tileSize - halfW + 1e-9);
    assert.equal(canStand(verticalThinWall, 3 * tileSize - halfW, 2 * tileSize), true);
    assert.equal(canStand(verticalThinWall, 3 * tileSize - halfW + 0.01, 2 * tileSize), false);

    const horizontalThinWall = {
      ...parsed,
      width: 4 * tileSize,
      height: 8 * tileSize,
      collisions: [{ x: 0, y: 3 * tileSize, width: 4 * tileSize, height: 1 }],
    };
    let vPos = { x: 2 * tileSize, y: 2 * tileSize };
    for (let i = 0; i < 12; i += 1) vPos = stepMovement(horizontalThinWall, vPos, { x: 0, y: 1 }, TICK_MS);
    assert.ok(vPos.y <= 3 * tileSize + 1e-9);
    assert.equal(canStand(horizontalThinWall, 2 * tileSize, 3 * tileSize), true);
    assert.equal(canStand(horizontalThinWall, 2 * tileSize, 3 * tileSize + 0.01), false);

    // Action anchor tile overlap (standsOnAction & findActionAnchor) uses tileSize.
    const anchor = parsed.actions[0]; // tile (25, 24)
    const tx = 25 * tileSize;
    const ty = 24 * tileSize;
    for (const edge of [
      { x: tx - halfW, y: ty + tileSize / 2 },
      { x: tx + tileSize + halfW, y: ty + tileSize / 2 },
      { x: tx + tileSize / 2, y: ty },
      { x: tx + tileSize / 2, y: ty + tileSize + h },
    ]) {
      assert.equal(standsOnAction(anchor, edge, tileSize), false);
      assert.equal(findActionAnchor(parsed, edge, 'sit'), undefined);
    }
    for (const inside of [
      { x: tx - halfW + 0.01, y: ty + tileSize / 2 },
      { x: tx + tileSize + halfW - 0.01, y: ty + tileSize / 2 },
      { x: tx + tileSize / 2, y: ty + 0.01 },
      { x: tx + tileSize / 2, y: ty + tileSize + h - 0.01 },
    ]) {
      assert.equal(standsOnAction(anchor, inside, tileSize), true);
      assert.equal(findActionAnchor(parsed, inside, 'sit')?.id, anchor.id);
    }

    // Alignment step prevents tunneling across thin walls and forbidden gaps.
    const open = { ...parsed, collisions: [] };
    const from = { x: 2 * tileSize, y: 2 * tileSize };
    const to = { x: 4 * tileSize, y: 2 * tileSize };
    assert.equal(canAlignAction(open, from, to), true);
    assert.equal(
      canAlignAction({ ...open, collisions: [{ x: 3 * tileSize, y: tileSize, width: 1, height: 2 * tileSize }] }, from, to),
      false,
    );
    const forbiddenHalf = phys.alignmentStep * 0.6;
    assert.equal(
      canAlignAction(open, from, to, p => Math.abs(p.x - 3 * tileSize) > forbiddenHalf),
      false,
    );
  }
});

test('attachment visual alignment and visualObjectId dimensions respect map tileSize', () => {
  const makeAttachmentMap = (
    tileSize: number,
    attachmentProps: { name: string; value: unknown }[],
    decorObjects: Record<string, unknown>[] = [],
  ) => {
    const base = record(createTestMap(tileSize));
    const layers = array(base.layers).map(record);
    const interactions = objects(layers[3]);
    interactions.push({
      id: 80, name: 'snack-source', class: 'attachment',
      x: 2 * tileSize, y: 2 * tileSize, width: tileSize, height: tileSize,
      properties: attachmentProps,
    });
    layers[3].objects = interactions;
    if (decorObjects.length) {
      layers.push({ id: 5, name: 'decor', type: 'objectgroup', objects: decorObjects });
    }
    base.layers = layers;
    return base;
  };

  // Manual visual grid alignment on 32px map: 32px multiples pass, 16px multiples fail.
  const validManual32 = parseWorldMap(makeAttachmentMap(32, [
    { name: 'mode', value: 'single-unique' },
    { name: 'attachmentIds', value: 'party-crown' },
    { name: 'visualGid', value: 5 },
    { name: 'visualX', value: 32 },
    { name: 'visualY', value: 64 },
  ]));
  const manualZone32 = validManual32.zones.find(zone => zone.id === 'snack-source')!;
  assert.equal(manualZone32.properties.visualX, 32);
  assert.equal(manualZone32.properties.visualY, 64);
  assert.equal(manualZone32.properties.visualWidth, 32);
  assert.equal(manualZone32.properties.visualHeight, 32);
  assert.deepEqual(manualZone32.visual, { gid: 5, x: 32, y: 64, width: 32, height: 32 });

  assert.throws(() => parseWorldMap(makeAttachmentMap(32, [
    { name: 'mode', value: 'single-unique' },
    { name: 'attachmentIds', value: 'party-crown' },
    { name: 'visualGid', value: 5 },
    { name: 'visualX', value: 16 },
    { name: 'visualY', value: 64 },
  ])), /align to the tile grid/);

  assert.throws(() => parseWorldMap(makeAttachmentMap(32, [
    { name: 'mode', value: 'single-unique' },
    { name: 'attachmentIds', value: 'party-crown' },
    { name: 'visualGid', value: 5 },
    { name: 'visualX', value: 32 },
    { name: 'visualY', value: 16 },
  ])), /align to the tile grid/);

  // Manual visual bounds check uses tileSize / visualWidth / visualHeight.
  assert.throws(() => parseWorldMap(makeAttachmentMap(32, [
    { name: 'mode', value: 'single-unique' },
    { name: 'attachmentIds', value: 'party-crown' },
    { name: 'visualGid', value: 5 },
    { name: 'visualX', value: 48 * 32 },
    { name: 'visualY', value: 0 },
  ])), /stay inside map bounds/);

  assert.throws(() => parseWorldMap(makeAttachmentMap(32, [
    { name: 'mode', value: 'single-unique' },
    { name: 'attachmentIds', value: 'party-crown' },
    { name: 'visualGid', value: 5 },
    { name: 'visualX', value: 47 * 32 },
    { name: 'visualY', value: 0 },
    { name: 'visualWidth', value: 64 },
  ])), /stay inside map bounds/);

  // Odd tileSize (21px) manual visual alignment.
  const validManual21 = parseWorldMap(makeAttachmentMap(21, [
    { name: 'mode', value: 'single-unique' },
    { name: 'attachmentIds', value: 'party-crown' },
    { name: 'visualGid', value: 5 },
    { name: 'visualX', value: 42 },
    { name: 'visualY', value: 63 },
  ]));
  const manualZone21 = validManual21.zones.find(zone => zone.id === 'snack-source')!;
  assert.equal(manualZone21.properties.visualWidth, 21);
  assert.equal(manualZone21.properties.visualHeight, 21);
  assert.throws(() => parseWorldMap(makeAttachmentMap(21, [
    { name: 'mode', value: 'single-unique' },
    { name: 'attachmentIds', value: 'party-crown' },
    { name: 'visualGid', value: 5 },
    { name: 'visualX', value: 32 },
    { name: 'visualY', value: 63 },
  ])), /align to the tile grid/);

  // visualObjectId accepts 32×32 and arbitrary upright positive width/height tile objects.
  const objectVisual32 = parseWorldMap(makeAttachmentMap(32, [
    { name: 'mode', value: 'single-unique' },
    { name: 'attachmentIds', value: 'party-crown' },
    { name: 'visualObjectId', value: 90 },
  ], [{ id: 90, name: 'crown', gid: 12, x: 64.5, y: 96.5, width: 32, height: 32 }]));
  const objZone32 = objectVisual32.zones.find(zone => zone.id === 'snack-source')!;
  assert.equal(objZone32.properties.visualGid, 12);
  assert.equal(objZone32.properties.visualX, 64.5);
  assert.equal(objZone32.properties.visualY, 64.5);
  assert.equal(objZone32.properties.visualWidth, 32);
  assert.equal(objZone32.properties.visualHeight, 32);

  const arbitrarySizeVisual = parseWorldMap(makeAttachmentMap(32, [
    { name: 'mode', value: 'single-unique' },
    { name: 'attachmentIds', value: 'party-crown' },
    { name: 'visualObjectId', value: 91 },
  ], [{ id: 91, name: 'tall-prop', gid: 14, x: 100, y: 148, width: 24, height: 48 }]));
  const arbitraryZone = arbitrarySizeVisual.zones.find(zone => zone.id === 'snack-source')!;
  assert.equal(arbitraryZone.properties.visualX, 100);
  assert.equal(arbitraryZone.properties.visualY, 100);
  assert.equal(arbitraryZone.properties.visualWidth, 24);
  assert.equal(arbitraryZone.properties.visualHeight, 48);

  // visualObjectId still rejects out-of-bounds or non-positive sizes.
  assert.throws(() => parseWorldMap(makeAttachmentMap(32, [
    { name: 'mode', value: 'single-unique' },
    { name: 'attachmentIds', value: 'party-crown' },
    { name: 'visualObjectId', value: 92 },
  ], [{ id: 92, name: 'zero-prop', gid: 14, x: 100, y: 148, width: 0, height: 32 }])));
  assert.throws(() => parseWorldMap(makeAttachmentMap(32, [
    { name: 'mode', value: 'single-unique' },
    { name: 'attachmentIds', value: 'party-crown' },
    { name: 'visualObjectId', value: 93 },
  ], [{ id: 93, name: 'oob-prop', gid: 14, x: 48 * 32 - 16, y: 64, width: 32, height: 32 }])), /stay inside map bounds/);
});

test('voiceRadiusForTileSize, canHear, and canConnectVoice preserve logical-tile distance across tile sizes', () => {
  assert.equal(voiceRadiusForTileSize(320), 320);
  assert.equal(voiceRadiusForTileSize(320, 16), 320);
  assert.equal(voiceRadiusForTileSize(320, 32), 640);
  assert.equal(voiceRadiusForTileSize(320, 64), 1280);
  assert.equal(voiceRadiusForTileSize(320, 8), 160);
  assert.equal(voiceRadiusForTileSize(320, 21), 420);

  const player = (x: number, y: number, privateAreaId = ''): VoicePosition => ({
    mapId: 'lobby', privateAreaId, x, y, connected: true, voiceEnabled: true,
  });

  // 320 baseline pixels = 20 logical tiles on every tileSize.
  for (const tileSize of [16, 32, 64]) {
    const origin = player(0, 0);
    const atBoundary = player(20 * tileSize, 0);
    const beyondBoundary = player(20 * tileSize + 0.01, 0);
    assert.equal(canHear(origin, atBoundary, 320, tileSize), true);
    assert.equal(canConnectVoice(origin, atBoundary, 320, tileSize), true);
    assert.equal(canHear(origin, beyondBoundary, 320, tileSize), false);
    assert.equal(canConnectVoice(origin, beyondBoundary, 320, tileSize), false);
  }

  // On a 32px map, 480px (15 tiles) is audible with tileSize=32, but outside the 16px default (320px).
  const a = player(0, 0);
  const b = player(480, 0);
  assert.equal(canHear(a, b, 320, 32), true);
  assert.equal(canConnectVoice(a, b, 320, 32), true);
  assert.equal(canHear(a, b, 320), false);
  assert.equal(canConnectVoice(a, b, 320), false);

  // Private area directionality still holds with scaled tileSize.
  const privAtBoundary = player(640, 0, 'room-1');
  const privBeyond = player(640.01, 0, 'room-1');
  assert.equal(canHear(a, privAtBoundary, 320, 32), true);
  assert.equal(canHear(privAtBoundary, a, 320, 32), false);
  assert.equal(canConnectVoice(a, privAtBoundary, 320, 32), true);
  assert.equal(canConnectVoice(a, privBeyond, 320, 32), false);
});

test('board and pomodoro visuals resolve decorative tile objects and survive the registry response', () => {
  const definition = mutate((_map, layers) => {
    const zones = objects(layers[3]);
    setProperty(zones.find(zone => zone.class === 'board')!, 'visualObjectId', 90);
    setProperty(zones.find(zone => zone.class === 'pomodoro')!, 'visualObjectId', 91);
    layers[3].objects = zones;
    layers.push({ name: 'props', type: 'objectgroup', offsetx: 2, offsety: 4, objects: [
      { id: 90, gid: 156, x: 64, y: 75, width: 16, height: 16 },
      { id: 91, gid: 15, x: 72, y: 100, width: 16, height: 20 },
    ] });
  });
  const world = parseWorldMap(definition);
  const clipboard = { gid: 156, x: 66, y: 63, width: 16, height: 16 };
  assert.deepEqual(world.zones.find(zone => zone.kind === 'board')?.visual, clipboard);
  assert.deepEqual(world.zones.find(zone => zone.kind === 'pomodoro')?.visual, { gid: 15, x: 74, y: 84, width: 16, height: 20 });
  const registry = worldRegistryResponseSchema.parse({
    spaces: [{ id: 'main', name: 'Test', cover: '/cover.png', initialMap: 'lobby', maps: ['lobby'] }],
    maps: [{ id: 'lobby', url: '/lobby.json', defaultSpawn: 'default', world }],
  });
  assert.deepEqual(registry.maps[0]?.world.zones.find(zone => zone.kind === 'board')?.visual, clipboard);

  const layers = array(definition.layers).map(record);
  const zones = objects(layers[3]);
  const timer = zones.find(zone => zone.class === 'pomodoro')!;
  setProperty(timer, 'visualObjectId', 90);
  layers[3].objects = zones;
  assert.throws(() => parseWorldMap({ ...definition, layers }), /own decorative tile object/);

  const board = zones.find(zone => zone.class === 'board')!;
  board.id = 92;
  setProperty(timer, 'visualObjectId', 92);
  assert.throws(() => parseWorldMap({ ...definition, layers }), /own decorative tile object/);
});

function mapWithPrivateControl(x: number, width: number, areaObjectId?: number) {
  return mutate((_map, layers) => {
    const zones = objects(layers[3]);
    zones.push(
      { id: 91, name: 'quiet-room', class: 'privateArea', x: 32, y: 32, width: 48, height: 48 },
      { id: 92, name: 'study-room', class: 'privateArea', x: 80, y: 32, width: 48, height: 48 },
      {
        id: 93, name: 'room-control', class: 'privateAreaControl', x, y: 48, width, height: 16,
        properties: [
          ...(areaObjectId === undefined ? [] : [{ name: 'areaObjectId', type: 'object', value: areaObjectId }]),
          { name: 'visualObjectId', type: 'object', value: 94 },
        ],
      },
    );
    layers[3].objects = zones;
    layers.push({ name: 'props', type: 'objectgroup', objects: [{ id: 94, gid: 12, x, y: 48, width: 16, height: 16 }] });
  });
}

test('private area controls resolve an explicit object ID or one overlapping room', () => {
  const explicit = parseWorldMap(mapWithPrivateControl(64, 32, 92)).zones.find(zone => zone.id === 'room-control');
  assert.equal(explicit?.resourceId, '92');
  assert.deepEqual(explicit?.visual, { gid: 12, x: 64, y: 32, width: 16, height: 16 });
  const automatic = parseWorldMap(mapWithPrivateControl(48, 16)).zones.find(zone => zone.id === 'room-control');
  assert.equal(automatic?.resourceId, '91');
});

test('private area controls reject missing room references and invalid overlaps', () => {
  assert.throws(() => parseWorldMap(mapWithPrivateControl(48, 16, 999)), /areaObjectId/);
  assert.throws(() => parseWorldMap(mapWithPrivateControl(48, 16, 5)), /areaObjectId/);
  assert.throws(() => parseWorldMap(mapWithPrivateControl(80, 16, 91)), /must overlap its privateArea/);
  assert.throws(() => parseWorldMap(mapWithPrivateControl(144, 16)), /overlap exactly one privateArea/);
  assert.throws(() => parseWorldMap(mapWithPrivateControl(64, 32)), /overlap exactly one privateArea/);
});

test('interaction lab control resolves to a walkable spot inside the private room', () => {
  const lab = parseWorldMap(JSON.parse(readFileSync(new URL('../../../assets/maps/interaction-lab.tmj', import.meta.url), 'utf8')));
  const control = lab.zones.find(zone => zone.kind === 'privateAreaControl')!;
  const area = lab.zones.find(zone => zone.kind === 'privateArea' && zone.id === control.resourceId)!;
  const x = control.x + control.width / 2, y = control.y + control.height / 2;
  assert.ok(contains(area, x, y) && canStand(lab, x, y));
});

test('decorative tile and variant references reject coerced coordinates and text shapes', () => {
  for (const variant of [false, true]) {
    const definition = (overrides: Record<string, unknown>) => mutate((_map, layers) => {
      const zones = objects(layers[3]);
      if (variant) {
        zones.push({ id: 89, name: 'chair', class: 'variantSelector', point: true, x: 256, y: 320,
          properties: [{ name: 'action', value: 'sit' }, { name: 'targetObjectId', value: 90 }, { name: 'variants', value: 'book' }] });
      } else setProperty(zones.find(zone => zone.class === 'board')!, 'visualObjectId', 90);
      layers[3].objects = zones;
      layers.push({ name: 'decor', type: 'objectgroup', offsetx: 32, offsety: 32, objects: [
        { id: 90, gid: 1, x: 256, y: 256, width: 16, height: 16, properties: [{ name: 'variant.book', value: 1 }], ...overrides },
      ] });
    });
    assert.doesNotThrow(() => parseWorldMap(definition({})));
    for (const axis of ['x', 'y']) for (const value of [null, true, '256', [256], Infinity, NaN]) {
      assert.throws(() => parseWorldMap(definition({ [axis]: value })), /finite numeric/);
    }
    assert.throws(() => parseWorldMap(definition({ text: { text: 'test' } })), /upright/);
  }
});
