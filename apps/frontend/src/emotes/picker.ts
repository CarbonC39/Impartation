import {
  BUILTIN_EMOJIS,
  BUILTIN_EMOJI_BY_CHAR,
  BUILTIN_EMOJI_CATEGORIES,
  type BuiltinEmoji,
} from './builtinEmojis.js';
import {
  EmoteCatalog,
  loadRecentExpressions,
  recordRecentExpression,
  searchExpressions,
  type EmotePreferenceReadStorage,
  type EmotePreferenceWriteStorage,
  type ExpressionMatch,
  type RecentExpression,
  type ResolvedEmote,
} from './catalog.js';
import { createEmoteMedia, isReducedMotionPreferred } from './media.js';
import { createIcon, iconMarkup } from '../ui/icons.js';

const EMOJI_TAB_ID = 'emoji';
const VIEWPORT_EDGE_PX = 8;
const MAX_SEARCH_RESULTS = 48;

export interface EmotePickerOptions {
  toggleButton: HTMLButtonElement;
  pickerElement: HTMLElement;
  anchorElement: HTMLElement;
  onInsert: (snippet: string, recent: RecentExpression) => void;
  onOpen?: () => void;
  onClose?: () => void;
  onPlayClick?: () => void;
  focusInput?: () => void;
  catalog?: EmoteCatalog;
  storage?: EmotePreferenceReadStorage & EmotePreferenceWriteStorage;
  prefersReducedMotion?: () => boolean;
  document?: Document;
}

export class EmotePickerController {
  private readonly toggleButton: HTMLButtonElement;
  private readonly pickerElement: HTMLElement;
  private readonly anchorElement: HTMLElement;
  private readonly onInsert: (snippet: string, recent: RecentExpression) => void;
  private readonly onOpen?: () => void;
  private readonly onClose?: () => void;
  private readonly onPlayClick?: () => void;
  private readonly focusInput?: () => void;
  private readonly storage?: EmotePreferenceReadStorage & EmotePreferenceWriteStorage;
  private readonly prefersReducedMotion: () => boolean;
  private readonly doc: Document;
  private readonly abortController = new AbortController();

  private readonly searchInput: HTMLInputElement;
  private readonly bodyElement: HTMLDivElement;

  private catalog: EmoteCatalog;
  private recentExpressions: RecentExpression[];
  private activeTab: string = EMOJI_TAB_ID;
  private searchQuery = '';
  private composing = false;
  private connected = false;
  private opened = false;
  private disposed = false;

