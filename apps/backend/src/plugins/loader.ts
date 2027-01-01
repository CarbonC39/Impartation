import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  CORE_RESERVED_ZONE_KINDS, PLUGIN_API_VERSION, createBaseInteractionDefinitions, pluginIdSchema, pluginManifestSchema,
  type ClientPluginDescriptor, type PluginManifest, type PluginManifestResponse, type ServerPluginModule,
} from '@impartation/shared';
import { loadServerPluginModule, readPluginArtifact, type PluginArtifact } from '../plugin-runtime.js';
import { assertSafeWorldFile, isStrictlyInsideRoot, resolveWorldRoot, WORLD_AUDIO_EXTENSIONS } from '../world-assets.js';

export const PLUGIN_STATIC_ASSET_EXTENSIONS = [
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.json', '.txt', ...WORLD_AUDIO_EXTENSIONS, '.woff2',
] as const;
export const MAX_PLUGIN_SCRIPT_BYTES = 2 * 1024 * 1024;
export const MAX_PLUGIN_STYLE_BYTES = 256 * 1024;
export const MAX_PLUGIN_ASSETS_PER_PLUGIN = 200;
const MAX_PLUGIN_JSON_BYTES = 64 * 1024;
export const DEFAULT_OFFICIAL_PLUGINS_DIR = fileURLToPath(new URL('../../../../plugins', import.meta.url));

type PluginScanOptions = {
  officialPluginIds?: readonly string[];
  officialPluginsDir?: string;
};

type ScannedPlugin = {
  manifest: PluginManifest;
  clientPath?: string;
  stylePath?: string;
  serverPath?: string;
  assets: Map<string, string>;
  config: Readonly<Record<string, unknown>>;
};

export type LoadedPlugin = Pick<ScannedPlugin, 'manifest' | 'assets' | 'config'> & {
  client?: PluginArtifact;
  style?: PluginArtifact;
  server?: ServerPluginModule;
  descriptor: ClientPluginDescriptor;
};

export interface LoadedPluginRegistry {
  plugins: Map<string, LoadedPlugin>;
  zoneKindToPlugin: Map<string, LoadedPlugin>;
  manifestResponse: PluginManifestResponse;
}

function rejectSymlink(path: string, label: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info?.isSymbolicLink()) throw new Error(`${label} "${path}" must not be a symbolic link`);
  return info;
}

function confinedDirectory(root: string, path: string, label: string): string {
  const info = rejectSymlink(path, label);
  if (!info) throw new Error(`Missing ${label} directory: ${path}`);
  if (!info.isDirectory()) throw new Error(`${label} "${path}" must be a directory`);
  const real = realpathSync(path);
  if (!isStrictlyInsideRoot(root, real)) throw new Error(`${label} directory "${path}" resolves outside ${root}`);
  return real;
}

function pluginFile(root: string, path: string, kind: string, allowedExtensions: readonly string[], maxBytes?: number) {
  rejectSymlink(path, kind);
  return assertSafeWorldFile(root, path, { kind, allowedExtensions, maxBytes });
}

function scanAssets(pluginDir: string): Map<string, string> {
  const assets = new Map<string, string>();
  const assetsPath = join(pluginDir, 'assets');
  if (!rejectSymlink(assetsPath, 'Plugin assets')) return assets;
  const root = confinedDirectory(pluginDir, assetsPath, 'Plugin assets');

  const walk = (directory: string) => {
    for (const name of readdirSync(directory)) {
      if (name.startsWith('.')) continue;
      const path = join(directory, name);
      if (rejectSymlink(path, 'Plugin asset')?.isDirectory()) {
        walk(path);
        continue;
      }
      const file = pluginFile(root, path, 'Plugin asset', PLUGIN_STATIC_ASSET_EXTENSIONS);
      if (assets.size >= MAX_PLUGIN_ASSETS_PER_PLUGIN) {
        throw new Error(`Plugin assets exceed limit of ${MAX_PLUGIN_ASSETS_PER_PLUGIN} files in "${root}"`);
      }
      assets.set(relative(root, path).split(sep).join('/'), file);
    }
  };

  walk(root);
  return assets;
}

