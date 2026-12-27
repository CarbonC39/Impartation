import { realpathSync, statSync, type Stats } from 'node:fs';
import { extname, isAbsolute, resolve, sep } from 'node:path';

export const DEFAULT_MAX_ASSET_BYTES = 20 * 1024 * 1024;
export const WORLD_AUDIO_EXTENSIONS = ['.mp3', '.ogg', '.wav', '.m4a', '.webm'] as const;

export const WORLD_IMAGE_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
] as const;

export const WORLD_TILED_DATA_EXTENSIONS = [
  '.tmj',
  '.tsj',
  '.tj',
  '.json',
  '.tiled-project',
] as const;

export interface SafeWorldPathOptions {
  kind: string;
  allowedExtensions?: readonly string[];
  maxBytes?: number;
}

export function isStrictlyInsideRoot(realRoot: string, targetPath: string): boolean {
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  return targetPath !== realRoot && targetPath.startsWith(prefix);
}

/** Verify that a world root directory exists, is a directory, and return its canonical real path. */
export function resolveWorldRoot(rootDir: string): string {
  if (!rootDir.trim()) {
    throw new Error('World root directory must not be empty');
  }
  if (rootDir.includes('\0')) {
    throw new Error('World root directory must not contain NUL bytes');
  }

  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(rootDir));
  } catch (error) {
    throw new Error(
      `Unable to resolve world root "${rootDir}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let stat: Stats;
  try {
    stat = statSync(realRoot);
  } catch (error) {
    throw new Error(
      `Unable to stat world root "${rootDir}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!stat.isDirectory()) {
    throw new Error(`World root "${rootDir}" must be a directory`);
  }

  return realRoot;
}

function verifyWorldFile(
  realRoot: string,
  candidate: string,
  options: SafeWorldPathOptions,
  displayReference: string,
): string {
  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch (error) {
    throw new Error(
      `Unable to read ${options.kind} "${displayReference}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!isStrictlyInsideRoot(realRoot, realTarget)) {
    throw new Error(`${options.kind} "${displayReference}" resolves outside world root`);
  }

  let stat: Stats;
  try {
    stat = statSync(realTarget);
  } catch (error) {
    throw new Error(
      `Unable to stat ${options.kind} "${displayReference}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!stat.isFile()) {
    throw new Error(`${options.kind} "${displayReference}" must be a regular file`);
  }

  if (options.allowedExtensions !== undefined) {
    const allowed = new Set(options.allowedExtensions.map(extension => extension.toLowerCase()));
    const candidateExt = extname(candidate).toLowerCase();
    const realExt = extname(realTarget).toLowerCase();
    if (!allowed.has(candidateExt) || !allowed.has(realExt)) {
      const rejectedExt = !allowed.has(candidateExt) ? candidateExt : realExt;
      throw new Error(
        `${options.kind} "${displayReference}" has disallowed file extension "${rejectedExt || '(none)'}"`,
      );
    }
  }

  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ASSET_BYTES;
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new Error(`Invalid maxBytes limit for ${options.kind}: ${String(maxBytes)}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(
      `${options.kind} "${displayReference}" exceeds maximum allowed size (${stat.size} > ${maxBytes} bytes)`,
    );
  }

  return realTarget;
}

/** Verify an existing filesystem path (such as a registry or project file) is strictly confined within worldRoot. */
export function assertSafeWorldFile(
  worldRoot: string,
  filePath: string,
  options: SafeWorldPathOptions,
): string {
  if (!filePath.trim()) {
    throw new Error(`${options.kind} path must not be empty`);
  }
  if (filePath.includes('\0')) {
    throw new Error(`${options.kind} path "${filePath}" must not contain NUL bytes`);
  }

  const realRoot = resolveWorldRoot(worldRoot);
  return verifyWorldFile(realRoot, resolve(filePath), options, filePath);
}

/** Resolve a relative world reference strictly inside worldRoot, rejecting traversal, symlinks outside root, non-files, disallowed extensions, and oversized files. */
export function resolveSafeWorldPath(
  worldRoot: string,
  baseDir: string,
  reference: string,
  options: SafeWorldPathOptions,
): string {
  if (!reference.trim()) {
    throw new Error(`${options.kind} path must not be empty`);
  }
  if (reference.includes('\0')) {
    throw new Error(`${options.kind} path "${reference}" must not contain NUL bytes`);
  }
  if (isAbsolute(reference)) {
    throw new Error(`${options.kind} path "${reference}" must be relative to the world root`);
  }
  if (!baseDir.trim() || baseDir.includes('\0')) {
    throw new Error(`Invalid base directory for ${options.kind}`);
  }

  const realRoot = resolveWorldRoot(worldRoot);
  let realBase: string;
  try {
    realBase = realpathSync(resolve(baseDir));
  } catch (error) {
    throw new Error(
      `Unable to resolve base directory for ${options.kind}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (realBase !== realRoot && !isStrictlyInsideRoot(realRoot, realBase)) {
    throw new Error(`Base directory for ${options.kind} resolves outside world root`);
  }

  const candidate = resolve(realBase, reference);
  if (!isStrictlyInsideRoot(realRoot, candidate)) {
    throw new Error(`${options.kind} "${reference}" resolves outside world root`);
  }

  return verifyWorldFile(realRoot, candidate, options, reference);
}
