import type { Room } from '@colyseus/sdk';
import type { InteractionResult, SpaceProtocol, Zone } from '@impartation/shared';
import type { ModalControls, ModalSize } from '../overlay/modalHost.js';
import type { SurfaceHost } from '../overlay/surfaceHost.js';
import type { InteractionHandler } from './dispatcher.js';

export function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
}

interface PanelConfig {
  id: string;
  title: string;
  panelId: string;
  size?: ModalSize;
}

export abstract class PanelInteraction implements InteractionHandler {
  protected current?: Zone;
  protected connected = true;
  protected pending = false;
  private disposed = false;
  private controls?: ModalControls;
  private readonly renderState = () => {
    this.onRoomStateChange();
  };

  protected onRoomStateChange(): void {
    if (this.controls) this.render();
  }

  constructor(
    protected room: Room<SpaceProtocol>,
    protected surfaceHost: SurfaceHost,
    private config: PanelConfig,
  ) {
    room.onStateChange(this.renderState);
  }

  setZone(zone: Zone | undefined): void {
    if (this.current === zone) return;
    this.current = zone;
    this.surfaceHost.close(this.config.id);
  }

  activate(): boolean {
    if (!this.current || !this.connected || this.disposed) return false;
    if (!this.surfaceHost.close(this.config.id)) this.openPanel(this.current);
    return true;
  }

  setConnected(value: boolean): void {
    this.connected = value;
    if (!value) this.surfaceHost.close(this.config.id);
    else this.renderState();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.room.onStateChange.remove(this.renderState);
    this.current = undefined;
    this.surfaceHost.close(this.config.id);
  }

  protected abstract mount(body: HTMLElement, controls: ModalControls): (() => void) | void;
  protected abstract render(): void;

  protected async run(request: () => Promise<InteractionResult>, onSuccess?: () => void): Promise<void> {
    if (!this.connected || this.pending || this.disposed || !this.current) return;
    const controls = this.controls;
    this.pending = true;
    controls?.setStatus('');
    this.renderState();
    try {
      const result = await request();
      if (!this.disposed && this.controls === controls) {
        controls?.setStatus(result.message);
        if (result.ok) onSuccess?.();
      }
    } catch {
      if (!this.disposed && this.controls === controls) {
        controls?.setStatus('操作失败，请检查连接后重试');
      }
    } finally {
      this.pending = false;
      this.renderState();
    }
  }

  private openPanel(zone: Zone): void {
    this.surfaceHost.open({
      ...this.config,
      variant: 'window',
      worldAnchor: this.surfaceHost.anchorForZone(zone),
      zone,
      mount: (body, controls) => {
        this.controls = controls;
        const cleanup = this.mount(body, controls);
        try {
          this.render();
        } catch (error) {
          cleanup?.();
          throw error;
        }
        return cleanup;
      },
      onClose: () => { this.controls = undefined; },
    });
  }
}
