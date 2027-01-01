import {
  areaCovers, areasOverlap, type PluginManifest, type ServerPluginPrepareInput,
  type ServerPluginZoneReference, type WorldMap, type WorldRegistry, type Zone,
} from '@impartation/shared';
import { normalizeWebToolsConfig, validateWebTools } from '../interactions/web/config.js';
import type { LoadedPluginRegistry } from './loader.js';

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

type PluginConfiguration = { manifest: PluginManifest; config: Readonly<Record<string, unknown>> };

export function validatePluginWorld(
  plugins: Iterable<PluginConfiguration>, registry: WorldRegistry, hostOrigin: string,
): Map<string, ServerPluginPrepareInput> {
  const maps = new Map(registry.maps.map(map => [map.id, map.world]));
  const pluginInputs = new Map<string, ServerPluginPrepareInput>();
  for (const { manifest, config } of plugins) {
    const { id, zoneKinds, server } = manifest;
    const references: ServerPluginZoneReference[] = [];
    for (const space of registry.spaces) {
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
          references.push({ spaceId: space.id, mapId, privateAreaId, zone });
        }
      }
    }
    if (!server) continue;
    let resolvedConfig = config;
    if (id === 'web') {
      const tools = normalizeWebToolsConfig(config, hostOrigin);
      validateWebTools(tools, registry.maps.map(map => map.world));
      resolvedConfig = { tools };
    }
    pluginInputs.set(id, freezeData(structuredClone({ config: resolvedConfig, hostOrigin, references })));
  }
  return pluginInputs;
}

function configurationErrorField(error: unknown): string {
  if (error && typeof error === 'object' && 'field' in error &&
      typeof error.field === 'string' && /^[a-zA-Z0-9_-]+(?:[.][a-zA-Z0-9_-]+)*$/.test(error.field) &&
      error.field.length <= 128) return error.field;
  return 'config';
}

export function preparePlugins(loaded: LoadedPluginRegistry, registry: WorldRegistry, hostOrigin: string): void {
  const inputs = validatePluginWorld(loaded.plugins.values(), registry, hostOrigin);
  for (const [id, plugin] of loaded.plugins) {
    if (!plugin.server) continue;
    const input = inputs.get(id)!;
    if (!plugin.server.prepare) {
      plugin.config = input.config;
      continue;
    }
    try {
      const result = plugin.server.prepare(input);
      if (!result || ![Object.prototype, null].includes(Object.getPrototypeOf(result))) throw new Error();
      plugin.config = freezeData(result);
    } catch (error) {
      throw new Error(`Plugin "${id}" failed to prepare configuration field "${configurationErrorField(error)}"`);
    }
  }
}
