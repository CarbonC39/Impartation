import type { Zone } from '@impartation/shared';
import type { ModalHost } from '../../overlay/modalHost';
import type { InteractionHandler, ZoneEntry } from '../dispatcher';

/** The scene entrance closes any open modal and directly opens the wardrobe flow. */
export class WardrobeInteraction implements InteractionHandler {
  private current?: Zone;
  private connected = true;
  private disposed = false;

  constructor(private openWardrobe: () => void, private modalHost?: ModalHost) {}

  setZone(zone: Zone | undefined) {
    this.current = zone;
  }

  zoneEntries(): ZoneEntry[] {
    return !this.disposed && this.current
      ? [{ id: 'wardrobe', label: '更衣处', icon: 'wardrobe', pressed: false, disabled: !this.connected }]
      : [];
  }

  activateZoneEntry(id: string) {
    if (id !== 'wardrobe' || !this.current || !this.connected || this.disposed) return;
    this.modalHost?.close();
    this.openWardrobe();
  }

  setConnected(value: boolean) {
    this.connected = value;
  }

  dispose() {
    this.disposed = true;
    this.current = undefined;
  }
}
