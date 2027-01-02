import { test, expect, type Page, type Route } from '@playwright/test';
import { Client, type Room } from '@colyseus/sdk';
import { DEFAULT_APPEARANCE, worldRegistryResponseSchema, type WebTool, type SpaceProtocol } from '@impartation/shared';
import type Phaser from 'phaser';
import type { SpaceScene } from '../src/SpaceScene';
import { avatars } from '../src/characters';

const E2E_PASSWORD = 'e2e-workspace-password';
let accountSequence = 0;
function nextUsername() { return `e2e${Date.now().toString(36)}${(++accountSequence).toString(36)}`; }
type TestAccount = { username: string; password: string; id: string };

async function createTestAccount(page: Page, displayName: string): Promise<TestAccount> {
  const username = nextUsername();
  const response = await page.request.post(new URL('/api/register', test.info().project.use.baseURL!).toString(), {
    headers: { Origin: test.info().project.use.baseURL! },
    data: { username, password: E2E_PASSWORD, displayName },
  });
  expect(response.status()).toBe(200);
  const profile = await response.json() as { id: string };
  return { username, password: E2E_PASSWORD, id: profile.id };
}

async function signInFresh(page: Page, displayName: string): Promise<TestAccount> {
  const account = await createTestAccount(page, displayName);
  await page.goto('/');
  await expect(page.locator('#account-status')).toContainText(`@${account.username}`);
  return account;
}

async function openSettingsTab(
  page: Page,
  tab: 'theme' | 'display' | 'audio' | 'alerts',
  source: 'map' | 'lobby' = 'map',
) {
  await page.locator(source === 'lobby' ? '#lobby-settings' : '#settings-toggle').click();
  await expect(page.locator('#settings-panel')).toHaveAttribute('open', '');
  await page.locator(`#settings-panel button[role="tab"][data-settings-tab="${tab}"]`).click();
  await expect(page.locator(`#settings-panel [data-settings-panel="${tab}"]`)).toBeVisible();
}

async function closeSettings(page: Page) {
  await page.locator('#settings-close').click();
  await expect(page.locator('#settings-panel')).toBeHidden();
}

async function enter(page: Page, name: string, outfit = 'mint', prepare?: () => Promise<void>): Promise<TestAccount> {
  const account = await signInFresh(page, name);
  await prepare?.();
  if (outfit !== 'mint') {
    await openAvatarScreen(page);
    await page.locator('#name').fill(name);
    if (outfit === 'amber') {
      await page.locator('[data-appearance-category="hair"]').click();
      await page.locator('#appearance-choices [data-appearance-item="hair2"]').click();
    } else if (outfit === 'violet') {
      await page.locator('[data-appearance-category="top"]').click();
      await page.locator('#appearance-choices [data-appearance-item="shirt"]').click();
    }
    await page.locator('#join').click();
    await expect(page.locator('#login-screen')).toBeVisible();
  }
  await page.locator('#world-list [data-world="main"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
  await expect(page.locator('#game canvas')).toBeVisible();
  return account;
}

test('registration and sign-in create a session and clear credential fields after success', async ({ page }) => {
  let delayFirstProfile = true;
  await page.route('**/api/me', async route => {
    if (delayFirstProfile) {
      delayFirstProfile = false;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    await route.continue();
  });
  await page.goto('/');
  await expect(page.locator('#account-page')).toBeVisible();
  await expect(page.locator('#welcome-grid')).toBeHidden();
  await expect(page.locator('#world-list')).toBeHidden();
  await expect(page.locator('#account-status')).toBeHidden();
  await expect(page.locator('#sign-in-form')).toBeVisible();
  await expect(page).toHaveURL(/\/login$/);
  const username = nextUsername();
  const password = E2E_PASSWORD;
  await page.locator('#show-register').click();
  await page.locator('#register-form [name="username"]').fill(username);
  await page.locator('#register-form [name="displayName"]').fill('同名显示');
  await page.locator('#register-form [name="password"]').fill(password);
  await page.locator('#register-form [name="confirmPassword"]').fill(password);
  await page.locator('#register-form button[type="submit"]').click();
  await expect(page.locator('#account-status')).toContainText(`@${username}`);
  await expect(page.locator('#welcome-grid')).toBeVisible();
  await expect(page.locator('#world-list .world-tile')).toHaveCount(2);
  await expect(page.locator('#register-form [name="password"]')).toHaveValue('');
  await page.locator('#sign-out').click();
  await expect(page.locator('#account-status')).toBeHidden();
  await expect(page.locator('#welcome-name')).toHaveText('小访客');
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.locator('#sign-in-form')).toBeVisible();
  await page.locator('#sign-in-form [name="username"]').fill(username);
  await page.locator('#sign-in-form [name="password"]').fill(password);
  await page.locator('#sign-in-form button[type="submit"]').click();
  await expect(page.locator('#account-status')).toContainText(`@${username}`);
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('#sign-in-form [name="password"]')).toHaveValue('');
});

test('opening the wardrobe refreshes remote appearance and saving preserves only edited layers', async ({ page, browser }) => {
  const account = await signInFresh(page, 'E2EAppearanceSync');
  const secondDevice = await browser.newPage();
  try {
    await secondDevice.goto('/login');
    await secondDevice.locator('#sign-in-form [name="username"]').fill(account.username);
    await secondDevice.locator('#sign-in-form [name="password"]').fill(account.password);
    await secondDevice.locator('#sign-in-form button[type="submit"]').click();
    await expect(secondDevice.locator('#account-status')).toContainText(`@${account.username}`);

    const remoteAppearance = structuredClone(DEFAULT_APPEARANCE);
    remoteAppearance.top.assetId = 'shirt';
    const updated = await secondDevice.request.patch(new URL('/api/me', test.info().project.use.baseURL!).toString(), {
      data: { name: 'E2EAppearanceSync', avatar: 'mint', appearance: remoteAppearance },
    });
    expect(updated.status()).toBe(200);
    await openAvatarScreen(page);
    await page.locator('[data-appearance-category="top"]').click();
    await expect(page.locator('#appearance-choices [data-appearance-item="shirt"]')).toHaveAttribute('aria-pressed', 'true');

    await page.locator('[data-appearance-category="hair"]').click();
    await page.locator('#appearance-choices [data-appearance-item="hair2"]').click();
    const latestAppearance = structuredClone(DEFAULT_APPEARANCE);
    latestAppearance.top.assetId = 'suit';
    latestAppearance.hair.assetId = 'hair3';
    const latestUpdate = await secondDevice.request.patch(new URL('/api/me', test.info().project.use.baseURL!).toString(), {
      data: { name: 'E2EAppearanceSync', avatar: 'mint', appearance: latestAppearance },
    });
    expect(latestUpdate.status()).toBe(200);

    await page.locator('#join').click();
    await expect(page.locator('#login-screen')).toBeVisible();
    await openAvatarScreen(page);
    await page.locator('[data-appearance-category="hair"]').click();
    await expect(page.locator('#appearance-choices [data-appearance-item="hair2"]')).toHaveAttribute('aria-pressed', 'true');
    await page.locator('[data-appearance-category="top"]').click();
    await expect(page.locator('#appearance-choices [data-appearance-item="suit"]')).toHaveAttribute('aria-pressed', 'true');
  } finally { await secondDevice.close(); }
});

test('a second tab switching the shared session cannot receive another account tab draft', async ({ page }) => {
  const first = await signInFresh(page, 'E2EFirstTab');
  await openAvatarScreen(page);
  await page.locator('[data-appearance-category="hair"]').click();
  await page.locator('#appearance-choices [data-appearance-item="hair2"]').click();

  const second = await page.context().newPage();
  try {
    const username = nextUsername();
    const response = await second.request.post(new URL('/api/register', test.info().project.use.baseURL!).toString(), {
      headers: { Origin: test.info().project.use.baseURL! },
      data: { username, password: E2E_PASSWORD, displayName: 'E2ESecondTab' },
    });
    expect(response.status()).toBe(200);
    await expect.poll(async () => (await page.request.get(new URL('/api/me', test.info().project.use.baseURL!).toString())).status()).toBe(200);
    await page.locator('#join').click();
    await expect(page.locator('#avatar-screen')).toBeVisible();
    await expect(page.locator('#join-feedback')).toContainText('登录账号已切换');
    await expect(page.locator('#name')).toHaveValue('E2ESecondTab');
    await page.locator('[data-appearance-category="hair"]').click();
    await expect(page.locator(`#appearance-choices [data-appearance-item="${DEFAULT_APPEARANCE.hair.assetId}"]`)).toHaveAttribute('aria-pressed', 'true');
    const latest = await page.request.get(new URL('/api/me', test.info().project.use.baseURL!).toString());
    const profile = await latest.json() as { id: string; appearance: typeof DEFAULT_APPEARANCE; currentAppearance?: typeof DEFAULT_APPEARANCE };
    expect(profile.id).not.toBe(first.id);
    expect(profile.currentAppearance?.hair ?? profile.appearance.hair).toEqual(DEFAULT_APPEARANCE.hair);
  } finally { await second.close(); }
});

test('a display name edited in the wardrobe is saved when entering a world', async ({ page }) => {
  await signInFresh(page, 'E2EDisplayNameBefore');
  await openAvatarScreen(page);
  await page.locator('#name').fill('衣橱里改的名字');
  await page.locator('#join').click();
  await expect(page.locator('#login-screen')).toBeVisible();
  await expect(page.locator('#welcome-name')).toHaveText('衣橱里改的名字');
  await page.locator('#world-list [data-world="main"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
  const response = await page.request.get(new URL('/api/me', test.info().project.use.baseURL!).toString());
  const profile = await response.json() as { displayName: string; name: string };
  expect(profile.displayName ?? profile.name).toBe('衣橱里改的名字');
});

test('voice requests microphone only after opt-in and clears controls on leave', async ({ page }) => {
  await page.addInitScript(() => {
    const typedWindow = window as Window & { voiceCaptureCalls?: number };
    typedWindow.voiceCaptureCalls = 0;
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => {
      typedWindow.voiceCaptureCalls = (typedWindow.voiceCaptureCalls ?? 0) + 1;
      return new MediaStream();
    } });
  });
  await enter(page, 'VoiceBrowser');
  expect(await page.evaluate(() => (window as Window & { voiceCaptureCalls?: number }).voiceCaptureCalls)).toBe(0);
  await expect(page.locator('#voice-status')).toContainText('语音已关闭');
  await page.locator('#voice-mic').click();
  await expect(page.locator('#voice-status')).toContainText('语音已开启');
  await expect(page.locator('#voice-mic')).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => (window as Window & { voiceCaptureCalls?: number }).voiceCaptureCalls)).toBe(1);
  await page.locator('#voice-mic').click();
  await expect(page.locator('#voice-status')).toContainText('麦克风已关');
  await expect(page.locator('#voice-mic')).toHaveAttribute('aria-pressed', 'false');
  await page.locator('#voice-mic').click();
  await expect(page.locator('#voice-status')).not.toContainText('麦克风已关');
  expect(await page.evaluate(() => (window as Window & { voiceCaptureCalls?: number }).voiceCaptureCalls)).toBe(1);
  await openSettingsTab(page, 'audio');
  await page.locator('#voice-disconnect').click();
  await expect(page.locator('#voice-status')).toContainText('语音已关闭');
  await expect(page.locator('#voice-disconnect')).toBeHidden();
  await closeSettings(page);
  await page.locator('#voice-mic').click();
  await expect(page.locator('#voice-status')).toContainText('语音已开启');
  await page.locator('#leave').click();
  await expect(page.locator('#voice-status')).toContainText('语音已关闭');
  await expect(page.locator('#voice-mic')).toBeDisabled();
});

test('voice shows microphone permission errors and stays disabled', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true,
      value: async () => { throw new DOMException('Permission denied', 'NotAllowedError'); } });
  });
  await enter(page, 'VoiceDenied');
  await page.locator('#voice-mic').click();
  await expect(page.locator('#voice-status')).toContainText('语音错误：麦克风权限被拒绝');
  await expect(page.locator('#voice-mic')).toBeEnabled();
  await expect(page.locator('#voice-mic')).toHaveAttribute('aria-pressed', 'false');
});

test('voice reports missing WebRTC separately from microphone support', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'RTCPeerConnection', { configurable: true, value: undefined });
  });
  await enter(page, 'VoiceNoWebRTC');
  await page.locator('#voice-mic').click();
  await expect(page.locator('#voice-status')).toContainText('未提供 WebRTC（RTCPeerConnection）');
  await expect(page.locator('#voice-mic')).toHaveAttribute('aria-pressed', 'false');
});

test('two nearby opted-in browsers exchange WebRTC audio and stop on peer leave', async ({ page, browser }) => {
  test.setTimeout(90000);
  const bob = await browser.newPage();
  let aliceCredentialRequests = 0;
  let bobCredentialRequests = 0;
  const mockCredentials = (count: () => number) => async (route: Route) => {
    const requestCount = count();
    await route.fulfill({ json: { iceServers: [], expiresAt: Date.now() + (requestCount === 1 ? 250 : 60_000) } });
  };
  const countAlice = () => ++aliceCredentialRequests;
  const countBob = () => ++bobCredentialRequests;
  await page.route('**/api/voice-credentials', mockCredentials(countAlice));
  await bob.route('**/api/voice-credentials', mockCredentials(countBob));
  const microphone = () => {
    const typedWindow = window as Window & { voiceAudioContexts?: AudioContext[] };
    typedWindow.voiceAudioContexts = [];
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => {
      const context = new AudioContext();
      const destination = context.createMediaStreamDestination();
      const oscillator = context.createOscillator();
      oscillator.connect(destination);
      oscillator.start();
      typedWindow.voiceAudioContexts?.push(context);
      return destination.stream;
    } });
  };
  try {
    await page.addInitScript(microphone);
    await bob.addInitScript(microphone);
    await enter(page, 'VoicePeerA', 'mint', () => captureRenderedScene(page));
    await enter(bob, 'VoicePeerB');
    await page.locator('#voice-mic').click();
    await bob.locator('#voice-mic').click();
    await expect(page.locator('#voice-status')).toContainText('附近 1 人', { timeout: 10000 });
    await expect(bob.locator('#voice-status')).toContainText('附近 1 人', { timeout: 10000 });
    await expect.poll(() => page.locator('audio[data-voice-peer]').evaluateAll(elements =>
      elements.some(element => (element as HTMLAudioElement).srcObject instanceof MediaStream &&
        ((element as HTMLAudioElement).srcObject as MediaStream).getAudioTracks().length > 0)),
    { timeout: 10000 }).toBe(true);
    // Both test tones count as speech: this browser shows a mic over itself and over the remote peer.
    const visibleMics = () => visibleMicCount(page);
    await expect.poll(visibleMics, { timeout: 10000 }).toBe(2);
    await expect.poll(() => aliceCredentialRequests).toBeGreaterThanOrEqual(1);
    await expect.poll(() => bobCredentialRequests).toBeGreaterThanOrEqual(1);
    await page.waitForTimeout(300);
    await openSettingsTab(page, 'audio');
    await page.locator('#voice-disconnect').click();
    await closeSettings(page);
    await openSettingsTab(bob, 'audio');
    await bob.locator('#voice-disconnect').click();
    await closeSettings(bob);
    await page.locator('#voice-mic').click();
    await bob.locator('#voice-mic').click();
    await expect(page.locator('#voice-status')).toContainText('附近 1 人', { timeout: 10000 });
    await expect(bob.locator('#voice-status')).toContainText('附近 1 人', { timeout: 10000 });
    expect(aliceCredentialRequests).toBeGreaterThanOrEqual(2);
    expect(bobCredentialRequests).toBeGreaterThanOrEqual(2);
    // The speaker button silences incoming voices without closing the connection.
    const peerAudioMuted = () => page.locator('audio[data-voice-peer]').evaluateAll(elements =>
      elements.every(element => (element as HTMLAudioElement).muted));
    await page.locator('#sound-toggle').click();
    await expect(page.locator('#sound-toggle')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#voice-status')).toContainText('声音已关');
    expect(await peerAudioMuted()).toBe(true);
    await page.locator('#sound-toggle').click();
    expect(await peerAudioMuted()).toBe(false);
    await bob.locator('#leave').click();
    await expect(page.locator('audio[data-voice-peer]')).toHaveCount(0, { timeout: 5000 });
    await expect.poll(visibleMics).toBe(1);
  } finally { await bob.close(); }
});

type RenderingWindow = Window & { sceneUnderTest?: SpaceScene };

