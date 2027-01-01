import type { Room } from '@colyseus/sdk';
import type {
  ClientPluginAudioControls,
  ClientPluginContext,
  ClientPluginModalControls,
  ClientPluginToolWindowHandle,
  PluginEventMessage,
  PluginRequest,
  PluginResponse,
  SpaceProtocol,
  Zone,
} from '@impartation/shared';
import type { SurfaceHost } from '../../overlay/surfaceHost';
import type { ToolStage } from '../../overlay/toolStage';
import { closedToolWindowHandle, type ToolWindow } from '../../overlay/toolWindow';
import { scopePluginAudio } from '../../plugins/audioScope';
import type { ClientPlugin } from '../../plugins/loader';
import { mountPluginStyle } from '../../plugins/styles';
import { acquireRoomServerClock, type RoomServerClock } from '../../serverClock';
import type { InteractionHandler } from '../dispatcher';

export interface ExternalPluginInteractionOptions {
  audio?: ClientPluginAudioControls;
  toolStage?: ToolStage;
  toolWindow?: ToolWindow;
  retryMapMount?: () => void;
  serverNow?: () => number;
}

interface PluginSession {
  readonly zone: Zone;
  readonly listeners: Set<(event: PluginEventMessage) => void>;
  isLive(): boolean;
}

const INACTIVE: PluginResponse = { ok: false, code: 'DISCONNECTED', message: '互动会话已结束' };
const CLIENT_ONLY: PluginResponse = { ok: false, code: 'NO_SERVER', message: '此插件没有服务端入口' };
const INVALIDATED = new Set(['UNAUTHORIZED', 'OUT_OF_ZONE', 'STALE_CONTEXT', 'STALE_WRITE']);

export class ExternalPluginInteraction implements InteractionHandler {
  private readonly surfaceId: string;
  private readonly panelId: string;
  private readonly unsubscribeEvent?: () => void;
  private readonly roomClock?: RoomServerClock;
  private readonly releaseClock?: () => void;
  private readonly serverNow: () => number;
  private current?: Zone;
  readonly closeOnExit = true;
  private connected = true;
  private disposed = false;
  private session?: PluginSession;
  private pendingClose?: Promise<void>;

  constructor(
    private readonly room: Room<SpaceProtocol>,
    private readonly surfaceHost: SurfaceHost,
    private readonly plugin: ClientPlugin,
    private readonly options: ExternalPluginInteractionOptions = {},
  ) {
    this.surfaceId = `plugin:${plugin.descriptor.id}`;
    this.panelId = `plugin-panel-${plugin.descriptor.id}`;
    if (options.serverNow) {
      this.serverNow = options.serverNow;
    } else {
      const acquired = acquireRoomServerClock(room);
      this.roomClock = acquired.clock;
      this.releaseClock = acquired.release;
      this.serverNow = () => acquired.clock.now();
    }
    if (plugin.descriptor.server) {
      this.unsubscribeEvent = room.onMessage('plugin:event', event => this.handlePluginEvent(event));
    }
  }

  label(): string {
    return this.plugin.descriptor.label;
  }

  setZone(zone: Zone | undefined): void {
    if (this.current === zone) return;
    this.current = zone;
    this.surfaceHost.close(this.surfaceId);
  }

  activate(): boolean {
    if (!this.current || !this.connected || this.disposed) return false;
    if (!this.surfaceHost.close(this.surfaceId)) this.openPanel(this.current);
    return true;
  }

