import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestMap, type TiledObject } from '../../../packages/shared/test-fixtures/world.js';

/** Stable room geometry independent of the editable product map. */
export function createRoomWorldFixture({ includePortal = false, otherMaxClients, extraZones = [], extraVisuals = [] }: {
  includePortal?: boolean;
  otherMaxClients?: number;
  extraZones?: TiledObject[];
  extraVisuals?: TiledObject[];
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-room-world-'));
  copyFileSync(fileURLToPath(new URL('../../../assets/maps/tiles.png', import.meta.url)), join(directory, 'tiles.png'));
  const source = createTestMap();
  source.layers[3].objects.push({ id: 11, name: 'reading-spot', class: 'action',
    point: true, x: 360, y: 440, width: 0, height: 0,
    properties: [
      { name: 'action', type: 'string', value: 'sit' },
      { name: 'offsetX', type: 'float', value: 2 },
      { name: 'offsetY', type: 'float', value: -1 },
    ],
  });
  source.layers[3].objects.push(...extraZones);
  source.layers[4].objects.push(...extraVisuals);
  const map = { ...source, tilesets: source.tilesets.map(tileset => ({ ...tileset,
    image: 'tiles.png',
  })) };
  writeFileSync(join(directory, 'lobby.tmj'), JSON.stringify(map));
  if (includePortal) {
    const studio = createTestMap();
    studio.layers[1].objects[0]!.x = 24;
    studio.layers[1].objects[0]!.y = 24;
    studio.layers[3].objects.push({ id: 999, name: 'return-to-lobby', class: 'Portal', x: 16, y: 16, width: 32, height: 32,
      properties: [
        { name: 'targetMap', type: 'string', value: 'lobby' },
        { name: 'targetSpawn', type: 'string', value: 'default' },
      ] });
    writeFileSync(join(directory, 'studio.tmj'), JSON.stringify({ ...studio, tilesets: map.tilesets }));
  }
  const registryPath = join(directory, 'registry.json');
  writeFileSync(registryPath, JSON.stringify({ maps: [
    { id: 'lobby', file: 'lobby.tmj', defaultSpawn: 'default' },
    { id: 'unused', file: 'lobby.tmj', defaultSpawn: 'default' },
    ...(includePortal ? [{ id: 'studio', file: 'studio.tmj', defaultSpawn: 'default' }] : []),
  ], spaces: [
    { id: 'main', name: 'Main', cover: 'tiles.png', initialMap: 'lobby', maps: includePortal ? ['lobby', 'studio'] : ['lobby'] },
    { id: 'other', name: 'Other', cover: 'tiles.png', initialMap: 'lobby', maps: ['lobby'], maxClients: otherMaxClients },
  ] }));
  return { directory, registryPath };
}
