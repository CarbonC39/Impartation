import type { Room } from '@colyseus/sdk';
import type { InteractionResult, SpaceProtocol, Zone } from '@impartation/shared';
import type { ModalControls, ModalHost, ModalSize } from '../overlay/modalHost';
import type { SurfacePlacement } from '../overlay/surfaceHost';
import type { InteractionSurfaces } from './surfaces';
import type { InteractionHandler, ZoneEntry } from './dispatcher';

export function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
}

export interface ModalInteractionConfig {
  id: string;
  label: string;
  icon: string;
  title: string;
  panelId: string;
  size?: ModalSize;
  modernPlacement?: (zone: Zone) => SurfacePlacement;
}

export abstract class ModalInteraction implements InteractionHandler {
  protected current?: Zone;
  protected connected = true;
  protected pending = false;
  protected disposed = false;
  private open = false;
  private mounted = false;
  private modalControls?: ModalControls;
  private entriesChangedListener = () => {};
  private readonly renderState = () => {
    if (!this.disposed && this.mounted) {
      this.render();
    }
  };

  constructor(
    protected room: Room<SpaceProtocol>,
    protected modalHost: ModalHost | InteractionSurfaces,
    private config: ModalInteractionConfig,
  ) {
    room.onStateChange(this.renderState);
  }

  setZone(zone: Zone | undefined) {
    const changed = this.current !== zone;
    this.current = zone;
    if (!zone) {
      this.open = false;
      this.modalHost.close(this.config.id);
    } else if (changed && this.mounted) {
      this.setStatus('');
      this.render();
    }
    this.entriesChanged();
  }

  zoneEntries(): ZoneEntry[] {
    return !this.disposed && this.current
      ? [{
          id: this.config.id,
          label: this.config.label,
          icon: this.config.icon,
          panelId: this.config.panelId,
          pressed: this.open,
          disabled: !this.connected,
        }]
      : [];
  }

  activateZoneEntry(id: string) {
    if (id !== this.config.id || !this.current || !this.connected || this.disposed) return;
    if (this.open || this.modalHost.isOpen(this.config.id)) {
      this.modalHost.close(this.config.id);
    } else {
      this.openModal();
    }
  }

  onZoneEntriesChanged(listener: () => void) {
    if (!this.disposed) this.entriesChangedListener = listener;
  }

  setConnected(value: boolean) {
    this.connected = value;
    if (!value) {
      this.open = false;
      this.modalHost.close(this.config.id);
    } else if (this.mounted) {
      this.render();
    }
    this.entriesChanged();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.entriesChangedListener = () => {};
    this.room.onStateChange.remove(this.renderState);
    this.current = undefined;
    this.open = false;
    this.modalHost.close(this.config.id);
  }

  protected abstract mount(body: HTMLElement, controls: ModalControls): (() => void) | void;
  protected abstract render(): void;

  protected entriesChanged() {
    if (!this.disposed) this.entriesChangedListener();
  }

  protected setStatus(message: string) {
    this.modalControls?.setStatus(message);
  }

  protected async run(request: () => Promise<InteractionResult>, onSuccess?: () => void) {
    if (!this.connected || this.pending || this.disposed || !this.current) return;
    const zone = this.current;
    this.pending = true;
    this.setStatus('');
    if (this.mounted) this.render();
    try {
      const result = await request();
      if (this.disposed || this.current !== zone) return;
      this.setStatus(result.message);
      if (result.ok) onSuccess?.();
    } catch {
      if (!this.disposed && this.current === zone) {
        this.setStatus('操作失败，请检查连接后重试');
      }
    } finally {
      this.pending = false;
      if (!this.disposed && this.mounted) this.render();
    }
  }

  private openModal() {
    if (this.disposed || !this.connected || !this.current) return;
    const zone = this.current;
    this.modalHost.open({
      id: this.config.id,
      panelId: this.config.panelId,
      title: this.config.title,
      size: this.config.size ?? 'md',
      mount: (body, controls) => {
        this.open = true;
        this.mounted = true;
        this.modalControls = controls;
        let cleanup: (() => void) | void;
        try {
          cleanup = this.mount(body, controls);
          this.render();
        } catch (error) {
          this.open = false;
          this.mounted = false;
          this.modalControls = undefined;
          throw error;
        }
        return () => {
          this.mounted = false;
          this.modalControls = undefined;
          cleanup?.();
        };
      },
      onClose: () => {
        this.open = false;
        this.mounted = false;
        this.modalControls = undefined;
        this.entriesChanged();
      },
    }, this.config.modernPlacement?.(zone), zone);
    this.entriesChanged();
  }
}

export { ModalInteraction as PanelInteraction };
