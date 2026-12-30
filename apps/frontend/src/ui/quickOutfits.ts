import { APPEARANCE_LAYERS, savedOutfitsSchema, type SavedOutfits } from '@impartation/shared';
import { accountHeaders } from '../identity';
import type { Appearance } from '../wardrobe';
import { createIcon } from './icons';

export interface QuickOutfitsHooks {
  current(): Appearance;
  onSelect(appearance: Appearance, slotIndex: number): Promise<void> | void;
}

export interface QuickOutfitsController {
  refresh(): Promise<void>;
  syncActive(): void;
  clear(): void;
}

function appearancesEqual(a: Appearance, b: Appearance): boolean {
  return APPEARANCE_LAYERS.every(
    layer => a[layer].assetId === b[layer].assetId
      && a[layer].color.toLowerCase() === b[layer].color.toLowerCase(),
  );
}

/**
 * Compact 3-slot Quick Outfit Switcher for the Lobby left profile card.
 * Fetches `/api/me/outfits` and renders clean pill chips (`.imp-outfit-chip`) for
 * saved slots; hides gracefully when signed out or when no outfits are saved yet.
 */
export function mountQuickOutfits(
  container: HTMLElement,
  hooks: QuickOutfitsHooks,
): QuickOutfitsController {
  let slots: SavedOutfits = [null, null, null];
  let requestId = 0;
  let busy = false;

  function syncActive(): void {
    const active = hooks.current();
    const buttons = container.querySelectorAll<HTMLButtonElement>('.imp-outfit-chip');
    for (const button of buttons) {
      const slotIndex = Number(button.dataset.slotIndex);
      const slot = Number.isInteger(slotIndex) ? slots[slotIndex] : null;
      const matches = Boolean(slot && appearancesEqual(active, slot.appearance));
      button.setAttribute('aria-pressed', String(matches));
      button.disabled = busy;
    }
  }

  function render(): void {
    const filled = slots
      .map((slot, index) => (slot ? { slot, index } : null))
      .filter((entry): entry is { slot: NonNullable<SavedOutfits[number]>; index: number } => entry !== null);

    if (filled.length === 0) {
      container.replaceChildren();
      container.hidden = true;
      return;
    }

    const active = hooks.current();
    const chips = filled.map(({ slot, index }) => {
      const name = slot.name.trim() || `造型 ${index + 1}`;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'imp-outfit-chip';
      button.dataset.slotIndex = String(index);
      button.setAttribute('aria-pressed', String(appearancesEqual(active, slot.appearance)));
      button.setAttribute('aria-label', `切换造型：${name}`);
      button.disabled = busy;

      const label = document.createElement('span');
      label.textContent = name;
      button.append(createIcon('shirt', 'imp-icon-xs'), label);

      button.addEventListener('click', () => {
        if (busy) return;
        const generation = requestId;
        busy = true;
        syncActive();
        void Promise.resolve(hooks.onSelect(slot.appearance, index))
          .catch(() => { /* Caller surfaces profile save errors. */ })
          .finally(() => {
            if (generation !== requestId) return;
            busy = false;
            syncActive();
          });
      });

      return button;
    });

    container.hidden = false;
    container.replaceChildren(...chips);
  }

  function clear(): void {
    ++requestId;
    busy = false;
    slots = [null, null, null];
    container.replaceChildren();
    container.hidden = true;
  }

  async function refresh(): Promise<void> {
    const currentRequest = ++requestId;
    try {
      const response = await fetch('/api/me/outfits', {
        credentials: 'include',
        headers: accountHeaders(),
        signal: AbortSignal.timeout(12_000),
      });
      if (currentRequest !== requestId) return;
      if (!response.ok) {
        slots = [null, null, null];
        render();
        return;
      }
      const parsed = savedOutfitsSchema.parse(await response.json());
      if (currentRequest !== requestId) return;
      slots = parsed;
      render();
    } catch {
      if (currentRequest !== requestId) return;
      slots = [null, null, null];
      render();
    }
  }

  container.hidden = true;

  return {
    refresh,
    syncActive,
    clear,
  };
}