  constructor(options: EmotePickerOptions) {
    this.toggleButton = options.toggleButton;
    this.pickerElement = options.pickerElement;
    this.anchorElement = options.anchorElement;
    this.onInsert = options.onInsert;
    this.onOpen = options.onOpen;
    this.onClose = options.onClose;
    this.onPlayClick = options.onPlayClick;
    this.focusInput = options.focusInput;
    this.storage = options.storage;
    this.prefersReducedMotion = options.prefersReducedMotion ?? isReducedMotionPreferred;
    this.doc = options.document ?? options.pickerElement.ownerDocument ?? document;

    this.catalog = options.catalog ?? new EmoteCatalog({ packs: [] });
    this.recentExpressions = loadRecentExpressions(this.catalog, this.storage);

    // Build persistent shell (search input + close button + dynamic body) so typing never blurs search.
    const head = this.doc.createElement('div');
    head.className = 'emote-picker-head';

    this.searchInput = this.doc.createElement('input');
    this.searchInput.type = 'search';
    this.searchInput.className = 'emote-search';
    this.searchInput.placeholder = '搜索表情或关键词…';
    this.searchInput.autocomplete = 'off';
    this.searchInput.setAttribute('aria-label', '搜索表情');

    const closeButton = this.doc.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'secondary emote-picker-close';
    closeButton.setAttribute('aria-label', '关闭表情面板');
    if (typeof document !== 'undefined') {
      closeButton.append(createIcon('x', 'imp-icon-sm'));
    } else {
      closeButton.innerHTML = iconMarkup('x', 'imp-icon-sm');
    }

    head.append(this.searchInput, closeButton);

    this.bodyElement = this.doc.createElement('div');
    this.bodyElement.className = 'emote-picker-body';

    this.pickerElement.replaceChildren(head, this.bodyElement);
    this.pickerElement.hidden = true;
    this.toggleButton.setAttribute('aria-expanded', 'false');
    this.toggleButton.disabled = true;

    const listenerOptions: AddEventListenerOptions = { signal: this.abortController.signal };

    this.toggleButton.addEventListener('click', () => {
      if (!this.connected) return;
      this.toggle();
      if (this.opened) {
        this.toggleButton.blur();
        this.focusInput?.();
      }
      this.onPlayClick?.();
    }, listenerOptions);

    closeButton.addEventListener('click', () => {
      this.close();
      this.onPlayClick?.();
      this.focusInput?.();
    }, listenerOptions);

    this.searchInput.addEventListener('input', () => {
      this.searchQuery = this.searchInput.value;
      if (this.opened) this.renderBody(false);
    }, listenerOptions);
    this.searchInput.addEventListener('compositionstart', () => { this.composing = true; }, listenerOptions);
    this.searchInput.addEventListener('compositionend', () => { this.composing = false; }, listenerOptions);

    this.searchInput.addEventListener('keydown', event => {
      if (this.composing || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        this.close();
        this.focusInput?.();
        return;
      }
      if (event.key === 'Enter' && this.searchQuery.trim().length > 0) {
        const first = searchExpressions(this.searchQuery, this.catalog, 1)[0];
        if (!first) return;
        event.preventDefault();
        this.insertMatch(first);
        this.close();
        this.focusInput?.();
      }
    }, listenerOptions);

    this.doc.addEventListener('pointerdown', event => {
      if (!this.opened) return;
      const target = event.target;
      if (typeof Node !== 'undefined' && target instanceof Node) {
        if (this.pickerElement.contains(target) || this.toggleButton.contains(target)) return;
      }
      this.close();
    }, listenerOptions);

    if (typeof window !== 'undefined') {
      window.addEventListener('resize', () => {
        if (this.opened) this.reposition();
      }, listenerOptions);
    }
  }

  isOpen(): boolean {
    return this.opened;
  }

  open(): void {
    if (this.disposed || this.opened || !this.connected) return;
    this.opened = true;
    this.searchQuery = '';
    this.searchInput.value = '';
    this.pickerElement.hidden = false;
    this.toggleButton.setAttribute('aria-expanded', 'true');
    this.onOpen?.();
    this.renderBody(false);
    this.reposition();
  }

  close(): boolean {
    if (!this.opened) return false;
    this.opened = false;
    this.searchQuery = '';
    this.searchInput.value = '';
    this.pickerElement.hidden = true;
    this.toggleButton.setAttribute('aria-expanded', 'false');
    this.onClose?.();
    return true;
  }

  toggle(): void {
    if (this.opened) {
      this.close();
    } else {
      this.open();
    }
  }

  reposition(): void {
    if (!this.opened || typeof window === 'undefined') return;
    const rect = this.anchorElement.getBoundingClientRect();
    const viewW = window.innerWidth;
    const viewH = window.innerHeight;
    const width = Math.round(Math.min(352, Math.max(220, viewW - VIEWPORT_EDGE_PX * 2)));
    const left = Math.round(Math.min(
      Math.max(VIEWPORT_EDGE_PX, rect.left),
      Math.max(VIEWPORT_EDGE_PX, viewW - width - VIEWPORT_EDGE_PX),
    ));

    this.pickerElement.style.width = `${width}px`;
    this.pickerElement.style.left = `${left}px`;

    const spaceAbove = rect.top - VIEWPORT_EDGE_PX * 2;
    const spaceBelow = viewH - rect.bottom - VIEWPORT_EDGE_PX * 2;

    if (spaceAbove >= 220 || spaceAbove >= spaceBelow) {
      this.pickerElement.style.top = 'auto';
      this.pickerElement.style.bottom = `${Math.round(Math.max(VIEWPORT_EDGE_PX, viewH - rect.top + 8))}px`;
      this.pickerElement.style.maxHeight = `${Math.round(Math.max(180, Math.min(380, spaceAbove)))}px`;
    } else {
      this.pickerElement.style.bottom = 'auto';
      this.pickerElement.style.top = `${Math.round(Math.min(viewH - VIEWPORT_EDGE_PX - 180, rect.bottom + 8))}px`;
      this.pickerElement.style.maxHeight = `${Math.round(Math.max(180, Math.min(380, spaceBelow)))}px`;
    }
  }

