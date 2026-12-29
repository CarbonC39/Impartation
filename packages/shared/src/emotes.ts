import { z } from 'zod';

export const EMOTE_DISPLAY_MS = 3500;
export const MAX_EMOTES_PER_CHAT_MESSAGE = 8;
export const EMOTE_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const EMOTE_MAX_DIMENSION = 512;
export const EMOTE_MAX_FRAMES = 120;
export const EMOTE_MAX_DECODED_PIXELS = 16_000_000;
export const EMOTE_MAX_PER_PACK = 200;
export const EMOTE_MAX_TOTAL = 1000;
export const EMOTE_MAX_SCAN_BYTES = 256 * 1024 * 1024;
export const EMOTE_MAX_SCAN_MS = 10_000;
export const EMOTE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

export const emoteMimeTypeSchema = z.enum(EMOTE_MIME_TYPES);
export type EmoteMimeType = z.infer<typeof emoteMimeTypeSchema>;

export const emoteSegmentIdSchema = z.string().min(1).max(80).regex(/^[a-z0-9][a-z0-9_-]*$/);
export const qualifiedEmoteIdSchema = z.string().min(3).max(161).regex(/^[a-z0-9][a-z0-9_-]*:[a-z0-9][a-z0-9_-]*$/);
export const emoteShortcodeSchema = z.string().min(1).max(64).regex(/^[^\s:：]+$/);

export const emotePackConfigSchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  pixelArt: z.boolean().optional(),
}).strict();
export type EmotePackConfig = z.infer<typeof emotePackConfigSchema>;

export const emoteItemSchema = z.object({
  id: qualifiedEmoteIdSchema,
  packId: emoteSegmentIdSchema,
  emoteId: emoteSegmentIdSchema,
  label: z.string().min(1).max(64),
  shortcode: emoteShortcodeSchema,
  url: z.string().min(1),
  mimeType: emoteMimeTypeSchema,
  width: z.number().int().min(1).max(EMOTE_MAX_DIMENSION),
  height: z.number().int().min(1).max(EMOTE_MAX_DIMENSION),
  animated: z.boolean(),
  frameCount: z.number().int().min(1).max(EMOTE_MAX_FRAMES),
}).strict();
export type EmoteItem = z.infer<typeof emoteItemSchema>;

export const emotePackSchema = z.object({
  id: emoteSegmentIdSchema,
  name: z.string().min(1).max(64),
  pixelArt: z.boolean(),
  source: z.enum(['builtin', 'world']),
  emotes: z.array(emoteItemSchema),
}).strict();
export type EmotePack = z.infer<typeof emotePackSchema>;

export const emoteManifestResponseSchema = z.object({ packs: z.array(emotePackSchema) }).strict();
export type EmoteManifestResponse = z.infer<typeof emoteManifestResponseSchema>;

export type ChatEmoteSegment<T> =
  | { type: 'text'; text: string }
  | { type: 'emote'; emote: T; raw: string };
export type ChatMessageEmoteKind = 'text-only' | 'single-emote' | 'mixed';
export type ParsedChatEmotes<T> = {
  kind: ChatMessageEmoteKind;
  segments: ChatEmoteSegment<T>[];
  emoteCount: number;
};

export function parseChatEmotes<T>(
  text: string,
  resolveByShortcode: (shortcode: string) => T | undefined,
  maxEmotes = MAX_EMOTES_PER_CHAT_MESSAGE,
): ParsedChatEmotes<T> {
  const pattern = /:([^\s:：]{1,64}):/g;
  const segments: ChatEmoteSegment<T>[] = [];
  let emoteCount = 0;
  let textStart = 0;
  while (emoteCount < maxEmotes) {
    const match = pattern.exec(text);
    if (!match) break;
    const emote = resolveByShortcode(match[1]);
    if (emote === undefined) {
      // The closing colon can also open the next shortcode.
      pattern.lastIndex = match.index + 1;
      continue;
    }
    if (match.index > textStart) segments.push({ type: 'text', text: text.slice(textStart, match.index) });
    segments.push({ type: 'emote', emote, raw: match[0] });
    emoteCount++;
    textStart = pattern.lastIndex;
  }
  if (textStart < text.length) segments.push({ type: 'text', text: text.slice(textStart) });

  let kind: ChatMessageEmoteKind = 'text-only';
  if (emoteCount === 1 && segments.every(segment => segment.type === 'emote' || segment.text.trim() === '')) {
    kind = 'single-emote';
  } else if (emoteCount > 0) {
    kind = 'mixed';
  }
  return { kind, segments, emoteCount };
}
