import {
  Timer,
  resolveTimerDomains,
  timerActionSchema,
  timerConfigsByResource,
  timerInitialValues,
  timerSyncSchema,
  type InteractionResult,
  type PomodoroPhase,
  type RegisteredMap,
  type TimerActionInput,
  type TimerConfig,
  type TimerDomain,
  type TimerMode,
  type TimerSnapshot,
  type TimerStatus,
  type TimerSyncInput,
  type TimerSyncResponse,
} from '@impartation/shared';
import type { InteractionContext, SpaceClient } from '../context.js';

type TimerContext = InteractionContext & {
  maps: ReadonlyMap<string, RegisteredMap>;
  getClient(sessionId: string): SpaceClient | undefined;
};

type MutableTimer = {
  mode: string;
  phase: string;
  status: string;
  label: string;
  startedBy: string;
  durationMs: number;
  remainingMs: number;
  endsAt: number;
  elapsedMs: number;
  startedAt: number;
  runId: number;
};

type PrivateTimerEntry = MutableTimer & {
  resourceId: string;
  mapId: string;
  privateAreaId: string;
};

function toSnapshot(entry: PrivateTimerEntry): TimerSnapshot {
  return {
    resourceId: entry.resourceId,
    mode: entry.mode as TimerMode,
    phase: entry.phase as '' | PomodoroPhase,
    status: entry.status as TimerStatus,
    label: entry.label,
    startedBy: entry.startedBy,
    durationMs: entry.durationMs,
    remainingMs: entry.remainingMs,
    endsAt: entry.endsAt,
    elapsedMs: entry.elapsedMs,
    startedAt: entry.startedAt,
    runId: entry.runId,
    isPrivate: true,
    mapId: entry.mapId,
    privateAreaId: entry.privateAreaId,
  };
}

function applyTimerAction(
  timer: MutableTimer,
  config: TimerConfig,
  input: TimerActionInput,
  actorName: string,
  now: number,
): InteractionResult {
  switch (input.action) {
    case 'start': {
      if (timer.status === 'running' || timer.status === 'paused') {
        return { ok: false, message: '计时已开始，请暂停或重置' };
      }
      timer.runId += 1;
      timer.mode = input.mode;
      timer.label = input.label ?? '';
      timer.startedBy = actorName;
      timer.status = 'running';
      if (input.mode === 'stopwatch') {
        timer.phase = '';
        timer.durationMs = 0;
        timer.remainingMs = 0;
        timer.endsAt = 0;
        timer.elapsedMs = 0;
        timer.startedAt = now;
      } else if (input.mode === 'pomodoro') {
        const phase: PomodoroPhase = input.phase ?? 'focus';
        const durationMs = phase === 'break' ? config.breakMs : config.focusMs;
        timer.phase = phase;
        timer.durationMs = durationMs;
        timer.remainingMs = durationMs;
        timer.endsAt = now + durationMs;
        timer.elapsedMs = 0;
        timer.startedAt = 0;
      } else {
        const durationMs = input.durationMs ?? config.countdownMs;
        timer.phase = '';
        timer.durationMs = durationMs;
        timer.remainingMs = durationMs;
        timer.endsAt = now + durationMs;
        timer.elapsedMs = 0;
        timer.startedAt = 0;
      }
      return { ok: true, message: '计时器已开始' };
    }
    case 'pause': {
      if (timer.status !== 'running') {
        return { ok: false, message: '当前没有正在运行的计时' };
      }
      if (timer.mode === 'stopwatch') {
        timer.elapsedMs += Math.max(0, now - timer.startedAt);
        timer.startedAt = 0;
      } else {
        timer.remainingMs = Math.max(0, timer.endsAt - now);
        timer.endsAt = 0;
      }
      timer.status = 'paused';
      return { ok: true, message: '计时器已暂停' };
    }
    case 'resume': {
      if (timer.status !== 'paused') {
        return { ok: false, message: '只有暂停的计时可以继续' };
      }
      if (timer.mode === 'stopwatch') {
        timer.startedAt = now;
      } else {
        timer.endsAt = now + timer.remainingMs;
      }
      timer.status = 'running';
      return { ok: true, message: '计时器已继续' };
    }
    case 'reset': {
      const nextMode = input.mode ?? (timer.mode as TimerMode);
      if (nextMode !== 'pomodoro' && input.phase !== undefined) {
        return { ok: false, message: '仅番茄钟模式支持阶段设置' };
      }
      const initial = timerInitialValues(config, nextMode, nextMode === 'pomodoro' ? input.phase : undefined);
      timer.mode = initial.mode;
      timer.phase = initial.phase;
      timer.durationMs = initial.durationMs;
      timer.remainingMs = initial.remainingMs;
      timer.status = 'idle';
      timer.label = '';
      timer.startedBy = '';
      timer.endsAt = 0;
      timer.elapsedMs = 0;
      timer.startedAt = 0;
      return { ok: true, message: '计时器已重置' };
    }
  }
}

