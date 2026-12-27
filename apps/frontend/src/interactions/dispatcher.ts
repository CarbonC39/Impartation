import { InteractionRegistry, type Zone } from '@impartation/shared';
import { createInteractionIcon } from './icons.js';
import { animateIconIn, animateIconOut, animateEntryLayout } from './entryMotion.js';

export type ZoneEntry = { id: string; label: string; icon: string; panelId?: string; pressed?: boolean; disabled?: boolean };
export interface InteractionHandler {
  setZone(zone: Zone | undefined): void;
  setConnected(value: boolean): void;
  dispose(): void;
  refreshContext?(): void;
  setZoneReachable?(reachable: boolean): void;
  closeDropdown?(): boolean;
  zoneEntries?(): ZoneEntry[];
  activateZoneEntry?(id: string): void;
  onZoneEntriesChanged?(listener: () => void): void;
}

interface AvailableEntry {
  entry: ZoneEntry;
  activate(): void;
}

interface EntryButtonRecord {
  button: HTMLButtonElement;
  slot: HTMLSpanElement;
  keyBadge: HTMLElement;
  iconWrap: HTMLSpanElement;
  labelEl: HTMLSpanElement;
  exit?: Animation;
  activate(): void;
}

/** Routes lifecycle events; the dispatcher has no interaction-specific branches. */
export class InteractionDispatcher implements InteractionHandler {
  private zones: Zone[] = [];
  private selected = new Map<InteractionHandler, Zone>();
  private connected = true;
  private disposed = false;
  private availableEntries = new Map<string, AvailableEntry>();
  private buttons = new Map<string, EntryButtonRecord>();
  private entryListeners = new Set<(count: number) => void>();
  private lastEntryCount = 0;

  constructor(private registry: InteractionRegistry<InteractionHandler>, private entries?: HTMLElement) {
    for (const handler of new Set(registry.values())) handler.onZoneEntriesChanged?.(this.renderEntries);
    this.renderEntries();
  }

  hasEntries(): boolean {
    return this.availableEntries.size > 0;
  }

  activatePrimaryEntry(): boolean {
    if (this.disposed) return false;
    for (const item of this.availableEntries.values()) {
      if (item.entry.disabled) continue;
      item.activate();
      this.renderEntries();
      return true;
    }
    return false;
  }

  supportsZone(zone: Zone): boolean {
    return Boolean(this.registry.get(zone.kind));
  }

  activateZone(zone: Zone): boolean {
    const handler = this.registry.get(zone.kind);
    if (!handler || !this.connected || this.disposed || !this.zones.includes(zone)) return false;
    if (this.selected.get(handler) !== zone) {
      handler.setZone(undefined);
      this.selected.set(handler, zone);
      handler.setZone(zone);
    }
    const entry = handler.zoneEntries?.().find(item => !item.disabled);
    if (!entry || !handler.activateZoneEntry) return false;
    handler.activateZoneEntry(entry.id);
    this.renderEntries();
    return true;
  }

  activateContext(kind: string, id: string): void {
    if (this.connected && !this.disposed) this.registry.get(kind)?.activateZoneEntry?.(id);
  }

  refreshContext(): void {
    for (const handler of new Set(this.registry.values())) handler.refreshContext?.();
    this.renderEntries();
  }

  closeDropdown(): boolean {
    for (const handler of new Set(this.registry.values())) if (handler.closeDropdown?.()) return true;
    return false;
  }

  onEntriesChanged(listener: (count: number) => void): () => void {
    this.entryListeners.add(listener);
    return () => {
      this.entryListeners.delete(listener);
    };
  }

  private renderEntries = () => {
    if (this.disposed) return;
    const available = new Map<string, AvailableEntry>();
    for (const handler of new Set(this.registry.values())) {
      const zones = this.zones.filter(zone => this.registry.get(zone.kind) === handler);
      for (const entry of handler.zoneEntries?.() ?? []) {
        if (zones.length <= 1) {
          available.set(entry.id, { entry, activate: () => handler.activateZoneEntry?.(entry.id) });
          continue;
        }
        // A handler owns one modal; each overlapping source gets an entry selecting its context.
        for (const zone of zones) {
          const id = JSON.stringify([entry.id, zone.id]);
          available.set(id, {
            entry: {
              ...entry,
              id,
              label: `${entry.label} · ${zone.id}`,
              pressed: this.selected.get(handler) === zone && entry.pressed,
            },
            activate: () => {
              if (this.selected.get(handler) !== zone) {
                handler.setZone(undefined);
                this.selected.set(handler, zone);
                handler.setZone(zone);
              }
              handler.activateZoneEntry?.(entry.id);
            },
          });
        }
      }
    }

    this.availableEntries = available;

    if (this.entries) {
      this.reconcileButtons(this.entries, available);
    }

    const nextCount = available.size;
    if (nextCount !== this.lastEntryCount) {
      this.lastEntryCount = nextCount;
      for (const listener of [...this.entryListeners]) {
        listener(nextCount);
      }
    }
  };

