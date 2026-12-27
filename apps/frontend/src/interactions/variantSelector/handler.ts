import type { Room } from '@colyseus/sdk';
import type { SpaceProtocol, WorldMap, Zone } from '@impartation/shared';
import type { ModalControls, ModalHost } from '../../overlay/modalHost';
import type { InteractionSurfaces } from '../surfaces';
import type { InteractionHandler, ZoneEntry } from '../dispatcher';

// Display names for Tiled variant IDs; unknown IDs fall back to the raw name.
const variantLabels: Record<string, string> = { computer: '电脑', book: '书本', 'drawing-board': '画板', empty: '空白' };

interface MountedVariantView {
  choices: HTMLDivElement;
  clear: HTMLButtonElement;
  controls: ModalControls;
  renderedKey?: string;
}

/** Claims come from the server action state; being near the anchor never opens choices. */
export class VariantSelectorInteraction implements InteractionHandler {
  private mountedView?: MountedVariantView;
  private connected = true;
  private pending = false;
  private disposed = false;
  private contextKey?: string;
  private open = false;
  private lastEntrySignature = '';
  private entriesChanged = () => {};
  private readonly renderState = () => this.render();

  constructor(
    private room: Room<SpaceProtocol>,
    private world: () => WorldMap | undefined,
    private modalHost: ModalHost,
    private surfaces?: InteractionSurfaces,
    private pulsePlaced?: (targetId: string, variant: string) => void,
  ) {
    room.onStateChange(this.renderState);
    this.render();
  }

  private selector() {
    const player = this.room.state?.players.get(this.room.sessionId);
    return player && this.world()?.selectors.find(item => item.id === player.actionTargetId && item.action === player.action &&
      this.room.state.worldObjects.get(player.mapId)?.objects.get(item.id)?.occupiedBy === this.room.sessionId);
  }

  private notifyEntriesIfChanged(hasSelector: boolean) {
    const signature = `${hasSelector}:${this.open}:${this.connected}`;
    if (signature !== this.lastEntrySignature) {
      this.lastEntrySignature = signature;
      this.entriesChanged();
    }
  }

  private openModal() {
    if (this.disposed || !this.connected || !this.selector()) return;
    const modern = this.surfaces?.isModern() ?? false;
    const selector = this.selector();
    const desk = modern && this.world()?.variantTargets.find(target => target.id === selector?.targetObjectId);
    const placement = desk ? {
      mode: 'popover' as const, chromeFree: true,
      anchor: { worldX: desk.x + desk.width / 2, worldY: desk.y },
    } : undefined;
    (this.surfaces ?? this.modalHost).open({
      id: 'variant-selector',
      panelId: 'variant-selector-panel',
      title: '图块选择',
      size: 'sm',
      mount: (body, controls) => {
        this.open = true;
        const doc = body.ownerDocument ?? document;
        const container = doc.createElement('div');
        container.id = 'variant-body';

        const choices = doc.createElement('div');
        choices.id = 'variant-choices';
        choices.className = 'map-state-choices';
        choices.setAttribute('role', 'group');
        choices.setAttribute('aria-label', '选择图块');

        const clear = doc.createElement('button');
        clear.id = 'variant-clear';
        clear.className = 'secondary';
        clear.type = 'button';
        clear.textContent = modern ? '清空' : '清除';

        container.append(choices, clear);
        body.append(container);

        const controller = new AbortController();
        const options = { signal: controller.signal };

        choices.addEventListener('click', event => {
          const target = event.target;
          const variant = target instanceof Element
            ? target.closest<HTMLButtonElement>('button[data-variant]')?.dataset.variant
            : undefined;
          if (variant) void this.run(variant);
        }, options);

        clear.addEventListener('click', () => { void this.run(null); }, options);

        this.mountedView = { choices, clear, controls };
        this.render();

        return () => {
          controller.abort();
          this.mountedView = undefined;
        };
      },
      onClose: () => {
        this.open = false;
        this.mountedView = undefined;
        this.notifyEntriesIfChanged(Boolean(!this.disposed && this.selector()));
      },
    }, placement);
    this.notifyEntriesIfChanged(true);
  }

