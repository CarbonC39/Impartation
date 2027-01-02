import type { Room } from '@colyseus/sdk';
import {
  contains,
  formatTimerMs,
  TIMER_LABEL_MAX_LENGTH,
  TIMER_MAX_DURATION_MS,
  TIMER_MAX_MINUTES,
  TIMER_MIN_DURATION_MS,
  TIMER_PRESET_MINUTES,
  timerConfigFor,
  timerDisplayMs,
  timerInitialValues,
  timerZonePrivateArea,
  type PomodoroPhase,
  type SpaceProtocol,
  type TimerActionInput,
  type TimerConfig,
  type TimerMode,
  type TimerSnapshot,
  type TimerStatus,
  type TimerSyncMessage,
  type WorldMap,
  type Zone,
} from '@impartation/shared';
import type { ModalControls } from '../../overlay/modalHost.js';
import type { SurfaceHost } from '../../overlay/surfaceHost.js';
import { createIcon } from '../../ui/icons.js';
import { PanelInteraction } from '../panel.js';

export interface TimerAudioBridge {
  notify(): void;
  unlock(): void;
}

export interface TimerInteractionOptions {
  configsByResource?: ReadonlyMap<string, TimerConfig>;
  hud?: HTMLElement;
  world?: () => WorldMap | undefined;
  audio?: TimerAudioBridge;
}

type CountdownPreset = '1' | '5' | '10' | 'custom';

interface PinnedTimerRef {
  resourceId: string;
  isPrivate: boolean;
  mapId?: string;
  privateAreaId?: string;
  config: TimerConfig;
}

interface MountedTimerView {
  status: HTMLParagraphElement;
  meta: HTMLDivElement;
  nameDisplay: HTMLParagraphElement;
  initiatorDisplay: HTMLParagraphElement;
  time: HTMLOutputElement;
  modeBar: HTMLDivElement;
  modeButtons: Record<TimerMode, HTMLButtonElement>;
  countdownGroup: HTMLDivElement;
  presetButtons: Record<CountdownPreset, HTMLButtonElement>;
  customRow: HTMLDivElement;
  customMinutes: HTMLInputElement;
  customSeconds: HTMLInputElement;
  pomodoroGroup: HTMLDivElement;
  phaseButtons: Record<PomodoroPhase, HTMLButtonElement>;
  labelRow: HTMLLabelElement;
  labelInput: HTMLInputElement;
  viewOnlyHint: HTMLParagraphElement;
  actionsRow: HTMLDivElement;
  primary: HTMLButtonElement;
  reset: HTMLButtonElement;
  confirmRow: HTMLDivElement;
  confirmAccept: HTMLButtonElement;
  confirmCancel: HTMLButtonElement;
  pin?: HTMLButtonElement;
  remind: HTMLButtonElement;
}

const MODE_LABELS: Record<TimerMode, string> = {
  countdown: '倒计时',
  stopwatch: '正计时',
  pomodoro: '番茄钟',
};

const STATUS_LABELS: Record<TimerStatus, string> = {
  idle: '准备开始',
  running: '进行中',
  paused: '已暂停',
  finished: '已完成',
};

function clampInt(raw: string, min: number, max: number): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return min;
  return Math.max(min, Math.min(max, parsed));
}

function presetForDurationMs(durationMs: number): { preset: CountdownPreset; minutes: number; seconds: number } {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (seconds === 0 && (minutes === 1 || minutes === 5 || minutes === 10)) {
    return { preset: String(minutes) as CountdownPreset, minutes, seconds: 0 };
  }
  return { preset: 'custom', minutes, seconds };
}

function hudTitleFor(snapshot: TimerSnapshot): string {
  if (snapshot.label) return snapshot.label;
  if (snapshot.mode === 'pomodoro') return snapshot.phase === 'break' ? '休息' : '专注';
  if (snapshot.mode === 'stopwatch') return '正计时';
  return '倒计时';
}

function statusHeadlineFor(
  mode: TimerMode,
  phase: '' | PomodoroPhase,
  status: TimerStatus,
  connected: boolean,
): string {
  const prefix = mode === 'pomodoro'
    ? `番茄钟 · ${phase === 'break' ? '休息' : '专注'}`
    : MODE_LABELS[mode];
  const suffix = connected ? '' : ' · 等待重连';
  return `${prefix} · ${STATUS_LABELS[status] ?? ''}${suffix}`;
}

export class TimerInteraction extends PanelInteraction {
  private mountedView?: MountedTimerView;
  private serverTime = 0;
  private lastStateServerTime?: number;
  private lastAppliedServerTime?: number;
  private receivedAt = 0;
  private pinned?: PinnedTimerRef;
  private pinInterval?: ReturnType<typeof setInterval>;

  private readonly privateTimers = new Map<string, TimerSnapshot>();
  private readonly reminders = new Map<string, { isPrivate: boolean; mapId?: string; privateAreaId?: string }>();
  private readonly observedRuns = new Map<string, { runId: number; status: TimerStatus }>();
  private readonly alertedRuns = new Map<string, number>();

  private draftMode: TimerMode = 'countdown';
  private draftPhase: PomodoroPhase = 'focus';
  private draftPreset: CountdownPreset = '5';
  private draftCustomMinutes = 5;
  private draftCustomSeconds = 0;
  private draftLabel = '';
  private confirmingReset = false;
  private lastAnnouncedStatus = '';
  private lastObservedPanelStatus?: TimerStatus;
  private syncEpoch = 0;
  private privateSyncInFlight = 0;

