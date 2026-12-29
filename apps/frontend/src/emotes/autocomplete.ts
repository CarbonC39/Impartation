import {
  searchExpressions,
  type EmoteCatalog,
  type ExpressionMatch,
  type RecentExpression,
} from './catalog.js';
import { createEmoteMedia, isReducedMotionPreferred } from './media.js';

const TRIGGER_PATTERN = /(?:^|\s)([:：])([^\s:：]{1,32})$/;
const VIEWPORT_EDGE_PX = 8;
const DEFAULT_MAX_RESULTS = 8;

export type EmoteTriggerMatch = {
  start: number;
  end: number;
  query: string;
};

export function findEmoteTrigger(value: string, cursor: number): EmoteTriggerMatch | null {
  const end = Math.max(0, Math.min(cursor, value.length));
  const prefix = value.slice(0, end);
  const match = TRIGGER_PATTERN.exec(prefix);
  if (!match) return null;

  const colon = match[1]!;
  const query = match[2]!;
  const colonOffset = match[0].length - colon.length - query.length;
  return {
    start: match.index + colonOffset,
    end,
    query,
  };
}

export function applyEmoteCompletion(
  value: string,
  trigger: EmoteTriggerMatch,
  match: ExpressionMatch,
  maxLength?: number,
): { value: string; cursor: number } {
  const before = value.slice(0, trigger.start);
  const after = value.slice(trigger.end);
  const base = match.kind === 'emoji'
    ? match.entry.emoji
    : `:${match.resolved.item.shortcode}:`;

  const limit = typeof maxLength === 'number' && maxLength > 0
    ? maxLength
    : Number.POSITIVE_INFINITY;

  if (before.length + base.length + after.length > limit) {
    return { value, cursor: trigger.end };
  }

  const wantsTrailingSpace = match.kind === 'emote' && !/^\s/.test(after);
  const insertion = wantsTrailingSpace && before.length + base.length + 1 + after.length <= limit
    ? `${base} `
    : base;

  return {
    value: `${before}${insertion}${after}`,
    cursor: before.length + insertion.length,
  };
}

export interface ChatEmoteAutocompleteOptions {
  input: HTMLInputElement;
  popup: HTMLElement;
  getCatalog: () => EmoteCatalog;
  onOpen?: () => void;
  onInserted?: (recent: RecentExpression) => void;
  prefersReducedMotion?: () => boolean;
  maxResults?: number;
  document?: Document;
}

export class ChatEmoteAutocomplete {
  private readonly input: HTMLInputElement;
  private readonly popup: HTMLElement;
  private readonly getCatalog: () => EmoteCatalog;
  private readonly onOpen?: () => void;
  private readonly onInserted?: (recent: RecentExpression) => void;
  private readonly prefersReducedMotion: () => boolean;
  private readonly maxResults: number;
  private readonly doc: Document;
  private readonly abortController = new AbortController();

  private activeTrigger: EmoteTriggerMatch | null = null;
  private matches: ExpressionMatch[] = [];
  private selectedIndex = 0;
  private composing = false;
  private opened = false;
  private disposed = false;

  constructor(options: ChatEmoteAutocompleteOptions) {
    this.input = options.input;
    this.popup = options.popup;
    this.getCatalog = options.getCatalog;
    this.onOpen = options.onOpen;
    this.onInserted = options.onInserted;
    this.prefersReducedMotion = options.prefersReducedMotion ?? isReducedMotionPreferred;
    this.maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
    this.doc = options.document ?? options.popup.ownerDocument ?? document;

    const listenerOptions: AddEventListenerOptions = { signal: this.abortController.signal };

    this.input.addEventListener('input', () => this.refresh(), listenerOptions);
    this.input.addEventListener('compositionstart', () => { this.composing = true; }, listenerOptions);
    this.input.addEventListener('compositionend', () => {
      this.composing = false;
      this.refresh();
    }, listenerOptions);
    this.input.addEventListener('click', () => this.refresh(), listenerOptions);
    this.input.addEventListener('keyup', event => {
      if (
        event.key === 'ArrowUp' ||
        event.key === 'ArrowDown' ||
        event.key === 'Enter' ||
        event.key === 'Tab' ||
        event.key === 'Escape'
      ) {
        return;
      }
      this.refresh();
    }, listenerOptions);
    this.input.addEventListener('blur', () => {
      this.close();
    }, listenerOptions);

    if (typeof window !== 'undefined') {
      window.addEventListener('resize', () => {
        if (this.opened) this.positionPopup();
      }, listenerOptions);
    }

    this.popup.hidden = true;
  }

  isOpen(): boolean {
    return this.opened;
  }

  close(): boolean {
    if (!this.opened) return false;
    this.opened = false;
    this.activeTrigger = null;
    this.matches = [];
    this.selectedIndex = 0;
    this.popup.hidden = true;
    this.popup.replaceChildren();
    return true;
  }

