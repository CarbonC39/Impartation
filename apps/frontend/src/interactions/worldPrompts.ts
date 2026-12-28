import type { WorldOverlayHost } from '../overlay/worldOverlayHost';
import { zoneLabels } from './labels';
import type { PromptStyleMode } from './feelLab';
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
  private readonly hotspot: HTMLButtonElement;
  private readonly hotspotLabel: HTMLElement;
  private readonly hoverTag: HTMLElement;
  private readonly whisper: HTMLElement;
  private captionTarget?: TargetCandidate;
  private hoverTarget?: TargetCandidate;
  private hotspotTarget?: TargetCandidate;
  private whisperTimer?: ReturnType<typeof setTimeout>;

  constructor(private overlays: WorldOverlayHost, private caption: HTMLButtonElement, activate: (target: TargetCandidate) => void) {
    const doc = caption.ownerDocument;
    this.captionLabel = caption.querySelector('span')!;
    this.hotspot = doc.createElement('button');
    this.hotspot.id = 'world-hotspot';
    this.hotspot.type = 'button';
    this.hotspotLabel = doc.createElement('span');
    this.hotspot.append(this.hotspotLabel);
    this.hoverTag = doc.createElement('span');
    this.hoverTag.id = 'world-hover-tag';
    this.whisper = doc.createElement('span');
    this.whisper.id = 'world-whisper';
    this.whisper.setAttribute('role', 'status');
    caption.addEventListener('click', () => {
      if (this.captionTarget) activate(this.captionTarget);
      caption.blur();
    });
    this.hotspot.addEventListener('click', () => {
      if (this.hotspotTarget) activate(this.hotspotTarget);
      this.hotspot.blur();
    });
  }

  render(style?: PromptStyleMode, primary?: TargetCandidate, hover?: TargetCandidate): void {
    const captionTarget = style === 'caption' ? primary : undefined;
    const hotspotTarget = style === 'hotspot' ? primary : undefined;
    const hoverTarget = style === 'hover-only' ? hover : undefined;
    this.captionTarget = captionTarget;
    this.caption.hidden = !captionTarget;
    if (captionTarget) {
      const label = labelFor(captionTarget);
      if (this.captionLabel.textContent !== label) this.captionLabel.textContent = label;
    }
    if (hotspotTarget !== this.hotspotTarget) {
      this.hotspotTarget = hotspotTarget;
      if (hotspotTarget) {
        const label = labelFor(hotspotTarget);
        this.hotspotLabel.textContent = label;
        this.hotspot.setAttribute('aria-label', label);
        this.at(this.hotspot, hotspotTarget.anchor, true, -1);
      } else {
        this.overlays.removeAnchor(this.hotspot.id);
      }
    }
    if (hoverTarget !== this.hoverTarget) {
      this.hoverTarget = hoverTarget;
      if (hoverTarget) {
        this.hoverTag.textContent = [...labelFor(hoverTarget)].slice(0, 4).join('');
        this.at(this.hoverTag, hoverTarget.anchor);
      } else {
        this.overlays.removeAnchor(this.hoverTag.id);
      }
    }
  }

  showWhisper(anchor: Point, message: string, duration: number): void {
    clearTimeout(this.whisperTimer);
    this.whisper.textContent = message;
    this.at(this.whisper, anchor, false, -22);
    this.overlays.sync();
    this.whisperTimer = setTimeout(() => this.overlays.removeAnchor(this.whisper.id), duration);
  }

  clear(): void {
    this.render();
    clearTimeout(this.whisperTimer);
    this.overlays.removeAnchor(this.whisper.id);
  }

  private at(element: HTMLElement, point: Point, interactive = false, offsetY = -8): void {
    this.overlays.setAnchor(element.id, {
      element, worldX: point.x, worldY: point.y, interactive, offsetY, clampToViewport: true,
    });
  }
}
