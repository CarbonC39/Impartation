import type { AudioMixer, AudioMixerState } from '../audio/mixer.js';
import { setRangeFill } from '../range.js';
import { createIcon } from './icons.js';

const LONG_PRESS_MS = 450;
const MOVE_CANCEL_PX = 8;
const VIEWPORT_PADDING_PX = 12;
const POPOVER_GAP_PX = 10;
const CLICK_SUPPRESS_MS = 700;

type OpenMenuKind = 'volume' | 'mic' | null;

type VolumeTrackKey = 'master' | 'voice' | 'music' | 'sfx';

interface VolumeSliderBinding {
  key: VolumeTrackKey;
  input: HTMLInputElement;
  output: HTMLOutputElement;
}

interface AudioDeviceOption {
  deviceId: string;
  label: string;
}

export interface VoiceQuickMenuOptions {
  soundToggle: HTMLButtonElement;
  voiceMic: HTMLButtonElement;
  volumePopover: HTMLElement;
  micPopover: HTMLElement;
  audioMixer: AudioMixer;
  getCurrentDeviceId: () => string;
  isVoiceActive: () => boolean;
  onSelectDevice: (deviceId: string) => void | Promise<void>;
  onDisconnect: () => void;
  onOpenAudioSettings: () => void;
  onOpen?: () => void;
}

export interface VoiceQuickMenuController {
  close(): boolean;
  isOpen(): boolean;
  openVolume(): void;
  openMic(): void;
  refresh(): void;
  dispose(): void;
}

const VOLUME_TRACKS: readonly { key: VolumeTrackKey; label: string }[] = [
  { key: 'master', label: '总音量' },
  { key: 'voice', label: '附近语音' },
  { key: 'music', label: '音乐与环境' },
  { key: 'sfx', label: '界面提示音' },
];

let nextInstanceId = 0;

function isPointInside(element: HTMLElement, clientX: number, clientY: number): boolean {
  const rect = element.getBoundingClientRect();
  return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
}

function positionPopover(popover: HTMLElement, trigger: HTMLElement): void {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const triggerRect = trigger.getBoundingClientRect();
  const popoverRect = popover.getBoundingClientRect();

  const desiredLeft = triggerRect.left + triggerRect.width / 2 - popoverRect.width / 2;
  const maxLeft = Math.max(VIEWPORT_PADDING_PX, viewportWidth - popoverRect.width - VIEWPORT_PADDING_PX);
  const left = Math.max(VIEWPORT_PADDING_PX, Math.min(desiredLeft, maxLeft));

  const triggerCenterY = triggerRect.top + triggerRect.height / 2;
  const placeAbove = triggerCenterY >= viewportHeight / 2;
  const rawTop = placeAbove
    ? triggerRect.top - popoverRect.height - POPOVER_GAP_PX
    : triggerRect.bottom + POPOVER_GAP_PX;
  const maxTop = Math.max(VIEWPORT_PADDING_PX, viewportHeight - popoverRect.height - VIEWPORT_PADDING_PX);
  const top = Math.max(VIEWPORT_PADDING_PX, Math.min(rawTop, maxTop));

  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
}

async function listAudioInputDevices(): Promise<AudioDeviceOption[]> {
  const options: AudioDeviceOption[] = [{ deviceId: '', label: '系统默认麦克风' }];
  try {
    const devices = (await navigator.mediaDevices?.enumerateDevices?.() ?? [])
      .filter(device => device.kind === 'audioinput');
    devices
      .filter(device => device.deviceId && device.deviceId !== 'default')
      .forEach((device, index) => {
        options.push({
          deviceId: device.deviceId,
          label: device.label || `麦克风 ${index + 1}`,
        });
      });
  } catch {
    // Permission or device enumeration unavailable; keep the default option only.
  }
  return options;
}

function resolveActiveDeviceId(options: readonly AudioDeviceOption[], currentId: string): string {
  return options.some(option => option.deviceId === currentId) ? currentId : '';
}

function setSliderValue(binding: VolumeSliderBinding, gain: number): void {
  const percent = Math.round(Math.max(0, Math.min(1, gain)) * 100);
  binding.input.value = String(percent);
  setRangeFill(binding.input);
  binding.output.value = `${percent}%`;
}

/**
 * Attaches right-click and 450ms long-press quick popovers to the dock speaker
 * and microphone buttons for instant 4-track volume mixing and mic switching.
 */
