import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EMOTE_MAX_FILE_BYTES, EMOTE_MAX_PER_PACK, EMOTE_MAX_SCAN_BYTES, EMOTE_MAX_SCAN_MS, EMOTE_MAX_TOTAL,
  emotePackConfigSchema, type EmoteItem, type EmoteManifestResponse, type EmotePack, type EmotePackConfig,
} from '@impartation/shared';
import { isStrictlyInsideRoot, resolveWorldRoot } from '../world-assets.js';
import { EMOTE_IMAGE_EXTENSIONS, inspectEmoteImage } from './inspect.js';

export const DEFAULT_BUILTIN_EMOTES_DIR = fileURLToPath(new URL('../../../../assets/emotes', import.meta.url));

const MAX_PACK_CONFIG_BYTES = 16 * 1024;
const imageExtensions: ReadonlySet<string> = new Set(EMOTE_IMAGE_EXTENSIONS);
const simplePackId = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface LoadEmoteCatalogOptions {
  worldRoot: string;
  includeDefault?: boolean;
  builtinDir?: string;
}

type CatalogEntry = EmoteItem & { filePath: string; contentHash: string };
export interface LoadedEmoteCatalog {
  manifest: EmoteManifestResponse;
  byQualifiedId: ReadonlyMap<string, CatalogEntry>;
  warnings: string[];
}

function hash(value: string | Buffer, length: number): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 48).replace(/[-_]+$/, '');
}

