import type { WorldOverlayHost } from '../overlay/worldOverlayHost';
import { zoneLabels } from './labels';
import type { TargetCandidate } from './targeting';
import type { Point } from '@impartation/shared';

const namedProps: Readonly<Record<string, string>> = {
  'food-west': '点心', 'food-east': '点心', 'drink-west': '饮料', 'drink-east': '饮料',
  'crown-west': '皇冠', 'crown-east': '皇冠',
  'lounge-screen': '放映', 'shared-canvas': '白板', 'shared-document': '文档',
  'shared-drawing': '画板', nekobrowser: '浏览器',
};

function labelFor(target: TargetCandidate): string {
  if (target.kind === 'seat') return '坐下';
  const { id, kind } = target.zone;
  return namedProps[id] ?? zoneLabels[kind] ?? id;
}

export class WorldPrompts {
  private readonly captionLabel: HTMLElement;
  private readonly whisper: HTMLElement;
  private target?: TargetCandidate;
  private whisperTimer?: ReturnType<typeof setTimeout>;

  constructor(private overlays: WorldOverlayHost, private caption: HTMLButtonElement, activate: (target: TargetCandidate) => void) {
    this.captionLabel = caption.querySelector('span')!;
    this.whisper = caption.ownerDocument.createElement('span');
    this.whisper.id = 'world-whisper';
    this.whisper.setAttribute('role', 'status');
    caption.addEventListener('click', () => {
      if (this.target) activate(this.target);
      caption.blur();
    });
  }

  render(target?: TargetCandidate): void {
    this.target = target;
    this.caption.hidden = !target;
    if (!target) return;
    const label = labelFor(target);
    if (this.captionLabel.textContent !== label) this.captionLabel.textContent = label;
  }

  showWhisper(anchor: Point, message: string, duration: number): void {
    clearTimeout(this.whisperTimer);
    this.whisper.textContent = message;
    this.overlays.setAnchor(this.whisper.id, {
      element: this.whisper, worldX: anchor.x, worldY: anchor.y, offsetY: -8, clampToViewport: true,
    });
    this.overlays.sync();
    this.whisperTimer = setTimeout(() => this.overlays.removeAnchor(this.whisper.id), duration);
  }

  clear(): void {
    this.render();
    clearTimeout(this.whisperTimer);
    this.overlays.removeAnchor(this.whisper.id);
  }
}
