export type ModalSize = 'sm' | 'md' | 'lg';

export interface ModalControls {
  setTitle(title: string): void;
  setSubtitle(subtitle?: string): void;
  setStatus(text: string): void;
  close(): void;
}

export interface ModalOpenOptions {
  id: string;
  title: string;
  subtitle?: string;
  size?: ModalSize;
  /** Optional compatibility ID applied to the modal dialog element (e.g. 'board-panel') for styling/selectors. */
  panelId?: string;
  mount: (body: HTMLElement, controls: ModalControls) => (() => void) | void;
  onClose?: () => void;
}

export interface ModalHostHooks {
  onOpen?: (id: string) => void;
  onClose?: (id: string) => void;
}

interface ActiveModal {
  readonly id: string;
  cleanup?: () => void;
  onClose?: () => void;
  closed: boolean;
}

/**
 * Single authoritative centered game-modal host shared by built-in interactions
 * and future external UI plugins.
 */
export class ModalHost {
  private readonly doc: Document;
  private readonly backdrop: HTMLDivElement;
  private readonly dialog: HTMLElement;
  private readonly titleEl: HTMLHeadingElement;
  private readonly subtitleEl: HTMLElement;
  private readonly closeButton: HTMLButtonElement;
  private readonly bodyEl: HTMLDivElement;
  private readonly statusEl: HTMLParagraphElement;
  private readonly listeners = new Set<(activeId: string | undefined) => void>();
  private readonly handleBackdropClick = () => { this.close(); };
  private readonly handleCloseClick = () => { this.close(); };
  private active?: ActiveModal;
  private suppressed = false;
  private disposed = false;

  constructor(private root: HTMLElement, private hooks?: ModalHostHooks) {
    this.doc = root.ownerDocument ?? document;

    this.backdrop = this.doc.createElement('div');
    this.backdrop.className = 'game-modal-backdrop';
    this.backdrop.setAttribute('aria-hidden', 'true');
    this.backdrop.addEventListener('click', this.handleBackdropClick);

    this.dialog = this.doc.createElement('section');
    this.dialog.className = 'game-modal panel';
    this.dialog.setAttribute('role', 'dialog');
    this.dialog.setAttribute('aria-modal', 'true');
    this.dialog.setAttribute('data-modal-size', 'md');

    const header = this.doc.createElement('header');
    header.className = 'game-modal-header';

    const headingGroup = this.doc.createElement('div');
    headingGroup.className = 'game-modal-heading';

    const titleId = `${root.id || 'game-modal'}-title`;
    this.titleEl = this.doc.createElement('h2');
    this.titleEl.className = 'game-modal-title';
    this.titleEl.id = titleId;
    this.dialog.setAttribute('aria-labelledby', titleId);

    this.subtitleEl = this.doc.createElement('small');
    this.subtitleEl.className = 'game-modal-subtitle';
    this.subtitleEl.hidden = true;

    headingGroup.append(this.titleEl, this.subtitleEl);

    this.closeButton = this.doc.createElement('button');
    this.closeButton.type = 'button';
    this.closeButton.className = 'game-modal-close';
    this.closeButton.setAttribute('aria-label', '关闭');
    this.closeButton.textContent = '✕';
    this.closeButton.addEventListener('click', this.handleCloseClick);

    header.append(headingGroup, this.closeButton);

    this.bodyEl = this.doc.createElement('div');
    this.bodyEl.className = 'game-modal-body';

    this.statusEl = this.doc.createElement('p');
    this.statusEl.className = 'game-modal-status';
    this.statusEl.setAttribute('role', 'status');
    this.statusEl.setAttribute('aria-live', 'polite');
    this.statusEl.hidden = true;

    this.dialog.append(header, this.bodyEl, this.statusEl);
    this.root.replaceChildren(this.backdrop, this.dialog);
    this.root.hidden = true;
  }

