import type { ClientPluginToolWindowHandle, ClientPluginToolWindowOptions } from '@impartation/shared';
import contentCss from '../styles/hud/tool-content.css?raw';
import { createIcon } from '../ui/icons.js';
import { deepActiveElement } from './inputRouter.js';

const MIN_TV_WIDTH = 360;
const MIN_TV_HEIGHT = 200;

export interface ToolWindowHooks {
  onOpen?: () => void;
  onClose?: () => void;
  onInputFocus?: () => void;
}

interface ToolWindowSession {
  readonly controller: AbortController;
  readonly host: HTMLElement;
  readonly root: ShadowRoot;
  readonly screen: HTMLElement;
  readonly options: ClientPluginToolWindowOptions;
}

export interface ToolWindowOptions extends ToolWindowHooks {
  root?: HTMLElement;
  heading?: HTMLElement;
  backdrop?: HTMLElement;
  grip?: HTMLElement;
  bar?: HTMLElement;
  closeButton?: HTMLButtonElement;
  content?: HTMLElement;
}

function requireElement<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
}

export function closedToolWindowHandle(doc: Document): ClientPluginToolWindowHandle {
  return {
    root: doc.createElement('div').attachShadow({ mode: 'open' }),
    signal: AbortSignal.abort(),
    screen: doc.createElement('div'),
    links: doc.createElement('div'),
    setTitle() {},
    setMaximized() {},
    close() {},
  };
}

/**
 * Single host-managed TV-style frame for embedded tools: dragged by `#tool-drag`, resized from
 * `#tool-resize`, and cleanly torn down on close or dispose without leaking DOM/window listeners.
 */
export class ToolWindow {
  private readonly root: HTMLElement;
  private readonly heading: HTMLElement;
  private readonly backdrop: HTMLElement;
  private readonly grip: HTMLElement;
  private readonly bar: HTMLElement;
  private readonly closeButton: HTMLButtonElement;
  private readonly content: HTMLElement;
  private readonly controller = new AbortController();
  private readonly hooks: ToolWindowHooks;
  private offset = { x: 0, y: 0 };
  private drag?: { pointerId: number; x: number; y: number; originX: number; originY: number };
  private resizing?: { pointerId: number; x: number; y: number; width: number; height: number; originX: number; originY: number };
  private session?: ToolWindowSession;
  private disposed = false;

  constructor(options: ToolWindowOptions = {}) {
    this.hooks = options;
    this.root = options.root ?? requireElement('tool-window');
    this.heading = options.heading ?? requireElement('tool-heading');
    this.backdrop = options.backdrop ?? requireElement('tool-backdrop');
    this.grip = options.grip ?? requireElement('tool-resize');
    this.bar = options.bar ?? requireElement('tool-drag');
    this.closeButton = options.closeButton ?? requireElement<HTMLButtonElement>('tool-close');
    this.content = options.content ?? requireElement('tool-content');
    this.root.classList.add('imp-tool-tv');
    if (!this.closeButton.querySelector('svg')) {
      this.closeButton.replaceChildren(createIcon('x', 'imp-icon-sm'));
    }

    const listenerOptions: AddEventListenerOptions = { signal: this.controller.signal };

    this.closeButton.addEventListener('click', () => {
      this.close();
    }, listenerOptions);

    this.heading.addEventListener('click', () => {
      this.blurToolFocus();
    }, listenerOptions);

    this.bar.addEventListener('pointerdown', event => {
      if (event.button !== 0 || this.isMaximized() ||
          (event.target instanceof Element && event.target.closest('button, a'))) return;
      event.preventDefault();
      this.blurToolFocus();
      this.drag = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        originX: this.offset.x,
        originY: this.offset.y,
      };
      try { this.bar.setPointerCapture(event.pointerId); } catch { /* Pointer already released. */ }
      this.root.classList.add('dragging');
    }, listenerOptions);

    this.bar.addEventListener('pointermove', event => {
      if (this.drag?.pointerId !== event.pointerId) return;
      this.move(this.drag.originX + event.clientX - this.drag.x, this.drag.originY + event.clientY - this.drag.y);
    }, listenerOptions);

    const endDrag = (event: PointerEvent) => {
      if (this.drag?.pointerId !== event.pointerId) return;
      this.drag = undefined;
      this.root.classList.remove('dragging');
    };
    this.bar.addEventListener('pointerup', endDrag, listenerOptions);
    this.bar.addEventListener('pointercancel', endDrag, listenerOptions);
    this.bar.addEventListener('lostpointercapture', endDrag, listenerOptions);

