import type { PluginRequestContext, ServerPluginModule, Zone } from '@impartation/shared';

interface StoredPollState {
  question: string;
  options: string[];
  votes: Record<string, number>;
  updatedBy: string;
}

interface PublicPollState {
  question: string;
  options: string[];
  counts: number[];
  totalVotes: number;
  updatedBy: string;
}

interface ClientPollSnapshot extends PublicPollState {
  myVote: number | null;
}

const POLL_KV_KEY = 'poll';
const DEFAULT_QUESTION = '今晚活动室玩什么？';
const DEFAULT_OPTIONS = ['一起画画', '安静自习', '桌游/闲聊'];
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 6;
const MAX_QUESTION_LEN = 60;
const MAX_OPTION_LEN = 30;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeOptions(raw: unknown): string[] | undefined {
  let items: string[] = [];
  if (typeof raw === 'string') {
    items = raw
      .split(/[\r\n,，]+/)
      .map(part => part.trim())
      .filter(Boolean);
  } else if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry !== 'string') return undefined;
      const trimmed = entry.trim();
      if (trimmed) items.push(trimmed);
    }
  } else {
    return undefined;
  }

  if (items.length < MIN_OPTIONS || items.length > MAX_OPTIONS) return undefined;
  if (items.some(item => item.length > MAX_OPTION_LEN)) return undefined;
  if (new Set(items).size !== items.length) return undefined;
  return items;
}

function defaultPollFromZone(zone: Zone): StoredPollState {
  const rawQuestion = typeof zone.properties.question === 'string'
    ? zone.properties.question.trim().slice(0, MAX_QUESTION_LEN)
    : '';
  const options = normalizeOptions(zone.properties.options) ?? [...DEFAULT_OPTIONS];
  return {
    question: rawQuestion || DEFAULT_QUESTION,
    options,
    votes: {},
    updatedBy: '',
  };
}

function parseStoredPoll(raw: unknown): StoredPollState | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.question !== 'string' || !raw.question.trim()) return undefined;
  const options = normalizeOptions(raw.options);
  if (!options) return undefined;

  const votes: Record<string, number> = {};
  if (isRecord(raw.votes)) {
    for (const [userId, optionIndex] of Object.entries(raw.votes)) {
      if (
        typeof optionIndex === 'number'
        && Number.isInteger(optionIndex)
        && optionIndex >= 0
        && optionIndex < options.length
      ) {
        votes[userId] = optionIndex;
      }
    }
  }

  return {
    question: raw.question.trim().slice(0, MAX_QUESTION_LEN),
    options,
    votes,
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : '',
  };
}

function readPoll(ctx: PluginRequestContext): { state: StoredPollState; revision: number } {
  const entry = ctx.kv.get<unknown>(ctx.resourceId, POLL_KV_KEY);
  const parsed = entry ? parseStoredPoll(entry.value) : undefined;
  if (parsed) {
    return { state: parsed, revision: entry?.revision ?? 0 };
  }
  return { state: defaultPollFromZone(ctx.zone), revision: entry?.revision ?? 0 };
}

function toPublicState(state: StoredPollState): PublicPollState {
  const counts = state.options.map(() => 0);
  for (const choice of Object.values(state.votes)) {
    if (Number.isInteger(choice) && choice >= 0 && choice < counts.length) {
      counts[choice] = (counts[choice] ?? 0) + 1;
    }
  }
  const totalVotes = counts.reduce((sum, value) => sum + value, 0);
  return {
    question: state.question,
    options: [...state.options],
    counts,
    totalVotes,
    updatedBy: state.updatedBy,
  };
}

function toClientSnapshot(state: StoredPollState, userId: string): ClientPollSnapshot {
  const rawChoice = Object.hasOwn(state.votes, userId) ? state.votes[userId] : undefined;
  const myVote =
    typeof rawChoice === 'number'
    && Number.isInteger(rawChoice)
    && rawChoice >= 0
    && rawChoice < state.options.length
      ? rawChoice
      : null;
  return {
    ...toPublicState(state),
    myVote,
  };
}