  setConnected(value: boolean): void {
    this.connected = value;
    this.roomClock?.setConnected(value);
    if (!value) {
      this.pendingClose = undefined;
      this.surfaceHost.close(this.surfaceId);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeEvent?.();
    this.surfaceHost.close(this.surfaceId);
    this.releaseClock?.();
  }

  private handlePluginEvent(event: PluginEventMessage): void {
    const session = this.session;
    if (!session?.isLive() || event.pluginId !== this.plugin.descriptor.id) return;
    const currentMapId = this.room.state?.players?.get(this.room.sessionId)?.mapId;
    if (event.mapId !== currentMapId) return;
    const { zone } = session;
    if (event.zoneId !== zone.id && (!zone.resourceId || event.resourceId !== zone.resourceId)) return;
    for (const listener of [...session.listeners]) {
      if (!session.isLive()) break;
      this.runCallback(() => listener(event));
    }
  }

  private openPanel(zone: Zone): void {
    if (this.disposed || !this.connected || this.current !== zone) return;
    const { descriptor } = this.plugin;
    const { audio, toolStage, toolWindow } = this.options;
    const actor = this.room.state?.players.get(this.room.sessionId);
    const mapId = actor?.mapId;
    const privateAreaId = actor?.privateAreaId;
    const role = actor?.role;
    const controller = new AbortController();
    const { signal } = controller;
    this.options.retryMapMount?.();

    this.surfaceHost.open({
      variant: 'window',
      worldAnchor: this.surfaceHost.anchorForZone(zone),
      zone,
      id: this.surfaceId,
      panelId: this.panelId,
      title: descriptor.label,
      size: 'md',
      mount: (body, controls) => {
        const doc = body.ownerDocument;
        const host = doc.createElement('div');
        const root = host.attachShadow({ mode: 'open' });
        const content = doc.createElement('div');
        root.append(content);
        body.append(host);

        let cleanup: (() => void) | undefined;
        let sentRequest = false;
        let closing: Promise<void> | undefined;
        let windowHandle: ClientPluginToolWindowHandle | undefined;
        const session: PluginSession = {
          zone,
          listeners: new Set(),
          isLive: () => {
            const player = this.room.state?.players.get(this.room.sessionId);
            return !signal.aborted && !this.disposed && this.session === session && this.connected &&
              this.room.connection.isOpen && this.current === zone && Boolean(player?.connected) &&
              player?.mapId === mapId && player?.privateAreaId === privateAreaId && player?.role === role;
          },
        };
        this.session = session;
        const scopedAudio = audio && scopePluginAudio(audio, session.isLive);

        const closeSubscription = (): Promise<void> => {
          if (!sentRequest || !this.connected || !this.room.connection.isOpen) return closing ?? Promise.resolve();
          sentRequest = false;
          const pending = this.room.request('plugin:request', { pluginId: descriptor.id, zoneId: zone.id, op: 'close' })
            .then(() => {}, () => {})
            .finally(() => { if (this.pendingClose === pending) this.pendingClose = undefined; });
          this.pendingClose = closing = pending;
          return pending;
        };
        const disposeSession = (): Promise<void> => {
          if (signal.aborted) return closing ?? Promise.resolve();
          controller.abort();
          if (this.session === session) this.session = undefined;
          if (cleanup) this.runCallback(cleanup);
          session.listeners.clear();
          toolStage?.hide(this.surfaceId);
          windowHandle?.close();
          scopedAudio?.release();
          root.replaceChildren();
          return closeSubscription();
        };

        const showFailure = (error: unknown) => {
          if (!session.isLive()) return;
          console.warn(`[plugins] Plugin "${descriptor.id}" interface load failed:`, error);
          void disposeSession();
          const retry = doc.createElement('button');
          retry.type = 'button';
          retry.textContent = '重试';
          retry.addEventListener('click', () => this.openPanel(zone), { once: true });
          body.replaceChildren(retry);
          this.surfaceHost.setSuppressed(this.surfaceId, false);
          controls.setStatus('插件加载失败');
        };

        const sendRequest = async (request: PluginRequest): Promise<PluginResponse> => {
          // A reopened panel must not create its subscription before the prior close arrives.
          if (this.pendingClose) await this.pendingClose;
          if (!session.isLive()) return INACTIVE;
          if (!descriptor.server) return CLIENT_ONLY;
          sentRequest = true;
          try {
            const response = await this.room.request('plugin:request', request);
            if (!session.isLive()) return INACTIVE;
            if (!response.ok && response.code && INVALIDATED.has(response.code)) controls.close();
            return response;
          } catch (error) {
            if (!session.isLive()) return INACTIVE;
            return {
              ok: false,
              code: 'REQUEST_FAILED',
              message: error instanceof Error ? error.message : '操作失败，请检查连接后重试',
            };
          }
        };

        const ctx: ClientPluginContext = {
          pluginId: descriptor.id,
          signal,
          zone,
          assetUrl: this.plugin.assetUrl,
          open: () => sendRequest({ pluginId: descriptor.id, zoneId: zone.id, op: 'open' }),
          resync: sinceRevision => sendRequest({
            pluginId: descriptor.id, zoneId: zone.id, op: 'resync',
            ...(sinceRevision !== undefined ? { sinceRevision } : {}),
          }),
          command: (command, payload, operationId) => sendRequest({
            pluginId: descriptor.id, zoneId: zone.id, op: 'command', command,
            ...(payload !== undefined ? { payload } : {}),
            ...(operationId ? { operationId } : {}),
          }),
          closeSession: () => session.isLive() ? closeSubscription() : closing ?? Promise.resolve(),
          onEvent: listener => {
            if (!descriptor.server || !session.isLive()) return () => {};
            session.listeners.add(listener);
            return () => { session.listeners.delete(listener); };
          },
          serverNow: this.serverNow,
          isConnected: session.isLive,
          audio: scopedAudio && {
            ...scopedAudio.controls,
            duckMusic: weight => {
              const unduck = scopedAudio.controls.duckMusic(weight);
              const windowSignal = windowHandle?.signal;
              if (!windowSignal || windowSignal.aborted) return unduck;
              const release = () => {
                windowSignal.removeEventListener('abort', release);
                unduck();
              };
              windowSignal.addEventListener('abort', release, { once: true });
              return release;
            },
          },
          ...(toolStage ? {
            stage: {
              show: participants => { if (session.isLive()) toolStage.show(this.surfaceId, participants); },
              update: participants => { if (session.isLive()) toolStage.update(this.surfaceId, participants); },
              hide: () => { if (session.isLive()) toolStage.hide(this.surfaceId); },
            },
          } : {}),
          ...(toolWindow ? {
            openToolWindow: options => {
              if (!session.isLive()) return closedToolWindowHandle(doc);
              const previous = windowHandle;
              windowHandle = undefined;
              previous?.close();
              if (!session.isLive()) return closedToolWindowHandle(doc);
              const handle = toolWindow.open({
                ...options,
                onClose: () => {
                  if (windowHandle === handle) {
                    windowHandle = undefined;
                    if (session.isLive()) controls.close();
                  }
                  if (options.onClose) this.runCallback(options.onClose);
                },
              });
              windowHandle = handle;
              void mountPluginStyle(handle.root, this.plugin.styleUrl, handle.signal).catch(showFailure);
              this.surfaceHost.setSuppressed(this.surfaceId, true);
              return handle;
            },
          } : {}),
        };

        const pluginControls: ClientPluginModalControls = {
          setTitle: title => { if (session.isLive()) controls.setTitle(title); },
          setSubtitle: subtitle => { if (session.isLive()) controls.setSubtitle(subtitle); },
          setStatus: status => { if (session.isLive()) controls.setStatus(status); },
          close: () => { if (session.isLive()) controls.close(); },
        };
        controls.setStatus('正在加载插件…');
        void Promise.all([
          this.plugin.loadModule(),
          mountPluginStyle(root, this.plugin.styleUrl, signal),
        ]).then(([module]) => {
          if (!session.isLive()) return;
          try {
            const entry = module.entry?.(zone);
            if (typeof entry?.title === 'string' && entry.title.trim()) controls.setTitle(entry.title.trim());
            if (entry?.size === 'sm' || entry?.size === 'md' || entry?.size === 'lg') controls.setSize(entry.size);
          } catch (error) {
            console.warn(`[plugins] Plugin "${descriptor.id}" entry callback failed:`, error);
          }
          if (!session.isLive()) return;
          controls.setStatus('');
          const unmount = module.mount(content, pluginControls, ctx);
          if (typeof unmount !== 'function') return;
          if (signal.aborted) this.runCallback(unmount);
          else cleanup = unmount;
        }).catch(showFailure);

        return () => { void disposeSession(); };
      },
    });
  }

  private runCallback(callback: () => void): void {
    try {
      callback();
    } catch (error) {
      console.warn(`[plugins] Plugin "${this.plugin.descriptor.id}" callback failed:`, error);
    }
  }
}
