import {
  areaCovers, areasOverlap, createBaseInteractionDefinitions, type PluginManifest, type ServerPluginPrepareInput,
  type ServerPluginZoneReference, type WorldMap, type WorldRegistry, type Zone,
} from '@impartation/shared';
import {
  parseJukeboxProperties,
  parseRandomProperties,
  validateOfficialPluginZoneProperties,
  type RandomProperties,
} from '@impartation/shared/official-plugins';
import { normalizeWebToolsConfig, validateWebTools } from '../interactions/web/config.js';
import { loadScannedPlugin, type LoadedPlugin, type LoadedPluginRegistry, type PluginSource } from './loader.js';

export function pluginZonePrivateArea(world: WorldMap, zone: Zone) {
  return world.zones.find(area => area.kind === 'privateArea' && areasOverlap(area, zone));
}

function freezeData<T>(data: T, seen = new WeakSet<object>()): T {
  if (data && typeof data === 'object' && !seen.has(data)) {
    seen.add(data);
    Object.freeze(data);
    for (const value of Object.values(data)) freezeData(value, seen);
  }
  return data;
}

type PluginConfiguration = {
  source?: PluginSource;
  manifest: PluginManifest;
  config: Readonly<Record<string, unknown>>;
};

export interface PreparePluginsOptions {
  extraConfig?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface ValidatedPluginWorld {
  prepareInputs: Map<string, ServerPluginPrepareInput>;
  referencesByPlugin: Map<string, readonly Readonly<ServerPluginZoneReference>[]>;
  spacePlugins: Map<string, Set<string>>;
  referencedPluginIds: Set<string>;
}

export function validatePluginWorld(
  plugins: Iterable<PluginConfiguration>,
  registry: WorldRegistry,
  hostOrigin: string,
  options: PreparePluginsOptions = {},
): ValidatedPluginWorld {
  const pluginList = [...plugins];
  const coreDefinitions = createBaseInteractionDefinitions();
  const zoneKindOwners = new Map<string, PluginConfiguration>();
  for (const plugin of pluginList) {
    for (const kind of plugin.manifest.zoneKinds) {
      const existing = zoneKindOwners.get(kind);
      if (existing) {
        throw new Error(`Duplicate plugin zone kind "${kind}" in "${existing.manifest.id}" and "${plugin.manifest.id}"`);
      }
      zoneKindOwners.set(kind, plugin);
    }
  }

  for (const map of registry.maps) {
    for (const zone of map.world.zones) {
      if (coreDefinitions.get(zone.kind)) continue;
      const owner = zoneKindOwners.get(zone.kind);
      if (!owner) {
        throw new Error(
          `Unregistered interaction kind "${zone.kind}" on object "${zone.id}" in map "${map.id}". ` +
          `If this is an external plugin, authorize it via ENABLED_PLUGINS (or --plugins for CLI); otherwise fix the Tiled object class/type.`,
        );
      }
      if (owner.source !== 'external') {
        try {
          validateOfficialPluginZoneProperties(owner.manifest.id, zone.properties);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`Map "${map.id}", object "${zone.id}" (${zone.kind}): ${detail}`);
        }
      }
    }
  }

  const maps = new Map(registry.maps.map(map => [map.id, map.world]));
  const prepareInputs = new Map<string, ServerPluginPrepareInput>();
  const referencesByPlugin = new Map<string, readonly Readonly<ServerPluginZoneReference>[]>();
  const spacePlugins = new Map<string, Set<string>>(registry.spaces.map(space => [space.id, new Set<string>()]));
  const referencedPluginIds = new Set<string>();