  setConnected(connected: boolean): void {
    if (this.disposed) return;
    this.connected = connected;
    this.toggleButton.disabled = !connected;
    if (!connected) {
      this.close();
    }
  }

  setCatalog(catalog: EmoteCatalog): void {
    if (this.disposed) return;
    this.catalog = catalog;
    this.recentExpressions = loadRecentExpressions(catalog, this.storage);
    if (this.activeTab !== EMOJI_TAB_ID && !catalog.packs.some(pack => pack.id === this.activeTab)) {
      this.activeTab = EMOJI_TAB_ID;
    }
    if (this.opened) {
      this.renderBody(true);
    }
  }

  recordRecent(recent: RecentExpression): void {
    if (this.disposed) return;
    this.recentExpressions = recordRecentExpression(this.recentExpressions, recent, this.storage);
    if (this.opened && this.searchQuery.trim().length === 0 && this.activeTab === EMOJI_TAB_ID) {
      this.renderBody(true);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.close();
    this.abortController.abort();
    this.pickerElement.replaceChildren();
  }

  private insertEmoji(entry: BuiltinEmoji): void {
    const recent: RecentExpression = { kind: 'emoji', emoji: entry.emoji };
    this.recentExpressions = recordRecentExpression(this.recentExpressions, recent, this.storage);
    this.onInsert(entry.emoji, recent);
    this.onPlayClick?.();
    if (this.opened && this.searchQuery.trim().length === 0 && this.activeTab === EMOJI_TAB_ID) {
      this.renderBody(true);
    }
  }

  private insertCustomEmote(resolved: ResolvedEmote): void {
    const recent: RecentExpression = { kind: 'emote', id: resolved.item.id };
    this.recentExpressions = recordRecentExpression(this.recentExpressions, recent, this.storage);
    this.onInsert(`:${resolved.item.shortcode}:`, recent);
    this.onPlayClick?.();
    if (this.opened && this.searchQuery.trim().length === 0 && this.activeTab === EMOJI_TAB_ID) {
      this.renderBody(true);
    }
  }

  private insertMatch(match: ExpressionMatch): void {
    if (match.kind === 'emoji') {
      this.insertEmoji(match.entry);
    } else {
      this.insertCustomEmote(match.resolved);
    }
  }

  private renderBody(preserveScroll: boolean): void {
    const prevScroll = preserveScroll
      ? this.bodyElement.querySelector<HTMLElement>('.emote-picker-scroll')?.scrollTop ?? 0
      : 0;

    const query = this.searchQuery.trim();
    const fragment = this.doc.createDocumentFragment();

    if (query.length > 0) {
      fragment.append(this.buildSearchPanel(query));
    } else {
      fragment.append(this.buildTabs());
      fragment.append(this.buildTabPanel());
    }

    this.bodyElement.replaceChildren(fragment);

    if (preserveScroll && prevScroll > 0) {
      const scroll = this.bodyElement.querySelector<HTMLElement>('.emote-picker-scroll');
      if (scroll) scroll.scrollTop = prevScroll;
    }
  }

  private buildTabs(): HTMLElement {
    const tabs = this.doc.createElement('div');
    tabs.className = 'emote-pack-tabs';
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '表情分类');

    const emojiTab = this.doc.createElement('button');
    emojiTab.type = 'button';
    emojiTab.role = 'tab';
    emojiTab.className = 'secondary emote-pack-tab';
    emojiTab.setAttribute('aria-selected', String(this.activeTab === EMOJI_TAB_ID));
    emojiTab.textContent = 'Emoji';
    emojiTab.addEventListener('click', () => {
      if (this.activeTab === EMOJI_TAB_ID) return;
      this.activeTab = EMOJI_TAB_ID;
      this.onPlayClick?.();
      this.renderBody(false);
    });
    tabs.append(emojiTab);

    for (const pack of this.catalog.packs) {
      const tab = this.doc.createElement('button');
      tab.type = 'button';
      tab.role = 'tab';
      tab.className = 'secondary emote-pack-tab';
      tab.setAttribute('aria-selected', String(this.activeTab === pack.id));
      tab.textContent = pack.name;
      tab.addEventListener('click', () => {
        if (this.activeTab === pack.id) return;
        this.activeTab = pack.id;
        this.onPlayClick?.();
        this.renderBody(false);
      });
      tabs.append(tab);
    }

    return tabs;
  }

