import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Room } from '@colyseus/sdk';
import type {
  InteractionResult,
  SpaceProtocol,
  TimerActionInput,
  TimerSnapshot,
  TimerSyncMessage,
  TimerSyncResponse,
  WorldMap,
  Zone,
} from '@impartation/shared';
import type { ModalControls } from '../../frontend/src/overlay/modalHost.js';
import type { SurfaceHost } from '../../frontend/src/overlay/surfaceHost.js';
import { TimerInteraction } from '../../frontend/src/interactions/timer/handler.js';

class FakeClassList {
  private readonly tokens = new Set<string>();
  add(...names: string[]): void { for (const name of names) this.tokens.add(name); }
  remove(...names: string[]): void { for (const name of names) this.tokens.delete(name); }
  contains(name: string): boolean { return this.tokens.has(name); }
}

class FakeElement {
  readonly tagName: string;
  readonly classList = new FakeClassList();
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly listeners = new Map<string, Set<(event: Event) => void>>();
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  hidden = false;
  disabled = false;
  textContent = '';
  value = '';
  type = '';
  inputMode = '';
  min = '';
  max = '';
  maxLength = 0;
  placeholder = '';
  autocomplete = '';
  private _innerHTML = '';
  readonly content: { firstElementChild: FakeElement | null } = { firstElementChild: null };

  constructor(tag: string, readonly ownerDocument: FakeDocument) {
    this.tagName = tag.toUpperCase();
  }

  get id(): string { return this.attributes.get('id') ?? ''; }
  set id(value: string) { this.attributes.set('id', value); }

  get className(): string { return this.attributes.get('class') ?? ''; }
  set className(value: string) {
    this.attributes.set('class', value);
    for (const token of value.split(/\s+/).filter(Boolean)) this.classList.add(token);
  }

