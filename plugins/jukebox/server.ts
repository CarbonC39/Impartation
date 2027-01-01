import { randomInt, randomUUID } from 'node:crypto';
import type {
  PluginRequestContext,
  PluginTimerHandle,
  ServerPluginInitContext,
  ServerPluginModule,
  Zone,
} from '@impartation/shared';

export interface JukeboxTrack {
  id: string;
  title: string;
  url: string;
  durationMs: number;
}

export interface JukeboxCatalogItem {
  id: string;
  title: string;
  durationMs: number;
}

export interface JukeboxCatalogPage {
  offset: number;
  limit: number;
  total: number;
  hasMore: boolean;
  items: JukeboxCatalogItem[];
}

export type JukeboxPlayMode = 'shuffle' | 'loop';
export type JukeboxTrackSource = 'manual' | 'auto' | 'none';

export interface JukeboxPlaybackState {
  collection: string;
  trackCount: number;
  playing: boolean;
  mode: JukeboxPlayMode;
  loop: boolean;
  track: JukeboxTrack | null;
  playbackId: string | null;
  startedAt: number;
  requestedBy: string;
  source: JukeboxTrackSource;
  updatedAt: number;
}

type PublishResourceFn = (resourceId: string, event: string, payload: unknown) => number;

type ServerInitWithPublish = ServerPluginInitContext & {
  publishResource?: PublishResourceFn;
};

interface ResourceRuntime {
  readonly resourceId: string;
  readonly collection: string;
  revision: number;
  playing: boolean;
  mode: JukeboxPlayMode;
  trackId: string | null;
  playbackId: string | null;
  startedAt: number;
  requestedBy: string;
  source: JukeboxTrackSource;
  updatedAt: number;
  shuffleOrder: string[];
  shuffleIndex: number;
}

const DEFAULT_COLLECTION = 'default';
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const MAX_PAGE_BYTES = 32_768;
const MAX_COLLECTION_NAME_LENGTH = 64;
const MAX_CATCHUP_ROUNDS = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fieldError(field: string, message: string): Error & { field: string } {
  const error = new Error(message) as Error & { field: string };
  error.field = field;
  return error;
}

function validateCollectionName(raw: unknown, contextLabel: string): string {
  if (raw === undefined) return DEFAULT_COLLECTION;
  if (typeof raw !== 'string') {
    throw fieldError('collection', `${contextLabel}: collection must be a string`);
  }
  const trimmed = raw.trim();
  if (
    !trimmed
    || trimmed !== raw
    || trimmed.length > MAX_COLLECTION_NAME_LENGTH
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.startsWith('.')
    || /[/\\:?#%*"<>|\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw fieldError('collection', `${contextLabel}: collection must be a single valid directory name`);
  }
  return trimmed;
}

function readZoneCollection(zone: Readonly<Zone>): string {
  const raw = zone.properties.collection;
  if (raw === undefined) return DEFAULT_COLLECTION;
  try {
    return validateCollectionName(raw, `Jukebox zone "${zone.id}"`);
  } catch {
    return DEFAULT_COLLECTION;
  }
}

function normalizeTrackList(raw: unknown): JukeboxTrack[] {
  if (!Array.isArray(raw)) return [];
  const tracks: JukeboxTrack[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const { id, title, url, durationMs } = entry;
    if (typeof id !== 'string') continue;
    const normalizedId = id.trim();
    if (!normalizedId || normalizedId.length > 128 || seen.has(normalizedId)) continue;
    if (typeof title !== 'string' || !title.trim()) continue;
    if (typeof url !== 'string') continue;
    const normalizedUrl = url.trim();
    if (
      !normalizedUrl
      || /[\x00-\x1f\x7f]/.test(normalizedUrl)
      || /^(?:javascript|data|vbscript):/i.test(normalizedUrl)
    ) {
      continue;
    }
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) continue;
    seen.add(normalizedId);
    tracks.push({
      id: normalizedId,
      title: title.trim(),
      url: normalizedUrl,
      durationMs: Math.max(1, Math.round(durationMs)),
    });
  }
  return tracks;
}

function normalizeCollections(raw: unknown): Record<string, JukeboxTrack[]> {
  if (!isRecord(raw)) return {};
  const result: Record<string, JukeboxTrack[]> = {};
  for (const [name, list] of Object.entries(raw)) {
    let validName: string;
    try {
      validName = validateCollectionName(name, `Jukebox collection "${name}"`);
    } catch {
      continue;
    }
    result[validName] = normalizeTrackList(list);
  }
  return result;
}