    this.grip.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !this.session || this.isMaximized()) return;
      event.preventDefault();
      this.blurToolFocus();
      const screenRect = this.session.screen.getBoundingClientRect();
      this.resizing = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        width: this.root.getBoundingClientRect().width,
        height: screenRect.height,
        originX: this.offset.x,
        originY: this.offset.y,
      };
      try { this.grip.setPointerCapture(event.pointerId); } catch { /* Pointer already released. */ }
      (this.root.ownerDocument ?? document).body?.classList.add('tool-adjusting');
    }, listenerOptions);

    this.grip.addEventListener('pointermove', event => {
      const start = this.resizing;
      if (start?.pointerId !== event.pointerId) return;
      const width = Math.round(Math.min(window.innerWidth - 16, Math.max(MIN_TV_WIDTH, start.width - (event.clientX - start.x))));
      const height = Math.round(Math.min(window.innerHeight - 140, Math.max(MIN_TV_HEIGHT, start.height - (event.clientY - start.y))));
      this.root.style.setProperty('--tv-width', `${width}px`);
      this.root.style.setProperty('--tv-screen-height', `${height}px`);
      // The frame is centered, so shift it by half the growth to keep the bottom-right corner in place.
      this.move(start.originX - (width - start.width) / 2, start.originY - (height - start.height) / 2);
    }, listenerOptions);

    const endResize = (event: PointerEvent) => {
      if (this.resizing?.pointerId !== event.pointerId) return;
      this.resizing = undefined;
      (this.root.ownerDocument ?? document).body?.classList.remove('tool-adjusting');
    };
    this.grip.addEventListener('pointerup', endResize, listenerOptions);
    this.grip.addEventListener('pointercancel', endResize, listenerOptions);
    this.grip.addEventListener('lostpointercapture', endResize, listenerOptions);

    window.addEventListener('resize', () => {
      if (this.session && !this.isMaximized()) this.move(this.offset.x, this.offset.y);
    }, listenerOptions);
  }

  isOpen(): boolean {
    return Boolean(this.session);
  }

  hasToolInputFocus(): boolean {
    return this.session?.options.input === 'tool' && Boolean(this.session.root.activeElement);
  }

  open(options: ClientPluginToolWindowOptions): ClientPluginToolWindowHandle {
    const doc = this.root.ownerDocument;
    if (this.disposed) return closedToolWindowHandle(doc);
    this.close();

    const controller = new AbortController();
    const { signal } = controller;
    const host = doc.createElement('div');
    const root = host.attachShadow({ mode: 'open' });
    const screen = doc.createElement('div');
    screen.className = 'tv-screen';
    screen.id = 'tool-screen';
    const links = doc.createElement('div');
    links.className = 'tv-links';
    links.id = 'tool-links';
    const style = doc.createElement('style');
    style.textContent = contentCss;
    root.append(style, links, screen);
    const session: ToolWindowSession = { host, root, screen, controller, options };
    this.session = session;
    const isCurrent = () => this.session === session && !signal.aborted;

    if (options.input === 'tool') {
      const listenerOptions = { signal };
      host.addEventListener('focusin', () => this.hooks.onInputFocus?.(), listenerOptions);
      for (const keyType of ['keydown', 'keyup'] as const) {
        host.addEventListener(keyType, event => {
          if (!event.composedPath().includes(root) && !root.activeElement) return;
          // Escape reaches the host only after the tool has handled it.
          if (keyType !== 'keydown' || event.key !== 'Escape' || event.defaultPrevented) {
            event.stopPropagation();
          }
        }, listenerOptions);
      }
    }

    this.content.replaceChildren(host);
    this.heading.textContent = options.title;
    this.root.hidden = false;
    this.backdrop.hidden = false;
    doc.body?.classList.add('tool-open');
    this.setMaximized(session, options.layout === 'maximized');
    this.move(0, 0);
    this.hooks.onOpen?.();

    return {
      root,
      signal,
      screen,
      links,
      setTitle: title => {
        if (isCurrent()) this.heading.textContent = title;
      },
      setMaximized: value => {
        if (isCurrent()) this.setMaximized(session, value);
      },
      close: () => {
        if (isCurrent()) this.close();
      },
    };
  }

  close(): boolean {
    const session = this.session;
    if (!session) return false;
    this.blurToolFocus();
    this.session = undefined;
    session.controller.abort();
    this.stopAdjusting();
    this.root.removeAttribute('data-maximized');
    const doc = this.root.ownerDocument;
    doc.body?.classList.remove('tool-open');
    this.root.hidden = true;
    this.backdrop.hidden = true;
    session.root.replaceChildren();
    session.host.remove();

    try {
      session.options.onClose?.();
    } finally {
      this.hooks.onClose?.();
    }
    return true;
  }

  private blurToolFocus(): void {
    const session = this.session;
    if (!session?.root.activeElement) return;
    const active = deepActiveElement(this.root.ownerDocument);
    if (active instanceof HTMLElement) active.blur();
  }

  private stopAdjusting(): void {
    this.drag = undefined;
    this.resizing = undefined;
    this.root.classList.remove('dragging');
    this.root.ownerDocument.body?.classList.remove('tool-adjusting');
  }

  private isMaximized(): boolean {
    return this.root.hasAttribute('data-maximized');
  }

  private setMaximized(session: ToolWindowSession, value: boolean): void {
    this.stopAdjusting();
    this.root.toggleAttribute('data-maximized', value);
    session.host.toggleAttribute('data-maximized', value);
    if (!value) this.move(this.offset.x, this.offset.y);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.close();
    this.controller.abort();
  }

  /** Offsets are relative to the centered position; keep the title bar reachable. */
  private move(x: number, y: number): void {
    const rect = this.root.getBoundingClientRect();
    const maxX = Math.max(0, (window.innerWidth + rect.width) / 2 - 80);
    const maxY = Math.max(0, (window.innerHeight - rect.height) / 2 + rect.height - 40);
    const minY = (rect.height - window.innerHeight) / 2;
    this.offset = { x: Math.min(maxX, Math.max(-maxX, x)), y: Math.min(maxY, Math.max(minY, y)) };
    this.root.style.setProperty('--drag-x', `${this.offset.x}px`);
    this.root.style.setProperty('--drag-y', `${this.offset.y}px`);
  }
}