  get innerHTML(): string { return this._innerHTML; }
  set innerHTML(html: string) {
    this._innerHTML = html;
    if (this.tagName === 'TEMPLATE') {
      const svg = new FakeElement('svg', this.ownerDocument);
      const clsMatch = /class="([^"]*)"/.exec(html);
      if (clsMatch) svg.className = clsMatch[1]!;
      this.content.firstElementChild = svg;
    }
  }

  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  focus(): void { this.ownerDocument.activeElement = this; }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const child of [...this.children]) child.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  addEventListener(type: string, listener: (event: Event) => void, options?: AddEventListenerOptions): void {
    if (options?.signal?.aborted) return;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
    options?.signal?.addEventListener('abort', () => set.delete(listener), { once: true });
  }

  dispatch(type: string): void {
    if (this.disabled && type === 'click') return;
    const event = new Event(type);
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  click(): void { this.dispatch('click'); }

  querySelector(selector: string): FakeElement | null {
    for (const child of this.children) {
      if (matchesSelector(child, selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }

  fullText(): string {
    return this.children.length ? this.children.map(c => c.fullText()).join('') : this.textContent;
  }
}

function matchesSelector(el: FakeElement, selector: string): boolean {
  if (selector.startsWith('#')) return el.id === selector.slice(1);
  if (selector.startsWith('.')) return el.classList.contains(selector.slice(1));
  return el.tagName === selector.toUpperCase();
}

class FakeDocument {
  activeElement: FakeElement | null = null;
  createElement(tag: string): FakeElement { return new FakeElement(tag, this); }
}

type FakeTimerEntry = {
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

type FakePlayer = {
  x: number;
  y: number;
  mapId: string;
  privateAreaId: string;
  connected: boolean;
};

function createHarness() {
  const doc = new FakeDocument();
  const prevDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = doc;

  const players = new Map<string, FakePlayer>([
    ['s1', { x: 80, y: 340, mapId: 'lobby', privateAreaId: '', connected: true }],
  ]);
  const publicTimers = new Map<string, FakeTimerEntry>([
    ['focus-corner', {
      mode: 'pomodoro', phase: 'focus', status: 'idle', label: '', startedBy: '',
      durationMs: 1_500_000, remainingMs: 1_500_000, endsAt: 0, elapsedMs: 0, startedAt: 0, runId: 0,
    }],
  ]);
  const stateListeners = new Set<() => void>();
  const messageListeners = new Map<string, Set<(payload: unknown) => void>>();
  const requests: { type: string; payload: unknown }[] = [];
  let syncResponse: TimerSyncResponse = { timers: [], serverTime: 10_000 };

  const state = {
    serverTime: 10_000,
    players,
    timers: publicTimers,
  };

  const onStateChange = Object.assign(
    (cb: () => void) => { stateListeners.add(cb); },
    { remove: (cb: () => void) => { stateListeners.delete(cb); } },
  );

  const room = {
    sessionId: 's1',
    state,
    onStateChange,
    onMessage: (type: string, cb: (payload: unknown) => void) => {
      let set = messageListeners.get(type);
      if (!set) {
        set = new Set();
        messageListeners.set(type, set);
      }
      set.add(cb);
      return () => { set.delete(cb); };
    },
    request: async (type: string, payload: unknown): Promise<InteractionResult | TimerSyncResponse> => {
      requests.push({ type, payload });
      if (type === 'timerSync') return syncResponse;
      return { ok: true, message: 'ok' };
    },
  };

  let mountedBody: FakeElement | undefined;
  let cleanupFn: (() => void) | undefined;
  let openId: string | undefined;
  const surfaceHost = {
    anchorForZone: () => ({ x: 0, y: 0, width: 16, height: 16 }),
    open: (opts: { id: string; mount: (body: HTMLElement, controls: ModalControls) => (() => void) | void; onClose?: () => void }) => {
      openId = opts.id;
      mountedBody = doc.createElement('div');
      const controls: ModalControls = {
        setTitle() {},
        setSubtitle() {},
        setStatus() {},
        close: () => { surfaceHost.close(opts.id); },
      };
      const fn = opts.mount(mountedBody as unknown as HTMLElement, controls);
      cleanupFn = () => {
        fn?.();
        opts.onClose?.();
      };
    },
    close: (id?: string) => {
      if (!openId || (id && id !== openId)) return false;
      openId = undefined;
      cleanupFn?.();
      cleanupFn = undefined;
      mountedBody = undefined;
      return true;
    },
  };

  const hud = doc.createElement('output');
  let notifyCount = 0;
  let unlockCount = 0;

  const publicZone: Zone = {
    id: 'focus-corner', kind: 'timer', resourceId: 'focus-corner',
    properties: { mode: 'pomodoro', focusMinutes: 25, breakMinutes: 5 },
    x: 64, y: 320, width: 160, height: 96,
  };
  const privateArea: Zone = {
    id: '15', kind: 'privateArea', resourceId: '', properties: {},
    x: 580, y: 410, width: 80, height: 60,
  };
  const privateZone: Zone = {
    id: 'private-timer', kind: 'timer', resourceId: 'private-timer',
    properties: { mode: 'countdown' },
    x: 584, y: 414, width: 20, height: 20,
  };
  const world: WorldMap = {
    width: 768, height: 512, tileSize: 16, spawns: { default: { x: 352, y: 384 } },
    collisions: [], actions: [], selectors: [], variantTargets: [],
    zones: [publicZone, privateArea, privateZone],
  };

  const interaction = new TimerInteraction(
    room as unknown as Room<SpaceProtocol>,
    surfaceHost as unknown as SurfaceHost,
    {
      hud: hud as unknown as HTMLElement,
      world: () => world,
      audio: {
        notify: () => { notifyCount += 1; },
        unlock: () => { unlockCount += 1; },
      },
    },
  );

  return {
    doc,
    hud,
    players,
    publicTimers,
    state,
    requests,
    publicZone,
    privateZone,
    interaction,
    get body() { return mountedBody; },
    get openId() { return openId; },
    get notifyCount() { return notifyCount; },
    get unlockCount() { return unlockCount; },
    setSyncResponse(res: TimerSyncResponse) { syncResponse = res; },
    emitState() { for (const cb of [...stateListeners]) cb(); },
    emitSync(msg: TimerSyncMessage) {
      for (const cb of [...(messageListeners.get('timer:sync') ?? [])]) cb(msg);
    },
    cleanup() {
      interaction.dispose();
      (globalThis as { document?: unknown }).document = prevDocument;
    },
  };
}

test('timer UI switches modes, submits custom countdown with label, requires confirm on active reset, and offers break after focus', async () => {
  const h = createHarness();
  try {
    h.interaction.setZone(h.publicZone);
    assert.equal(h.interaction.activate(), true);
    const body = h.body!;

    // Lobby zone defaults to pomodoro with focus selected.
    assert.equal(body.querySelector('#timer-mode-pomodoro')?.getAttribute('aria-selected'), 'true');
    assert.equal(body.querySelector('#timer-status')?.textContent, '番茄钟 · 专注 · 准备开始');
    assert.equal(body.querySelector('#timer-time')?.textContent, '25:00');
    assert.equal(body.querySelector('.imp-timer-countdown-group')?.hidden, true);
    assert.equal(body.querySelector('.imp-timer-phases')?.hidden, false);

    // Idle status headline tracks draftPhase and draftMode.
    body.querySelector('#timer-phase-break')!.click();
    assert.equal(body.querySelector('#timer-status')?.textContent, '番茄钟 · 休息 · 准备开始');
    assert.equal(body.querySelector('#timer-time')?.textContent, '05:00');
    body.querySelector('#timer-phase-focus')!.click();
    assert.equal(body.querySelector('#timer-status')?.textContent, '番茄钟 · 专注 · 准备开始');

    body.querySelector('#timer-mode-stopwatch')!.click();
    assert.equal(body.querySelector('#timer-status')?.textContent, '正计时 · 准备开始');
    assert.equal(body.querySelector('#timer-time')?.textContent, '00:00');

    // Switch to countdown -> presets appear, pomodoro phases hide, custom input updates display and status.
    body.querySelector('#timer-mode-countdown')!.click();
    assert.equal(body.querySelector('#timer-status')?.textContent, '倒计时 · 准备开始');
    assert.equal(body.querySelector('.imp-timer-countdown-group')?.hidden, false);
    assert.equal(body.querySelector('.imp-timer-phases')?.hidden, true);
    body.querySelector('#timer-preset-custom')!.click();
    const mins = body.querySelector('#timer-custom-minutes')!;
    const secs = body.querySelector('#timer-custom-seconds')!;
    mins.value = '1';
    mins.dispatch('input');
    secs.value = '30';
    secs.dispatch('input');
    assert.equal(body.querySelector('#timer-status')?.textContent, '倒计时 · 准备开始');
    assert.equal(body.querySelector('#timer-time')?.textContent, '01:30');

    // Type label and verify external state changes while idle do not clobber draft label or focus.
    const label = body.querySelector('#timer-label-input')!;
    label.focus();
    label.value = '等人';
    label.dispatch('input');
    h.state.serverTime += 1000;
    h.emitState();
    assert.equal(h.doc.activeElement, label);
    assert.equal(label.value, '等人');

    // Start countdown -> sends validated countdown action with durationMs and label.
    body.querySelector('#timer-primary')!.click();
    await Promise.resolve();
    const startReq = h.requests.find(r => r.type === 'timer')?.payload as TimerActionInput;
    assert.deepEqual(startReq, {
      resourceId: 'focus-corner',
      action: 'start',
      mode: 'countdown',
      durationMs: 90_000,
      label: '等人',
    });

    // Server updates timer to running -> status strictly follows shared state (even though draft was countdown).
    const t = h.publicTimers.get('focus-corner')!;
    t.mode = 'pomodoro';
    t.phase = 'focus';
    t.status = 'running';
    t.label = '冲刺';
    t.startedBy = '小雨';
    t.endsAt = h.state.serverTime + 60_000;
    t.runId = 1;
    h.emitState();
    assert.equal(body.querySelector('#timer-status')?.textContent, '番茄钟 · 专注 · 进行中');
    assert.equal(body.querySelector('#timer-name-display')?.textContent, '冲刺');
    assert.equal(body.querySelector('#timer-initiator')?.textContent, '发起人：小雨');
    assert.equal(body.querySelector('#timer-primary')?.textContent, '暂停');

    // Server pauses -> status strictly reflects shared paused state.
    t.status = 'paused';
    t.remainingMs = 45_000;
    t.endsAt = 0;
    h.emitState();
    assert.equal(body.querySelector('#timer-status')?.textContent, '番茄钟 · 专注 · 已暂停');

    // Restore running for reset confirmation test.
    t.status = 'running';
    t.endsAt = h.state.serverTime + 60_000;
    h.emitState();
    assert.equal(body.querySelector('#timer-status')?.textContent, '番茄钟 · 专注 · 进行中');

    const countBeforeResetClick = h.requests.length;
    body.querySelector('#timer-reset')!.click();
    assert.equal(h.requests.length, countBeforeResetClick);
    assert.equal(body.querySelector('.imp-timer-confirm')?.hidden, false);
    body.querySelector('#timer-reset-cancel')!.click();
    assert.equal(body.querySelector('.imp-timer-confirm')?.hidden, true);
    assert.equal(h.requests.length, countBeforeResetClick);

    // Confirming reset sends reset action.
    body.querySelector('#timer-reset')!.click();
    body.querySelector('#timer-reset-confirm')!.click();
    await Promise.resolve();
    assert.deepEqual(h.requests.at(-1)?.payload, { resourceId: 'focus-corner', action: 'reset' });

    // When pomodoro focus finishes, status reflects finished state and Primary CTA directly offers "开始休息".
    t.status = 'finished';
    t.remainingMs = 0;
    t.endsAt = 0;
    h.emitState();
    assert.equal(body.querySelector('#timer-status')?.textContent, '番茄钟 · 专注 · 已完成');
    assert.equal(body.querySelector('#timer-primary')?.textContent, '开始休息');
    body.querySelector('#timer-primary')!.click();
    await Promise.resolve();
    assert.deepEqual(h.requests.at(-1)?.payload, {
      resourceId: 'focus-corner',
      action: 'start',
      mode: 'pomodoro',
      phase: 'break',
      label: '冲刺',
    });

    // When server resets back to idle (e.g. countdown), status follows the synced idle mode/phase.
    t.mode = 'countdown';
    t.phase = '';
    t.status = 'idle';
    t.label = '';
    t.startedBy = '';
    t.durationMs = 150_000;
    t.remainingMs = 150_000;
    h.emitState();
    assert.equal(body.querySelector('#timer-status')?.textContent, '倒计时 · 准备开始');
  } finally {
    h.cleanup();
  }
});

test('reminders notify followers once per run, stay silent while disconnected, and respect leave buffer', () => {
  const h = createHarness();
  try {
    h.interaction.setZone(h.publicZone);
    h.interaction.activate();
    const body = h.body!;

    // Pin and enable reminder.
    body.querySelector('#timer-pin-btn')!.click();
    body.querySelector('#timer-remind-btn')!.click();
    assert.equal(h.unlockCount, 1);
    assert.equal(h.hud.hidden, false);

    // Start run 1.
    const t = h.publicTimers.get('focus-corner')!;
    t.mode = 'countdown';
    t.status = 'running';
    t.label = '开会';
    t.endsAt = h.state.serverTime + 30_000;
    t.runId = 1;
    h.emitState();
    assert.match(h.hud.fullText(), /^开会 00:30$/);

    // Disconnect -> HUD shows waiting for reconnect, does not trigger reminder even if state mutates locally.
    h.interaction.setConnected(false);
    assert.match(h.hud.fullText(), /等待重连/);
    t.status = 'finished';
    t.remainingMs = 0;
    t.endsAt = 0;
    h.emitState();
    assert.equal(h.notifyCount, 0);

    // Reconnect -> notifies once for run 1, never twice on subsequent updates.
    h.interaction.setConnected(true);
    h.emitState();
    h.emitState();
    assert.equal(h.notifyCount, 1);

    // Walk outside zone (leave buffer) -> shared primary button disabled, personal pin/remind stay usable.
    h.interaction.activate();
    const reopened = h.body!;
    h.players.get('s1')!.x = 400;
    h.emitState();
    assert.equal(reopened.querySelector('#timer-primary')?.disabled, true);
    assert.equal(reopened.querySelector('#timer-pin-btn')?.disabled, false);
    assert.equal(reopened.querySelector('#timer-remind-btn')?.disabled, false);
  } finally {
    h.cleanup();
  }
});

test('exiting a private area immediately clears private timer state, pinned HUD, and reminder before completion', () => {
  const h = createHarness();
  try {
    const player = h.players.get('s1')!;
    player.x = 594;
    player.y = 424;
    player.privateAreaId = '15';

    const runningPrivate: TimerSnapshot = {
      resourceId: 'private-timer',
      mode: 'countdown',
      phase: '',
      status: 'running',
      label: '私密会议',
      startedBy: 'Alice',
      durationMs: 60_000,
      remainingMs: 60_000,
      endsAt: 70_000,
      elapsedMs: 0,
      startedAt: 0,
      runId: 1,
      isPrivate: true,
      mapId: 'lobby',
      privateAreaId: '15',
    };
    h.setSyncResponse({ timers: [runningPrivate], serverTime: 10_000 });
    h.emitSync({ timers: [runningPrivate], serverTime: 10_000 });

    h.interaction.setZone(h.privateZone);
    h.interaction.activate();
    const body = h.body!;
    body.querySelector('#timer-pin-btn')!.click();
    body.querySelector('#timer-remind-btn')!.click();
    assert.equal(h.hud.hidden, false);
    assert.match(h.hud.fullText(), /^私密会议 /);

    // Leave private room -> panel closes, HUD hides immediately, DOM cleared, reminder is cleared.
    player.privateAreaId = '';
    player.x = 352;
    player.y = 384;
    h.emitState();
    assert.equal(h.openId, undefined);
    assert.equal(h.hud.hidden, true);
    assert.equal(h.hud.fullText(), '');

    // Even if a stale finish packet arrives, it is ignored and never rings.
    h.emitSync({
      timers: [{ ...runningPrivate, status: 'finished', remainingMs: 0, endsAt: 0 }],
      serverTime: 70_000,
    });
    assert.equal(h.notifyCount, 0);
    assert.equal(h.hud.hidden, true);
  } finally {
    h.cleanup();
  }
});

test('clock sync stays monotonic across timer:sync and reconnect, mode tabs omit aria-pressed, and draftLabel clears after reset', () => {
  const h = createHarness();
  try {
    h.interaction.setZone(h.publicZone);
    h.interaction.activate();
    const body = h.body!;

    // role="tab" mode buttons must not carry aria-pressed.
    for (const id of ['#timer-mode-countdown', '#timer-mode-stopwatch', '#timer-mode-pomodoro']) {
      const btn = body.querySelector(id);
      assert.equal(btn?.getAttribute('role'), 'tab');
      assert.equal(btn?.getAttribute('aria-pressed'), null);
    }

    // Set a label, transition to running, then reset to idle -> draftLabel & input cleared.
    const labelInput = body.querySelector('#timer-label-input')!;
    labelInput.value = '临时会议';
    labelInput.dispatch('input');
    const t = h.publicTimers.get('focus-corner')!;
    t.mode = 'countdown';
    t.status = 'running';
    t.label = '临时会议';
    t.endsAt = 40_000;
    t.runId = 1;
    h.emitState();
    t.status = 'idle';
    t.label = '';
    t.endsAt = 0;
    h.emitState();
    assert.equal(labelInput.value, '');

    // Pin a running timer: HUD separates title and time spans.
    t.status = 'running';
    t.label = '超长标题测试用来验证不会被时间截断';
    t.endsAt = 70_000;
    h.emitState();
    body.querySelector('#timer-pin-btn')!.click();
    assert.ok(h.hud.querySelector('.imp-timer-pin-title'));
    assert.ok(h.hud.querySelector('.imp-timer-pin-time'));

    // Newer explicit timer:sync serverTime must NOT be rewound by an older room.state.serverTime patch.
    h.emitSync({ timers: [], serverTime: 25_000 });
    assert.equal(body.querySelector('#timer-time')?.textContent, '00:45');
    h.state.serverTime = 10_000;
    h.emitState();
    assert.equal(body.querySelector('#timer-time')?.textContent, '00:45');

    // Disconnect then reconnect before serverTime advances must not rewind backwards.
    h.interaction.setConnected(false);
    h.interaction.setConnected(true);
    h.emitState();
    assert.equal(h.hud.querySelector('.imp-timer-pin-time')?.textContent, ' 00:45');
  } finally {
    h.cleanup();
  }
});
