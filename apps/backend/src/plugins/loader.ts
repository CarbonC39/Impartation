import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  CORE_RESERVED_ZONE_KINDS, createBaseInteractionDefinitions, pluginIdSchema, pluginManifestSchema,
  type ClientPluginDescriptor, type PluginManifest, type PluginManifestResponse, type ServerPluginModule,
} from '@impartation/shared';
import { loadServerPluginModule, PluginRuntimeError, transpileClientPlugin, type TranspiledClientPlugin } from '../plugin-runtime.js';
import { assertSafeWorldFile, resolveWorldRoot, WORLD_AUDIO_EXTENSIONS } from '../world-assets.js';

export const PLUGIN_STATIC_ASSET_EXTENSIONS = [
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.json', '.txt', ...WORLD_AUDIO_EXTENSIONS, '.woff2',
] as const;
export const MAX_PLUGIN_SOURCE_BYTES = 256 * 1024;
export const MAX_PLUGIN_ASSETS_PER_PLUGIN = 200;
export const DEFAULT_OFFICIAL_PLUGINS_DIR = fileURLToPath(new URL('../../../../plugins', import.meta.url));

type PluginScanOptions = {
  officialPluginIds?: readonly string[];
  officialPluginsDir?: string;
};

type ScannedPlugin = {
  manifest: PluginManifest;
  client?: TranspiledClientPlugin;
  serverPath?: string;
  assets: Map<string, string>;
  config: Record<string, unknown>;
};

export type LoadedPlugin = Omit<ScannedPlugin, 'serverPath'> & {
  server?: ServerPluginModule;
  descriptor: ClientPluginDescriptor;
};

