import {
  captureErrorMessage,
  fillMicrophoneSelect,
  LevelMeter,
  microphoneUnavailableReason,
  openMicrophone,
  preferredMicrophone,
  setPreferredMicrophone,
  streamDevice,
} from '../microphone';
import { mountThemeSettings } from '../theme';

export type SettingsTabId = 'theme' | 'display' | 'audio' | 'alerts';
export type SettingsContext = 'lobby' | 'map';

export interface SettingsTabMeta {
  readonly id: SettingsTabId;
  readonly channel: string;
  readonly title: string;
}

export const SETTINGS_TABS: readonly SettingsTabMeta[] = [
  { id: 'theme', channel: 'CH 01', title: '外观主题' },
  { id: 'display', channel: 'CH 02', title: '显示与界面' },
  { id: 'audio', channel: 'CH 03', title: '音频与语音' },
  { id: 'alerts', channel: 'CH 04', title: '提醒与暂离' },
];

const TAB_META_BY_ID: Record<SettingsTabId, SettingsTabMeta> = {
  theme: SETTINGS_TABS[0]!,
  display: SETTINGS_TABS[1]!,
  audio: SETTINGS_TABS[2]!,
  alerts: SETTINGS_TABS[3]!,
};

function isSettingsTabId(value: string | undefined): value is SettingsTabId {
  return value === 'theme' || value === 'display' || value === 'audio' || value === 'alerts';
}

export interface SettingsModalElements {
  dialog: HTMLDialogElement;
  title: HTMLElement;
  channelTag: HTMLElement;
  closeButton: HTMLButtonElement;
  tabs: readonly HTMLButtonElement[];
  panels: readonly HTMLElement[];
  themeHost: HTMLElement;
  deviceSelect: HTMLSelectElement;
  micTestToggle: HTMLButtonElement;
  micTestMeter: HTMLElement;
  micTestStatus: HTMLElement;
  scrollContainer?: HTMLElement | null;
}

export interface SettingsModalHooks {
  onOpen?: (context: SettingsContext) => void;
  onClose?: () => void;
  onTabChange?: (tab: SettingsTabId) => void;
  onMicrophoneChange?: (deviceId: string) => void;
  refreshVoiceDevices?: () => Promise<void> | void;
}

export interface SettingsModalController {
  open(initialTab?: SettingsTabId): void;
  close(): void;
  isOpen(): boolean;
  selectTab(id: SettingsTabId): void;
  dispose(): void;
}

function setToggleLabel(button: HTMLButtonElement, text: string): void {
  const labelTarget = button.querySelector<HTMLElement>('[data-mic-test-label]')
    ?? button.querySelector<HTMLElement>('span');
  if (labelTarget) {
    labelTarget.textContent = text;
  } else {
    button.textContent = text;
  }
}

/**
 * Controls the Cozy Tabletop TV 4-Tab Settings Modal (`#settings-panel`), usable from
 * both the Lobby and inside a Space map.
 */