export function resolvePluginAsset(plugin: LoadedPlugin | undefined, key: string): string | undefined {
  const file = plugin?.assets.get(key);
  if (!file) return;
  // Runtime file swaps cannot turn a published asset into a symlink to private data.
  try {
    if (realpathSync(file) === file && lstatSync(file).isFile()) return file;
  } catch {
    return;
  }
}

const configSchema = z.record(z.string(), z.unknown());
export function readPluginConfig(worldRoot: string, id: string) {
  pluginIdSchema.parse(id);
  const root = resolveWorldRoot(worldRoot);
  const pluginsDir = join(root, 'plugins');
  const configDir = join(pluginsDir, id);
  const path = join(configDir, 'config.json');
  if (!rejectSymlink(pluginsDir, 'World plugins') ||
      !rejectSymlink(configDir, `${id} plugin configuration directory`) ||
      !rejectSymlink(path, `${id} plugin config`)) return;
  const file = pluginFile(root, path, `${id} plugin config`, ['.json'], MAX_PLUGIN_JSON_BYTES);
  try {
    return configSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    throw new Error(`Invalid ${id} plugin config "${path}": expected a JSON object`);
  }
}

export function scanPluginsStatic(
  worldRoot: string,
  enabledPluginIds?: readonly string[],
  { officialPluginIds = [], officialPluginsDir = DEFAULT_OFFICIAL_PLUGINS_DIR }: PluginScanOptions = {},
): ScannedPlugin[] {
  const root = resolveWorldRoot(worldRoot);
  const pluginsPath = join(root, 'plugins');
  const officialIds = new Set(officialPluginIds);
  const rejectDuplicate = (id: string) => {
    throw new Error(`Duplicate plugin ID "${id}" in official and world plugins`);
  };
  for (const id of enabledPluginIds ?? []) {
    if (officialIds.has(id)) rejectDuplicate(id);
  }
  const pluginsDir = rejectSymlink(pluginsPath, 'World plugins') ? confinedDirectory(root, pluginsPath, 'World plugins') : undefined;
  if (!pluginsDir && enabledPluginIds?.length) {
    throw new Error(`Missing plugins directory "${pluginsPath}" for enabled plugins: ${enabledPluginIds.join(', ')}`);
  }
  const ids = enabledPluginIds ?? (pluginsDir ? readdirSync(pluginsDir, { withFileTypes: true })
    .filter(entry => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()))
    .map(entry => entry.name)
    .sort() : []);
  const zoneOwners = new Map<string, string>();
  const reserved = new Set<string>(CORE_RESERVED_ZONE_KINDS);

  const scan = (id: string, pluginDir: string): ScannedPlugin => {
    const manifestPath = pluginFile(pluginDir, join(pluginDir, 'manifest.json'), `Plugin "${id}" manifest`, ['.json'], MAX_PLUGIN_JSON_BYTES);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      throw new Error(`Invalid plugin manifest "${manifestPath}": expected JSON`);
    }
    if (raw && typeof raw === 'object' && 'apiVersion' in raw && raw.apiVersion !== PLUGIN_API_VERSION) {
      throw new Error(`Invalid plugin manifest for "${id}" (${manifestPath}): apiVersion must be ${PLUGIN_API_VERSION}`);
    }
    const parsed = pluginManifestSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`Invalid plugin manifest "${manifestPath}": ${parsed.error.message}`);
    const manifest = parsed.data;
    if (manifest.id !== id) throw new Error(`Plugin manifest ID "${manifest.id}" does not match directory "${id}"`);
    for (const kind of manifest.zoneKinds) {
      if (reserved.has(kind)) throw new Error(`Plugin "${id}" declares reserved core zone kind "${kind}"`);
      const owner = zoneOwners.get(kind);
      if (owner) throw new Error(`Duplicate plugin zone kind "${kind}" in "${owner}" and "${id}"`);
      zoneOwners.set(kind, id);
    }
    return {
      manifest,
      serverPath: manifest.server ? pluginFile(pluginDir, join(pluginDir, 'server.js'), `Plugin "${id}" server entry`, ['.js'], MAX_PLUGIN_SCRIPT_BYTES) : undefined,
      clientPath: manifest.client ? pluginFile(pluginDir, join(pluginDir, 'client.js'), `Plugin "${id}" client entry`, ['.js'], MAX_PLUGIN_SCRIPT_BYTES) : undefined,
      stylePath: manifest.client?.style ? pluginFile(pluginDir, join(pluginDir, 'style.css'), `Plugin "${id}" stylesheet`, ['.css'], MAX_PLUGIN_STYLE_BYTES) : undefined,
      assets: scanAssets(pluginDir),
      config: manifest.server ? readPluginConfig(root, id) ?? {} : {},
    };
  };
  const validateId = (id: string) => {
    if (!pluginIdSchema.safeParse(id).success) throw new Error(`Invalid plugin directory ID: ${JSON.stringify(id)}`);
  };
  const plugins: ScannedPlugin[] = [];
  if (officialIds.size) {
    const officialRoot = resolveWorldRoot(officialPluginsDir);
    for (const id of officialIds) {
      validateId(id);
      plugins.push(scan(id, confinedDirectory(officialRoot, join(officialRoot, id), `Official plugin "${id}"`)));
    }
  }
  if (pluginsDir) {
    for (const id of new Set(ids)) {
      validateId(id);
      const pluginDir = confinedDirectory(root, join(pluginsDir, id), `Plugin "${id}"`);
      if (officialIds.has(id)) {
        if (lstatSync(join(pluginDir, 'manifest.json'), { throwIfNoEntry: false })) rejectDuplicate(id);
        continue;
      }
      plugins.push(scan(id, pluginDir));
    }
  }
  return plugins;
}

