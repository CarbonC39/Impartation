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
import type { InteractionHandler } from '../dispatcher';

interface ResolvedEntryDescriptor {
  label: string;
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
  readonly closeOnExit = true;
  private generation = 0;
  private activeSessionZone?: Zone;
  private connected = true;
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

  label(zone: Zone): string {
    return this.resolveEntry(zone).label;
  }

  setZone(zone: Zone | undefined): void {
    if (this.current === zone) return;
    this.current = zone;
    this.surfaceHost.close(this.surfaceId);
  }

  activate(): boolean {
    if (!this.current || !this.connected || this.disposed) return false;
    if (!this.surfaceHost.close(this.surfaceId)) this.openPanel();
    return true;
  }

  setConnected(value: boolean): void {
    this.connected = value;
    if (!value) this.surfaceHost.close(this.surfaceId);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeEvent();
    this.current = undefined;
    this.surfaceHost.close(this.surfaceId);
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
    return { label, title, size };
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
    if (this.disposed || !this.connected || !this.activeSessionZone) return;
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
    const generation = ++this.generation;
    const musicSources = new Set<string>();
    let closeSent = false;
    let activeToolWindowHandle: ClientPluginToolWindowHandle | undefined;

    const isSessionLive = () => {
      const player = this.room.state?.players.get(this.room.sessionId);
      return !this.disposed && this.generation === generation && this.connected &&
        this.room.connection.isOpen && this.current === zone &&
        player?.mapId === mapId && player?.privateAreaId === privateAreaId;
    };

    const cleanupSessionMedia = () => {
      for (const source of musicSources) this.options.audio?.setMusicTrack?.(source, null);
      musicSources.clear();
      this.options.toolStage?.hide(this.surfaceId);
      const handle = activeToolWindowHandle;
      activeToolWindowHandle = undefined;
      handle?.close();
      if (isSessionLive() && this.surfaceHost.isOpen(this.surfaceId)) {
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
      const inactive: PluginResponse = { ok: false, code: 'DISCONNECTED', message: '互动会话已结束' };
      if (!isSessionLive()) return inactive;
      try {
        const response = await this.room.request('plugin:request', request);
        return isSessionLive() ? response : inactive;
      } catch (error) {
        if (!isSessionLive()) return inactive;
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
      closeSession: () => isSessionLive() ? sendClose() : Promise.resolve(),
      onEvent: listener => {
        if (!isSessionLive()) return () => {};
        const scoped = (event: PluginEventMessage) => { if (isSessionLive()) listener(event); };
        this.listeners.add(scoped);
        return () => { this.listeners.delete(scoped); };
      },
      isConnected: () => isSessionLive(),
      ...(audio ? {
        audio: {
          playSfx: name => { if (isSessionLive()) audio.playSfx(name); },
          isSfxAudible: () => isSessionLive() && audio.isSfxAudible(),
          setMusicTrack: audio.setMusicTrack ? (sourceId, track) => {
            if (!isSessionLive()) return;
            if (track) musicSources.add(sourceId);
            else musicSources.delete(sourceId);
            audio.setMusicTrack?.(sourceId, track);
          } : undefined,
        },
      } : {}),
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
            if (isSessionLive()) toolStage.hide(this.surfaceId);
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
                if (isSessionLive()) toolOptions.onClose?.();
              } finally {
                if (isSessionLive() && this.surfaceHost.isOpen(this.surfaceId)) {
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
              if (isSessionLive() && this.surfaceHost.isOpen(this.surfaceId)) {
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
      worldAnchor: this.surfaceHost.anchorForZone(zone),
      zone,
      id: this.surfaceId,
      panelId: this.panelId,
      title: entry.title,
      size: entry.size,
      mount: (body, controls) => {
        this.activeSessionZone = zone;
        this.listeners.clear();

        const pluginControls: ClientPluginModalControls = {
          setTitle: title => { if (isSessionLive()) controls.setTitle(title); },
          setSubtitle: subtitle => { if (isSessionLive()) controls.setSubtitle(subtitle); },
          setStatus: message => { if (isSessionLive()) controls.setStatus(message); },
          close: () => { if (isSessionLive()) controls.close(); },
        };

        let cleanup: (() => void) | void;
        try {
          cleanup = this.plugin.module.mount(body, pluginControls, ctx);
        } catch (error) {
          console.warn(`[plugins] Plugin "${this.plugin.descriptor.id}" threw in mount():`, error);
          this.generation++;
          this.listeners.clear();
          cleanupSessionMedia();
          const doc = body.ownerDocument ?? document;
          const notice = doc.createElement('p');
          notice.textContent = '插件界面加载失败，请稍后重试。';
          body.replaceChildren(notice);
          controls.setStatus('插件渲染异常');
        }

        return () => {
          this.generation++;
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
        if (this.generation === generation) this.generation++;
        this.activeSessionZone = undefined;
        this.listeners.clear();
        this.options.toolStage?.hide(this.surfaceId);
      },
    });
  }
}
