import {
  emoteManifestResponseSchema,
  type EmoteItem,
  type EmoteManifestResponse,
  type EmotePack,
} from '@impartation/shared';
import { readPreference, writePreference } from '../preferences.js';
import {
  BUILTIN_EMOJIS,
  BUILTIN_EMOJI_BY_CHAR,
  type BuiltinEmoji,
} from './builtinEmojis.js';

export const EMOTE_RECENT_STORAGE_KEY = 'virtual-workspace-emote-recent';
export const MAX_RECENT_EXPRESSIONS = 12;

const MANIFEST_TIMEOUT_MS = 10_000;

export type ResolvedEmote = {
  item: EmoteItem;
  pack: EmotePack;
};

export type RecentExpression =
  | { kind: 'emoji'; emoji: string }
  | { kind: 'emote'; id: string };

export type ExpressionMatch =
  | { kind: 'emote'; resolved: ResolvedEmote }
  | { kind: 'emoji'; entry: BuiltinEmoji };

export interface EmotePreferenceReadStorage {
  read: (key: string) => string | null;
}

export interface EmotePreferenceWriteStorage {
  write: (key: string, value: string) => void;
}

export class EmoteCatalog {
  readonly packs: readonly EmotePack[];
  readonly allEmotes: readonly ResolvedEmote[];
  private readonly byId = new Map<string, ResolvedEmote>();
  private readonly byShortcode = new Map<string, ResolvedEmote>();

  constructor(manifest: EmoteManifestResponse) {
    const parsed = emoteManifestResponseSchema.parse(manifest);
    const packs: EmotePack[] = [];
    const allEmotes: ResolvedEmote[] = [];

    for (const pack of parsed.packs) {
      const normalizedEmotes: EmoteItem[] = [];
      for (const item of pack.emotes) {
        if (this.byId.has(item.id)) continue;
        normalizedEmotes.push(item);
      }
      const normalizedPack: EmotePack = {
        ...pack,
        emotes: normalizedEmotes,
      };
      packs.push(normalizedPack);
      for (const item of normalizedEmotes) {
        const resolved: ResolvedEmote = { item, pack: normalizedPack };
        this.byId.set(item.id, resolved);
        const shortcodeKey = item.shortcode.toLowerCase();
        if (!this.byShortcode.has(shortcodeKey)) {
          this.byShortcode.set(shortcodeKey, resolved);
        }
        allEmotes.push(resolved);
      }
    }

    this.packs = packs;
    this.allEmotes = allEmotes;
  }

  get(qualifiedId: string): ResolvedEmote | undefined {
    return this.byId.get(qualifiedId);
  }

  getByShortcode(shortcode: string): ResolvedEmote | undefined {
    return this.byShortcode.get(shortcode.toLowerCase());
  }

  isEmpty(): boolean {
    return this.allEmotes.length === 0;
  }
}

function recentKey(entry: RecentExpression): string {
  return entry.kind === 'emoji' ? `emoji:${entry.emoji}` : `emote:${entry.id}`;
}

export function loadRecentExpressions(
  catalog: EmoteCatalog,
  storage?: EmotePreferenceReadStorage,
): RecentExpression[] {
  const raw = storage
    ? storage.read(EMOTE_RECENT_STORAGE_KEY)
    : readPreference(EMOTE_RECENT_STORAGE_KEY);
  if (!raw) return [];

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const result: RecentExpression[] = [];
    const seen = new Set<string>();

    for (const entry of parsed) {
      if (result.length >= MAX_RECENT_EXPRESSIONS) break;
      if (!entry || typeof entry !== 'object') continue;
      const candidate = entry as Record<string, unknown>;
      if (candidate.kind === 'emoji' && typeof candidate.emoji === 'string') {
        if (!BUILTIN_EMOJI_BY_CHAR.has(candidate.emoji)) continue;
        const item: RecentExpression = { kind: 'emoji', emoji: candidate.emoji };
        const key = recentKey(item);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(item);
      } else if (candidate.kind === 'emote' && typeof candidate.id === 'string') {
        if (!catalog.get(candidate.id)) continue;
        const item: RecentExpression = { kind: 'emote', id: candidate.id };
        const key = recentKey(item);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(item);
      }
    }
    return result;
  } catch {
    return [];
  }
}

export function recordRecentExpression(
  current: readonly RecentExpression[],
  next: RecentExpression,
  storage?: EmotePreferenceWriteStorage,
): RecentExpression[] {
  const targetKey = recentKey(next);
  const updated: RecentExpression[] = [next];
  const seen = new Set<string>([targetKey]);

  for (const entry of current) {
    if (updated.length >= MAX_RECENT_EXPRESSIONS) break;
    const key = recentKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    updated.push(entry);
  }

  const serialized = JSON.stringify(updated);
  if (storage) {
    storage.write(EMOTE_RECENT_STORAGE_KEY, serialized);
  } else {
    writePreference(EMOTE_RECENT_STORAGE_KEY, serialized);
  }
  return updated;
}

