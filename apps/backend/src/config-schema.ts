import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CHAT_COOLDOWN_MS, TILE_SIZE, clientConfigSchema, pluginIdSchema, voiceConfigSchema, voiceCredentialsSchema } from '@impartation/shared';

const DEFAULT_IDENTITY_SECRET = 'development-only-identity-secret-change-before-production';
const defaultDatabasePath = fileURLToPath(new URL('../../../data/world.sqlite', import.meta.url));
const defaultMapRegistryPath = fileURLToPath(new URL('../../../assets/maps/registry.json', import.meta.url));
export const DEFAULT_OFFICIAL_PLUGINS = 'web';

export const configSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(2567),
  DATABASE_PATH: z.string().default(defaultDatabasePath),
  WORLD_DIR: z.string().trim().min(1).optional(),
  SPACE_MAX_CLIENTS: z.coerce.number().int().min(1).max(65535).default(32),
  RECONNECTION_SECONDS: z.coerce.number().int().min(5).max(300).default(20),
  PRIVATE_AREA_IDLE_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  AWAY_BLUR_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(1500),
  AWAY_IDLE_SECONDS: z.coerce.number().int().min(0).max(3600).default(180),
  FRONTEND_DIST_PATH: z.string().optional(),
  ENABLED_PLUGINS: z.string().default(''),
  OFFICIAL_PLUGINS: z.string().default(DEFAULT_OFFICIAL_PLUGINS),
  IDENTITY_SECRET: z.string().min(32).default(DEFAULT_IDENTITY_SECRET),
  IDENTITY_BASE_URL: z.url().default('http://localhost:5173'),
  IDENTITY_TRUSTED_ORIGINS: z.string().default('http://localhost:5173,http://127.0.0.1:5173,http://localhost:2567,http://127.0.0.1:2567,http://127.0.0.1:2568'),
  REGISTRATION_MODE: z.enum(['open', 'code', 'admin']).default('open'),
  REGISTRATION_CODE: z.string().optional(),
  VOICE_ICE_SERVERS: z.string().default('[{"urls":"stun:stun.l.google.com:19302"}]'),
  VOICE_TURN_URLS: z.string().optional(),
  VOICE_TURN_SHARED_SECRET: z.string().min(32).optional(),
  VOICE_TURN_CREDENTIAL_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3600),
  VOICE_CONNECT_RADIUS_TILES: z.coerce.number().positive().default(20),
  VOICE_DISCONNECT_RADIUS_TILES: z.coerce.number().positive().default(24),
  VOICE_MAX_PEERS: z.coerce.number().int().min(1).max(32).default(6),
  VOICE_SCAN_INTERVAL_MS: z.coerce.number().int().min(250).max(5000).default(1000),
});

export type RawAppConfig = z.infer<typeof configSchema>;
export type AppConfig = RawAppConfig & {
  WORLD_ROOT: string;
  MAP_REGISTRY_PATH: string;
  enabledPlugins: string[];
  officialPlugins: string[];
};

export function parseEnabledPlugins(value: string): string[] {
  const ids = value.split(',').map(id => id.trim()).filter(Boolean);
  return [...new Set(ids.map(id => {
    if (!pluginIdSchema.safeParse(id).success) {
      throw new Error(`Invalid plugin ID in ENABLED_PLUGINS, OFFICIAL_PLUGINS or --plugins: ${JSON.stringify(id)}`);
    }
    return id;
  }))];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = configSchema.parse(env);

  const WORLD_ROOT = resolve(parsed.WORLD_DIR ?? dirname(defaultMapRegistryPath));

  const config: AppConfig = {
    ...parsed,
    WORLD_ROOT,
    MAP_REGISTRY_PATH: join(WORLD_ROOT, 'registry.json'),
    enabledPlugins: parseEnabledPlugins(parsed.ENABLED_PLUGINS),
    officialPlugins: parseEnabledPlugins(parsed.OFFICIAL_PLUGINS),
  };

  const voiceTurnUrls = config.VOICE_TURN_URLS?.split(',').map(value => value.trim()).filter(Boolean) ?? [];
  if (Boolean(voiceTurnUrls.length) !== Boolean(config.VOICE_TURN_SHARED_SECRET)) {
    throw new Error('VOICE_TURN_URLS and VOICE_TURN_SHARED_SECRET must be configured together');
  }
  voiceCredentialsSchema.parse({ iceServers: voiceTurnUrls.map(urls => ({ urls })), expiresAt: 0 });

  if (config.REGISTRATION_MODE === 'code' && !config.REGISTRATION_CODE?.trim()) {
    throw new Error('REGISTRATION_CODE is required in code registration mode');
  }

  const voiceConfig = voiceConfigSchema.parse({
    iceServers: JSON.parse(config.VOICE_ICE_SERVERS) as unknown,
    connectRadius: config.VOICE_CONNECT_RADIUS_TILES * TILE_SIZE,
    disconnectRadius: config.VOICE_DISCONNECT_RADIUS_TILES * TILE_SIZE,
    maxPeers: config.VOICE_MAX_PEERS,
    scanIntervalMs: config.VOICE_SCAN_INTERVAL_MS,
  });

  if (env.NODE_ENV === 'production' && (!env.IDENTITY_SECRET || !env.IDENTITY_BASE_URL ||
    !env.IDENTITY_TRUSTED_ORIGINS || config.IDENTITY_SECRET === DEFAULT_IDENTITY_SECRET)) {
    throw new Error('Production requires a private IDENTITY_SECRET, IDENTITY_BASE_URL and IDENTITY_TRUSTED_ORIGINS');
  }

  const clientConfig = clientConfigSchema.parse({
    away: { blurDelayMs: config.AWAY_BLUR_DELAY_MS, idleMs: config.AWAY_IDLE_SECONDS * 1000 },
    chat: { cooldownMs: CHAT_COOLDOWN_MS },
  });
  return { config, clientConfig, voiceConfig, voiceTurnUrls };
}

export type LoadedConfig = ReturnType<typeof loadConfig>;
