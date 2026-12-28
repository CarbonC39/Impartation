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
import type { SurfaceHost } from '../../overlay/surfaceHost';
import type { ToolStage } from '../../overlay/toolStage';
import type { ToolWindow } from '../../overlay/toolWindow';
import type { LoadedClientPlugin } from '../../plugins/loader';
import { zoneAnchorBox } from '../targeting';
import type { InteractionHandler } from '../dispatcher';

interface ResolvedEntryDescriptor {
  title: string;
  size: ClientPluginModalSize;
}

export interface ExternalPluginInteractionOptions {
  audio?: ClientPluginAudioControls;
  toolStage?: ToolStage;
  toolWindow?: ToolWindow;
}

function isModalSize(value: unknown): value is ClientPluginModalSize {
  return value === 'sm' || value === 'md' || value === 'lg';
}

export class ExternalPluginInteraction implements InteractionHandler {
  private readonly surfaceId: string;
  private readonly panelId: string;
  private readonly unsubscribeEvent: () => void;
  private current?: Zone;
  private zoneReachable = true;
  private activeSessionZone?: Zone;
  private connected = true;
  private open = false;
  private disposed = false;
  private listeners = new Set<(event: PluginEventMessage) => void>();

  constructor(
    private readonly room: Room<SpaceProtocol>,
    private readonly surfaceHost: SurfaceHost,
    private readonly plugin: LoadedClientPlugin,
    private readonly options: ExternalPluginInteractionOptions = {},
  ) {
    this.surfaceId = `plugin:${plugin.descriptor.id}`;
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
      this.options.toolStage?.hide(this.surfaceId);
      this.surfaceHost.close(this.surfaceId);
      this.listeners.clear();
    }
  }

  setZoneReachable(reachable: boolean): void {
    if (this.zoneReachable === reachable) return;
    this.zoneReachable = reachable;
    if (!reachable && this.open) this.options.toolStage?.hide(this.surfaceId);
    if (reachable && this.open) this.openPanel();
  }

  activate(): boolean {
    if (!this.current || !this.connected || this.disposed) return false;
    if (!this.surfaceHost.close(this.surfaceId)) this.openPanel();
    return true;
  }

  setConnected(value: boolean): void {
    this.connected = value;
    if (!value) {
      this.open = false;
      this.options.toolStage?.hide(this.surfaceId);
      this.surfaceHost.close(this.surfaceId);
      this.listeners.clear();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeEvent();
    this.current = undefined;
    this.open = false;
    this.options.toolStage?.hide(this.surfaceId);
    this.surfaceHost.close(this.surfaceId);
    this.listeners.clear();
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
    const title = typeof raw?.title === 'string' && raw.title.trim()
      ? raw.title.trim()
      : label;
    const size: ClientPluginModalSize = isModalSize(raw?.size) ? raw.size : 'md';
    return { title, size };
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

  private openPanel(): void {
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
      this.options.toolStage?.hide(this.surfaceId);
      const handle = activeToolWindowHandle;
      activeToolWindowHandle = undefined;
      handle?.close();
      if (this.surfaceHost.isOpen(this.surfaceId)) {
        this.surfaceHost.setSuppressed(this.surfaceId, false);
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
            toolStage.show(this.surfaceId, participants);
          },
          update: participants => {
            if (!isSessionLive()) return;
            toolStage.update(this.surfaceId, participants);
          },
          hide: () => {
            toolStage.hide(this.surfaceId);
          },
        },
      } : {}),
      ...(toolWindow ? {
        openToolWindow: toolOptions => {
          if (!isSessionLive() || !this.surfaceHost.isOpen(this.surfaceId)) {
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
              }
              try {
                toolOptions.onClose?.();
              } finally {
                if (this.surfaceHost.isOpen(this.surfaceId)) {
                  this.surfaceHost.setSuppressed(this.surfaceId, false);
                }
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
              }
              rawHandle.close();
              if (this.surfaceHost.isOpen(this.surfaceId)) {
                this.surfaceHost.setSuppressed(this.surfaceId, false);
              }
            },
          };

          activeToolWindowHandle = scopedHandle;
          this.surfaceHost.setSuppressed(this.surfaceId, true);
          return scopedHandle;
        },
      } : {}),
    };

    this.surfaceHost.open({
      variant: 'window',
      worldAnchor: zoneAnchorBox(zone),
      zone,
      id: this.surfaceId,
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
        this.activeSessionZone = undefined;
        this.listeners.clear();
        this.options.toolStage?.hide(this.surfaceId);
      },
    });
  }
}
