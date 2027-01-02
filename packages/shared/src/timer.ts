import { z } from 'zod';
import { areaCovers, areasOverlap } from './geometry.js';
import type { WorldMap, Zone } from './world.js';

export const TIMER_MODES = ['countdown', 'stopwatch', 'pomodoro'] as const;
export const timerModeSchema = z.enum(TIMER_MODES);
export type TimerMode = z.infer<typeof timerModeSchema>;

export const POMODORO_PHASES = ['focus', 'break'] as const;
export const pomodoroPhaseSchema = z.enum(POMODORO_PHASES);
export type PomodoroPhase = z.infer<typeof pomodoroPhaseSchema>;

export const TIMER_STATUSES = ['idle', 'running', 'paused', 'finished'] as const;
export const timerStatusSchema = z.enum(TIMER_STATUSES);
export type TimerStatus = z.infer<typeof timerStatusSchema>;

export const TIMER_DEFAULT_MODE: TimerMode = 'countdown';
export const TIMER_MIN_MINUTES = 1;
export const TIMER_MAX_MINUTES = 180;
export const TIMER_DEFAULT_COUNTDOWN_MINUTES = 5;
export const TIMER_DEFAULT_COUNTDOWN_MS = TIMER_DEFAULT_COUNTDOWN_MINUTES * 60_000;
export const TIMER_MIN_DURATION_MS = 1_000;
export const TIMER_MAX_DURATION_MS = TIMER_MAX_MINUTES * 60_000;
export const TIMER_POMODORO_DEFAULTS = {
  focus: 25 * 60_000,
  break: 5 * 60_000,
} as const;
export const TIMER_PRESET_MINUTES = [1, 5, 10] as const;
export const TIMER_LABEL_MAX_LENGTH = 40;

const resourceIdSchema = z.string().trim().min(1).max(128);
const tiledIdSchema = z.number().int().positive();

export const timerLabelSchema = z.string()
  .trim()
  .max(TIMER_LABEL_MAX_LENGTH)
  .refine(value => !/[\r\n\u0000-\u001f\u007f]/.test(value), 'Timer label must be single-line text');

export const timerPropertiesSchema = z.strictObject({
  visualObjectId: tiledIdSchema.optional(),
  resourceId: resourceIdSchema.optional(),
  mode: timerModeSchema.optional(),
  durationMinutes: z.number().int().min(TIMER_MIN_MINUTES).max(TIMER_MAX_MINUTES).optional(),
  focusMinutes: z.number().int().min(TIMER_MIN_MINUTES).max(TIMER_MAX_MINUTES).optional(),
  breakMinutes: z.number().int().min(TIMER_MIN_MINUTES).max(TIMER_MAX_MINUTES).optional(),
});
export type TimerProperties = z.infer<typeof timerPropertiesSchema>;

export type TimerConfig = {
  defaultMode: TimerMode;
  countdownMs: number;
  focusMs: number;
  breakMs: number;
};

export function timerConfigFor(zone?: Pick<Zone, 'properties'>): TimerConfig {
  const { mode, durationMinutes, focusMinutes, breakMinutes } = timerPropertiesSchema.parse(zone?.properties ?? {});
  return {
    defaultMode: mode ?? TIMER_DEFAULT_MODE,
    countdownMs: durationMinutes === undefined ? TIMER_DEFAULT_COUNTDOWN_MS : durationMinutes * 60_000,
    focusMs: focusMinutes === undefined ? TIMER_POMODORO_DEFAULTS.focus : focusMinutes * 60_000,
    breakMs: breakMinutes === undefined ? TIMER_POMODORO_DEFAULTS.break : breakMinutes * 60_000,
  };
}

/** The first authored value per setting wins in Space map order, then Tiled object order. */
export function timerConfigsByResource(worlds: readonly Pick<WorldMap, 'zones'>[]): Map<string, TimerConfig> {
  const authoredByResource = new Map<string, TimerProperties>();
  for (const world of worlds) {
    for (const zone of world.zones) {
      if (zone.kind !== 'timer') continue;
      const authored = timerPropertiesSchema.parse(zone.properties);
      const existing = authoredByResource.get(zone.resourceId);
      authoredByResource.set(zone.resourceId, {
        mode: existing?.mode ?? authored.mode,
        durationMinutes: existing?.durationMinutes ?? authored.durationMinutes,
        focusMinutes: existing?.focusMinutes ?? authored.focusMinutes,
        breakMinutes: existing?.breakMinutes ?? authored.breakMinutes,
      });
    }
  }
  return new Map([...authoredByResource].map(([id, properties]) => [id, timerConfigFor({ properties })]));
}

