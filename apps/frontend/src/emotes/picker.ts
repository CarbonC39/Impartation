import { EMOTE_COOLDOWN_MS } from '@impartation/shared';
import {
  EMOTE_QUICKBAR_SIZE,
  EmoteCatalog,
  assignQuickbarSlot,
  loadQuickbarSlots,
  saveQuickbarSlots,
  type QuickbarReadStorage,
  type QuickbarWriteStorage,
} from './catalog.js';
import { createEmoteMedia, isReducedMotionPreferred } from './media.js';

export interface EmotePickerOptions {
  toggleButton: HTMLButtonElement;
  quickbarElement: HTMLElement;
  pickerElement: HTMLElement;
  onSendEmote: (emoteId: string) => boolean;
  onOpen?: () => void;
  onPlayClick?: () => void;
  focusMapCanvas?: () => void;
  catalog?: EmoteCatalog;
  cooldownMs?: number;
  storage?: QuickbarReadStorage & QuickbarWriteStorage;
  prefersReducedMotion?: () => boolean;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
  document?: Document;
}

export class EmotePickerController {
  private readonly toggleButton: HTMLButtonElement;
  private readonly quickbarElement: HTMLElement;
  private readonly pickerElement: HTMLElement;
  private readonly onSendEmote: (emoteId: string) => boolean;
  private readonly onOpen?: () => void;
  private readonly onPlayClick?: () => void;
  private readonly focusMapCanvas?: () => void;
  private readonly cooldownMs: number;
  private readonly storage?: QuickbarReadStorage & QuickbarWriteStorage;
  private readonly prefersReducedMotion: () => boolean;
  private readonly now: () => number;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (handle: ReturnType<typeof setTimeout>) => void;
  private readonly doc: Document;
  private readonly abortController = new AbortController();

  private catalog: EmoteCatalog;
  private quickbarSlots: (string | null)[];
  private activePackId = '';
  private connected = false;
  private opened = false;
  private pinMode = false;
  private selectedPinSlot = 0;
  private cooldownUntil = 0;
  private cooldownTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(options: EmotePickerOptions) {
    this.toggleButton = options.toggleButton;
    this.quickbarElement = options.quickbarElement;
    this.pickerElement = options.pickerElement;
    this.onSendEmote = options.onSendEmote;
    this.onOpen = options.onOpen;
    this.onPlayClick = options.onPlayClick;
    this.focusMapCanvas = options.focusMapCanvas;
    this.cooldownMs = options.cooldownMs ?? EMOTE_COOLDOWN_MS;
    this.storage = options.storage;
    this.prefersReducedMotion = options.prefersReducedMotion ?? isReducedMotionPreferred;
    this.now = options.now ?? (() => Date.now());
    this.setTimeoutFn = options.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.clearTimeoutFn = options.clearTimeout ?? (handle => globalThis.clearTimeout(handle));
    this.doc = options.document ?? options.pickerElement.ownerDocument ?? document;

    this.catalog = options.catalog ?? new EmoteCatalog({ packs: [] });
    this.quickbarSlots = loadQuickbarSlots(this.catalog, this.storage);
    this.activePackId = this.catalog.packs[0]?.id ?? '';

    const listenerOptions: AddEventListenerOptions = { signal: this.abortController.signal };

    this.toggleButton.addEventListener('click', () => {
      this.toggle();
      this.onPlayClick?.();
      this.toggleButton.blur();
    }, listenerOptions);

    this.doc.addEventListener('pointerdown', event => {
      if (!this.opened) return;
      const target = event.target;
      if (target instanceof Node) {
        if (this.pickerElement.contains(target) || this.toggleButton.contains(target)) return;
      }
      this.close();
    }, listenerOptions);

    this.pickerElement.hidden = true;
    this.toggleButton.setAttribute('aria-expanded', 'false');
    this.renderQuickbar();
  }

  isOpen(): boolean {
    return this.opened;
  }

  open(): void {
    if (this.disposed || this.opened) return;
    this.opened = true;
    this.pickerElement.hidden = false;
    this.toggleButton.setAttribute('aria-expanded', 'true');
    this.onOpen?.();
    this.renderPicker();
  }

  close(): boolean {
    if (!this.opened) return false;
    this.opened = false;
    this.pinMode = false;
    this.pickerElement.hidden = true;
    this.toggleButton.setAttribute('aria-expanded', 'false');
    return true;
  }

  toggle(): void {
    if (this.opened) {
      this.close();
    } else {
      this.open();
    }
  }

  setConnected(connected: boolean): void {
    if (this.disposed) return;
    this.connected = connected;
    this.syncInteractiveState();
  }

  setCatalog(catalog: EmoteCatalog): void {
    if (this.disposed) return;
    this.catalog = catalog;
    this.quickbarSlots = loadQuickbarSlots(catalog, this.storage);
    if (!catalog.packs.some(pack => pack.id === this.activePackId)) {
      this.activePackId = catalog.packs[0]?.id ?? '';
    }
    this.renderQuickbar();
    if (this.opened) {
      this.renderPicker();
    }
  }

