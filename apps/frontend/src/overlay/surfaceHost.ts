import type { Point, Rect, Zone } from '@impartation/shared';
import { createIcon } from '../ui/icons.js';
import type { ModalControls, ModalOpenOptions, ModalSize } from './modalHost.js';

interface SurfaceControls extends ModalControls {
  setSize(size: ModalSize): void;
}

export type SurfaceOpenOptions = Omit<ModalOpenOptions, 'mount'> & {
  variant: 'window' | 'compact';
  worldAnchor: Rect;
  zone?: Zone;
  mount: (body: HTMLElement, controls: SurfaceControls) => (() => void) | void;
};

type ProjectBox = (anchor: Rect) => {
  left: number; right: number; top: number; bottom: number; centerX: number; centerY: number;
} | undefined;

interface ActiveSurface {
  options: SurfaceOpenOptions;
  element: HTMLElement;
  body: HTMLElement;
  detached?: Point;
  placement?: 'above' | 'below' | 'bottom';
  unclampedHeight?: number;
  keepBottomWhileOccluded?: boolean;
  drag: AbortController;
  cleanup?: () => void;
}

const CARET_GAP = 10;
const FLIP_HYSTERESIS = 12;
const VIEWPORT_MARGIN = 12;
const PREFERRED_BOTTOM_CLEARANCE = 84;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

export class SurfaceHost {
  private active?: ActiveSurface;

  constructor(
    private host: HTMLElement,
    private hudBottom: () => number,
    private beforeOpen: () => void,
  ) {}

  anchorForZone(zone: Zone): Rect {
    if (!zone.visual) throw new Error(`Missing visual for interaction ${zone.id}`);
    return zone.visual;
  }

  open(options: SurfaceOpenOptions): void {
    const previous = this.active;
    const sameZone = options.zone && previous?.options.zone === options.zone && previous.options.id === options.id;
    this.close();
    this.beforeOpen();
    const doc = this.host.ownerDocument;
    const compact = options.variant === 'compact';
    const element = doc.createElement('section');
    element.className = `interaction-surface interaction-surface-${options.variant}`;
    element.dataset.size = options.size ?? 'md';
    if (options.panelId) element.id = options.panelId;
    if (options.zone) element.dataset.zoneId = options.zone.id;
    element.setAttribute('role', compact ? 'toolbar' : 'dialog');
    element.style.visibility = 'hidden';

    const header = doc.createElement('header');
    const title = doc.createElement('strong');
    const subtitle = doc.createElement('small');
    const close = doc.createElement('button');
    close.type = 'button';
    close.className = 'interaction-surface-close';
    close.append(createIcon('x', 'imp-icon-sm'));
    close.setAttribute('aria-label', '关闭');
    header.append(title, subtitle, close);

    const grip = doc.createElement('span');
    grip.className = 'interaction-surface-grip';
    grip.append(createIcon('grip', 'imp-icon-sm'));
    grip.setAttribute('aria-hidden', 'true');

    const body = doc.createElement('div');
    body.className = 'interaction-surface-body';
    const status = doc.createElement('p');
    status.className = 'interaction-surface-status';
    status.setAttribute('role', 'status');
    status.hidden = true;
    if (compact) element.append(grip, body, close, status);
    else element.append(header, body, status);

    const record: ActiveSurface = { options, element, body, drag: new AbortController() };
    if (sameZone) {
      record.placement = previous.placement;
      record.detached = previous.detached;
      record.unclampedHeight = previous.unclampedHeight;
      record.keepBottomWhileOccluded = previous.keepBottomWhileOccluded;
      if (record.detached) element.dataset.detached = 'true';
    }
    const controls: SurfaceControls = {
      setTitle: text => { title.textContent = text; element.setAttribute('aria-label', text); },
      setSubtitle: text => { subtitle.textContent = text ?? ''; subtitle.hidden = !text; },
      setStatus: text => { status.textContent = text; status.hidden = !text; },
      setSize: size => { element.dataset.size = size; },
      close: () => { if (this.active === record) this.close(); },
    };
    controls.setTitle(options.title);
    controls.setSubtitle(options.subtitle);
    close.addEventListener('click', controls.close);
    this.bindDrag(record, compact ? grip : header);

    this.active = record;
    this.host.append(element);
    this.host.hidden = false;
    try {
      const cleanup = options.mount(body, controls);
      if (this.active === record) record.cleanup = cleanup || undefined;
      else cleanup?.();
    } catch (error) {
      if (this.active === record) this.close();
      throw error;
    }
  }

