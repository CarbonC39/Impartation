import { createHash } from 'node:crypto';
import { constants, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { parseStream } from 'music-metadata';
import type { WorldRegistry } from '@impartation/shared';
import { isValidJukeboxCollectionName } from '@impartation/shared/official-plugins';
import { DEFAULT_MAX_ASSET_BYTES, isStrictlyInsideRoot, resolveWorldRoot } from './world-assets.js';

export { isValidJukeboxCollectionName };
export const DEFAULT_JUKEBOX_COLLECTION = 'default';
export const MAX_JUKEBOX_TRACKS_PER_COLLECTION = 200;
export const MAX_JUKEBOX_TOTAL_TRACKS = 1000;
const MAX_TITLE_LENGTH = 128;
const TRACK_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

const AUDIO_MIME_TYPES: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.webm': 'audio/webm',
};

const naturalCollator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });

export interface JukeboxTrack {
  id: string;
  title: string;
  url: string;
  durationMs: number;
}

export interface JukeboxFileEntry {
  collection: string;
  trackId: string;
  filePath: string;
  contentHash: string;
  mimeType: string;
  size: number;
  dev: number;
  ino: number;
  mtimeMs: number;
  etag: string;
}

export interface JukeboxLibrary {
  collections: Record<string, JukeboxTrack[]>;
  files: ReadonlyMap<string, JukeboxFileEntry>;
  warnings: string[];
}

function naturalCompare(a: string, b: string): number {
  const result = naturalCollator.compare(a, b);
  if (result !== 0) return result;
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256Prefix(value: string, length: number): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 48).replace(/[-_]+$/, '');
}

function clampTitle(value: string): string {
  return value.trim().slice(0, MAX_TITLE_LENGTH).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

function uniqueId(base: string, isUsed: (id: string) => boolean): string {
  let id = base;
  for (let suffix = 2; isUsed(id); suffix += 1) {
    id = `${base}-${suffix}`;
  }
  return id;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function collectReferencedCollections(registry: WorldRegistry): {
  collections: string[];
  warnings: string[];
} {
  const maps = new Map(registry.maps.map(map => [map.id, map.world]));
  const referenced = new Set<string>();
  const warnings: string[] = [];
  const visitedMaps = new Set<string>();

  for (const space of registry.spaces) {
    for (const mapId of space.maps) {
      if (visitedMaps.has(mapId)) continue;
      visitedMaps.add(mapId);
      const world = maps.get(mapId);
      if (!world) continue;
      for (const zone of world.zones) {
        if (zone.kind !== 'jukebox') continue;
        const raw = zone.properties.collection;
        if (raw === undefined) {
          referenced.add(DEFAULT_JUKEBOX_COLLECTION);
          continue;
        }
        if (!isValidJukeboxCollectionName(raw)) {
          warnings.push(
            `Jukebox zone "${mapId}/${zone.id}": invalid collection name ${JSON.stringify(raw)} (expected a single valid directory name)`,
          );
          continue;
        }
        referenced.add(raw);
      }
    }
  }

  return { collections: [...referenced].sort(naturalCompare), warnings };
}

function resolveConfinedSubdir(
  parentReal: string,
  worldReal: string,
  name: string,
  label: string,
): { kind: 'ok'; realPath: string } | { kind: 'missing' } | { kind: 'error'; message: string } {
  const candidate = join(parentReal, name);
  if (!isStrictlyInsideRoot(parentReal, candidate) || !isStrictlyInsideRoot(worldReal, candidate)) {
    return { kind: 'error', message: `${label} resolves outside world root` };
  }
  let info;
  try {
    info = lstatSync(candidate, { throwIfNoEntry: false });
  } catch (error) {
    return { kind: 'error', message: `${label} cannot be inspected (${formatError(error)})` };
  }
  if (!info) return { kind: 'missing' };
  if (info.isSymbolicLink()) return { kind: 'error', message: `${label} must not be a symbolic link` };
  if (!info.isDirectory()) return { kind: 'error', message: `${label} is not a directory` };

  let realPath: string;
  try {
    realPath = realpathSync(candidate);
  } catch (error) {
    return { kind: 'error', message: `${label} cannot be resolved (${formatError(error)})` };
  }
  if (!isStrictlyInsideRoot(parentReal, realPath) || !isStrictlyInsideRoot(worldReal, realPath)) {
    return { kind: 'error', message: `${label} resolves outside world root` };
  }
  return { kind: 'ok', realPath };
}

async function inspectAudioFile(
  filePath: string,
  expectedDev: number,
  expectedIno: number,
  mimeType: string,
): Promise<{ contentHash: string; size: number; dev: number; ino: number; mtimeMs: number; durationSeconds: number | undefined }> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error('expected a regular file');
    }
    if (stat.dev !== expectedDev || stat.ino !== expectedIno) {
      throw new Error('file changed during scan');
    }
    if (stat.size <= 0) {
      throw new Error('file is empty');
    }
    if (stat.size > DEFAULT_MAX_ASSET_BYTES) {
      throw new Error(`file exceeds maximum allowed size (${stat.size} > ${DEFAULT_MAX_ASSET_BYTES} bytes)`);
    }
    const hash = createHash('sha256');
    const hashStream = handle.createReadStream({ start: 0, autoClose: false });
    let bytesRead = 0;
    for await (const chunk of hashStream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytesRead += buffer.length;
      if (bytesRead > DEFAULT_MAX_ASSET_BYTES) {
        throw new Error(`file exceeds maximum allowed size (${bytesRead} > ${DEFAULT_MAX_ASSET_BYTES} bytes)`);
      }
      hash.update(buffer);
    }
    if (bytesRead !== stat.size) {
      throw new Error('file changed during scan');
    }
    const metaStream = handle.createReadStream({ start: 0, autoClose: false });
    const metadata = await parseStream(metaStream, { mimeType, size: stat.size }, { duration: true, skipCovers: true });
    metaStream.destroy();
    return {
      contentHash: hash.digest('hex').slice(0, 12),
      size: stat.size,
      dev: stat.dev,
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      durationSeconds: metadata.format.duration,
    };
  } finally {
    await handle.close();
  }
}

