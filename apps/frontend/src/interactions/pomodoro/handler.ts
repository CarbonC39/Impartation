import type { Room } from '@colyseus/sdk';
import { pomodoroDurationsFor, pomodoroModeSchema, type SpaceProtocol, type Zone } from '@impartation/shared';
import type { ModalControls } from '../../overlay/modalHost';
import { createIcon } from '../../ui/icons.js';
import { PanelInteraction } from '../panel';
import type { SurfaceHost } from '../../overlay/surfaceHost';

interface MountedPomodoroView {
  status: HTMLParagraphElement;
  time: HTMLOutputElement;
  mode: HTMLSelectElement;
  focusOption: HTMLOptionElement;
  breakOption: HTMLOptionElement;
  start: HTMLButtonElement;
  pause: HTMLButtonElement;
  resume: HTMLButtonElement;
  reset: HTMLButtonElement;
  pin?: HTMLButtonElement;
}

export class PomodoroInteraction extends PanelInteraction {
  private mountedView?: MountedPomodoroView;
  private serverTime = 0;
  private lastServerTime?: number;
  private receivedAt = 0;
  private pinned?: Zone;
  private pinInterval?: ReturnType<typeof setInterval>;

  constructor(room: Room<SpaceProtocol>, surfaceHost: SurfaceHost,
    private readonly durationsByResource?: ReadonlyMap<string, ReturnType<typeof pomodoroDurationsFor>>,
    private readonly hud?: HTMLElement) {
    super(room, surfaceHost, {
      id: 'pomodoro',
      title: '共享计时',
      panelId: 'pomodoro-panel',
      size: 'sm',
    });
  }

  override setConnected(value: boolean) {
    if (this.connected && !value) this.serverTime += performance.now() - this.receivedAt;
    if (this.connected !== value) this.lastServerTime = undefined;
    this.receivedAt = performance.now();
    super.setConnected(value);
    this.renderPinned();
  }

  protected mount(body: HTMLElement, _controls: ModalControls): () => void {
    const doc = body.ownerDocument ?? document;
    const container = doc.createElement('div');
    container.id = 'pomodoro-body';
    container.className = 'imp-pomodoro-body';

    const status = doc.createElement('p');
    status.id = 'pomodoro-status';
    status.className = 'imp-pomodoro-status';
    status.setAttribute('role', 'status');
    status.textContent = '准备开始';

    const time = doc.createElement('output');
    time.id = 'pomodoro-time';
    time.className = 'imp-pomodoro-time';
    time.setAttribute('aria-label', '剩余时间');

    const controlsRow = doc.createElement('div');
    controlsRow.className = 'timer-controls';

    const modeLabel = doc.createElement('label');
    modeLabel.textContent = '模式';
    const mode = doc.createElement('select');
    mode.id = 'pomodoro-mode';
    const focusOption = doc.createElement('option');
    focusOption.value = 'focus';
    const breakOption = doc.createElement('option');
    breakOption.value = 'break';
    mode.append(focusOption, breakOption);
    modeLabel.append(mode);

    const makeButton = (id: string, className: string, text: string, disabled = false): HTMLButtonElement => {
      const button = doc.createElement('button');
      button.id = id;
      button.className = className;
      button.type = 'button';
      button.textContent = text;
      button.disabled = disabled;
      return button;
    };

    const start = makeButton('pomodoro-start', 'primary', '开始');
    const pause = makeButton('pomodoro-pause', 'secondary', '暂停', true);
    const resume = makeButton('pomodoro-resume', 'secondary', '继续', true);
    const reset = makeButton('pomodoro-reset', 'secondary', '重置');

    controlsRow.append(modeLabel, start, pause, resume, reset);
    container.append(status, time, controlsRow);
    body.append(container);

    const controller = new AbortController();
    const options = { signal: controller.signal };
    const buttons: Record<'start' | 'pause' | 'resume' | 'reset', HTMLButtonElement> = {
      start,
      pause,
      resume,
      reset,
    };

    for (const action of ['start', 'pause', 'resume', 'reset'] as const) {
      buttons[action].addEventListener('click', () => {
        if (!this.current) return;
        const resourceId = this.current.resourceId;
        const selectedMode = pomodoroModeSchema.parse(mode.value);
        const payload = action === 'start' || action === 'reset'
          ? { resourceId, action, mode: selectedMode }
          : { resourceId, action };
        void this.run(() => this.room.request('pomodoro', payload));
      }, options);
    }

    const pin = this.hud
      ? makeButton('pomodoro-pin-btn', 'secondary imp-pomodoro-pin', '钉在角落') : undefined;
    if (pin) {
      controlsRow.append(pin);
      pin.addEventListener('click', () => {
        if (!this.current) return;
        const next = this.pinned?.resourceId === this.current.resourceId ? undefined : this.current;
        this.setPinned(next);
        this.render();
      }, options);
    }
    this.mountedView = { status, time, mode, focusOption, breakOption, start, pause, resume, reset, pin };
    const interval = setInterval(() => this.render(), 250);

    return () => {
      clearInterval(interval);
      controller.abort();
      this.mountedView = undefined;
    };
  }