  syncPosition(projectBox: ProjectBox): void {
    const record = this.active;
    if (!record || this.host.hidden || !record.element.offsetWidth) return;
    if (record.detached) {
      this.placeDetached(record, record.detached);
      return;
    }
    const anchor = projectBox(record.options.worldAnchor);
    if (!anchor) return;
    const doc = this.host.ownerDocument;
    const vp = this.visibleViewport();
    const safeTop = Math.max(this.hudBottom(), vp.top) + 8;
    const preferredSafeBottom = vp.top + vp.height - PREFERRED_BOTTOM_CLEARANCE;
    const fallbackSafeBottom = vp.top + vp.height - VIEWPORT_MARGIN;
    const safeLeft = vp.left + VIEWPORT_MARGIN;
    const safeRight = vp.left + vp.width - VIEWPORT_MARGIN;
    const { offsetWidth: width, offsetHeight: height } = record.element;
    const bodyScrollOverflow = Math.max(0, (record.body.scrollHeight || 0) - (record.body.clientHeight || 0));
    const appliedMaxHeight = Number.parseFloat(record.element.style.maxHeight);
    const clampedAtBottom =
      record.placement === 'bottom'
      && Number.isFinite(appliedMaxHeight)
      && height >= appliedMaxHeight - 1;
    const compareHeight =
      bodyScrollOverflow > 0
        ? height + bodyScrollOverflow
        : clampedAtBottom && record.unclampedHeight !== undefined
          ? Math.max(height, record.unclampedHeight)
          : height;
    const spaceAbove = anchor.top - CARET_GAP - safeTop;
    const preferredSpaceBelow = preferredSafeBottom - anchor.bottom - CARET_GAP;
    const fallbackSpaceBelow = fallbackSafeBottom - anchor.bottom - CARET_GAP;
    const spaceBelow =
      spaceAbove < compareHeight && preferredSpaceBelow < compareHeight && fallbackSpaceBelow >= compareHeight
        ? fallbackSpaceBelow
        : preferredSpaceBelow;
    const inVisibleViewport =
      anchor.centerX >= safeLeft &&
      anchor.centerX <= safeRight &&
      anchor.bottom >= safeTop &&
      anchor.top <= fallbackSafeBottom;
    const inLayoutViewport =
      anchor.centerX >= 0 &&
      anchor.centerX <= doc.documentElement.clientWidth &&
      anchor.bottom >= 0 &&
      anchor.top <= doc.documentElement.clientHeight;
    const keyboardOccluded = vp.height < doc.documentElement.clientHeight;
    const focusedEditable = this.hasFocusedEditable(record.element);
    if (inVisibleViewport || !keyboardOccluded) {
      record.keepBottomWhileOccluded = false;
    } else if (inLayoutViewport && focusedEditable) {
      record.keepBottomWhileOccluded = true;
    }
    const keepForFocusedInput =
      !inVisibleViewport
      && inLayoutViewport
      && (focusedEditable || Boolean(record.keepBottomWhileOccluded && keyboardOccluded));

    if (!inVisibleViewport && !keepForFocusedInput) {
      this.close();
      return;
    }

    const maxLeft = Math.max(safeLeft, safeRight - width);
    const left = Math.round(clamp(anchor.centerX - width / 2, safeLeft, maxLeft));

    if (keepForFocusedInput || (spaceAbove < compareHeight && spaceBelow < compareHeight)) {
      if (record.placement !== 'bottom' || bodyScrollOverflow > 0) {
        record.unclampedHeight = compareHeight;
      }
      const fallbackTop = Math.min(safeTop, Math.max(vp.top + 8, fallbackSafeBottom - 120));
      const maxHeight = Math.max(0, Math.floor(fallbackSafeBottom - fallbackTop));
      const renderedHeight = Math.min(height, maxHeight);
      const top = Math.max(fallbackTop, fallbackSafeBottom - renderedHeight);
      record.placement = 'bottom';
      record.element.dataset.placement = 'bottom';
      record.element.style.removeProperty('--bubble-caret-x');
      record.element.style.maxHeight = `${maxHeight}px`;
      this.place(record.element, left, top);
      return;
    }

    const stayBelow = record.placement === 'below' && spaceBelow >= compareHeight && spaceAbove < compareHeight + FLIP_HYSTERESIS;
    const placement = spaceAbove >= compareHeight && !stayBelow ? 'above' : 'below';
    const top = placement === 'above' ? anchor.top - CARET_GAP - height : anchor.bottom + CARET_GAP;
    const caretX = Math.round(clamp(anchor.centerX - left, 18, Math.max(18, width - 18)));
    record.placement = placement;
    record.unclampedHeight = height;
    record.element.dataset.placement = placement;
    record.element.style.removeProperty('max-height');
    record.element.style.setProperty('--bubble-caret-x', `${caretX}px`);
    this.place(record.element, left, top);
  }

