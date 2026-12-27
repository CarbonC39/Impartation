import {
  areasOverlap,
  type ClientPluginDescriptor,
  type ClientPluginMapContext,
  type ClientPluginPlayerState,
  type PluginEventMessage,
  type PluginRequest,
  type PluginResponse,
  type RegisteredMap,
} from '@impartation/shared';
import type { AudioMixer } from '../../audio/mixer.js';
import type { MusicController } from '../../audio/music.js';
import type { LoadedClientPlugin } from '../../plugins/loader.js';

export interface PluginMapHostRoom {
  readonly connection: { readonly isOpen: boolean };
  onMessage(type: 'plugin:event', callback: (event: PluginEventMessage) => void): () => void;
  request(type: 'plugin:request', payload: PluginRequest): Promise<PluginResponse>;
}

export interface PluginMapHostOptions {
  room: PluginMapHostRoom;
  plugins: readonly LoadedClientPlugin[];
  musicController: MusicController;
  audioMixer: AudioMixer;
}

interface MountedMapPlugin {
  readonly pluginId: string;
  readonly eventListeners: Set<(event: PluginEventMessage) => void>;
  readonly playerListeners: Set<(state: ClientPluginPlayerState) => void>;
  active: boolean;
  cleanup?: () => void;
}

function resolvePluginAssetUrl(descriptor: ClientPluginDescriptor, relativePath: string): string {
  const rawBase = descriptor.assetsBaseUrl
    ?? `/api/plugins/${encodeURIComponent(descriptor.id)}/assets/`;
  const normalizedBase = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;
  const origin = typeof window !== 'undefined' && window.location?.origin
    ? window.location.origin
    : 'http://localhost';
  const baseUrl = new URL(normalizedBase, origin);
  const cleanedPath = relativePath.replace(/^\/+/, '');
  const resolved = new URL(cleanedPath, baseUrl);
  if (resolved.origin !== baseUrl.origin || !resolved.pathname.startsWith(baseUrl.pathname)) {
    throw new Error(`Invalid plugin asset path: ${relativePath}`);
  }
  return rawBase.startsWith('http://') || rawBase.startsWith('https://')
    ? resolved.href
    : `${resolved.pathname}${resolved.search}${resolved.hash}`;
}

export class PluginMapHost {
  private readonly room: PluginMapHostRoom;
  private readonly plugins: readonly LoadedClientPlugin[];
  private readonly musicController: MusicController;
  private readonly audioMixer: AudioMixer;
  private readonly unsubscribeEvent: () => void;

  private mounts: MountedMapPlugin[] = [];
  private currentEntry?: RegisteredMap;
  private lastPlayerState?: ClientPluginPlayerState;
  private connected = true;
  private disposed = false;

  constructor(options: PluginMapHostOptions) {
    this.room = options.room;
    this.plugins = options.plugins;
    this.musicController = options.musicController;
    this.audioMixer = options.audioMixer;
    this.unsubscribeEvent = this.room.onMessage('plugin:event', event => {
      this.handlePluginEvent(event);
    });
  }

  get currentMapId(): string | undefined {
    return this.currentEntry?.id;
  }

  enterMap(entry: RegisteredMap): void {
    if (this.disposed) return;
    this.leaveMap();
    this.currentEntry = entry;
    this.lastPlayerState = undefined;
    this.mountCurrentEntry();
  }

  syncPlayerState(x: number, y: number, privateAreaId: string): void {
    if (this.disposed || !this.currentEntry) return;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const prev = this.lastPlayerState;
    if (prev && prev.privateAreaId === privateAreaId && Math.hypot(x - prev.x, y - prev.y) < 1) {
      return;
    }
    const next: ClientPluginPlayerState = { x, y, privateAreaId };
    this.lastPlayerState = next;
    for (const mount of [...this.mounts]) {
      if (!mount.active) continue;
      for (const listener of [...mount.playerListeners]) {
        try {
          listener(next);
        } catch (error) {
          console.warn(`[plugins] Plugin "${mount.pluginId}" player state listener failed:`, error);
        }
      }
    }
  }

  setConnected(connected: boolean): void {
    if (this.disposed) return;
    const previous = this.connected;
    this.connected = connected;
    if (!connected) {
      for (const mount of this.mounts) {
        this.musicController.clearPluginTracks(mount.pluginId);
      }
      return;
    }
    if (!previous && this.currentEntry) {
      const savedPlayerState = this.lastPlayerState;
      this.unmountAll();
      this.lastPlayerState = savedPlayerState;
      this.mountCurrentEntry();
    }
  }

