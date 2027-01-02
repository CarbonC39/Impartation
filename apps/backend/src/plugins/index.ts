import { config } from '../config.js';
import { buildInteractionDefinitions, createPluginRegistry, scanPluginsStatic } from './loader.js';

export const scannedPlugins = scanPluginsStatic(config.WORLD_ROOT, config.enabledPlugins);
export const pluginInteractionDefinitions = buildInteractionDefinitions(scannedPlugins);
export const loadedPlugins = createPluginRegistry(scannedPlugins);
