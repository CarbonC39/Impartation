import type { WorldOverlayHost } from '../overlay/worldOverlayHost';
import { zoneLabels } from './labels';
import type { TargetCandidate } from './targeting';
import type { Zone } from '@impartation/shared';

const namedProps: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  attachment: {
    'food-west': '点心', 'food-east': '点心', 'drink-west': '饮料', 'drink-east': '饮料',
    'crown-west': '皇冠', 'crown-east': '皇冠',
  },
  web: {
    'lounge-screen': '放映', 'shared-canvas': '白板', 'shared-document': '文档',
    'shared-drawing': '画板', nekobrowser: '浏览器',
  },
};

function labelFor(target: TargetCandidate, handlerLabel: (zone: Zone) => string | undefined): string {
  if (target.kind === 'seat') return '坐下';
  const { id, kind } = target.zone;
  const label = handlerLabel(target.zone);
  if (label && label !== zoneLabels[kind]) return label;
  return namedProps[kind]?.[id] ?? label ?? zoneLabels[kind] ?? id;
}

export class WorldPrompts {
  private readonly captionLabel: HTMLElement;
  private readonly whisper: HTMLElement;
  private target?: TargetCandidate;
  private whisperTarget?: TargetCandidate;
  private whisperTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private overlays: WorldOverlayHost,
    private caption: HTMLButtonElement,
    private cycle: HTMLButtonElement,
    private handlerLabel: (zone: Zone) => string | undefined,
    activate: (target: TargetCandidate) => void,
    cycleTarget: () => void,
  ) {
    cycle.addEventListener('click', () => {
      cycleTarget();
      cycle.blur();
    });
    this.captionLabel = caption.querySelector('span')!;
    this.whisper = caption.ownerDocument.createElement('span');
    this.whisper.id = 'world-whisper';
    this.whisper.setAttribute('role', 'status');
    caption.addEventListener('click', () => {
      if (this.target) activate(this.target);
      caption.blur();
    });
  }

  render(target?: TargetCandidate, index = 0, count = 0): void {
    this.cycle.hidden = count < 2;
    if (count > 1) {
      const position = `${index + 1}/${count} ⇄`;
      if (this.cycle.textContent !== position) this.cycle.textContent = position;
    }
    if (this.target === target) return;
    this.target = target;
    this.caption.hidden = !target;
    if (!target) return;
    const label = labelFor(target, this.handlerLabel);
    if (this.captionLabel.textContent !== label) this.captionLabel.textContent = label;
  }

  showWhisper(target: TargetCandidate, message: string, duration: number): void {
    clearTimeout(this.whisperTimer);
    this.whisperTarget = target;
    this.whisper.textContent = message;
    this.overlays.setAnchor(this.whisper.id, {
      element: this.whisper, worldX: target.center.x, worldY: target.anchorBox.y, offsetY: -8, clampToViewport: true,
    });
    this.overlays.sync();
    this.whisperTimer = setTimeout(() => this.clearWhisper(), duration);
  }

  retainWhisper(targets: readonly TargetCandidate[]): void {
    if (this.whisperTarget && !targets.includes(this.whisperTarget)) this.clearWhisper();
  }

  clearWhisper(): void {
    this.whisperTarget = undefined;
    clearTimeout(this.whisperTimer);
    this.overlays.removeAnchor(this.whisper.id);
  }

  clear(): void {
    this.render();
    this.clearWhisper();
  }
}