  private readonly offSyncMessage?: () => void;

  protected override onRoomStateChange(): void {
    this.syncClockFromState();
    this.purgeUnauthorized();
    this.checkReminders();
    this.renderPinned();
    if (this.mountedView) this.render();
  }

  constructor(
    room: Room<SpaceProtocol>,
    surfaceHost: SurfaceHost,
    private readonly options: TimerInteractionOptions = {},
  ) {
    super(room, surfaceHost, {
      id: 'timer',
      title: '共享计时',
      panelId: 'timer-panel',
      size: 'sm',
    });
    if (typeof this.room.onMessage === 'function') {
      this.offSyncMessage = this.room.onMessage('timer:sync', message => {
        this.handleSyncMessage(message);
      });
    }
    this.syncClockFromState();
    if (this.currentPlayer()?.privateAreaId) {
      void this.requestPrivateSync();
    }
  }

  override setConnected(value: boolean) {
    const wasConnected = this.connected;
    if (wasConnected && !value) {
      this.serverTime += performance.now() - this.receivedAt;
      this.receivedAt = performance.now();
    } else if (!wasConnected && value) {
      this.receivedAt = performance.now();
    }
    super.setConnected(value);
    if (!wasConnected && value) {
      void this.requestPrivateSync();
    }
    this.renderPinned();
  }

  override dispose(): void {
    this.syncEpoch += 1;
    this.offSyncMessage?.();
    this.setPinned(undefined);
    this.privateTimers.clear();
    this.reminders.clear();
    this.observedRuns.clear();
    this.alertedRuns.clear();
    super.dispose();
  }

  private currentPlayer() {
    return this.room.state?.players?.get(this.room.sessionId);
  }

  private syncClockFromState(explicitServerTime?: number): void {
    if (!this.connected) return;
    let candidate: number | undefined;
    if (explicitServerTime !== undefined) {
      candidate = explicitServerTime;
    } else {
      const stateTime = this.room.state?.serverTime;
      if (typeof stateTime === 'number' && Number.isFinite(stateTime) && stateTime > 0 && stateTime !== this.lastStateServerTime) {
        this.lastStateServerTime = stateTime;
        candidate = stateTime;
      }
    }
    if (
      typeof candidate === 'number'
      && Number.isFinite(candidate)
      && candidate > 0
      && (this.lastAppliedServerTime === undefined || candidate > this.lastAppliedServerTime)
    ) {
      this.lastAppliedServerTime = candidate;
      this.serverTime = candidate;
      this.receivedAt = performance.now();
    }
  }

  private estimatedServerNow(): number {
    this.syncClockFromState();
    return this.serverTime + (this.connected ? performance.now() - this.receivedAt : 0);
  }

  private configFor(zone?: Zone, resourceId?: string): TimerConfig {
    const id = resourceId ?? zone?.resourceId;
    if (id) {
      const configured = this.options.configsByResource?.get(id);
      if (configured) return configured;
    }
    return timerConfigFor(zone);
  }

  private isZonePrivate(zone: Zone): { isPrivate: boolean; mapId?: string; privateAreaId?: string } {
    const world = this.options.world?.();
    const player = this.currentPlayer();
    if (world) {
      const area = timerZonePrivateArea(world, zone);
      if (area) {
        return { isPrivate: true, mapId: player?.mapId, privateAreaId: area.id };
      }
    }
    const cached = this.privateTimers.get(zone.resourceId);
    if (cached) {
      return { isPrivate: true, mapId: cached.mapId, privateAreaId: cached.privateAreaId };
    }
    return { isPrivate: false };
  }

  private isAuthorizedPrivateScope(mapId?: string, privateAreaId?: string): boolean {
    if (!privateAreaId) return true;
    const player = this.currentPlayer();
    return Boolean(player && player.mapId === mapId && player.privateAreaId === privateAreaId);
  }

  private snapshotFor(resourceId: string): TimerSnapshot | undefined {
    const publicTimer = this.room.state?.timers?.get(resourceId);
    if (publicTimer) {
      return {
        resourceId,
        mode: publicTimer.mode as TimerMode,
        phase: publicTimer.phase as '' | PomodoroPhase,
        status: publicTimer.status as TimerStatus,
        label: publicTimer.label,
        startedBy: publicTimer.startedBy,
        durationMs: publicTimer.durationMs,
        remainingMs: publicTimer.remainingMs,
        endsAt: publicTimer.endsAt,
        elapsedMs: publicTimer.elapsedMs,
        startedAt: publicTimer.startedAt,
        runId: publicTimer.runId,
        isPrivate: false,
      };
    }
    const privateTimer = this.privateTimers.get(resourceId);
    if (privateTimer && this.isAuthorizedPrivateScope(privateTimer.mapId, privateTimer.privateAreaId)) {
      return privateTimer;
    }
    return undefined;
  }

  private clearResource(resourceId: string): void {
    this.privateTimers.delete(resourceId);
    this.reminders.delete(resourceId);
    this.observedRuns.delete(resourceId);
    this.alertedRuns.delete(resourceId);
    if (this.pinned?.resourceId === resourceId) {
      this.setPinned(undefined);
    }
    if (this.current?.resourceId === resourceId) {
      this.surfaceHost.close('timer');
    }
  }