test('private listeners receive public chat and audio while their microphone track stays off the public peer', async ({ page, browser }) => {
  test.setTimeout(60_000);
  const bob = await browser.newPage();
  const audioFixture = () => {
    const host = window as Window & { testVoicePeers?: RTCPeerConnection[]; testTone?: AudioContext };
    host.testVoicePeers = [];
    const NativePeer = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativePeer {
      constructor(configuration?: RTCConfiguration) { super(configuration); host.testVoicePeers!.push(this); }
    };
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => {
      const context = new AudioContext(); host.testTone = context;
      const destination = context.createMediaStreamDestination();
      const tone = context.createOscillator(); tone.connect(destination); tone.start();
      return destination.stream;
    } });
  };
  await page.addInitScript(audioFixture); await bob.addInitScript(audioFixture);
  await enter(page, 'PrivateSpeaker', 'mint', () => captureRenderedScene(page));
  await enter(bob, 'PublicSpeaker');
  const sessionId = await sessionOf(page); const observer = await observe();
  const move = async (key: string, arrived: () => boolean) => {
    await page.locator('#game canvas').focus(); await page.keyboard.down(key);
    try { await expect.poll(arrived, { intervals: [20] }).toBe(true); }
    finally { await page.keyboard.up(key); }
  };
  const transmitting = (target: Page) => target.evaluate(() =>
    ((window as Window & { testVoicePeers?: RTCPeerConnection[] }).testVoicePeers ?? [])
      .some(peer => peer.connectionState !== 'closed' && peer.getSenders().some(sender => sender.track?.kind === 'audio')));
  const muted = (target: Page) => target.locator('audio[data-voice-peer]').evaluateAll(nodes =>
    nodes.length > 0 && nodes.every(node => (node as HTMLAudioElement).muted));
  try {
    await move('s', () => observer.state.players.get(sessionId)!.y >= 450);
    await expect.poll(() => observer.state.players.get(sessionId)?.privateAreaId).toBe('30');
    await expect.poll(() => privateAreaMaskState(page).then(state => state.exists)).toBe(true);
    await expect.poll(() => privateAreaMaskState(page).then(state => state.alpha)).toBe(1);
    await page.locator('#message').fill('房内消息'); await page.locator('#send').click();
    await bob.locator('#message').fill('公共消息'); await bob.locator('#send').click();
    await expect(page.locator('#messages')).toContainText('房内消息');
    await expect(page.locator('#messages')).toContainText('公共消息');
    await expect(bob.locator('#messages')).toContainText('公共消息');
    await expect(bob.locator('#messages')).not.toContainText('房内消息');
    await page.locator('#voice-mic').click(); await bob.locator('#voice-mic').click();
    await expect(page.locator('#voice-status')).toContainText('附近 1 人', { timeout: 10_000 });
    await expect(bob.locator('#voice-status')).toContainText('附近 1 人', { timeout: 10_000 });
    await expect.poll(() => transmitting(page)).toBe(false);
    await expect.poll(() => transmitting(bob)).toBe(true);
    await expect.poll(() => muted(page)).toBe(false);
    await expect.poll(() => muted(bob)).toBe(true);
    await expect.poll(() => page.locator('audio[data-voice-peer]').evaluateAll(nodes => nodes.some(node =>
      (node as HTMLAudioElement).srcObject instanceof MediaStream))).toBe(true);
    await move('w', () => observer.state.players.get(sessionId)!.y < 425);
    await expect.poll(() => observer.state.players.get(sessionId)?.privateAreaId).toBe('');
    await expect.poll(() => privateAreaMaskState(page).then(state => state.alpha)).toBe(0);
    expect((await privateAreaMaskState(page)).exists).toBe(true);
    await expect.poll(() => transmitting(page)).toBe(true);
    await expect.poll(() => muted(bob)).toBe(false);
    await move('s', () => observer.state.players.get(sessionId)!.y >= 450);
    await expect.poll(() => observer.state.players.get(sessionId)?.privateAreaId).toBe('30');
    await expect.poll(() => privateAreaMaskState(page).then(state => state.alpha)).toBe(1);
    await expect.poll(() => transmitting(page)).toBe(false);
    await expect.poll(() => muted(bob)).toBe(true);
    await bob.locator('#sound-toggle').click(); await bob.locator('#sound-toggle').click();
    expect(await muted(bob)).toBe(true);
  } finally { if (observer.connection.isOpen) await observer.leave(); await bob.close(); }
});

type StatusView = { bubble: string; mic: boolean; typing: boolean };

/** Reads the canvas-drawn status (bubble text, mic, typing dots) above one character. */
function statusOf(page: Page, sessionId: string): Promise<StatusView | undefined> {
  return page.evaluate(id => {
    const group = (window as RenderingWindow).sceneUnderTest?.children.getByName(`status:${id}`) as Phaser.GameObjects.Container | null | undefined;
    if (!group) return undefined;
    const shown = (name: string) => group.visible && Boolean((group.getByName(name) as Phaser.GameObjects.Image | null)?.visible);
    const text = group.getByName('bubble-text') as Phaser.GameObjects.Text;
    return { bubble: shown('bubble-text') ? text.text : '', mic: shown('mic'), typing: shown('typing') };
  }, sessionId);
}
function visibleMicCount(page: Page): Promise<number> {
  return page.evaluate(() => ((window as RenderingWindow).sceneUnderTest?.children.list ?? [])
    .filter(child => child.name.startsWith('status:') && (child as Phaser.GameObjects.Container).visible &&
      Boolean(((child as Phaser.GameObjects.Container).getByName('mic') as Phaser.GameObjects.Image | null)?.visible)).length);
}
async function sessionOf(page: Page): Promise<string> {
  const sessionId = await page.locator('#status').getAttribute('data-session-id');
  if (!sessionId) throw new Error('Connected session ID is missing');
  return sessionId;
}

async function captureRenderedScene(page: Page) {
  // Observe the real scene without adding a production debug API.
  await page.evaluate(async scenePath => {
    const loadedPath = performance.getEntriesByType('resource').map(entry => entry.name)
      .find(path => new URL(path).pathname === scenePath) ?? scenePath;
    const { SpaceScene } = await import(loadedPath) as { SpaceScene: typeof import('../src/SpaceScene').SpaceScene };
    const update = SpaceScene.prototype.update;
    SpaceScene.prototype.update = function (this: SpaceScene, time: number, delta: number) {
      update.call(this, time, delta);
      (window as RenderingWindow).sceneUnderTest = this;
    };
  }, '/src/SpaceScene.ts');
}
function privateAreaMaskState(page: Page) {
  return page.evaluate(() => {
    const mask = (window as RenderingWindow).sceneUnderTest?.children.getByName('private-area-mask') as Phaser.GameObjects.Image | undefined;
    return { exists: Boolean(mask), alpha: mask?.visible ? mask.alpha : 0 };
  });
}

test('lobby voice readiness opens the microphone once, enters muted, and shows a mic over the speaking character', async ({ page }) => {
  test.setTimeout(60000);
  await page.addInitScript(() => {
    const typedWindow = window as Window & { voiceCaptureCalls?: number };
    typedWindow.voiceCaptureCalls = 0;
    // A steady tone stands in for speech, so the level meter crosses the speaking threshold.
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => {
      typedWindow.voiceCaptureCalls = (typedWindow.voiceCaptureCalls ?? 0) + 1;
      const context = new AudioContext();
      const destination = context.createMediaStreamDestination();
      const oscillator = context.createOscillator();
      oscillator.connect(destination);
      oscillator.start();
      return destination.stream;
    } });
  });
  const captures = () => page.evaluate(() => (window as Window & { voiceCaptureCalls?: number }).voiceCaptureCalls);
  await signInFresh(page, 'VoicePrejoin');
  await captureRenderedScene(page);
  await expect(page.locator('#lobby-voice')).toBeVisible();
  expect(await captures()).toBe(0);
  await page.locator('#lobby-voice > summary').click();
  await expect(page.locator('#prejoin-mic')).toBeVisible();
  expect(await captures()).toBe(0);
  await page.locator('#prejoin-mic').click();
  await expect(page.locator('#prejoin-mic-options')).toBeVisible();
  await expect(page.locator('#prejoin-status')).toContainText('麦克风正常');
  await expect(page.locator('#prejoin-device option')).not.toHaveCount(0);
  await page.locator('#prejoin-muted').check();
  await expect(page.locator('#lobby-voice-summary')).toHaveText('开麦 · 初始静音');
  await page.locator('#world-list [data-world="main"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
  await expect(page.locator('#voice-status')).toContainText('语音已开启 · 麦克风已关');
  expect(await captures()).toBe(1);

  const ownId = await sessionOf(page);
  const micVisible = () => statusOf(page, ownId).then(status => status?.mic ?? false);
  expect(await micVisible()).toBe(false);
  await page.locator('#voice-mic').click();
  await expect(page.locator('#voice-status')).not.toContainText('麦克风已关');
  await expect.poll(micVisible).toBe(true);
  await page.locator('#voice-mic').click();
  await expect.poll(micVisible).toBe(false);
  await page.locator('#leave').click();
  await expect(page.locator('#voice-status')).toContainText('语音已关闭');
});

test('lobby voice readiness without the microphone enters directly with voice off and returns cleanly on leave', async ({ page }) => {
  await signInFresh(page, 'VoicePrejoinCancel');
  await page.locator('#lobby-voice > summary').click();
  await expect(page.locator('#prejoin-mic')).toHaveAttribute('aria-checked', 'false');
  await expect(page.locator('#prejoin-mic-options')).toBeHidden();
  await expect(page.locator('#lobby-voice-summary')).toHaveText('不开麦进入');
  await page.locator('#world-list [data-world="main"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
  await expect(page.locator('#voice-status')).toContainText('语音已关闭');
  await expect(page.locator('#voice-mic')).toHaveAttribute('aria-pressed', 'false');
  await page.locator('#leave').click();
  await expect(page.locator('#login-screen')).toBeVisible();
});

test('camera zoom defaults to map tiles and settings apply integer zoom', async ({ page }, testInfo) => {
  const seatVisualRequests: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/objects/seat.svg') seatVisualRequests.push(request.url());
  });
  await enter(page, 'E2ERender', 'mint', () => captureRenderedScene(page));
  const sessionId = await sessionOf(page);
  const renderState = () => page.evaluate(id => {
    const scene = (window as RenderingWindow).sceneUnderTest;
    if (!scene) return;
    const sprite = scene.children.getByName(id) as Phaser.GameObjects.Sprite | null;
    if (!sprite) return;
    const zoom = scene.cameras.main.zoom;
    const bounds = sprite.getBounds();
    const frame = sprite.frame;
    const source = sprite.texture.getSourceImage();
    if (!(source instanceof HTMLImageElement || source instanceof HTMLCanvasElement)) return;
    const canvas = document.createElement('canvas');
    canvas.width = frame.cutWidth; canvas.height = frame.cutHeight;
    const context = canvas.getContext('2d')!;
    context.drawImage(source, frame.cutX, frame.cutY, frame.cutWidth, frame.cutHeight,
      0, 0, frame.cutWidth, frame.cutHeight);
    const pixels = context.getImageData(0, 0, frame.cutWidth, frame.cutHeight).data;
    let visibleBottom = 0;
    for (let y = 0; y < frame.cutHeight; y++) for (let x = 0; x < frame.cutWidth; x++) {
      if (pixels[(y * frame.cutWidth + x) * 4 + 3]) visibleBottom = y + 1;
    }
    return {
      zoom, frame: Number(sprite.frame.name),
      objectImages: scene.children.list.filter(child => child.type === 'Image' &&
        !child.name.startsWith('__ySort_') && !child.name.startsWith('__attachment_') && !child.name.startsWith('zone:') &&
        !child.name.startsWith('badge:')).length,
      zoneImages: scene.children.list.filter(child => child.type === 'Image' && child.name.startsWith('zone:')).length,
      targetImages: scene.children.list.filter(child => child.type === 'Image' && (child as Phaser.GameObjects.Image).frame.name === 'world-variant-8').length,
      origin: [sprite.originX, sprite.originY],
      groundAnchor: [sprite.displayOriginX, sprite.displayOriginY],
      worldSize: [sprite.displayWidth, sprite.displayHeight],
      screenSize: [sprite.displayWidth * zoom, sprite.displayHeight * zoom],
      visibleFootOffset: bounds.top + visibleBottom - sprite.y,
      frames: Array.from({ length: 16 }, (_, index) => {
        const frame = sprite.texture.get(index);
        return [frame.cutX, frame.cutY, frame.cutWidth, frame.cutHeight];
      }),
    };
  }, sessionId);
  await expect.poll(async () => (await renderState())?.frame).toBe(0);
  const initial = (await renderState())!;
  const avatar = avatars.mint;
  const cameraZoom = 3;
  expect(initial.zoom).toBe(cameraZoom);
  await openSettingsTab(page, 'display');
  await expect(page.locator('#camera-zoom-auto')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#camera-zoom')).toHaveValue('3');
  await expect(page.locator('#camera-zoom-value')).toHaveText('自动 · 3x');
  // Six original props plus the extra web, mirror and private-room controls. Seats use map art.
  expect(initial.objectImages).toBe(1);
  expect(initial.targetImages).toBe(1);
  expect(initial.zoneImages).toBe(9);
  expect(seatVisualRequests).toEqual([]);
  expect(initial.origin).toEqual([avatar.groundAnchor.x / avatar.frameWidth, avatar.groundAnchor.y / avatar.frameHeight]);
  expect(initial.groundAnchor).toEqual([avatar.groundAnchor.x, avatar.groundAnchor.y]);
  expect(initial.worldSize).toEqual([avatar.frameWidth, avatar.frameHeight]);
  expect(initial.screenSize).toEqual([avatar.frameWidth * cameraZoom, avatar.frameHeight * cameraZoom]);
  // The current idle art's visible feet, rather than its transparent frame edge, meet the ground.
  expect(initial.visibleFootOffset).toBeCloseTo(0);
  expect(initial.frames).toEqual(Array.from({ length: 16 }, (_, index) => [index % 4 * avatar.frameWidth,
    Math.floor(index / 4) * avatar.frameHeight, avatar.frameWidth, avatar.frameHeight]));
  await page.locator('#camera-zoom').fill('5');
  await expect(page.locator('#camera-zoom-auto')).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(async () => (await renderState())?.zoom).toBe(5);
  await expect.poll(async () => (await renderState())?.screenSize).toEqual([avatar.frameWidth * 5, avatar.frameHeight * 5]);
  await page.locator('#camera-zoom-auto').click();
  await expect.poll(async () => (await renderState())?.zoom).toBe(cameraZoom);
  await closeSettings(page);
  await page.locator('#game canvas').focus();
  await page.keyboard.down('d');
  try {
    // Walking right starts on the first step column and cycles the step frames, not the idle one.
    await expect.poll(async () => (await renderState())?.frame, { intervals: [10] }).toBe(9);
    await expect.poll(async () => (await renderState())?.frame, { intervals: [10] }).toBe(10);
  } finally { await page.keyboard.up('d'); }
  await expect.poll(async () => (await renderState())?.frame).toBe(8);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(async () => (await renderState())?.screenSize).toEqual([avatar.frameWidth * cameraZoom, avatar.frameHeight * cameraZoom]);
  await page.screenshot({ path: testInfo.outputPath('character-zoom-mobile.png'), fullPage: true });
  await page.locator('#leave').click();
});

test('map zoom choice persists across visits', async ({ page }) => {
  await enter(page, 'ZoomPreference');
  await openSettingsTab(page, 'display');
  await page.locator('#camera-zoom').fill('6');
  await page.reload();
  await expect(page.locator('#account-status')).toContainText('@');
  await openSettingsTab(page, 'display', 'lobby');
  await expect(page.locator('#camera-zoom')).toHaveValue('6');
  await closeSettings(page);
  await captureRenderedScene(page);
  await joinSavedProfile(page);
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected', { timeout: 7_000 });
  await expect.poll(() => page.evaluate(() => (window as RenderingWindow).sceneUnderTest?.cameras.main.zoom)).toBe(6);
});

test('pagehide releases the current room and bfcache restore allows rejoining', async ({ page }) => {
  await enter(page, 'PagehideRejoin');
  const sessionId = await sessionOf(page);
  const observer = await observe();
  try {
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await expect(page.locator('#game canvas')).toHaveCount(0);
    await expect.poll(() => observer.state.players.has(sessionId)).toBe(false);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expect(page.locator('#login-screen')).toBeVisible();
    await joinSavedProfile(page);
    const rejoinedSessionId = await sessionOf(page);
    expect(rejoinedSessionId).not.toBe(sessionId);
    await expect.poll(() => observer.state.players.has(rejoinedSessionId)).toBe(true);
  } finally { if (observer.connection.isOpen) await observer.leave(); }
});