export interface LoadedPluginRegistry {
  plugins: Map<string, LoadedPlugin>;
  zoneKindToPlugin: Map<string, LoadedPlugin>;
  manifestResponse: PluginManifestResponse;
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function pathExists(path: string): boolean {
  // lstat distinguishes a missing path from a dangling symlink.
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function confinedDirectory(root: string, path: string, label: string): string {
  if (!pathExists(path)) throw new Error(`Missing ${label} directory: ${path}`);
  const real = realpathSync(path);
  if (!inside(root, real)) throw new Error(`${label} directory "${path}" resolves outside ${root}`);
  if (!statSync(real).isDirectory()) throw new Error(`${label} "${path}" must be a directory`);
  return real;
}

function scanAssets(pluginDir: string): Map<string, string> {
  const assets = new Map<string, string>();
  const assetsPath = join(pluginDir, 'assets');
  if (!pathExists(assetsPath)) return assets;
  const root = confinedDirectory(pluginDir, assetsPath, 'Plugin assets');

  const walk = (directory: string, prefix: string, ancestors: ReadonlySet<string>) => {
    for (const name of readdirSync(directory)) {
      if (name.startsWith('.')) continue;
      const path = join(directory, name);
      const real = realpathSync(path);
      if (!inside(root, real)) throw new Error(`Plugin asset "${path}" resolves outside ${root}`);
      if (relative(root, real).split(sep).some(part => part.startsWith('.'))) continue;
      const key = prefix + name;
      if (statSync(real).isDirectory()) {
        if (ancestors.has(real)) throw new Error(`Plugin assets contain a directory cycle at "${path}"`);
        walk(real, `${key}/`, new Set([...ancestors, real]));
        continue;
      }
      const file = assertSafeWorldFile(root, path, { kind: 'Plugin asset', allowedExtensions: PLUGIN_STATIC_ASSET_EXTENSIONS });
      if (assets.size >= MAX_PLUGIN_ASSETS_PER_PLUGIN) {
        throw new Error(`Plugin assets exceed limit of ${MAX_PLUGIN_ASSETS_PER_PLUGIN} files in "${root}"`);
      }
      assets.set(key, file);
    }
  };

  walk(root, '', new Set([root]));
  return assets;
}

function readSource(pluginDir: string, fileName: string) {
  const path = assertSafeWorldFile(pluginDir, join(pluginDir, fileName), {
    kind: 'Plugin source', allowedExtensions: ['.ts'], maxBytes: MAX_PLUGIN_SOURCE_BYTES,
  });
  return { path, transpiled: transpileClientPlugin(readFileSync(path, 'utf8'), path) };
}

export function readPluginConfig(worldRoot: string, id: string) {
  pluginIdSchema.parse(id);
  const path = join(worldRoot, 'plugins', id, 'config.json');
  if (!pathExists(path)) return;
  const file = assertSafeWorldFile(worldRoot, path, {
    kind: `${id} plugin config`, allowedExtensions: ['.json'], maxBytes: 64 * 1024,
  });
  try {
    const data = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(file, 'utf8')));
    return { file, data };
  } catch (error) {
    throw new Error(`Invalid ${id} plugin config "${path}": ${error instanceof Error ? error.message : String(error)}`, { cause: error });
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
  const pluginsDir = pathExists(pluginsPath) ? confinedDirectory(root, pluginsPath, 'World plugins') : undefined;
  if (!pluginsDir && enabledPluginIds?.length) {
    throw new Error(`Missing plugins directory "${pluginsPath}" for enabled plugins: ${enabledPluginIds.join(', ')}`);
  }
  const ids = enabledPluginIds ?? (pluginsDir ? readdirSync(pluginsDir, { withFileTypes: true })
    .filter(entry => !entry.name.startsWith('.') && (entry.isDirectory() ||
      (entry.isSymbolicLink() && statSync(join(pluginsDir, entry.name), { throwIfNoEntry: false })?.isDirectory())))
    .map(entry => entry.name)
    .sort() : []);
  const zoneOwners = new Map<string, string>();
  const reserved = new Set<string>(CORE_RESERVED_ZONE_KINDS);
  const privateFiles = new Set<string>();

  const scan = (id: string, pluginDir: string): ScannedPlugin => {
    const manifestPath = assertSafeWorldFile(pluginDir, join(pluginDir, 'manifest.json'), {
      kind: `Plugin "${id}" manifest`, allowedExtensions: ['.json'],
    });
    let manifest: PluginManifest;
    try {
      manifest = pluginManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
    } catch (error) {
      throw new Error(`Invalid plugin manifest "${manifestPath}": ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (manifest.id !== id) throw new Error(`Plugin manifest ID "${manifest.id}" does not match directory "${id}"`);
    for (const kind of manifest.zoneKinds) {
      if (reserved.has(kind)) throw new Error(`Plugin "${id}" declares reserved core zone kind "${kind}"`);
      const owner = zoneOwners.get(kind);
      if (owner) throw new Error(`Duplicate plugin zone kind "${kind}" in "${owner}" and "${id}"`);
      zoneOwners.set(kind, id);
    }
    const config = readPluginConfig(root, id);
    if (config) privateFiles.add(config.file);
    return {
      manifest,
      serverPath: manifest.server ? readSource(pluginDir, 'server.ts').path : undefined,
      client: manifest.client ? readSource(pluginDir, 'client.ts').transpiled : undefined,
      assets: scanAssets(pluginDir),
      config: config?.data ?? {},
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
        if (pathExists(join(pluginDir, 'manifest.json'))) rejectDuplicate(id);
        continue;
      }
      plugins.push(scan(id, pluginDir));
    }
  }
  for (const { assets } of plugins) {
    for (const [key, file] of assets) {
      if (privateFiles.has(file)) assets.delete(key);
    }
  }
  return plugins;
}

export async function loadEnabledPlugins(
  worldRoot: string, enabledPluginIds: readonly string[], options?: PluginScanOptions,
): Promise<LoadedPluginRegistry> {
  const plugins = new Map<string, LoadedPlugin>();
  const zoneKindToPlugin = new Map<string, LoadedPlugin>();
  for (const { manifest, client, serverPath, assets, config } of scanPluginsStatic(worldRoot, enabledPluginIds, options)) {
    let server: ServerPluginModule | undefined;
    if (serverPath) {
      const loaded = await loadServerPluginModule(serverPath);
      if (typeof loaded.create !== 'function' || (loaded.validateZone !== undefined && typeof loaded.validateZone !== 'function')) {
        throw new PluginRuntimeError('INVALID_EXPORT', `Server plugin "${manifest.id}" requires create() and an optional validateZone() function`, {
          filename: serverPath,
        });
      }
      server = loaded as unknown as ServerPluginModule;
    }

    const { id, name, version, apiVersion, zoneKinds } = manifest;
    const baseUrl = `/api/plugins/${encodeURIComponent(id)}`;
    const descriptor: ClientPluginDescriptor = { id, name, version, apiVersion, zoneKinds };
    if (client) {
      descriptor.clientUrl = `${baseUrl}/client.js?v=${client.hash}`;
      descriptor.clientHash = client.hash;
    }
    if (assets.size) descriptor.assetsBaseUrl = `${baseUrl}/assets/`;
    const plugin = { manifest, client, server, assets, descriptor, config };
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