  private purgeUnauthorized(): void {
    for (const [resourceId, entry] of [...this.privateTimers]) {
      if (!this.isAuthorizedPrivateScope(entry.mapId, entry.privateAreaId)) {
        this.clearResource(resourceId);
      }
    }
    if (this.pinned?.isPrivate && !this.isAuthorizedPrivateScope(this.pinned.mapId, this.pinned.privateAreaId)) {
      this.setPinned(undefined);
    }
    for (const [resourceId, reminder] of [...this.reminders]) {
      if (reminder.isPrivate && !this.isAuthorizedPrivateScope(reminder.mapId, reminder.privateAreaId)) {
        this.reminders.delete(resourceId);
        this.observedRuns.delete(resourceId);
        this.alertedRuns.delete(resourceId);
      }
    }
  }

  private handleSyncMessage(message: TimerSyncMessage): void {
    this.syncClockFromState(message.serverTime);
    for (const id of message.cleared ?? []) {
      this.clearResource(id);
    }
    for (const snapshot of message.timers) {
      if (snapshot.isPrivate && !this.isAuthorizedPrivateScope(snapshot.mapId, snapshot.privateAreaId)) {
        continue;
      }
      this.privateTimers.set(snapshot.resourceId, snapshot);
    }
    this.purgeUnauthorized();
    this.checkReminders();
    this.renderPinned();
    if (this.mountedView) this.render();
  }

  private async requestPrivateSync(): Promise<void> {
    if (!this.connected || typeof this.room.request !== 'function') return;
    const epoch = ++this.syncEpoch;
    this.privateSyncInFlight += 1;
    try {
      const response = await this.room.request('timerSync', {});
      if (epoch !== this.syncEpoch || !this.connected) return;
      this.syncClockFromState(response.serverTime);
      const nextIds = new Set(response.timers.map(timer => timer.resourceId));
      for (const existingId of [...this.privateTimers.keys()]) {
        if (!nextIds.has(existingId)) this.clearResource(existingId);
      }
      for (const snapshot of response.timers) {
        if (snapshot.isPrivate && !this.isAuthorizedPrivateScope(snapshot.mapId, snapshot.privateAreaId)) {
          continue;
        }
        this.privateTimers.set(snapshot.resourceId, snapshot);
      }
      this.purgeUnauthorized();
      this.checkReminders();
      this.renderPinned();
      if (this.mountedView) this.render();
    } catch {
      // Disconnected or superseded; next reconnect or open will sync again.
    } finally {
      this.privateSyncInFlight = Math.max(0, this.privateSyncInFlight - 1);
    }
  }

  private checkReminders(): void {
    if (!this.connected) return;
    for (const [resourceId, reminder] of [...this.reminders]) {
      if (reminder.isPrivate && !this.isAuthorizedPrivateScope(reminder.mapId, reminder.privateAreaId)) {
        this.reminders.delete(resourceId);
        this.observedRuns.delete(resourceId);
        this.alertedRuns.delete(resourceId);
        continue;
      }
      const snapshot = this.snapshotFor(resourceId);
      if (!snapshot) continue;
      const previous = this.observedRuns.get(resourceId);
      this.observedRuns.set(resourceId, { runId: snapshot.runId, status: snapshot.status });
      if (
        snapshot.mode !== 'stopwatch' &&
        snapshot.status === 'finished' &&
        snapshot.runId > 0 &&
        previous?.runId === snapshot.runId &&
        previous.status === 'running' &&
        this.alertedRuns.get(resourceId) !== snapshot.runId
      ) {
        this.alertedRuns.set(resourceId, snapshot.runId);
        this.options.audio?.notify();
      }
    }
  }

  private isInsideCurrentZone(): boolean {
    if (!this.current) return false;
    if (this.options.world && !this.options.world()) return false;
    const player = this.currentPlayer();
    if (!player) return false;
    return contains(this.current, player.x, player.y);
  }

  private draftCountdownMs(): number {
    if (this.draftPreset === '1') return 60_000;
    if (this.draftPreset === '5') return 5 * 60_000;
    if (this.draftPreset === '10') return 10 * 60_000;
    const raw = (this.draftCustomMinutes * 60 + this.draftCustomSeconds) * 1000;
    return Math.max(TIMER_MIN_DURATION_MS, Math.min(TIMER_MAX_DURATION_MS, raw));
  }

  private resetDraftFrom(zone: Zone, snapshot?: TimerSnapshot): void {
    const config = this.configFor(zone);
    this.draftMode = snapshot?.mode ?? config.defaultMode;
    this.draftPhase = snapshot?.phase === 'break' ? 'break' : 'focus';
    const initialCountdown = snapshot?.mode === 'countdown' && snapshot.durationMs >= TIMER_MIN_DURATION_MS
      ? snapshot.durationMs
      : config.countdownMs;
    const presetInfo = presetForDurationMs(initialCountdown);
    this.draftPreset = presetInfo.preset;
    this.draftCustomMinutes = presetInfo.minutes;
    this.draftCustomSeconds = presetInfo.seconds;
    this.draftLabel = '';
    this.confirmingReset = false;
    this.lastAnnouncedStatus = '';
    this.lastObservedPanelStatus = snapshot?.status;
  }