  open(options: ModalOpenOptions): void {
    if (this.disposed) return;
    if (this.active) {
      this.closeRecord(this.active);
    }
    if (this.disposed) return;

    const record: ActiveModal = {
      id: options.id,
      onClose: options.onClose,
      closed: false,
    };

    this.active = record;
    this.suppressed = false;
    this.applyHeader(options.title, options.subtitle);
    this.applyStatus('');
    this.dialog.setAttribute('data-modal-size', options.size ?? 'md');
    this.dialog.setAttribute('data-modal-id', options.id);
    if (options.panelId) {
      this.dialog.id = options.panelId;
    } else {
      this.dialog.removeAttribute('id');
    }
    this.bodyEl.replaceChildren();
    this.root.hidden = false;
    this.doc.body?.classList.add('modal-open');

    const isCurrent = () => this.active === record && !record.closed;
    const controls: ModalControls = {
      setTitle: title => {
        if (!isCurrent()) return;
        this.titleEl.textContent = title;
      },
      setSubtitle: subtitle => {
        if (!isCurrent()) return;
        this.applySubtitle(subtitle);
      },
      setStatus: text => {
        if (!isCurrent()) return;
        this.applyStatus(text);
      },
      close: () => {
        if (this.active === record) {
          this.closeRecord(record);
        }
      },
    };

    let cleanup: (() => void) | void;
    try {
      cleanup = options.mount(this.bodyEl, controls);
    } catch (error) {
      record.closed = true;
      if (this.active === record) {
        this.active = undefined;
        this.resetShell();
      }
      throw error;
    }

    if (record.closed || this.active !== record) {
      if (typeof cleanup === 'function') cleanup();
      return;
    }

    record.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
    this.hooks?.onOpen?.(options.id);
    this.emitState(options.id);
  }

  close(expectedId?: string): boolean {
    const current = this.active;
    if (!current) return false;
    if (expectedId !== undefined && current.id !== expectedId) return false;
    this.closeRecord(current);
    return true;
  }

  isOpen(id?: string): boolean {
    if (id === undefined) return this.active !== undefined;
    return this.active?.id === id;
  }

  setSuppressed(suppressed: boolean): void {
    if (this.disposed) return;
    this.suppressed = Boolean(this.active) && suppressed;
    this.syncVisibility();
  }

  isBlockingMapInput(): boolean {
    return this.isOpen() && !this.suppressed;
  }

  activeId(): string | undefined {
    return this.active?.id;
  }

  onStateChange(listener: (activeId: string | undefined) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.active) {
      this.closeRecord(this.active);
    } else {
      this.resetShell();
    }
    this.backdrop.removeEventListener('click', this.handleBackdropClick);
    this.closeButton.removeEventListener('click', this.handleCloseClick);
    this.listeners.clear();
    this.root.replaceChildren();
  }

  private closeRecord(record: ActiveModal): void {
    if (record.closed) return;
    record.closed = true;
    if (this.active === record) {
      this.active = undefined;
    }

    let cleanupError: unknown;
    let hasCleanupError = false;
    try {
      record.cleanup?.();
    } catch (error) {
      cleanupError = error;
      hasCleanupError = true;
    } finally {
      if (!this.active) {
        this.resetShell();
      }
    }

    try {
      record.onClose?.();
    } finally {
      this.hooks?.onClose?.(record.id);
      if (!this.active) {
        this.emitState(undefined);
      }
    }

    if (hasCleanupError) {
      throw cleanupError;
    }
  }

  private resetShell(): void {
    this.suppressed = false;
    this.bodyEl.replaceChildren();
    this.titleEl.textContent = '';
    this.applySubtitle(undefined);
    this.applyStatus('');
    this.dialog.removeAttribute('id');
    this.dialog.removeAttribute('data-modal-id');
    this.dialog.setAttribute('data-modal-size', 'md');
    this.syncVisibility();
  }

  private syncVisibility(): void {
    const visible = Boolean(this.active) && !this.suppressed;
    this.root.hidden = !visible;
    if (visible) {
      this.doc.body?.classList.add('modal-open');
    } else {
      this.doc.body?.classList.remove('modal-open');
    }
  }

  private applyHeader(title: string, subtitle?: string): void {
    this.titleEl.textContent = title;
    this.applySubtitle(subtitle);
  }

  private applySubtitle(subtitle?: string): void {
    const trimmed = subtitle?.trim() ?? '';
    this.subtitleEl.textContent = subtitle ?? '';
    this.subtitleEl.hidden = trimmed.length === 0;
  }

  private applyStatus(text: string): void {
    this.statusEl.textContent = text;
    this.statusEl.hidden = text.trim().length === 0;
  }

  private emitState(activeId: string | undefined): void {
    for (const listener of [...this.listeners]) {
      listener(activeId);
    }
  }
}
