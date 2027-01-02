import { randomInt } from 'node:crypto';
import type { PluginRequestContext, ServerPluginModule, Zone } from '@impartation/shared';
import { parseRandomProperties } from '../../packages/shared/src/official-plugins.js';
import {
  RANDOM_COMMAND_ROLL,
  RANDOM_EVENT_ROLLED,
  RANDOM_MAX_HISTORY,
  type RandomConfig,
  type RandomResult,
} from './shared.js';

interface BucketState {
  revision: number;
  history: RandomResult[];
}

function bucketKey(mapId: string, resourceId: string, privateAreaId: string): string {
  return JSON.stringify([mapId, resourceId, privateAreaId]);
}

function rollValues(config: RandomConfig): { values: number[]; total?: number } {
  if (config.mode === 'coin') {
    return { values: [randomInt(0, 2)] };
  }
  if (config.mode === 'integer') {
    const value = config.min === config.max ? config.min : randomInt(config.min, config.max + 1);
    return { values: [value] };
  }
  const values: number[] = [];
  let total = 0;
  for (let index = 0; index < config.count; index += 1) {
    const die = randomInt(1, config.sides + 1);
    values.push(die);
    total += die;
  }
  return { values, total };
}

function extractErrorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '参数配置无效';
}

function readConfig(zone: Zone): RandomConfig {
  return parseRandomProperties(zone.properties);
}

const plugin: ServerPluginModule = {
  validateZone(zone) {
    readConfig(zone);
  },

  prepare({ references }) {
    const configsByResource = new Map<string, { config: RandomConfig; location: string }>();
    for (const ref of references) {
      const config = readConfig(ref.zone);
      const key = `${ref.spaceId}\0${ref.zone.resourceId}`;
      const location = `${ref.mapId}/${ref.zone.id}`;
      const existing = configsByResource.get(key);
      if (
        existing && (
          existing.config.mode !== config.mode
          || existing.config.count !== config.count
          || existing.config.sides !== config.sides
          || existing.config.min !== config.min
          || existing.config.max !== config.max
        )
      ) {
        throw new Error(
          `Random resource "${ref.zone.resourceId}" in Space "${ref.spaceId}" has conflicting configurations at "${existing.location}" and "${location}"`,
        );
      }
      configsByResource.set(key, { config, location });
    }
    return {};
  },

  create() {
    const buckets = new Map<string, BucketState>();

    const getBucket = (key: string): BucketState => {
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { revision: 0, history: [] };
        buckets.set(key, bucket);
      }
      return bucket;
    };

    const snapshot = (ctx: PluginRequestContext) => {
      const config = readConfig(ctx.zone);
      const bucket = buckets.get(bucketKey(ctx.mapId, ctx.resourceId, ctx.actor.privateAreaId));
      return {
        revision: bucket?.revision ?? 0,
        data: {
          config,
          history: bucket ? [...bucket.history] : [],
        },
      };
    };

    return {
      onOpen: snapshot,
      onResync: snapshot,

      async onCommand(ctx, command) {
        if (command !== RANDOM_COMMAND_ROLL) {
          return { ok: false, code: 'UNKNOWN_COMMAND', message: `不支持的操作：${command}` };
        }

        let config: RandomConfig;
        try {
          config = readConfig(ctx.zone);
        } catch (error) {
          return { ok: false, code: 'INVALID_CONFIG', message: extractErrorMessage(error) };
        }

        if (!(await ctx.assertStillValid())) {
          return { ok: false, code: 'OUT_OF_ZONE', message: '请回到互动区域后重试' };
        }

        const key = bucketKey(ctx.mapId, ctx.resourceId, ctx.actor.privateAreaId);
        const bucket = getBucket(key);
        const prevRevision = bucket.revision;
        const revision = ctx.nextRevision(ctx.resourceId);
        const { values, total } = rollValues(config);

        const result: RandomResult = {
          revision,
          mode: config.mode,
          values,
          ...(total !== undefined ? { total } : {}),
          actorName: ctx.actor.name,
          createdAt: Date.now(),
        };

        bucket.revision = revision;
        bucket.history.unshift(result);
        if (bucket.history.length > RANDOM_MAX_HISTORY) {
          bucket.history.length = RANDOM_MAX_HISTORY;
        }

        ctx.broadcast(RANDOM_EVENT_ROLLED, { result, prevRevision }, revision);
        return {
          ok: true,
          revision,
          data: { result, prevRevision, config },
        };
      },

      dispose() {
        buckets.clear();
      },
    };
  },
};

export default plugin;
