const NON_TEXT_INPUT_TYPES = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range']);

interface EditableTargetLike {
  tagName?: unknown;
  type?: unknown;
  isContentEditable?: unknown;
  getAttribute?: (name: string) => string | null;
}

export interface InputRouterWindow {
  addEventListener(
    type: string,
    listener: (event: Event) => void,
    options?: AddEventListenerOptions,
  ): void;
}

export interface InputRouterDocument {
  readonly hidden: boolean;
  readonly activeElement: EventTarget | null;
  hasFocus(): boolean;
}

export interface InputRouterOptions {
  isMapOpen: () => boolean;
  isModalOpen: () => boolean;
  isMapInteractionBlocked?: () => boolean;
  isToolInputActive?: () => boolean;
  closeToolWindow?: () => boolean;
  closeModal?: () => boolean;
  closeSurface?: () => boolean;
  closeAuxiliaryLayers?: () => boolean;
  activatePrimaryEntry: () => boolean;
  activateFallbackAction: () => void;
  focusMapCanvas?: () => void;
  /** Optional overrides for headless/unit testing; defaults to global `window` and `document`. */
  targetWindow?: InputRouterWindow;
  targetDocument?: InputRouterDocument;
}

export function deepActiveElement(root: Pick<InputRouterDocument, 'activeElement'>): EventTarget | null {
  let active = root.activeElement;
  while (typeof Element !== 'undefined' && active instanceof Element && active.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

/**
 * Returns true when keyboard events sent to `target` should edit form/text content
 * instead of driving world map controls.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  if (typeof HTMLTextAreaElement !== 'undefined' && target instanceof HTMLTextAreaElement) return true;
  if (typeof HTMLSelectElement !== 'undefined' && target instanceof HTMLSelectElement) return true;
  if (typeof HTMLIFrameElement !== 'undefined' && target instanceof HTMLIFrameElement) return true;
  if (typeof HTMLInputElement !== 'undefined' && target instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has((target.type || 'text').toLowerCase());
  }
  if (typeof HTMLElement !== 'undefined' && target instanceof HTMLElement) {
    if (target.isContentEditable) return true;
  }

  const candidate = target as EditableTargetLike;
  if (candidate.isContentEditable === true) return true;
  const tagName = typeof candidate.tagName === 'string' ? candidate.tagName.toUpperCase() : '';
  if (tagName === 'TEXTAREA' || tagName === 'SELECT' || tagName === 'IFRAME') return true;
  if (tagName === 'INPUT') {
    const rawType = typeof candidate.type === 'string'
      ? candidate.type
      : candidate.getAttribute?.('type') ?? 'text';
    return !NON_TEXT_INPUT_TYPES.has((rawType || 'text').toLowerCase());
  }
  return false;
}

/**
 * Coordinates keyboard/focus priority across modals, auxiliary HUD layers, text inputs,
 * IME composition, and world map interactions.
 */
export class InputRouter {
  private readonly win?: InputRouterWindow;
  private readonly doc?: InputRouterDocument;
  private readonly abortController = new AbortController();
  private composing = false;
  private disposed = false;

  constructor(private options: InputRouterOptions) {
    this.win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.doc = options.targetDocument ?? (typeof document !== 'undefined' ? document : undefined);

    if (this.win) {
      const listenerOptions: AddEventListenerOptions = { signal: this.abortController.signal };
      this.win.addEventListener('compositionstart', () => {
        this.composing = true;
      }, listenerOptions);
      this.win.addEventListener('compositionend', () => {
        this.composing = false;
      }, listenerOptions);
      this.win.addEventListener('blur', () => {
        this.composing = false;
      }, listenerOptions);
      this.win.addEventListener('keydown', this.handleKeyDown, listenerOptions);
    }
  }

  canReceiveMapInput(): boolean {
    if (this.disposed) return false;
    if (!this.options.isMapOpen()) return false;
    if (this.options.isModalOpen()) return false;
    if (this.composing) return false;
    if (!this.doc) return false;
    if (this.doc.hidden) return false;
    if (!this.doc.hasFocus()) return false;
    if (this.options.isToolInputActive?.() || isEditableTarget(deepActiveElement(this.doc))) return false;
    return true;
  }

  canInteractWithMap(): boolean {
    return this.canReceiveMapInput() && !this.options.isMapInteractionBlocked?.();
  }

  handlePrimaryInteract(): void {
    if (!this.canInteractWithMap()) return;
    if (this.options.activatePrimaryEntry()) return;
    this.options.activateFallbackAction();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.composing = false;
    this.abortController.abort();
  }

  private readonly handleKeyDown = (event: Event): void => {
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.defaultPrevented) return;
    if (this.composing || keyEvent.isComposing || keyEvent.keyCode === 229) return;

    if (keyEvent.key === 'Escape') {
      if (this.options.closeToolWindow?.()) {
        keyEvent.preventDefault();
        this.options.focusMapCanvas?.();
        return;
      }

      if (this.options.isModalOpen()) {
        if (this.options.closeModal?.()) {
          keyEvent.preventDefault();
          this.options.focusMapCanvas?.();
        }
        return;
      }

      if (this.options.closeSurface?.() || this.options.closeAuxiliaryLayers?.()) {
        keyEvent.preventDefault();
        this.options.focusMapCanvas?.();
      }
    }
  };
}
