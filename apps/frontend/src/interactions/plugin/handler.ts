import type { Room } from '@colyseus/sdk';
import type {
  ClientPluginAudioControls,
  ClientPluginContext,
  ClientPluginEntryDescriptor,
  ClientPluginModalControls,
  ClientPluginModalSize,
  ClientPluginToolWindowHandle,
  PluginEventMessage,
  PluginRequest,
  PluginResponse,
  SpaceProtocol,
  Zone,
} from '@impartation/shared';
import type { ModalHost } from '../../overlay/modalHost';
import type { ToolStage } from '../../overlay/toolStage';
import type { ToolWindow } from '../../overlay/toolWindow';
import type { LoadedClientPlugin } from '../../plugins/loader';
import { zonePopover, type InteractionSurfaces } from '../surfaces';
import type { InteractionHandler, ZoneEntry } from '../dispatcher';

interface ResolvedEntryDescriptor {
  label: string;
  icon: string;
  title: string;
  size: ClientPluginModalSize;
}

export interface ExternalPluginInteractionOptions {
  audio?: ClientPluginAudioControls;
  surfaces?: InteractionSurfaces;
  toolStage?: ToolStage;
  toolWindow?: ToolWindow;
}

function isModalSize(value: unknown): value is ClientPluginModalSize {
  return value === 'sm' || value === 'md' || value === 'lg';
}

export class ExternalPluginInteraction implements InteractionHandler {
  private readonly modalId: string;
  private readonly panelId: string;
  private readonly unsubscribeEvent: () => void;
  private current?: Zone;
  private zoneReachable = true;
  private activeSessionZone?: Zone;
  private connected = true;
  private open = false;
  private toolWindowOpen = false;
  private disposed = false;
  private listeners = new Set<(event: PluginEventMessage) => void>();
  private entriesChangedListener = () => {};

  constructor(
    private readonly room: Room<SpaceProtocol>,
    private readonly modalHost: ModalHost,
    private readonly plugin: LoadedClientPlugin,
    private readonly options: ExternalPluginInteractionOptions = {},
  ) {
    this.modalId = `plugin:${plugin.descriptor.id}`;
    this.panelId = `plugin-panel-${plugin.descriptor.id}`;
    this.unsubscribeEvent = room.onMessage('plugin:event', event => {
      this.handlePluginEvent(event);
    });
  }

  setZone(zone: Zone | undefined): void {
    const changed = this.current !== zone;
    this.current = zone;
    if (!zone || changed) {
      this.zoneReachable = Boolean(zone);
      this.open = false;
      this.toolWindowOpen = false;
      this.options.toolStage?.hide(this.modalId);
      this.closeSurface();
      this.listeners.clear();
    }
    this.entriesChanged();
  }

  setZoneReachable(reachable: boolean): void {
    if (this.zoneReachable === reachable) return;
    this.zoneReachable = reachable;
    if (!reachable && this.open) this.options.toolStage?.hide(this.modalId);
    if (reachable && this.open && this.options.surfaces?.isModern()) this.openModal();
  }

  zoneEntries(): ZoneEntry[] {
    if (this.disposed || !this.current) return [];
    const entry = this.resolveEntry(this.current);
    return [{
      id: this.modalId,
      label: entry.label,
      icon: entry.icon,
      panelId: this.panelId,
      pressed: this.open || this.toolWindowOpen,
      disabled: !this.connected,
    }];
  }

  activateZoneEntry(id: string): void {
    if (id !== this.modalId || !this.current || !this.connected || this.disposed) return;
    if (this.open || this.toolWindowOpen || this.isSurfaceOpen()) {
      this.closeSurface();
    } else {
      this.openModal();
    }
  }

  onZoneEntriesChanged(listener: () => void): void {
    if (!this.disposed) this.entriesChangedListener = listener;
  }

  setConnected(value: boolean): void {
    this.connected = value;
    if (!value) {
      this.open = false;
      this.toolWindowOpen = false;
      this.options.toolStage?.hide(this.modalId);
      this.closeSurface();
      this.listeners.clear();
    }
    this.entriesChanged();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.entriesChangedListener = () => {};
    this.unsubscribeEvent();
    this.current = undefined;
    this.open = false;
    this.toolWindowOpen = false;
    this.options.toolStage?.hide(this.modalId);
    this.closeSurface();
    this.listeners.clear();
  }

  private closeSurface(): void {
    (this.options.surfaces ?? this.modalHost).close(this.modalId);
  }

  private isSurfaceOpen(): boolean {
    return (this.options.surfaces ?? this.modalHost).isOpen(this.modalId);
  }

  private suppressSurface(suppressed: boolean): void {
    if (this.options.surfaces) this.options.surfaces.setSuppressed(this.modalId, suppressed);
    else this.modalHost.setSuppressed(suppressed);
  }

  private entriesChanged(): void {
    if (!this.disposed) this.entriesChangedListener();
  }