  handleKeyDown(event: KeyboardEvent): boolean {
    if (this.disposed || !this.opened || this.matches.length === 0) return false;
    if (this.composing || event.isComposing || event.keyCode === 229) return false;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.selectedIndex = (this.selectedIndex + 1) % this.matches.length;
      this.syncSelection();
      return true;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.selectedIndex = (this.selectedIndex - 1 + this.matches.length) % this.matches.length;
      this.syncSelection();
      return true;
    }

    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      const selected = this.matches[this.selectedIndex];
      if (selected) this.selectMatch(selected);
      return true;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      this.close();
      return true;
    }

    return false;
  }

  refresh(): void {
    if (this.composing) return;
    if (this.disposed || this.input.disabled) {
      this.close();
      return;
    }

    const cursor = this.input.selectionStart ?? this.input.value.length;
    const trigger = findEmoteTrigger(this.input.value, cursor);
    if (!trigger) {
      this.close();
      return;
    }

    const matches = searchExpressions(trigger.query, this.getCatalog(), this.maxResults);
    if (matches.length === 0) {
      this.close();
      return;
    }

    const sameQuery =
      this.opened &&
      this.activeTrigger?.start === trigger.start &&
      this.activeTrigger?.query === trigger.query;

    const wasOpen = this.opened;
    this.activeTrigger = trigger;
    this.matches = matches;
    this.selectedIndex = sameQuery ? Math.min(this.selectedIndex, matches.length - 1) : 0;
    this.opened = true;
    if (!wasOpen) this.onOpen?.();
    this.render();
    this.popup.hidden = false;
    this.positionPopup();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.close();
    this.abortController.abort();
  }

  private selectMatch(match: ExpressionMatch): void {
    if (!this.activeTrigger) return;
    const completed = applyEmoteCompletion(
      this.input.value,
      this.activeTrigger,
      match,
      this.input.maxLength > 0 ? this.input.maxLength : undefined,
    );
    this.input.value = completed.value;
    if (typeof this.input.setSelectionRange === 'function') {
      this.input.setSelectionRange(completed.cursor, completed.cursor);
    }
    this.close();
    this.input.focus();
    this.input.dispatchEvent(new Event('input', { bubbles: true }));

    const recent: RecentExpression = match.kind === 'emoji'
      ? { kind: 'emoji', emoji: match.entry.emoji }
      : { kind: 'emote', id: match.resolved.item.id };
    this.onInserted?.(recent);
  }

  private render(): void {
    const reducedMotion = this.prefersReducedMotion();
    const fragment = this.doc.createDocumentFragment();

    for (const [index, match] of this.matches.entries()) {
      const option = this.doc.createElement('button');
      option.type = 'button';
      option.className = 'emote-ac-item';
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(index === this.selectedIndex));

      const icon = this.doc.createElement('span');
      icon.className = 'emote-ac-icon';
      icon.setAttribute('aria-hidden', 'true');

      const primary = this.doc.createElement('span');
      primary.className = 'emote-ac-primary';

      if (match.kind === 'emote') {
        const { item } = match.resolved;
        icon.append(createEmoteMedia(this.doc, match.resolved, {
          reducedMotion,
          lazy: false,
          decorative: true,
        }));
        primary.textContent = `:${item.shortcode}:`;
        option.append(icon, primary);
        if (item.label && item.label !== item.shortcode) {
          const secondary = this.doc.createElement('span');
          secondary.className = 'emote-ac-secondary';
          secondary.textContent = item.label;
          option.append(secondary);
        }
      } else {
        icon.textContent = match.entry.emoji;
        primary.textContent = match.entry.label;
        option.append(icon, primary);
      }

      option.addEventListener('mousedown', event => {
        event.preventDefault();
      });
      option.addEventListener('pointerdown', event => event.preventDefault());
      option.addEventListener('mouseenter', () => {
        if (this.selectedIndex === index) return;
        this.selectedIndex = index;
        this.syncSelection();
      });
      option.addEventListener('click', () => {
        this.selectMatch(match);
      });
      fragment.append(option);
    }

    this.popup.replaceChildren(fragment);
  }

  private syncSelection(): void {
    const items = this.popup.querySelectorAll<HTMLButtonElement>('.emote-ac-item');
    items.forEach((item, index) => {
      const selected = index === this.selectedIndex;
      item.setAttribute('aria-selected', String(selected));
      if (selected && typeof item.scrollIntoView === 'function') {
        item.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  private positionPopup(): void {
    if (typeof window === 'undefined') return;
    const rect = this.input.getBoundingClientRect();
    const viewW = window.innerWidth;
    const viewH = window.innerHeight;
    const width = Math.round(Math.min(300, Math.max(220, rect.width), Math.max(160, viewW - VIEWPORT_EDGE_PX * 2)));
    const left = Math.round(Math.min(Math.max(VIEWPORT_EDGE_PX, rect.left), Math.max(VIEWPORT_EDGE_PX, viewW - width - VIEWPORT_EDGE_PX)));

    this.popup.style.width = `${width}px`;
    this.popup.style.left = `${left}px`;

    const spaceAbove = rect.top - VIEWPORT_EDGE_PX * 2;
    const spaceBelow = viewH - rect.bottom - VIEWPORT_EDGE_PX * 2;

    if (spaceAbove >= 140 || spaceAbove >= spaceBelow) {
      this.popup.style.top = 'auto';
      this.popup.style.bottom = `${Math.round(Math.max(VIEWPORT_EDGE_PX, viewH - rect.top + 8))}px`;
      this.popup.style.maxHeight = `${Math.round(Math.max(120, Math.min(240, spaceAbove)))}px`;
    } else {
      this.popup.style.bottom = 'auto';
      this.popup.style.top = `${Math.round(Math.min(viewH - VIEWPORT_EDGE_PX - 120, rect.bottom + 8))}px`;
      this.popup.style.maxHeight = `${Math.round(Math.max(120, Math.min(240, spaceBelow)))}px`;
    }
  }
}
