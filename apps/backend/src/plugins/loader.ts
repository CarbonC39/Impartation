import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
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
export const MAX_PLUGIN_CLIENT_BYTES = 8 * 1024 * 1024;
export const MAX_PLUGIN_SERVER_BYTES = 2 * 1024 * 1024;
export const MAX_PLUGIN_SCRIPT_BYTES = MAX_PLUGIN_SERVER_BYTES;
export const MAX_PLUGIN_STYLE_BYTES = 512 * 1024;
export const MAX_PLUGIN_PACKAGE_BYTES = 32 * 1024 * 1024;
export const MAX_TOTAL_PLUGINS_BYTES = 128 * 1024 * 1024;
export const MAX_PLUGIN_ASSETS_PER_PLUGIN = 200;
const MAX_PLUGIN_JSON_BYTES = 64 * 1024;
export const DEFAULT_OFFICIAL_PLUGINS_DIR = fileURLToPath(new URL('../../../../plugins/dist', import.meta.url));

export type PluginSource = 'official' | 'external';

export type PluginScanOptions = {
  officialPluginsDir?: string;
};

export type ScannedPlugin = {
  source: PluginSource;
  manifest: PluginManifest;
  clientPath?: string;
  stylePath?: string;
  serverPath?: string;
  assets: Map<string, string>;
  config: Readonly<Record<string, unknown>>;
};

export type LoadedPlugin = Pick<ScannedPlugin, 'manifest' | 'assets' | 'config'> & {
  source?: PluginSource;
  client?: PluginArtifact;
  style?: PluginArtifact;
  server?: ServerPluginModule;
  descriptor: ClientPluginDescriptor;
};

