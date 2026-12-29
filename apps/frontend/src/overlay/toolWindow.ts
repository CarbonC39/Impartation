import type { ClientPluginToolWindowHandle } from '@impartation/shared';
import { createIcon } from '../ui/icons.js';
import { releaseToolFocus } from './toolStage.js';

const MIN_TV_WIDTH = 360;
const MIN_TV_HEIGHT = 200;

export interface ToolWindowHooks {
  onOpen?: () => void;
  onClose?: () => void;
}

export interface ToolWindowOpenOptions {
  title: string;
  onClose?: () => void;
}

export interface ToolWindowOptions extends ToolWindowHooks {
  root?: HTMLElement;
  heading?: HTMLElement;
  backdrop?: HTMLElement;
  grip?: HTMLElement;
  bar?: HTMLElement;
  closeButton?: HTMLButtonElement;
  screen?: HTMLElement;
  links?: HTMLElement;
}

function requireElement<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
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
  private readonly screen: HTMLElement;
  private readonly links: HTMLElement;
  private readonly controller = new AbortController();
  private readonly hooks: ToolWindowHooks;
  private offset = { x: 0, y: 0 };
  private drag?: { pointerId: number; x: number; y: number; originX: number; originY: number };
  private resizing?: { pointerId: number; x: number; y: number; width: number; height: number; originX: number; originY: number };
  private opened = false;
  private sessionOnClose?: () => void;
  private generation = 0;
  private disposed = false;

  constructor(options: ToolWindowOptions = {}) {
    this.hooks = { onOpen: options.onOpen, onClose: options.onClose };
    this.root = options.root ?? requireElement('tool-window');
    this.heading = options.heading ?? requireElement('tool-heading');
    this.backdrop = options.backdrop ?? requireElement('tool-backdrop');
    this.grip = options.grip ?? requireElement('tool-resize');
    this.bar = options.bar ?? requireElement('tool-drag');
    this.closeButton = options.closeButton ?? requireElement<HTMLButtonElement>('tool-close');
    this.screen = options.screen ?? requireElement('tool-screen');
    this.links = options.links ?? requireElement('tool-links');
    this.root.classList.add('imp-tool-tv');
    if (!this.closeButton.querySelector('svg')) {
      this.closeButton.replaceChildren(createIcon('x', 'imp-icon-sm'));
    }

    const listenerOptions: AddEventListenerOptions = { signal: this.controller.signal };

    this.closeButton.addEventListener('click', () => {
      this.close();
    }, listenerOptions);

    this.heading.addEventListener('click', () => {
      releaseToolFocus(this.root.ownerDocument ?? document);
    }, listenerOptions);

    this.bar.addEventListener('pointerdown', event => {
      if (event.button !== 0 || (event.target as HTMLElement).closest('button, a')) return;
      event.preventDefault();
      releaseToolFocus(this.root.ownerDocument ?? document);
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
      if (event.button !== 0) return;
      event.preventDefault();
      releaseToolFocus(this.root.ownerDocument ?? document);
      const screenRect = this.screen.getBoundingClientRect();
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
      if (!this.root.hidden) this.move(this.offset.x, this.offset.y);
    }, listenerOptions);
  }

  isOpen(): boolean {
    return this.opened;
  }

  open(options: ToolWindowOpenOptions): ClientPluginToolWindowHandle {
    if (this.disposed) {
      const doc = this.root.ownerDocument ?? document;
      return {
        screen: doc.createElement('div'),
        links: doc.createElement('div'),
        setTitle() {},
        close() {},
      };
    }

    if (this.opened) {
      this.close();
    }

    const token = ++this.generation;
    this.opened = true;
    this.heading.textContent = options.title;
    this.sessionOnClose = options.onClose;
    this.screen.replaceChildren();
    this.links.replaceChildren();
    this.root.hidden = false;
    this.backdrop.hidden = false;
    (this.root.ownerDocument ?? document).body?.classList.add('tool-open');
    this.move(0, 0);
    this.hooks.onOpen?.();

    const isCurrent = () => !this.disposed && this.opened && this.generation === token;
    return {
      screen: this.screen,
      links: this.links,
      setTitle: title => {
        if (isCurrent()) this.heading.textContent = title;
      },
      close: () => {
        if (isCurrent()) this.close();
      },
    };
  }

  close(): boolean {
    if (!this.opened) return false;
    this.opened = false;
    const onClose = this.sessionOnClose;
    this.sessionOnClose = undefined;
    this.drag = undefined;
    this.resizing = undefined;
    this.root.classList.remove('dragging');
    const doc = this.root.ownerDocument ?? document;
    releaseToolFocus(doc);
    doc.body?.classList.remove('tool-open', 'tool-adjusting');
    this.root.hidden = true;
    this.backdrop.hidden = true;
    this.screen.replaceChildren();
    this.links.replaceChildren();

    try {
      onClose?.();
    } finally {
      this.hooks.onClose?.();
    }
    return true;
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