  private buildTabPanel(): HTMLElement {
    const scroll = this.doc.createElement('div');
    scroll.className = 'emote-picker-scroll';
    scroll.setAttribute('role', 'tabpanel');

    if (this.activeTab === EMOJI_TAB_ID) {
      if (this.recentExpressions.length > 0) {
        scroll.append(this.buildRecentSection());
      }
      for (const category of BUILTIN_EMOJI_CATEGORIES) {
        const entries = BUILTIN_EMOJIS.filter(entry => entry.category === category.id);
        if (entries.length === 0) continue;

        const section = this.doc.createElement('div');
        section.className = 'emote-section';

        const heading = this.doc.createElement('h3');
        heading.className = 'emote-section-title';
        heading.textContent = category.name;

        const grid = this.doc.createElement('div');
        grid.className = 'emote-emoji-grid';
        for (const entry of entries) {
          grid.append(this.buildEmojiButton(entry));
        }

        section.append(heading, grid);
        scroll.append(section);
      }
      return scroll;
    }

    const pack = this.catalog.packs.find(candidate => candidate.id === this.activeTab);
    if (!pack || pack.emotes.length === 0) {
      const empty = this.doc.createElement('div');
      empty.className = 'emote-empty';
      const msg = this.doc.createElement('p');
      msg.className = 'hint';
      msg.textContent = '这个表情包暂时是空的';
      empty.append(msg);
      scroll.append(empty);
      return scroll;
    }

    const reducedMotion = this.prefersReducedMotion();
    const grid = this.doc.createElement('div');
    grid.className = 'emote-grid';
    for (const item of pack.emotes) {
      grid.append(this.buildCustomEmoteTile({ item, pack }, reducedMotion, true));
    }
    scroll.append(grid);
    return scroll;
  }

  private buildRecentSection(): HTMLElement {
    const reducedMotion = this.prefersReducedMotion();
    const section = this.doc.createElement('div');
    section.className = 'emote-section';

    const heading = this.doc.createElement('h3');
    heading.className = 'emote-section-title';
    heading.textContent = '最近使用';

    const grid = this.doc.createElement('div');
    grid.className = 'emote-recent-grid';

    for (const item of this.recentExpressions) {
      if (item.kind === 'emoji') {
        const entry = BUILTIN_EMOJI_BY_CHAR.get(item.emoji);
        if (!entry) continue;
        grid.append(this.buildEmojiButton(entry));
      } else {
        const resolved = this.catalog.get(item.id);
        if (!resolved) continue;
        const button = this.doc.createElement('button');
        button.type = 'button';
        button.className = 'emote-emoji-btn emote-recent-custom';
        button.title = `${resolved.item.label} (:${resolved.item.shortcode}:)`;
        button.setAttribute('aria-label', `插入表情 ${resolved.item.label}`);

        const thumb = this.doc.createElement('span');
        thumb.className = 'emote-recent-thumb';
        thumb.append(createEmoteMedia(this.doc, resolved, {
          reducedMotion,
          lazy: false,
          decorative: true,
        }));
        button.append(thumb);
        button.addEventListener('mousedown', event => event.preventDefault());
        button.addEventListener('pointerdown', event => event.preventDefault());
        button.addEventListener('click', () => this.insertCustomEmote(resolved));
        grid.append(button);
      }
    }

    section.append(heading, grid);
    return section;
  }

