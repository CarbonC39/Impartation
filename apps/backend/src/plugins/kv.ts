import type Database from 'better-sqlite3';
import type { PluginKvEntry, PluginKvStore } from '@impartation/shared';

export interface PluginKvQuotas {
  maxKeyLength: number;
  maxResourceIdLength: number;
  maxValueBytes: number;
  maxKeysPerResource: number;
  maxBytesPerResource: number;
  maxBytesPerPluginSpace: number;
}

export const DEFAULT_PLUGIN_KV_QUOTAS: Readonly<PluginKvQuotas> = Object.freeze({
  maxKeyLength: 128,
  maxResourceIdLength: 128,
  maxValueBytes: 16 * 1024,
  maxKeysPerResource: 64,
  maxBytesPerResource: 128 * 1024,
  maxBytesPerPluginSpace: 1024 * 1024,
});

export type PluginKvErrorCode = 'INVALID_KEY' | 'INVALID_VALUE' | 'QUOTA_EXCEEDED' | 'STALE_WRITE' | 'READ_ONLY';

export class PluginKvError extends Error {
  constructor(readonly code: PluginKvErrorCode, message: string = code) {
    super(message);
    this.name = 'PluginKvError';
  }
}

type PluginScope = { spaceId: string; pluginId: string };
type ResourceScope = PluginScope & { resourceId: string };
type EntryScope = ResourceScope & { key: string };
type EntryMetadata = Pick<PluginKvEntry, 'revision' | 'updatedAt'>;
type StoredEntry = EntryMetadata & { key: string; valueJson: string };
type WriteLimits = Pick<PluginKvQuotas, 'maxKeysPerResource' | 'maxBytesPerResource' | 'maxBytesPerPluginSpace'>;
type EntryWrite = EntryScope & WriteLimits & { valueJson: string; valueBytes: number; updatedAt: number };

function identifier(value: string, label: string, limit: number): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || trimmed.length > limit) {
    throw new PluginKvError('INVALID_KEY', `${label} must have 1 to ${limit} characters after trimming`);
  }
  return trimmed;
}

function serializeValue(value: unknown): string {
  try {
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
      if (typeof item === 'number' && Number.isFinite(item)) return item;
      if (typeof item === 'object') {
        const prototype: unknown = Object.getPrototypeOf(item);
        if (Array.isArray(item) || prototype === Object.prototype || prototype === null) return item;
      }
      throw new PluginKvError('INVALID_VALUE', 'Plugin KV values must be JSON data');
    });
    if (json !== undefined) return json;
  } catch (error) {
    if (error instanceof PluginKvError) throw error;
  }
  throw new PluginKvError('INVALID_VALUE', 'Plugin KV value could not be serialized as JSON');
}

function readEntry<T>(row: StoredEntry): PluginKvEntry<T> {
  const { valueJson, ...entry } = row;
  return { ...entry, value: JSON.parse(valueJson) as T };
}