  private resolveEntry(zone: Zone): ResolvedEntryDescriptor {
    let raw: ClientPluginEntryDescriptor | undefined;
    try {
      raw = this.plugin.module.entry(zone);
    } catch (error) {
      console.warn(`[plugins] Plugin "${this.plugin.descriptor.id}" threw in entry():`, error);
    }
    const label = typeof raw?.label === 'string' && raw.label.trim()
      ? raw.label.trim()
      : this.plugin.descriptor.name;
    const icon = typeof raw?.icon === 'string' && raw.icon.trim()
      ? raw.icon.trim()
      : 'plugin';
    const title = typeof raw?.title === 'string' && raw.title.trim()
      ? raw.title.trim()
      : label;
    const size: ClientPluginModalSize = isModalSize(raw?.size) ? raw.size : 'md';
    return { label, icon, title, size };
  }

  private resolveAssetUrl(relativePath: string): string {
    const rawBase = this.plugin.descriptor.assetsBaseUrl
      ?? `/api/plugins/${encodeURIComponent(this.plugin.descriptor.id)}/assets/`;
    const normalizedBase = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;
    const baseUrl = new URL(normalizedBase, window.location.origin);
    const cleanedPath = relativePath.replace(/^\/+/, '');
    const resolved = new URL(cleanedPath, baseUrl);
    if (resolved.origin !== baseUrl.origin || !resolved.pathname.startsWith(baseUrl.pathname)) {
      throw new Error(`Invalid plugin asset path: ${relativePath}`);
    }
    return rawBase.startsWith('http://') || rawBase.startsWith('https://')
      ? resolved.href
      : `${resolved.pathname}${resolved.search}${resolved.hash}`;
  }

