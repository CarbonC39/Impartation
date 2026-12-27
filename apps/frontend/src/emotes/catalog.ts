import {
  emoteManifestResponseSchema,
  type EmoteItem,
  type EmoteManifestResponse,
  type EmotePack,
} from '@impartation/shared';
import { readPreference, writePreference } from '../preferences.js';

export const EMOTE_QUICKBAR_SIZE = 6;
export const EMOTE_QUICKBAR_STORAGE_KEY = 'virtual-workspace-emote-quickbar';

const MANIFEST_TIMEOUT_MS = 10_000;

export type ResolvedEmote = {
  item: EmoteItem;
  pack: EmotePack;
};

export interface QuickbarReadStorage {
  read: (key: string) => string | null;
}

export interface QuickbarWriteStorage {
  write: (key: string, value: string) => void;
}

export class EmoteCatalog {
  readonly packs: readonly EmotePack[];
  readonly allEmotes: readonly ResolvedEmote[];
  private readonly byId = new Map<string, ResolvedEmote>();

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
        allEmotes.push(resolved);
      }
    }

    this.packs = packs;
    this.allEmotes = allEmotes;
  }

  get(qualifiedId: string): ResolvedEmote | undefined {
    return this.byId.get(qualifiedId);
  }

  isEmpty(): boolean {
    return this.allEmotes.length === 0;
  }
}

function normalizeSlots(slots: readonly (string | null)[]): (string | null)[] {
  const result: (string | null)[] = Array.from({ length: EMOTE_QUICKBAR_SIZE }, () => null);
  for (let i = 0; i < EMOTE_QUICKBAR_SIZE && i < slots.length; i++) {
    const value = slots[i];
    result[i] = typeof value === 'string' && value.length > 0 ? value : null;
  }
  return result;
}

export function loadQuickbarSlots(
  catalog: EmoteCatalog,
  storage?: QuickbarReadStorage,
): (string | null)[] {
  const slots: (string | null)[] = Array.from({ length: EMOTE_QUICKBAR_SIZE }, () => null);
  if (catalog.isEmpty()) return slots;

  const raw = storage
    ? storage.read(EMOTE_QUICKBAR_STORAGE_KEY)
    : readPreference(EMOTE_QUICKBAR_STORAGE_KEY);

  const used = new Set<string>();
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (let i = 0; i < EMOTE_QUICKBAR_SIZE && i < parsed.length; i++) {
          const id: unknown = parsed[i];
          if (typeof id === 'string' && !used.has(id) && catalog.get(id)) {
            slots[i] = id;
            used.add(id);
          }
        }
      }
    } catch {
      // Ignore malformed stored quickbar JSON and fall back to catalog defaults.
    }
  }

  let nextCatalogIndex = 0;
  for (let i = 0; i < EMOTE_QUICKBAR_SIZE; i++) {
    if (slots[i] !== null) continue;
    while (nextCatalogIndex < catalog.allEmotes.length) {
      const candidate = catalog.allEmotes[nextCatalogIndex++]!.item.id;
      if (!used.has(candidate)) {
        slots[i] = candidate;
        used.add(candidate);
        break;
      }
    }
  }

  return slots;
}

export function saveQuickbarSlots(
  slots: readonly (string | null)[],
  storage?: QuickbarWriteStorage,
): void {
  const serialized = JSON.stringify(normalizeSlots(slots));
  if (storage) {
    storage.write(EMOTE_QUICKBAR_STORAGE_KEY, serialized);
  } else {
    writePreference(EMOTE_QUICKBAR_STORAGE_KEY, serialized);
  }
}

export function assignQuickbarSlot(
  slots: readonly (string | null)[],
  slotIndex: number,
  emoteId: string,
): (string | null)[] {
  const next = normalizeSlots(slots);
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= EMOTE_QUICKBAR_SIZE) {
    return next;
  }
  const existingIndex = next.indexOf(emoteId);
  if (existingIndex === slotIndex) return next;
  if (existingIndex !== -1) {
    next[existingIndex] = next[slotIndex] ?? null;
  }
  next[slotIndex] = emoteId;
  return next;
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