export function mountVoiceQuickMenus(options: VoiceQuickMenuOptions): VoiceQuickMenuController {
  const {
    soundToggle,
    voiceMic,
    volumePopover,
    micPopover,
    audioMixer,
    getCurrentDeviceId,
    isVoiceActive,
    onSelectDevice,
    onDisconnect,
    onOpenAudioSettings,
    onOpen,
  } = options;

  const instancePrefix = `imp-vq-${++nextInstanceId}`;
  const abortController = new AbortController();
  const { signal } = abortController;

  let openMenu: OpenMenuKind = null;
  let disposed = false;
  let micRenderGen = 0;
  let cachedDevices: AudioDeviceOption[] = [{ deviceId: '', label: '系统默认麦克风' }];

  let longPressTimer: number | undefined;
  let activePointerId: number | undefined;
  let activePointerStartX = 0;
  let activePointerStartY = 0;
  let suppressedClickTarget: HTMLButtonElement | undefined;
  let suppressedClickUntil = 0;

  volumePopover.classList.add('imp-voice-popover');
  volumePopover.setAttribute('role', 'dialog');
  volumePopover.setAttribute('aria-label', '音量调节');
  volumePopover.hidden = true;

  micPopover.classList.add('imp-voice-popover');
  micPopover.setAttribute('role', 'dialog');
  micPopover.setAttribute('aria-label', '麦克风设备');
  micPopover.hidden = true;

  // --- Speaker Quick Volume Popover ---
  const volumeHead = document.createElement('div');
  volumeHead.className = 'imp-voice-popover-head';
  const volumeTitle = document.createElement('strong');
  volumeTitle.textContent = '音量调节';
  const quickMuteButton = document.createElement('button');
  quickMuteButton.type = 'button';
  quickMuteButton.className = 'secondary icon-button';
  quickMuteButton.addEventListener('click', () => {
    audioMixer.unlock();
    audioMixer.toggleMuted();
  }, { signal });
  volumeHead.append(volumeTitle, quickMuteButton);

  const slidersContainer = document.createElement('div');
  slidersContainer.className = 'imp-voice-popover-sliders';
  const sliderBindings: VolumeSliderBinding[] = [];

  for (const track of VOLUME_TRACKS) {
    const row = document.createElement('div');
    row.className = 'imp-voice-slider-row';

    const head = document.createElement('div');
    head.className = 'zoom-head';

    const id = `${instancePrefix}-${track.key}`;
    const label = document.createElement('label');
    label.htmlFor = id;
    label.textContent = track.label;

    const output = document.createElement('output');
    output.htmlFor = id;
    output.value = '100%';

    head.append(label, output);

    const input = document.createElement('input');
    input.id = id;
    input.className = 'range';
    input.type = 'range';
    input.min = '0';
    input.max = '100';
    input.step = '1';

    const binding: VolumeSliderBinding = { key: track.key, input, output };
    sliderBindings.push(binding);

    input.addEventListener('input', () => {
      const value = Number(input.value);
      const gain = Number.isFinite(value) ? Math.max(0, Math.min(1, value / 100)) : 0;
      setSliderValue(binding, gain);
      audioMixer.unlock();
      if (track.key === 'master') audioMixer.setMasterVolume(gain);
      else if (track.key === 'voice') audioMixer.setVoiceVolume(gain);
      else if (track.key === 'music') audioMixer.setMusicVolume(gain);
      else audioMixer.setSfxVolume(gain);
    }, { signal });

    row.append(head, input);
    slidersContainer.append(row);
  }

  volumePopover.replaceChildren(volumeHead, slidersContainer);

  function syncVolumeUi(state: AudioMixerState): void {
    const unmuted = !state.muted;
    const label = unmuted ? '静音' : '取消静音';
    quickMuteButton.setAttribute('aria-pressed', String(unmuted));
    quickMuteButton.setAttribute('aria-label', label);
    quickMuteButton.title = label;
    quickMuteButton.replaceChildren(createIcon(unmuted ? 'volume2' : 'volumeX', 'imp-icon-sm'));

    for (const binding of sliderBindings) {
      setSliderValue(binding, state[binding.key]);
    }
  }

  syncVolumeUi(audioMixer.getState());
  const unsubscribeMixer = audioMixer.subscribe(state => {
    syncVolumeUi(state);
  });

  // --- Microphone Quick Device Popover ---
  const micHead = document.createElement('div');
  micHead.className = 'imp-voice-popover-head';
  const micTitle = document.createElement('strong');
  micTitle.textContent = '麦克风设备';
  micHead.append(micTitle);

  const micList = document.createElement('div');
  micList.className = 'imp-voice-popover-list';
  micList.setAttribute('role', 'menu');
  micList.setAttribute('aria-label', '选择麦克风');

  const micActions = document.createElement('div');
  micActions.className = 'imp-voice-popover-actions';

  const disconnectButton = document.createElement('button');
  disconnectButton.type = 'button';
  disconnectButton.className = 'secondary';
  disconnectButton.textContent = '断开语音并释放麦克风';
  disconnectButton.addEventListener('click', () => {
    onDisconnect();
    close();
  }, { signal });

  const audioSettingsButton = document.createElement('button');
  audioSettingsButton.type = 'button';
  audioSettingsButton.className = 'secondary';
  audioSettingsButton.textContent = '音频设置';
  audioSettingsButton.addEventListener('click', () => {
    onOpenAudioSettings();
    close();
  }, { signal });

  micActions.append(disconnectButton, audioSettingsButton);
  micPopover.replaceChildren(micHead, micList, micActions);

  function syncMicActions(): void {
    disconnectButton.hidden = !isVoiceActive();
  }

  function renderMicList(devices: readonly AudioDeviceOption[]): void {
    const activeId = resolveActiveDeviceId(devices, getCurrentDeviceId());
    const items = devices.map(device => {
      const checked = device.deviceId === activeId;
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'imp-voice-device-item';
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', String(checked));
      item.dataset.deviceId = device.deviceId;

      const labelSpan = document.createElement('span');
      labelSpan.textContent = device.label;
      item.append(labelSpan);

      if (checked) {
        item.append(createIcon('check', 'imp-icon-xs'));
      }

      item.addEventListener('click', () => {
        const result = onSelectDevice(device.deviceId);
        renderMicList(cachedDevices);
        syncMicActions();
        if (openMenu === 'mic') positionPopover(micPopover, voiceMic);
        void Promise.resolve(result)
          .catch(() => { /* Caller surfaces device switching errors. */ })
          .finally(() => {
            if (disposed) return;
            syncMicActions();
            if (openMenu === 'mic') {
              renderMicList(cachedDevices);
              positionPopover(micPopover, voiceMic);
            }
          });
      });

      return item;
    });

    micList.replaceChildren(...items);
  }

  function refreshMicDevices(): void {
    const currentGen = ++micRenderGen;
    syncMicActions();
    renderMicList(cachedDevices);
    if (openMenu === 'mic') positionPopover(micPopover, voiceMic);

    void listAudioInputDevices().then(devices => {
      if (disposed || currentGen !== micRenderGen) return;
      cachedDevices = devices;
      syncMicActions();
      renderMicList(devices);
      if (openMenu === 'mic') positionPopover(micPopover, voiceMic);
    });
  }

  // --- Menu Visibility & Positioning ---
  function hideMenu(kind: Exclude<OpenMenuKind, null>): void {
    if (kind === 'volume') volumePopover.hidden = true;
    else micPopover.hidden = true;
  }

  function close(): boolean {
    if (openMenu === null) return false;
    hideMenu(openMenu);
    openMenu = null;
    return true;
  }

  function openVolume(): void {
    if (disposed) return;
    const wasOpen = openMenu === 'volume';
    if (openMenu && openMenu !== 'volume') hideMenu(openMenu);
    syncVolumeUi(audioMixer.getState());
    volumePopover.hidden = false;
    openMenu = 'volume';
    positionPopover(volumePopover, soundToggle);
    if (!wasOpen) onOpen?.();
  }

  function openMic(): void {
    if (disposed) return;
    const wasOpen = openMenu === 'mic';
    if (openMenu && openMenu !== 'mic') hideMenu(openMenu);
    micPopover.hidden = false;
    openMenu = 'mic';
    refreshMicDevices();
    if (!wasOpen) onOpen?.();
  }

  function refresh(): void {
    if (disposed) return;
    syncVolumeUi(audioMixer.getState());
    if (openMenu === 'mic') {
      refreshMicDevices();
    } else if (openMenu === 'volume') {
      positionPopover(volumePopover, soundToggle);
    }
  }

  function isOpen(): boolean {
    return openMenu !== null;
  }

  // --- Trigger Binding (Right-Click + 450ms Long-Press) ---
  function clearLongPress(): void {
    if (longPressTimer !== undefined) {
      window.clearTimeout(longPressTimer);
      longPressTimer = undefined;
    }
    activePointerId = undefined;
  }

  function startLongPress(button: HTMLButtonElement, event: PointerEvent, open: () => void): void {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    clearLongPress();
    suppressedClickTarget = undefined;
    suppressedClickUntil = 0;

    activePointerId = event.pointerId;
    activePointerStartX = event.clientX;
    activePointerStartY = event.clientY;
    longPressTimer = window.setTimeout(() => {
      longPressTimer = undefined;
      activePointerId = undefined;
      suppressedClickTarget = button;
      suppressedClickUntil = performance.now() + CLICK_SUPPRESS_MS;
      open();
    }, LONG_PRESS_MS);
  }

  function resolveTriggerForEvent(
    button: HTMLButtonElement,
    target: EventTarget | null,
    clientX: number,
    clientY: number,
  ): boolean {
    if (target instanceof Node && button.contains(target)) return true;
    // Disabled buttons may not receive pointer/contextmenu events directly; fall back to parent hit-test.
    if (button.disabled && button.parentElement && target === button.parentElement) {
      return isPointInside(button, clientX, clientY);
    }
    return false;
  }

  function bindTrigger(button: HTMLButtonElement, open: () => void): void {
    const parent = button.parentElement;

    const onButtonContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      clearLongPress();
      open();
    };

    const onButtonPointerDown = (event: PointerEvent) => {
      startLongPress(button, event, open);
    };

    button.addEventListener('contextmenu', onButtonContextMenu, { signal });
    button.addEventListener('pointerdown', onButtonPointerDown, { signal });
    button.addEventListener('pointerleave', (event: PointerEvent) => {
      if (event.pointerId === activePointerId) clearLongPress();
    }, { signal });

    if (parent) {
      // Disabled buttons may not receive events directly; hit-test them from the parent container.
      parent.addEventListener('contextmenu', (event: MouseEvent) => {
        if (button.disabled && event.target === parent && isPointInside(button, event.clientX, event.clientY)) {
          onButtonContextMenu(event);
        }
      }, { signal });
      parent.addEventListener('pointerdown', (event: PointerEvent) => {
        if (button.disabled && event.target === parent && isPointInside(button, event.clientX, event.clientY)) {
          onButtonPointerDown(event);
        }
      }, { signal });
    }
  }

  bindTrigger(soundToggle, openVolume);
  bindTrigger(voiceMic, openMic);

  // Cancel long-press if pointer moves past threshold or lifts.
  window.addEventListener('pointermove', (event: PointerEvent) => {
    if (activePointerId === undefined || event.pointerId !== activePointerId) return;
    const distance = Math.hypot(event.clientX - activePointerStartX, event.clientY - activePointerStartY);
    if (distance > MOVE_CANCEL_PX) clearLongPress();
  }, { signal });

  const onPointerEnd = (event: PointerEvent) => {
    if (activePointerId !== undefined && event.pointerId === activePointerId) {
      clearLongPress();
    }
  };
  window.addEventListener('pointerup', onPointerEnd, { signal });
  window.addEventListener('pointercancel', onPointerEnd, { signal });

  // Suppress trailing synthetic click after a long-press opens the popover.
  document.addEventListener('click', (event: MouseEvent) => {
    if (!suppressedClickTarget) return;
    if (performance.now() > suppressedClickUntil) {
      suppressedClickTarget = undefined;
      suppressedClickUntil = 0;
      return;
    }
    const target = event.target;
    if (target instanceof Node && suppressedClickTarget.contains(target)) {
      event.preventDefault();
      event.stopPropagation();
      suppressedClickTarget = undefined;
      suppressedClickUntil = 0;
    }
  }, { capture: true, signal });

  // Outside pointerdown closes whichever popover is open.
  document.addEventListener('pointerdown', (event: PointerEvent) => {
    if (openMenu === null) return;
    const activePopover = openMenu === 'volume' ? volumePopover : micPopover;
    const target = event.target;
    if (target instanceof Node && activePopover.contains(target)) return;
    if (
      event.button === 2 && (
        resolveTriggerForEvent(soundToggle, target, event.clientX, event.clientY)
        || resolveTriggerForEvent(voiceMic, target, event.clientX, event.clientY)
      )
    ) {
      return;
    }
    close();
  }, { capture: true, signal });

  window.addEventListener('resize', () => {
    if (openMenu === 'volume') positionPopover(volumePopover, soundToggle);
    else if (openMenu === 'mic') positionPopover(micPopover, voiceMic);
  }, { signal });

  if (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.addEventListener === 'function') {
    navigator.mediaDevices.addEventListener('devicechange', () => {
      if (openMenu === 'mic') refreshMicDevices();
    }, { signal });
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    ++micRenderGen;
    clearLongPress();
    close();
    unsubscribeMixer();
    abortController.abort();
    volumePopover.replaceChildren();
    micPopover.replaceChildren();
  }

  return {
    close,
    isOpen,
    openVolume,
    openMic,
    refresh,
    dispose,
  };
}