export interface LoadedPluginRegistry {
  scanned?: readonly ScannedPlugin[];
  plugins: Map<string, LoadedPlugin>;
  zoneKindToPlugin: Map<string, LoadedPlugin>;
  spacePlugins?: Map<string, Set<string>>;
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

function assertCleanPublishedOfficialPackage(id: string, pluginDir: string, manifest: PluginManifest) {
  const allowedEntries = new Set<string>(['manifest.json']);
  if (manifest.server) allowedEntries.add('server.js');
  if (manifest.client) allowedEntries.add('client.js');
  if (manifest.client?.style) allowedEntries.add('style.css');
  allowedEntries.add('assets');
  for (const name of readdirSync(pluginDir)) {
    if (name.startsWith('.')) continue;
    if (!allowedEntries.has(name)) {
      throw new Error(`Published official plugin "${id}" contains unexpected file "${name}" in "${pluginDir}"`);
    }
  }
}

function scanAssets(pluginDir: string): { assets: Map<string, string>; bytes: number } {
  const assets = new Map<string, string>();
  let bytes = 0;
  const assetsPath = join(pluginDir, 'assets');
  if (!rejectSymlink(assetsPath, 'Plugin assets')) return { assets, bytes };
  const root = confinedDirectory(pluginDir, assetsPath, 'Plugin assets');

  const walk = (directory: string) => {
    for (const name of readdirSync(directory)) {
      if (name.startsWith('.')) continue;
      const path = join(directory, name);
      if (rejectSymlink(path, 'Plugin asset')?.isDirectory()) {
        walk(path);
        continue;
      }
      const file = pluginFile(root, path, 'Plugin asset', PLUGIN_STATIC_ASSET_EXTENSIONS, MAX_PLUGIN_PACKAGE_BYTES);
      if (assets.size >= MAX_PLUGIN_ASSETS_PER_PLUGIN) {
        throw new Error(`Plugin assets exceed limit of ${MAX_PLUGIN_ASSETS_PER_PLUGIN} files in "${root}"`);
      }
      bytes += statSync(file).size;
      assets.set(relative(root, path).split(sep).join('/'), file);
    }
  };

  walk(root);
  return { assets, bytes };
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

function resolveOfficialPluginsDir(dir: string): string {
  try {
    const resolved = realpathSync(dir);
    if (!statSync(resolved).isDirectory()) {
      throw new Error('path is not a directory');
    }
    return resolved;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to resolve official plugins directory "${dir}" (run "npm run build:plugins" first): ${detail}`);
  }
}

export function scanPluginsStatic(
  worldRoot: string,
  enabledPluginIds: readonly string[] = [],
  { officialPluginsDir = DEFAULT_OFFICIAL_PLUGINS_DIR }: PluginScanOptions = {},
): ScannedPlugin[] {
  const root = resolveWorldRoot(worldRoot);
  const officialRoot = resolveOfficialPluginsDir(officialPluginsDir);
  const officialDirIds = readdirSync(officialRoot, { withFileTypes: true })
    .filter(entry => !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort();
  const officialIds = new Set<string>();
  const validateId = (id: string) => {
    if (!pluginIdSchema.safeParse(id).success) throw new Error(`Invalid plugin directory ID: ${JSON.stringify(id)}`);
  };

  const zoneOwners = new Map<string, string>();
  const reserved = new Set<string>(CORE_RESERVED_ZONE_KINDS);
  let totalPluginsBytes = 0;

  const scan = (id: string, pluginDir: string, source: PluginSource): ScannedPlugin => {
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
    if (source === 'official') assertCleanPublishedOfficialPackage(id, pluginDir, manifest);
    for (const kind of manifest.zoneKinds) {
      if (reserved.has(kind)) throw new Error(`Plugin "${id}" declares reserved core zone kind "${kind}"`);
      const owner = zoneOwners.get(kind);
      if (owner) throw new Error(`Duplicate plugin zone kind "${kind}" in "${owner}" and "${id}"`);
      zoneOwners.set(kind, id);
    }
    const serverPath = manifest.server
      ? pluginFile(pluginDir, join(pluginDir, 'server.js'), `Plugin "${id}" server entry`, ['.js'], MAX_PLUGIN_SERVER_BYTES)
      : undefined;
    const clientPath = manifest.client
      ? pluginFile(pluginDir, join(pluginDir, 'client.js'), `Plugin "${id}" client entry`, ['.js'], MAX_PLUGIN_CLIENT_BYTES)
      : undefined;
    const stylePath = manifest.client?.style
      ? pluginFile(pluginDir, join(pluginDir, 'style.css'), `Plugin "${id}" stylesheet`, ['.css'], MAX_PLUGIN_STYLE_BYTES)
      : undefined;
    const { assets, bytes: assetBytes } = scanAssets(pluginDir);
    const packageBytes = statSync(manifestPath).size
      + (serverPath ? statSync(serverPath).size : 0)
      + (clientPath ? statSync(clientPath).size : 0)
      + (stylePath ? statSync(stylePath).size : 0)
      + assetBytes;
    if (packageBytes > MAX_PLUGIN_PACKAGE_BYTES) {
      throw new Error(`Plugin "${id}" package exceeds maximum allowed size (${packageBytes} > ${MAX_PLUGIN_PACKAGE_BYTES} bytes)`);
    }
    totalPluginsBytes += packageBytes;
    if (totalPluginsBytes > MAX_TOTAL_PLUGINS_BYTES) {
      throw new Error(`Enabled plugins exceed total maximum allowed size (${totalPluginsBytes} > ${MAX_TOTAL_PLUGINS_BYTES} bytes)`);
    }
    return {
      source,
      manifest,
      serverPath,
      clientPath,
      stylePath,
      assets,
      config: manifest.server ? readPluginConfig(root, id) ?? {} : {},
    };
  };

  const plugins: ScannedPlugin[] = [];
  for (const id of officialDirIds) {
    validateId(id);
    const pluginDir = confinedDirectory(officialRoot, join(officialRoot, id), `Official plugin "${id}"`);
    officialIds.add(id);
    plugins.push(scan(id, pluginDir, 'official'));
  }

  const rejectDuplicate = (id: string, detail: string) => {
    throw new Error(`Duplicate plugin ID "${id}" in official and world plugins: ${detail}`);
  };
  for (const id of enabledPluginIds) {
    validateId(id);
    if (officialIds.has(id)) {
      rejectDuplicate(id, `remove "${id}" from ENABLED_PLUGINS or --plugins`);
    }
  }

  const pluginsPath = join(root, 'plugins');
  const pluginsDir = rejectSymlink(pluginsPath, 'World plugins') ? confinedDirectory(root, pluginsPath, 'World plugins') : undefined;
  if (!pluginsDir && enabledPluginIds.length) {
    throw new Error(`Missing plugins directory "${pluginsPath}" for enabled plugins: ${enabledPluginIds.join(', ')}`);
  }

  if (pluginsDir) {
    for (const id of officialIds) {
      const worldOfficialDir = join(pluginsDir, id);
      const info = rejectSymlink(worldOfficialDir, `Plugin "${id}"`);
      if (info?.isDirectory() && lstatSync(join(worldOfficialDir, 'manifest.json'), { throwIfNoEntry: false })) {
        rejectDuplicate(id, `remove the external plugin package at "${worldOfficialDir}" (keep only config.json if needed)`);
      }
    }
    for (const id of new Set(enabledPluginIds)) {
      const pluginDir = confinedDirectory(root, join(pluginsDir, id), `Plugin "${id}"`);
      plugins.push(scan(id, pluginDir, 'external'));
    }
  }
  return plugins;
}

export function createPluginRegistry(scanned: readonly ScannedPlugin[]): LoadedPluginRegistry {
  return {
    scanned: [...scanned],
    plugins: new Map(),
    zoneKindToPlugin: new Map(),
    spacePlugins: new Map(),
    manifestResponse: { plugins: [] },
  };
}

export async function loadScannedPlugin(scanned: ScannedPlugin): Promise<LoadedPlugin> {
  const { source, manifest, clientPath, stylePath, serverPath, assets, config } = scanned;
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
  return { source, manifest, client, style, server, assets, descriptor, config };
}

export async function loadEnabledPlugins(
  worldRoot: string,
  enabledPluginIds: readonly string[],
  options?: PluginScanOptions,
): Promise<LoadedPluginRegistry> {
  const scanned = scanPluginsStatic(worldRoot, enabledPluginIds, options);
  const plugins = new Map<string, LoadedPlugin>();
  const zoneKindToPlugin = new Map<string, LoadedPlugin>();
  for (const item of scanned) {
    const plugin = await loadScannedPlugin(item);
    plugins.set(plugin.manifest.id, plugin);
    for (const kind of plugin.manifest.zoneKinds) zoneKindToPlugin.set(kind, plugin);
  }
  return {
    scanned,
    plugins,
    zoneKindToPlugin,
    manifestResponse: { plugins: [...plugins.values()].map(plugin => plugin.descriptor) },
  };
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
