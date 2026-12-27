import {
  pluginManifestResponseSchema,
  type ClientPluginDescriptor,
  type ClientPluginModule,
} from '@impartation/shared';

export interface LoadedClientPlugin {
  descriptor: ClientPluginDescriptor;
  module: ClientPluginModule;
}

const MANIFEST_TIMEOUT_MS = 10_000;

function resolveBaseUrl(apiBaseUrl: string): URL | undefined {
  try {
    const trimmed = apiBaseUrl.trim();
    return trimmed ? new URL(trimmed, window.location.origin) : new URL(window.location.origin);
  } catch (error) {
    console.warn('[plugins] Invalid apiBaseUrl; skipping external plugins:', error);
    return undefined;
  }
}

function resolveSafePluginUrl(rawUrl: string, base: URL): URL | undefined {
  let resolved: URL;
  try {
    resolved = new URL(rawUrl, base);
  } catch {
    return undefined;
  }
  if (resolved.origin !== base.origin) return undefined;
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return undefined;
  if (resolved.username || resolved.password) return undefined;
  const basePath = base.pathname.replace(/\/+$/, '');
  const allowedPrefix = '/api/plugins/';
  const allowedBasePrefix = basePath ? `${basePath}/api/plugins/` : allowedPrefix;
  if (!resolved.pathname.startsWith(allowedPrefix) && !resolved.pathname.startsWith(allowedBasePrefix)) {
    return undefined;
  }
  return resolved;
}

function isClientPluginModule(value: unknown): value is ClientPluginModule {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.entry === 'function' && typeof candidate.mount === 'function';
}

export async function loadClientPlugins(apiBaseUrl = ''): Promise<LoadedClientPlugin[]> {
  const base = resolveBaseUrl(apiBaseUrl);
  if (!base) return [];

  const baseHref = base.href.endsWith('/') ? base.href : `${base.href}/`;
  const manifestUrl = new URL('api/plugins/manifest', baseHref).href;
  const explicitBase = apiBaseUrl.trim().length > 0;

  let rawManifest: unknown;
  try {
    const init: RequestInit =
      typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
        ? { signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) }
        : {};
    const response = await fetch(manifestUrl, init);
    if (!response.ok) {
      if (response.status !== 404) {
        console.warn(`[plugins] Plugin manifest request failed with HTTP ${response.status}; continuing without external plugins.`);
      } else {
        console.warn('[plugins] Plugin manifest endpoint returned 404; continuing without external plugins.');
      }
      return [];
    }
    rawManifest = await response.json();
  } catch (error) {
    console.warn('[plugins] Failed to fetch plugin manifest; continuing without external plugins:', error);
    return [];
  }

  const parsed = pluginManifestResponseSchema.safeParse(rawManifest);
  if (!parsed.success) {
    console.warn('[plugins] Invalid plugin manifest response; continuing without external plugins:', parsed.error);
    return [];
  }

  if (parsed.data.plugins.length === 0) return [];

  const loaded: LoadedClientPlugin[] = [];
  const seenIds = new Set<string>();

  for (const descriptor of parsed.data.plugins) {
    if (!descriptor.clientUrl) continue;
    if (seenIds.has(descriptor.id)) {
      console.warn(`[plugins] Duplicate plugin id "${descriptor.id}" in manifest; skipping.`);
      continue;
    }

    const moduleUrl = resolveSafePluginUrl(descriptor.clientUrl, base);
    if (!moduleUrl) {
      console.warn(`[plugins] Unsafe clientUrl for plugin "${descriptor.id}": ${descriptor.clientUrl}`);
      continue;
    }

    let normalizedAssetsBaseUrl = descriptor.assetsBaseUrl;
    if (descriptor.assetsBaseUrl) {
      const resolvedAssets = resolveSafePluginUrl(descriptor.assetsBaseUrl, base);
      if (!resolvedAssets) {
        console.warn(`[plugins] Unsafe assetsBaseUrl for plugin "${descriptor.id}"; falling back to default.`);
        normalizedAssetsBaseUrl = undefined;
      } else {
        normalizedAssetsBaseUrl = explicitBase
          ? resolvedAssets.href
          : `${resolvedAssets.pathname}${resolvedAssets.search}`;
      }
    } else if (explicitBase) {
      normalizedAssetsBaseUrl = new URL(
        `api/plugins/${encodeURIComponent(descriptor.id)}/assets/`,
        baseHref,
      ).href;
    }

    try {
      const imported: unknown = await import(/* @vite-ignore */ moduleUrl.href);
      const defaultExport =
        imported && typeof imported === 'object' && 'default' in imported
          ? (imported as { default?: unknown }).default
          : undefined;
      if (!isClientPluginModule(defaultExport)) {
        console.warn(`[plugins] Plugin "${descriptor.id}" default export must provide entry() and mount(); skipping.`);
        continue;
      }

      const normalizedDescriptor: ClientPluginDescriptor = {
        ...descriptor,
        ...(normalizedAssetsBaseUrl ? { assetsBaseUrl: normalizedAssetsBaseUrl } : {}),
      };
      if (!normalizedAssetsBaseUrl) {
        delete normalizedDescriptor.assetsBaseUrl;
      }

      seenIds.add(descriptor.id);
      loaded.push({ descriptor: normalizedDescriptor, module: defaultExport });
    } catch (error) {
      console.warn(`[plugins] Failed to load client module for plugin "${descriptor.id}":`, error);
    }
  }

  return loaded;
}
