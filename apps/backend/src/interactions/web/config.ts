import { z } from 'zod';
import { webToolsConfigSchema, type WebTool, type WorldMap } from '@impartation/shared';
import { readPluginConfig } from '../../plugins/loader.js';

const webPluginConfigSchema = z.union([
  webToolsConfigSchema,
  z.object({ tools: webToolsConfigSchema }).strict().transform(config => config.tools),
]);
export function loadWebToolsConfig(worldRoot: string, hostOrigin?: string): WebTool[] {
  const config = readPluginConfig(worldRoot, 'web')?.data;
  if (config === undefined) return [];

  return Object.entries(webPluginConfigSchema.parse(config)).map(([resourceId, entry]) => {
    if (entry.allowSameOrigin && new URL(entry.url).origin === hostOrigin) {
      throw new Error(`Web tool ${resourceId}: allowSameOrigin cannot be enabled for URLs sharing the Impartation host origin`);
    }
    return { resourceId, ...entry };
  });
}

/** Public launch destinations only; tool authorization stays with the tool. */
export function validateWebTools(tools: readonly WebTool[], worlds: readonly WorldMap[]): void {
  const zones = worlds.flatMap(map => map.zones);
  for (const { resourceId } of tools) {
    const matching = zones.filter(zone => zone.resourceId === resourceId);
    if (!matching.length || matching.some(zone => zone.kind !== 'web')) {
      throw new Error(`Web tool ${resourceId} must match a web interaction resource`);
    }
  }
}
