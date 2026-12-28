import type { Point } from '@impartation/shared';
import { bindFloatingDrag } from './floatingDrag';
import type { ModalControls, ModalOpenOptions } from './modalHost';

export type SurfacePlacement = { mode: 'window' | 'toolbar' };
export type SurfaceOpenOptions = ModalOpenOptions & SurfacePlacement;

interface ActiveSurface {
  options: SurfaceOpenOptions;
  element: HTMLElement;
  drag: ReturnType<typeof bindFloatingDrag>;
  cleanup?: () => void;
}

export class SurfaceHost {
  private active?: ActiveSurface;
  private readonly positions = new Map<string, Point>();
  private readonly listeners = new Set<(id: string | undefined) => void>();
  private disposed = false;

  constructor(private host: HTMLElement, private options: { toolbarDock: HTMLElement; beforeWindowOpen(): void }) {}

  open(options: SurfaceOpenOptions): void {
    if (this.disposed) return;
    this.close();
    const toolbar = options.mode === 'toolbar';
    if (!toolbar) this.options.beforeWindowOpen();
    const doc = this.host.ownerDocument;
    const element = doc.createElement('section');
    element.className = `interaction-surface interaction-surface-${options.mode}`;
    if (options.panelId) element.id = options.panelId;
    element.setAttribute('role', toolbar ? 'toolbar' : 'dialog');

    const header = doc.createElement('header');
    const title = doc.createElement('strong');
    const subtitle = doc.createElement('small');
    const close = doc.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', '关闭');
    header.append(title, subtitle, close);

    const grip = doc.createElement('span');
    grip.className = 'interaction-toolbar-grip';
    grip.textContent = '⠿';
    grip.title = '拖动工具栏';
    grip.setAttribute('aria-hidden', 'true');
    const body = doc.createElement('div');
    body.className = 'interaction-surface-body';
    const status = doc.createElement('p');
    status.setAttribute('role', 'status');
    status.hidden = true;
    element.append(toolbar ? grip : header, body, status);

    const controls: ModalControls = {
      setTitle: text => { title.textContent = text; element.setAttribute('aria-label', text); },
      setSubtitle: text => { subtitle.textContent = text ?? ''; subtitle.hidden = !text; },
      setStatus: text => { status.textContent = text; status.hidden = !text; },
      close: () => { if (this.active === record) this.close(); },
    };
    controls.setTitle(options.title);
    controls.setSubtitle(options.subtitle);
    close.addEventListener('click', controls.close);

    this.host.append(element);
    this.host.hidden = false;
    const key = `${options.mode}:${options.id}`;
    const drag = bindFloatingDrag(element, toolbar ? grip : header, (size, viewport) => {
      if (!toolbar) return { x: viewport.width - size.width - 20, y: 76 };
      const dockTop = this.options.toolbarDock.getBoundingClientRect().top;
      const bottom = dockTop > viewport.height / 2 ? Math.min(viewport.height - 84, dockTop - 8) : viewport.height - 84;
      return { x: (viewport.width - size.width) / 2, y: bottom - size.height };
    }, this.positions.get(key), position => this.positions.set(key, position));
    const record: ActiveSurface = { options, element, drag };
    this.active = record;
    try {
      const cleanup = options.mount(body, controls);
      if (this.active !== record) {
        cleanup?.();
        return;
      }
      record.cleanup = cleanup || undefined;
      drag.reclamp();
      this.emit();
    } catch (error) {
      if (this.active === record) this.close();
      throw error;
    }
  }

  close(expectedId?: string): boolean {
    const record = this.active;
    if (!record || (expectedId !== undefined && record.options.id !== expectedId)) return false;
    this.active = undefined;
    record.drag.dispose();
    record.element.remove();
    this.host.hidden = true;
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

  setSuppressed(suppressed: boolean): void {
    if (!this.active) return;
    this.host.hidden = suppressed;
    if (suppressed) this.active.drag.cancel();
    else this.active.drag.reclamp();
  }

  onStateChange(listener: (id: string | undefined) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  dispose(): void {
    this.disposed = true;
    this.close();
    this.listeners.clear();
  }

  private emit(): void {
    for (const listener of this.listeners) listener(this.activeId());
  }
}