  triggerQuickSlot(slotIndex: number): boolean {
    if (this.disposed || !this.connected || this.catalog.isEmpty()) return false;
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= EMOTE_QUICKBAR_SIZE) return false;
    const emoteId = this.quickbarSlots[slotIndex];
    if (!emoteId) return false;
    return this.sendEmote(emoteId);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.close();
    if (this.cooldownTimer !== undefined) {
      this.clearTimeoutFn(this.cooldownTimer);
      this.cooldownTimer = undefined;
    }
    this.abortController.abort();
    this.quickbarElement.hidden = true;
    this.quickbarElement.replaceChildren();
    this.pickerElement.replaceChildren();
  }

  private isCoolingDown(): boolean {
    return this.now() < this.cooldownUntil;
  }

  private sendEmote(emoteId: string): boolean {
    if (this.disposed || !this.connected) return false;
    if (!this.catalog.get(emoteId)) return false;
    const currentNow = this.now();
    if (currentNow < this.cooldownUntil) return false;
    if (!this.onSendEmote(emoteId)) return false;

    this.onPlayClick?.();
    this.cooldownUntil = currentNow + this.cooldownMs;
    this.syncInteractiveState();
    if (this.cooldownTimer !== undefined) {
      this.clearTimeoutFn(this.cooldownTimer);
    }
    this.cooldownTimer = this.setTimeoutFn(() => {
      this.cooldownTimer = undefined;
      this.syncInteractiveState();
    }, this.cooldownMs);
    return true;
  }

  private syncInteractiveState(): void {
    const disabledForSend = !this.connected || this.isCoolingDown();
    this.quickbarElement.classList.toggle('is-cooling', this.isCoolingDown());
    for (const button of this.quickbarElement.querySelectorAll<HTMLButtonElement>('button[data-emote-id]')) {
      button.disabled = disabledForSend;
    }
    if (this.opened) {
      for (const button of this.pickerElement.querySelectorAll<HTMLButtonElement>('button.emote-tile')) {
        button.disabled = !this.pinMode && disabledForSend;
      }
    }
  }

  private renderQuickbar(): void {
    if (this.catalog.isEmpty()) {
      this.quickbarElement.hidden = true;
      this.quickbarElement.replaceChildren();
      return;
    }

    const reducedMotion = this.prefersReducedMotion();
    const disabledForSend = !this.connected || this.isCoolingDown();
    const nodes: HTMLButtonElement[] = [];

    for (let slotIndex = 0; slotIndex < EMOTE_QUICKBAR_SIZE; slotIndex++) {
      const emoteId = this.quickbarSlots[slotIndex];
      if (!emoteId) continue;
      const resolved = this.catalog.get(emoteId);
      if (!resolved) continue;

      const button = this.doc.createElement('button');
      button.type = 'button';
      button.className = 'emote-quick-slot';
      button.dataset.slot = String(slotIndex);
      button.dataset.emoteId = resolved.item.id;
      button.title = `${resolved.item.label}（按 ${slotIndex + 1}）`;
      button.setAttribute('aria-label', `发送表情 ${resolved.item.label}（按 ${slotIndex + 1}）`);
      button.disabled = disabledForSend;

      const keyBadge = this.doc.createElement('span');
      keyBadge.className = 'emote-slot-key';
      keyBadge.setAttribute('aria-hidden', 'true');
      keyBadge.textContent = String(slotIndex + 1);

      const thumb = this.doc.createElement('span');
      thumb.className = 'emote-quick-thumb';
      thumb.append(createEmoteMedia(this.doc, resolved, {
        reducedMotion,
        lazy: false,
        decorative: true,
      }));

      button.append(keyBadge, thumb);
      button.addEventListener('click', () => {
        this.sendEmote(resolved.item.id);
        button.blur();
        this.focusMapCanvas?.();
      });
      nodes.push(button);
    }

    this.quickbarElement.hidden = nodes.length === 0;
    this.quickbarElement.replaceChildren(...nodes);
  }

  private renderPicker(): void {
    const fragment = this.doc.createDocumentFragment();

    const header = this.doc.createElement('div');
    header.className = 'emote-picker-head';

    const title = this.doc.createElement('h2');
    title.textContent = '表情';
    header.append(title);

    const actions = this.doc.createElement('div');
    actions.className = 'emote-picker-actions';

    if (!this.catalog.isEmpty()) {
      const pinButton = this.doc.createElement('button');
      pinButton.type = 'button';
      pinButton.className = 'secondary emote-pin-toggle';
      pinButton.setAttribute('aria-pressed', String(this.pinMode));
      pinButton.textContent = this.pinMode ? '完成设置' : '设到快捷栏';
      pinButton.addEventListener('click', () => {
        this.pinMode = !this.pinMode;
        this.onPlayClick?.();
        this.renderPicker();
      });
      actions.append(pinButton);
    }

    const closeButton = this.doc.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'secondary emote-picker-close';
    closeButton.setAttribute('aria-label', '关闭表情面板');
    closeButton.textContent = '✕';
    closeButton.addEventListener('click', () => {
      this.close();
      this.focusMapCanvas?.();
    });
    actions.append(closeButton);
    header.append(actions);
    fragment.append(header);

    if (this.catalog.isEmpty()) {
      const empty = this.doc.createElement('div');
      empty.className = 'emote-empty';

      const heading = this.doc.createElement('p');
      heading.className = 'emote-empty-title';
      heading.textContent = '还没有表情包';

      const hint = this.doc.createElement('p');
      hint.className = 'hint';
      hint.textContent = '房主添加表情包后就能在这里发送';

      empty.append(heading, hint);
      fragment.append(empty);
      this.pickerElement.replaceChildren(fragment);
      return;
    }

    if (this.pinMode) {
      const pinBar = this.doc.createElement('div');
      pinBar.className = 'emote-pin-bar';

      const pinHint = this.doc.createElement('span');
      pinHint.className = 'emote-pin-hint';
      pinHint.textContent = '选格位再点表情：';
      pinBar.append(pinHint);

      const slotGroup = this.doc.createElement('div');
      slotGroup.className = 'emote-pin-slots';
      slotGroup.setAttribute('role', 'group');
      slotGroup.setAttribute('aria-label', '选择快捷栏格位');

      for (let i = 0; i < EMOTE_QUICKBAR_SIZE; i++) {
        const slotButton = this.doc.createElement('button');
        slotButton.type = 'button';
        slotButton.className = 'secondary emote-pin-slot';
        slotButton.setAttribute('aria-pressed', String(this.selectedPinSlot === i));
        slotButton.textContent = String(i + 1);
        slotButton.addEventListener('click', () => {
          this.selectedPinSlot = i;
          this.onPlayClick?.();
          this.renderPicker();
        });
        slotGroup.append(slotButton);
      }

      pinBar.append(slotGroup);
      fragment.append(pinBar);
    }

    if (this.catalog.packs.length > 0) {
      const tabs = this.doc.createElement('div');
      tabs.className = 'emote-pack-tabs';
      tabs.setAttribute('role', 'tablist');
      tabs.setAttribute('aria-label', '表情包');

      for (const pack of this.catalog.packs) {
        const tab = this.doc.createElement('button');
        tab.type = 'button';
        tab.role = 'tab';
        tab.className = 'secondary emote-pack-tab';
        tab.setAttribute('aria-selected', String(pack.id === this.activePackId));
        tab.textContent = pack.name;
        tab.addEventListener('click', () => {
          if (this.activePackId === pack.id) return;
          this.activePackId = pack.id;
          this.onPlayClick?.();
          this.renderPicker();
        });
        tabs.append(tab);
      }
      fragment.append(tabs);
    }

    const activePack =
      this.catalog.packs.find(pack => pack.id === this.activePackId) ?? this.catalog.packs[0];

    const grid = this.doc.createElement('div');
    grid.className = 'emote-grid';
    grid.setAttribute('role', 'tabpanel');

    if (activePack) {
      const reducedMotion = this.prefersReducedMotion();
      const disabledForSend = !this.connected || this.isCoolingDown();

      for (const item of activePack.emotes) {
        const tile = this.doc.createElement('button');
        tile.type = 'button';
        tile.className = 'emote-tile';
        tile.dataset.emoteId = item.id;
        tile.title = item.label;
        const pinnedIndex = this.quickbarSlots.indexOf(item.id);
        tile.setAttribute(
          'aria-label',
          this.pinMode
            ? `将 ${item.label} 设到快捷格 ${this.selectedPinSlot + 1}`
            : `发送表情 ${item.label}`,
        );
        tile.disabled = !this.pinMode && disabledForSend;

        const thumb = this.doc.createElement('span');
        thumb.className = 'emote-tile-thumb';
        thumb.append(createEmoteMedia(this.doc, { item, pack: activePack }, {
          reducedMotion,
          lazy: true,
          decorative: false,
        }));

        if (pinnedIndex !== -1) {
          const pinBadge = this.doc.createElement('span');
          pinBadge.className = 'emote-pinned-badge';
          pinBadge.setAttribute('aria-hidden', 'true');
          pinBadge.textContent = String(pinnedIndex + 1);
          tile.append(pinBadge);
        }

        if (item.animated) {
          const animBadge = this.doc.createElement('span');
          animBadge.className = 'emote-anim-badge';
          animBadge.setAttribute('aria-hidden', 'true');
          animBadge.textContent = '动';
          tile.append(animBadge);
        }

        const label = this.doc.createElement('span');
        label.className = 'emote-tile-label';
        label.textContent = item.label;

        tile.append(thumb, label);
        tile.addEventListener('click', () => {
          if (this.pinMode) {
            this.quickbarSlots = assignQuickbarSlot(this.quickbarSlots, this.selectedPinSlot, item.id);
            saveQuickbarSlots(this.quickbarSlots, this.storage);
            this.onPlayClick?.();
            this.renderQuickbar();
            this.renderPicker();
            return;
          }
          this.sendEmote(item.id);
          this.close();
          this.focusMapCanvas?.();
        });
        grid.append(tile);
      }
    }

    fragment.append(grid);
    this.pickerElement.replaceChildren(fragment);
  }
}