test('a room that resolves after pagehide is released instead of replacing the restored page', async ({ page }) => {
  await signInFresh(page, 'PendingJoinPagehide');
  let releaseMatchmake!: () => void;
  let signalMatchmake!: () => void;
  let signalSocketClose!: () => void;
  const held = new Promise<void>(resolve => { releaseMatchmake = resolve; });
  const requested = new Promise<void>(resolve => { signalMatchmake = resolve; });
  const socketClosed = new Promise<void>(resolve => { signalSocketClose = resolve; });
  const matchmakeRoute = '**/matchmake/joinOrCreate/space';
  page.on('websocket', socket => { socket.on('close', signalSocketClose); });
  await page.route(matchmakeRoute, async route => {
    signalMatchmake();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  try {
    await page.locator('#world-list [data-world="main"]').click();
    await requested;
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await expect(page.locator('#login-screen')).toBeVisible();
    releaseMatchmake();
    await socketClosed;
    await expect(page.locator('#game canvas')).toHaveCount(0);
    await expect(page.locator('#login-screen')).toBeVisible();
    await joinSavedProfile(page);
    await page.unroute(matchmakeRoute);
  } finally {
    releaseMatchmake();
    if (!page.isClosed()) await page.unroute(matchmakeRoute);
  }
});

test('pagehide during SDK reconnection retires pending attempts before a fresh join', async ({ page }) => {
  test.setTimeout(30_000);
  await enter(page, 'PageRestore', 'mint', () => captureRenderedScene(page));
  await expect.poll(() => page.evaluate(() => Boolean((window as RenderingWindow).sceneUnderTest))).toBe(true);
  const previous = await sessionOf(page); const observer = await observe();
  try {
    await page.evaluate(() => {
      const currentRoom = (window as RenderingWindow).sceneUnderTest!['room'];
      currentRoom.reconnection.minDelay = currentRoom.reconnection.maxDelay = 500;
      currentRoom.connection.close(4010, 'Navigation during reconnection');
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await expect(page.locator('#login-screen')).toBeVisible();
    await expect(page.locator('#connection-notice')).toBeHidden();
    await expect.poll(() => observer.state.players.has(previous), { timeout: 10_000 }).toBe(false);
    await joinSavedProfile(page);
    expect(await sessionOf(page)).not.toBe(previous);
    await page.waitForTimeout(600);
    await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
  } finally { if (observer.connection.isOpen) await observer.leave(); }
});

test('closing the queue dialog cancels its ticket and returns to Space selection', async ({ page }) => {
  await signInFresh(page, 'QueueCancel');
  const ticket = '11111111-1111-4111-8111-111111111111';
  let cancelled = 0;
  let matchmade = false;
  await page.route('**/api/space-queue', route => route.fulfill({ json: { ticket, ahead: 2, ready: false } }));
  await page.route(`**/api/space-queue/main/${ticket}`, route => {
    if (route.request().method() === 'DELETE') { cancelled++; return route.fulfill({ status: 204 }); }
    return route.fulfill({ json: { ticket, ahead: 2, ready: false } });
  });
  await page.route('**/matchmake/joinOrCreate/space', route => { matchmade = true; return route.continue(); });
  await page.locator('#world-list [data-world="main"]').click();
  await expect(page.locator('#space-queue-panel')).toBeVisible();
  await expect(page.locator('#space-queue-panel')).toHaveAttribute('open', '');
  await expect(page.locator('#space-queue-status')).toHaveText('前面还有 2 人');
  await page.locator('#space-queue-cancel').click();
  await expect(page.locator('#space-queue-panel')).toBeHidden();
  await expect(page.locator('#login-screen')).toBeVisible();
  await expect(page.locator('#world-list')).toBeVisible();
  await expect.poll(() => cancelled).toBe(1);
  await page.locator('#world-list [data-world="main"]').click();
  await expect(page.locator('#space-queue-panel')).toHaveAttribute('open', '');
  await page.keyboard.press('Escape');
  await expect(page.locator('#login-screen')).toBeVisible();
  await expect.poll(() => cancelled).toBe(2);
  expect(matchmade).toBe(false);
});

test('canceling a queue during manual reconnect clears the disconnected overlay and returns to Space selection', async ({ page }) => {
  await enter(page, 'RetryQueueCancel', 'mint', () => captureRenderedScene(page));
  await expect.poll(() => page.evaluate(() => Boolean((window as RenderingWindow).sceneUnderTest))).toBe(true);
  await page.evaluate(() => (window as RenderingWindow).sceneUnderTest!['room'].connection.close(4001, 'Server shutdown'));
  await expect(page.locator('#connection-notice')).toBeVisible();
  const ticket = '22222222-2222-4222-8222-222222222222';
  let cancelled = false;
  await page.route('**/api/space-queue', route => route.fulfill({ json: { ticket, ahead: 1, ready: false } }));
  await page.route(`**/api/space-queue/main/${ticket}`, route => {
    if (route.request().method() === 'DELETE') { cancelled = true; return route.fulfill({ status: 204 }); }
    return route.fulfill({ json: { ticket, ahead: 1, ready: false } });
  });
  await page.locator('#reconnect').click();
  await expect(page.locator('#space-queue-panel')).toBeVisible();
  await page.locator('#space-queue-cancel').click();
  await expect(page.locator('#login-screen')).toBeVisible();
  await expect(page.locator('#connection-notice')).toBeHidden();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'disconnected');
  await expect.poll(() => cancelled).toBe(true);
});

test('chat alerts cover hidden tabs and unfocused windows but skip focused windows and own messages', async ({ page, browser }) => {
  await page.addInitScript(() => {
    const state = { hidden: false, focused: true, requests: 0, sounds: 0, messages: [] as string[] };
    Object.defineProperty(window, '__chatAlertTest', { value: state });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => state.hidden });
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => state.focused });
    Object.defineProperty(window, 'Notification', { configurable: true, value: class {
      static permission = 'default';
      static requestPermission() { state.requests++; this.permission = 'granted'; return Promise.resolve('granted'); }
      constructor(_title: string, options?: { body?: string }) { state.messages.push(options?.body ?? ''); }
    } });
  });
  await enter(page, 'AlertReceiver');
  await page.evaluate(() => {
    const state = (window as unknown as { __chatAlertTest: { sounds: number } }).__chatAlertTest;
    const originalCreateOscillator = AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator = function (this: AudioContext) {
      const osc = originalCreateOscillator.call(this);
      const originalStart = osc.start.bind(osc);
      osc.start = (when?: number) => {
        if (Math.abs(osc.frequency.value - 880) < 1) state.sounds++;
        originalStart(when);
      };
      return osc;
    };
  });
  const sender = await browser.newPage();
  try {
    await enter(sender, 'AlertSender');
    await openSettingsTab(page, 'alerts');
    await page.locator('#chat-notification-switch').click();
    await expect(page.locator('#chat-notification-switch')).toHaveAttribute('aria-checked', 'true');
    await page.locator('#chat-sound-alert-switch').click();
    await expect(page.locator('#chat-sound-alert-switch')).toHaveAttribute('aria-checked', 'true');
    await closeSettings(page);
    await page.evaluate(() => { (window as unknown as { __chatAlertTest: { hidden: boolean } }).__chatAlertTest.hidden = true; });
    await sender.locator('#message').fill('后台新消息');
    await sender.locator('#send').click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __chatAlertTest: { messages: string[] } }).__chatAlertTest.messages)).toEqual(['后台新消息']);
    await expect.poll(() => page.evaluate(() => (window as unknown as { __chatAlertTest: { sounds: number } }).__chatAlertTest.sounds)).toBe(1);
    await page.locator('#message').fill('自己的消息');
    await page.locator('#send').click();
    await expect(page.locator('#messages')).toContainText('自己的消息');
    await page.evaluate(() => {
      const state = (window as unknown as { __chatAlertTest: { hidden: boolean; focused: boolean } }).__chatAlertTest;
      state.hidden = false; state.focused = false;
    });
    await sender.waitForTimeout(550);
    await sender.locator('#message').fill('失焦新消息');
    await sender.locator('#send').click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __chatAlertTest: { messages: string[] } }).__chatAlertTest.messages)).toEqual(['后台新消息', '失焦新消息']);
    await expect.poll(() => page.evaluate(() => (window as unknown as { __chatAlertTest: { sounds: number } }).__chatAlertTest.sounds)).toBe(2);
    await page.evaluate(() => { (window as unknown as { __chatAlertTest: { focused: boolean } }).__chatAlertTest.focused = true; });
    await sender.waitForTimeout(550);
    await sender.locator('#message').fill('前台新消息');
    await sender.locator('#send').click();
    await expect(page.locator('#messages')).toContainText('前台新消息');
    expect(await page.evaluate(() => (window as unknown as { __chatAlertTest: { requests: number; sounds: number; messages: string[] } }).__chatAlertTest)).toMatchObject({ requests: 1, sounds: 2, messages: ['后台新消息', '失焦新消息'] });
  } finally { await sender.close(); }
});

test('in-place static and animated sit use distinct action columns and movement cancels them', async ({ page }) => {
  // Synthetic test pixels exercise all eight rows while the supplied artwork is walk-only.
  const sheet = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 64; canvas.height = 192;
    const context = canvas.getContext('2d')!;
    for (let row = 0; row < 8; row++) for (let column = 0; column < 4; column++) {
      context.fillStyle = `hsl(${row * 40 + column * 10}, 70%, 65%)`;
      context.fillRect(column * 16 + 2, row * 24 + 1, 12, 22);
    }
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.route('**/characters/body/walk.png', route => route.fulfill({
    contentType: 'image/png', body: Buffer.from(sheet, 'base64'),
  }));
  await enter(page, 'E2EActions', 'mint', () => captureRenderedScene(page));
  const sessionId = await sessionOf(page);
  const observer = await observe();
  const player = () => observer.state.players.get(sessionId)!;
  const frame = () => page.evaluate(id => {
    const scene = (window as RenderingWindow).sceneUnderTest;
    const sprite = scene?.children.getByName(id) as Phaser.GameObjects.Sprite | undefined;
    return sprite && Number(sprite.frame.name);
  }, sessionId);
  try {
    await expect.poll(() => player()?.name).toBe('E2EActions');
    const position = { x: player().x, y: player().y };
    await page.locator('#facing-controls [data-facing="up"]').click();
    await expect.poll(() => player().facing).toBe('up');
    expect({ x: player().x, y: player().y }).toEqual(position);
    await page.locator('#facing-controls [data-facing="down"]').click();
    await expect.poll(() => player().facing).toBe('down');
    expect({ x: player().x, y: player().y }).toEqual(position);
    await page.locator('#action-list [data-action="sit"][data-animated="false"]').click();
    await expect.poll(() => player().action).toBe('sit');
    expect(player().actionAnimated).toBe(false);
    expect(player().actionTargetId).toBe('');
    expect(player().motion).toBe('idle');
    expect({ x: player().x, y: player().y }).toEqual(position);
    await expect.poll(frame).toBe(16);
    await page.waitForTimeout(550); // A static pose stays fixed beyond a full animation cycle and the request cooldown.
    expect(await frame()).toBe(16);
    await page.locator('#action-list [data-action="sit"][data-animated="true"]').click();
    await expect.poll(() => player().actionAnimated).toBe(true);
    await expect.poll(frame, { intervals: [10] }).toBe(17);
    const frames = new Set<number>();
    await expect.poll(async () => {
      const value = await frame();
      if (value !== undefined) frames.add(value);
      return frames.has(17) && frames.has(18) && frames.has(19);
    }, { intervals: [10] }).toBe(true);
    expect([...frames].every(value => value >= 17 && value <= 19)).toBe(true);
    expect({ x: player().x, y: player().y }).toEqual(position);
    await page.locator('#game canvas').focus();
    await page.keyboard.down('d');
    try {
      await expect.poll(() => player().action).toBe('none');
      expect(player().actionAnimated).toBe(false);
      expect(player().actionTargetId).toBe('');
      await expect.poll(() => player().motion).toBe('walk');
    } finally { await page.keyboard.up('d'); }
    await expect.poll(() => player().motion).toBe('idle');
    await expect.poll(frame).toBe(8);
    await page.locator('#leave').click();
  } finally { if (observer.connection.isOpen) await observer.leave(); }
});

test('in-place walk and jump actions preserve ground position, animate locally, and movement cancels them', async ({ page }) => {
  test.setTimeout(30000);
  await enter(page, 'E2EInPlaceActions', 'mint', () => captureRenderedScene(page));
  const sessionId = await sessionOf(page);
  const observer = await observe();
  const player = () => observer.state.players.get(sessionId)!;
  const renderedState = () => page.evaluate(id => {
    const scene = (window as RenderingWindow).sceneUnderTest;
    const sprite = scene?.children.getByName(id) as Phaser.GameObjects.Sprite | undefined;
    const camera = scene?.cameras.main;
    return sprite && camera ? { spriteX: sprite.x, spriteY: sprite.y, frame: Number(sprite.frame.name), scrollX: camera.scrollX, scrollY: camera.scrollY } : undefined;
  }, sessionId);
  try {
    await expect.poll(() => player()?.name).toBe('E2EInPlaceActions');
    const groundPosition = { x: player().x, y: player().y };

    await page.locator('#action-list button[data-action="walk"]').click();
    await expect.poll(() => player().action).toBe('walk');
    const walkFrames = new Set<number>();
    const walkCameraPositions = new Set<string>();
    for (let sample = 0; sample < 9; sample++) {
      const state = await renderedState();
      if (state) {
        walkFrames.add(state.frame);
        walkCameraPositions.add(`${state.scrollX},${state.scrollY}`);
      }
      await page.waitForTimeout(70);
    }
    expect(walkFrames.size).toBeGreaterThan(1);
    expect(walkCameraPositions.size).toBe(1);
    expect({ x: player().x, y: player().y }).toEqual(groundPosition);

    await page.locator('#game canvas').focus();
    await page.keyboard.down('d');
    try {
      await expect.poll(() => player().action).toBe('none');
      await expect.poll(() => player().x).toBeGreaterThan(groundPosition.x);
      await expect.poll(() => player().motion).toBe('walk');
    } finally { await page.keyboard.up('d'); }
    await expect.poll(() => player().motion).toBe('idle');

    let priorCamera: { scrollX: number; scrollY: number } | undefined;
    let settledSamples = 0;
    await expect.poll(async () => {
      const state = await renderedState();
      const aligned = state && Math.abs(state.spriteX - player().x) < 0.05 && Math.abs(state.spriteY - player().y) < 0.05;
      const cameraSettled = state && priorCamera && Math.abs(state.scrollX - priorCamera.scrollX) < 0.1 && Math.abs(state.scrollY - priorCamera.scrollY) < 0.1;
      settledSamples = aligned && cameraSettled ? settledSamples + 1 : 0;
      if (state) priorCamera = { scrollX: state.scrollX, scrollY: state.scrollY };
      return settledSamples >= 2;
    }, { intervals: [50], timeout: 5000 }).toBe(true);

    const jumpGroundPosition = { x: player().x, y: player().y };
    await page.locator('#action-list button[data-action="jump"]').click();
    await expect.poll(() => player().action).toBe('jump');
    const jumpYPositions = new Set<number>();
    const jumpCameraPositions = new Set<string>();
    let initialRender: NonNullable<Awaited<ReturnType<typeof renderedState>>> | undefined;
    for (let sample = 0; sample < 9; sample++) {
      const state = await renderedState();
      if (state) {
        initialRender ??= state;
        jumpYPositions.add(state.spriteY);
        jumpCameraPositions.add(`${state.scrollX},${state.scrollY}`);
      }
      await page.waitForTimeout(70);
    }
    expect(Math.max(...jumpYPositions) - Math.min(...jumpYPositions)).toBeGreaterThan(10);
    expect(jumpCameraPositions.size).toBe(1);
    expect({ x: player().x, y: player().y }).toEqual(jumpGroundPosition);
    expect((await renderedState())?.scrollX).toBe(initialRender?.scrollX);
    expect((await renderedState())?.scrollY).toBe(initialRender?.scrollY);

    await page.locator('#game canvas').focus();
    await page.keyboard.down('d');
    try {
      await expect.poll(() => player().action).toBe('none');
      await expect.poll(() => player().x).toBeGreaterThan(jumpGroundPosition.x);
      await expect.poll(() => player().motion).toBe('walk');
    } finally { await page.keyboard.up('d'); }
    await expect.poll(() => player().motion).toBe('idle');
  } finally { if (observer.connection.isOpen) await observer.leave(); }
});

async function openAvatarScreen(page: Page) {
  if (await page.locator('#login-screen').isVisible()) {
    await page.locator('#open-wardrobe').click();
  }
  await expect(page.locator('#avatar-screen')).toBeVisible();
}

async function joinSavedProfile(page: Page) {
  await page.locator('#world-list [data-world="main"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
  await expect(page.locator('#game canvas')).toBeVisible();
}
const caption = (page: Page, label: string | RegExp) => page.locator('#world-caption').filter({
  has: page.getByText(label, { exact: true }),
});
const webCaption = (page: Page) => caption(page, /^(网页工具|白板|画板|放映|文档)$/);

async function clickWorldPoint(page: Page, x: number, y: number) {
  const point = await page.evaluate(({ x, y }) => {
    const scene = (window as RenderingWindow).sceneUnderTest!;
    const camera = scene.cameras.main;
    const canvas = scene.getCanvas()!.getBoundingClientRect();
    const point = camera.getViewMatrix().transformPoint(x, y);
    return { x: canvas.left + point.x * canvas.width / camera.width, y: canvas.top + point.y * canvas.height / camera.height };
  }, { x, y });
  await page.mouse.click(point.x, point.y);
}

async function detachBubble(page: Page, panelId: string) {
  const bubble = page.locator(`#${panelId}`);
  const header = (await bubble.locator('header').boundingBox())!;
  await page.mouse.move(header.x + 12, header.y + header.height / 2);
  await page.mouse.down();
  await page.mouse.move(header.x + 24, header.y + header.height / 2);
  await page.mouse.up();
  await expect(bubble).toHaveAttribute('data-detached', 'true');
}

async function observe(spaceId = 'main'): Promise<Room<SpaceProtocol>> {
  const endpoint = test.info().project.use.baseURL!;
  const username = nextUsername();
  const response = await fetch(endpoint + '/api/register', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: endpoint },
    body: JSON.stringify({ username, password: E2E_PASSWORD, displayName: 'E2EObserver' }) });
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const room = await new Client(endpoint, { headers: { Cookie: cookie } }).joinOrCreate<SpaceProtocol>('space',
    { name: 'E2EObserver', avatar: 'mint', appearance: DEFAULT_APPEARANCE, spaceId });
  room.onMessage('chat', () => {});
  if (!room.state?.players) await new Promise<void>(resolve => room.onStateChange.once(() => resolve()));
  return room;
}

async function walkTo(page: Page, observer: Room<SpaceProtocol>, name: string, kind: 'board' | 'timer') {
  const zoneId = kind === 'board' ? 'message-wall' : 'focus-corner';
  const direction = kind === 'board' ? 'd' : 'a';
  const sessionId = await sessionOf(page);
  await expect.poll(() => observer.state.players.get(sessionId)?.name).toBe(name);
  await page.bringToFront();
  await page.locator('#game canvas').scrollIntoViewIfNeeded();
  await page.locator('#game canvas').focus();
  await page.keyboard.down(direction);
  try {
    // The default polling backoff can span the whole zone before keyup.
    await expect.poll(() => observer.state.players.get(sessionId)?.zoneId, { intervals: [20] }).toBe(zoneId);
  } finally { await page.keyboard.up(direction); }
  await expect(page.locator(`#${kind}-panel`)).toBeHidden();
  const entry = caption(page, kind === 'board' ? '留言板' : '计时器');
  await expect(entry).toBeVisible();
  await entry.click();
  await expect(page.locator(`#${kind}-panel`)).toBeVisible();
}

const toolCases = [
  { resourceId: 'shared-canvas', x: 560 },
  { resourceId: 'shared-drawing', x: 144 },
  { resourceId: 'lounge-screen', x: 144 },
  { resourceId: 'shared-document', x: 560 },
] as const;
const toolDirectory: WebTool[] = toolCases.map(({ resourceId }) => ({
  resourceId, url: `https://tools.example/resources/${resourceId}`,
}));

async function walkToTool(page: Page, observer: Room<SpaceProtocol>, target: typeof toolCases[number]) {
  const sessionId = await sessionOf(page);
  await expect.poll(() => observer.state.players.has(sessionId)).toBe(true);
  await expect(page.locator('#map-indicators')).toBeHidden();
  await page.bringToFront();
  await page.locator('#game canvas').scrollIntoViewIfNeeded();
  await page.locator('#game canvas').focus();
  const direction = target.x > 352 ? 'd' : 'a';
  await page.keyboard.down(direction);
  try {
    await expect.poll(() => Math.abs(observer.state.players.get(sessionId)!.x - target.x), { intervals: [50] }).toBeLessThan(20);
  } finally { await page.keyboard.up(direction); }
  await page.keyboard.down('w');
  try {
    await expect.poll(() => observer.state.players.get(sessionId)?.zoneId).toBe(target.resourceId);
  } finally { await page.keyboard.up('w'); }
  await expect(webCaption(page)).toBeVisible();
}