  private visibleViewport(): { left: number; top: number; width: number; height: number } {
    const doc = this.host.ownerDocument;
    const docWidth = doc.documentElement.clientWidth;
    const docHeight = doc.documentElement.clientHeight;
    const viewport = doc.defaultView?.visualViewport;
    if (!viewport) return { left: 0, top: 0, width: docWidth, height: docHeight };
    const left = Math.max(0, viewport.offsetLeft);
    const top = Math.max(0, viewport.offsetTop);
    return {
      left,
      top,
      width: Math.max(0, Math.min(docWidth - left, viewport.width)),
      height: Math.max(0, Math.min(docHeight - top, viewport.height)),
    };
  }

  private hasFocusedEditable(element: HTMLElement): boolean {
    let active = this.host.ownerDocument.activeElement;
    if (!active || !element.contains(active)) return false;
    while (active && 'shadowRoot' in active && active.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    const tag = active.tagName.toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean((active as HTMLElement).isContentEditable);
  }

  private place(element: HTMLElement, x: number, y: number): void {
    element.style.left = `${Math.round(x)}px`;
    element.style.top = `${Math.round(y)}px`;
    element.style.visibility = '';
  }

  private placeDetached(record: ActiveSurface, point: Point): void {
    const vp = this.visibleViewport();
    const { element } = record;
    const maxX = Math.max(vp.left + 8, vp.left + vp.width - element.offsetWidth - 8);
    const maxY = Math.max(vp.top + 8, vp.top + vp.height - element.offsetHeight - 8);
    record.detached = {
      x: clamp(point.x, vp.left + 8, maxX),
      y: clamp(point.y, vp.top + 8, maxY),
    };
    this.place(element, record.detached.x, record.detached.y);
  }

  private bindDrag(record: ActiveSurface, handle: HTMLElement): void {
    const { element } = record;
    const options = { signal: record.drag.signal };
    let press: { id: number; x: number; y: number; moving: boolean } | undefined;
    handle.classList.add('floating-drag-handle');
    handle.addEventListener('pointerdown', event => {
      if (press || event.button !== 0 || (event.target instanceof Element && event.target.closest('button'))) return;
      handle.setPointerCapture(event.pointerId);
      press = { id: event.pointerId, x: event.clientX, y: event.clientY, moving: false };
      event.preventDefault();
    }, options);
    handle.addEventListener('pointermove', event => {
      if (press?.id !== event.pointerId || this.host.hidden) return;
      const dx = event.clientX - press.x;
      const dy = event.clientY - press.y;
      if (!press.moving && Math.hypot(dx, dy) < 3) return;
      const origin = record.detached ?? { x: element.offsetLeft, y: element.offsetTop };
      press.moving = true;
      press.x = event.clientX;
      press.y = event.clientY;
      element.dataset.detached = 'true';
      delete element.dataset.placement;
      element.style.removeProperty('max-height');
      record.placement = undefined;
      record.unclampedHeight = undefined;
      record.keepBottomWhileOccluded = false;
      handle.classList.add('is-dragging');
      this.placeDetached(record, { x: origin.x + dx, y: origin.y + dy });
    }, options);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      handle.addEventListener(type, event => {
        if (press?.id !== event.pointerId) return;
        press = undefined;
        handle.classList.remove('is-dragging');
      }, options);
    }
    element.ownerDocument.defaultView?.addEventListener('resize', () => {
      if (!this.host.hidden && record.detached) this.placeDetached(record, record.detached);
    }, options);
  }

  close(expectedId?: string): boolean {
    const record = this.active;
    if (!record || (expectedId !== undefined && record.options.id !== expectedId)) return false;
    this.active = undefined;
    record.drag.abort();
    try {
      record.cleanup?.();
    } finally {
      record.element.remove();
      if (!this.active) this.host.hidden = true;
      record.options.onClose?.();
    }
    return true;
  }

  isOpen(id?: string): boolean { return id === undefined ? Boolean(this.active) : this.active?.options.id === id; }
  activeZone(): Zone | undefined { return this.active?.options.zone; }
  isBlockingMapInput(): boolean { return false; }

  setSuppressed(id: string, suppressed: boolean): void {
    if (this.isOpen(id)) this.host.hidden = suppressed;
  }
}
