import {
  captureErrorMessage,
  fillMicrophoneSelect,
  joinMuted,
  joinWithMicrophone,
  LevelMeter,
  microphoneUnavailableReason,
  openMicrophone,
  preferredMicrophone,
  setJoinMuted,
  setJoinWithMicrophone,
  setPreferredMicrophone,
  streamDevice,
} from '../microphone';

/** What the player chose before entering; the stream is handed over so voice starts without a second prompt. */
export type VoicePlan = { enabled: boolean; stream?: MediaStream; muted: boolean };

export interface LobbyVoiceElements {
  /** Optional container (e.g. `<details class="imp-lobby-voice">` or `<section>`) used to check Lobby visibility. */
  root?: HTMLElement;
  micSwitch: HTMLButtonElement;
  options: HTMLElement;
  device: HTMLSelectElement;
  level: HTMLElement;
  muted: HTMLInputElement;
  status: HTMLElement;
  /** Optional summary text badge reflecting current readiness (e.g. inside `<summary>`). */
  summary?: HTMLElement;
}

export interface LobbyVoiceController {
  sync(): void;
  stopPreview(): void;
  consumePlan(): VoicePlan;
  dispose(): void;
}

/**
 * Inline Lobby Voice Readiness widget inside the left profile card.
 * Replaces the blocking prejoin modal: players can toggle microphone readiness,
 * pick an input device, check live RMS level while in the Lobby, and hand over
 * the already-opened MediaStream directly when clicking a Space card.
 */
export function mountLobbyVoice(elements: LobbyVoiceElements): LobbyVoiceController {
  let stream: MediaStream | undefined;
  let meter: LevelMeter | undefined;
  let frame = 0;
  let generation = 0;
  let activePreferredDevice = '';

  function setStatus(text: string): void {
    elements.status.textContent = text;
    elements.status.hidden = !text;
  }

  function updateSummary(on: boolean): void {
    if (!elements.summary) return;
    if (!on) {
      elements.summary.textContent = '不开麦进入';
    } else if (elements.muted.checked) {
      elements.summary.textContent = '开麦 · 初始静音';
    } else {
      elements.summary.textContent = '语音已就绪';
    }
  }

  function setSwitch(on: boolean): void {
    elements.micSwitch.setAttribute('aria-checked', String(on));
    elements.options.hidden = !on;
    updateSummary(on);
  }

  function isVisibleInLobby(): boolean {
    if (document.body.classList.contains('map-open')) return false;
    const anchor = elements.root ?? elements.micSwitch;
    if (!anchor.isConnected) return false;
    if (anchor.closest('[hidden]') !== null) return false;
    if (elements.root instanceof HTMLDetailsElement && !elements.root.open) return false;
    return true;
  }

  function stopPreview(): void {
    ++generation;
    window.cancelAnimationFrame(frame);
    frame = 0;
    meter?.dispose();
    meter = undefined;
    stream?.getTracks().forEach(track => track.stop());
    stream = undefined;
    activePreferredDevice = '';
    elements.level.style.setProperty('--level', '0');
  }

  function drawLevel(): void {
    // Speech RMS rarely passes 0.3, so scale it up for a lively bar.
    elements.level.style.setProperty('--level', String(Math.min(1, (meter?.level() ?? 0) * 4)));
    frame = window.requestAnimationFrame(drawLevel);
  }

  async function startPreview(deviceId = preferredMicrophone()): Promise<void> {
    stopPreview();
    if (!isVisibleInLobby()) return;

    const reason = microphoneUnavailableReason();
    if (reason) {
      setSwitch(false);
      setJoinWithMicrophone(false);
      setStatus(`无法使用麦克风：${reason}`);
      return;
    }

    const current = ++generation;
    setStatus('正在请求麦克风…');

    try {
      const opened = await openMicrophone(deviceId);
      if (current !== generation || !isVisibleInLobby()) {
        opened.getTracks().forEach(track => track.stop());
        return;
      }

      stream = opened;
      activePreferredDevice = deviceId;
      meter = new LevelMeter(opened);
      await fillMicrophoneSelect(elements.device, streamDevice(opened) || deviceId);
      if (current !== generation || !isVisibleInLobby()) {
        return;
      }

      setStatus('麦克风正常');
      drawLevel();
    } catch (error) {
      if (current !== generation) return;
      setSwitch(false);
      setJoinWithMicrophone(false);
      setStatus(`麦克风未开启：${captureErrorMessage(error)}。仍可不开麦进入。`);
    }
  }

  function sync(): void {
    const on = joinWithMicrophone();
    const muted = joinMuted();
    const preferred = preferredMicrophone();

    elements.muted.checked = muted;
    setSwitch(on);

    if (!on) {
      stopPreview();
      setStatus('');
      void fillMicrophoneSelect(elements.device, preferred);
      return;
    }

    if (!isVisibleInLobby()) {
      stopPreview();
      setStatus('');
      void fillMicrophoneSelect(elements.device, preferred);
      return;
    }

    if (stream && activePreferredDevice === preferred) {
      void fillMicrophoneSelect(elements.device, streamDevice(stream) || preferred);
      return;
    }

    void startPreview(preferred);
  }

  function consumePlan(): VoicePlan {
    const on = elements.micSwitch.getAttribute('aria-checked') === 'true';
    if (!on) {
      stopPreview();
      return { enabled: false, muted: true };
    }

    const handedStream = stream;
    const muted = elements.muted.checked;

    // Drop any in-flight preview request and release local ownership without stopping live tracks.
    ++generation;
    window.cancelAnimationFrame(frame);
    frame = 0;
    meter?.dispose();
    meter = undefined;
    stream = undefined;
    activePreferredDevice = '';
    elements.level.style.setProperty('--level', '0');

    return handedStream
      ? { enabled: true, muted, stream: handedStream }
      : { enabled: true, muted };
  }

  const onMicSwitchClick = () => {
    const on = elements.micSwitch.getAttribute('aria-checked') !== 'true';
    setSwitch(on);
    setJoinWithMicrophone(on);
    if (on) {
      void startPreview(preferredMicrophone());
    } else {
      stopPreview();
      setStatus('');
    }
  };

  const onDeviceChange = () => {
    const nextDevice = elements.device.value;
    setPreferredMicrophone(nextDevice);
    if (elements.micSwitch.getAttribute('aria-checked') === 'true') {
      void startPreview(nextDevice);
    }
  };

  const onMutedChange = () => {
    setJoinMuted(elements.muted.checked);
    updateSummary(elements.micSwitch.getAttribute('aria-checked') === 'true');
  };

  const onDetailsToggle = () => {
    if (!(elements.root instanceof HTMLDetailsElement)) return;
    if (!elements.root.open) {
      stopPreview();
      return;
    }
    sync();
  };

  elements.micSwitch.addEventListener('click', onMicSwitchClick);
  elements.device.addEventListener('change', onDeviceChange);
  elements.muted.addEventListener('change', onMutedChange);
  if (elements.root instanceof HTMLDetailsElement) {
    elements.root.addEventListener('toggle', onDetailsToggle);
  }

  // Sync initial UI state from stored preferences (will not open mic unless visible in Lobby).
  sync();

  return {
    sync,
    stopPreview,
    consumePlan,
    dispose(): void {
      stopPreview();
      elements.micSwitch.removeEventListener('click', onMicSwitchClick);
      elements.device.removeEventListener('change', onDeviceChange);
      elements.muted.removeEventListener('change', onMutedChange);
      if (elements.root instanceof HTMLDetailsElement) {
        elements.root.removeEventListener('toggle', onDetailsToggle);
      }
    },
  };
}
