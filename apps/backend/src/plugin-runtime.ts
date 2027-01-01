import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { ServerPluginModule } from '@impartation/shared';

export interface PluginArtifact {
  code: Buffer;
  hash: string;
}

export function readPluginArtifact(path: string): PluginArtifact {
  const code = readFileSync(path);
  return { code, hash: createHash('sha256').update(code).digest('hex').slice(0, 16) };
}

export async function loadServerPluginModule(id: string, path: string): Promise<ServerPluginModule> {
  const url = pathToFileURL(path);
  const { code, hash } = readPluginArtifact(path);
  url.searchParams.set('v', hash);
  const entryUrl = url.href;
  // A plugin entry is ESM even if an ancestor package or the dev runner defaults to CommonJS.
  const hook = registerHooks({
    load(url, context, next) {
      if (url === entryUrl) return { format: 'module', source: code, shortCircuit: true };
      return next(url, context);
    },
  });
  let module: { default?: unknown };
  try {
    module = await import(entryUrl);
  } catch (error) {
    throw new Error(`Could not load server.js for plugin "${id}": ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    hook.deregister();
  }
  const entry = module.default;
  if (!entry || typeof entry !== 'object' || !('create' in entry) || typeof entry.create !== 'function') {
    throw new Error(`Server plugin "${id}" requires a default object export with create()`);
  }
  if (('validateZone' in entry && entry.validateZone !== undefined && typeof entry.validateZone !== 'function') ||
      ('prepare' in entry && entry.prepare !== undefined && typeof entry.prepare !== 'function')) {
    throw new Error(`Server plugin "${id}" requires any exported validateZone and prepare to be functions`);
  }
  return entry as ServerPluginModule;
}