function buildShuffleRound(trackIds: readonly string[], avoidFirstId?: string): string[] {
  const order = [...trackIds];
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    const tmp = order[i]!;
    order[i] = order[j]!;
    order[j] = tmp;
  }
  if (order.length > 1 && avoidFirstId && order[0] === avoidFirstId) {
    const swapIndex = 1 + randomInt(order.length - 1);
    const tmp = order[0]!;
    order[0] = order[swapIndex]!;
    order[swapIndex] = tmp;
  }
  return order;
}

function sliceTrackPage(tracks: readonly JukeboxTrack[], requestedOffset: number, requestedLimit: number): JukeboxCatalogPage {
  const total = tracks.length;
  const limit = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(requestedLimit)));
  const offset = Math.max(0, Math.min(total, Math.floor(requestedOffset)));
  const items: JukeboxCatalogItem[] = [];
  let approxBytes = 64;

  for (let index = offset; index < total && items.length < limit; index += 1) {
    const track = tracks[index]!;
    const item: JukeboxCatalogItem = {
      id: track.id,
      title: track.title,
      durationMs: track.durationMs,
    };
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2;
    if (items.length > 0 && approxBytes + itemBytes > MAX_PAGE_BYTES) {
      break;
    }
    items.push(item);
    approxBytes += itemBytes;
  }

  return {
    offset,
    limit,
    total,
    hasMore: offset + items.length < total,
    items,
  };
}

function parsePageRequest(payload: unknown): { offset: number; limit: number } | undefined {
  if (payload === undefined) return { offset: 0, limit: DEFAULT_PAGE_SIZE };
  if (!isRecord(payload)) return undefined;
  const rawOffset = payload.offset === undefined ? 0 : payload.offset;
  const rawLimit = payload.limit === undefined ? DEFAULT_PAGE_SIZE : payload.limit;
  if (typeof rawOffset !== 'number' || !Number.isInteger(rawOffset) || rawOffset < 0) return undefined;
  if (typeof rawLimit !== 'number' || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_PAGE_SIZE) {
    return undefined;
  }
  return { offset: rawOffset, limit: rawLimit };
}

function getPublishResource(init: ServerPluginInitContext): PublishResourceFn | undefined {
  const candidate = (init as ServerInitWithPublish).publishResource;
  return typeof candidate === 'function' ? candidate.bind(init) : undefined;
}

