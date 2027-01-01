import type { Point, Rect, Zone } from '@impartation/shared';
import { createIcon } from '../ui/icons.js';
import type { ModalControls, ModalOpenOptions, ModalSize } from './modalHost';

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
  detached?: Point;
  placement?: 'above' | 'below';
  drag: AbortController;
  cleanup?: () => void;
}

const CARET_GAP = 10;
const FLIP_HYSTERESIS = 12;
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

    const record: ActiveSurface = { options, element, drag: new AbortController() };
    if (sameZone) {
      record.placement = previous.placement;
      record.detached = previous.detached;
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
    const { clientWidth, clientHeight } = this.host.ownerDocument.documentElement;
    const safeTop = this.hudBottom() + 8;
    const preferredSafeBottom = clientHeight - 84;
    const fallbackSafeBottom = clientHeight - 12;
    const safeLeft = 12;
    const safeRight = clientWidth - 12;
    const { offsetWidth: width, offsetHeight: height } = record.element;
    const spaceAbove = anchor.top - CARET_GAP - safeTop;
    const preferredSpaceBelow = preferredSafeBottom - anchor.bottom - CARET_GAP;
    const fallbackSpaceBelow = fallbackSafeBottom - anchor.bottom - CARET_GAP;
    const spaceBelow =
      spaceAbove < height && preferredSpaceBelow < height && fallbackSpaceBelow >= height
        ? fallbackSpaceBelow
        : preferredSpaceBelow;
    if (anchor.centerX < safeLeft || anchor.centerX > safeRight || anchor.bottom < safeTop || anchor.top > fallbackSafeBottom ||
        (spaceAbove < height && spaceBelow < height)) {
      this.close();
      return;
    }

    const stayBelow = record.placement === 'below' && spaceBelow >= height && spaceAbove < height + FLIP_HYSTERESIS;
    const placement = spaceAbove >= height && !stayBelow ? 'above' : 'below';
    const left = Math.round(clamp(anchor.centerX - width / 2, safeLeft, safeRight - width));
    const top = placement === 'above' ? anchor.top - CARET_GAP - height : anchor.bottom + CARET_GAP;
    const caretX = Math.round(clamp(anchor.centerX - left, 18, width - 18));
    record.placement = placement;
    record.element.dataset.placement = placement;
    record.element.style.setProperty('--bubble-caret-x', `${caretX}px`);
    this.place(record.element, left, top);
  }

  private place(element: HTMLElement, x: number, y: number): void {
    element.style.left = `${Math.round(x)}px`;
    element.style.top = `${Math.round(y)}px`;
    element.style.visibility = '';
  }

  private placeDetached(record: ActiveSurface, point: Point): void {
    const { clientWidth, clientHeight } = this.host.ownerDocument.documentElement;
    const { element } = record;
    record.detached = {
      x: clamp(point.x, 8, clientWidth - element.offsetWidth - 8),
      y: clamp(point.y, 8, clientHeight - element.offsetHeight - 8),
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
