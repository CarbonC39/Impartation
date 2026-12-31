import { hudBounds } from './hudViewport';
import { readJsonPreference, writePreference } from './preferences';

const LAYOUT_KEY = 'virtual-workspace-chat-layout';
const MIN_WIDTH = 200;
const MIN_LOG = 60;
const compactHud = matchMedia('(max-width: 700px), (pointer: coarse)');

type Layout = { left?: number; bottom?: number; width?: number; height?: number };

/** Chat is bottom-anchored, with a remembered position and expanded size. */
export class ChatLayout {
  private layout: Layout = {};

  constructor(
    private screen: HTMLElement, private card: HTMLElement, handle: HTMLElement, grip: HTMLElement,
    private log: HTMLElement, input: HTMLInputElement, private actionBar: HTMLElement,
  ) {
    const saved = readJsonPreference(LAYOUT_KEY);
    if (saved && typeof saved === 'object') {
      for (const key of ['left', 'bottom', 'width', 'height'] as const) {
        const value = (saved as Record<string, unknown>)[key];
        if (typeof value === 'number' && Number.isFinite(value)) this.layout[key] = value;
      }
    }
    this.track(handle, false);
    this.track(grip, true);
    handle.addEventListener('dblclick', event => {
      if (!(event.target as Element).closest('button')) this.reset();
    });
    input.addEventListener('focus', () => card.setAttribute('data-composing', ''));
    card.addEventListener('focusout', event => {
      if (event.relatedTarget instanceof Node && card.contains(event.relatedTarget)) return;
      card.removeAttribute('data-composing');
      this.refresh();
    });
    const observer = new ResizeObserver(() => this.refresh());
    observer.observe(card);
    observer.observe(actionBar);
    window.addEventListener('resize', () => this.refresh());
    window.visualViewport?.addEventListener('resize', () => this.updateComposerViewport());
    window.visualViewport?.addEventListener('scroll', () => this.updateComposerViewport());
    this.refresh();
    this.updateComposerViewport();
  }

  reset() {
    this.layout = {};
    writePreference(LAYOUT_KEY, '');
    this.card.removeAttribute('data-positioned');
    this.actionBar.style.removeProperty('--chat-action-lift');
    for (const property of ['--chat-left', '--chat-bottom', '--chat-width', '--chat-height']) {
      this.card.style.removeProperty(property);
    }
  }

  private get composerIsExpanded() {
    return compactHud.matches && this.card.hasAttribute('data-composing');
  }

  refresh() {
    const bounds = hudBounds(this.screen);
    const style = this.card.style;
    const { left, bottom, width, height } = this.layout;
    if (width !== undefined) {
      style.setProperty('--chat-width', `${Math.min(Math.max(MIN_WIDTH, width), bounds.right - bounds.left)}px`);
    }
    if (height !== undefined) {
      const maxHeight = Math.max(0, Math.min(window.innerHeight * 0.7, bounds.bottom - bounds.top - 82));
      style.setProperty('--chat-height', `${Math.min(Math.max(MIN_LOG, height), maxHeight)}px`);
    }
    if (left === undefined || bottom === undefined || this.composerIsExpanded) return;
    const rect = this.card.getBoundingClientRect();
    if (!rect.width) return;
    const clampedLeft = Math.min(Math.max(bounds.left, left), Math.max(bounds.left, bounds.right - rect.width));
    const minBottom = window.innerHeight - bounds.bottom;
    const maxBottom = window.innerHeight - bounds.top - rect.height;
    const clampedBottom = Math.min(Math.max(minBottom, bottom), Math.max(minBottom, maxBottom));
    style.setProperty('--chat-left', `${clampedLeft}px`);
    style.setProperty('--chat-bottom', `${clampedBottom}px`);
    this.card.setAttribute('data-positioned', '');
    this.clearActionBar(clampedLeft, window.innerHeight - clampedBottom - rect.height, rect.width, rect.height, bounds.top);
  }

  /** Keep the default action bar accessible when a custom chat position is directly above it. */
  private clearActionBar(left: number, top: number, width: number, height: number, topLimit: number) {
    const action = this.actionBar;
    const style = getComputedStyle(action);
    if (style.position !== 'relative') return;
    const bar = action.getBoundingClientRect();
    const previousLift = parseFloat(style.bottom) || 0;
    const gap = parseFloat(style.getPropertyValue('--hud-gap')) || 0;
    const barTop = bar.top + previousLift;
    const barBottom = bar.bottom + previousLift;
    const overlaps = bar.left < left + width && bar.right > left && barTop < top + height + gap && barBottom > top - gap;
    const availableLift = Math.max(0, barTop - topLimit);
    const lift = overlaps ? Math.min(barBottom - top + gap, availableLift) : 0;
    action.style.setProperty('--chat-action-lift', `${lift}px`);
  }

  private track(target: HTMLElement, resize: boolean) {
    let drag: { id: number; x: number; y: number; start: Required<Layout>; moved: boolean } | undefined;
    target.addEventListener('pointerdown', event => {
      if (drag || event.button !== 0 || (event.target as Element).closest('button') || this.composerIsExpanded) return;
      event.preventDefault();
      const rect = this.card.getBoundingClientRect();
      drag = {
        id: event.pointerId, x: event.clientX, y: event.clientY, moved: false,
        start: { left: rect.left, bottom: window.innerHeight - rect.bottom, width: rect.width, height: this.log.getBoundingClientRect().height },
      };
      try { target.setPointerCapture(event.pointerId); } catch { /* Pointer already released. */ }
      this.card.classList.add('adjusting');
    });
    target.addEventListener('pointermove', event => {
      if (drag?.id !== event.pointerId) return;
      const { start } = drag;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      drag.moved = true;
      if (resize) {
        this.layout = { left: start.left, bottom: start.bottom, width: start.width + dx, height: start.height - dy };
      } else {
        this.layout.left = start.left + dx;
        this.layout.bottom = start.bottom - dy;
      }
      this.refresh();
    });
    target.addEventListener('touchmove', event => {
      if (drag?.moved) event.preventDefault();
    }, { passive: false });
    const end = (event: PointerEvent) => {
      if (drag?.id !== event.pointerId) return;
      if (drag.moved) {
        const rect = this.card.getBoundingClientRect();
        this.layout.left = rect.left;
        this.layout.bottom = window.innerHeight - rect.bottom;
        if (resize) {
          this.layout.width = rect.width;
          this.layout.height = this.log.getBoundingClientRect().height;
        }
        writePreference(LAYOUT_KEY, JSON.stringify(this.layout));
      }
      drag = undefined;
      this.card.classList.remove('adjusting');
    };
    target.addEventListener('pointerup', end);
    target.addEventListener('pointercancel', end);
    target.addEventListener('lostpointercapture', end);
  }

  /** Mobile browsers may shrink or pan the visual viewport with the keyboard open. */
  private updateComposerViewport() {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const style = this.card.style;
    style.setProperty('--chat-viewport-left', `${viewport.offsetLeft}px`);
    style.setProperty('--chat-viewport-right', `${Math.max(0, window.innerWidth - viewport.offsetLeft - viewport.width)}px`);
    style.setProperty('--chat-viewport-bottom', `${Math.max(0, window.innerHeight - viewport.offsetTop - viewport.height)}px`);
    style.setProperty('--chat-viewport-height', `${viewport.height}px`);
  }
}