  private renderChoiceButton(
    button: HTMLButtonElement,
    label: string,
    selected: boolean,
    attr: 'aria-selected' | 'aria-pressed',
  ): void {
    button.setAttribute(attr, String(selected));
    let labelSpan = button.querySelector<HTMLSpanElement>('.imp-timer-choice-label');
    const existingIcon = button.querySelector('.imp-icon');
    if (!labelSpan || (selected && !existingIcon) || (!selected && existingIcon)) {
      labelSpan = (button.ownerDocument ?? document).createElement('span');
      labelSpan.className = 'imp-timer-choice-label';
      labelSpan.textContent = label;
      if (selected) button.replaceChildren(createIcon('check', 'imp-icon-xs'), labelSpan);
      else button.replaceChildren(labelSpan);
      return;
    }
    if (labelSpan.textContent !== label) labelSpan.textContent = label;
  }

  protected mount(body: HTMLElement, _controls: ModalControls): () => void {
    const doc = body.ownerDocument ?? document;
    const zone = this.current;
    if (zone) {
      this.resetDraftFrom(zone, this.snapshotFor(zone.resourceId));
      if (this.connected && this.isZonePrivate(zone).isPrivate) {
        void this.requestPrivateSync();
      }
    }

    const container = doc.createElement('div');
    container.id = 'timer-body';
    container.className = 'imp-timer-body';

    const status = doc.createElement('p');
    status.id = 'timer-status';
    status.className = 'imp-timer-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');

    const modeBar = doc.createElement('div');
    modeBar.className = 'imp-timer-modes';
    modeBar.setAttribute('role', 'tablist');
    modeBar.setAttribute('aria-label', '计时模式');

    const makeModeButton = (mode: TimerMode): HTMLButtonElement => {
      const btn = doc.createElement('button');
      btn.id = `timer-mode-${mode}`;
      btn.type = 'button';
      btn.className = 'secondary imp-timer-tab';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', 'false');
      btn.textContent = MODE_LABELS[mode];
      return btn;
    };
    const modeButtons: Record<TimerMode, HTMLButtonElement> = {
      countdown: makeModeButton('countdown'),
      stopwatch: makeModeButton('stopwatch'),
      pomodoro: makeModeButton('pomodoro'),
    };
    modeBar.append(modeButtons.countdown, modeButtons.stopwatch, modeButtons.pomodoro);

    const meta = doc.createElement('div');
    meta.id = 'timer-meta';
    meta.className = 'imp-timer-meta';
    meta.hidden = true;

    const nameDisplay = doc.createElement('p');
    nameDisplay.id = 'timer-name-display';
    nameDisplay.className = 'imp-timer-name';
    nameDisplay.hidden = true;

    const initiatorDisplay = doc.createElement('p');
    initiatorDisplay.id = 'timer-initiator';
    initiatorDisplay.className = 'imp-timer-initiator';
    initiatorDisplay.hidden = true;
    meta.append(nameDisplay, initiatorDisplay);

    const time = doc.createElement('output');
    time.id = 'timer-time';
    time.className = 'imp-timer-time';
    time.setAttribute('aria-label', '当前计时');
    time.setAttribute('aria-live', 'off');

    const countdownGroup = doc.createElement('div');
    countdownGroup.className = 'imp-timer-countdown-group';

    const presetsRow = doc.createElement('div');
    presetsRow.className = 'imp-timer-presets';
    const makePresetButton = (key: CountdownPreset, label: string): HTMLButtonElement => {
      const btn = doc.createElement('button');
      btn.id = `timer-preset-${key}`;
      btn.type = 'button';
      btn.className = 'secondary imp-timer-chip';
      btn.setAttribute('aria-pressed', 'false');
      btn.textContent = label;
      return btn;
    };
    const presetButtons: Record<CountdownPreset, HTMLButtonElement> = {
      '1': makePresetButton('1', `${TIMER_PRESET_MINUTES[0]} 分`),
      '5': makePresetButton('5', `${TIMER_PRESET_MINUTES[1]} 分`),
      '10': makePresetButton('10', `${TIMER_PRESET_MINUTES[2]} 分`),
      custom: makePresetButton('custom', '自定义'),
    };
    presetsRow.append(presetButtons['1'], presetButtons['5'], presetButtons['10'], presetButtons.custom);

    const customRow = doc.createElement('div');
    customRow.className = 'imp-timer-custom';
    customRow.hidden = true;

    const minLabel = doc.createElement('label');
    minLabel.className = 'imp-timer-custom-field';
    const customMinutes = doc.createElement('input');
    customMinutes.id = 'timer-custom-minutes';
    customMinutes.type = 'number';
    customMinutes.inputMode = 'numeric';
    customMinutes.min = '0';
    customMinutes.max = String(TIMER_MAX_MINUTES);
    customMinutes.value = String(this.draftCustomMinutes);
    customMinutes.setAttribute('aria-label', '自定义分钟');
    const minUnit = doc.createElement('span');
    minUnit.textContent = '分';
    minLabel.append(customMinutes, minUnit);