test('external web plugin entry renders an anchored link card and opens an isolated tab', async ({ page, context }) => {
  test.setTimeout(30000);
  const target = toolCases[3];
  const url = `https://tools.example/resources/${target.resourceId}`;
  await context.route('https://tools.example/**', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><title>Web tool fixture</title><p>Tool page</p>',
  }));
  await enter(page, 'E2ETool');
  const observer = await observe();
  try {
    await walkToTool(page, observer, target);
    await webCaption(page).click();
    const modal = page.locator('#plugin-panel-web');
    await expect(modal).toBeVisible();
    await expect(modal).toHaveAttribute('data-placement', /^(above|below)$/);
    await expect(modal).toContainText('tools.example');
    await expect(modal).toContainText(url);
    await expect(modal).toContainText('将在新标签页打开外部网站');
    const openLink = modal.getByRole('link', { name: '在新标签页打开', exact: true });
    await expect(openLink).toHaveAttribute('href', url);
    await expect(openLink).toHaveAttribute('target', '_blank');
    await expect(openLink).toHaveAttribute('rel', 'noopener noreferrer');
    const popupReady = page.waitForEvent('popup');
    await openLink.click();
    const popup = await popupReady;
    await popup.waitForLoadState('domcontentloaded');
    await expect(popup).toHaveURL(url);
    expect(await popup.evaluate(() => window.opener === null)).toBe(true);
    expect(await popup.evaluate(() => document.referrer)).toBe('');
    await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
    await popup.close();
    await page.bringToFront();
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();
    await page.locator('#game canvas').focus();
    await page.keyboard.down('a');
    try { await expect(webCaption(page)).toBeHidden(); }
    finally { await page.keyboard.up('a'); }
  } finally { if (observer.connection.isOpen) await observer.leave(); }
});

test('unconfigured web plugin resource shows a cozy notice and keeps the space usable', async ({ page }) => {
  await enter(page, 'E2EToolFallback');
  const observer = await observe();
  try {
    await walkToTool(page, observer, toolCases[2]);
    await webCaption(page).click();
    const modal = page.locator('#plugin-panel-web');
    await expect(modal).toBeVisible();
    await expect(modal).toContainText('这里还没有绑定网页');
    await expect(modal).toContainText('需要房主先配置链接');
    await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();
    await expect(webCaption(page)).toBeVisible();
    await page.locator('#leave').click();
    await expect(webCaption(page)).toBeHidden();
  } finally { if (observer.connection.isOpen) await observer.leave(); }
});

test('map board panel publishes safe text, synchronizes browsers and keeps notes after rejoining', async ({ page, browser }, testInfo) => {
  test.setTimeout(30000);
  const bob = await browser.newPage();
  await enter(page, 'E2EBoardAlice');
  await enter(bob, 'E2EBoardBob');
  const observer = await observe();
  const note = `<b>留言 ${Date.now()}</b>`;
  try {
    await walkTo(page, observer, 'E2EBoardAlice', 'board');
    await page.locator('#board-text').fill(note);
    await page.locator('#board-post').click();
    await expect(page.locator('#board-panel .interaction-surface-status')).toContainText('留言已发布');
    await expect(page.locator('#board-notes')).toContainText(note);
    await expect(page.locator('#board-notes b')).toHaveCount(0);
    await walkTo(bob, observer, 'E2EBoardBob', 'board');
    await expect(bob.locator('#board-notes')).toContainText(note);
    const bobsNote = bob.locator('#board-notes li').filter({ hasText: note });
    await expect(bobsNote.getByRole('button')).toHaveCount(0);
    const desktop = page.viewportSize()!;
    await page.bringToFront();
    await detachBubble(page, 'board-panel');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('board-mobile.png'), fullPage: true });
    await page.setViewportSize(desktop);
    await page.locator('#board-notes li').filter({ hasText: note }).getByRole('button').click();
    await expect(bob.locator('#board-notes')).not.toContainText(note);
    await page.waitForTimeout(550); // Respect the server mutation cooldown.
    await page.locator('#board-text').fill(note);
    await page.locator('#board-post').click();
    await expect(page.locator('#board-panel .interaction-surface-status')).toContainText('留言已发布');
    await page.locator('#board-panel .interaction-surface-close').click();
    await expect(page.locator('#board-panel')).toBeHidden();
    await page.locator('#leave').click();
    await expect(page.locator('#board-panel')).toBeHidden();
    await joinSavedProfile(page);
    await walkTo(page, observer, 'E2EBoardAlice', 'board');
    const retained = page.locator('#board-notes li').filter({ hasText: note });
    await expect(retained).toBeVisible();
    await expect(retained.getByRole('button')).toHaveCount(1);
    await page.reload();
    await expect(page.locator('#account-status')).toContainText('@');
    await expect(page.locator('#name')).toHaveValue('E2EBoardAlice');
    await joinSavedProfile(page);
    await walkTo(page, observer, 'E2EBoardAlice', 'board');
    await page.locator('#board-notes li').filter({ hasText: note }).getByRole('button').click();
    await expect(bob.locator('#board-notes')).not.toContainText(note);
  } finally { if (observer.connection.isOpen) await observer.leave(); await bob.close(); }
});

test('board caption follows a quick zone exit and re-entry', async ({ page }) => {
  test.setTimeout(30000);
  await enter(page, 'E2ECaptionCycle');
  const observer = await observe();
  const sessionId = await sessionOf(page);
  const entry = caption(page, '留言板');
  const walk = async (key: string, zoneId: string) => {
    await page.keyboard.down(key);
    try { await expect.poll(() => observer.state.players.get(sessionId)?.zoneId, { intervals: [10] }).toBe(zoneId); }
    finally { await page.keyboard.up(key); }
  };
  try {
    await expect.poll(() => observer.state.players.has(sessionId)).toBe(true);
    await page.locator('#game canvas').focus();
    await walk('d', 'message-wall');
    await expect(entry).toBeVisible();
    await walk('a', '');
    await expect(entry).toBeHidden();
    await walk('d', 'message-wall');
    await expect(entry).toBeVisible();
    await walk('a', '');
    await expect(entry).toBeHidden();
    await page.locator('#leave').click();
    await expect(page.locator('#game canvas')).toHaveCount(0);
    await expect(page.locator('#world-caption')).toBeHidden();
  } finally { if (observer.connection.isOpen) await observer.leave(); }
});

