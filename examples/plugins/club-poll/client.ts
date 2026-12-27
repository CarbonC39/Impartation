import type { ClientPluginModule, PluginEventMessage } from '@impartation/shared';

interface PublicPollState {
  question: string;
  options: string[];
  counts: number[];
  totalVotes: number;
  updatedBy: string;
}

interface PollViewState extends PublicPollState {
  myVote: number | null;
}

const POLL_STYLE_CSS = `
.club-poll-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.club-poll-header {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.club-poll-question {
  margin: 0;
  font-size: 16px;
  line-height: 1.4;
  color: var(--ink);
}
.club-poll-meta {
  margin: 0;
  font-size: 12px;
  color: var(--ink2);
}
.club-poll-options {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.club-poll-option {
  width: 100%;
  min-height: 48px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  text-align: left;
  white-space: normal;
  background: var(--field);
  color: var(--ink);
  box-shadow: var(--px-sm);
}
.club-poll-option[aria-pressed="true"] {
  background: var(--sel);
  color: var(--sel-ink);
}
.club-poll-option-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}
.club-poll-option-label {
  font-weight: 700;
  font-size: 14px;
  overflow-wrap: anywhere;
}
.club-poll-option-stat {
  flex: none;
  font-family: var(--pixel);
  font-size: 12px;
  color: var(--ink2);
}
.club-poll-option[aria-pressed="true"] .club-poll-option-stat {
  color: var(--sel-ink);
}
.club-poll-bar {
  display: block;
  width: 100%;
  height: 8px;
  background: var(--soft);
  box-shadow: var(--px-flat);
  overflow: hidden;
}
.club-poll-bar-fill {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 160ms ease;
}
.club-poll-option[aria-pressed="true"] .club-poll-bar-fill {
  background: var(--line);
}
.club-poll-admin {
  padding-top: 8px;
  border-top: 2px dashed var(--soft);
}
.club-poll-admin summary {
  cursor: pointer;
  font-size: 13px;
  font-weight: 700;
  color: var(--ink2);
  padding: 4px 0;
}
.club-poll-admin-form {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.club-poll-admin-form textarea {
  min-height: 92px;
  resize: vertical;
}
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parsePublicPoll(raw: unknown): PublicPollState | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.question !== 'string') return undefined;
  if (!Array.isArray(raw.options) || !raw.options.every(item => typeof item === 'string')) return undefined;
  if (!Array.isArray(raw.counts) || !raw.counts.every(item => typeof item === 'number' && Number.isFinite(item))) return undefined;
  if (raw.options.length !== raw.counts.length) return undefined;
  if (typeof raw.totalVotes !== 'number' || !Number.isFinite(raw.totalVotes)) return undefined;
  return {
    question: raw.question,
    options: [...raw.options],
    counts: [...raw.counts],
    totalVotes: raw.totalVotes,
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : '',
  };
}

function parseClientPoll(raw: unknown): PollViewState | undefined {
  const base = parsePublicPoll(raw);
  if (!base || !isRecord(raw)) return undefined;
  const rawVote = raw.myVote;
  const myVote =
    typeof rawVote === 'number' && Number.isInteger(rawVote) && rawVote >= 0 && rawVote < base.options.length
      ? rawVote
      : null;
  return { ...base, myVote };
}

function nextOperationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function parseOptionLines(raw: string): string[] {
  const lines = raw
    .split(/\r?\n/)
    .map(part => part.trim())
    .filter(Boolean);
  if (lines.length > 1) return lines;
  return raw
    .split(/[,，]+/)
    .map(part => part.trim())
    .filter(Boolean);
}

const plugin: ClientPluginModule = {
  entry(zone) {
    const customLabel = typeof zone.properties.label === 'string' ? zone.properties.label.trim() : '';
    return {
      label: customLabel || '活动投票',
      icon: 'plugin',
      title: '活动室投票',
      size: 'md',
    };
  },

  mount(body, controls, ctx) {
    const doc = body.ownerDocument ?? document;
    const controller = new AbortController();
    const signal = controller.signal;

    let disposed = false;
    let pending = false;
    let resyncInFlight = false;
    let lastRevision = -1;
    let state: PollViewState | undefined;

    const styleEl = doc.createElement('style');
    styleEl.textContent = POLL_STYLE_CSS;

    const root = doc.createElement('div');
    root.className = 'club-poll-root';

    const header = doc.createElement('div');
    header.className = 'club-poll-header';

    const questionEl = doc.createElement('h3');
    questionEl.className = 'club-poll-question';
    questionEl.textContent = '正在加载投票…';

    const metaEl = doc.createElement('p');
    metaEl.className = 'club-poll-meta';
    metaEl.textContent = '';

    header.append(questionEl, metaEl);

    const optionsGroup = doc.createElement('div');
    optionsGroup.className = 'club-poll-options';
    optionsGroup.setAttribute('role', 'group');
    optionsGroup.setAttribute('aria-label', '投票选项');

    const adminDetails = doc.createElement('details');
    adminDetails.className = 'club-poll-admin';

    const adminSummary = doc.createElement('summary');
    adminSummary.textContent = '发起新投票（管理员）';

    const adminForm = doc.createElement('form');
    adminForm.className = 'club-poll-admin-form';

    const questionLabel = doc.createElement('label');
    questionLabel.textContent = '投票主题（1–60 字）';
    const questionInput = doc.createElement('input');
    questionInput.type = 'text';
    questionInput.maxLength = 60;
    questionInput.required = true;
    questionInput.placeholder = '例如：今晚活动室玩什么？';
    questionLabel.append(questionInput);

    const optionsLabel = doc.createElement('label');
    optionsLabel.textContent = '投票选项（每行一项或用逗号分隔，2–6 项）';
    const optionsInput = doc.createElement('textarea');
    optionsInput.rows = 4;
    optionsInput.required = true;
    optionsInput.placeholder = '一起画画\n安静自习\n桌游/闲聊';
    optionsLabel.append(optionsInput);

    const submitButton = doc.createElement('button');
    submitButton.type = 'submit';
    submitButton.className = 'primary';
    submitButton.textContent = '发布新投票';

    adminForm.append(questionLabel, optionsLabel, submitButton);
    adminDetails.append(adminSummary, adminForm);

    root.append(header, optionsGroup, adminDetails);
    body.replaceChildren(styleEl, root);

    const render = () => {
      if (disposed) return;
      const disabled = pending || !ctx.isConnected();
      questionInput.disabled = disabled;
      optionsInput.disabled = disabled;
      submitButton.disabled = disabled;

      if (!state) {
        controls.setSubtitle('');
        return;
      }

      questionEl.textContent = state.question;
      metaEl.textContent = state.updatedBy
        ? `共 ${state.totalVotes} 票 · 由 ${state.updatedBy} 发起`
        : `共 ${state.totalVotes} 票 · 每位成员可投 1 票并随时改票`;
      controls.setSubtitle(`共 ${state.totalVotes} 票`);

      const buttons = state.options.map((optionText, index) => {
        const count = state?.counts[index] ?? 0;
        const total = state?.totalVotes ?? 0;
        const percent = total > 0 ? Math.round((count / total) * 100) : 0;
        const chosen = state?.myVote === index;

        const button = doc.createElement('button');
        button.type = 'button';
        button.className = 'club-poll-option';
        button.dataset.optionIndex = String(index);
        button.setAttribute('aria-pressed', String(chosen));
        button.disabled = disabled;

        const row = doc.createElement('span');
        row.className = 'club-poll-option-row';

        const labelSpan = doc.createElement('span');
        labelSpan.className = 'club-poll-option-label';
        labelSpan.textContent = chosen ? `✓ ${optionText}` : optionText;

        const statSpan = doc.createElement('span');
        statSpan.className = 'club-poll-option-stat';
        statSpan.textContent = `${count} 票 · ${percent}%`;

        row.append(labelSpan, statSpan);

        const bar = doc.createElement('span');
        bar.className = 'club-poll-bar';
        bar.setAttribute('aria-hidden', 'true');

        const fill = doc.createElement('span');
        fill.className = 'club-poll-bar-fill';
        fill.style.width = `${percent}%`;
        bar.append(fill);

        button.append(row, bar);
        return button;
      });

      optionsGroup.replaceChildren(...buttons);
    };

    const applyClientSnapshot = (rawData: unknown, revision?: number) => {
      const parsed = parseClientPoll(rawData);
      if (!parsed) return;
      if (typeof revision === 'number' && revision < lastRevision) return;
      if (typeof revision === 'number') lastRevision = revision;
      state = parsed;
      render();
    };

    const triggerResync = async () => {
      if (disposed || resyncInFlight || !ctx.isConnected()) return;
      resyncInFlight = true;
      try {
        const res = await ctx.resync(lastRevision >= 0 ? lastRevision : undefined);
        if (disposed) return;
        if (res.ok) {
          applyClientSnapshot(res.data, res.revision);
        }
      } finally {
        resyncInFlight = false;
      }
    };

    const handleEvent = (event: PluginEventMessage) => {
      if (disposed) return;
      if (event.revision < lastRevision) return;

      const previousRevision = lastRevision;
      const publicPoll = parsePublicPoll(event.payload);
      if (!publicPoll) {
        void triggerResync();
        return;
      }

      lastRevision = event.revision;
      if (event.event === 'poll:reset') {
        state = { ...publicPoll, myVote: null };
        controls.setStatus('管理员发起了新投票');
        render();
        return;
      }

      if (event.event === 'poll:updated') {
        const currentVote = state?.myVote ?? null;
        const myVote = currentVote !== null && currentVote < publicPoll.options.length ? currentVote : null;
        state = { ...publicPoll, myVote };
        render();
        if (previousRevision >= 0 && event.revision > previousRevision + 1) {
          void triggerResync();
        }
      }
    };

    optionsGroup.addEventListener('click', event => {
      const target = event.target;
      const button = target instanceof Element
        ? target.closest<HTMLButtonElement>('button[data-option-index]')
        : null;
      if (!button || pending || disposed || !ctx.isConnected()) return;
      const optionIndex = Number(button.dataset.optionIndex);
      if (!Number.isInteger(optionIndex)) return;

      pending = true;
      controls.setStatus('');
      render();

      void ctx.command('vote', { optionIndex }, nextOperationId()).then(res => {
        if (disposed) return;
        if (res.ok) {
          applyClientSnapshot(res.data, res.revision);
          controls.setStatus(res.message ?? '已记录你的投票');
        } else {
          controls.setStatus(res.message ?? '投票失败，请稍后重试');
        }
      }).finally(() => {
        pending = false;
        render();
      });
    }, { signal });

    adminForm.addEventListener('submit', event => {
      event.preventDefault();
      if (pending || disposed || !ctx.isConnected()) return;

      const question = questionInput.value.trim();
      const options = parseOptionLines(optionsInput.value);
      if (!question || question.length > 60) {
        controls.setStatus('请输入 1–60 字投票主题');
        return;
      }
      if (options.length < 2 || options.length > 6 || options.some(item => item.length > 30)) {
        controls.setStatus('请填写 2–6 个选项，每项不超过 30 字');
        return;
      }
      if (new Set(options).size !== options.length) {
        controls.setStatus('投票选项不能重复');
        return;
      }

      pending = true;
      controls.setStatus('');
      render();

      void ctx.command('configure', { question, options }, nextOperationId()).then(res => {
        if (disposed) return;
        if (res.ok) {
          applyClientSnapshot(res.data, res.revision);
          questionInput.value = '';
          optionsInput.value = '';
          adminDetails.open = false;
          controls.setStatus(res.message ?? '已发起新投票');
        } else {
          controls.setStatus(res.message ?? '发起新投票失败');
        }
      }).finally(() => {
        pending = false;
        render();
      });
    }, { signal });

    const unsubscribe = ctx.onEvent(handleEvent);

    void ctx.open().then(res => {
      if (disposed) return;
      if (res.ok) {
        applyClientSnapshot(res.data, res.revision ?? 0);
        controls.setStatus('');
      } else {
        questionEl.textContent = '投票加载失败';
        controls.setStatus(res.message ?? '无法读取当前投票状态');
      }
    });

    return () => {
      disposed = true;
      controller.abort();
      unsubscribe();
    };
  },
};

export default plugin;
