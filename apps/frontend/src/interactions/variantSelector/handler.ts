import type { Room } from '@colyseus/sdk';
import type { SpaceProtocol, WorldMap, Zone } from '@impartation/shared';
import type { ModalControls } from '../../overlay/modalHost';
import type { ToolWindow } from '../../overlay/toolWindow';
import type { SurfaceHost } from '../../overlay/surfaceHost';
import type { InteractionHandler } from '../dispatcher';
import { claimedSelector } from '../targeting';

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
  private readonly renderState = () => this.render();

  constructor(
    private room: Room<SpaceProtocol>,
    private world: () => WorldMap | undefined,
    private surfaceHost: SurfaceHost,
    private pulsePlaced?: (targetId: string, variant: string) => void,
    private toolWindow?: ToolWindow,
  ) {
    room.onStateChange(this.renderState);
    this.render();
  }

  private selector() {
    const player = this.room.state?.players.get(this.room.sessionId);
    return player && claimedSelector(this.world(), player, this.room.state.worldObjects.get(player.mapId), this.room.sessionId);
  }

  private openPanel(): void {
    const selector = this.selector();
    const desk = this.world()?.variantTargets.find(target => target.id === selector?.targetObjectId);
    if (!desk || this.disposed || !this.connected) return;
    this.surfaceHost.open({
      variant: 'compact',
      worldAnchor: desk,
      id: 'variant-selector',
      panelId: 'variant-selector-panel',
      title: '图块选择',
      size: 'sm',
      mount: (body, controls) => {
        const doc = body.ownerDocument ?? document;
        const container = doc.createElement('div');
        container.id = 'variant-body';
        container.className = 'imp-variant-body';

        const choices = doc.createElement('div');
        choices.id = 'variant-choices';
        choices.className = 'map-state-choices imp-variant-choices';
        choices.setAttribute('role', 'group');
        choices.setAttribute('aria-label', '选择图块');

        const clear = doc.createElement('button');
        clear.id = 'variant-clear';
        clear.className = 'secondary imp-variant-clear';
        clear.type = 'button';
        clear.textContent = '清空';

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
    });
  }

  private render() {
    if (this.disposed) return;
    const selector = this.selector();
    const player = this.room.state?.players.get(this.room.sessionId);
    const contextKey = selector && player?.connected && this.connected && !this.toolWindow?.isOpen()
      ? JSON.stringify([player.mapId, selector.id]) : undefined;
    if (this.contextKey !== contextKey) {
      this.contextKey = contextKey;
      this.surfaceHost.close('variant-selector');
      if (contextKey) this.openPanel();
    }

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
        this.mountedView?.controls.setStatus(variant && result.ok ? '' : result.message);
        if (variant && result.ok) this.pulsePlaced?.(selector.targetObjectId, variant);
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

  activate(): boolean {
    if (!this.contextKey || !this.connected || this.disposed || this.toolWindow?.isOpen() || !this.selector()) return false;
    if (!this.surfaceHost.close('variant-selector')) this.openPanel();
    return true;
  }

  setConnected(value: boolean): void {
    this.connected = value;
    this.render();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.room.onStateChange.remove(this.renderState);
    this.surfaceHost.close('variant-selector');
  }
}
