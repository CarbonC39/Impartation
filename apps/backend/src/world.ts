import { config } from './config.js';
import { loadedPlugins, pluginInteractionDefinitions } from './plugins/index.js';
import { preparePlugins } from './plugins/world-validation.js';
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
preparePlugins(loadedPlugins, worldRegistry, new URL(config.IDENTITY_BASE_URL).origin);
export const worlds = new Map(worldRegistry.maps.map(map => [map.id, map]));