  override dispose(): void {
    this.setPinned(undefined);
    super.dispose();
  }

  private setPinned(zone: Zone | undefined): void {
    this.pinned = zone;
    clearInterval(this.pinInterval);
    this.pinInterval = zone ? setInterval(() => this.renderPinned(), 250) : undefined;
    this.renderPinned();
  }

  private renderPinned(): void {
    if (!this.hud) return;
    this.hud.hidden = !this.pinned;
    if (!this.pinned) return;
    this.hud.classList.add('imp-pomodoro-cap');
    let textNode = this.hud.querySelector<HTMLSpanElement>('.imp-pomodoro-pin-text');
    if (!textNode || !this.hud.querySelector('.imp-icon')) {
      const icon = createIcon('timer', 'imp-icon-xs');
      textNode = (this.hud.ownerDocument ?? document).createElement('span');
      textNode.className = 'imp-pomodoro-pin-text';
      this.hud.replaceChildren(icon, textNode);
    }
    const { text } = this.countdown(this.pinned);
    const label = `番茄钟 ${text}${this.connected ? '' : ' · 等待重连'}`;
    if (textNode.textContent !== label) textNode.textContent = label;
  }

  private countdown(zone: Zone) {
    const stateServerTime = this.room.state?.serverTime;
    if (this.connected && typeof stateServerTime === 'number' && this.lastServerTime !== stateServerTime) {
      this.lastServerTime = stateServerTime;
      this.serverTime = stateServerTime;
      this.receivedAt = performance.now();
    }
    const durations = this.durationsByResource?.get(zone.resourceId) ?? pomodoroDurationsFor(zone);
    const timer = this.room.state?.pomodoros?.get(zone.resourceId);
    const now = this.serverTime + (this.connected ? performance.now() - this.receivedAt : 0);
    const remaining = timer?.status === 'running' ? Math.max(0, timer.endsAt - now) : (timer?.remainingMs ?? durations.focus);
    const seconds = Math.ceil(remaining / 1000);
    const text = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
    return { durations, timer, text };
  }

  protected render() {
    const view = this.mountedView;
    if (!view || !this.current) return;
    const { durations, timer, text } = this.countdown(this.current);
    view.focusOption.text = `专注 · ${durations.focus / 60_000} 分钟`;
    view.breakOption.text = `休息 · ${durations.break / 60_000} 分钟`;
    const labels: Record<string, string> = { idle: '准备开始', running: '进行中', paused: '已暂停', finished: '本轮完成' };
    view.time.textContent = text;
    if (view.pin) {
      const pinned = this.pinned?.resourceId === this.current.resourceId;
      view.pin.textContent = pinned ? '取消固定' : '钉在角落';
      view.pin.setAttribute('aria-pressed', String(pinned));
    }
    view.status.textContent = timer
      ? `${timer.mode === 'focus' ? '专注' : '休息'} · ${labels[timer.status] ?? ''}${this.connected ? '' : ' · 等待重连'}`
      : '正在同步…';
    const disabled = !this.connected || this.pending || !timer;
    if (timer?.status === 'running' || timer?.status === 'paused') view.mode.value = timer.mode;
    view.start.disabled = disabled || !['idle', 'finished'].includes(timer?.status ?? '');
    view.pause.disabled = disabled || timer?.status !== 'running';
    view.resume.disabled = disabled || timer?.status !== 'paused';
    view.reset.disabled = disabled;
    view.mode.disabled = disabled || timer?.status === 'running' || timer?.status === 'paused';
  }
}