const plugin: ServerPluginModule = {
  create() {
    return {
      onOpen(ctx) {
        const { state, revision } = readPoll(ctx);
        return { revision, data: toClientSnapshot(state, ctx.actor.userId) };
      },

      onResync(ctx) {
        const { state, revision } = readPoll(ctx);
        return { revision, data: toClientSnapshot(state, ctx.actor.userId) };
      },

      async onCommand(ctx, command, payload) {
        if (command === 'vote') {
          if (!isRecord(payload) || typeof payload.optionIndex !== 'number' || !Number.isInteger(payload.optionIndex)) {
            return { ok: false, code: 'INVALID_PAYLOAD', message: '请选择有效的投票选项' };
          }
          const optionIndex = payload.optionIndex;
          const initial = readPoll(ctx).state;
          if (optionIndex < 0 || optionIndex >= initial.options.length) {
            return { ok: false, code: 'INVALID_OPTION', message: '投票选项不存在' };
          }

          if (!(await ctx.assertStillValid())) {
            return { ok: false, code: 'LEFT_ZONE', message: '已离开投票区域，请回到区域内重试' };
          }

          const latest = readPoll(ctx).state;
          if (optionIndex < 0 || optionIndex >= latest.options.length) {
            return { ok: false, code: 'POLL_CHANGED', message: '投票已更新，请重新选择选项' };
          }

          const nextState: StoredPollState = {
            question: latest.question,
            options: [...latest.options],
            votes: {
              ...latest.votes,
              [ctx.actor.userId]: optionIndex,
            },
            updatedBy: latest.updatedBy,
          };

          const saved = ctx.kv.set(ctx.resourceId, POLL_KV_KEY, nextState);
          const revision = Math.max(saved.revision, ctx.nextRevision(ctx.resourceId));
          ctx.broadcast('poll:updated', toPublicState(nextState), revision);
          return {
            ok: true,
            message: '已记录你的投票',
            revision,
            data: toClientSnapshot(nextState, ctx.actor.userId),
          };
        }

        if (command === 'configure') {
          if (ctx.actor.role !== 'admin') {
            return { ok: false, code: 'FORBIDDEN', message: '仅管理员可发起新投票' };
          }
          if (!isRecord(payload) || typeof payload.question !== 'string') {
            return { ok: false, code: 'INVALID_PAYLOAD', message: '请输入投票主题和选项' };
          }
          const question = payload.question.trim();
          if (question.length < 1 || question.length > MAX_QUESTION_LEN) {
            return { ok: false, code: 'INVALID_QUESTION', message: `投票主题需为 1–${MAX_QUESTION_LEN} 字` };
          }
          const options = normalizeOptions(payload.options);
          if (!options) {
            return {
              ok: false,
              code: 'INVALID_OPTIONS',
              message: `请提供 ${MIN_OPTIONS}–${MAX_OPTIONS} 个不重复的选项（每项 1–${MAX_OPTION_LEN} 字）`,
            };
          }

          if (!(await ctx.assertStillValid())) {
            return { ok: false, code: 'LEFT_ZONE', message: '已离开投票区域，请回到区域内重试' };
          }

          const nextState: StoredPollState = {
            question,
            options,
            votes: {},
            updatedBy: ctx.actor.name,
          };

          const saved = ctx.kv.set(ctx.resourceId, POLL_KV_KEY, nextState);
          const revision = Math.max(saved.revision, ctx.nextRevision(ctx.resourceId));
          ctx.broadcast('poll:reset', toPublicState(nextState), revision);
          return {
            ok: true,
            message: '已发起新投票',
            revision,
            data: toClientSnapshot(nextState, ctx.actor.userId),
          };
        }

        return { ok: false, code: 'UNKNOWN_COMMAND', message: `未知指令：${command}` };
      },
    };
  },
};

export default plugin;