test('shared timer supports pomodoro, countdown, stopwatch, HUD pinning and narrow viewport', async ({ page, browser }, testInfo) => {
  test.setTimeout(30000);
  const bob = await browser.newPage();
  await enter(page, 'E2ETimerAlice');
  const observer = await observe();
  try {
    await walkTo(page, observer, 'E2ETimerAlice', 'timer');
    await expect(page.locator('#timer-mode-pomodoro')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#timer-phase-focus')).toContainText('专注 · 25 分钟');
    await expect(page.locator('#timer-phase-break')).toContainText('休息 · 5 分钟');
    await page.locator('#timer-phase-break').click();
    await page.locator('#timer-label-input').fill('茶歇');
    await page.locator('#timer-primary').click();
    await expect(page.locator('#timer-status')).toHaveText('番茄钟 · 休息 · 进行中');
    await expect(page.locator('#timer-name-display')).toHaveText('茶歇');
    await expect(page.locator('#timer-initiator')).toContainText('E2ETimerAlice');
    await expect(page.locator('#timer-time')).toHaveText(/0[45]:\d{2}/);
    await expect(page.locator('#timer-primary')).toHaveText('暂停');
    await page.locator('#timer-pin-btn').click();
    await expect(page.locator('#timer-pinned-hud')).toBeVisible();
    await expect(page.locator('#timer-pinned-hud')).toContainText('茶歇');

    await enter(bob, 'E2ETimerBob');
    await walkTo(bob, observer, 'E2ETimerBob', 'timer');
    await expect(bob.locator('#timer-status')).toHaveText('番茄钟 · 休息 · 进行中');
    await expect(bob.locator('#timer-name-display')).toHaveText('茶歇');
    await bob.locator('#timer-primary').click();
    await expect(page.locator('#timer-status')).toHaveText('番茄钟 · 休息 · 已暂停');
    const paused = await bob.locator('#timer-time').textContent();
    await bob.waitForTimeout(600);
    await expect(bob.locator('#timer-time')).toHaveText(paused!);
    await expect(bob.locator('#timer-primary')).toHaveText('继续');
    await bob.locator('#timer-primary').click();
    await expect(page.locator('#timer-status')).toHaveText('番茄钟 · 休息 · 进行中');
    await bob.waitForTimeout(550);

    // Active timer reset requires two-step confirmation.
    await bob.locator('#timer-reset').click();
    await expect(bob.locator('#timer-reset-confirm')).toBeVisible();
    await bob.locator('#timer-reset-cancel').click();
    await expect(bob.locator('#timer-status')).toHaveText('番茄钟 · 休息 · 进行中');
    await bob.locator('#timer-reset').click();
    await bob.locator('#timer-reset-confirm').click();
    await expect(page.locator('#timer-status')).toHaveText('番茄钟 · 专注 · 准备开始');
    await expect(bob.locator('#timer-time')).toHaveText('25:00');

    // Switch to custom countdown and verify narrow mobile viewport.
    await bob.locator('#timer-mode-countdown').click();
    await bob.locator('#timer-preset-custom').click();
    await bob.locator('#timer-custom-minutes').fill('2');
    await bob.locator('#timer-custom-seconds').fill('30');
    await expect(bob.locator('#timer-time')).toHaveText('02:30');
    await detachBubble(bob, 'timer-panel');
    await bob.setViewportSize({ width: 375, height: 667 });
    await expect.poll(() => bob.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await bob.screenshot({ path: testInfo.outputPath('timer-mobile.png'), fullPage: true });
  } finally { if (observer.connection.isOpen) await observer.leave(); await bob.close(); }
});

test('mobile seat activation renders the character and releases occupancy when walking', async ({ page }, testInfo) => {
  test.setTimeout(30000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  const spriteResponse = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/characters/body/walk.png' && response.ok();
  });
  await enter(page, 'E2ESeat');
  await spriteResponse;
  const observer = await observe();
  const button = page.locator('#action-list [data-action="sit"][data-animated="false"]');
  const canvas = page.locator('#game canvas');
  const sessionId = await sessionOf(page);
  const player = () => observer.state.players.get(sessionId)!;
  const seat = () => observer.state.worldObjects.get(player().mapId)?.objects.get('lobby-seat-1');
  const vertical = async (key: string, arrived: () => boolean) => {
    await canvas.focus(); await page.keyboard.down(key);
    try { await expect.poll(arrived, { intervals: [10] }).toBe(true); }
    finally { await page.keyboard.up(key); }
    await expect.poll(() => player().motion).toBe('idle');
  };
  const faceSeat = async () => {
    await vertical('s', () => player().y >= 408);
    await vertical('w', () => player().y < 400);
    await expect(button).toHaveText('坐下');
  };
  try {
    await expect.poll(() => player()?.name).toBe('E2ESeat');
    await expect(button).toBeEnabled();
    await expect(page.locator('#action-list [data-key="E"]')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await canvas.scrollIntoViewIfNeeded();
    await canvas.focus();
    // Pressing E with no highlighted target must not sit on the floor.
    await expect(page.locator('#world-caption')).toBeHidden();
    await page.keyboard.press('e');
    await page.waitForTimeout(200);
    expect(player().action).toBe('none');
    await page.keyboard.down('d');
    try {
      await expect.poll(async () => {
        const value = player();
        return await button.isEnabled() && Math.floor(value.x / 16) === 25 && Math.floor(value.y / 16) === 24;
      }, { intervals: [10], timeout: 5000 }).toBe(true);
    } finally { await page.keyboard.up('d'); }
    await vertical('s', () => player().y >= 392);
    await expect(button).toHaveText('坐下');
    const before = { x: player().x, y: player().y, facing: player().facing };
    await button.click();
    await expect(page.locator('#object-feedback')).toContainText('已原地坐下');
    expect({ x: player().x, y: player().y, facing: player().facing }).toEqual(before);
    await expect.poll(() => player().action).toBe('sit'); expect(player().actionTargetId).toBe('');
    expect(seat()?.occupiedBy).toBe('');
    await page.waitForTimeout(550);
    await faceSeat();
    await button.click();
    await expect.poll(() => player().action).toBe('sit');
    await expect.poll(() => player().x).toBe(408);
    await expect.poll(() => player().y).toBe(392);
    expect(player().facing).toBe('up');
    expect(player().motion).toBe('idle');
    expect(player().actionTargetId).toBe('lobby-seat-1');
    expect(player().actionAnimated).toBe(false);
    expect(seat()?.variant).toBe('occupied');
    expect(seat()?.occupiedBy).toBe(sessionId);
    await expect(button).toBeDisabled();
    await page.screenshot({ path: testInfo.outputPath('seat-character-mobile.png'), fullPage: true });

    await page.waitForTimeout(550); // Respect the server interaction cooldown before activating again.
    await canvas.focus();
    await page.keyboard.down('d');
    try {
      await expect.poll(() => player().x, { intervals: [10] }).toBeGreaterThanOrEqual(424);
      await expect.poll(() => player().action).toBe('none');
      expect(player().actionTargetId).toBe('');
      expect(player().actionAnimated).toBe(false);
      expect(seat()?.variant).toBe('empty');
      expect(seat()?.occupiedBy).toBe('');
      await expect.poll(() => player().motion, { intervals: [10] }).toBe('walk');
    } finally { await page.keyboard.up('d'); }
    await expect.poll(() => player().motion, { intervals: [10] }).toBe('idle');
    expect(player().facing).toBe('right');

    await canvas.focus();
    await page.keyboard.down('a');
    try {
      await expect.poll(() => {
        const value = player();
        return Math.floor(value.x / 16) === 25 && Math.floor(value.y / 16) === 24;
      }, { intervals: [10] }).toBe(true);
    } finally { await page.keyboard.up('a'); }
    await expect.poll(() => player().motion, { intervals: [10] }).toBe('idle');
    await faceSeat();
    await canvas.focus();
    await page.keyboard.down('e');
    try { await expect.poll(() => player().action).toBe('sit'); }
    finally { await page.keyboard.up('e'); }
    expect(player().x).toBe(408);
    expect(player().y).toBe(392);
    expect(player().facing).toBe('up');
    expect(seat()?.variant).toBe('occupied');
    expect(seat()?.occupiedBy).toBe(sessionId);
    expect(errors).toEqual([]);

    await page.locator('#leave').click();
    await expect(page.locator('#status')).toContainText('已离开');
    await expect(canvas).toHaveCount(0);
    await expect(button).toBeDisabled();
  } finally {
    if (observer.connection.isOpen) await observer.leave();
  }
});

test('two browser guests render their avatars and exchange plain-text chat through the Vite proxy', async ({ page, browser }) => {
  test.setTimeout(120000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const bob = await browser.newPage();
  bob.on('pageerror', error => errors.push(error.message));
  await enter(page, 'E2EAlice', 'amber', () => captureRenderedScene(page));
  await enter(bob, 'E2EBob', 'violet', () => captureRenderedScene(bob));
  const observer = await observe();
  try {
    await expect.poll(() => [...observer.state.players.values()].some(player => player.name === 'E2EAlice' &&
      JSON.parse(player.appearance).hair.assetId === 'hair2')).toBe(true);
    await expect.poll(() => [...observer.state.players.values()].some(player => player.name === 'E2EBob' &&
      JSON.parse(player.appearance).top.assetId === 'shirt')).toBe(true);
    // Typing shows three dots over Alice for Bob, and sending clears them.
    const aliceId = await sessionOf(page);
    const bobId = await sessionOf(bob);
    const aliceTyping = () => statusOf(bob, aliceId).then(status => status?.typing ?? false);
    await page.locator('#message').pressSequentially('<b>你好</b>');
    await expect.poll(aliceTyping).toBe(true);
    // Nobody sees their own typing dots.
    expect((await statusOf(page, aliceId))?.typing).toBe(false);
    await page.locator('#send').click();
    await expect(bob.locator('#messages')).toContainText('E2EAlice：<b>你好</b>');
    await expect.poll(aliceTyping).toBe(false);
    await expect(bob.locator('#messages b')).toHaveCount(0);
    await expect(page.locator('#message')).toHaveValue('');
    await bob.locator('#message').fill('收到');
    await bob.locator('#send').click();
    await expect(page.locator('#messages')).toContainText('E2EBob：收到');
    // Speech bubbles render above the speaker as plain canvas text.
    await expect.poll(() => statusOf(page, bobId).then(status => status?.bubble)).toBe('收到');
    await page.locator('#chat-toggle').click();
    await expect(page.locator('#chat-body')).toBeHidden();
    await expect(page.locator('#chat-toggle')).toHaveAttribute('aria-expanded', 'false');
    await bob.waitForTimeout(550); // Server chat cooldown.
    await bob.locator('#message').fill('折叠时');
    await bob.locator('#send').click();
    await expect(page.locator('#chat-unread')).toHaveText('1');
    await page.locator('#chat-toggle').click();
    await expect(page.locator('#chat-body')).toBeVisible();
    await expect(page.locator('#chat-unread')).toBeHidden();
    await expect(page.locator('#messages')).toContainText('E2EBob：折叠时');

    // Turning off "let others see I'm typing" stops sending the hint.
    await openSettingsTab(page, 'display');
    await page.locator('#typing-switch').click();
    await expect(page.locator('#typing-switch')).toHaveAttribute('aria-checked', 'false');
    await closeSettings(page);
    await page.locator('#message').pressSequentially('悄悄打字');
    await bob.waitForTimeout(800);
    expect(await aliceTyping()).toBe(false);
    expect(errors).toEqual([]);
  } finally { if (observer.connection.isOpen) await observer.leave(); await bob.close(); }
});

test('chat keeps focus after sending and returns to movement on empty Enter, Esc or Tab', async ({ page }) => {
  test.setTimeout(45000);
  await enter(page, 'E2EMovement');
  const observer = await observe();
  try {
    const player = [...observer.state.players.values()].find(player => player.name === 'E2EMovement')!;
    const x = player.x;
    const message = page.locator('#message');
    const canvas = page.locator('#game canvas');
    await page.bringToFront();
    await message.fill('移动前发送一条消息');
    await page.locator('#send').click();
    await expect(page.locator('#messages')).toContainText('移动前发送一条消息');
    await expect(message).toHaveValue('');
    await expect(message).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(canvas).toBeFocused();
    await page.keyboard.down('d');
    await expect.poll(() => player.x).toBeGreaterThan(x);
    await page.keyboard.up('d');
    await message.focus();
    await page.waitForTimeout(350); // Server input expires at 250ms.
    const stopped = player.x;
    await page.keyboard.down('d');
    await page.waitForTimeout(350);
    await page.keyboard.up('d');
    expect(player.x).toBe(stopped);
    await expect(message).toHaveValue('d');

    // Inside chat every key edits text: arrow keys move the caret and never walk.
    await page.keyboard.down('ArrowLeft');
    await page.waitForTimeout(350);
    await page.keyboard.up('ArrowLeft');
    expect(player.x).toBe(stopped);
    expect(await message.evaluate(input => (input as HTMLInputElement).selectionStart)).toBe(0);

    // Esc hands the keyboard back to the map and keeps the draft.
    await page.locator('#emote-toggle').click();
    await expect(message).toBeFocused();
    await expect(page.locator('#emote-picker')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#emote-picker')).toBeHidden();
    await expect(message).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(canvas).toBeFocused();
    await expect(message).toHaveValue('d');
    const resumed = player.x;
    await page.keyboard.down('d');
    await expect.poll(() => player.x).toBeGreaterThan(resumed);
    await page.keyboard.up('d');

    // Enter opens chat and keeps it focused after each accepted message.
    await page.keyboard.press('Enter');
    await expect(message).toBeFocused();
    await message.fill('发完继续聊');
    await page.keyboard.press('Enter');
    await expect(page.locator('#messages')).toContainText('发完继续聊');
    await expect(message).toHaveValue('');
    await expect(message).toBeFocused();
    await page.waitForTimeout(550); // Server chat cooldown.
    await page.keyboard.type('紧接着发第二条');
    await page.keyboard.press('Enter');
    await expect(page.locator('#messages')).toContainText('紧接着发第二条');
    await expect(message).toHaveValue('');
    await expect(message).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(canvas).toBeFocused();
    const afterSend = player.x;
    await page.keyboard.down('d');
    await expect.poll(() => player.x).toBeGreaterThan(afterSend);
    await page.keyboard.up('d');

    // Tab also leaves the chat instead of moving focus to the send button.
    await page.keyboard.press('Enter');
    await page.locator('#emote-toggle').click();
    await expect(message).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('#emote-picker')).toBeHidden();
    await expect(canvas).toBeFocused();
  } finally { if (observer.connection.isOpen) await observer.leave(); }
});

test('chat box drags by its heading, resizes from its corner, and keeps the layout', async ({ page }) => {
  test.setTimeout(30000);
  await enter(page, 'E2EChatLayout');
  const card = page.locator('#chat-card');
  const before = (await card.boundingBox())!;
  await page.mouse.move(before.x + 30, before.y + 14);
  await page.mouse.down();
  await page.mouse.move(before.x + 230, before.y + 14 - 100, { steps: 5 });
  await page.mouse.up();
  const moved = (await card.boundingBox())!;
  expect(Math.round(moved.x - before.x)).toBe(200);
  expect(Math.round(moved.y - before.y)).toBe(-100);

  const grip = (await page.locator('#chat-resize').boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 + 80, grip.y + grip.height / 2 - 60, { steps: 5 });
  await page.mouse.up();
  const resized = (await card.boundingBox())!;
  expect(Math.round(resized.width - moved.width)).toBe(80);
  expect(Math.round(resized.height - moved.height)).toBe(60);
  expect(Math.round(resized.y + resized.height)).toBe(Math.round(moved.y + moved.height));

  await page.locator('#leave').click();
  await joinSavedProfile(page);
  const restored = (await card.boundingBox())!;
  expect(Math.round(restored.x)).toBe(Math.round(resized.x));
  expect(Math.round(restored.width)).toBe(Math.round(resized.width));
  await openSettingsTab(page, 'display');
  await page.locator('#chat-reset').click();
  await closeSettings(page);
  expect(Math.round((await card.boundingBox())!.x)).toBe(Math.round(before.x));
});

test('leaving clears controls and canvas, and the same page can join again', async ({ page }) => {
  await enter(page, 'E2ERejoin');
  await page.locator('#leave').click();
  await expect(page.locator('#status')).toContainText('已离开');
  await expect(page.locator('#game canvas')).toHaveCount(0);
  await expect(page.locator('#message')).toBeDisabled();
  await expect(page.locator('#login-screen [data-world="main"]')).toBeEnabled();
  await joinSavedProfile(page);
  await expect(page.locator('#game canvas')).toHaveCount(1);
});

test('a 390px screen fits the map and forms without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await enter(page, 'E2EMobile');
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const canvas = await page.locator('#game canvas').boundingBox();
  expect(canvas?.width).toBeLessThanOrEqual(390);
  expect(canvas?.width).toBeGreaterThan(100);
});

test.describe('touch device', () => {
  test.use({ hasTouch: true });
  test('mobile direction controls move the authoritative player and release on pointerup', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await enter(page, 'E2ETouchControls');
    const observer = await observe();
    const sessionId = await sessionOf(page);
    const player = () => observer.state.players.get(sessionId)!;
    let pointerDown = false;
    try {
      await expect.poll(() => player()?.name).toBe('E2ETouchControls');
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      const right = await page.locator('[data-move="right"]').boundingBox();
      expect(right).not.toBeNull();
      const startX = player().x;
      await page.mouse.move(right!.x + right!.width / 2, right!.y + right!.height / 2);
      await page.mouse.down();
      pointerDown = true;
      await expect.poll(() => player().motion, { intervals: [10] }).toBe('walk');
      await expect.poll(() => player().x, { intervals: [10] }).toBeGreaterThan(startX);
      expect(player().facing).toBe('right');
      await page.mouse.up();
      pointerDown = false;
      await expect.poll(() => player().motion, { intervals: [10] }).toBe('idle');

      const up = await page.locator('[data-move="up"]').boundingBox();
      expect(up).not.toBeNull();
      const startY = player().y;
      await page.mouse.move(up!.x + up!.width / 2, up!.y + up!.height / 2);
      await page.mouse.down();
      pointerDown = true;
      await expect.poll(() => player().motion, { intervals: [10] }).toBe('walk');
      await expect.poll(() => player().y, { intervals: [10] }).toBeLessThan(startY);
      expect(player().facing).toBe('up');
      await page.mouse.up();
      pointerDown = false;
      await expect.poll(() => player().motion, { intervals: [10] }).toBe('idle');

      await page.locator('#leave').click();
      await expect(page.locator('#status')).toContainText('已离开');
      await expect(page.locator('#game canvas')).toHaveCount(0);
    } finally {
      if (pointerDown) await page.mouse.up();
      if (observer.connection.isOpen) await observer.leave();
    }
  });
});

// The pad depends on a touch pointer, not on the window width.
test.describe('touch device', () => {
  test.use({ hasTouch: true });
  test('mobile direction pad steers diagonally by sliding and its grip moves the pad persistently', async ({ page }) => {
    test.setTimeout(30000);
    await page.setViewportSize({ width: 390, height: 844 });
    await enter(page, 'E2ETouchPad');
    const pad = page.locator('#touch-controls');
    const pressed = () => pad.locator('.pressed').evaluateAll(keys => keys.map(key => (key as HTMLElement).dataset.move).sort().join('+'));
    const box = (await pad.boundingBox())!;
    const centerX = box.x + box.width / 2, centerY = box.y + box.height / 2;
    await page.mouse.move(centerX + 50, centerY);
    await page.mouse.down();
    await expect.poll(pressed).toBe('right');
    await page.mouse.move(centerX + 50, centerY + 50);
    await expect.poll(pressed).toBe('down+right');
    await page.mouse.up();
    await expect.poll(pressed).toBe('');
    expect(await page.evaluate(() => getSelection()?.toString() ?? '')).toBe('');

    await page.mouse.move(centerX, centerY);
    await page.mouse.down();
    await page.mouse.move(200, 300, { steps: 5 });
    await page.mouse.up();
    await expect.poll(pressed).toBe('');
    const moved = (await pad.boundingBox())!;
    expect(Math.round(moved.x + moved.width / 2)).toBe(200);
    expect(Math.round(moved.y + moved.height / 2)).toBe(300);
    await page.locator('#leave').click();
    await joinSavedProfile(page);
    const restored = (await pad.boundingBox())!;
    expect(Math.abs(restored.x - moved.x)).toBeLessThanOrEqual(1);
    await openSettingsTab(page, 'display');
    await page.locator('#layout-edit').click();
    await expect(page.locator('#layout-panel')).toBeVisible();
    await page.locator('#layout-reset').click();
    await page.locator('#layout-done').click();
    expect((await pad.boundingBox())!.x).toBeCloseTo(box.x, 0);
  });

  test('double-tapping the pad grip opens the layout editor for pad size and control positions', async ({ page }) => {
    test.setTimeout(45000);
    await page.setViewportSize({ width: 390, height: 844 });
    await enter(page, 'E2ELayout');
    await expect(page.locator('#map-loader')).toBeHidden();
    const pad = page.locator('#touch-controls');
    const grip = page.locator('#touch-grip');
    const bar = page.locator('#positional-controls');
    const gripBox = (await grip.boundingBox())!;
    await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);
    // One tap explains the grip in the free space beside the pad.
    await page.mouse.down();
    await page.mouse.up();
    await expect(page.locator('#touch-hint')).toBeVisible();
    await expect(page.locator('#touch-hint')).toContainText('双击');
    await page.waitForTimeout(500);
    // Two quick taps open the layout editor.
    await page.mouse.down();
    await page.mouse.up();
    await page.mouse.down();
    await page.mouse.up();
    await expect(page.locator('#layout-panel')).toBeVisible();
    await expect(page.locator('#touch-hint')).toBeHidden();

    const before = (await pad.boundingBox())!;
    await page.locator('#pad-scale').fill('150');
    await expect(page.locator('#pad-scale-value')).toHaveText('150%');
    const larger = (await pad.boundingBox())!;
    expect(larger.width).toBeGreaterThan(before.width * 1.4);

    // While editing, the action bar drags instead of acting, and the pad drags from any key.
    const sit = page.locator('#action-list [data-action="sit"][data-animated="false"]');
    const barBox = (await bar.boundingBox())!;
    const gripOffset = barBox.width / 2;
    await page.mouse.move(barBox.x + gripOffset, barBox.y + 10);
    await page.mouse.down();
    await page.mouse.move(110 + gripOffset, 250, { steps: 5 });
    await page.mouse.up();
    const movedBar = (await bar.boundingBox())!;
    expect(Math.round(movedBar.x)).toBe(110);
    expect(Math.round(movedBar.y)).toBe(240);
    await expect(sit).toHaveAttribute('aria-pressed', 'false');
    const up = (await page.locator('[data-move="up"]').boundingBox())!;
    await page.mouse.move(up.x + up.width / 2, up.y + up.height / 2);
    await page.mouse.down();
    await page.mouse.move(up.x + up.width / 2 + 40, up.y + up.height / 2 - 120, { steps: 5 });
    await page.mouse.up();
    expect(Math.round((await pad.boundingBox())!.y)).toBe(Math.round(larger.y - 120));
    await expect(page.locator('#touch-controls .pressed')).toHaveCount(0);

    await page.locator('#layout-done').click();
    await expect(page.locator('#layout-panel')).toBeHidden();
    await page.locator('#leave').click();
    await joinSavedProfile(page);
    expect(Math.round((await pad.boundingBox())!.width)).toBe(Math.round(larger.width));
    expect(Math.round((await bar.boundingBox())!.x)).toBe(110);
  });
});

async function expectMobileHudHits(page: Page, selectors: string[]) {
  await expect.poll(() => page.evaluate(selectors => selectors.flatMap(selector => {
    const control = document.querySelector(selector);
    const rect = control?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return [`${selector} hidden`];
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return control?.contains(hit) ? [] : [`${selector} hit ${hit?.closest('[id]')?.id ?? 'outside the viewport'}`];
  }), selectors)).toEqual([]);
}

async function dragTouch(page: Page, x: number, y: number, dx: number, dy: number) {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx, y: y + dy }] });
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await session.detach();
  }
}

test.describe('compact touch HUD', () => {
  test.use({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true });

  test('main controls stay reachable on a small phone, landscape phones and a tablet', async ({ page }, testInfo) => {
    test.setTimeout(30000);
    await enter(page, 'E2ECompactHud');
    await expect(page.locator('#map-loader')).toBeHidden();
    const message = page.locator('#message');
    for (const [width, height] of [[320, 568], [568, 320], [844, 390], [768, 1024]]) {
      await page.setViewportSize({ width, height });
      await expectMobileHudHits(page, [
        '#map-navigation-toggle', '#settings-toggle', '#voice-mic', '#sound-toggle', '#message',
        '#emote-toggle', '#send', '#chat-toggle', '#action-panel-toggle', '#touch-grip', '.touch-right',
      ]);
      const voice = (await page.locator('#voice-dock').boundingBox())!;
      const title = (await page.locator('#map-navigation-toggle').boundingBox())!;
      if (height < width) expect(voice.y).toBeLessThan(title.y + title.height);
      else expect(voice.y).toBeGreaterThanOrEqual(title.y + title.height);
      await page.screenshot({ path: testInfo.outputPath(`hud-${width}x${height}.png`) });
    }
    await page.setViewportSize({ width: 320, height: 568 });
    await expect(page.locator('#action-panel-toggle')).toHaveAttribute('aria-expanded', 'false');
    await page.locator('#action-panel-toggle').tap();
    await expect(page.locator('#action-panel-body')).toBeVisible();
    await expectMobileHudHits(page, ['#action-list button[data-action="jump"]', '[data-facing="right"]']);
    await page.locator('#action-panel-toggle').tap();
    const idle = (await message.boundingBox())!;
    await message.tap();
    await expect(message).toBeFocused();
    expect((await message.boundingBox())!.width).toBeGreaterThan(idle.width * 2);

    // Emulate viewport occlusion from a keyboard that leaves the layout viewport unchanged.
    const keyboardTop = 285;
    await page.evaluate(height => {
      const viewport = window.visualViewport!;
      Object.defineProperty(viewport, 'height', { value: height });
      viewport.dispatchEvent(new Event('resize'));
    }, keyboardTop);
    expect((await message.boundingBox())!.y + idle.height).toBeLessThan(keyboardTop);
    await expectMobileHudHits(page, ['#message', '#emote-toggle', '#send']);
    await page.screenshot({ path: testInfo.outputPath('hud-320x568-composing.png') });
  });

  test('chat keeps its expanded size when dragged collapsed, and stays in bounds after rotation and return', async ({ page }, testInfo) => {
    await enter(page, 'E2ECompactChat');
    await expect(page.locator('#map-loader')).toBeHidden();
    const card = page.locator('#chat-card');
    const bar = page.locator('#positional-controls');
    const toggle = page.locator('#chat-toggle');
    const open = (await card.boundingBox())!;
    const openBar = (await bar.boundingBox())!;
    await toggle.tap();
    const closed = (await card.boundingBox())!;
    const closedBar = (await bar.boundingBox())!;
    expect(closed.y - (closedBar.y + closedBar.height)).toBeCloseTo(open.y - (openBar.y + openBar.height), 0);
    expect(closedBar.y - openBar.y).toBeCloseTo(open.height - closed.height, 0);

    const heading = (await page.locator('#chat-drag h2').boundingBox())!;
    await dragTouch(page, heading.x + 5, heading.y + 5, -10, -17);
    expect((await card.boundingBox())!.x).toBeCloseTo(closed.x - 10, 0);
    await toggle.tap();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const expanded = (await card.boundingBox())!;
    expect(expanded.width).toBeCloseTo(open.width, 0);
    expect(expanded.height).toBeCloseTo(open.height, 0);
    expect(expanded.x + expanded.width).toBeLessThanOrEqual(375);
    await expectMobileHudHits(page, ['#message', '#chat-toggle', '#action-panel-toggle']);
    await page.screenshot({ path: testInfo.outputPath('hud-375x667-chat-drag.png') });

    await page.setViewportSize({ width: 667, height: 375 });
    await expectMobileHudHits(page, ['#message', '#chat-toggle']);
    await page.setViewportSize({ width: 375, height: 667 });
    await page.locator('#leave').tap();
    await joinSavedProfile(page);
    const restored = (await card.boundingBox())!;
    expect(restored.x).toBeCloseTo(expanded.x, 0);
    expect(restored.y).toBeCloseTo(expanded.y, 0);
  });

  test('a 160% pad leaves chat reachable and the layout editor leaves both drag targets exposed', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await enter(page, 'E2ECompactPad');
    await expect(page.locator('#map-loader')).toBeHidden();
    const grip = page.locator('#touch-grip');
    const pad = page.locator('#touch-controls');
    const tapGrip = async () => {
      const box = (await grip.boundingBox())!;
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    };
    await tapGrip();
    const editor = page.locator('#layout-panel');
    await expect(editor).toBeVisible();
    const originalWidth = (await pad.boundingBox())!.width;
    await page.locator('#pad-scale').fill('160');
    await expect(page.locator('#pad-scale-value')).toHaveText('160%');
    expect((await pad.boundingBox())!.width).toBeGreaterThan(originalWidth * 1.5);
    await expectMobileHudHits(page, ['#touch-controls', '#positional-controls', '#layout-done']);
    await page.screenshot({ path: testInfo.outputPath('hud-390x844-editor.png') });
    await page.locator('#layout-done').tap();

    for (const [width, height] of [[390, 844], [360, 740]]) {
      await page.setViewportSize({ width, height });
      await expectMobileHudHits(page, ['#message', '#emote-toggle', '#send', '#touch-grip', '.touch-right']);
      await page.screenshot({ path: testInfo.outputPath(`hud-${width}x${height}-pad-160.png`) });
    }

    // Put the chat input inside an empty corner of the enlarged pad.
    await tapGrip();
    const box = (await pad.boundingBox())!;
    const message = (await page.locator('#message').boundingBox())!;
    const x = message.x + message.width / 2;
    const y = message.y + message.height / 2;
    const destLeft = x - box.width * 0.8;
    const destTop = y - box.height * 0.87;
    await dragTouch(page, box.x + box.width / 2, box.y + box.height / 2, destLeft - box.x, destTop - box.y);
    await page.locator('#layout-done').tap();
    const moved = (await pad.boundingBox())!;
    expect(x).toBeGreaterThan(moved.x + moved.width * 0.7);
    expect(x).toBeLessThan(moved.x + moved.width);
    expect(y).toBeGreaterThan(moved.y + moved.height * 0.7);
    expect(y).toBeLessThan(moved.y + moved.height);
    await expectMobileHudHits(page, ['#message']);
  });
});