    const secLabel = doc.createElement('label');
    secLabel.className = 'imp-timer-custom-field';
    const customSeconds = doc.createElement('input');
    customSeconds.id = 'timer-custom-seconds';
    customSeconds.type = 'number';
    customSeconds.inputMode = 'numeric';
    customSeconds.min = '0';
    customSeconds.max = '59';
    customSeconds.value = String(this.draftCustomSeconds);
    customSeconds.setAttribute('aria-label', '自定义秒数');
    const secUnit = doc.createElement('span');
    secUnit.textContent = '秒';
    secLabel.append(customSeconds, secUnit);

    customRow.append(minLabel, secLabel);
    countdownGroup.append(presetsRow, customRow);

    const pomodoroGroup = doc.createElement('div');
    pomodoroGroup.className = 'imp-timer-phases';
    pomodoroGroup.hidden = true;
    const makePhaseButton = (phase: PomodoroPhase): HTMLButtonElement => {
      const btn = doc.createElement('button');
      btn.id = `timer-phase-${phase}`;
      btn.type = 'button';
      btn.className = 'secondary imp-timer-chip';
      btn.setAttribute('aria-pressed', 'false');
      return btn;
    };
    const phaseButtons: Record<PomodoroPhase, HTMLButtonElement> = {
      focus: makePhaseButton('focus'),
      break: makePhaseButton('break'),
    };
    pomodoroGroup.append(phaseButtons.focus, phaseButtons.break);

    const labelRow = doc.createElement('label');
    labelRow.className = 'imp-timer-label-row';
    const labelText = doc.createElement('span');
    labelText.textContent = '名称（可选）';
    const labelInput = doc.createElement('input');
    labelInput.id = 'timer-label-input';
    labelInput.type = 'text';
    labelInput.maxLength = TIMER_LABEL_MAX_LENGTH;
    labelInput.placeholder = '例如 等人';
    labelInput.autocomplete = 'off';
    labelInput.value = this.draftLabel;
    labelRow.append(labelText, labelInput);

    const viewOnlyHint = doc.createElement('p');
    viewOnlyHint.className = 'imp-timer-hint';
    viewOnlyHint.textContent = '当前位于区域外，仅可查看或调整个人提醒';
    viewOnlyHint.hidden = true;

    const actionsRow = doc.createElement('div');
    actionsRow.className = 'imp-timer-actions';

    const primary = doc.createElement('button');
    primary.id = 'timer-primary';
    primary.type = 'button';
    primary.className = 'primary imp-timer-primary';
    primary.textContent = '开始计时';

    const reset = doc.createElement('button');
    reset.id = 'timer-reset';
    reset.type = 'button';
    reset.className = 'secondary imp-timer-reset';
    reset.append(createIcon('rotateCcw', 'imp-icon-xs'));
    const resetText = doc.createElement('span');
    resetText.textContent = '重置';
    reset.append(resetText);
    reset.hidden = true;

    actionsRow.append(primary, reset);

    const confirmRow = doc.createElement('div');
    confirmRow.className = 'imp-timer-confirm';
    confirmRow.hidden = true;
    const confirmPrompt = doc.createElement('span');
    confirmPrompt.className = 'imp-timer-confirm-text';
    confirmPrompt.textContent = '确认重置当前计时？';
    const confirmActions = doc.createElement('div');
    confirmActions.className = 'imp-timer-confirm-actions';
    const confirmAccept = doc.createElement('button');
    confirmAccept.id = 'timer-reset-confirm';
    confirmAccept.type = 'button';
    confirmAccept.className = 'danger';
    confirmAccept.textContent = '确认重置';
    const confirmCancel = doc.createElement('button');
    confirmCancel.id = 'timer-reset-cancel';
    confirmCancel.type = 'button';
    confirmCancel.className = 'secondary';
    confirmCancel.textContent = '取消';
    confirmActions.append(confirmAccept, confirmCancel);
    confirmRow.append(confirmPrompt, confirmActions);

    const personalRow = doc.createElement('div');
    personalRow.className = 'imp-timer-personal';

    const pin = this.options.hud ? doc.createElement('button') : undefined;
    if (pin) {
      pin.id = 'timer-pin-btn';
      pin.type = 'button';
      pin.className = 'imp-btn-ghost imp-timer-personal-btn';
      pin.setAttribute('aria-pressed', 'false');
      personalRow.append(pin);
    }

    const remind = doc.createElement('button');
    remind.id = 'timer-remind-btn';
    remind.type = 'button';
    remind.className = 'imp-btn-ghost imp-timer-personal-btn';
    remind.setAttribute('aria-pressed', 'false');
    personalRow.append(remind);

    container.append(
      status,
      modeBar,
      meta,
      time,
      countdownGroup,
      pomodoroGroup,
      labelRow,
      viewOnlyHint,
      actionsRow,
      confirmRow,
      personalRow,
    );
    body.append(container);

    const controller = new AbortController();
    const listen = { signal: controller.signal };

    for (const mode of ['countdown', 'stopwatch', 'pomodoro'] as const) {
      modeButtons[mode].addEventListener('click', () => {
        this.draftMode = mode;
        this.render();
      }, listen);
    }