export function createTimerInteraction(context: TimerContext) {
  let configsByResource = new Map<string, TimerConfig>();
  let domainsByResource = new Map<string, TimerDomain>();
  const privateTimers = new Map<string, PrivateTimerEntry>();
  const visiblePrivateBySession = new Map<string, Set<string>>();

  function visiblePrivateTimersFor(sessionId: string): PrivateTimerEntry[] {
    const player = context.state.players.get(sessionId);
    if (!player?.connected || !player.privateAreaId) return [];
    const list: PrivateTimerEntry[] = [];
    for (const entry of privateTimers.values()) {
      if (entry.mapId === player.mapId && entry.privateAreaId === player.privateAreaId) {
        list.push(entry);
      }
    }
    return list;
  }

  function broadcastPrivateTimer(entry: PrivateTimerEntry, now: number) {
    const snapshot = toSnapshot(entry);
    for (const [sessionId, player] of context.state.players) {
      if (!player.connected || player.mapId !== entry.mapId || player.privateAreaId !== entry.privateAreaId) continue;
      let visible = visiblePrivateBySession.get(sessionId);
      if (!visible) {
        visible = new Set<string>();
        visiblePrivateBySession.set(sessionId, visible);
      }
      visible.add(entry.resourceId);
      context.getClient(sessionId)?.send('timer:sync', { timers: [snapshot], serverTime: now });
    }
  }

  function syncPlayer(sessionId: string, forceSend = false) {
    const visible = visiblePrivateTimersFor(sessionId);
    const prevIds = visiblePrivateBySession.get(sessionId) ?? new Set<string>();
    const nextIds = new Set(visible.map(entry => entry.resourceId));
    const cleared = [...prevIds].filter(id => !nextIds.has(id));
    const added = forceSend ? visible : visible.filter(entry => !prevIds.has(entry.resourceId));

    if (nextIds.size > 0) visiblePrivateBySession.set(sessionId, nextIds);
    else visiblePrivateBySession.delete(sessionId);

    const client = context.getClient(sessionId);
    if (!client) return;
    if (added.length > 0 || cleared.length > 0) {
      client.send('timer:sync', {
        timers: added.map(toSnapshot),
        ...(cleared.length > 0 ? { cleared } : {}),
        serverTime: Date.now(),
      });
    }
  }

  function releasePlayer(sessionId: string) {
    visiblePrivateBySession.delete(sessionId);
  }

  function updateTimers(now = Date.now()) {
    context.state.serverTime = now;
    for (const timer of context.state.timers.values()) {
      if (timer.status === 'running' && timer.mode !== 'stopwatch' && now >= timer.endsAt) {
        timer.status = 'finished';
        timer.endsAt = 0;
        timer.remainingMs = 0;
      }
    }
    for (const entry of privateTimers.values()) {
      if (entry.status === 'running' && entry.mode !== 'stopwatch' && now >= entry.endsAt) {
        entry.status = 'finished';
        entry.endsAt = 0;
        entry.remainingMs = 0;
        broadcastPrivateTimer(entry, now);
      }
    }
    for (const sessionId of new Set([...visiblePrivateBySession.keys(), ...context.state.players.keys()])) {
      syncPlayer(sessionId);
    }
  }

  return {
    syncPlayer,
    releasePlayer,
    initialize() {
      domainsByResource = resolveTimerDomains([...context.maps.values()]);
      configsByResource = timerConfigsByResource(context.worlds);
      privateTimers.clear();
      visiblePrivateBySession.clear();
      for (const [resourceId, config] of configsByResource) {
        const domain = domainsByResource.get(resourceId);
        if (!domain) continue;
        const initial = timerInitialValues(config);
        if (domain.privateAreaId === '') {
          context.state.timers.set(resourceId, new Timer({
            mode: initial.mode,
            phase: initial.phase,
            status: 'idle',
            label: '',
            startedBy: '',
            durationMs: initial.durationMs,
            remainingMs: initial.remainingMs,
            endsAt: 0,
            elapsedMs: 0,
            startedAt: 0,
            runId: 0,
          }));
        } else {
          privateTimers.set(resourceId, {
            resourceId,
            mapId: domain.mapId,
            privateAreaId: domain.privateAreaId,
            mode: initial.mode,
            phase: initial.phase,
            status: 'idle',
            label: '',
            startedBy: '',
            durationMs: initial.durationMs,
            remainingMs: initial.remainingMs,
            endsAt: 0,
            elapsedMs: 0,
            startedAt: 0,
            runId: 0,
          });
        }
      }
      updateTimers();
    },
    tick: updateTimers,
    dispose() {
      privateTimers.clear();
      visiblePrivateBySession.clear();
    },
    messages: {
      timer: {
        format: timerActionSchema,
        handler: async (client: SpaceClient, input: TimerActionInput): Promise<InteractionResult> => {
          const profile = await context.authorize(client);
          if (!profile) return { ok: false, message: '身份已失效，请重新连接' };
          const error = context.check(client, 'timer', input.resourceId);
          if (error) return { ok: false, message: error };
          const domain = domainsByResource.get(input.resourceId);
          const config = configsByResource.get(input.resourceId);
          if (!domain || !config) return { ok: false, message: '计时器不可用' };

          const player = context.state.players.get(client.sessionId);
          if (domain.privateAreaId !== '' &&
              (!player?.connected || player.mapId !== domain.mapId || player.privateAreaId !== domain.privateAreaId)) {
            return { ok: false, message: '只有当前私密房成员可以操作该计时器' };
          }

          const now = Date.now();
          updateTimers(now);
          const privateEntry = domain.privateAreaId !== '' ? privateTimers.get(input.resourceId) : undefined;
          const target: MutableTimer | undefined = privateEntry ?? context.state.timers.get(input.resourceId);
          if (!target) return { ok: false, message: '计时器不可用' };

          const result = applyTimerAction(target, config, input, profile.name, now);
          if (!result.ok) return result;

          context.state.serverTime = now;
          if (privateEntry) broadcastPrivateTimer(privateEntry, now);
          return result;
        },
      },
      timerSync: {
        format: timerSyncSchema,
        handler: async (client: SpaceClient, _input: TimerSyncInput): Promise<TimerSyncResponse> => {
          const profile = await context.authorize(client);
          const now = Date.now();
          if (!profile) return { timers: [], serverTime: now };
          const visible = visiblePrivateTimersFor(client.sessionId);
          for (const entry of visible) {
            if (entry.status === 'running' && entry.mode !== 'stopwatch' && now >= entry.endsAt) {
              entry.status = 'finished';
              entry.endsAt = 0;
              entry.remainingMs = 0;
              broadcastPrivateTimer(entry, now);
            }
          }
          if (visible.length > 0) {
            visiblePrivateBySession.set(client.sessionId, new Set(visible.map(entry => entry.resourceId)));
          } else {
            visiblePrivateBySession.delete(client.sessionId);
          }
          return { timers: visible.map(toSnapshot), serverTime: now };
        },
      },
    },
  };
}
