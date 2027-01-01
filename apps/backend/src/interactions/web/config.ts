import { z } from 'zod';
import { webToolsConfigSchema, type WebTool, type WorldMap } from '@impartation/shared';

const webPluginConfigSchema = z.union([
  webToolsConfigSchema,
  z.object({ tools: webToolsConfigSchema }).strict().transform(config => config.tools),
]);
export function normalizeWebToolsConfig(config: Readonly<Record<string, unknown>>, hostOrigin?: string): WebTool[] {
  const parsed = webPluginConfigSchema.safeParse(config);
  if (!parsed.success) {
    const wrapped = Object.hasOwn(config, 'tools');
    const entries = wrapped ? config.tools : config;
    const problems = webToolsConfigSchema.safeParse(entries);
    const field = problems.success ? [] : problems.error.issues[0].path;
    throw new Error(`Invalid web plugin config field "${[...(wrapped ? ['tools'] : []), ...field].join('.') || 'config'}"`);
  }
  return Object.entries(parsed.data).map(([resourceId, entry]) => {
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
