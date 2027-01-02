import {
  RANDOM_DEFAULT_COUNT,
  RANDOM_DEFAULT_MAX,
  RANDOM_DEFAULT_MIN,
  RANDOM_DEFAULT_MODE,
  RANDOM_DEFAULT_SIDES,
  RANDOM_MAX_COUNT,
  RANDOM_MAX_INTEGER,
  RANDOM_MAX_SIDES,
  RANDOM_MIN_COUNT,
  RANDOM_MIN_INTEGER,
  RANDOM_MIN_SIDES,
  type RandomMode,
} from '../../packages/shared/src/official-plugins.js';

export type { RandomMode };

export interface RandomConfig {
  mode: RandomMode;
  count: number;
  sides: number;
  min: number;
  max: number;
}

export interface RandomResult {
  revision: number;
  mode: RandomMode;
  values: number[];
  total?: number;
  actorName: string;
  createdAt: number;
}

export interface RandomSnapshot {
  config: RandomConfig;
  history: RandomResult[];
}

export interface RandomRollPayload {
  result: RandomResult;
  prevRevision: number;
  config?: RandomConfig;
}

export const RANDOM_MAX_HISTORY = 20;
export const RANDOM_COMMAND_ROLL = 'roll';
export const RANDOM_EVENT_ROLLED = 'rolled';

export const RANDOM_DEFAULT_CONFIG: RandomConfig = {
  mode: RANDOM_DEFAULT_MODE,
  count: RANDOM_DEFAULT_COUNT,
  sides: RANDOM_DEFAULT_SIDES,
  min: RANDOM_DEFAULT_MIN,
  max: RANDOM_DEFAULT_MAX,
};

const DICE_COUNT_MIN = RANDOM_MIN_COUNT;
const DICE_COUNT_MAX = RANDOM_MAX_COUNT;
const DICE_SIDES_MIN = RANDOM_MIN_SIDES;
const DICE_SIDES_MAX = RANDOM_MAX_SIDES;
const INTEGER_BOUND_MIN = RANDOM_MIN_INTEGER;
const INTEGER_BOUND_MAX = RANDOM_MAX_INTEGER;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export function isRandomMode(value: unknown): value is RandomMode {
  return value === 'dice' || value === 'coin' || value === 'integer';
}

export function parseRandomConfig(value: unknown): RandomConfig | null {
  if (!isRecord(value) || !isRandomMode(value.mode)) return null;
  if (!isIntInRange(value.count, DICE_COUNT_MIN, DICE_COUNT_MAX)) return null;
  if (!isIntInRange(value.sides, DICE_SIDES_MIN, DICE_SIDES_MAX)) return null;
  if (!isIntInRange(value.min, INTEGER_BOUND_MIN, INTEGER_BOUND_MAX)) return null;
  if (!isIntInRange(value.max, INTEGER_BOUND_MIN, INTEGER_BOUND_MAX)) return null;
  if (value.min > value.max) return null;
  return {
    mode: value.mode,
    count: value.count,
    sides: value.sides,
    min: value.min,
    max: value.max,
  };
}

export function parseRandomResult(value: unknown): RandomResult | null {
  if (!isRecord(value)) return null;
  if (!isRandomMode(value.mode)) return null;
  if (typeof value.revision !== 'number' || !Number.isInteger(value.revision) || value.revision < 1) return null;
  if (typeof value.actorName !== 'string' || !value.actorName.trim()) return null;
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return null;
  if (!Array.isArray(value.values) || value.values.length === 0 || value.values.length > DICE_COUNT_MAX) return null;
  if (!value.values.every(item => typeof item === 'number' && Number.isInteger(item))) return null;

  const values = [...(value.values as number[])];
  if (value.mode === 'coin') {
    if (values.length !== 1 || (values[0] !== 0 && values[0] !== 1)) return null;
  } else if (value.mode === 'integer') {
    if (values.length !== 1 || !isIntInRange(values[0], INTEGER_BOUND_MIN, INTEGER_BOUND_MAX)) return null;
  } else {
    if (!values.every(item => isIntInRange(item, 1, DICE_SIDES_MAX))) return null;
  }

  let total: number | undefined;
  if (value.mode === 'dice') {
    const computed = values.reduce((sum, n) => sum + n, 0);
    if (value.total !== undefined) {
      if (typeof value.total !== 'number' || !Number.isInteger(value.total) || value.total !== computed) return null;
      total = value.total;
    } else {
      total = computed;
    }
  }

  return {
    revision: value.revision,
    mode: value.mode,
    values,
    ...(total !== undefined ? { total } : {}),
    actorName: value.actorName,
    createdAt: value.createdAt,
  };
}

