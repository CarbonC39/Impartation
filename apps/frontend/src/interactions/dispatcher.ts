import { InteractionRegistry, type Zone } from '@impartation/shared';

export interface InteractionHandler {
  setZone(zone: Zone | undefined): void;
  setConnected(value: boolean): void;
  dispose(): void;
  activate?(): boolean;
  refreshContext?(): void;
  label?(zone: Zone): string;
  readonly closeOnExit?: boolean;
}

/** Routes zone and connection changes to each handler, including handlers shared by multiple kinds. */
export class InteractionDispatcher {
  private selected = new Map<InteractionHandler, Zone>();
  private reachable: Zone[] = [];
  private connected = true;
  private disposed = false;
  private readonly handlers: Set<InteractionHandler>;

  constructor(private registry: InteractionRegistry<InteractionHandler>) {
    this.handlers = new Set(registry.values());
  }

  supportsZone(zone: Zone): boolean {
    return Boolean(this.registry.get(zone.kind)?.activate);
  }

  label(zone: Zone): string | undefined {
    return this.registry.get(zone.kind)?.label?.(zone);
  }

  closeOnExit(zone: Zone): boolean {
    return this.registry.get(zone.kind)?.closeOnExit === true;
  }

  activateZone(zone: Zone): boolean {
    const handler = this.registry.get(zone.kind);
    if (!handler?.activate || !this.connected || this.disposed || !this.reachable.includes(zone)) return false;
    if (this.selected.get(handler) !== zone) {
      handler.setZone(undefined);
      this.selected.set(handler, zone);
      handler.setZone(zone);
    }
    return handler.activate();
  }

  activateContext(kind: string): boolean {
    return !this.disposed && this.connected && (this.registry.get(kind)?.activate?.() ?? false);
  }

  refreshContext(): void {
    for (const handler of this.handlers) handler.refreshContext?.();
  }

  setZone(zone: Zone | undefined): void { this.setZones(zone ? [zone] : []); }

  setZones(zones: Zone[], reachable = zones): void {
    this.reachable = reachable;
    for (const handler of this.handlers) {
      const previous = this.selected.get(handler);
      const next = previous && zones.includes(previous) ? previous : zones.find(zone => this.registry.get(zone.kind) === handler);
      if (previous !== next) {
        if (previous) handler.setZone(undefined);
        if (next) {
          this.selected.set(handler, next);
          handler.setConnected(this.connected);
          handler.setZone(next);
        } else this.selected.delete(handler);
      }
    }
  }

  setConnected(value: boolean): void {
    this.connected = value;
    for (const handler of this.handlers) handler.setConnected(value);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const handler of this.handlers) handler.dispose();
    this.selected.clear();
    this.reachable = [];
  }
}