export default {
  validateZone(zone) {
    const radius = zone.properties.radiusTiles;
    if (radius !== undefined && (typeof radius !== 'number' || !Number.isFinite(radius) || radius < 0 || radius > 64)) {
      throw new Error(`Jukebox zone "${zone.id}": radiusTiles must be a finite number between 0 and 64`);
    }
    validateCollectionName(zone.properties.collection, `Jukebox zone "${zone.id}"`);
  },

  prepare(input) {
    const collections = normalizeCollections(input.config.collections);
    const resourceCollections = new Map<string, { collection: string; location: string }>();
    for (const ref of input.references) {
      const collection = validateCollectionName(
        ref.zone.properties.collection,
        `Jukebox zone "${ref.mapId}/${ref.zone.id}"`,
      );
      const key = `${ref.spaceId}\0${ref.zone.resourceId}`;
      const existing = resourceCollections.get(key);
      const location = `${ref.mapId}/${ref.zone.id}`;
      if (existing && existing.collection !== collection) {
        throw fieldError(
          'collection',
          `Jukebox resource "${ref.zone.resourceId}" in Space "${ref.spaceId}" has conflicting collections "${existing.collection}" (${existing.location}) and "${collection}" (${location})`,
        );
      }
      resourceCollections.set(key, { collection, location });
    }
    return { collections };
  },

  create(init) {
    const collections = normalizeCollections(init.config.collections);
    const trackMaps = new Map<string, Map<string, JukeboxTrack>>();
    for (const [name, list] of Object.entries(collections)) {
      trackMaps.set(name, new Map(list.map(track => [track.id, track])));
    }

    const publishResource = getPublishResource(init);
    const resources = new Map<string, ResourceRuntime>();
    const scheduledDeadlines = new Map<string, number>();
    let activeTimer: PluginTimerHandle | null = null;
    let disposed = false;

    const getTracks = (collection: string): readonly JukeboxTrack[] => collections[collection] ?? [];
    const getTrack = (collection: string, trackId: string | null): JukeboxTrack | null => {
      if (!trackId) return null;
      return trackMaps.get(collection)?.get(trackId) ?? null;
    };

    const ensureResource = (resourceId: string, collection: string): ResourceRuntime => {
      const existing = resources.get(resourceId);
      if (existing) return existing;
      const runtime: ResourceRuntime = {
        resourceId,
        collection,
        revision: 0,
        playing: false,
        mode: 'shuffle',
        trackId: null,
        playbackId: null,
        startedAt: 0,
        requestedBy: '',
        source: 'none',
        updatedAt: 0,
        shuffleOrder: [],
        shuffleIndex: -1,
      };
      resources.set(resourceId, runtime);
      return runtime;
    };

    const toPublicState = (resource: ResourceRuntime): JukeboxPlaybackState => {
      const tracks = getTracks(resource.collection);
      const track = resource.playing ? getTrack(resource.collection, resource.trackId) : null;
      const playing = Boolean(resource.playing && track);
      const effectiveLoop = resource.mode === 'loop' || tracks.length <= 1;
      return {
        collection: resource.collection,
        trackCount: tracks.length,
        playing,
        mode: resource.mode,
        loop: effectiveLoop,
        track: playing ? track : null,
        playbackId: playing ? resource.playbackId : null,
        startedAt: playing ? resource.startedAt : 0,
        requestedBy: playing ? resource.requestedBy : '',
        source: playing ? resource.source : 'none',
        updatedAt: resource.updatedAt,
      };
    };

    const clearActiveTimer = () => {
      if (activeTimer) {
        activeTimer.clear();
        activeTimer = null;
      }
    };

    const nextShuffleTrack = (resource: ResourceRuntime, tracks: readonly JukeboxTrack[]): JukeboxTrack => {
      const trackIds = tracks.map(track => track.id);
      const validIds = new Set(trackIds);
      const orderValid = resource.shuffleOrder.length === trackIds.length
        && resource.shuffleOrder.every(id => validIds.has(id));

      if (!orderValid || resource.shuffleIndex + 1 >= resource.shuffleOrder.length) {
        resource.shuffleOrder = buildShuffleRound(trackIds, resource.trackId ?? undefined);
        resource.shuffleIndex = 0;
      } else {
        resource.shuffleIndex += 1;
      }

      const nextId = resource.shuffleOrder[resource.shuffleIndex] ?? tracks[0]!.id;
      return getTrack(resource.collection, nextId) ?? tracks[0]!;
    };

    const resetShuffleFromTrack = (resource: ResourceRuntime, tracks: readonly JukeboxTrack[], trackId: string) => {
      if (tracks.length <= 1) {
        resource.shuffleOrder = tracks.map(track => track.id);
        resource.shuffleIndex = tracks.length > 0 ? 0 : -1;
        return;
      }
      const others = tracks.filter(track => track.id !== trackId).map(track => track.id);
      resource.shuffleOrder = [trackId, ...buildShuffleRound(others)];
      resource.shuffleIndex = 0;
    };

    const syncResourceSchedule = (resource: ResourceRuntime) => {
      const tracks = getTracks(resource.collection);
      const track = resource.playing ? getTrack(resource.collection, resource.trackId) : null;
      if (!resource.playing || !track || resource.mode !== 'shuffle' || tracks.length <= 1) {
        scheduledDeadlines.delete(resource.resourceId);
        return;
      }
      scheduledDeadlines.set(resource.resourceId, resource.startedAt + track.durationMs);
    };

    const rescheduleTimer = () => {
      clearActiveTimer();
      if (disposed || init.signal.aborted || scheduledDeadlines.size === 0) return;
      let earliest = Infinity;
      for (const dueAt of scheduledDeadlines.values()) {
        if (dueAt < earliest) earliest = dueAt;
      }
      if (!Number.isFinite(earliest)) return;
      const delay = Math.max(0, earliest - Date.now());
      activeTimer = init.setTimeout(() => {
        activeTimer = null;
        flushExpired();
      }, delay);
    };

    const advanceResourceIfExpired = (resource: ResourceRuntime, now: number): boolean => {
      if (!resource.playing || resource.mode !== 'shuffle') return false;
      const tracks = getTracks(resource.collection);
      if (tracks.length <= 1) {
        scheduledDeadlines.delete(resource.resourceId);
        return false;
      }
      let currentTrack = getTrack(resource.collection, resource.trackId);
      if (!currentTrack) {
        resource.playing = false;
        resource.trackId = null;
        resource.playbackId = null;
        resource.startedAt = 0;
        resource.requestedBy = '';
        resource.source = 'none';
        resource.updatedAt = now;
        scheduledDeadlines.delete(resource.resourceId);
        return true;
      }

      if (now < resource.startedAt + currentTrack.durationMs) {
        syncResourceSchedule(resource);
        return false;
      }

      const totalCollectionMs = tracks.reduce((sum, item) => sum + item.durationMs, 0);
      const maxAdvanceSteps = Math.max(tracks.length * MAX_CATCHUP_ROUNDS, 100);
      if (totalCollectionMs > 0 && now - resource.startedAt > totalCollectionMs * MAX_CATCHUP_ROUNDS) {
        const skipped = Math.floor((now - resource.startedAt) / totalCollectionMs) - 1;
        resource.startedAt += skipped * totalCollectionMs;
      }

      let steps = 0;
      let advanced = false;
      while (now >= resource.startedAt + currentTrack.durationMs && steps < maxAdvanceSteps) {
        const nextStart = resource.startedAt + currentTrack.durationMs;
        currentTrack = nextShuffleTrack(resource, tracks);
        resource.trackId = currentTrack.id;
        resource.playbackId = randomUUID();
        resource.startedAt = nextStart;
        resource.requestedBy = '';
        resource.source = 'auto';
        resource.updatedAt = now;
        advanced = true;
        steps += 1;
      }

      if (now >= resource.startedAt + currentTrack.durationMs) {
        resource.startedAt = now;
      }

      syncResourceSchedule(resource);
      return advanced;
    };

    const publishState = (resource: ResourceRuntime, ctx?: PluginRequestContext): number => {
      const data = { state: toPublicState(resource) };
      if (publishResource) {
        const revision = publishResource(resource.resourceId, 'jukebox:state', data);
        resource.revision = revision;
        return revision;
      }
      if (ctx) {
        const revision = ctx.nextRevision(resource.resourceId);
        resource.revision = revision;
        ctx.broadcast('jukebox:state', data, revision);
        ctx.broadcastMap?.('jukebox:state', data, revision);
        return revision;
      }
      resource.revision += 1;
      return resource.revision;
    };

    const flushExpired = () => {
      if (disposed || init.signal.aborted) return;
      const now = Date.now();
      for (const [resourceId, dueAt] of [...scheduledDeadlines.entries()]) {
        if (dueAt > now) continue;
        const resource = resources.get(resourceId);
        if (!resource) {
          scheduledDeadlines.delete(resourceId);
          continue;
        }
        if (advanceResourceIfExpired(resource, now)) {
          publishState(resource);
        }
      }
      rescheduleTimer();
    };

    const catchUpBeforeRead = (resource: ResourceRuntime, ctx?: PluginRequestContext) => {
      const now = Date.now();
      if (advanceResourceIfExpired(resource, now)) {
        publishState(resource, ctx);
        rescheduleTimer();
      }
    };

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      init.signal.removeEventListener('abort', cleanup);
      clearActiveTimer();
      scheduledDeadlines.clear();
      resources.clear();
    };

    if (init.signal.aborted) {
      cleanup();
    } else {
      init.signal.addEventListener('abort', cleanup, { once: true });
    }

    const openSnapshot = (ctx: PluginRequestContext) => {
      const collection = readZoneCollection(ctx.zone);
      const resource = ensureResource(ctx.resourceId, collection);
      catchUpBeforeRead(resource, ctx);
      const tracks = getTracks(resource.collection);
      return {
        revision: resource.revision,
        data: {
          state: toPublicState(resource),
          page: sliceTrackPage(tracks, 0, DEFAULT_PAGE_SIZE),
        },
      };
    };

    return {
      onOpen: openSnapshot,
      onResync: openSnapshot,

      onMapState(ctx) {
        return {
          zones: ctx.zones.map(zone => {
            const collection = readZoneCollection(zone);
            const resource = ensureResource(zone.resourceId, collection);
            catchUpBeforeRead(resource);
            return {
              zoneId: zone.id,
              resourceId: zone.resourceId,
              revision: resource.revision,
              state: toPublicState(resource),
            };
          }),
        };
      },

      onCommand(ctx, command, payload) {
        const collection = readZoneCollection(ctx.zone);
        const resource = ensureResource(ctx.resourceId, collection);
        const tracks = getTracks(resource.collection);
        catchUpBeforeRead(resource, ctx);
        const now = Date.now();

        switch (command) {
          case 'listTracks': {
            const parsed = parsePageRequest(payload);
            if (!parsed) {
              return { ok: false, code: 'INVALID_PAYLOAD', message: '分页参数无效' };
            }
            return {
              ok: true,
              revision: resource.revision,
              data: {
                page: sliceTrackPage(tracks, parsed.offset, parsed.limit),
              },
            };
          }

          case 'selectTrack': {
            if (tracks.length === 0) {
              return { ok: false, code: 'NO_TRACKS', message: '曲库里还没有可播放的音乐' };
            }
            const trackId = isRecord(payload) ? payload.trackId : undefined;
            if (typeof trackId !== 'string' || !getTrack(resource.collection, trackId)) {
              return { ok: false, code: 'UNKNOWN_TRACK', message: '未找到这首曲目' };
            }
            if (resource.playing && resource.trackId === trackId) {
              return { ok: false, code: 'ALREADY_PLAYING', message: '这首歌正在播放中' };
            }
            resource.trackId = trackId;
            resource.playing = true;
            resource.playbackId = randomUUID();
            resource.startedAt = now;
            resource.requestedBy = ctx.actor.name;
            resource.source = 'manual';
            resource.updatedAt = now;
            resetShuffleFromTrack(resource, tracks, trackId);
            break;
          }

          case 'play': {
            if (tracks.length === 0) {
              return { ok: false, code: 'NO_TRACKS', message: '曲库里还没有可播放的音乐' };
            }
            if (resource.playing && getTrack(resource.collection, resource.trackId)) {
              return { ok: true, revision: resource.revision, data: { state: toPublicState(resource) } };
            }
            const chosen = resource.mode === 'shuffle' && tracks.length > 1
              ? nextShuffleTrack(resource, tracks)
              : tracks[0]!;
            resource.trackId = chosen.id;
            resource.playing = true;
            resource.playbackId = randomUUID();
            resource.startedAt = now;
            resource.requestedBy = ctx.actor.name;
            resource.source = 'manual';
            resource.updatedAt = now;
            if (resource.mode !== 'shuffle' || tracks.length <= 1) {
              resetShuffleFromTrack(resource, tracks, chosen.id);
            }
            break;
          }

          case 'stop': {
            if (!resource.playing) {
              return { ok: true, revision: resource.revision, data: { state: toPublicState(resource) } };
            }
            resource.playing = false;
            resource.trackId = null;
            resource.playbackId = null;
            resource.startedAt = 0;
            resource.requestedBy = '';
            resource.source = 'none';
            resource.updatedAt = now;
            break;
          }

          case 'next': {
            if (tracks.length === 0) {
              return { ok: false, code: 'NO_TRACKS', message: '曲库里还没有可播放的音乐' };
            }
            if (tracks.length <= 1) {
              return { ok: false, code: 'SINGLE_TRACK', message: '曲库只有一首曲目，无法切换下一首' };
            }
            let chosen: JukeboxTrack;
            if (resource.mode === 'shuffle') {
              chosen = nextShuffleTrack(resource, tracks);
            } else {
              const currentIndex = resource.trackId
                ? tracks.findIndex(track => track.id === resource.trackId)
                : -1;
              chosen = tracks[(currentIndex + 1) % tracks.length]!;
              resetShuffleFromTrack(resource, tracks, chosen.id);
            }
            resource.trackId = chosen.id;
            resource.playing = true;
            resource.playbackId = randomUUID();
            resource.startedAt = now;
            resource.requestedBy = ctx.actor.name;
            resource.source = 'manual';
            resource.updatedAt = now;
            break;
          }

          case 'setMode': {
            const nextMode = isRecord(payload) ? payload.mode : undefined;
            if (nextMode !== 'shuffle' && nextMode !== 'loop') {
              return { ok: false, code: 'INVALID_MODE', message: '不支持的播放模式' };
            }
            if (resource.mode === nextMode) {
              return { ok: true, revision: resource.revision, data: { state: toPublicState(resource) } };
            }
            resource.mode = nextMode;
            resource.updatedAt = now;
            if (resource.playing) {
              const currentTrack = getTrack(resource.collection, resource.trackId);
              if (currentTrack && nextMode === 'shuffle' && tracks.length > 1) {
                const elapsed = ((now - resource.startedAt) % currentTrack.durationMs + currentTrack.durationMs)
                  % currentTrack.durationMs;
                resource.startedAt = now - elapsed;
                if (resource.shuffleOrder[resource.shuffleIndex] !== currentTrack.id) {
                  resetShuffleFromTrack(resource, tracks, currentTrack.id);
                }
              }
            }
            break;
          }

          default:
            return { ok: false, code: 'UNSUPPORTED_COMMAND', message: '点唱机不支持此操作' };
        }

        syncResourceSchedule(resource);
        rescheduleTimer();
        const revision = publishState(resource, ctx);
        return { ok: true, revision, data: { state: toPublicState(resource) } };
      },

      dispose: cleanup,
    };
  },
} satisfies ServerPluginModule;
