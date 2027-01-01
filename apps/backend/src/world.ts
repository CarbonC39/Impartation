import { config } from './config.js';
import { loadJukeboxLibrary } from './jukebox-library.js';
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
export const jukeboxLibrary = await loadJukeboxLibrary(worldRoot, worldRegistry);
const jukeboxPlugin = loadedPlugins.plugins.get('jukebox');
if (jukeboxPlugin) {
  jukeboxPlugin.config = { ...jukeboxPlugin.config, collections: jukeboxLibrary.collections };
}
preparePlugins(loadedPlugins, worldRegistry, new URL(config.IDENTITY_BASE_URL).origin);
export const worlds = new Map(worldRegistry.maps.map(map => [map.id, map]));
