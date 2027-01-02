/** Test-only Tiled world data. This module is deliberately outside shared's runtime exports. */
export type TiledProperty = {
  name: string;
  type: 'string' | 'float' | 'object';
  value: string | number;
};

export type TiledObject = {
  id: number;
  name: string;
  class: string;
  x: number;
  y: number;
  width: number;
  height: number;
  point?: boolean;
  gid?: number;
  properties?: TiledProperty[];
};

type ObjectLayer = {
  id: number;
  name: 'spawns' | 'collisions' | 'interactions' | 'zone-visuals';
  type: 'objectgroup';
  objects: TiledObject[];
};

type TileLayer = {
  id: number;
  name: 'ground';
  type: 'tilelayer';
  width: number;
  height: number;
  data: number[];
};

export type TestMap = {
  type: 'map';
  orientation: 'orthogonal';
  infinite: false;
  width: number;
  height: number;
  tilewidth: number;
  tileheight: number;
  tilesets: [{
    firstgid: 1;
    name: 'basic';
    image: 'tiles.png';
    imagewidth: number;
    imageheight: number;
    tilewidth: number;
    tileheight: number;
    tilecount: 36;
    columns: 6;
  }];
  layers: [TileLayer, ObjectLayer, ObjectLayer, ObjectLayer, ObjectLayer];
};

const property = (name: string, value: string): TiledProperty => ({ name, type: 'string', value });
export const visualObjectProperty = (id: number): TiledProperty => ({ name: 'visualObjectId', type: 'object', value: id });

export function createTestVisual(id: number, center: { x: number; y: number }, tileSize = 16, gid = 8): TiledObject {
  return { id, name: `visual-${id}`, class: '', gid, x: center.x - tileSize / 2, y: center.y + tileSize / 2,
    width: tileSize, height: tileSize };
}

const zone = (id: number, name: string, kind: string, x: number, y: number, resourceId: string, scale: number, extraProperties: TiledProperty[] = []): TiledObject => ({
  id, name, class: kind, x: x * scale, y: y * scale, width: 160 * scale, height: 96 * scale,
  properties: [property('resourceId', resourceId), visualObjectProperty(1000 + id), ...extraProperties],
});

/** Return fresh, deterministic Tiled test data independent of assets/maps/lobby.tmj. */
export function createTestMap(tileSize = 16): TestMap {
  const width = 48;
  const height = 32;
  const scale = tileSize / 16;
  const zones = [
    zone(3, 'lounge-screen', 'web', 64, 64, 'lounge-screen', scale),
    zone(4, 'shared-canvas', 'web', 480, 64, 'shared-canvas', scale),
    zone(5, 'message-wall', 'board', 480, 320, 'message-wall', scale),
    zone(6, 'focus-corner', 'timer', 64, 320, 'focus-corner', scale, [property('mode', 'pomodoro')]),
    zone(7, 'shared-drawing', 'web', 64, 192, 'shared-drawing', scale),
    zone(8, 'shared-document', 'web', 480, 192, 'shared-document', scale),
  ];
  return {
    type: 'map',
    orientation: 'orthogonal',
    infinite: false,
    width,
    height,
    tilewidth: tileSize,
    tileheight: tileSize,
    tilesets: [{
      firstgid: 1,
      name: 'basic',
      image: 'tiles.png',
      imagewidth: 96 * scale,
      imageheight: 96 * scale,
      tilewidth: tileSize,
      tileheight: tileSize,
      tilecount: 36,
      columns: 6,
    }],
    layers: [
      { id: 1, name: 'ground', type: 'tilelayer', width, height, data: Array<number>(width * height).fill(1) },
      { id: 2, name: 'spawns', type: 'objectgroup', objects: [
        { id: 1, name: 'default', class: '', x: 352 * scale, y: 384 * scale, width: 0, height: 0, point: true },
      ] },
      { id: 3, name: 'collisions', type: 'objectgroup', objects: [
        { id: 2, name: 'center-wall', class: '', x: 320 * scale, y: 192 * scale, width: 96 * scale, height: 128 * scale },
      ] },
      { id: 4, name: 'interactions', type: 'objectgroup', objects: [
        ...zones,
        { id: 9, name: 'lobby-seat-1', class: 'action', x: 408 * scale, y: 392 * scale, width: 0, height: 0, point: true,
          properties: [property('action', 'sit'), property('facing', 'up'), property('linkedObjectId', 'desk-1')] },
        { id: 10, name: 'lobby-seat-2', class: 'action', x: 440 * scale, y: 392 * scale, width: 0, height: 0, point: true,
          properties: [property('action', 'sit'), property('facing', 'down')] },
      ] },
      { id: 5, name: 'zone-visuals', type: 'objectgroup', objects: zones.map(({ id, x, y, width, height }) =>
        createTestVisual(1000 + id, { x: x + width / 2, y: y + height / 2 }, tileSize)) },
    ],
  };
}