  private render() {
    if (this.disposed) return;
    const selector = this.selector();
    const player = this.room.state?.players.get(this.room.sessionId);
    const modern = this.surfaces?.isModern() ?? false;
    const contextKey = selector && player?.connected && this.connected
      ? JSON.stringify([player.mapId, selector.id, modern]) : undefined;
    if (this.contextKey !== contextKey) {
      this.contextKey = contextKey;
      (this.surfaces ?? this.modalHost).close('variant-selector');
      if (contextKey && modern) this.openModal();
    }

    this.notifyEntriesIfChanged(Boolean(selector));

    const view = this.mountedView;
    if (!selector || !player || !view) return;

    if (view.renderedKey !== contextKey) {
      view.renderedKey = contextKey;
      const doc = view.choices.ownerDocument ?? document;
      view.choices.replaceChildren();
      for (const variant of selector.variants) {
        const button = doc.createElement('button');
        const label = variantLabels[variant] ?? variant;
        button.type = 'button';
        button.className = 'secondary';
        button.dataset.variant = variant;
        button.textContent = label;
        button.title = label;
        button.setAttribute('aria-label', label);
        view.choices.append(button);
      }
    }

    const target = this.room.state.worldObjects.get(player.mapId)?.objects.get(selector.targetObjectId);
    const selected = target?.variant;
    const cleared = target?.variantCleared ?? false;
    for (const button of view.choices.querySelectorAll<HTMLButtonElement>('button[data-variant]')) {
      button.setAttribute('aria-pressed', String(!cleared && button.dataset.variant === selected));
      button.disabled = !this.connected || this.pending || !player.connected || (!cleared && selected === button.dataset.variant);
    }
    view.clear.setAttribute('aria-pressed', String(cleared));
    view.clear.disabled = !this.connected || this.pending || !player.connected || cleared;
  }

  private async run(variant: string | null) {
    const selector = this.selector();
    if (!selector || !this.connected || this.pending || this.disposed) return;
    const contextKey = this.contextKey;
    this.pending = true;
    this.mountedView?.controls.setStatus('');
    this.render();
    try {
      const result = await this.room.request('selectVariant', { selectorId: selector.id, variant });
      if (!this.disposed && this.contextKey === contextKey) {
        this.mountedView?.controls.setStatus(variant && result.ok && this.surfaces?.isModern() ? '' : result.message);
        if (variant && result.ok && this.surfaces?.isModern()) this.pulsePlaced?.(selector.targetObjectId, variant);
      }
    } catch {
      if (!this.disposed && this.contextKey === contextKey) {
        this.mountedView?.controls.setStatus('操作失败，请检查连接后重试');
      }
    } finally {
      this.pending = false;
      if (!this.disposed) this.render();
    }
  }

  setZone(_zone: Zone | undefined) {}

  refreshContext(): void { this.render(); }

  zoneEntries(): ZoneEntry[] {
    return !this.disposed && !this.surfaces?.isModern() && this.selector()
      ? [{
          id: 'variant-selector',
          label: '图块选择',
          icon: 'variant-selector',
          panelId: 'variant-selector-panel',
          pressed: this.open,
          disabled: !this.connected,
        }]
      : [];
  }

  activateZoneEntry(id: string) {
    if (id !== 'variant-selector' || !this.selector() || !this.connected || this.disposed) return;
    if (this.open || (this.surfaces ?? this.modalHost).isOpen('variant-selector')) {
      (this.surfaces ?? this.modalHost).close('variant-selector');
    } else {
      this.openModal();
    }
  }

  onZoneEntriesChanged(listener: () => void) {
    if (!this.disposed) this.entriesChanged = listener;
  }

  setConnected(value: boolean) {
    this.connected = value;
    if (!value) {
      this.open = false;
      (this.surfaces ?? this.modalHost).close('variant-selector');
    }
    this.render();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.entriesChanged = () => {};
    this.room.onStateChange.remove(this.renderState);
    this.open = false;
    (this.surfaces ?? this.modalHost).close('variant-selector');
  }
}