function clampLabel(value: string, maxLength = 64): string {
  return value.trim().slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

function uniqueId(base: string, isUsed: (id: string) => boolean, separator = '-'): string {
  let id = base;
  for (let suffix = 2; isUsed(id); suffix++) id = `${base}${separator}${suffix}`;
  return id;
}

function assertInside(root: string, target: string): void {
  if (!isStrictlyInsideRoot(root, target)) throw new Error('Path resolves outside emotes root');
}

export function loadEmoteCatalog(options: LoadEmoteCatalogOptions): LoadedEmoteCatalog {
  const deadline = performance.now() + EMOTE_MAX_SCAN_MS;
  const worldRoot = resolveWorldRoot(options.worldRoot);
  const manifest: EmoteManifestResponse = { packs: [] };
  const byQualifiedId = new Map<string, CatalogEntry>();
  const warnings: string[] = [];
  const usedPackIds = new Set<string>();
  const usedShortcodes = new Set<string>();
  let scannedBytes = 0;
  let stopped = false;

  function warn(path: string, error: unknown): void {
    warnings.push(`Emotes ${JSON.stringify(path)}: ${error instanceof Error ? error.message : String(error)}`);
  }

  function stop(reason: string): false {
    if (!stopped) warnings.push(`Emotes: ${reason}; remaining entries skipped`);
    stopped = true;
    return false;
  }

  function canContinue(): boolean {
    if (stopped) return false;
    if (performance.now() >= deadline) return stop('scan time budget exceeded');
    return true;
  }

  function visibleEntries(path: string): string[] {
    const dir = opendirSync(path);
    const names: string[] = [];
    try {
      while (canContinue()) {
        const entry = dir.readSync();
        if (!entry) return names.sort();
        if (!entry.name.startsWith('.')) names.push(entry.name);
      }
      return [];
    } finally {
      dir.closeSync();
    }
  }

  function readCatalogFile(path: string, maxBytes: number, extension?: string): Buffer | undefined {
    if (!statSync(path).isFile()) throw new Error('Expected a regular file');
    if (extension !== undefined && (!imageExtensions.has(extension) || !imageExtensions.has(extname(path).toLowerCase()))) {
      throw new Error('Disallowed file extension');
    }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error('Expected a regular file');
      if (stat.size > maxBytes) throw new Error(`File exceeds maximum allowed size of ${maxBytes} bytes`);
      if (scannedBytes + stat.size > EMOTE_MAX_SCAN_BYTES) {
        stop('scan byte budget exceeded');
        return;
      }
      const buffer = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < buffer.length && canContinue()) {
        const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (!read) throw new Error('File changed during the scan');
        scannedBytes += read;
        offset += read;
      }
      if (canContinue()) return buffer;
    } finally {
      closeSync(fd);
    }
  }

  function loadPackConfig(packPath: string, root: string): EmotePackConfig {
    const path = join(packPath, 'pack.json');
    try {
      const realPath = realpathSync(path);
      assertInside(root, realPath);
      const buffer = readCatalogFile(realPath, MAX_PACK_CONFIG_BYTES);
      return buffer ? emotePackConfigSchema.parse(JSON.parse(buffer.toString('utf8'))) : {};
    } catch (error) {
      warn(path, error);
      return {};
    }
  }

  function loadPack(root: string, rawName: string, source: EmotePack['source']): void {
    const path = join(root, rawName);
    const packPath = realpathSync(path);
    assertInside(root, packPath);
    const files = visibleEntries(packPath);
    if (!canContinue()) return;
    const nfcName = rawName.normalize('NFC');
    const packSlug = slug(nfcName);
    const packId = simplePackId.test(nfcName) && !usedPackIds.has(nfcName) ? nfcName
      : uniqueId(`${packSlug || 'p'}-${hash(`${source}:${nfcName}`, 8)}`, id => usedPackIds.has(id));
    const config = files.includes('pack.json') ? loadPackConfig(packPath, root) : {};
    const emotes: EmoteItem[] = [];
    for (const rawFilename of files) {
      if (rawFilename === 'pack.json') continue;
      if (!canContinue()) break;
      if (byQualifiedId.size >= EMOTE_MAX_TOTAL) {
        stop(`catalog limit of ${EMOTE_MAX_TOTAL} emotes reached`);
        break;
      }
      if (emotes.length >= EMOTE_MAX_PER_PACK) {
        warn(path, `pack limit of ${EMOTE_MAX_PER_PACK} emotes reached; remaining files skipped`);
        break;
      }
      const candidate = join(packPath, rawFilename);
      try {
        const filePath = realpathSync(candidate);
        assertInside(root, filePath);
        const extension = extname(candidate).toLowerCase();
        const buffer = readCatalogFile(filePath, EMOTE_MAX_FILE_BYTES, extension);
        if (!buffer) break;
        const result = inspectEmoteImage(buffer, extension);
        if (!result.ok) {
          warn(candidate, result.reason);
          continue;
        }
        if (!canContinue()) break;
        const filename = rawFilename.normalize('NFC');
        const basename = filename.slice(0, -extension.length);
        const emoteId = uniqueId(`${slug(basename) || 'e'}-${hash(filename, 8)}`, id => byQualifiedId.has(`${packId}:${id}`));
        const id = `${packId}:${emoteId}`;
        const label = clampLabel(basename);
        // Leave room within 64 characters for numeric suffixes up to the catalog limit.
        const shortcodeBase = clampLabel(label.replace(/[\s:：]+/g, '_').replace(/^_+|_+$/g, ''), 48) || emoteId;
        const shortcode = uniqueId(shortcodeBase, code => usedShortcodes.has(code.toLowerCase()), '_');
        const contentHash = hash(buffer, 12);
        const { mimeType, width, height, animated, frameCount } = result;
        const item: EmoteItem = {
          id, packId, emoteId, label: label || emoteId, shortcode, mimeType, width, height, animated, frameCount,
          url: `/api/emotes/${encodeURIComponent(packId)}/${encodeURIComponent(emoteId)}?v=${contentHash}`,
        };
        emotes.push(item);
        byQualifiedId.set(id, { ...item, filePath, contentHash });
        usedShortcodes.add(shortcode.toLowerCase());
      } catch (error) {
        warn(candidate, error);
      }
    }
    if (emotes.length > 0) {
      usedPackIds.add(packId);
      manifest.packs.push({
        id: packId, name: config.name ?? (clampLabel(nfcName) || packId), pixelArt: config.pixelArt ?? false, source, emotes,
      });
    }
  }

  function scan(path: string, source: EmotePack['source']): void {
    if (!canContinue()) return;
    try {
      if (!lstatSync(path, { throwIfNoEntry: false })) return;
      const root = realpathSync(path);
      if (source === 'world' && !isStrictlyInsideRoot(worldRoot, root)) {
        throw new Error('Emotes directory resolves outside world root');
      }
      for (const name of visibleEntries(root)) {
        if (!canContinue()) break;
        try {
          loadPack(root, name, source);
        } catch (error) {
          warn(join(root, name), error);
        }
      }
    } catch (error) {
      warn(path, error);
    }
  }

  if (options.includeDefault !== false) scan(options.builtinDir ?? DEFAULT_BUILTIN_EMOTES_DIR, 'builtin');
  scan(join(worldRoot, 'emotes'), 'world');
  return { manifest, byQualifiedId, warnings };
}