export function createPluginKvStore(
  database: Database.Database,
  options: PluginScope & {
    beforeRead?: (resourceId: string) => void;
    beforeWrite?: (resourceId: string) => void;
    quotas?: Partial<PluginKvQuotas>;
  },
): PluginKvStore {
  const { spaceId, pluginId } = options;
  const {
    maxKeyLength = DEFAULT_PLUGIN_KV_QUOTAS.maxKeyLength,
    maxResourceIdLength = DEFAULT_PLUGIN_KV_QUOTAS.maxResourceIdLength,
    maxValueBytes = DEFAULT_PLUGIN_KV_QUOTAS.maxValueBytes,
    maxKeysPerResource = DEFAULT_PLUGIN_KV_QUOTAS.maxKeysPerResource,
    maxBytesPerResource = DEFAULT_PLUGIN_KV_QUOTAS.maxBytesPerResource,
    maxBytesPerPluginSpace = DEFAULT_PLUGIN_KV_QUOTAS.maxBytesPerPluginSpace,
  } = options.quotas ?? {};
  const selectEntry = database.prepare<EntryScope, StoredEntry>(`
    SELECT key, value_json AS valueJson, revision, updated_at AS updatedAt FROM plugin_kv
    WHERE space_id = @spaceId AND plugin_id = @pluginId AND resource_id = @resourceId AND key = @key
  `);
  const selectResource = database.prepare<ResourceScope, StoredEntry>(`
    SELECT key, value_json AS valueJson, revision, updated_at AS updatedAt FROM plugin_kv
    WHERE space_id = @spaceId AND plugin_id = @pluginId AND resource_id = @resourceId ORDER BY key
  `);
  const deleteEntry = database.prepare<EntryScope>(`
    DELETE FROM plugin_kv WHERE space_id = @spaceId AND plugin_id = @pluginId AND resource_id = @resourceId AND key = @key
  `);

  // Exclude the replaced entry from all three totals. Check usage in the upsert
  // itself so the totals reflect the database after the write guard has run.
  const upsert = database.prepare<EntryWrite, EntryMetadata>(`
    WITH usage AS (
      SELECT count(*) FILTER (WHERE resource_id = @resourceId) AS resourceKeys,
        coalesce(sum(length(CAST(value_json AS BLOB))) FILTER (WHERE resource_id = @resourceId), 0) AS resourceBytes,
        coalesce(sum(length(CAST(value_json AS BLOB))), 0) AS pluginBytes
      FROM plugin_kv
      WHERE space_id = @spaceId AND plugin_id = @pluginId
        AND NOT (resource_id = @resourceId AND key = @key)
    )
    INSERT INTO plugin_kv (space_id, plugin_id, resource_id, key, value_json, updated_at)
    SELECT @spaceId, @pluginId, @resourceId, @key, @valueJson, @updatedAt FROM usage
    WHERE resourceKeys < @maxKeysPerResource
      AND resourceBytes + @valueBytes <= @maxBytesPerResource
      AND pluginBytes + @valueBytes <= @maxBytesPerPluginSpace
    ON CONFLICT (space_id, plugin_id, resource_id, key) DO UPDATE SET
      value_json = excluded.value_json, revision = plugin_kv.revision + 1, updated_at = excluded.updated_at
    RETURNING revision, updated_at AS updatedAt
  `);
  const write = database.transaction((scope: EntryScope, valueJson: string, valueBytes: number) => {
    options.beforeWrite?.(scope.resourceId);
    const entry = upsert.get({
      ...scope, valueJson, valueBytes, updatedAt: Date.now(),
      maxKeysPerResource, maxBytesPerResource, maxBytesPerPluginSpace,
    });
    if (!entry) throw new PluginKvError('QUOTA_EXCEEDED', 'Plugin KV storage quota exceeded');
    return entry;
  });
  const remove = database.transaction((scope: EntryScope) => {
    options.beforeWrite?.(scope.resourceId);
    return deleteEntry.run(scope).changes > 0;
  });

  const resourceScope = (resourceId: string): ResourceScope => ({
    spaceId, pluginId, resourceId: identifier(resourceId, 'Resource ID', maxResourceIdLength),
  });
  const entryScope = (resourceId: string, key: string): EntryScope => ({
    ...resourceScope(resourceId), key: identifier(key, 'Key', maxKeyLength),
  });

  return {
    get<T = unknown>(resourceId: string, key: string) {
      const scope = entryScope(resourceId, key);
      options.beforeRead?.(scope.resourceId);
      const row = selectEntry.get(scope);
      return row && readEntry<T>(row);
    },
    set(resourceId, key, value) {
      const scope = entryScope(resourceId, key);
      const valueJson = serializeValue(value);
      const valueBytes = Buffer.byteLength(valueJson, 'utf8');
      if (valueBytes > maxValueBytes) {
        throw new PluginKvError('QUOTA_EXCEEDED', `Plugin KV value exceeds ${maxValueBytes} UTF-8 bytes`);
      }
      return write.immediate(scope, valueJson, valueBytes);
    },
    delete(resourceId, key) {
      return remove.immediate(entryScope(resourceId, key));
    },
    list(resourceId) {
      const scope = resourceScope(resourceId);
      options.beforeRead?.(scope.resourceId);
      return selectResource.all(scope).map(row => readEntry(row));
    },
  };
}
