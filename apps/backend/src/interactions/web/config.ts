import { z } from 'zod';
import { webToolsConfigSchema, type WebTool, type WorldMap } from '@impartation/shared';
import { readPluginConfig } from '../../plugins/loader.js';

const webPluginConfigSchema = z.union([
  webToolsConfigSchema,
  z.object({ tools: webToolsConfigSchema }).strict().transform(config => config.tools),
]);
const configLocation = '<WORLD_DIR>/plugins/web/config.json';

export function loadWebToolsConfig(worldRoot: string, externalTools = '{}', hostOrigin?: string) {
  const config = readPluginConfig(worldRoot, 'web')?.data;
  const warnings: string[] = [];
  let entries: z.infer<typeof webToolsConfigSchema>;
  if (config !== undefined) {
    entries = webPluginConfigSchema.parse(config);
    if (externalTools.trim() && !/^\{\s*\}$/.test(externalTools.trim())) {
      warnings.push(`[plugins:web] ${configLocation} overrides EXTERNAL_TOOLS`);
    }
  } else {
    entries = webToolsConfigSchema.parse(JSON.parse(externalTools));
    if (Object.keys(entries).length) {
      warnings.push(`[plugins:web] EXTERNAL_TOOLS is deprecated; migrate to ${configLocation}`);
    }
  }

  const tools: WebTool[] = Object.entries(entries).map(([resourceId, entry]) => {
    if (entry.allowSameOrigin && new URL(entry.url).origin === hostOrigin) {
      throw new Error(`Web tool ${resourceId}: allowSameOrigin cannot be enabled for URLs sharing the Impartation host origin`);
    }
    return { resourceId, ...entry };
  });
  return { tools, warnings };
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