function matchRankForEmote(resolved: ResolvedEmote, q: string): number {
  const shortcode = resolved.item.shortcode.toLowerCase();
  const label = resolved.item.label.toLowerCase();
  const emoteId = resolved.item.emoteId.toLowerCase();
  const packName = resolved.pack.name.toLowerCase();

  if (shortcode === q || label === q) return 0;
  if (shortcode.startsWith(q) || label.startsWith(q) || emoteId.startsWith(q)) return 2;
  if (shortcode.includes(q) || label.includes(q) || emoteId.includes(q)) return 4;
  if (packName === q || packName.startsWith(q) || packName.includes(q)) return 5;
  return -1;
}

function matchRankForEmoji(entry: BuiltinEmoji, q: string): number {
  const label = entry.label.toLowerCase();
  if (entry.emoji === q || label === q) return 1;
  let best = -1;
  if (label.startsWith(q)) best = 3;
  else if (label.includes(q)) best = 5;

  for (const keyword of entry.keywords) {
    const lower = keyword.toLowerCase();
    if (lower === q) return 1;
    if (lower.startsWith(q)) {
      if (best === -1 || 3 < best) best = 3;
    } else if (lower.includes(q)) {
      if (best === -1 || 5 < best) best = 5;
    }
  }
  return best;
}

export function searchExpressions(
  query: string,
  catalog: EmoteCatalog,
  limit = 48,
): ExpressionMatch[] {
  const q = query.trim().toLowerCase();
  if (!q || limit <= 0) return [];

  const scored: Array<{ rank: number; order: number; match: ExpressionMatch }> = [];
  let order = 0;

  for (const resolved of catalog.allEmotes) {
    const rank = matchRankForEmote(resolved, q);
    if (rank >= 0) {
      scored.push({ rank, order: order++, match: { kind: 'emote', resolved } });
    }
  }

  for (const entry of BUILTIN_EMOJIS) {
    const rank = matchRankForEmoji(entry, q);
    if (rank >= 0) {
      scored.push({ rank, order: order++, match: { kind: 'emoji', entry } });
    }
  }

  scored.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.order - b.order));
  return scored.slice(0, limit).map(item => item.match);
}

export function insertIntoChatInput(input: HTMLInputElement, snippet: string): void {
  const value = input.value;
  const start = input.selectionStart ?? value.length;
  const end = input.selectionEnd ?? start;
  const before = value.slice(0, start);
  const after = value.slice(end);

  const maxLength = typeof input.maxLength === 'number' && input.maxLength > 0
    ? input.maxLength
    : Number.POSITIVE_INFINITY;
  const available = Math.max(0, maxLength - before.length - after.length);

  let toInsert = snippet;
  if (toInsert.length > available) {
    const trimmed = toInsert.trimEnd();
    if (trimmed.length > 0 && trimmed.length <= available) {
      toInsert = trimmed;
    } else {
      return;
    }
  }

  input.value = `${before}${toInsert}${after}`;
  const nextCursor = before.length + toInsert.length;
  if (typeof input.setSelectionRange === 'function') {
    input.setSelectionRange(nextCursor, nextCursor);
  }
  if (typeof input.dispatchEvent === 'function') {
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

function prefixEmoteUrls(manifest: EmoteManifestResponse, baseUrl: string): EmoteManifestResponse {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return manifest;
  return {
    packs: manifest.packs.map(pack => ({
      ...pack,
      emotes: pack.emotes.map(item => ({
        ...item,
        url: item.url.startsWith('/') ? `${trimmed}${item.url}` : item.url,
      })),
    })),
  };
}

export async function fetchEmoteCatalog(baseUrl = ''): Promise<EmoteCatalog> {
  const trimmedBase = baseUrl.trim().replace(/\/+$/, '');
  const manifestUrl = trimmedBase ? `${trimmedBase}/api/emotes/manifest` : '/api/emotes/manifest';
  const init: RequestInit =
    typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
      ? { signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) }
      : {};
  const response = await fetch(manifestUrl, init);
  if (!response.ok) {
    throw new Error(`Emote manifest request failed with HTTP ${response.status}`);
  }
  const raw: unknown = await response.json();
  const parsed = emoteManifestResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid emote manifest response: ${parsed.error.message}`);
  }
  return new EmoteCatalog(prefixEmoteUrls(parsed.data, trimmedBase));
}