test('a narrow desktop window hides the direction pad and keeps keyboard movement', async ({ page }) => {
  test.setTimeout(30000);
  await page.setViewportSize({ width: 390, height: 844 });
  await enter(page, 'E2ENarrowDesk');
  await expect(page.locator('#touch-controls')).toBeHidden();
  const observer = await observe();
  try {
    const sessionId = await sessionOf(page);
    await expect.poll(() => observer.state.players.has(sessionId)).toBe(true);
    const start = observer.state.players.get(sessionId)!.x;
    await page.keyboard.down('d');
    try {
      await expect.poll(() => observer.state.players.get(sessionId)!.x - start).toBeGreaterThan(10);
    } finally { await page.keyboard.up('d'); }
  } finally { await observer.leave(); }
});

// The browser tests deliberately use the same-origin endpoint, including its WS query string.
test('health and Tiled assets are reachable through the dev server', async ({ request }) => {
  const response = await request.get('/health');
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ status: 'ok' });
  const directory = await request.get('/api/world');
  const registry = await directory.json() as { maps: { id: string; url: string }[]; spaces: { id: string; initialMap: string }[] };
  const entry = registry.maps.find(map => map.id === registry.spaces[0]!.initialMap)!;
  const map = await request.get(entry.url);
  expect(map.status()).toBe(200);
  expect((await map.json()).layers.some((layer: { type: string }) => layer.type === 'tilelayer')).toBe(true);
  const data = await map.json() as { tilewidth: number; tileheight: number; tilesets: { image: string }[] };
  expect([data.tilewidth, data.tileheight]).toEqual([16, 16]);
  expect((await request.get(data.tilesets[0].image)).status()).toBe(200);
});


test('logging into a second browser restores the same account, profile, outfits and note permissions', async ({ page, browser }) => {
  const account = await enter(page, 'E2EBound', 'violet');
  const profileResponse = await page.request.get(new URL('/api/me', test.info().project.use.baseURL!).toString());
  const profile = await profileResponse.json() as { id: string; currentAppearance: typeof DEFAULT_APPEARANCE };
  const outfitResponse = await page.request.put(new URL('/api/me/outfits/0', test.info().project.use.baseURL!).toString(), {
    data: { name: '跨设备造型', appearance: profile.currentAppearance },
  });
  expect(outfitResponse.status()).toBe(200);
  const target = await browser.newPage();
  const outsider = await browser.newPage();
  const observer = await observe();
  try {
    await walkTo(page, observer, 'E2EBound', 'board');
    const note = `跨设备 ${Date.now()}`;
    await page.locator('#board-text').fill(note);
    await page.locator('#board-post').click();
    await expect(page.locator('#board-panel .interaction-surface-status')).toContainText('留言已发布');
    await page.locator('#board-panel .interaction-surface-close').click();
    await page.locator('#leave').click();
    await expect(page.locator('#status')).toContainText('已离开');
    await target.goto('/login');
    await target.locator('#sign-in-form [name="username"]').fill(account.username);
    await target.locator('#sign-in-form [name="password"]').fill(account.password);
    await target.locator('#sign-in-form button[type="submit"]').click();
    await expect(target.locator('#account-status')).toContainText(`@${account.username}`);
    await expect(target.locator('#name')).toHaveValue('E2EBound');
    await expect.poll(async () => (await target.evaluate(async () =>
      (await (await fetch('/api/me')).json()).currentAppearance.top.assetId)) as string).toBe('shirt');
    const sharedOutfits = await target.request.get(new URL('/api/me/outfits', test.info().project.use.baseURL!).toString());
    expect((await sharedOutfits.json() as Array<{ name: string } | null>)[0]?.name).toBe('跨设备造型');
    await joinSavedProfile(target);
    await walkTo(target, observer, 'E2EBound', 'board');
    await target.locator('#board-notes li').filter({ hasText: note }).getByRole('button').click();
    await expect(target.locator('#board-panel .interaction-surface-status')).toContainText('留言已删除');
    const outsiderAccount = await createTestAccount(outsider, 'E2EOutsider');
    await outsider.goto('/');
    await expect(outsider.locator('#account-status')).toContainText(`@${outsiderAccount.username}`);
    const isolatedOutfits = await outsider.request.get(new URL('/api/me/outfits', test.info().project.use.baseURL!).toString());
    expect(await isolatedOutfits.json()).toEqual([null, null, null]);
    expect(account.id).toBe(profile.id);
  } finally { if (observer.connection.isOpen) await observer.leave(); await target.close(); await outsider.close(); }
});


test('embed presentation uses a sandboxed container and clears it when leaving', async ({ page, context }) => {
  const target = toolCases[0];
  await context.route('https://tools.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><p>Embedded tool fixture</p>' }));
  await enter(page, 'E2EPresentation');
  const observer = await observe();
  try {
    await walkToTool(page, observer, target);
    const frame = page.locator('#tool-window iframe');
    await expect(frame).toHaveCount(0);
    await webCaption(page).click();
    await expect(frame).toBeVisible();
    await expect(page.locator('#interaction-window-host')).toBeHidden();
    await expect(webCaption(page)).toBeHidden();
    await expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-forms allow-popups');
    await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
    await expect(page.frameLocator('#tool-window iframe').getByText('Embedded tool fixture')).toBeVisible();
    // Host keyboard focus must not activate the map behind the embedded page.
    await page.locator('#game canvas').focus();
    await page.keyboard.press('e');
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(frame).toBeVisible();
    // The own character sits over the tool window and the map behind it is washed out.
    await expect(page.locator('#tool-stage')).toBeVisible();
    await expect(page.locator('#tool-backdrop')).toBeVisible();
    // The chat stays usable above the tool window.
    expect(Number(await page.locator('#chat-card').evaluate(node => getComputedStyle(node).zIndex))).toBeGreaterThan(20);
    // The stage overlaps the window's bottom-right corner, moves by its body and scales from its grip.
    const stage = page.locator('#tool-stage');
    const stageBox = async () => (await stage.boundingBox())!;
    const seated = await stageBox();
    const tv = (await page.locator('#tool-window').boundingBox())!;
    expect(seated.x).toBeLessThan(tv.x + tv.width);
    expect(seated.y).toBeLessThan(tv.y + tv.height);
    await page.mouse.move(seated.x + seated.width / 2, seated.y + seated.height / 2);
    await page.mouse.down();
    await page.mouse.move(seated.x + seated.width / 2 - 100, seated.y + seated.height / 2 - 50, { steps: 4 });
    await page.mouse.up();
    const dragged = await stageBox();
    expect(dragged.x - seated.x).toBeCloseTo(-100, 0);
    expect(dragged.y - seated.y).toBeCloseTo(-50, 0);
    // The grip sits over the embedded page, which must not swallow the drag.
    await page.mouse.move(dragged.x + 2, dragged.y + 2);
    await page.mouse.down();
    await page.mouse.move(dragged.x - 48, dragged.y + 2, { steps: 4 });
    await page.mouse.up();
    const scaled = await stageBox();
    expect(scaled.width - dragged.width).toBeCloseTo(50, 0);
    expect(scaled.x + scaled.width).toBeCloseTo(dragged.x + dragged.width, 0);
    // The TV frame opens centered and can be dragged by its title bar.
    const windowBox = async () => (await page.locator('#tool-window').boundingBox())!;
    const viewport = page.viewportSize()!;
    const opened = await windowBox();
    expect(Math.abs(opened.x + opened.width / 2 - viewport.width / 2)).toBeLessThan(2);
    const bar = (await page.locator('#tool-heading').boundingBox())!;
    await page.mouse.move(bar.x + 10, bar.y + bar.height / 2);
    await page.mouse.down();
    await page.mouse.move(bar.x + 70, bar.y + bar.height / 2 + 40, { steps: 4 });
    await page.mouse.up();
    const moved = await windowBox();
    expect(moved.x - opened.x).toBeCloseTo(60, 0);
    expect(moved.y - opened.y).toBeCloseTo(40, 0);
    // The top-left grip resizes the frame and keeps its bottom-right corner in place.
    const grip = (await page.locator('#tool-resize').boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2 + 80, grip.y + grip.height / 2 + 60, { steps: 4 });
    await page.mouse.up();
    const resized = await windowBox();
    expect(moved.width - resized.width).toBeCloseTo(80, 0);
    expect(moved.height - resized.height).toBeCloseTo(60, 0);
    expect(resized.x + resized.width).toBeCloseTo(moved.x + moved.width, 0);
    expect(resized.y + resized.height).toBeCloseTo(moved.y + moved.height, 0);
    await page.locator('#tool-close').click();
    await expect(frame).toHaveCount(0);
    await expect(page.locator('#tool-window')).toBeHidden();
    await expect(page.locator('#tool-backdrop')).toBeHidden();
    await expect(page.locator('#tool-stage')).toBeHidden();
    await expect(webCaption(page)).toBeVisible();
    await webCaption(page).click();
    await expect(frame).toBeVisible();
    // Typing goes to the embedded page until the tool frame itself is clicked again.
    await page.frameLocator('#tool-window iframe').getByText('Embedded tool fixture').click();
    await expect.poll(() => frame.evaluate(node => (node.getRootNode() as ShadowRoot).activeElement === node)).toBe(true);
    await page.locator('#tool-heading').click();
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('BODY');
    const sessionId = await sessionOf(page);
    const startY = observer.state.players.get(sessionId)!.y;
    await page.keyboard.down('w');
    try {
      await expect.poll(() => startY - observer.state.players.get(sessionId)!.y).toBeGreaterThan(4);
    } finally { await page.keyboard.up('w'); }
    // Escape closes the tool window and restores the world prompt.
    await page.keyboard.press('Escape');
    await expect(page.locator('#tool-window')).toBeHidden();
    await expect(page.locator('#tool-stage')).toBeHidden();
    await webCaption(page).click();
    await expect(frame).toBeVisible();
    await page.locator('#leave').click();
    await expect(frame).toHaveCount(0);
  } finally { if (observer.connection.isOpen) await observer.leave(); }
});


/** Steers a protocol-only client into a web zone the way `walkToTool` steers the page. */
async function steerToTool(room: Room<SpaceProtocol>, target: typeof toolCases[number]) {
  await expect.poll(() => {
    const player = room.state.players.get(room.sessionId)!;
    const dx = Math.abs(player.x - target.x) < 12 ? 0 : Math.sign(target.x - player.x);
    room.send('input', { x: dx, y: dx ? 0 : -1 });
    return player.zoneId;
  }, { intervals: [50], timeout: 20000 }).toBe(target.resourceId);
  room.send('input', { x: 0, y: 0 });
}

test('embed stage seats people with the same tool open center-outward', async ({ page, context }) => {
  test.setTimeout(90000);
  const target = toolCases[0];
  await context.route('https://tools.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><p>Embedded tool fixture</p>' }));
  await enter(page, 'E2EStage');
  const first = await observe();
  const second = await observe();
  try {
    await walkToTool(page, first, target);
    const own = await sessionOf(page);
    await webCaption(page).click();
    const seats = page.locator('#tool-stage-seats .tool-stage-seat');
    const order = () => seats.evaluateAll(nodes => (nodes as HTMLElement[])
      .sort((a, b) => Number(a.style.order) - Number(b.style.order)).map(node => node.dataset.session));
    // The desk keeps its length while characters shrink to make room.
    const deskWidth = async () => (await page.locator('#tool-stage').boundingBox())!.width;
    const charWidth = async () => (await page.locator(`#tool-stage-seats [data-session="${own}"] canvas`).boundingBox())!.width;
    await expect.poll(order).toEqual([own]);
    // Whoever is already seated when the tool opens appears without sliding in.
    await expect(page.locator(`#tool-stage-seats [data-session="${own}"]`)).not.toHaveClass(/entering/);
    const alone = { desk: await deskWidth(), char: await charWidth() };
    // Standing in the zone is not enough: only people who open the tool take a seat.
    await steerToTool(first, target);
    await page.waitForTimeout(300);
    expect(await order()).toEqual([own]);
    const firstOpen = await first.request('plugin:request', { pluginId: 'web', zoneId: target.resourceId, op: 'open' });
    expect(firstOpen.ok).toBe(true);
    await expect.poll(order).toEqual([own, first.sessionId]);
    await expect.poll(charWidth).toBeLessThan(alone.char - 10);
    expect(await deskWidth()).toBeCloseTo(alone.desk, 0);
    await steerToTool(second, target);
    const secondOpen = await second.request('plugin:request', { pluginId: 'web', zoneId: target.resourceId, op: 'open' });
    expect(secondOpen.ok).toBe(true);
    await expect.poll(order).toEqual([second.sessionId, own, first.sessionId]);
    // The third opener takes the left seat and slides in from the left.
    expect(await page.locator(`#tool-stage-seats [data-session="${second.sessionId}"]`).evaluate(seat => (seat as HTMLElement).style.getPropertyValue('--enter-from'))).toBe('-1');
    // Seats follow opening time, so the second opener sits right of the first in everyone's view.
    const participants = (secondOpen.data as { participants: Array<{ sessionId: string; joinedAt: number }> }).participants;
    expect(participants.map(participant => participant.sessionId)).toEqual([own, first.sessionId, second.sessionId]);
    // Typing in chat shows on the seated character; the title bar button hides and restores the desk.
    first.send('typing', { typing: true });
    await expect(page.locator(`#tool-stage-seats [data-session="${first.sessionId}"]`)).toHaveClass(/typing/);
    first.send('typing', { typing: false });
    await expect(page.locator(`#tool-stage-seats [data-session="${first.sessionId}"]`)).not.toHaveClass(/typing/);
    await page.locator('#tool-stage-toggle').click();
    await expect(page.locator('#tool-stage')).toBeHidden();
    await expect(page.locator('#tool-stage-toggle')).toHaveText('显示小人');
    await page.locator('#tool-stage-toggle').click();
    await expect(page.locator('#tool-stage')).toBeVisible();
    expect((await second.request('plugin:request', { pluginId: 'web', zoneId: target.resourceId, op: 'close' })).ok).toBe(true);
    await expect.poll(order).toEqual([own, first.sessionId]);
    expect((await second.request('plugin:request', { pluginId: 'web', zoneId: target.resourceId, op: 'open' })).ok).toBe(true);
    await expect.poll(order).toEqual([second.sessionId, own, first.sessionId]);
    // Leaving re-centers the row: the remaining arrival takes the first seat beside the own character.
    await first.leave();
    await expect.poll(order).toEqual([own, second.sessionId]);
  } finally {
    for (const room of [first, second]) if (room.connection.isOpen) await room.leave();
  }
});


test('embed presentation provides a manual external link and clears both on zone exit', async ({ page, context }) => {
  await context.route('https://tools.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><p>Web tool fallback fixture</p>' }));
  await enter(page, 'E2EWebFallback');
  const observer = await observe();
  try {
    await walkToTool(page, observer, toolCases[1]);
    await expect(page.locator('#tool-window iframe')).toHaveCount(0);
    await webCaption(page).click();
    const fallback = page.locator('#tool-window').getByRole('link', { name: '手动在新标签页打开', exact: true });
    await expect(fallback).toHaveAttribute('href', toolDirectory[1].url);
    await expect(page.locator('#tool-window iframe')).toBeVisible();
    const openedPage = page.waitForEvent('popup');
    await fallback.click();
    const toolPage = await openedPage;
    await toolPage.waitForLoadState('domcontentloaded');
    await expect(toolPage).toHaveURL(toolDirectory[1].url);
    expect(await toolPage.evaluate(() => window.opener === null)).toBe(true);
    expect(await toolPage.evaluate(() => document.referrer)).toBe('');
    await toolPage.close();
    await page.bringToFront();
    await page.locator('#game canvas').focus();
    await page.keyboard.down('d');
    try { await expect(page.locator('#tool-window')).toBeHidden(); }
    finally { await page.keyboard.up('d'); }
    await expect(webCaption(page)).toBeHidden();
    await expect(page.locator('#tool-stage')).toBeHidden();
    await expect(page.locator('#tool-window iframe')).toHaveCount(0);
    await expect(fallback).toHaveCount(0);
  } finally { if (observer.connection.isOpen) await observer.leave(); }
});