  leaveMap(): void {
    this.unmountAll();
    this.currentEntry = undefined;
    this.lastPlayerState = undefined;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeEvent();
    this.leaveMap();
  }

  private mountCurrentEntry(): void {
    const entry = this.currentEntry;
    if (!entry || this.disposed) return;
    const privateAreas = entry.world.zones.filter(zone => zone.kind === 'privateArea');

    for (const plugin of this.plugins) {
      const mountMap = plugin.module.mountMap;
      if (typeof mountMap !== 'function') continue;

      const zones = entry.world.zones.filter(zone => plugin.descriptor.zoneKinds.includes(zone.kind));
      if (zones.length === 0) continue;

      const zoneAreaMap = new Map<string, string>();
      for (const zone of zones) {
        const area = privateAreas.find(candidate => areasOverlap(candidate, zone));
        zoneAreaMap.set(zone.id, area?.id ?? '');
      }

      const pluginId = plugin.descriptor.id;
      const mount: MountedMapPlugin = {
        pluginId,
        eventListeners: new Set(),
        playerListeners: new Set(),
        active: true,
      };
      this.mounts.push(mount);

      const isLive = () => !this.disposed && mount.active && this.connected && this.room.connection.isOpen;
      const baseAudio = this.audioMixer.pluginControls();
      const ctx: ClientPluginMapContext = {
        pluginId,
        mapId: entry.id,
        tileSize: entry.world.tileSize,
        zones,
        zonePrivateAreaId: zoneId => zoneAreaMap.get(zoneId) ?? '',
        assetUrl: relativePath => resolvePluginAssetUrl(plugin.descriptor, relativePath),
        fetchMapState: async () => {
          if (!isLive()) {
            return { ok: false, code: 'DISCONNECTED', message: '当前连接已断开' };
          }
          try {
            return await this.room.request('plugin:request', {
              pluginId,
              op: 'mapState',
            });
          } catch (error) {
            return {
              ok: false,
              code: 'REQUEST_FAILED',
              message: error instanceof Error ? error.message : '操作失败，请检查连接后重试',
            };
          }
        },
        onEvent: listener => {
          if (!mount.active || this.disposed) return () => {};
          mount.eventListeners.add(listener);
          return () => {
            mount.eventListeners.delete(listener);
          };
        },
        onPlayerState: listener => {
          if (!mount.active || this.disposed) return () => {};
          mount.playerListeners.add(listener);
          if (this.lastPlayerState) {
            try {
              listener(this.lastPlayerState);
            } catch (error) {
              console.warn(`[plugins] Plugin "${pluginId}" player state listener failed:`, error);
            }
          }
          return () => {
            mount.playerListeners.delete(listener);
          };
        },
        isConnected: () => isLive(),
        audio: {
          playSfx: baseAudio.playSfx,
          isSfxAudible: baseAudio.isSfxAudible,
          setMusicTrack: (sourceId, track) => {
            if (!mount.active || this.disposed) return;
            this.musicController.setPluginTrack(pluginId, sourceId, track);
          },
        },
      };

      try {
        const cleanup = mountMap(ctx);
        if (typeof cleanup === 'function') {
          mount.cleanup = cleanup;
        }
      } catch (error) {
        console.warn(`[plugins] Plugin "${pluginId}" threw in mountMap():`, error);
        mount.active = false;
        mount.eventListeners.clear();
        mount.playerListeners.clear();
        this.musicController.clearPluginTracks(pluginId);
      }
    }
  }

  private unmountAll(): void {
    const activeMounts = this.mounts;
    this.mounts = [];
    for (const mount of activeMounts) {
      mount.active = false;
      mount.eventListeners.clear();
      mount.playerListeners.clear();
      try {
        mount.cleanup?.();
      } catch (error) {
        console.warn(`[plugins] Plugin "${mount.pluginId}" threw in mountMap cleanup:`, error);
      } finally {
        mount.cleanup = undefined;
        this.musicController.clearPluginTracks(mount.pluginId);
      }
    }
  }

  private handlePluginEvent(event: PluginEventMessage): void {
    if (this.disposed || !this.currentEntry) return;
    if (event.mapId !== this.currentEntry.id) return;
    for (const mount of [...this.mounts]) {
      if (!mount.active || mount.pluginId !== event.pluginId) continue;
      for (const listener of [...mount.eventListeners]) {
        try {
          listener(event);
        } catch (error) {
          console.warn(`[plugins] Plugin "${mount.pluginId}" map event listener failed:`, error);
        }
      }
    }
  }
}
