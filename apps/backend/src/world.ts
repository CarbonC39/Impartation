import { config } from './config.js';
import { pluginInteractionDefinitions } from './plugins/index.js';
import { loadWorldRegistry } from './world-loader.js';

export { loadWorldRegistry } from './world-loader.js';
export const {
  registry: worldRegistry,
  renderMaps,
  assets: worldAssets,
  covers: worldCovers,
  bgms: worldBgms,
  worldRoot,
  includeDefaultEmotes,
} = loadWorldRegistry(config.MAP_REGISTRY_PATH, pluginInteractionDefinitions, { worldRoot: config.WORLD_ROOT });
export const worlds = new Map(worldRegistry.maps.map(map => [map.id, map]));
