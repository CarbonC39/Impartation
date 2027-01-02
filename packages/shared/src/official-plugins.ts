export const RANDOM_MODES = ['dice', 'coin', 'integer'] as const;
export type RandomMode = (typeof RANDOM_MODES)[number];

export const RANDOM_DEFAULT_MODE: RandomMode = 'dice';
export const RANDOM_DEFAULT_COUNT = 1;
export const RANDOM_MIN_COUNT = 1;
export const RANDOM_MAX_COUNT = 10;
export const RANDOM_DEFAULT_SIDES = 6;
export const RANDOM_MIN_SIDES = 2;
export const RANDOM_MAX_SIDES = 100;
export const RANDOM_DEFAULT_MIN = 1;
export const RANDOM_DEFAULT_MAX = 100;
export const RANDOM_MIN_INTEGER = -1_000_000;
export const RANDOM_MAX_INTEGER = 1_000_000;

export interface RandomProperties {
  mode: RandomMode;
  count: number;
  sides: number;
  min: number;
  max: number;
}

export const JUKEBOX_DEFAULT_COLLECTION = 'default';
export const JUKEBOX_MAX_COLLECTION_NAME_LENGTH = 64;
const JUKEBOX_INVALID_COLLECTION_CHARS = /[/\\:?#%*"<>|\x00-\x1f\x7f]/;
const JUKEBOX_RESERVED_COLLECTION_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
export const JUKEBOX_DEFAULT_RADIUS_TILES = 10;
export const JUKEBOX_MIN_RADIUS_TILES = 0;
export const JUKEBOX_MAX_RADIUS_TILES = 64;

export interface JukeboxProperties {
  collection: string;
  radiusTiles: number;
}

export function isValidJukeboxCollectionName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return (
    Boolean(trimmed)
    && trimmed === value
    && trimmed.length <= JUKEBOX_MAX_COLLECTION_NAME_LENGTH
    && trimmed !== '.'
    && trimmed !== '..'
    && !trimmed.startsWith('.')
    && !JUKEBOX_RESERVED_COLLECTION_NAMES.has(trimmed)
    && !JUKEBOX_INVALID_COLLECTION_CHARS.test(trimmed)
  );
}

function parseIntProperty(
  properties: Record<string, unknown>,
  name: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const raw = properties[name];
  if (raw === undefined) return defaultValue;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(`Invalid random property "${name}": must be an integer between ${min} and ${max}`);
  }
  return raw;
}

export function parseRandomProperties(properties: Record<string, unknown>): RandomProperties {
  const rawMode = properties.mode;
  let mode: RandomMode = RANDOM_DEFAULT_MODE;
  if (rawMode !== undefined) {
    if (typeof rawMode !== 'string' || !(RANDOM_MODES as readonly string[]).includes(rawMode)) {
      throw new Error(`Invalid random property "mode": must be one of ${RANDOM_MODES.join(', ')}`);
    }
    mode = rawMode as RandomMode;
  }

  const count = parseIntProperty(properties, 'count', RANDOM_DEFAULT_COUNT, RANDOM_MIN_COUNT, RANDOM_MAX_COUNT);
  const sides = parseIntProperty(properties, 'sides', RANDOM_DEFAULT_SIDES, RANDOM_MIN_SIDES, RANDOM_MAX_SIDES);
  const min = parseIntProperty(properties, 'min', RANDOM_DEFAULT_MIN, RANDOM_MIN_INTEGER, RANDOM_MAX_INTEGER);
  const max = parseIntProperty(properties, 'max', RANDOM_DEFAULT_MAX, RANDOM_MIN_INTEGER, RANDOM_MAX_INTEGER);

  if (min > max) {
    throw new Error(`Invalid random property "min"/"max": min (${min}) must be less than or equal to max (${max})`);
  }

  return { mode, count, sides, min, max };
}

export function parseJukeboxProperties(properties: Record<string, unknown>): JukeboxProperties {
  const rawCollection = properties.collection;
  let collection = JUKEBOX_DEFAULT_COLLECTION;
  if (rawCollection !== undefined) {
    if (!isValidJukeboxCollectionName(rawCollection)) {
      throw new Error(
        `Invalid jukebox property "collection": must be a single valid directory name up to ${JUKEBOX_MAX_COLLECTION_NAME_LENGTH} characters`,
      );
    }
    collection = rawCollection;
  }

  const rawRadius = properties.radiusTiles;
  let radiusTiles = JUKEBOX_DEFAULT_RADIUS_TILES;
  if (rawRadius !== undefined) {
    if (
      typeof rawRadius !== 'number' ||
      !Number.isFinite(rawRadius) ||
      rawRadius < JUKEBOX_MIN_RADIUS_TILES ||
      rawRadius > JUKEBOX_MAX_RADIUS_TILES
    ) {
      throw new Error(
        `Invalid jukebox property "radiusTiles": must be a finite number between ${JUKEBOX_MIN_RADIUS_TILES} and ${JUKEBOX_MAX_RADIUS_TILES}`,
      );
    }
    radiusTiles = rawRadius;
  }

  return { collection, radiusTiles };
}

export function validateOfficialPluginZoneProperties(
  pluginId: string,
  properties: Record<string, unknown>,
): void {
  if (pluginId === 'random') {
    parseRandomProperties(properties);
    return;
  }
  if (pluginId === 'jukebox') {
    parseJukeboxProperties(properties);
  }
}