export async function loadJukeboxLibrary(worldRoot: string, registry: WorldRegistry): Promise<JukeboxLibrary> {
  const realWorldRoot = resolveWorldRoot(worldRoot);
  const { collections: referencedCollections, warnings } = collectReferencedCollections(registry);
  const collections: Record<string, JukeboxTrack[]> = {};
  const files = new Map<string, JukeboxFileEntry>();

  if (referencedCollections.length === 0) {
    return { collections, files, warnings };
  }

  for (const name of referencedCollections) {
    collections[name] = [];
  }

  const audioDir = resolveConfinedSubdir(realWorldRoot, realWorldRoot, 'audio', 'audio directory');
  if (audioDir.kind === 'missing') {
    for (const name of referencedCollections) {
      warnings.push(`Jukebox collection "${name}": directory "audio/jukebox/${name}" does not exist`);
    }
    return { collections, files, warnings };
  }
  if (audioDir.kind === 'error') {
    for (const name of referencedCollections) {
      warnings.push(`Jukebox collection "${name}": ${audioDir.message}`);
    }
    return { collections, files, warnings };
  }

  const jukeboxRoot = resolveConfinedSubdir(audioDir.realPath, realWorldRoot, 'jukebox', 'audio/jukebox directory');
  if (jukeboxRoot.kind === 'missing') {
    for (const name of referencedCollections) {
      warnings.push(`Jukebox collection "${name}": directory "audio/jukebox/${name}" does not exist`);
    }
    return { collections, files, warnings };
  }
  if (jukeboxRoot.kind === 'error') {
    for (const name of referencedCollections) {
      warnings.push(`Jukebox collection "${name}": ${jukeboxRoot.message}`);
    }
    return { collections, files, warnings };
  }

  let totalTracks = 0;

  for (const collection of referencedCollections) {
    const label = `audio/jukebox/${collection}`;
    const collectionDir = resolveConfinedSubdir(jukeboxRoot.realPath, realWorldRoot, collection, label);
    if (collectionDir.kind === 'missing') {
      warnings.push(`Jukebox collection "${collection}": directory "${label}" does not exist`);
      continue;
    }
    if (collectionDir.kind === 'error') {
      warnings.push(`Jukebox collection "${collection}": ${collectionDir.message}`);
      continue;
    }

    let entries: string[];
    try {
      entries = readdirSync(collectionDir.realPath).sort(naturalCompare);
    } catch (error) {
      warnings.push(`Jukebox collection "${collection}": unable to read "${label}" (${formatError(error)})`);
      continue;
    }

    const tracks: JukeboxTrack[] = [];
    const usedTrackIds = new Set<string>();

    for (const rawName of entries) {
      if (rawName.startsWith('.')) continue;

      if (totalTracks >= MAX_JUKEBOX_TOTAL_TRACKS) {
        warnings.push(`Jukebox collection "${collection}": library limit of ${MAX_JUKEBOX_TOTAL_TRACKS} tracks reached; remaining files skipped`);
        break;
      }
      if (tracks.length >= MAX_JUKEBOX_TRACKS_PER_COLLECTION) {
        warnings.push(`Jukebox collection "${collection}": collection limit of ${MAX_JUKEBOX_TRACKS_PER_COLLECTION} tracks reached; remaining files skipped`);
        break;
      }

      const candidate = join(collectionDir.realPath, rawName);
      if (!isStrictlyInsideRoot(collectionDir.realPath, candidate) || !isStrictlyInsideRoot(realWorldRoot, candidate)) {
        warnings.push(`Jukebox collection "${collection}": skipping "${rawName}" (resolves outside collection directory)`);
        continue;
      }

      try {
        const info = lstatSync(candidate, { throwIfNoEntry: false });
        if (!info) continue;
        if (info.isSymbolicLink()) {
          warnings.push(`Jukebox collection "${collection}": skipping symlink "${rawName}"`);
          continue;
        }
        if (info.isDirectory()) {
          warnings.push(`Jukebox collection "${collection}": skipping directory "${rawName}"`);
          continue;
        }
        if (!info.isFile()) {
          warnings.push(`Jukebox collection "${collection}": skipping non-regular file "${rawName}"`);
          continue;
        }

        const realFile = realpathSync(candidate);
        if (!isStrictlyInsideRoot(collectionDir.realPath, realFile) || !isStrictlyInsideRoot(realWorldRoot, realFile)) {
          warnings.push(`Jukebox collection "${collection}": skipping "${rawName}" (resolves outside collection directory)`);
          continue;
        }

        const ext = extname(rawName).toLowerCase();
        const realExt = extname(realFile).toLowerCase();
        const mimeType = Object.hasOwn(AUDIO_MIME_TYPES, ext) && ext === realExt ? AUDIO_MIME_TYPES[ext] : undefined;
        if (!mimeType) {
          warnings.push(`Jukebox collection "${collection}": skipping unsupported file "${rawName}"`);
          continue;
        }

        const { contentHash, size, dev, ino, mtimeMs, durationSeconds } = await inspectAudioFile(
          realFile,
          info.dev,
          info.ino,
          mimeType,
        );
        if (typeof durationSeconds !== 'number' || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
          warnings.push(`Jukebox collection "${collection}": skipping "${rawName}" (unable to determine audio duration)`);
          continue;
        }
        const durationMs = Math.round(durationSeconds * 1000);
        if (!Number.isFinite(durationMs) || durationMs <= 0) {
          warnings.push(`Jukebox collection "${collection}": skipping "${rawName}" (invalid audio duration)`);
          continue;
        }

        const normalizedName = rawName.normalize('NFC');
        const basename = normalizedName.slice(0, -ext.length);
        const baseId = `${slug(basename) || 'track'}-${sha256Prefix(rawName, 8)}`;
        const trackId = uniqueId(baseId, id => usedTrackIds.has(id));
        const title = clampTitle(basename) || trackId;
        const url = `/api/jukebox/${encodeURIComponent(collection)}/${encodeURIComponent(trackId)}?v=${contentHash}`;

        usedTrackIds.add(trackId);
        tracks.push({ id: trackId, title, url, durationMs });
        files.set(`${collection}/${trackId}`, {
          collection,
          trackId,
          filePath: realFile,
          contentHash,
          mimeType,
          size,
          dev,
          ino,
          mtimeMs,
          etag: `"${contentHash}"`,
        });
        totalTracks += 1;
      } catch (error) {
        warnings.push(`Jukebox collection "${collection}": skipping "${rawName}" (${formatError(error)})`);
      }
    }

    collections[collection] = tracks;
  }

  return { collections, files, warnings };
}

export function resolveJukeboxFile(
  files: ReadonlyMap<string, JukeboxFileEntry>,
  collection: string,
  trackId: string,
): JukeboxFileEntry | undefined {
  if (!isValidJukeboxCollectionName(collection) || !TRACK_ID_PATTERN.test(trackId)) {
    return undefined;
  }
  const entry = files.get(`${collection}/${trackId}`);
  if (!entry || entry.collection !== collection || entry.trackId !== trackId) {
    return undefined;
  }
  // Runtime file swaps or in-place overwrites cannot serve modified bytes under a stale immutable ETag.
  try {
    if (realpathSync(entry.filePath) !== entry.filePath) return undefined;
    const info = lstatSync(entry.filePath);
    if (
      info.isFile()
      && info.dev === entry.dev
      && info.ino === entry.ino
      && info.size === entry.size
      && info.mtimeMs === entry.mtimeMs
    ) {
      return entry;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const values = Array.isArray(header) ? header : [header];
  for (const value of values) {
    for (const raw of value.split(',')) {
      const candidate = raw.trim();
      if (candidate === '*' || candidate === etag || candidate === `W/${etag}`) return true;
    }
  }
  return false;
}
