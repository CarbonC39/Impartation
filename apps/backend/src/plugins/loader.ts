import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import {
  CORE_RESERVED_ZONE_KINDS, createBaseInteractionDefinitions, pluginIdSchema, pluginManifestSchema,
  type ClientPluginDescriptor, type PluginManifest, type PluginManifestResponse, type ServerPluginModule,
} from '@impartation/shared';
import { loadServerPluginModule, PluginRuntimeError, transpileClientPlugin, type TranspiledClientPlugin } from '../plugin-runtime.js';
import { assertSafeWorldFile, resolveWorldRoot } from '../world-assets.js';

export const PLUGIN_STATIC_ASSET_EXTENSIONS = [
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.json', '.txt', '.mp3', '.ogg', '.wav', '.woff2',
] as const;
export const MAX_PLUGIN_SOURCE_BYTES = 256 * 1024;
export const MAX_PLUGIN_ASSETS_PER_PLUGIN = 200;

type ScannedPlugin = {
  manifest: PluginManifest;
  client?: TranspiledClientPlugin;
  serverPath?: string;
  assets: Map<string, string>;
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

function directoryExists(path: string): boolean {
  // lstat distinguishes a missing directory from a dangling symlink.
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function confinedDirectory(root: string, path: string, label: string): string {
  if (!directoryExists(path)) throw new Error(`Missing ${label} directory: ${path}`);
  const real = realpathSync(path);
  if (!inside(root, real)) throw new Error(`${label} directory "${path}" resolves outside ${root}`);
  if (!statSync(real).isDirectory()) throw new Error(`${label} "${path}" must be a directory`);
  return real;
}

function scanAssets(pluginDir: string): Map<string, string> {
  const assets = new Map<string, string>();
  const assetsPath = join(pluginDir, 'assets');
  if (!directoryExists(assetsPath)) return assets;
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

export function scanPluginsStatic(worldRoot: string, enabledPluginIds?: readonly string[]): ScannedPlugin[] {
  const root = resolveWorldRoot(worldRoot);
  const pluginsPath = join(root, 'plugins');
  if (!directoryExists(pluginsPath)) {
    if (enabledPluginIds?.length) throw new Error(`Missing plugins directory "${pluginsPath}" for enabled plugins: ${enabledPluginIds.join(', ')}`);
    return [];
  }
  const pluginsDir = confinedDirectory(root, pluginsPath, 'World plugins');
  const ids = enabledPluginIds ?? readdirSync(pluginsDir, { withFileTypes: true })
    .filter(entry => !entry.name.startsWith('.') && (entry.isDirectory() ||
      (entry.isSymbolicLink() && statSync(join(pluginsDir, entry.name), { throwIfNoEntry: false })?.isDirectory())))
    .map(entry => entry.name)
    .sort();
  const zoneOwners = new Map<string, string>();
  const reserved = new Set<string>(CORE_RESERVED_ZONE_KINDS);

  return [...new Set(ids)].map(id => {
    if (!pluginIdSchema.safeParse(id).success) throw new Error(`Invalid plugin directory ID: ${JSON.stringify(id)}`);
    const pluginDir = confinedDirectory(root, join(pluginsDir, id), `Plugin "${id}"`);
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
    return {
      manifest,
      serverPath: manifest.server ? readSource(pluginDir, 'server.ts').path : undefined,
      client: manifest.client ? readSource(pluginDir, 'client.ts').transpiled : undefined,
      assets: scanAssets(pluginDir),
    };
  });
}

export async function loadEnabledPlugins(worldRoot: string, enabledPluginIds: readonly string[]): Promise<LoadedPluginRegistry> {
  const plugins = new Map<string, LoadedPlugin>();
  const zoneKindToPlugin = new Map<string, LoadedPlugin>();
  for (const { manifest, client, serverPath, assets } of scanPluginsStatic(worldRoot, enabledPluginIds)) {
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
    const plugin = { manifest, client, server, assets, descriptor };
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