export const timerActionSchema = z.discriminatedUnion('action', [
  z.object({
    resourceId: resourceIdSchema,
    action: z.literal('start'),
    mode: timerModeSchema,
    phase: pomodoroPhaseSchema.optional(),
    durationMs: z.number().int().min(TIMER_MIN_DURATION_MS).max(TIMER_MAX_DURATION_MS).optional(),
    label: timerLabelSchema.optional(),
  }),
  z.object({
    resourceId: resourceIdSchema,
    action: z.literal('pause'),
  }),
  z.object({
    resourceId: resourceIdSchema,
    action: z.literal('resume'),
  }),
  z.object({
    resourceId: resourceIdSchema,
    action: z.literal('reset'),
    mode: timerModeSchema.optional(),
    phase: pomodoroPhaseSchema.optional(),
  }),
]).superRefine((value, ctx) => {
  if (value.action === 'start') {
    if (value.mode !== 'pomodoro' && value.phase !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['phase'], message: 'Phase is only valid in pomodoro mode' });
    }
    if (value.mode !== 'countdown' && value.durationMs !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['durationMs'], message: 'durationMs is only valid in countdown mode' });
    }
  } else if (value.action === 'reset') {
    if (value.mode !== undefined && value.mode !== 'pomodoro' && value.phase !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['phase'], message: 'Phase is only valid in pomodoro mode' });
    }
  }
});
export type TimerActionInput = z.infer<typeof timerActionSchema>;

export const timerSyncSchema = z.object({}).strict();
export type TimerSyncInput = z.infer<typeof timerSyncSchema>;

export type TimerSnapshot = {
  resourceId: string;
  mode: TimerMode;
  phase: '' | PomodoroPhase;
  status: TimerStatus;
  label: string;
  startedBy: string;
  durationMs: number;
  remainingMs: number;
  endsAt: number;
  elapsedMs: number;
  startedAt: number;
  runId: number;
  isPrivate: boolean;
  mapId?: string;
  privateAreaId?: string;
};

export type TimerSyncMessage = {
  timers: TimerSnapshot[];
  cleared?: string[];
  serverTime: number;
};

export type TimerSyncResponse = {
  timers: TimerSnapshot[];
  serverTime: number;
};

export type TimerDomain = {
  mapId: string;
  zoneId: string;
  privateAreaId: string;
};

export function timerZonePrivateArea(world: Pick<WorldMap, 'zones'>, zone: Zone): Zone | undefined {
  return world.zones.find(area => area.kind === 'privateArea' && areasOverlap(area, zone));
}

export function resolveTimerDomains(
  maps: readonly { id: string; world: Pick<WorldMap, 'zones'> }[],
): Map<string, TimerDomain> {
  const domains = new Map<string, TimerDomain>();
  for (const map of maps) {
    for (const zone of map.world.zones) {
      if (zone.kind !== 'timer') continue;
      const area = timerZonePrivateArea(map.world, zone);
      if (area && !areaCovers(area, zone)) {
        throw new Error(`Timer resource "${zone.resourceId}" at "${map.id}/${zone.id}" crosses private area "${area.id}"`);
      }
      const privateAreaId = area?.id ?? '';
      const previous = domains.get(zone.resourceId);
      if (previous && (previous.privateAreaId !== privateAreaId || (privateAreaId !== '' && previous.mapId !== map.id))) {
        throw new Error(
          `Timer resource "${zone.resourceId}" cannot be shared across privacy domains at "${previous.mapId}/${previous.zoneId}" and "${map.id}/${zone.id}"`,
        );
      }
      if (!previous) {
        domains.set(zone.resourceId, { mapId: map.id, zoneId: zone.id, privateAreaId });
      }
    }
  }
  return domains;
}

export function timerInitialValues(config: TimerConfig, mode: TimerMode = config.defaultMode, phase?: PomodoroPhase): {
  mode: TimerMode;
  phase: '' | PomodoroPhase;
  durationMs: number;
  remainingMs: number;
} {
  if (mode === 'stopwatch') {
    return { mode: 'stopwatch', phase: '', durationMs: 0, remainingMs: 0 };
  }
  if (mode === 'pomodoro') {
    const resolvedPhase: PomodoroPhase = phase ?? 'focus';
    const durationMs = resolvedPhase === 'break' ? config.breakMs : config.focusMs;
    return { mode: 'pomodoro', phase: resolvedPhase, durationMs, remainingMs: durationMs };
  }
  return { mode: 'countdown', phase: '', durationMs: config.countdownMs, remainingMs: config.countdownMs };
}

export function timerDisplayMs(
  timer: Pick<TimerSnapshot, 'mode' | 'status' | 'remainingMs' | 'endsAt' | 'elapsedMs' | 'startedAt'>,
  serverNow: number,
): number {
  if (timer.mode === 'stopwatch') {
    if (timer.status === 'running') {
      return Math.max(0, timer.elapsedMs + Math.max(0, serverNow - timer.startedAt));
    }
    if (timer.status === 'paused') {
      return Math.max(0, timer.elapsedMs);
    }
    return 0;
  }
  if (timer.status === 'running') {
    return Math.max(0, timer.endsAt - serverNow);
  }
  if (timer.status === 'finished') {
    return 0;
  }
  return Math.max(0, timer.remainingMs);
}

export function formatTimerMs(ms: number, mode: TimerMode): string {
  const safeMs = Math.max(0, Number.isFinite(ms) ? ms : 0);
  const totalSeconds = mode === 'stopwatch' ? Math.floor(safeMs / 1000) : Math.ceil(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}