export async function loadEnabledPlugins(
  worldRoot: string, enabledPluginIds: readonly string[], options?: PluginScanOptions,
): Promise<LoadedPluginRegistry> {
  const plugins = new Map<string, LoadedPlugin>();
  const zoneKindToPlugin = new Map<string, LoadedPlugin>();
  for (const { manifest, clientPath, stylePath, serverPath, assets, config } of scanPluginsStatic(worldRoot, enabledPluginIds, options)) {
    const { id, name, author, repository, version, apiVersion, zoneKinds } = manifest;
    const server = serverPath ? await loadServerPluginModule(id, serverPath) : undefined;
    const client = clientPath ? readPluginArtifact(clientPath) : undefined;
    const style = stylePath ? readPluginArtifact(stylePath) : undefined;
    const baseUrl = `/api/plugins/${encodeURIComponent(id)}`;
    const descriptor: ClientPluginDescriptor = { id, name, author, repository, version, apiVersion, zoneKinds, server: manifest.server };
    if (client && manifest.client) {
      descriptor.label = manifest.client.label;
      descriptor.load = manifest.client.load;
      descriptor.clientUrl = `${baseUrl}/client.js?v=${client.hash}`;
      descriptor.clientHash = client.hash;
    }
    if (style) {
      descriptor.styleUrl = `${baseUrl}/style.css?v=${style.hash}`;
      descriptor.styleHash = style.hash;
    }
    if (assets.size) descriptor.assetsBaseUrl = `${baseUrl}/assets/`;
    const plugin = { manifest, client, style, server, assets, descriptor, config };
    plugins.set(id, plugin);
    for (const kind of zoneKinds) zoneKindToPlugin.set(kind, plugin);
  }
  return { plugins, zoneKindToPlugin, manifestResponse: { plugins: [...plugins.values()].map(plugin => plugin.descriptor) } };
}

const resourceIdentifier = z.string().trim().min(1).max(128);
export function buildInteractionDefinitions(plugins: Iterable<{ manifest: PluginManifest; server?: ServerPluginModule }>) {
  const definitions = createBaseInteractionDefinitions();
  for (const { manifest, server } of plugins) {
    for (const kind of manifest.zoneKinds) {
      definitions.register(kind, {
        validate(zone) {
          resourceIdentifier.parse(zone.resourceId);
          server?.validateZone?.(zone);
        },
      });
    }
  }
  return definitions;
}