  private buildSearchPanel(query: string): HTMLElement {
    const scroll = this.doc.createElement('div');
    scroll.className = 'emote-picker-scroll';
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', '搜索结果');

    const results = searchExpressions(query, this.catalog, MAX_SEARCH_RESULTS);
    if (results.length === 0) {
      const empty = this.doc.createElement('div');
      empty.className = 'emote-empty';
      const title = this.doc.createElement('p');
      title.className = 'emote-empty-title';
      title.textContent = '没找到匹配的表情';
      empty.append(title);
      scroll.append(empty);
      return scroll;
    }

    const reducedMotion = this.prefersReducedMotion();
    const grid = this.doc.createElement('div');
    grid.className = 'emote-search-grid';

    for (const match of results) {
      if (match.kind === 'emote') {
        grid.append(this.buildCustomEmoteTile(match.resolved, reducedMotion, false));
      } else {
        const tile = this.doc.createElement('button');
        tile.type = 'button';
        tile.className = 'emote-search-emoji';
        tile.title = match.entry.label;
        tile.setAttribute('aria-label', `插入表情 ${match.entry.label}`);

        const glyph = this.doc.createElement('span');
        glyph.className = 'emote-search-emoji-glyph';
        glyph.setAttribute('aria-hidden', 'true');
        glyph.textContent = match.entry.emoji;

        const label = this.doc.createElement('span');
        label.className = 'emote-tile-label';
        label.textContent = match.entry.label;

        tile.append(glyph, label);
        tile.addEventListener('mousedown', event => event.preventDefault());
        tile.addEventListener('pointerdown', event => event.preventDefault());
        tile.addEventListener('click', () => this.insertEmoji(match.entry));
        grid.append(tile);
      }
    }

    scroll.append(grid);
    return scroll;
  }

  private buildEmojiButton(entry: BuiltinEmoji): HTMLButtonElement {
    const button = this.doc.createElement('button');
    button.type = 'button';
    button.className = 'emote-emoji-btn';
    button.title = entry.label;
    button.setAttribute('aria-label', `插入表情 ${entry.label}`);
    button.textContent = entry.emoji;
    button.addEventListener('mousedown', event => event.preventDefault());
    button.addEventListener('pointerdown', event => event.preventDefault());
    button.addEventListener('click', () => this.insertEmoji(entry));
    return button;
  }

  private buildCustomEmoteTile(
    resolved: ResolvedEmote,
    reducedMotion: boolean,
    lazy: boolean,
  ): HTMLButtonElement {
    const { item } = resolved;
    const tile = this.doc.createElement('button');
    tile.type = 'button';
    tile.className = 'emote-tile';
    tile.dataset.emoteId = item.id;
    tile.title = `${item.label} (:${item.shortcode}:)`;
    tile.setAttribute('aria-label', `插入表情 ${item.label}`);

    const thumb = this.doc.createElement('span');
    thumb.className = 'emote-tile-thumb';
    thumb.append(createEmoteMedia(this.doc, resolved, {
      reducedMotion,
      lazy,
      decorative: true,
    }));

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
    tile.addEventListener('mousedown', event => event.preventDefault());
    tile.addEventListener('pointerdown', event => event.preventDefault());
    tile.addEventListener('click', () => this.insertCustomEmote(resolved));
    return tile;
  }
}
