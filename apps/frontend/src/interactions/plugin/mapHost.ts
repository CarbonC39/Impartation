import {
  areasOverlap,
  type ClientPluginMapContext,
  type ClientPluginPlayerState,
  type PluginEventMessage,
  type PluginRequest,
  type PluginResponse,
  type RegisteredMap,
  type Zone,
} from '@impartation/shared';
import type { MusicController } from '../../audio/music.js';
import { scopePluginAudio } from '../../plugins/audioScope.js';
import type { ClientPlugin } from '../../plugins/loader.js';
import { acquireRoomServerClock, type RoomServerClock } from '../../serverClock.js';

export interface PluginMapHostRoom {
  readonly connection: { readonly isOpen: boolean };
  readonly state?: { readonly serverTime?: number };
  readonly onStateChange?: {
    (callback: () => void): unknown;
    remove?(callback: () => void): unknown;
  };
  onMessage(type: 'plugin:event', callback: (event: PluginEventMessage) => void): () => void;
  request(type: 'plugin:request', payload: PluginRequest): Promise<PluginResponse>;
}

export interface PluginMapHostOptions {
  room: PluginMapHostRoom;
  plugins: readonly ClientPlugin[];
  musicController: MusicController;
  serverNow?: () => number;
}

interface MapPluginScope {
  readonly controller: AbortController;
  readonly eventListeners: Set<(event: PluginEventMessage) => void>;
  readonly playerListeners: Set<(state: ClientPluginPlayerState) => void>;
  releaseAudio?: () => void;
  cleanup?: () => void;
}

const DISCONNECTED: PluginResponse = { ok: false, code: 'DISCONNECTED', message: '当前连接已断开' };

export class PluginMapHost {
  private readonly room: PluginMapHostRoom;
  private readonly plugins: readonly ClientPlugin[];
  private readonly musicController: MusicController;
  private readonly unsubscribeEvent: () => void;
  private readonly roomClock?: RoomServerClock;
  private readonly releaseClock?: () => void;
  private readonly detachMusicClock?: () => void;
  private readonly serverNow: () => number;
  private readonly mounts = new Map<string, MapPluginScope>();
  private currentEntry?: RegisteredMap;
  private lastPlayerState?: ClientPluginPlayerState;
  private connected = true;
  private disposed = false;

  constructor(options: PluginMapHostOptions) {
    this.room = options.room;
    this.plugins = options.plugins.filter(plugin => plugin.descriptor.load === 'map');
    this.musicController = options.musicController;
    if (options.serverNow) {
      this.serverNow = options.serverNow;
    } else {
      const acquired = acquireRoomServerClock(options.room);
      this.roomClock = acquired.clock;
      this.releaseClock = acquired.release;
      this.serverNow = () => acquired.clock.now();
    }
    this.detachMusicClock = this.musicController.attachServerClock(this.serverNow);
    this.unsubscribeEvent = this.room.onMessage('plugin:event', event => this.handlePluginEvent(event));
  }

  get currentMapId(): string | undefined {
    return this.currentEntry?.id;
  }

  enterMap(entry: RegisteredMap): void {
    if (this.disposed) return;
    this.leaveMap();
    this.currentEntry = entry;
    this.mountCurrentEntry();
  }

  retryPlugin(pluginId: string): void {
    const entry = this.currentEntry;
    if (!entry || !this.isConnected()) return;
    const plugin = this.plugins.find(candidate => candidate.descriptor.id === pluginId);
    if (plugin) this.startMount(plugin, entry);
  }

