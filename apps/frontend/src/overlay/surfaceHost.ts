import type { ModalControls, ModalOpenOptions } from './modalHost';
import type { WorldOverlayHost } from './worldOverlayHost';

export type WorldSurfaceAnchor = { worldX: number; worldY: number };
export type SurfacePlacement =
  | { mode: 'drawer' }
  | { mode: 'popover'; anchor: WorldSurfaceAnchor; chromeFree?: boolean };
export type SurfaceOpenOptions = ModalOpenOptions & SurfacePlacement;

interface ActiveSurface {
  options: SurfaceOpenOptions;
  element: HTMLElement;
  cleanup?: () => void;
}

const anchorId = 'interaction-surface';

export class SurfaceHost {
  private active?: ActiveSurface;
  private listeners = new Set<(id: string | undefined) => void>();
  private disposed = false;
  private finishDrawerExit?: () => void;

  constructor(private overlays: WorldOverlayHost, private drawer: HTMLElement) {}

  open(options: SurfaceOpenOptions): void {
    if (this.disposed) return;
    this.close();
    this.finishDrawerExit?.();
    const doc = this.drawer.ownerDocument;
    const element = doc.createElement('section');
    const chromeFree = options.mode === 'popover' && options.chromeFree;
    element.className = `interaction-surface interaction-surface-${options.mode}`;
    if (options.panelId) element.id = options.panelId;
    element.setAttribute('role', 'dialog');
    element.setAttribute('aria-label', options.title);

    const header = doc.createElement('header');
    const title = doc.createElement('strong');
    const subtitle = doc.createElement('small');
    const close = doc.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', '关闭');
    header.append(title, subtitle, close);
    if (!chromeFree) element.append(header);
    const body = doc.createElement('div');
    body.className = 'interaction-surface-body';
    const status = doc.createElement('p');
    status.setAttribute('role', 'status');
    status.hidden = true;
    element.append(body, status);

    const record: ActiveSurface = { options, element };
    this.active = record;
    if (options.mode === 'popover') {
      this.overlays.setAnchor(anchorId, {
        element, ...options.anchor, clampToViewport: true, interactive: true, offsetY: -8,
      });
      this.overlays.sync();
    } else {
      this.drawer.append(element);
      this.drawer.hidden = false;
    }

    const controls: ModalControls = {
      setTitle: text => { title.textContent = text; element.setAttribute('aria-label', text); },
      setSubtitle: text => { subtitle.textContent = text ?? ''; subtitle.hidden = !text; },
      setStatus: text => { status.textContent = text; status.hidden = !text; },
      close: () => { if (this.active === record) this.close(); },
    };
    controls.setTitle(options.title);
    controls.setSubtitle(options.subtitle);
    close.addEventListener('click', controls.close);

    try {
      const cleanup = options.mount(body, controls);
      if (this.active !== record) {
        cleanup?.();
        return;
      }
      record.cleanup = cleanup || undefined;
      this.emit();
    } catch (error) {
      if (this.active === record) this.close();
      throw error;
    }
  }

  close(expectedId?: string, animate = false): boolean {
    const record = this.active;
    if (!record) {
      if (expectedId === undefined) this.finishDrawerExit?.();
      return false;
    }
    if (expectedId !== undefined && record.options.id !== expectedId) return false;
    this.active = undefined;
    if (record.options.mode === 'popover') {
      this.overlays.removeAnchor(anchorId);
    } else {
      this.leaveDrawer(record.element, animate);
    }
    try {
      record.cleanup?.();
    } finally {
      record.options.onClose?.();
      this.emit();
    }
    return true;
  }

  isOpen(id?: string): boolean { return id === undefined ? Boolean(this.active) : this.activeId() === id; }
  activeId(): string | undefined { return this.active?.options.id; }
  isBlockingMapInput(): boolean { return false; }

  updateAnchor(anchor: WorldSurfaceAnchor): void {
    if (this.active?.options.mode !== 'popover') return;
    this.overlays.updateAnchor(anchorId, anchor);
    this.overlays.sync();
  }

  setSuppressed(suppressed: boolean): void {
    const record = this.active;
    if (!record) return;
    if (record.options.mode === 'popover') {
      this.overlays.updateAnchor(anchorId, { hidden: suppressed });
      this.overlays.sync();
    } else {
      this.drawer.hidden = suppressed;
    }
  }

  onStateChange(listener: (id: string | undefined) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  dispose(): void {
    this.disposed = true;
    this.close();
    this.finishDrawerExit?.();
    this.listeners.clear();
  }

  private leaveDrawer(element: HTMLElement, animate: boolean): void {
    const reducedMotion = element.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!animate || this.disposed || this.drawer.hidden || reducedMotion || !element.animate) {
      element.remove();
      this.drawer.hidden = true;
      return;
    }
    element.inert = true;
    element.setAttribute('aria-hidden', 'true');
    element.style.pointerEvents = 'none';
    const exit = element.animate([{ opacity: 1 }, { opacity: 0, transform: 'translateX(6px)' }], { duration: 110, easing: 'ease-out' });
    const finish = () => {
      if (this.finishDrawerExit !== finish) return;
      this.finishDrawerExit = undefined;
      exit.cancel();
      element.remove();
      this.drawer.hidden = true;
    };
    this.finishDrawerExit = finish;
    exit.onfinish = finish;
  }

  private emit(): void {
    for (const listener of this.listeners) listener(this.activeId());
  }
}
