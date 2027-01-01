import { z } from 'zod';
import type { Zone } from './world.js';

export const PLUGIN_API_VERSION = 2 as const;
export const PLUGIN_MAX_REQUEST_BYTES = 2048;
export const PLUGIN_MAX_EVENT_BYTES = 16_384;
export const CORE_RESERVED_ZONE_KINDS = [
  'board', 'pomodoro', 'Portal', 'wardrobe', 'privateArea', 'privateAreaControl', 'attachment', 'action', 'variantSelector',
] as const;

export const pluginIdSchema = z.string().max(128).regex(/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?(?:[.][a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/);
export const pluginZoneKindSchema = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
const pluginRepositorySchema = z.url({ protocol: /^https$/ }).max(2048).refine(value => {
  const url = URL.parse(value);
  return url !== null && !url.username && !url.password && !url.href.includes('?') && !url.href.includes('#');
}, 'Repository must use HTTPS without credentials, a query, or a fragment');
const pluginIdentityFields = {
  id: pluginIdSchema,
  author: z.string().trim().min(1).max(80),
  repository: pluginRepositorySchema.optional(),
  name: z.string().trim().min(1).max(64),
  version: z.string().trim().min(1).max(32),
  apiVersion: z.literal(PLUGIN_API_VERSION),
  zoneKinds: z.array(pluginZoneKindSchema).min(1).max(16)
    .refine(kinds => new Set(kinds).size === kinds.length, 'Zone kinds must be unique'),
};
const clientPluginLoadSchema = z.enum(['interaction', 'map']);
const clientPluginLabelSchema = z.string().trim().min(1).max(64);

export const pluginManifestSchema = z.object({
  ...pluginIdentityFields,
  server: z.boolean().default(false),
  client: z.strictObject({
    label: clientPluginLabelSchema,
    load: clientPluginLoadSchema,
    style: z.boolean().default(false),
  }).optional(),
  description: z.string().trim().max(240).optional(),
}).strict().refine(manifest => manifest.server || manifest.client !== undefined, 'A plugin requires a client or server entry');
export type PluginManifest = z.infer<typeof pluginManifestSchema>;

export const clientPluginDescriptorSchema = z.object({
  ...pluginIdentityFields,
  server: z.boolean(),
  label: clientPluginLabelSchema.optional(),
  load: clientPluginLoadSchema.optional(),
  clientUrl: z.string().min(1).optional(),
  clientHash: z.string().min(1).optional(),
  styleUrl: z.string().min(1).optional(),
  styleHash: z.string().min(1).optional(),
  assetsBaseUrl: z.string().min(1).optional(),
}).strict().refine(descriptor => {
  const { server, clientUrl, clientHash, label, load, styleUrl, styleHash } = descriptor;
  if (clientUrl === undefined) return server && [clientHash, label, load, styleUrl, styleHash].every(value => value === undefined);
  return clientHash !== undefined && label !== undefined && load !== undefined &&
    (styleUrl === undefined) === (styleHash === undefined);
}, 'Invalid client entry description');
export type ClientPluginDescriptor = z.infer<typeof clientPluginDescriptorSchema>;

export const pluginManifestResponseSchema = z.object({
  plugins: z.array(clientPluginDescriptorSchema),
}).strict();
export type PluginManifestResponse = z.infer<typeof pluginManifestResponseSchema>;

export const pluginRequestOpSchema = z.enum(['open', 'command', 'close', 'resync', 'mapState']);
export type PluginRequestOp = z.infer<typeof pluginRequestOpSchema>;

export const pluginRequestSchema = z.object({
  pluginId: pluginIdSchema,
  zoneId: z.string().trim().min(1).max(128).optional(),
  op: pluginRequestOpSchema,
  command: z.string().trim().min(1).max(64).optional(),
  operationId: z.string().trim().min(1).max(128).optional(),
  payload: z.unknown().optional(),
  sinceRevision: z.number().int().nonnegative().optional(),
}).strict().refine(request => request.op === 'mapState' || request.zoneId !== undefined, {
  path: ['zoneId'],
  message: 'A zone ID is required for zone requests',
}).refine(request => request.op !== 'command' || request.command !== undefined, {
  path: ['command'],
  message: 'A command name is required for command requests',
});
export type PluginRequest = z.infer<typeof pluginRequestSchema>;

export interface PluginResponse {
  ok: boolean;
  message?: string;
  code?: string;
  mapId?: string;
  zoneId?: string;
  resourceId?: string;
  revision?: number;
  data?: unknown;
}

export interface PluginEventMessage {
  pluginId: string;
  mapId: string;
  zoneId: string;
  resourceId: string;
  revision: number;
  event: string;
  payload: unknown;
}

export interface PluginKvEntry<T = unknown> {
  key: string;
  value: T;
  revision: number;
  updatedAt: number;
}

export interface PluginKvStore {
  get<T = unknown>(resourceId: string, key: string): PluginKvEntry<T> | undefined;
  set(resourceId: string, key: string, value: unknown): { revision: number; updatedAt: number };
  delete(resourceId: string, key: string): boolean;
  list(resourceId: string): PluginKvEntry[];
}

export interface PluginActor {
  sessionId: string;
  userId: string;
  name: string;
  role: 'member' | 'admin';
  mapId: string;
  privateAreaId: string;
}

export interface PluginTimerHandle {
  clear(): void;
}

export interface PluginStageParticipant {
  sessionId: string;
  joinedAt: number;
}

export interface PluginRequestContext {
  spaceId: string;
  pluginId: string;
  signal: AbortSignal;
  actor: PluginActor;
  zone: Zone;
  mapId: string;
  resourceId: string;
  kv: PluginKvStore;
  participants(): PluginStageParticipant[];
  assertStillValid(): Promise<boolean>;
  broadcast(event: string, payload: unknown, revision: number): void;
  broadcastMap?(event: string, payload: unknown, revision: number): void;
  nextRevision(resourceId: string): number;
}

export interface PluginMapStateContext {
  spaceId: string;
  pluginId: string;
  actor: PluginActor;
  mapId: string;
  zones: readonly Zone[];
  kv: PluginKvStore;
}

export interface ServerPluginInitContext {
  spaceId: string;
  pluginId: string;
  signal: AbortSignal;
  kv: PluginKvStore;
  config: Readonly<Record<string, unknown>>;
  setTimeout(fn: () => void, ms: number): PluginTimerHandle;
  setInterval(fn: () => void, ms: number): PluginTimerHandle;
  publishResource(resourceId: string, event: string, payload: unknown): number;
}

export interface ServerPluginZoneReference {
  spaceId: string;
  mapId: string;
  privateAreaId: string;
  zone: Readonly<Zone>;
}

export interface ServerPluginPrepareInput {
  config: Readonly<Record<string, unknown>>;
  hostOrigin: string;
  references: readonly Readonly<ServerPluginZoneReference>[];
}

type PluginSnapshot = { revision: number; data: unknown };
type PluginCommandResult = Pick<PluginResponse, 'ok' | 'message' | 'code' | 'revision' | 'data'>;

export interface ServerPluginInstance {
  onMapState?(ctx: PluginMapStateContext): Promise<unknown> | unknown;
  onOpen?(ctx: PluginRequestContext): Promise<PluginSnapshot> | PluginSnapshot;
  onResync?(ctx: PluginRequestContext, sinceRevision?: number): Promise<PluginSnapshot> | PluginSnapshot;
  onCommand?(ctx: PluginRequestContext, command: string, payload: unknown, operationId?: string):
    Promise<PluginCommandResult> | PluginCommandResult;
  onClose?(ctx: Omit<PluginRequestContext, 'assertStillValid'>): Promise<void> | void;
  dispose?(): void;
}

export interface ServerPluginModule {
  validateZone?(zone: Zone): void;
  prepare?(input: ServerPluginPrepareInput): Readonly<Record<string, unknown>>;
  create(ctx: ServerPluginInitContext): ServerPluginInstance;
}

export type ClientPluginModalSize = 'sm' | 'md' | 'lg';

export interface ClientPluginModalControls {
  setTitle(title: string): void;
  setSubtitle(subtitle: string): void;
  setStatus(message: string): void;
  close(): void;
}

export interface ClientPluginEntryDescriptor {
  label?: string;
  icon?: string;
  title?: string;
  size?: ClientPluginModalSize;
}

export interface ClientPluginStageControls {
  show(participants: readonly PluginStageParticipant[]): void;
  update(participants: readonly PluginStageParticipant[]): void;
  hide(): void;
}

export interface ClientPluginToolWindowHandle {
  readonly root: ShadowRoot;
  readonly signal: AbortSignal;
  readonly screen: HTMLElement;
  readonly links: HTMLElement;
  setTitle(title: string): void;
  setMaximized(value: boolean): void;
  close(): void;
}

export interface ClientPluginToolWindowOptions {
  title: string;
  onClose?: () => void;
  layout?: 'normal' | 'maximized';
  input?: 'game' | 'tool';
}

export type BuiltinSfxName =
  | 'uiClick'
  | 'modalOpen'
  | 'modalClose'
  | 'notify'
  | 'presenceJoin'
  | 'presenceLeave';

export type ClientPluginMusicStatus = 'playing' | 'blocked' | 'error' | 'idle';

export interface ClientPluginMusicTrack {
  url: string;
  playbackId?: string;
  startedAt?: number;
  durationMs?: number;
  loop?: boolean;
  weight: number;
}

export interface ClientPluginAudioControls {
  playSfx(name: BuiltinSfxName): void;
  isSfxAudible(): boolean;
  duckMusic(weight: number): () => void;
  setMusicTrack?(sourceId: string, track: ClientPluginMusicTrack | null): void;
  onMusicStatus?(listener: (status: ClientPluginMusicStatus) => void): () => void;
  retryPlayback?(): void;
}

export type ClientPluginPlayerState = { x: number; y: number; privateAreaId: string };

export interface ClientPluginMapContext {
  pluginId: string;
  mapId: string;
  signal: AbortSignal;
  tileSize: number;
  zones: readonly Zone[];
  zonePrivateAreaId(zoneId: string): string;
  assetUrl(relativePath: string): string;
  fetchMapState(): Promise<PluginResponse>;
  onEvent(listener: (event: PluginEventMessage) => void): () => void;
  onPlayerState(listener: (state: ClientPluginPlayerState) => void): () => void;
  serverNow(): number;
  isConnected(): boolean;
  audio?: ClientPluginAudioControls;
}

export interface ClientPluginContext {
  pluginId: string;
  signal: AbortSignal;
  zone: Zone;
  assetUrl(relativePath: string): string;
  open(): Promise<PluginResponse>;
  resync(sinceRevision?: number): Promise<PluginResponse>;
  command(command: string, payload?: unknown, operationId?: string): Promise<PluginResponse>;
  closeSession(): Promise<void>;
  onEvent(listener: (event: PluginEventMessage) => void): () => void;
  serverNow(): number;
  isConnected(): boolean;
  audio?: ClientPluginAudioControls;
  stage?: ClientPluginStageControls;
  openToolWindow?(options: ClientPluginToolWindowOptions): ClientPluginToolWindowHandle;
}

export interface ClientPluginModule {
  mountMap?(ctx: ClientPluginMapContext): (() => void) | void;
  entry?(zone: Zone): ClientPluginEntryDescriptor;
  mount(body: HTMLElement, controls: ClientPluginModalControls, ctx: ClientPluginContext): (() => void) | void;
}
