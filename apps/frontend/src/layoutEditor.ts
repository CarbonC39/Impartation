import { FloatingPosition } from './floatingPosition';
import { hudBounds } from './hudViewport';
import { setRangeFill } from './range';
import { PAD_SCALE_MAX, PAD_SCALE_MIN, type TouchPad } from './touchPad';

type Elements = {
  panel: HTMLElement; scale: HTMLInputElement; scaleValue: HTMLOutputElement;
  reset: HTMLButtonElement; done: HTMLButtonElement; actionBar: HTMLElement;
};

/**
 * Touch layout editor: resize the direction pad and drag the pad and the action bar anywhere.
 * While editing, controls are drag handles only, so nothing walks or triggers an action.
 */
export class LayoutEditor {
  readonly actionBar: FloatingPosition;
  private editing = false;

  constructor(private elements: Elements, private pad: TouchPad, private screen: HTMLElement) {
    this.actionBar = new FloatingPosition(elements.actionBar, 'virtual-workspace-action-bar', screen);
    elements.scale.min = String(PAD_SCALE_MIN * 100);
    elements.scale.max = String(PAD_SCALE_MAX * 100);
    elements.scale.addEventListener('input', () => {
      pad.setScale(Number(elements.scale.value) / 100);
      this.showScale();
    });
    elements.scale.addEventListener('change', () => this.placePanel());
    elements.reset.addEventListener('click', () => {
      pad.reset();
      this.actionBar.reset();
      this.syncScale();
      this.placePanel();
    });
    elements.done.addEventListener('click', () => this.close());
    window.addEventListener('keydown', event => { if (this.editing && event.key === 'Escape') this.close(); });

    // Capture phase, so the bar's own buttons never see presses made while editing.
    const bar = elements.actionBar;
    const observer = new ResizeObserver(() => this.placePanel());
    observer.observe(bar);
    observer.observe(pad.position.element);
    window.addEventListener('resize', () => this.placePanel());
    bar.addEventListener('pointerdown', event => {
      if (!this.editing) return;
      event.preventDefault();
      event.stopPropagation();
      this.actionBar.begin(event);
    }, true);
    bar.addEventListener('pointermove', event => { if (this.editing) this.actionBar.move(event); }, true);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      bar.addEventListener(type, event => { if (this.editing && this.actionBar.end(event)) this.placePanel(); }, true);
      pad.position.element.addEventListener(type, () => this.placePanel());
    }
    bar.addEventListener('click', event => { if (this.editing) { event.preventDefault(); event.stopPropagation(); } }, true);
  }

  get isEditing() { return this.editing; }

  open() {
    if (this.editing) return;
    this.editing = true;
    this.pad.setEditing(true);
    this.syncScale();
    document.body.classList.add('layout-editing');
    this.elements.panel.hidden = false;
    this.placePanel();
    this.elements.done.focus();
  }

  close() {
    if (!this.editing) return;
    this.editing = false;
    this.pad.setEditing(false);
    document.body.classList.remove('layout-editing');
    this.elements.panel.hidden = true;
  }

  /** Re-applies saved positions once the map is visible. */
  refresh() { this.actionBar.apply(); }

  /** Prefer the top of the map, moving the editor when saved controls occupy that space. */
  private placePanel() {
    if (!this.editing || this.elements.scale.matches(':active')) return;
    const pad = this.pad.position.element;
    const bar = this.elements.actionBar;
    if (pad.classList.contains('dragging') || bar.classList.contains('dragging')) return;
    const controls = [pad, bar].map(control => control.getBoundingClientRect()).filter(rect => rect.width);
    const { panel } = this.elements;
    const { width, height } = panel.getBoundingClientRect();
    const bounds = hudBounds(this.screen);
    const maxLeft = Math.max(bounds.left, bounds.right - width);
    const maxTop = Math.max(bounds.top, bounds.bottom - height);
    const lefts = [(bounds.left + maxLeft) / 2, bounds.left, maxLeft];
    const tops = [Math.min(bounds.top + 84, maxTop), bounds.top, maxTop];
    const gap = 8;
    for (const rect of controls) {
      lefts.push(rect.left - width - gap, rect.right + gap);
      tops.push(rect.top - height - gap, rect.bottom + gap);
    }

    let best = { left: lefts[0], top: tops[0], overlap: Infinity };
    for (const top of tops) {
      if (top < bounds.top || top > maxTop) continue;
      for (const left of lefts) {
        if (left < bounds.left || left > maxLeft) continue;
        const overlap = controls.reduce((area, rect) => area +
          Math.max(0, Math.min(left + width, rect.right + gap) - Math.max(left, rect.left - gap)) *
          Math.max(0, Math.min(top + height, rect.bottom + gap) - Math.max(top, rect.top - gap)), 0);
        if (overlap < best.overlap) best = { left, top, overlap };
      }
    }
    panel.style.left = `${best.left}px`;
    panel.style.top = `${best.top}px`;
  }

  private syncScale() {
    this.elements.scale.value = String(Math.round(this.pad.scale * 100));
    this.showScale();
  }

  private showScale() {
    this.elements.scaleValue.value = `${this.elements.scale.value}%`;
    setRangeFill(this.elements.scale);
  }
}
