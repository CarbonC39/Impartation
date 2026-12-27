import type { Zone } from '@impartation/shared';
import type { ModalHost, ModalOpenOptions } from '../overlay/modalHost';
import type { SurfaceHost, SurfacePlacement } from '../overlay/surfaceHost';
import type { FeelLabStore } from './feelLab';
import { zoneAnchorPoint } from './targeting';

/** Keeps the existing handler mount/cleanup contract across both experiment modes. */
export class InteractionSurfaces {
  private context?: { zone: Zone; id: string };

  constructor(private feelLab: FeelLabStore, private modal: ModalHost, private surface: SurfaceHost) {}

  isModern(): boolean { return this.feelLab.get().surfaceStyle === 'modern'; }

  open(options: ModalOpenOptions, placement?: SurfacePlacement, zone?: Zone): void {
    if (!placement || !this.isModern()) {
      this.surface.close();
      this.modal.open(options);
      return;
    }
    this.modal.close();
    this.context = zone ? { zone, id: options.id } : undefined;
    this.surface.open({ ...options, ...placement });
  }

  activeZone(): Zone | undefined {
    return this.context && this.surface.isOpen(this.context.id) ? this.context.zone : undefined;
  }

  close(id?: string): boolean {
    const closed = this.surface.close(id);
    return this.modal.close(id) || closed;
  }

  isOpen(id: string): boolean { return this.surface.isOpen(id) || this.modal.isOpen(id); }

  setSuppressed(id: string, suppressed: boolean): void {
    if (this.surface.isOpen(id)) this.surface.setSuppressed(suppressed);
    if (this.modal.isOpen(id)) this.modal.setSuppressed(suppressed);
  }
}

export function zonePopover(zone: Zone): SurfacePlacement {
  const anchor = zoneAnchorPoint(zone);
  return { mode: 'popover', anchor: { worldX: anchor.x, worldY: anchor.topY } };
}
