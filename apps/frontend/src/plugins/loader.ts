import {
  pluginManifestResponseSchema,
  type ClientPluginDescriptor,
  type ClientPluginModule,
} from '@impartation/shared';

export interface ClientPlugin {
  descriptor: ClientPluginDescriptor & { label: string; load: 'interaction' | 'map' };
  assetUrl(relativePath: string): string;
  loadModule(): Promise<ClientPluginModule>;
  readonly styleUrl?: string;
}

const FETCH_TIMEOUT_MS = 10_000;

function resolveBaseUrl(apiBaseUrl: string): URL {
  const base = new URL(apiBaseUrl.trim() || '/', window.location.origin);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('Invalid plugin API base URL');
  }
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return base;
}

function resolveAssetPath(path: string, base: URL): URL {
  const resolved = new URL(path, base);
  if (resolved.origin !== base.origin || !resolved.pathname.startsWith(base.pathname) ||
      resolved.pathname === base.pathname || /[\\]/.test(decodeURIComponent(resolved.pathname)) ||
      decodeURIComponent(resolved.pathname).split('/').includes('..')) {
    throw new Error(`Invalid plugin asset path: ${path}`);
  }
  return resolved;
}

function resolveEntryUrl(raw: string, base: URL, expected: URL, hash?: string): URL {
  const url = new URL(raw, base);
  const prefix = base.pathname.slice(0, -1);
  const pathFromOrigin = expected.pathname.slice(prefix.length);
  if (url.origin !== expected.origin || (url.pathname !== expected.pathname && url.pathname !== pathFromOrigin) ||
      url.username || url.password || url.hash ||
      (hash === undefined ? url.search : url.searchParams.get('v') !== hash)) {
    throw new Error(`Invalid plugin resource URL for ${expected.pathname}`);
  }
  return url;
}

function isClientPluginModule(value: unknown): value is ClientPluginModule {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.mount === 'function' &&
    (candidate.entry === undefined || typeof candidate.entry === 'function') &&
    (candidate.mountMap === undefined || typeof candidate.mountMap === 'function');
}

function cacheLoad<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => pending ??= load().catch(error => {
    pending = undefined;
    throw error;
  });
}

function createClientPlugin(
  descriptor: ClientPlugin['descriptor'],
  moduleUrl: URL,
  styleUrl: URL | undefined,
  assetsBase: URL,
): ClientPlugin {
  let moduleAttempt = 0;
  return {
    descriptor,
    styleUrl: styleUrl?.href,
    assetUrl: relativePath => {
      const asset = resolveAssetPath(relativePath, assetsBase);
      return asset.origin === window.location.origin ? `${asset.pathname}${asset.search}${asset.hash}` : asset.href;
    },
    loadModule: cacheLoad(async () => {
      const url = new URL(moduleUrl);
      // Browsers can retain failed ESM imports, so a retry needs a new module URL.
      if (++moduleAttempt > 1) url.searchParams.set('retry', String(moduleAttempt));
      const imported: { default?: unknown } = await import(/* @vite-ignore */ url.href);
      if (!isClientPluginModule(imported.default)) {
        throw new Error('Client plugin default export requires mount() and optional entry()/mountMap() methods');
      }
      return imported.default;
    }),
  };
}

export async function loadClientPlugins(apiBaseUrl = ''): Promise<ClientPlugin[]> {
  const base = resolveBaseUrl(apiBaseUrl);
  const response = await fetch(new URL('api/plugins/manifest', base), {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Plugin manifest request failed (HTTP ${response.status})`);
  const manifest = pluginManifestResponseSchema.parse(await response.json());
  const plugins: ClientPlugin[] = [];
  const seenIds = new Set<string>();
  for (const descriptor of manifest.plugins) {
    const { id, label, load, clientUrl, clientHash, styleUrl, styleHash, assetsBaseUrl } = descriptor;
    if (!clientUrl || !clientHash || !label || !load || seenIds.has(id)) continue;
    const pluginBase = new URL(`api/plugins/${id}/`, base);
    try {
      const module = resolveEntryUrl(clientUrl, base, new URL('client.js', pluginBase), clientHash);
      const style = styleUrl && styleHash
        ? resolveEntryUrl(styleUrl, base, new URL('style.css', pluginBase), styleHash)
        : undefined;
      const expectedAssets = new URL('assets/', module);
      const assets = assetsBaseUrl ? resolveEntryUrl(assetsBaseUrl, base, new URL('assets/', pluginBase)) : expectedAssets;
      plugins.push(createClientPlugin({ ...descriptor, label, load }, module, style, assets));
      seenIds.add(id);
    } catch (error) {
      console.warn(`[plugins] Invalid client descriptor for "${id}":`, error);
    }
  }
  return plugins;
}
