import type { AudioMixer } from './audio/mixer';
import { readPreference, writePreference } from './preferences';

const SOUND_KEY = 'virtual-workspace-chat-alert-sound';
const NOTIFICATION_KEY = 'virtual-workspace-chat-alert-notification';

function saved(key: string) { return readPreference(key) === 'true'; }

/** Owns per-browser alerts for incoming chat while the tab or window is inactive. */
export class ChatAlerts {
  private soundEnabled = saved(SOUND_KEY);
  private notificationEnabled = saved(NOTIFICATION_KEY);

  constructor(
    private readonly soundSwitch: HTMLButtonElement,
    private readonly notificationSwitch: HTMLButtonElement,
    private readonly status: HTMLElement,
    private readonly audioMixer: AudioMixer,
  ) {
    this.render();
    soundSwitch.addEventListener('click', () => {
      this.soundEnabled = !this.soundEnabled;
      writePreference(SOUND_KEY, String(this.soundEnabled));
      if (this.soundEnabled) this.audioMixer.unlock();
      this.render();
    });
    notificationSwitch.addEventListener('click', () => { void this.toggleNotifications(); });
  }

  notify(senderId: string, ownSessionId: string, name: string, text: string) {
    if ((!document.hidden && document.hasFocus()) || senderId === ownSessionId) return;
    if (this.audioMixer.isFocusDnd()) return;
    if (this.soundEnabled) {
      this.audioMixer.playSfx('notify', { social: true, allowBackground: true });
    }
    if (this.notificationEnabled && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        new Notification(`${name} 发来消息`, { body: text.slice(0, 120), tag: `chat-${senderId}` });
      } catch { /* Browser notifications may be unavailable in embedded contexts. */ }
    }
  }

  private async toggleNotifications() {
    if (this.notificationEnabled) {
      this.notificationEnabled = false;
      writePreference(NOTIFICATION_KEY, 'false');
      this.render();
      return;
    }
    if (typeof Notification === 'undefined') {
      this.status.textContent = '此浏览器不支持通知。';
      return;
    }
    // Invoke requestPermission directly from the user click handler.
    let permission = Notification.permission;
    if (permission === 'default') {
      try { permission = await Notification.requestPermission(); }
      catch { permission = 'denied'; }
    }
    if (permission !== 'granted') {
      this.status.textContent = permission === 'denied' ? '通知权限已关闭，请在浏览器设置中允许后再开启。' : '未授予通知权限。';
      this.notificationEnabled = false;
      writePreference(NOTIFICATION_KEY, 'false');
      this.render(false);
      return;
    }
    this.notificationEnabled = true;
    writePreference(NOTIFICATION_KEY, 'true');
    this.render();
  }

  private render(showDefaultStatus = true) {
    this.soundSwitch.setAttribute('aria-checked', String(this.soundEnabled));
    this.notificationSwitch.setAttribute('aria-checked', String(this.notificationEnabled));
    const supported = typeof Notification !== 'undefined';
    this.notificationSwitch.disabled = !supported;
    if (!supported) this.status.textContent = '此浏览器不支持通知。';
    else if (showDefaultStatus) this.status.textContent = '';
    this.status.hidden = !this.status.textContent;
  }
}
