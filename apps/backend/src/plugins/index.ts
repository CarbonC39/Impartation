import { config } from '../config.js';
import { buildInteractionDefinitions, loadEnabledPlugins } from './loader.js';

export const loadedPlugins = await loadEnabledPlugins(config.WORLD_ROOT, config.enabledPlugins, {
  officialPluginIds: config.officialPlugins,
});
export const pluginInteractionDefinitions = buildInteractionDefinitions(loadedPlugins.plugins.values());