    for (const key of ['1', '5', '10', 'custom'] as const) {
      presetButtons[key].addEventListener('click', () => {
        this.draftPreset = key;
        if (key !== 'custom') {
          this.draftCustomMinutes = Number(key);
          this.draftCustomSeconds = 0;
          customMinutes.value = String(this.draftCustomMinutes);
          customSeconds.value = '0';
        }
        this.render();
        if (key === 'custom') customMinutes.focus();
      }, listen);
    }

    customMinutes.addEventListener('input', () => {
      this.draftCustomMinutes = clampInt(customMinutes.value, 0, TIMER_MAX_MINUTES);
      if (this.draftCustomMinutes === TIMER_MAX_MINUTES && this.draftCustomSeconds > 0) {
        this.draftCustomSeconds = 0;
        customSeconds.value = '0';
      }
      this.render();
    }, listen);

    customSeconds.addEventListener('input', () => {
      const maxSec = this.draftCustomMinutes >= TIMER_MAX_MINUTES ? 0 : 59;
      this.draftCustomSeconds = clampInt(customSeconds.value, 0, maxSec);
      this.render();
    }, listen);

    for (const phase of ['focus', 'break'] as const) {
      phaseButtons[phase].addEventListener('click', () => {
        this.draftPhase = phase;
        this.render();
      }, listen);
    }

    labelInput.addEventListener('input', () => {
      this.draftLabel = labelInput.value;
    }, listen);

    primary.addEventListener('click', () => {
      if (!this.current) return;
      const resourceId = this.current.resourceId;
      const snapshot = this.snapshotFor(resourceId);
      if (!snapshot) return;
      let payload: TimerActionInput;
      if (snapshot.status === 'running') {
        payload = { resourceId, action: 'pause' };
      } else if (snapshot.status === 'paused') {
        payload = { resourceId, action: 'resume' };
      } else if (snapshot.status === 'finished' && snapshot.mode === 'pomodoro') {
        const nextPhase: PomodoroPhase = snapshot.phase === 'focus' ? 'break' : 'focus';
        payload = {
          resourceId,
          action: 'start',
          mode: 'pomodoro',
          phase: nextPhase,
          ...(snapshot.label ? { label: snapshot.label } : {}),
        };
      } else if (snapshot.status === 'finished' && snapshot.mode === 'countdown') {
        const durationMs = Math.max(TIMER_MIN_DURATION_MS, Math.min(TIMER_MAX_DURATION_MS, snapshot.durationMs));
        payload = {
          resourceId,
          action: 'start',
          mode: 'countdown',
          durationMs,
          ...(snapshot.label ? { label: snapshot.label } : {}),
        };
      } else {
        const trimmedLabel = this.draftLabel.trim();
        if (this.draftMode === 'countdown') {
          payload = {
            resourceId,
            action: 'start',
            mode: 'countdown',
            durationMs: this.draftCountdownMs(),
            ...(trimmedLabel ? { label: trimmedLabel } : {}),
          };
        } else if (this.draftMode === 'pomodoro') {
          payload = {
            resourceId,
            action: 'start',
            mode: 'pomodoro',
            phase: this.draftPhase,
            ...(trimmedLabel ? { label: trimmedLabel } : {}),
          };
        } else {
          payload = {
            resourceId,
            action: 'start',
            mode: 'stopwatch',
            ...(trimmedLabel ? { label: trimmedLabel } : {}),
          };
        }
      }
      this.confirmingReset = false;
      void this.run(() => this.room.request('timer', payload));
    }, listen);

    reset.addEventListener('click', () => {
      if (!this.current) return;
      const snapshot = this.snapshotFor(this.current.resourceId);
      if (!snapshot) return;
      if (snapshot.status === 'running' || snapshot.status === 'paused') {
        this.confirmingReset = true;
        this.render();
        return;
      }
      void this.run(() => this.room.request('timer', { resourceId: this.current!.resourceId, action: 'reset' }));
    }, listen);

    confirmAccept.addEventListener('click', () => {
      if (!this.current) return;
      this.confirmingReset = false;
      void this.run(() => this.room.request('timer', { resourceId: this.current!.resourceId, action: 'reset' }));
    }, listen);

    confirmCancel.addEventListener('click', () => {
      this.confirmingReset = false;
      this.render();
    }, listen);

    if (pin) {
      pin.addEventListener('click', () => {
        if (!this.current) return;
        const resourceId = this.current.resourceId;
        if (this.pinned?.resourceId === resourceId) {
          this.setPinned(undefined);
        } else {
          const scope = this.isZonePrivate(this.current);
          this.setPinned({
            resourceId,
            isPrivate: scope.isPrivate,
            mapId: scope.mapId,
            privateAreaId: scope.privateAreaId,
            config: this.configFor(this.current),
          });
        }
        this.render();
      }, listen);
    }

    remind.addEventListener('click', () => {
      if (!this.current) return;
      const resourceId = this.current.resourceId;
      if (this.reminders.has(resourceId)) {
        this.reminders.delete(resourceId);
        this.observedRuns.delete(resourceId);
      } else {
        const scope = this.isZonePrivate(this.current);
        this.reminders.set(resourceId, scope);
        const snapshot = this.snapshotFor(resourceId);
        if (snapshot) {
          this.observedRuns.set(resourceId, { runId: snapshot.runId, status: snapshot.status });
          if (snapshot.status === 'finished' && snapshot.runId > 0) {
            this.alertedRuns.set(resourceId, snapshot.runId);
          }
        }
        this.options.audio?.unlock();
      }
      this.render();
    }, listen);