  for (const { source, manifest, config } of pluginList) {
    const { id, zoneKinds, server } = manifest;
    const references: ServerPluginZoneReference[] = [];
    const jukeboxCollections = new Map<string, { collection: string; location: string }>();
    const randomConfigs = new Map<string, { config: RandomProperties; location: string }>();
    for (const space of registry.spaces) {
      const spaceSet = spacePlugins.get(space.id)!;
      const resourceDomains = new Map<string, { mapId: string; zoneId: string; privateAreaId: string }>();
      for (const mapId of space.maps) {
        const world = maps.get(mapId)!;
        for (const zone of world.zones) {
          if (!zoneKinds.includes(zone.kind)) continue;
          const area = pluginZonePrivateArea(world, zone);
          if (area && !areaCovers(area, zone)) {
            throw new Error(`Plugin "${id}" resource "${zone.resourceId}" in Space "${space.id}" at "${mapId}/${zone.id}" crosses private area "${area.id}"`);
          }
          const privateAreaId = area?.id ?? '';
          const previous = resourceDomains.get(zone.resourceId);
          if (previous && (previous.privateAreaId !== privateAreaId || (privateAreaId && previous.mapId !== mapId))) {
            throw new Error(`Plugin "${id}" resource "${zone.resourceId}" in Space "${space.id}" is shared across privacy domains at "${previous.mapId}/${previous.zoneId}" and "${mapId}/${zone.id}"`);
          }
          resourceDomains.set(zone.resourceId, { mapId, zoneId: zone.id, privateAreaId });
          if (source !== 'external') {
            const scopeKey = `${space.id}\0${zone.resourceId}`;
            const location = `${mapId}/${zone.id}`;
            if (id === 'jukebox') {
              const { collection } = parseJukeboxProperties(zone.properties);
              const existing = jukeboxCollections.get(scopeKey);
              if (existing && existing.collection !== collection) {
                throw new Error(
                  `Plugin "jukebox" resource "${zone.resourceId}" in Space "${space.id}" has conflicting collections "${existing.collection}" (${existing.location}) and "${collection}" (${location})`,
                );
              }
              jukeboxCollections.set(scopeKey, { collection, location });
            } else if (id === 'random') {
              const parsed = parseRandomProperties(zone.properties);
              const existing = randomConfigs.get(scopeKey);
              if (
                existing && (
                  existing.config.mode !== parsed.mode
                  || existing.config.count !== parsed.count
                  || existing.config.sides !== parsed.sides
                  || existing.config.min !== parsed.min
                  || existing.config.max !== parsed.max
                )
              ) {
                throw new Error(
                  `Plugin "random" resource "${zone.resourceId}" in Space "${space.id}" has conflicting configurations at "${existing.location}" and "${location}"`,
                );
              }
              randomConfigs.set(scopeKey, { config: parsed, location });
            }
          }
          spaceSet.add(id);
          references.push({ spaceId: space.id, mapId, privateAreaId, zone });
        }
      }
    }
    referencesByPlugin.set(id, freezeData(structuredClone(references)));
    if (references.length > 0) referencedPluginIds.add(id);
    if (!server) continue;
    const extra = options.extraConfig?.[id];
    let resolvedConfig: Readonly<Record<string, unknown>> = extra ? { ...config, ...extra } : config;
    if (id === 'web') {
      const tools = normalizeWebToolsConfig(resolvedConfig, hostOrigin);
      validateWebTools(tools, registry.maps.map(map => map.world));
      resolvedConfig = { tools };
    }
    prepareInputs.set(id, freezeData(structuredClone({ config: resolvedConfig, hostOrigin, references })));
  }
  return { prepareInputs, referencesByPlugin, spacePlugins, referencedPluginIds };
}

function configurationErrorField(error: unknown): string {
  if (error && typeof error === 'object' && 'field' in error &&
      typeof error.field === 'string' && /^[a-zA-Z0-9_-]+(?:[.][a-zA-Z0-9_-]+)*$/.test(error.field) &&
      error.field.length <= 128) return error.field;
  return 'config';
}

export async function preparePlugins(
  loaded: LoadedPluginRegistry,
  registry: WorldRegistry,
  hostOrigin: string,
  options: PreparePluginsOptions = {},
): Promise<void> {
  const scannedById = new Map((loaded.scanned ?? []).map(plugin => [plugin.manifest.id, plugin]));
  const candidates: PluginConfiguration[] = loaded.scanned
    ? loaded.scanned.map(item => {
        const existing = loaded.plugins.get(item.manifest.id);
        return existing ? { source: item.source, manifest: item.manifest, config: existing.config } : item;
      })
    : [...loaded.plugins.values()];

  const validated = validatePluginWorld(candidates, registry, hostOrigin, options);
  const activePlugins = new Map<string, LoadedPlugin>();
  const activeZoneKinds = new Map<string, LoadedPlugin>();

  for (const candidate of candidates) {
    const id = candidate.manifest.id;
    if (!validated.referencedPluginIds.has(id)) continue;

    let plugin = loaded.plugins.get(id);
    if (!plugin) {
      const scanned = scannedById.get(id);
      if (!scanned) continue;
      plugin = await loadScannedPlugin(scanned);
    }

    if (plugin.server?.validateZone) {
      const checked = new Set<string>();
      for (const ref of validated.referencesByPlugin.get(id) ?? []) {
        const key = `${ref.mapId}\0${ref.zone.id}`;
        if (checked.has(key)) continue;
        checked.add(key);
        try {
          plugin.server.validateZone(ref.zone);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`Plugin "${id}" rejected zone "${ref.zone.id}" in map "${ref.mapId}": ${detail}`);
        }
      }
    }

    if (plugin.server) {
      const input = validated.prepareInputs.get(id)!;
      if (!plugin.server.prepare) {
        plugin.config = input.config;
      } else {
        try {
          const result = plugin.server.prepare(input);
          if (!result || ![Object.prototype, null].includes(Object.getPrototypeOf(result))) throw new Error();
          plugin.config = freezeData(result);
        } catch (error) {
          throw new Error(`Plugin "${id}" failed to prepare configuration field "${configurationErrorField(error)}"`);
        }
      }
    }

    activePlugins.set(id, plugin);
    for (const kind of plugin.manifest.zoneKinds) activeZoneKinds.set(kind, plugin);
  }

  loaded.plugins.clear();
  for (const [id, plugin] of activePlugins) loaded.plugins.set(id, plugin);
  loaded.zoneKindToPlugin.clear();
  for (const [kind, plugin] of activeZoneKinds) loaded.zoneKindToPlugin.set(kind, plugin);
  loaded.spacePlugins = validated.spacePlugins;
  loaded.manifestResponse = { plugins: [...activePlugins.values()].map(plugin => plugin.descriptor) };
}