test('Portal switches rendered maps, loads multiple tilesets and preserves the connection when returning', async ({ page }) => {
  test.setTimeout(30000);
  const errors: string[] = [];
  const assets = new Set<string>();
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => { if (response.ok() && response.url().includes('/api/maps/studio/assets/')) assets.add(response.url()); });
  await enter(page, 'E2ETraveler');
  const observer = await observe();
  const sessionId = await sessionOf(page);
  try {
    await expect(page.locator('#game canvas')).toHaveAttribute('data-map-id', 'workspace');
    await page.locator('#game canvas').focus();
    await page.keyboard.down('s');
    try { await expect.poll(() => observer.state.players.get(sessionId)!.y, { intervals: [50] }).toBeGreaterThan(458); }
    finally { await page.keyboard.up('s'); }
    await page.keyboard.down('d');
    try { await expect.poll(() => observer.state.players.get(sessionId)!.mapId, { intervals: [10] }).toBe('studio'); }
    finally { await page.keyboard.up('d'); }
    await expect(page.locator('#game canvas')).toHaveCount(1);
    await expect(page.locator('#game canvas')).toHaveAttribute('data-map-id', 'studio');
    await expect.poll(() => assets.size).toBe(2);
    // Held input may move again before the next patch; portal.test.ts checks exact server spawns.
    await page.waitForTimeout(550); // Respect the shared server interaction cooldown.
    await page.locator('#game canvas').focus();
    await page.keyboard.down('a');
    try { await expect.poll(() => observer.state.players.get(sessionId)!.mapId, { intervals: [10] }).toBe('workspace'); }
    finally { await page.keyboard.up('a'); }
    await expect(page.locator('#game canvas')).toHaveCount(1);
    await expect(page.locator('#game canvas')).toHaveAttribute('data-map-id', 'workspace');
    await expect(page.locator('#game canvas')).toHaveCount(1);
    expect(errors).toEqual([]);
  } finally {
    if (observer.connection.isOpen) await observer.leave();
  }
});

test('wardrobe previews items, keeps three named outfit slots and remembers display preferences', async ({ page }) => {
  test.setTimeout(45000); // Two reloads plus a profile save and a room join.
  await signInFresh(page, 'E2EWardrobe');
  await openSettingsTab(page, 'theme', 'lobby');
  await page.locator('.theme-option', { hasText: '自定义' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'custom');
  await expect(page.locator('.theme-slot')).toHaveCount(5);
  await closeSettings(page);
  await openAvatarScreen(page);
  await page.locator('#name').fill('E2EWardrobe');
  await expect(page.locator('#avatar-name-tag')).toHaveText('E2EWardrobe');
  await page.locator('[data-appearance-category="top"]').click();
  await expect(page.locator('#appearance-choices [data-appearance-item] canvas')).toHaveCount(await page.locator('#appearance-choices [data-appearance-item]').count());
  await page.locator('#appearance-choices [data-appearance-item="shirt"]').click();
  await expect(page.locator('#appearance-choices [data-appearance-item="shirt"]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#appearance-swatches .swatch').nth(7).click();
  await expect(page.locator('#undo-appearance')).toBeEnabled();

  await page.locator('#save-appearance').click();
  const slots = page.locator('#outfit-slots .slot-card');
  await expect(slots).toHaveCount(3);
  await expect(page.locator('#outfit-slots [data-filled="true"]')).toHaveCount(0);
  await slots.nth(0).locator('input').fill('上班');
  await slots.nth(0).getByRole('button', { name: '存到这里' }).click();
  await expect(page.locator('#outfit-status')).toContainText('已存到槽位 1「上班」');
  await expect(slots.nth(0)).toHaveAttribute('data-filled', 'true');
  const savedOutfits = await page.request.get(new URL('/api/me/outfits', test.info().project.use.baseURL!).toString());
  expect((await savedOutfits.json() as Array<{ name: string } | null>)[0]?.name).toBe('上班');
  await slots.nth(0).getByRole('button', { name: '覆盖' }).click();
  await expect(slots.nth(0).getByRole('button', { name: '确认覆盖？' })).toBeVisible();
  await page.keyboard.press('Escape');

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'custom');
  await expect(page.locator('#account-status')).toContainText('@');
  await openAvatarScreen(page);
  await page.locator('#save-appearance').click();
  await expect(page.locator('#outfit-slots .slot-card').nth(0).locator('input')).toHaveValue('上班');
  await page.keyboard.press('Escape');

  await page.locator('#join').click();
  await expect(page.locator('#login-screen')).toBeVisible();
  await page.locator('#world-list [data-world="main"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
  await expect(page.locator('#chat-card')).toHaveAttribute('data-mode', 'half');
  await openSettingsTab(page, 'display');
  // The opacity slider takes any value and snaps to its 0/50/100 marks when released near them.
  await page.locator('#chat-opacity').fill('30');
  await expect(page.locator('#chat-card')).toHaveAttribute('data-mode', 'half');
  await expect(page.locator('#chat-opacity-value')).toHaveText('30%');
  await page.locator('#chat-opacity').fill('97');
  await expect(page.locator('#chat-opacity-value')).toHaveText('100%');
  await expect(page.locator('#chat-card')).toHaveAttribute('data-mode', 'solid');
  await page.locator('#names-switch').click();
  await expect(page.locator('#names-switch')).toHaveAttribute('aria-checked', 'false');
  await closeSettings(page);
  await page.locator('#leave').click();
  await page.reload();
  await expect(page.locator('#chat-card')).toHaveAttribute('data-mode', 'solid');
  await expect(page.locator('#names-switch')).toHaveAttribute('aria-checked', 'false');
});


test('scene selectors render chosen tiles, private members control locks, and a mirror reuses Wardrobe', async ({ page }) => {
  test.setTimeout(45000);
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await enter(page, 'SceneTypes', 'mint', () => captureRenderedScene(page));
  const sessionId = await sessionOf(page); const observer = await observe();
  const player = () => observer.state.players.get(sessionId)!;
  const move = async (key: string, arrived: () => boolean) => {
    await page.locator('#game canvas').focus(); await page.keyboard.down(key);
    try { await expect.poll(arrived, { intervals: [10] }).toBe(true); }
    finally { await page.keyboard.up(key); }
    await expect.poll(() => player().motion).toBe('idle');
  };
  try {
    await expect.poll(() => player()?.name).toBe('SceneTypes');
    await move('s', () => player().y >= 449);
    await page.locator('#action-list [data-action="sit"][data-animated="false"]').click();
    await expect(page.locator('#variant-selector-panel')).toBeVisible();
    await expect(page.locator('#variant-selector-panel')).toHaveAttribute('data-placement', /^(above|below)$/);
    await expect.poll(() => player().actionTargetId).toBe('20');
    await page.waitForTimeout(550);
    await page.locator('#variant-choices [data-variant="book"]').click();
    await expect.poll(() => observer.state.worldObjects.get('workspace')?.objects.get('90')?.variant).toBe('book');
    await expect.poll(() => page.evaluate(() => {
      const scene = (window as RenderingWindow).sceneUnderTest;
      return scene?.children.list.some(child => child instanceof Object && 'frame' in child &&
        (child as Phaser.GameObjects.Image).frame?.name === 'world-variant-19');
    })).toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.locator('#variant-selector-panel')).toBeHidden();
    await move('a', () => player().x <= 344);
    await move('s', () => player().y >= 469);
    await expect(page.locator('#variant-selector-panel')).toBeHidden();
    await expect(page.locator('#private-area-panel')).toBeHidden();
    const privateRoom = caption(page, '私密房');
    await expect(privateRoom).toBeVisible();
    await privateRoom.click();
    await expect(page.locator('#private-area-panel')).toHaveAttribute('data-placement', /^(above|below)$/);
    await page.waitForTimeout(550); await page.locator('#private-area-lock').click();
    await expect(page.locator('#private-area-lock')).toHaveText('解锁');
    await page.keyboard.press('Escape');
    await expect(page.locator('#private-area-panel')).toBeHidden();
    await move('w', () => player().y < 456);
    const roomId = await page.evaluate(() => (window as RenderingWindow).sceneUnderTest?.['room'].roomId);
    await caption(page, '更衣处').click();
    await expect(page.locator('#avatar-screen')).toBeVisible();
    await page.locator('[data-appearance-category="top"]').click();
    await page.locator('#appearance-choices [data-appearance-item="shirt"]').click();
    await page.locator('#join').click();
    await expect(page.locator('#map-screen')).toBeVisible();
    await expect(page.locator('#prejoin-dialog')).toHaveCount(0);
    await expect.poll(() => JSON.parse(player().appearance).top.assetId).toBe('shirt');
    expect(await page.evaluate(() => (window as RenderingWindow).sceneUnderTest?.['room'].roomId)).toBe(roomId);
    expect(await sessionOf(page)).toBe(sessionId);
    await caption(page, '更衣处').click();
    await expect(page.locator('#avatar-screen')).toBeVisible();
    await page.locator('#avatar-screen [data-back]').click();
    await expect(page.locator('#map-screen')).toBeVisible();
    expect(errors).toEqual([]);
  } finally { if (observer.connection.isOpen) await observer.leave(); }
});


test('selector choices coexist with web areas, survive state patches, and visibly clear tiles', async ({ page, context }) => {
  test.setTimeout(45000);
  await context.route('https://tools.example/**', route => route.fulfill({ contentType: 'text/html', body: '<p>Selector overlap fixture</p>' }));
  await enter(page, 'SelectorPixels', 'mint', async () => {
    await captureRenderedScene(page);
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas'); canvas.width = 192; canvas.height = 96;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#336699'; ctx.fillRect(0, 0, 192, 96);
      ctx.fillStyle = '#8855cc'; ctx.fillRect(112, 0, 16, 16); // authored base GID 8
      ctx.fillStyle = '#ee6633'; ctx.fillRect(96, 0, 16, 16); // local tile 6 / GID 7: computer
      ctx.fillStyle = '#22aa55'; ctx.fillRect(96, 16, 16, 16); // local tile 18 / GID 19: book
      return canvas.toDataURL().split(',')[1];
    });
    await page.route('**/api/maps/workspace/assets/0', route => route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64') }));
  });
  const observer = await observe(); const sessionId = await sessionOf(page);
  const player = () => observer.state.players.get(sessionId)!;
  const moveUntilActionReleased = async () => {
    // Step toward the web prop. Moving south would enter the private-room control area.
    await page.locator('#game canvas').focus(); await page.keyboard.down('d');
    try { await expect.poll(() => player().actionTargetId, { intervals: [10] }).toBe(''); }
    finally { await page.keyboard.up('d'); }
    await expect.poll(() => player().motion).toBe('idle');
  };
  const targetPixel = () => page.evaluate(() => new Promise<number[]>((resolve, reject) => {
    const scene = (window as RenderingWindow).sceneUnderTest;
    if (!scene) { reject(new Error('Scene missing')); return; }
    const camera = scene.cameras.main;
    const point = camera.getViewMatrix().transformPoint(392, 440);
    scene.game.renderer.snapshotPixel(Math.round(point.x), Math.round(point.y), color => {
      if ('red' in color) resolve([color.red, color.green, color.blue]);
      else reject(new Error('Expected pixel color'));
    });
  }));
  // The fixture sample at (392, 440) is outside the private area and receives its 48% black overlay.
  const outsideAreaPixel = (rgb: number[]) => rgb.map(channel => Math.round(channel * 133 / 255));
  try {
    await expect.poll(() => player()?.name).toBe('SelectorPixels');
    await page.locator('#game canvas').focus(); await page.keyboard.down('s');
    try { await expect.poll(() => player().y >= 449, { intervals: [10] }).toBe(true); }
    finally { await page.keyboard.up('s'); }
    await expect.poll(() => player().motion).toBe('idle');
    await clickWorldPoint(page, 380, 461);
    await expect(page.locator('#tool-window iframe')).toBeVisible();
    // Submit the same UI intent through the scene's real connection while the window is open.
    await page.evaluate(async () => { await (window as RenderingWindow).sceneUnderTest!['room'].request('activateAction', { action: 'sit' }); });
    await expect(page.locator('#tool-window')).toBeVisible();
    await page.locator('#tool-close').click();
    await expect(page.locator('#variant-selector-panel')).toBeVisible();
    await page.waitForTimeout(550);
    const empty = page.locator('#variant-choices [data-variant="empty"]');
    if (await empty.isEnabled()) await empty.click();
    await expect.poll(targetPixel).toEqual(outsideAreaPixel([51, 102, 153]));
    await page.waitForTimeout(550);
    const book = page.locator('#variant-choices [data-variant="book"]');
    await book.hover(); await page.mouse.down();
    // Force authoritative patches between pointer down and pointer up.
    for (const typing of [true, false]) {
      observer.send('typing', { typing });
      await expect.poll(() => page.evaluate(id =>
        (window as RenderingWindow).sceneUnderTest!['room'].state.players.get(id)?.typing, observer.sessionId),
      { intervals: [10] }).toBe(typing);
    }
    await page.mouse.up();
    await expect.poll(() => observer.state.worldObjects.get('workspace')?.objects.get('90')?.variant).toBe('book');
    await expect.poll(targetPixel).toEqual(outsideAreaPixel([34, 170, 85]));
    await page.waitForTimeout(550);
    await page.locator('#variant-choices [data-variant="computer"]').click();
    await expect.poll(targetPixel).toEqual(outsideAreaPixel([238, 102, 51]));
    await page.waitForTimeout(550);
    await page.locator('#variant-clear').click();
    await expect.poll(() => observer.state.worldObjects.get('workspace')?.objects.get('90')?.variantCleared).toBe(true);
    await expect.poll(() => player().actionTargetId).toBe('20');
    await expect(page.locator('#variant-selector-panel')).toBeVisible();
    await expect(page.locator('#variant-clear')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#variant-clear')).toBeDisabled();
    await expect.poll(targetPixel).toEqual(outsideAreaPixel([51, 102, 153]));
    await page.keyboard.press('Escape');
    await expect(page.locator('#variant-selector-panel')).toBeHidden();
    await moveUntilActionReleased();
    await expect(page.locator('#variant-selector-panel')).toBeHidden();
    await expect.poll(() => observer.state.worldObjects.get('workspace')?.objects.get('90')?.variantCleared).toBe(false);
    await expect.poll(targetPixel).toEqual(outsideAreaPixel([136, 85, 204]));
    await expect(webCaption(page)).toBeVisible();
    await expect(page.locator('#tool-window')).toBeHidden();
  } finally { if (observer.connection.isOpen) await observer.leave(); }
});


test('Space tiles follow the registry and selecting a Space uses its own initial map', async ({ page }) => {
  test.setTimeout(40_000);
  const response = await page.request.get('/api/world');
  const registry = worldRegistryResponseSchema.parse(await response.json());
  await signInFresh(page, 'OtherSpace');
  await captureRenderedScene(page);
  await expect(page.locator('#world-list [data-world]')).toHaveCount(registry.spaces.length);
  expect(await page.locator('#world-list [data-world]').evaluateAll(tiles => tiles.map(tile => tile.getAttribute('data-world'))))
    .toEqual(registry.spaces.map(space => space.id));
  await page.locator('#world-list [data-world="other"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
  await expect(page.locator('#map-world-name')).toHaveText('Other');
  const main = await observe('main');
  const identity = await page.request.get('/api/me');
  const profile = await identity.json() as { id: string };
  const sessionId = await sessionOf(page);
  const endpoint = test.info().project.use.baseURL!;
  const cookie = (await page.context().cookies()).map(value => `${value.name}=${value.value}`).join('; ');
  const sameAccountClient = new Client(endpoint, { headers: { Cookie: cookie } });
  const observer = await observe('other');
  observer.onMessage('chat', () => {});
  let replacement: Room<SpaceProtocol> | undefined;
  try {
    if (!observer.state?.players) await new Promise<void>(resolve => observer.onStateChange.once(() => resolve()));
    expect(observer.state.spaceId).toBe('other');

    // Going offline drops the real browser WebSocket. The SDK should reconnect the same Room.
    await expect.poll(() => page.evaluate(() => Boolean((window as RenderingWindow).sceneUnderTest))).toBe(true);
    await page.context().setOffline(true);
    await expect(page.locator('#status')).toContainText('连接中断');
    await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'reconnecting');
    await expect(page.locator('#connection-notice')).toBeVisible();
    await expect(page.locator('#send')).toBeDisabled();
    await expect(page.locator('#voice-mic')).toBeDisabled();
    await expect(page.locator('#action-list button').first()).toBeDisabled();
    await page.keyboard.press('ArrowRight');
    expect(await page.evaluate(() => (window as RenderingWindow).sceneUnderTest!['room'].reconnection.enqueuedMessages.length)).toBe(0);
    await expect.poll(() => observer.state.players.get(sessionId)?.connected, { timeout: 12_000 }).toBe(false);
    await page.context().setOffline(false);
    await expect(page.locator('#status')).toContainText('连接已恢复');
    await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
    await expect(page.locator('#connection-notice')).toBeHidden();
    await expect(page.locator('#send')).toBeEnabled();
    await expect.poll(() => observer.state.players.get(sessionId)?.connected).toBe(true);
    expect(await page.evaluate(() => (window as RenderingWindow).sceneUnderTest?.['room'].sessionId)).toBe(sessionId);

    const admitted = await sameAccountClient.joinOrCreate<SpaceProtocol>('space',
      { name: 'OtherSpace', avatar: 'mint', appearance: DEFAULT_APPEARANCE, spaceId: 'other' });
    replacement = admitted;
    replacement.onMessage('chat', () => {});
    if (!admitted.state?.players) await new Promise<void>(resolve => admitted.onStateChange.once(() => resolve()));
    expect(replacement.sessionId).not.toBe(sessionId);
    const replacementSessionId = replacement.sessionId;
    await expect.poll(() => observer.state.players.get(replacementSessionId)?.userId).toBe(profile.id);
    await expect(page.locator('#status')).toContainText('账号已在其他设备进入此空间，当前连接已下线');
    await expect.poll(() => [...observer.state.players.values()].filter(player => player.userId === profile.id).length).toBe(1);
    expect(observer.state.players.has(sessionId)).toBe(false);
    expect(observer.state.players.get(replacement.sessionId)?.mapId).toBe('studio');
    expect(main.state.players.has(replacement.sessionId)).toBe(false);
    await page.waitForTimeout(1000);
    expect([...observer.state.players.values()].filter(player => player.userId === profile.id)).toHaveLength(1);
    await expect(page.locator('#status')).toContainText('账号已在其他设备进入此空间，当前连接已下线');
  } finally {
    await page.context().setOffline(false);
    await observer.leave(); await main.leave();
    if (replacement?.connection.isOpen) await replacement.leave();
  }
});

test('Space occupancy is shown in the list and quick travel follows live map occupancy', async ({ page }) => {
  test.setTimeout(45_000);
  await signInFresh(page, 'MapNavigation');
  await expect(page.locator('#world-list [data-world="main"] .world-online')).toContainText(/在线人数\s+\d+\s+\/\s+\d+/);
  await page.locator('#world-list [data-world="main"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
  const sessionId = await sessionOf(page);
  const observer = await observe();
  try {
    await page.locator('#map-navigation-toggle').click();
    const home = page.locator('#map-navigation-list [data-quick-travel="workspace"]');
    const studio = page.locator('#map-navigation-list [data-quick-travel="studio"]');
    await expect(page.locator('#map-navigation-position')).toHaveText('当前位置：workspace');
    await expect(home).toBeDisabled();
    await expect(home).toContainText('2 人在线');
    await expect(studio).toContainText('0 人在线');
    expect((await observer.request('quickTravel', { mapId: 'studio' })).ok).toBe(true);
    await expect(studio).toContainText('1 人在线');
    await studio.click();
    await expect(page.locator('#map-navigation-position')).toHaveText('当前位置：studio');
    await expect(studio).toBeDisabled();
    await expect(studio).toContainText('2 人在线');
    await expect(home).toContainText('0 人在线');
    await expect(page.locator('#game canvas')).toHaveAttribute('data-map-id', 'studio');
    expect(await sessionOf(page)).toBe(sessionId);
    await page.context().setOffline(true);
    await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'reconnecting');
    await expect(home).toBeDisabled();
    await page.context().setOffline(false);
    await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
    await expect(home).toBeEnabled();
  } finally { await page.context().setOffline(false); if (observer.connection.isOpen) await observer.leave(); }
});

test('quick travel stays clickable above an embedded tool and closes its map context', async ({ page, context }) => {
  test.setTimeout(30_000);
  await context.route('https://tools.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><p>Travel fixture</p>' }));
  await enter(page, 'TravelFromTool');
  const sessionId = await sessionOf(page); const observer = await observe();
  try {
    await walkToTool(page, observer, toolCases[1]);
    await webCaption(page).click();
    await expect(page.locator('#tool-window iframe')).toBeVisible();
    await expect(page.locator('#tool-stage')).toBeVisible();
    await page.locator('#map-navigation-toggle').click();
    await page.locator('#map-navigation-list [data-quick-travel="studio"]').click();
    await expect(page.locator('#game canvas')).toHaveAttribute('data-map-id', 'studio');
    await expect(page.locator('#tool-window')).toBeHidden();
    await expect(page.locator('#tool-stage')).toBeHidden();
    await expect(page.locator('#tool-window iframe')).toHaveCount(0);
    await steerToTool(observer, toolCases[1]);
    const observerOpen = await observer.request('plugin:request', { pluginId: 'web', zoneId: toolCases[1].resourceId, op: 'open' });
    expect(observerOpen.ok).toBe(true);
    const participants = (observerOpen.data as { participants: Array<{ sessionId: string }> }).participants;
    expect(participants.map(participant => participant.sessionId)).toEqual([observer.sessionId]);
    expect(await sessionOf(page)).toBe(sessionId);
  } finally { if (observer.connection.isOpen) await observer.leave(); }
});