    this.mountedView = {
      status,
      meta,
      nameDisplay,
      initiatorDisplay,
      time,
      modeBar,
      modeButtons,
      countdownGroup,
      presetButtons,
      customRow,
      customMinutes,
      customSeconds,
      pomodoroGroup,
      phaseButtons,
      labelRow,
      labelInput,
      viewOnlyHint,
      actionsRow,
      primary,
      reset,
      confirmRow,
      confirmAccept,
      confirmCancel,
      pin,
      remind,
    };

    const interval = setInterval(() => this.render(), 250);
    return () => {
      clearInterval(interval);
      controller.abort();
      this.mountedView = undefined;
      this.confirmingReset = false;
    };
  }

  private setPinned(next: PinnedTimerRef | undefined): void {
    this.pinned = next;
    clearInterval(this.pinInterval);
    this.pinInterval = next ? setInterval(() => this.renderPinned(), 250) : undefined;
    this.renderPinned();
  }

  private renderPinned(): void {
    const hud = this.options.hud;
    if (!hud) return;
    if (this.pinned?.isPrivate && !this.isAuthorizedPrivateScope(this.pinned.mapId, this.pinned.privateAreaId)) {
      this.pinned = undefined;
      clearInterval(this.pinInterval);
      this.pinInterval = undefined;
    }
    hud.hidden = !this.pinned;
    if (!this.pinned) {
      hud.replaceChildren();
      return;
    }

    const snapshot = this.snapshotFor(this.pinned.resourceId);
    if (!snapshot) {
      if (this.connected && this.pinned.isPrivate && this.privateSyncInFlight === 0) {
        this.setPinned(undefined);
        return;
      }
      const initial = timerInitialValues(this.pinned.config);
      const suffix = this.connected ? '' : ' · 等待重连';
      this.writeHudText(hud, MODE_LABELS[initial.mode], `${formatTimerMs(initial.remainingMs, initial.mode)}${suffix}`);
      return;
    }
    const ms = timerDisplayMs(snapshot, this.estimatedServerNow());
    const formatted = formatTimerMs(ms, snapshot.mode);
    const title = hudTitleFor(snapshot);
    const suffix = this.connected ? '' : ' · 等待重连';
    this.writeHudText(hud, title, `${formatted}${suffix}`);
  }

  private writeHudText(hud: HTMLElement, title: string, timeText: string): void {
    hud.classList.add('imp-timer-cap');
    let titleNode = hud.querySelector<HTMLSpanElement>('.imp-timer-pin-title');
    let timeNode = hud.querySelector<HTMLSpanElement>('.imp-timer-pin-time');
    if (!titleNode || !timeNode || !hud.querySelector('.imp-icon')) {
      const doc = hud.ownerDocument ?? document;
      const icon = createIcon('timer', 'imp-icon-xs');
      titleNode = doc.createElement('span');
      titleNode.className = 'imp-timer-pin-title';
      timeNode = doc.createElement('span');
      timeNode.className = 'imp-timer-pin-time';
      hud.replaceChildren(icon, titleNode, timeNode);
    }
    if (titleNode.textContent !== title) titleNode.textContent = title;
    const formattedTime = ` ${timeText}`;
    if (timeNode.textContent !== formattedTime) timeNode.textContent = formattedTime;
  }

  private renderPersonalButton(
    button: HTMLButtonElement,
    iconName: 'mapPin' | 'bell' | 'bellOff',
    text: string,
    pressed: boolean,
  ): void {
    button.setAttribute('aria-pressed', String(pressed));
    let span = button.querySelector<HTMLSpanElement>('.imp-timer-personal-label');
    if (!span || button.dataset.icon !== iconName) {
      button.dataset.icon = iconName;
      span = (button.ownerDocument ?? document).createElement('span');
      span.className = 'imp-timer-personal-label';
      button.replaceChildren(createIcon(iconName, 'imp-icon-xs'), span);
    }
    if (span.textContent !== text) span.textContent = text;
  }

  protected render(): void {
    const view = this.mountedView;
    if (!view || !this.current) return;
    const zone = this.current;
    const config = this.configFor(zone);
    const snapshot = this.snapshotFor(zone.resourceId);
    const now = this.estimatedServerNow();

    const isIdle = !snapshot || snapshot.status === 'idle';
    const isActive = snapshot?.status === 'running' || snapshot?.status === 'paused';
    const isFinished = snapshot?.status === 'finished';
    if (snapshot && snapshot.status === 'idle' && this.lastObservedPanelStatus && this.lastObservedPanelStatus !== 'idle') {
      this.draftMode = snapshot.mode;
      this.draftPhase = snapshot.phase === 'break' ? 'break' : 'focus';
      this.draftLabel = '';
      if (view.labelInput.value !== '') view.labelInput.value = '';
    }
    if (snapshot) this.lastObservedPanelStatus = snapshot.status;
    if (!isActive) this.confirmingReset = false;

    const statusText = !snapshot
      ? '正在同步…'
      : isIdle
        ? statusHeadlineFor(this.draftMode, this.draftMode === 'pomodoro' ? this.draftPhase : '', 'idle', this.connected)
        : statusHeadlineFor(snapshot.mode, snapshot.phase, snapshot.status, this.connected);
    if (statusText !== this.lastAnnouncedStatus) {
      this.lastAnnouncedStatus = statusText;
      view.status.textContent = statusText;
    }

    // Idle setup vs active/finished view
    view.modeBar.hidden = !isIdle;
    view.countdownGroup.hidden = !isIdle || this.draftMode !== 'countdown';
    view.customRow.hidden = !isIdle || this.draftMode !== 'countdown' || this.draftPreset !== 'custom';
    view.pomodoroGroup.hidden = !isIdle || this.draftMode !== 'pomodoro';
    view.labelRow.hidden = !isIdle;

    view.meta.hidden = isIdle;
    if (snapshot && !isIdle) {
      view.nameDisplay.hidden = !snapshot.label;
      if (snapshot.label && view.nameDisplay.textContent !== snapshot.label) {
        view.nameDisplay.textContent = snapshot.label;
      }
      const initiatorText = snapshot.startedBy ? `发起人：${snapshot.startedBy}` : '';
      view.initiatorDisplay.hidden = !initiatorText;
      if (initiatorText && view.initiatorDisplay.textContent !== initiatorText) {
        view.initiatorDisplay.textContent = initiatorText;
      }
    }

    // Time display
    let displayText: string;
    if (snapshot && !isIdle) {
      displayText = formatTimerMs(timerDisplayMs(snapshot, now), snapshot.mode);
    } else if (this.draftMode === 'stopwatch') {
      displayText = '00:00';
    } else if (this.draftMode === 'pomodoro') {
      displayText = formatTimerMs(this.draftPhase === 'break' ? config.breakMs : config.focusMs, 'pomodoro');
    } else {
      displayText = formatTimerMs(this.draftCountdownMs(), 'countdown');
    }
    if (view.time.textContent !== displayText) view.time.textContent = displayText;

    // Mode tabs & chips (selected state uses both fill highlight and check icon)
    for (const mode of ['countdown', 'stopwatch', 'pomodoro'] as const) {
      this.renderChoiceButton(view.modeButtons[mode], MODE_LABELS[mode], this.draftMode === mode, 'aria-selected');
    }
    const presetLabels: Record<CountdownPreset, string> = {
      '1': `${TIMER_PRESET_MINUTES[0]} 分`,
      '5': `${TIMER_PRESET_MINUTES[1]} 分`,
      '10': `${TIMER_PRESET_MINUTES[2]} 分`,
      custom: '自定义',
    };
    for (const key of ['1', '5', '10', 'custom'] as const) {
      this.renderChoiceButton(view.presetButtons[key], presetLabels[key], this.draftPreset === key, 'aria-pressed');
    }
    const focusLabel = `专注 · ${config.focusMs / 60_000} 分钟`;
    const breakLabel = `休息 · ${config.breakMs / 60_000} 分钟`;
    this.renderChoiceButton(view.phaseButtons.focus, focusLabel, this.draftPhase === 'focus', 'aria-pressed');
    this.renderChoiceButton(view.phaseButtons.break, breakLabel, this.draftPhase === 'break', 'aria-pressed');

    // Shared control gating (view-only outside zone, disabled while pending or disconnected)
    const inZone = this.isInsideCurrentZone();
    view.viewOnlyHint.hidden = inZone;
    const sharedDisabled = !this.connected || this.pending || !snapshot || !inZone;

    let primaryLabel = '开始计时';
    if (snapshot?.status === 'running') {
      primaryLabel = '暂停';
    } else if (snapshot?.status === 'paused') {
      primaryLabel = '继续';
    } else if (isFinished && snapshot?.mode === 'pomodoro') {
      primaryLabel = snapshot.phase === 'focus' ? '开始休息' : '开始专注';
    } else if (isFinished && snapshot?.mode === 'countdown') {
      primaryLabel = '再来一次';
    } else if (this.draftMode === 'pomodoro') {
      primaryLabel = this.draftPhase === 'break' ? '开始休息' : '开始专注';
    }
    if (view.primary.textContent !== primaryLabel) view.primary.textContent = primaryLabel;
    view.primary.disabled = sharedDisabled;

    view.reset.hidden = isIdle || this.confirmingReset;
    view.reset.disabled = sharedDisabled;
    view.confirmRow.hidden = !this.confirmingReset;
    view.confirmAccept.disabled = sharedDisabled;
    view.confirmCancel.disabled = this.pending;

    view.customMinutes.disabled = !this.connected || this.pending;
    view.customSeconds.disabled = !this.connected || this.pending;
    view.labelInput.disabled = !this.connected || this.pending;

    // Personal controls (separate from shared controls; available even in leave buffer)
    if (view.pin) {
      const isPinned = this.pinned?.resourceId === zone.resourceId;
      this.renderPersonalButton(view.pin, 'mapPin', isPinned ? '取消固定' : '固定到角落', isPinned);
    }

    const activeStopwatch = Boolean(snapshot && !isIdle && snapshot.mode === 'stopwatch');
    const isReminded = this.reminders.has(zone.resourceId);
    view.remind.disabled = activeStopwatch && !isReminded;
    this.renderPersonalButton(
      view.remind,
      isReminded ? 'bell' : 'bellOff',
      isReminded ? '已开启提醒' : '提醒我',
      isReminded,
    );
  }
}