export function parseRandomSnapshot(value: unknown): RandomSnapshot | null {
  if (!isRecord(value)) return null;
  const config = parseRandomConfig(value.config);
  if (!config) return null;
  if (!Array.isArray(value.history)) return null;
  const history: RandomResult[] = [];
  for (const entry of value.history) {
    const parsed = parseRandomResult(entry);
    if (!parsed) return null;
    history.push(parsed);
  }
  return { config, history };
}

export function parseRandomRollPayload(value: unknown): RandomRollPayload | null {
  if (!isRecord(value)) return null;
  const result = parseRandomResult(value.result);
  if (!result) return null;
  if (typeof value.prevRevision !== 'number' || !Number.isInteger(value.prevRevision) || value.prevRevision < 0) {
    return null;
  }
  if (value.prevRevision >= result.revision) return null;
  let config: RandomConfig | undefined;
  if (value.config !== undefined) {
    const parsedConfig = parseRandomConfig(value.config);
    if (!parsedConfig) return null;
    config = parsedConfig;
  }
  return {
    result,
    prevRevision: value.prevRevision,
    ...(config ? { config } : {}),
  };
}

export function formatModeBadge(config: RandomConfig): string {
  if (config.mode === 'coin') return '硬币';
  if (config.mode === 'integer') return `${config.min}–${config.max}`;
  return `${config.count}D${config.sides}`;
}

export function formatDefaultTitle(config: RandomConfig): string {
  if (config.mode === 'coin') return '抛硬币';
  if (config.mode === 'integer') return '随机抽取';
  return '掷骰子';
}

export function formatActionLabel(config: RandomConfig, hasResult: boolean): string {
  if (config.mode === 'coin') return hasResult ? '再抛一次' : '抛硬币';
  if (config.mode === 'integer') return hasResult ? '再抽一次' : `抽取 ${config.min}–${config.max}`;
  return hasResult ? '再掷一次' : '掷骰子';
}

export function formatPendingLabel(config: RandomConfig): string {
  if (config.mode === 'coin') return '抛币中…';
  if (config.mode === 'integer') return '抽取中…';
  return '掷骰中…';
}

export function formatReadyHint(config: RandomConfig): string {
  if (config.mode === 'coin') return '等待抛币';
  if (config.mode === 'integer') return '等待抽取';
  return '等待掷骰';
}

export function formatActorLine(actorName: string, mode: RandomMode): string {
  if (mode === 'coin') return `${actorName}刚刚抛出`;
  if (mode === 'integer') return `${actorName}刚刚抽出`;
  return `${actorName}刚刚掷出`;
}

export function formatCoinSide(value: number): string {
  return value === 1 ? '正面' : '反面';
}

export function formatResultSummary(result: RandomResult): string {
  if (result.mode === 'coin') return formatCoinSide(result.values[0] ?? 0);
  if (result.mode === 'integer') return String(result.values[0] ?? 0);
  if (result.values.length === 1) return String(result.values[0] ?? 0);
  const total = result.total ?? result.values.reduce((sum, n) => sum + n, 0);
  return `${result.values.join(' + ')} = ${total}`;
}

export function formatResultAnnouncement(result: RandomResult): string {
  const actor = formatActorLine(result.actorName, result.mode);
  if (result.mode === 'coin') return `${actor}：${formatCoinSide(result.values[0] ?? 0)}`;
  if (result.mode === 'integer') return `${actor}：${result.values[0] ?? 0}`;
  if (result.values.length === 1) return `${actor}：${result.values[0] ?? 0} 点`;
  const total = result.total ?? result.values.reduce((sum, n) => sum + n, 0);
  return `${actor}：${result.values.join(' + ')}，合计 ${total}`;
}

