import type { PluginKvStore, PluginRequestContext, ServerPluginModule } from '@impartation/shared';

type Track = { id: string; title: string; file: string };
type JukeboxState = { trackId: string | null; playing: boolean; loop: boolean; updatedBy: string; updatedAt: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTracks(value: unknown): Track[] {
  if (!Array.isArray(value)) return [];
  const tracks = new Map<string, Track>();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const { id, title, file } = entry;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || tracks.has(id)) continue;
    if (typeof title !== 'string' || !title.trim()) continue;
    if (typeof file !== 'string' || /[\\:%?#\x00-\x1f\x7f]/.test(file) ||
        file.split('/').some(part => !part.trim() || part === '.' || part === '..') ||
        !/\.(mp3|ogg|wav|m4a|webm)$/i.test(file)) continue;
    tracks.set(id, { id, title: title.trim(), file });
  }
  return [...tracks.values()];
}

export default {
  validateZone(zone) {
    const radius = zone.properties.radiusTiles;
    if (radius !== undefined && (typeof radius !== 'number' || !Number.isFinite(radius) || radius < 0 || radius > 64)) {
      throw new Error(`Jukebox zone "${zone.id}": radiusTiles must be a finite number between 0 and 64`);
    }
  },
  create(init) {
    const tracks = readTracks(init.config.tracks);
    const trackIds = new Set(tracks.map(track => track.id));

    function readState(kv: PluginKvStore, resourceId: string) {
      const stored = kv.get(resourceId, 'state');
      const value = isRecord(stored?.value) ? stored.value : {};
      const trackId = typeof value.trackId === 'string' && trackIds.has(value.trackId) ? value.trackId : null;
      const state: JukeboxState = {
        trackId: trackId ?? tracks[0]?.id ?? null,
        playing: trackId !== null && value.playing === true,
        loop: value.loop === true,
        updatedBy: typeof value.updatedBy === 'string' ? value.updatedBy : '',
        updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
      };
      return { state, revision: stored?.revision ?? 0 };
    }

    function snapshot(ctx: PluginRequestContext) {
      const { revision, state } = readState(ctx.kv, ctx.resourceId);
      return { revision, data: { tracks, state } };
    }

    return {
      onOpen: snapshot,
      onResync: snapshot,
      onMapState(ctx) {
        return {
          tracks,
          zones: ctx.zones.map(zone => ({
            zoneId: zone.id, resourceId: zone.resourceId, state: readState(ctx.kv, zone.resourceId).state,
          })),
        };
      },
      onCommand(ctx, command, payload) {
        const { state } = readState(ctx.kv, ctx.resourceId);
        switch (command) {
          case 'selectTrack': {
            const trackId = isRecord(payload) ? payload.trackId : undefined;
            if (typeof trackId !== 'string' || !trackIds.has(trackId)) {
              return { ok: false, code: 'UNKNOWN_TRACK', message: '未找到这首曲目' };
            }
            state.trackId = trackId;
            state.playing = true;
            break;
          }
          case 'play':
            if (state.trackId === null) return { ok: false, code: 'NO_TRACKS', message: '还没有配置可播放的曲目' };
            state.playing = true;
            break;
          case 'pause':
            state.playing = false;
            break;
          case 'toggleLoop':
            state.loop = !state.loop;
            break;
          default:
            return { ok: false, code: 'UNSUPPORTED_COMMAND', message: '点唱机不支持此操作' };
        }

        state.updatedBy = ctx.actor.name;
        state.updatedAt = Date.now();
        const { revision } = ctx.kv.set(ctx.resourceId, 'state', state);
        const data = { state };
        ctx.broadcast('jukebox:state', data, revision);
        ctx.broadcastMap?.('jukebox:state', data, revision);
        return { ok: true, revision, data };
      },
    };
  },
} satisfies ServerPluginModule;