test('unavailable occupancy does not pretend the Space is empty', async ({ page }) => {
  await page.route('**/api/occupancy', route => route.fulfill({ status: 503 }));
  await signInFresh(page, 'NoOccupancy');
  await expect(page.locator('#world-list [data-world="main"] .world-online')).toHaveText('人数暂不可用');
});

test('a single-Space deployment uses a direct entry label', async ({ page }) => {
  const response = await page.request.get('/api/world');
  const registry = worldRegistryResponseSchema.parse(await response.json());
  await page.route('**/api/world', route => route.fulfill({ json: { ...registry, spaces: [registry.spaces[0]] } }));
  await signInFresh(page, 'SingleSpace');
  await expect(page.locator('#world-title')).toHaveText('进入空间');
  await expect(page.locator('#world-list [data-world]')).toHaveCount(1);
});

async function preserveBrowserWebSocketValidation(page: Page) {
  // SDK 0.18 probes the Node WebSocket constructor first. Playwright's routed socket
  // accepts that options object, while a native browser throws and lets the SDK fall back.
  await page.addInitScript(() => {
    const wrap = (constructor: typeof WebSocket) => new Proxy(constructor, {
      construct(target, args: [string | URL, unknown?]) {
        const protocols = args[1];
        if (protocols && typeof protocols !== 'string' && !Array.isArray(protocols)) throw new TypeError('Invalid WebSocket protocols');
        return Reflect.construct(target, args);
      },
    });
    let constructor = wrap(window.WebSocket);
    // Playwright installs its mock in a separate init script; preserve validation in either order.
    Object.defineProperty(window, 'WebSocket', { configurable: true,
      get: () => constructor, set: (value: typeof WebSocket) => { constructor = wrap(value); } });
  });
}

test('server shutdown is shown as disconnected and a manual reconnect creates a fresh connection', async ({ page }) => {
  await preserveBrowserWebSocketValidation(page);
  let shutdown: (() => void) | undefined;
  await page.routeWebSocket(url => url.searchParams.has('sessionId'), socket => {
    const server = socket.connectToServer();
    shutdown = () => {
      socket.close({ code: 4001, reason: 'Server shutdown' });
      server.close({ code: 4001, reason: 'Server shutdown' });
    };
  });
  await enter(page, 'Shutdown', 'mint', () => captureRenderedScene(page));
  const previous = await sessionOf(page);
  expect(shutdown).toBeDefined();
  shutdown!();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'disconnected');
  await expect(page.locator('#connection-message')).toContainText('服务正在停止或重启');
  await expect(page.locator('#send')).toBeDisabled();
  await expect(page.locator('#connection-refresh')).toBeVisible();
  await page.locator('#reconnect').click();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
  await expect(page.locator('#connection-notice')).toBeHidden();
  expect(await sessionOf(page)).not.toBe(previous);
  await page.locator('#message').fill('重连后可以聊天');
  await page.locator('#send').click();
  await expect(page.locator('#messages')).toContainText('重连后可以聊天');
});

test('exhausted SDK reconnection stops with retry controls and never refreshes automatically', async ({ page }) => {
  await preserveBrowserWebSocketValidation(page);
  let rejectConnections = false;
  let attempts = 0;
  let drop: (() => void) | undefined;
  await page.routeWebSocket(url => url.searchParams.has('sessionId'), socket => {
    attempts++;
    if (rejectConnections) { socket.close({ code: 1001 }); return; }
    const server = socket.connectToServer();
    drop = () => { socket.close({ code: 1001 }); server.close({ code: 1001 }); };
  });
  await enter(page, 'RetryFailure', 'mint', () => captureRenderedScene(page));
  await expect.poll(() => page.evaluate(() => Boolean((window as RenderingWindow).sceneUnderTest))).toBe(true);
  let navigations = 0;
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
  await page.evaluate(() => {
    const reconnection = (window as RenderingWindow).sceneUnderTest!['room'].reconnection;
    reconnection.maxRetries = 3;
    reconnection.minDelay = reconnection.maxDelay = 100;
  });
  rejectConnections = true;
  drop!();
  await expect(page.locator('#connection-message')).toContainText('自动重连失败');
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'disconnected');
  await expect(page.locator('#reconnect')).toBeEnabled();
  const finishedAttempts = attempts;
  await page.waitForTimeout(500);
  expect(attempts).toBe(finishedAttempts);
  expect(navigations).toBe(0);
  rejectConnections = false;
  await page.locator('#reconnect').click();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
  await expect(page.locator('#send')).toBeEnabled();
});

test('an unresponsive open WebSocket triggers SDK reconnection through the heartbeat watchdog', async ({ page }) => {
  test.setTimeout(40_000);
  await preserveBrowserWebSocketValidation(page);
  let silent = false;
  let sockets = 0;
  await page.routeWebSocket(url => url.searchParams.has('sessionId'), socket => {
    const number = ++sockets;
    const server = socket.connectToServer();
    // Only the original socket is broken; a new connection can receive its JOIN handshake.
    server.onMessage(message => { if (!silent || number > 1) socket.send(message); });
  });
  await enter(page, 'SilentBackend', 'mint', () => captureRenderedScene(page));
  await expect.poll(() => page.evaluate(() => Boolean((window as RenderingWindow).sceneUnderTest))).toBe(true);
  await page.evaluate(() => {
    const reconnection = (window as RenderingWindow).sceneUnderTest!['room'].reconnection;
    reconnection.minDelay = reconnection.maxDelay = 1500;
  });
  const sessionId = await sessionOf(page);
  silent = true;
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'reconnecting', { timeout: 22_000 });
  await expect(page.locator('#send')).toBeDisabled();
  silent = false;
  await expect(page.locator('#status')).toContainText('连接已恢复', { timeout: 10_000 });
  expect(sockets).toBeGreaterThan(1);
  expect(await page.evaluate(() => (window as RenderingWindow).sceneUnderTest!['room'].sessionId)).toBe(sessionId);
});

test('a stalled reconnect handshake reaches a final failure instead of waiting indefinitely', async ({ page }) => {
  await preserveBrowserWebSocketValidation(page);
  await page.clock.install();
  let stall = false;
  let attempts = 0;
  let drop: (() => void) | undefined;
  await page.routeWebSocket(url => url.searchParams.has('sessionId'), socket => {
    attempts++;
    if (stall) { socket.onMessage(() => {}); return; }
    const server = socket.connectToServer();
    drop = () => { void socket.close({ code: 1001 }); void server.close({ code: 1001 }); };
  });
  await enter(page, 'StalledReconnect');
  stall = true; drop!();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'reconnecting');
  await expect.poll(() => attempts).toBe(2);
  await page.clock.fastForward(33_000);
  await expect(page.locator('#connection-message')).toContainText('自动重连失败');
  await expect(page.locator('#reconnect')).toBeEnabled();
});

async function travelForPluginTest(page: Page, mapId: 'studio' | 'workspace') {
  await page.locator('#map-navigation-toggle').click();
  await page.locator(`#map-navigation-list [data-quick-travel="${mapId}"]`).click();
  await expect(page.locator('#game canvas')).toHaveAttribute('data-map-id', mapId);
}

async function moveForPluginTest(page: Page, room: Room<SpaceProtocol>, key: string, zoneId: string) {
  const sessionId = await sessionOf(page);
  await page.locator('#game canvas').focus();
  await page.keyboard.down(key);
  try {
    await expect.poll(() => room.state.players.get(sessionId)?.zoneId, { intervals: [25] }).toBe(zoneId);
  } finally { await page.keyboard.up(key); }
}

test('plugin v2 defers the bundled poll and reuses hashed assets across openings', async ({ page, request }) => {
  const requests: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/plugins/club-poll/')) requests.push(path);
  });
  await enter(page, 'LazyBundledPoll');
  const observer = await observe();
  try {
    await travelForPluginTest(page, 'studio');
    await moveForPluginTest(page, observer, 's', 'test-poll');
    const prompt = caption(page, '活动投票');
    await expect(prompt).toBeVisible();
    expect(requests).toEqual([]);
    const panel = page.locator('#plugin-panel-club-poll');
    for (let round = 0; round < 2; round++) {
      await prompt.click();
      await expect(panel).toBeVisible();
      await expect(panel.locator('.club-poll-root')).toBeVisible();
      await expect(panel.locator('.interaction-surface-status')).toBeHidden();
      await panel.getByRole('button', { name: '关闭', exact: true }).click();
      await expect(panel).toHaveCount(0);
    }
    const pluginResources = await page.evaluate(() =>
      performance.getEntriesByType('resource').filter((entry): entry is PerformanceResourceTiming =>
        entry instanceof PerformanceResourceTiming && entry.name.includes('/api/plugins/club-poll/') && entry.transferSize > 0
      ).map(entry => new URL(entry.name).pathname));
    expect(pluginResources.sort()).toEqual(['/api/plugins/club-poll/client.js', '/api/plugins/club-poll/style.css']);
    expect((await request.get('/api/plugins/club-poll/server.js')).status()).toBe(404);
    expect((await request.get('/api/plugins/club-poll/config.json')).status()).toBe(404);
  } finally { if (observer.connection.isOpen) await observer.leave(); }
});

test('plugin v2 drops a late map import and aborts mounted map scopes on travel', async ({ page }) => {
  let releaseImport!: () => void;
  const allowImport = new Promise<void>(resolve => { releaseImport = resolve; });
  const mapImport = /\/api\/plugins\/fixture\.map\/client\.js/;
  await page.route(mapImport, async route => {
    await allowImport;
    await route.continue();
  });
  try {
    await enter(page, 'LazyMapPlugin');
    expect(await page.locator('body').getAttribute('data-fixture-map-imported')).toBeNull();
    const loading = page.waitForRequest(mapImport);
    await travelForPluginTest(page, 'studio');
    await loading;
    // Wait out the server's 500 ms travel cooldown.
    await page.waitForTimeout(550);
    await travelForPluginTest(page, 'workspace');
    releaseImport();
    await expect(page.locator('body')).toHaveAttribute('data-fixture-map-imported', 'true');
    expect(await page.locator('body').getAttribute('data-fixture-map-mounts')).toBeNull();

    await page.waitForTimeout(550);
    await travelForPluginTest(page, 'studio');
    await expect(page.locator('body')).toHaveAttribute('data-fixture-map-mounts', '1');
    await expect(page.locator('body')).toHaveAttribute('data-fixture-map-position', '96');
    // Wait out the server's 500 ms travel cooldown.
    await page.waitForTimeout(550);
    await travelForPluginTest(page, 'workspace');
    await expect(page.locator('body')).toHaveAttribute('data-fixture-map-aborted', 'true');
    await expect(page.locator('body')).toHaveAttribute('data-fixture-map-cleanup', 'true');
  } finally {
    releaseImport();
  }
});

test('plugin v2 retries failed styles and isolates tool focus, assets and cleanup', async ({ page }) => {
  test.setTimeout(30_000);
  const assetPath = '/api/plugins/fixture.editor/assets/nested/';
  await page.route(/\/api\/plugins\/fixture\.editor\/style\.css/, route => route.fulfill({
    status: 404,
    headers: { 'Cache-Control': 'no-store' },
  }), { times: 1 });
  await enter(page, 'ShadowToolPlugin');
  const observer = await observe();
  try {
    await travelForPluginTest(page, 'studio');
    await moveForPluginTest(page, observer, 'd', 'test-editor');
    const prompt = caption(page, '编辑器夹具');
    await prompt.click();
    const panel = page.locator('[id="plugin-panel-fixture.editor"]');
    await expect(panel.getByRole('status')).toHaveText('插件加载失败');
    await panel.getByRole('button', { name: '重试', exact: true }).click();
    const open = panel.getByRole('button', { name: '打开测试编辑器' });
    await expect(open).toHaveCSS('letter-spacing', '4px');
    await expect(page.locator('#settings-toggle')).not.toHaveCSS('letter-spacing', '4px');
    await expect(page.locator('body')).toHaveAttribute('data-fixture-editor-server-code', 'NO_SERVER');

    const image = page.waitForResponse(response => response.url().endsWith(`${assetPath}tiles.png`));
    await open.click();
    expect((await image).ok()).toBe(true);
    const window = page.locator('#tool-window');
    await expect(window).toBeVisible();
    await expect(window).toHaveAttribute('data-maximized', '');
    const editor = window.getByRole('textbox', { name: '测试文本' });
    const shortcuts = window.getByRole('button', { name: '工具内快捷键' });
    const popup = window.getByRole('menu');
    const viewport = page.viewportSize()!;
    expect((await window.boundingBox())!.width).toBe(viewport.width - 32);
    await expect(window.locator('.fixture-ui')).toHaveCSS('font-family', /fixture\.editor-UI/);
    await expect.poll(() => page.evaluate(() => document.fonts.load('16px "fixture.editor-UI"').then(faces => faces.length > 0))).toBe(true);
    await expect(window.locator('.fixture-ui')).toHaveCSS('background-image', new RegExp(`${assetPath}tiles[.]png`));
    await expect(shortcuts).toHaveCSS('letter-spacing', '4px');
    await expect(shortcuts).toHaveCSS('font-weight', '700');

    await shortcuts.click();
    await expect(popup).toBeVisible();
    const sessionId = await sessionOf(page);
    const x = observer.state.players.get(sessionId)!.x;
    await page.keyboard.down('d');
    await page.waitForTimeout(250);
    await page.keyboard.up('d');
    expect(observer.state.players.get(sessionId)!.x).toBe(x);
    await page.keyboard.press('Enter');
    await expect(page.locator('#message')).not.toBeFocused();
    await page.keyboard.press('Escape');
    await expect(popup).toBeHidden();
    await expect(window).toBeVisible();

    await editor.focus();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
    await editor.dispatchEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, composed: true });
    await expect(window).toBeVisible();
    await cdp.send('Input.insertText', { text: '中文' });
    await cdp.detach();
    await expect(editor).toHaveValue('中文');
    await window.getByRole('button', { name: '还原尺寸' }).click();
    await expect(window).not.toHaveAttribute('data-maximized', '');
    await editor.press('Escape');
    await expect(window).toBeHidden();
    await expect(panel).toHaveCount(0);
    await expect(page.locator('body')).toHaveAttribute('data-fixture-window-aborted', 'true');
    await expect(page.locator('body')).toHaveAttribute('data-fixture-editor-cleanup', 'true');
    expect(await page.evaluate(() => document.fonts.load('16px "fixture.editor-UI"').then(faces => faces.length > 0))).toBe(false);

    await prompt.click();
    await open.click();
    await expect(window).toBeVisible();
    await page.context().setOffline(true);
    await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'reconnecting');
    await expect(window).toBeHidden();
    await expect(panel).toHaveCount(0);
    await page.context().setOffline(false);
    await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
    await expect(prompt).toBeVisible();
  } finally {
    await page.context().setOffline(false);
    if (observer.connection.isOpen) await observer.leave();
  }
});