export function mountSettingsModal(
  elements: SettingsModalElements,
  hooks: SettingsModalHooks = {},
): SettingsModalController {
  const { dialog, title, channelTag, closeButton, tabs, panels, themeHost, deviceSelect, micTestToggle, micTestMeter, micTestStatus } = elements;
  const scrollContainer = elements.scrollContainer ?? dialog.querySelector<HTMLElement>('.imp-tv-screen-scroll');

  const orderedTabs: HTMLButtonElement[] = tabs.filter(tab => isSettingsTabId(tab.dataset.settingsTab));
  let activeTab: SettingsTabId = 'theme';
  let micTesting = false;
  let micStream: MediaStream | undefined;
  let micMeter: LevelMeter | undefined;
  let micFrame = 0;
  let micGeneration = 0;

  const disposeTheme = mountThemeSettings(themeHost);

  function setMicStatus(text: string): void {
    micTestStatus.textContent = text;
    micTestStatus.hidden = !text;
  }

  function stopMicTest(clearStatus = true): void {
    ++micGeneration;
    micTesting = false;
    window.cancelAnimationFrame(micFrame);
    micFrame = 0;
    micMeter?.dispose();
    micMeter = undefined;
    micStream?.getTracks().forEach(track => track.stop());
    micStream = undefined;
    micTestMeter.style.setProperty('--level', '0');
    micTestToggle.setAttribute('aria-pressed', 'false');
    setToggleLabel(micTestToggle, '测试麦克风');
    if (clearStatus) {
      setMicStatus('');
    }
  }

  function drawMicLevel(): void {
    micTestMeter.style.setProperty('--level', String(Math.min(1, (micMeter?.level() ?? 0) * 4)));
    micFrame = window.requestAnimationFrame(drawMicLevel);
  }

  async function refreshDevices(): Promise<void> {
    if (hooks.refreshVoiceDevices) {
      await hooks.refreshVoiceDevices();
      return;
    }
    await fillMicrophoneSelect(deviceSelect, preferredMicrophone());
  }

  async function startMicTest(deviceId = deviceSelect.value || preferredMicrophone()): Promise<void> {
    stopMicTest(false);
    const reason = microphoneUnavailableReason();
    if (reason) {
      setMicStatus(`无法测试麦克风：${reason}`);
      return;
    }

    const currentGen = ++micGeneration;
    micTesting = true;
    micTestToggle.setAttribute('aria-pressed', 'true');
    setToggleLabel(micTestToggle, '停止测试');
    setMicStatus('正在打开麦克风…');

    try {
      const opened = await openMicrophone(deviceId);
      if (currentGen !== micGeneration || !dialog.open || activeTab !== 'audio') {
        opened.getTracks().forEach(track => track.stop());
        return;
      }

      micStream = opened;
      micMeter = new LevelMeter(opened);
      const actualDevice = streamDevice(opened) || deviceId;
      await fillMicrophoneSelect(deviceSelect, actualDevice);
      if (currentGen !== micGeneration || !dialog.open || activeTab !== 'audio') {
        return;
      }

      setMicStatus('麦克风正常，对着麦克风说话可查看电平');
      drawMicLevel();
    } catch (error) {
      if (currentGen !== micGeneration) return;
      stopMicTest(false);
      setMicStatus(`无法开启测试：${captureErrorMessage(error)}`);
    }
  }

  function selectTab(id: SettingsTabId): void {
    if (activeTab === 'audio' && id !== 'audio') {
      stopMicTest(true);
    }

    activeTab = id;
    const meta = TAB_META_BY_ID[id];
    title.textContent = meta.title;
    channelTag.textContent = meta.channel;

    for (const tab of orderedTabs) {
      const selected = tab.dataset.settingsTab === id;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }

    for (const panel of panels) {
      const active = panel.dataset.settingsPanel === id;
      panel.hidden = !active;
    }

    if (scrollContainer) {
      scrollContainer.scrollTop = 0;
    }

    if (id === 'audio' && dialog.open) {
      void refreshDevices();
    }

    hooks.onTabChange?.(id);
  }

  function currentContext(): SettingsContext {
    return document.body.classList.contains('map-open') ? 'map' : 'lobby';
  }

  function open(initialTab?: SettingsTabId): void {
    const context = currentContext();
    dialog.dataset.context = context;
    selectTab(initialTab ?? activeTab);

    if (!dialog.open) {
      dialog.showModal();
    }

    void refreshDevices();
    hooks.onOpen?.(context);
  }

  function close(): void {
    stopMicTest(true);
    if (dialog.open) {
      dialog.close();
    }
  }

  const onDialogClose = () => {
    stopMicTest(true);
    hooks.onClose?.();
  };

  const onDialogClick = (event: MouseEvent) => {
    if (event.target === dialog) {
      close();
    }
  };

  const onCloseClick = () => {
    close();
  };

  const onMicTestClick = () => {
    if (micTesting) {
      stopMicTest(true);
    } else {
      void startMicTest(deviceSelect.value || preferredMicrophone());
    }
  };

  const onDeviceChange = () => {
    const nextDevice = deviceSelect.value;
    setPreferredMicrophone(nextDevice);
    hooks.onMicrophoneChange?.(nextDevice);
    if (micTesting) {
      void startMicTest(nextDevice);
    }
  };

  const tabListeners: Array<{ tab: HTMLButtonElement; onClick: () => void; onKeyDown: (event: KeyboardEvent) => void }> = [];

  for (let index = 0; index < orderedTabs.length; index += 1) {
    const tab = orderedTabs[index]!;
    const tabId = tab.dataset.settingsTab;
    if (!isSettingsTabId(tabId)) continue;

    const onClick = () => {
      selectTab(tabId);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      let nextIndex = -1;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        nextIndex = (index + 1) % orderedTabs.length;
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        nextIndex = (index - 1 + orderedTabs.length) % orderedTabs.length;
      } else if (event.key === 'Home') {
        nextIndex = 0;
      } else if (event.key === 'End') {
        nextIndex = orderedTabs.length - 1;
      }

      if (nextIndex === -1) return;
      event.preventDefault();
      const targetTab = orderedTabs[nextIndex];
      const targetId = targetTab?.dataset.settingsTab;
      if (targetTab && isSettingsTabId(targetId)) {
        selectTab(targetId);
        targetTab.focus();
      }
    };

    tab.addEventListener('click', onClick);
    tab.addEventListener('keydown', onKeyDown);
    tabListeners.push({ tab, onClick, onKeyDown });
  }

  dialog.addEventListener('close', onDialogClose);
  dialog.addEventListener('click', onDialogClick);
  closeButton.addEventListener('click', onCloseClick);
  micTestToggle.addEventListener('click', onMicTestClick);
  deviceSelect.addEventListener('change', onDeviceChange);

  // Initialize tab selection and mic test button state without opening the dialog.
  stopMicTest(true);
  selectTab(activeTab);

  return {
    open,
    close,
    isOpen: () => dialog.open,
    selectTab,
    dispose(): void {
      stopMicTest(true);
      disposeTheme();
      dialog.removeEventListener('close', onDialogClose);
      dialog.removeEventListener('click', onDialogClick);
      closeButton.removeEventListener('click', onCloseClick);
      micTestToggle.removeEventListener('click', onMicTestClick);
      deviceSelect.removeEventListener('change', onDeviceChange);
      for (const { tab, onClick, onKeyDown } of tabListeners) {
        tab.removeEventListener('click', onClick);
        tab.removeEventListener('keydown', onKeyDown);
      }
    },
  };
}