  private reconcileButtons(container: HTMLElement, available: Map<string, AvailableEntry>): void {
    let primaryId: string | undefined;
    for (const [id, item] of available) {
      if (!item.entry.disabled) {
        primaryId = id;
        break;
      }
    }

    for (const [id, record] of this.buttons) {
      if (available.has(id)) continue;
      if (record.exit) continue;
      record.exit = animateIconOut(record.button);
      record.button.disabled = true;
      record.button.setAttribute('aria-hidden', 'true');
      const exit = record.exit;
      const remove = () => {
        if (this.disposed || this.buttons.get(id) !== record || record.exit !== exit) return;
        animateEntryLayout(container, () => record.slot.remove());
        this.buttons.delete(id);
      };
      if (exit) exit.onfinish = remove; else remove();
    }

    const doc = container.ownerDocument ?? document;
    const orderedIds = [...available.keys()];

    for (let index = 0; index < orderedIds.length; index++) {
      const id = orderedIds[index]!;
      const { entry, activate } = available.get(id)!;
      let record = this.buttons.get(id);
      if (!record) {
        const button = doc.createElement('button');
        button.type = 'button';
        button.className = 'world-prompt-pill map-state-icon';
        button.dataset.zoneEntry = id;

        const keyBadge = doc.createElement('kbd');
        keyBadge.className = 'world-prompt-key';
        keyBadge.setAttribute('aria-hidden', 'true');
        keyBadge.textContent = 'E';

        const iconWrap = doc.createElement('span');
        iconWrap.className = 'world-prompt-icon';
        iconWrap.setAttribute('aria-hidden', 'true');

        const labelEl = doc.createElement('span');
        labelEl.className = 'world-prompt-label';

        button.append(iconWrap, labelEl);

        const slot = doc.createElement('span');
        slot.className = 'zone-entry-slot';
        slot.append(button);

        button.addEventListener('click', () => {
          this.buttons.get(id)?.activate();
          this.renderEntries();
          button.blur();
        });

        record = { button, slot, keyBadge, iconWrap, labelEl, activate };
        this.buttons.set(id, record);

        let anchorSlot: HTMLSpanElement | null = null;
        for (let next = index + 1; next < orderedIds.length; next++) {
          const candidate = this.buttons.get(orderedIds[next]!);
          if (candidate && candidate.slot.parentElement === container) {
            anchorSlot = candidate.slot;
            break;
          }
        }
        animateEntryLayout(container, () => {
          if (anchorSlot) {
            container.insertBefore(slot, anchorSlot);
          } else {
            container.append(slot);
          }
        });
        animateIconIn(button);
      }

      if (record.exit) {
        record.exit.cancel();
        record.exit = undefined;
        record.button.removeAttribute('aria-hidden');
        animateIconIn(record.button);
      }

      record.activate = activate;
      const button = record.button;

      const isPrimary = id === primaryId;
      if (isPrimary) {
        if (!record.keyBadge.isConnected) {
          button.prepend(record.keyBadge);
        }
      } else if (record.keyBadge.isConnected) {
        record.keyBadge.remove();
      }

      if (button.dataset.icon !== entry.icon) {
        const icon = createInteractionIcon(entry.icon);
        record.iconWrap.replaceChildren(...(icon ? [icon] : [entry.icon]));
        button.dataset.icon = entry.icon;
      }

      if (record.labelEl.textContent !== entry.label) {
        record.labelEl.textContent = entry.label;
      }

      button.title = entry.label;
      button.setAttribute('aria-label', entry.label);
      if (entry.panelId) {
        button.setAttribute('aria-controls', entry.panelId);
        button.setAttribute('aria-expanded', String(entry.pressed ?? false));
      } else {
        button.removeAttribute('aria-controls');
        button.removeAttribute('aria-expanded');
      }
      button.setAttribute('aria-pressed', String(entry.pressed ?? false));
      button.disabled = entry.disabled ?? false;
    }
  }

  setZone(zone: Zone | undefined) { this.setZones(zone ? [zone] : []); }
  setZones(zones: Zone[], reachableZones = zones) {
    if (zones.length === this.zones.length && zones.every((zone, index) => zone === this.zones[index])) {
      this.syncZoneReachability(reachableZones);
      return;
    }
    this.zones = zones;
    for (const handler of new Set(this.registry.values())) {
      const previous = this.selected.get(handler);
      const next = previous && zones.includes(previous) ? previous : zones.find(zone => this.registry.get(zone.kind) === handler);
      if (previous === next) continue;
      if (previous) handler.setZone(undefined);
      if (next) {
        this.selected.set(handler, next);
        handler.setConnected(this.connected);
        handler.setZone(next);
      } else this.selected.delete(handler);
    }
    this.syncZoneReachability(reachableZones);
    this.renderEntries();
  }

  private syncZoneReachability(reachableZones: Zone[]) {
    for (const [handler, zone] of this.selected) handler.setZoneReachable?.(reachableZones.includes(zone));
  }

  setConnected(value: boolean) {
    this.connected = value;
    for (const handler of new Set(this.registry.values())) handler.setConnected(value);
    this.renderEntries();
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const handler of new Set(this.registry.values())) handler.onZoneEntriesChanged?.(() => {});
    for (const record of this.buttons.values()) {
      record.exit?.cancel();
      record.button.getAnimations().forEach(animation => animation.cancel());
      record.slot.getAnimations().forEach(animation => animation.cancel());
      record.slot.remove();
    }
    this.buttons.clear();
    this.availableEntries.clear();
    for (const handler of new Set(this.registry.values())) handler.dispose();
    this.selected.clear();
    this.zones = [];
    const hadEntries = this.lastEntryCount !== 0;
    this.lastEntryCount = 0;
    const listeners = [...this.entryListeners];
    this.entryListeners.clear();
    if (hadEntries) {
      for (const listener of listeners) {
        listener(0);
      }
    }
  }
}
