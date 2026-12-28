import type { Zone } from '@impartation/shared';
import type { InteractionHandler } from '../dispatcher';

/** The scene entrance opens the wardrobe flow. */
export class WardrobeInteraction implements InteractionHandler {
  private current?: Zone;
  private connected = true;
  private disposed = false;

  constructor(private openWardrobe: () => void) {}

  setZone(zone: Zone | undefined) {
    this.current = zone;
  }

  activate(): boolean {
    if (!this.current || !this.connected || this.disposed) return false;
    this.openWardrobe();
    return true;
  }

  setConnected(value: boolean) {
    this.connected = value;
  }

  dispose() {
    this.disposed = true;
    this.current = undefined;
  }
}