export interface TimelineUpdate {
  inserted: boolean;
  isNewLatest: boolean;
  needsResync: boolean;
  latest: RandomResult | undefined;
  history: readonly RandomResult[];
}

export interface RandomTimeline {
  applySnapshot(snapshotRevision: number, history: readonly RandomResult[]): TimelineUpdate;
  applyRoll(result: RandomResult, prevRevision: number): TimelineUpdate;
  getLatest(): RandomResult | undefined;
  getHistory(): readonly RandomResult[];
  getLatestRevision(): number;
  getContiguousRevision(): number;
  hasSynced(): boolean;
}

/**
 * Merges snapshots, broadcasts, and command responses strictly by server revision.
 * Prevents duplicate entries, prevents older responses from overwriting newer results,
 * and flags genuine per-resource gaps so the client can resync.
 */
export function createRandomTimeline(maxHistory = RANDOM_MAX_HISTORY): RandomTimeline {
  const byRevision = new Map<number, RandomResult>();
  const prevByRevision = new Map<number, number>();
  let ordered: RandomResult[] = [];
  let synced = false;
  let latestRevision = 0;
  let contiguousRevision = 0;

  const rebuild = () => {
    ordered = [...byRevision.values()]
      .sort((a, b) => b.revision - a.revision)
      .slice(0, maxHistory);
    if (byRevision.size > maxHistory) {
      const keep = new Set(ordered.map(entry => entry.revision));
      for (const rev of byRevision.keys()) {
        if (!keep.has(rev)) {
          byRevision.delete(rev);
          prevByRevision.delete(rev);
        }
      }
    }
  };

  const advanceContiguous = () => {
    let advanced = true;
    while (advanced) {
      advanced = false;
      for (let i = ordered.length - 1; i >= 0; i -= 1) {
        const entry = ordered[i];
        if (!entry || entry.revision <= contiguousRevision) continue;
        if (prevByRevision.get(entry.revision) === contiguousRevision) {
          contiguousRevision = entry.revision;
          advanced = true;
        }
      }
    }
  };

  const insertEntry = (entry: RandomResult, prevRevision?: number): boolean => {
    if (byRevision.has(entry.revision)) {
      if (prevRevision !== undefined && !prevByRevision.has(entry.revision)) {
        prevByRevision.set(entry.revision, prevRevision);
      }
      return false;
    }
    byRevision.set(entry.revision, entry);
    if (prevRevision !== undefined) {
      prevByRevision.set(entry.revision, prevRevision);
    }
    return true;
  };

  return {
    applySnapshot(snapshotRevision, history) {
      let changed = false;
      for (const entry of history) {
        if (insertEntry(entry)) changed = true;
      }
      if (changed) rebuild();

      const highestInSnapshot = history.reduce((max, entry) => Math.max(max, entry.revision), snapshotRevision);
      if (highestInSnapshot > contiguousRevision) contiguousRevision = highestInSnapshot;
      if (highestInSnapshot > latestRevision) latestRevision = highestInSnapshot;
      advanceContiguous();
      synced = true;

      return {
        inserted: changed,
        // Snapshots (initial open / reconnect / resync) must never replay roll animation.
        isNewLatest: false,
        needsResync: false,
        latest: ordered[0],
        history: ordered,
      };
    },

    applyRoll(result, prevRevision) {
      if (!synced) {
        const inserted = insertEntry(result, prevRevision);
        if (inserted) rebuild();
        if (result.revision > latestRevision) latestRevision = result.revision;
        return {
          inserted,
          isNewLatest: false,
          needsResync: true,
          latest: ordered[0],
          history: ordered,
        };
      }

      const prevLatest = latestRevision;
      const inserted = insertEntry(result, prevRevision);
      if (inserted) rebuild();

      advanceContiguous();
      const needsResync = prevRevision > contiguousRevision;

      const isNewLatest = inserted && result.revision > prevLatest;
      if (result.revision > latestRevision) latestRevision = result.revision;

      return {
        inserted,
        isNewLatest,
        needsResync,
        latest: ordered[0],
        history: ordered,
      };
    },

    getLatest: () => ordered[0],
    getHistory: () => ordered,
    getLatestRevision: () => latestRevision,
    getContiguousRevision: () => contiguousRevision,
    hasSynced: () => synced,
  };
}
