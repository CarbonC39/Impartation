import { config } from './config.js';
import { loadWorldRegistry } from './world-loader.js';

export { loadWorldRegistry } from './world-loader.js';
export const { registry: worldRegistry, renderMaps, assets: worldAssets } = loadWorldRegistry(config.MAP_REGISTRY_PATH);
export const worlds = new Map(worldRegistry.maps.map(map => [map.id, map]));