  private handlePluginEvent(event: PluginEventMessage): void {
    if (this.disposed || !this.open || !this.zoneReachable || !this.activeSessionZone) return;
    if (event.pluginId !== this.plugin.descriptor.id) return;
    if (this.current !== this.activeSessionZone) return;

    const activeZone = this.activeSessionZone;
    const currentMapId = this.room.state?.players?.get(this.room.sessionId)?.mapId;
    if (currentMapId && event.mapId !== currentMapId) return;
    const matchesZone = event.zoneId === activeZone.id;
    const matchesResource = Boolean(activeZone.resourceId) && event.resourceId === activeZone.resourceId;
    if (!matchesZone && !matchesResource) return;

    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        console.warn(`[plugins] Plugin "${this.plugin.descriptor.id}" listener failed:`, error);
      }
    }
  }

  private openModal(): void {
    if (this.disposed || !this.connected || !this.current) return;
    const zone = this.current;
    const entry = this.resolveEntry(zone);
    const actor = this.room.state?.players.get(this.room.sessionId);
    const mapId = actor?.mapId;
    const privateAreaId = actor?.privateAreaId;
    let sessionClosed = false;
    let closeSent = false;
    let activeToolWindowHandle: ClientPluginToolWindowHandle | undefined;

    const isSessionLive = () => {
      const player = this.room.state?.players.get(this.room.sessionId);
      return !this.disposed && !sessionClosed && this.connected && this.zoneReachable &&
        this.room.connection.isOpen && this.current === zone &&
        player?.mapId === mapId && player?.privateAreaId === privateAreaId;
    };

    const cleanupSessionMedia = () => {
      this.options.toolStage?.hide(this.modalId);
      const handle = activeToolWindowHandle;
      activeToolWindowHandle = undefined;
      handle?.close();
      this.toolWindowOpen = false;
      if (this.isSurfaceOpen()) {
        this.suppressSurface(false);
      }
    };

    const sendClose = async (): Promise<void> => {
      if (closeSent || !this.connected || !this.room.connection.isOpen) return;
      closeSent = true;
      try {
        await this.room.request('plugin:request', {
          pluginId: this.plugin.descriptor.id,
          zoneId: zone.id,
          op: 'close',
        });
      } catch {
        // Ignore close transport errors when leaving or disconnecting.
      }
    };

    const sendRequest = async (request: PluginRequest): Promise<PluginResponse> => {
      if (!isSessionLive()) {
        return !this.zoneReachable
          ? { ok: false, code: 'OUT_OF_ZONE', message: '请先走进对应功能区' }
          : { ok: false, code: 'DISCONNECTED', message: '当前连接已断开' };
      }
      try {
        return await this.room.request('plugin:request', request);
      } catch (error) {
        return {
          ok: false,
          code: 'REQUEST_FAILED',
          message: error instanceof Error ? error.message : '操作失败，请检查连接后重试',
        };
      }
    };

    const audio = this.options.audio;
    const toolStage = this.options.toolStage;
    const toolWindow = this.options.toolWindow;

    const ctx: ClientPluginContext = {
      pluginId: this.plugin.descriptor.id,
      zone,
      assetUrl: relativePath => this.resolveAssetUrl(relativePath),
      open: () => sendRequest({
        pluginId: this.plugin.descriptor.id,
        zoneId: zone.id,
        op: 'open',
      }),
      resync: sinceRevision => sendRequest({
        pluginId: this.plugin.descriptor.id,
        zoneId: zone.id,
        op: 'resync',
        ...(sinceRevision !== undefined ? { sinceRevision } : {}),
      }),
      command: (command, payload, operationId) => sendRequest({
        pluginId: this.plugin.descriptor.id,
        zoneId: zone.id,
        op: 'command',
        command,
        ...(payload !== undefined ? { payload } : {}),
        ...(operationId ? { operationId } : {}),
      }),
      closeSession: () => sendClose(),
      onEvent: listener => {
        if (sessionClosed || this.disposed) return () => {};
        this.listeners.add(listener);
        return () => {
          this.listeners.delete(listener);
        };
      },
      isConnected: () => isSessionLive(),
      ...(audio ? { audio } : {}),
      ...(toolStage ? {
        stage: {
          show: participants => {
            if (!isSessionLive()) return;
            toolStage.show(this.modalId, participants);
          },
          update: participants => {
            if (!isSessionLive()) return;
            toolStage.update(this.modalId, participants);
          },
          hide: () => {
            toolStage.hide(this.modalId);
          },
        },
      } : {}),
      ...(toolWindow ? {
        openToolWindow: toolOptions => {
          if (!isSessionLive() || !this.isSurfaceOpen()) {
            return {
              screen: document.createElement('div'),
              links: document.createElement('div'),
              setTitle() {},
              close() {},
            };
          }

          const previous = activeToolWindowHandle;
          activeToolWindowHandle = undefined;
          previous?.close();

          let handleClosed = false;
          const rawHandle = toolWindow.open({
            title: toolOptions.title,
            onClose: () => {
              if (handleClosed) return;
              handleClosed = true;
              if (activeToolWindowHandle === scopedHandle) {
                activeToolWindowHandle = undefined;
                this.toolWindowOpen = false;
              }
              try {
                toolOptions.onClose?.();
              } finally {
                if (this.isSurfaceOpen()) {
                  this.suppressSurface(false);
                }
                this.entriesChanged();
              }
            },
          });

          const scopedHandle: ClientPluginToolWindowHandle = {
            get screen() { return rawHandle.screen; },
            get links() { return rawHandle.links; },
            setTitle: title => {
              if (!handleClosed && isSessionLive()) rawHandle.setTitle(title);
            },
            close: () => {
              if (handleClosed) return;
              handleClosed = true;
              if (activeToolWindowHandle === scopedHandle) {
                activeToolWindowHandle = undefined;
                this.toolWindowOpen = false;
              }
              rawHandle.close();
              if (this.isSurfaceOpen()) {
                this.suppressSurface(false);
              }
              this.entriesChanged();
            },
          };

          activeToolWindowHandle = scopedHandle;
          this.toolWindowOpen = true;
          this.suppressSurface(true);
          this.entriesChanged();
          return scopedHandle;
        },
      } : {}),
    };

    const id = this.plugin.descriptor.id;
    const placement = id === 'jukebox' || id === 'web' ? zonePopover(zone) : { mode: 'drawer' } as const;
    (this.options.surfaces ?? this.modalHost).open({
      id: this.modalId,
      panelId: this.panelId,
      title: entry.title,
      size: entry.size,
      mount: (body, controls) => {
        this.open = true;
        this.activeSessionZone = zone;
        this.listeners.clear();

        const pluginControls: ClientPluginModalControls = {
          setTitle: title => controls.setTitle(title),
          setSubtitle: subtitle => controls.setSubtitle(subtitle),
          setStatus: message => controls.setStatus(message),
          close: () => controls.close(),
        };

        let cleanup: (() => void) | void;
        try {
          cleanup = this.plugin.module.mount(body, pluginControls, ctx);
        } catch (error) {
          console.warn(`[plugins] Plugin "${this.plugin.descriptor.id}" threw in mount():`, error);
          this.listeners.clear();
          cleanupSessionMedia();
          const doc = body.ownerDocument ?? document;
          const notice = doc.createElement('p');
          notice.textContent = '插件界面加载失败，请稍后重试。';
          body.replaceChildren(notice);
          controls.setStatus('插件渲染异常');
        }

        return () => {
          sessionClosed = true;
          this.listeners.clear();
          this.activeSessionZone = undefined;
          try {
            cleanup?.();
          } catch (error) {
            console.warn(`[plugins] Plugin "${this.plugin.descriptor.id}" threw in unmount cleanup:`, error);
          } finally {
            cleanupSessionMedia();
            void sendClose();
          }
        };
      },
      onClose: () => {
        sessionClosed = true;
        this.open = false;
        this.toolWindowOpen = false;
        this.activeSessionZone = undefined;
        this.listeners.clear();
        this.options.toolStage?.hide(this.modalId);
        this.entriesChanged();
      },
    }, placement, zone);
    this.entriesChanged();
  }
}