  syncPlayerState(x: number, y: number, privateAreaId: string): void {
    if (!this.currentEntry || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const prev = this.lastPlayerState;
    if (prev && prev.privateAreaId === privateAreaId && Math.hypot(x - prev.x, y - prev.y) < 1) return;
    const next: ClientPluginPlayerState = { x, y, privateAreaId };
    this.lastPlayerState = next;
    if (!this.isConnected()) return;
    for (const [pluginId, mount] of this.mounts) {
      for (const listener of [...mount.playerListeners]) {
        if (mount.controller.signal.aborted) break;
        this.runListener(pluginId, () => listener(next));
      }
    }
  }

  setConnected(connected: boolean): void {
    if (this.disposed || this.connected === connected) return;
    this.connected = connected;
    this.roomClock?.setConnected(connected);
    if (connected) this.mountCurrentEntry();
    else this.unmountAll();
  }

  leaveMap(): void {
    this.currentEntry = undefined;
    this.lastPlayerState = undefined;
    this.unmountAll();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeEvent();
    this.leaveMap();
    this.detachMusicClock?.();
    this.releaseClock?.();
  }

  private isConnected(): boolean {
    return !this.disposed && this.connected && this.room.connection.isOpen;
  }

  private mountCurrentEntry(): void {
    const entry = this.currentEntry;
    if (!entry || !this.isConnected()) return;
    for (const plugin of this.plugins) this.startMount(plugin, entry);
  }

  private startMount(plugin: ClientPlugin, entry: RegisteredMap): void {
    const { id, zoneKinds } = plugin.descriptor;
    if (this.mounts.has(id)) return;
    const zones = entry.world.zones.filter(zone => zoneKinds.includes(zone.kind));
    if (zones.length === 0) return;
    const scope: MapPluginScope = {
      controller: new AbortController(),
      eventListeners: new Set(),
      playerListeners: new Set(),
    };
    this.mounts.set(id, scope);
    void this.mountPlugin(plugin, entry, zones, scope);
  }

  private async mountPlugin(
    plugin: ClientPlugin,
    entry: RegisteredMap,
    zones: readonly Zone[],
    scope: MapPluginScope,
  ): Promise<void> {
    const pluginId = plugin.descriptor.id;
    const { signal } = scope.controller;
    const isLive = () => !signal.aborted && this.currentEntry === entry && this.isConnected();
    try {
      const module = await plugin.loadModule();
      if (!module.mountMap || !isLive()) return;
      const privateAreas = entry.world.zones.filter(zone => zone.kind === 'privateArea');
      const zoneAreaMap = new Map(zones.map(zone => [
        zone.id, privateAreas.find(area => areasOverlap(area, zone))?.id ?? '',
      ]));
      const audio = scopePluginAudio(this.musicController.pluginControls(pluginId, 'map'), isLive);
      scope.releaseAudio = audio.release;
      const ctx: ClientPluginMapContext = {
        pluginId,
        mapId: entry.id,
        signal,
        tileSize: entry.world.tileSize,
        zones,
        zonePrivateAreaId: zoneId => zoneAreaMap.get(zoneId) ?? '',
        assetUrl: plugin.assetUrl,
        fetchMapState: async () => {
          if (!isLive()) return DISCONNECTED;
          if (!plugin.descriptor.server) return { ok: false, code: 'NO_SERVER', message: '此插件没有服务端入口' };
          try {
            const response = await this.room.request('plugin:request', { pluginId, op: 'mapState' });
            return isLive() ? response : DISCONNECTED;
          } catch (error) {
            if (!isLive()) return DISCONNECTED;
            return {
              ok: false,
              code: 'REQUEST_FAILED',
              message: error instanceof Error ? error.message : '操作失败，请检查连接后重试',
            };
          }
        },
        onEvent: listener => {
          if (!isLive()) return () => {};
          scope.eventListeners.add(listener);
          return () => { scope.eventListeners.delete(listener); };
        },
        onPlayerState: listener => {
          if (!isLive()) return () => {};
          scope.playerListeners.add(listener);
          const player = this.lastPlayerState;
          if (player) this.runListener(pluginId, () => listener(player));
          return () => { scope.playerListeners.delete(listener); };
        },
        serverNow: this.serverNow,
        isConnected: isLive,
        audio: audio.controls,
      };
      const cleanup = module.mountMap(ctx);
      if (typeof cleanup === 'function') {
        if (signal.aborted) this.runListener(pluginId, cleanup);
        else scope.cleanup = cleanup;
      }
    } catch (error) {
      if (!signal.aborted) {
        console.warn(`[plugins] Plugin "${pluginId}" map load failed:`, error);
        this.mounts.delete(pluginId);
        this.unmount(pluginId, scope);
      }
    }
  }

  private unmountAll(): void {
    const mounts = [...this.mounts];
    this.mounts.clear();
    for (const [pluginId, scope] of mounts) this.unmount(pluginId, scope);
  }

  private unmount(pluginId: string, scope: MapPluginScope): void {
    scope.controller.abort();
    if (scope.cleanup) this.runListener(pluginId, scope.cleanup);
    scope.eventListeners.clear();
    scope.playerListeners.clear();
    scope.releaseAudio?.();
  }

  private handlePluginEvent(event: PluginEventMessage): void {
    if (!this.isConnected() || event.mapId !== this.currentEntry?.id) return;
    const scope = this.mounts.get(event.pluginId);
    if (!scope) return;
    for (const listener of [...scope.eventListeners]) {
      if (scope.controller.signal.aborted) break;
      this.runListener(event.pluginId, () => listener(event));
    }
  }

  private runListener(pluginId: string, listener: () => void): void {
    try {
      listener();
    } catch (error) {
      console.warn(`[plugins] Plugin "${pluginId}" map callback failed:`, error);
    }
  }
}
