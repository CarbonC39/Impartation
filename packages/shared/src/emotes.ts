import { z } from 'zod';

export const EMOTE_COOLDOWN_MS = 1000;
export const EMOTE_DISPLAY_MS = 3500;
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

export const emoteSendSchema = z.object({ emoteId: qualifiedEmoteIdSchema }).strict();
export type EmoteSendInput = z.infer<typeof emoteSendSchema>;

export type EmoteEvent = {
  eventId: string;
  sessionId: string;
  userId: string;
  name: string;
  emoteId: string;
  mapId: string;
  sentAt: number;
};
