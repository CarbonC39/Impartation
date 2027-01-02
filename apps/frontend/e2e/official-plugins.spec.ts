import { test, expect, type Page } from '@playwright/test';
import { Client, type Room } from '@colyseus/sdk';
import { DEFAULT_APPEARANCE, type SpaceProtocol } from '@impartation/shared';

const E2E_PASSWORD = 'e2e-workspace-password';
const OFFICIAL_PLUGINS_MAP = 'official-plugins';
const RANDOM_ZONE_ID = 'dice-table';
const JUKEBOX_ZONE_ID = 'e2e-jukebox';
const RANDOM_PANEL = '#plugin-panel-random';
const JUKEBOX_PANEL = '#plugin-panel-jukebox';

// Track titles derived from the silent PCM WAV fixtures created in world-fixture.ts.
const SHORT_TRACK_A = '01-dawn';
const SHORT_TRACK_B = '02-dusk';
const LONG_TRACK = '03-ambient';
const SHORT_TRACK_DURATION_MS = 3_000;
const LONG_TRACK_DURATION_S = 20;
const LATE_JOIN_CLOCK_SKEW_MS = 30_000;
const LATE_JOIN_DELAY_MS = 30_000;
const LATE_JOIN_MAX_DRIFT_S = 1;

let accountSequence = 0;
function nextUsername(): string {
  return `op${Date.now().toString(36)}${(++accountSequence).toString(36)}`;
}

interface TrackedAudioRecord {
  src: string;
  loop: boolean;
  paused: boolean;
  seeking: boolean;
  currentTime: number;
  readyState: number;
  volume: number;
}

interface AudioSpyWindow extends Window {
  __e2eAudioElements?: HTMLAudioElement[];
}

const caption = (page: Page, label: string) =>
  page.locator('#world-caption').filter({
    has: page.getByText(label, { exact: true }),
  });

async function installAudioSpy(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const spyWindow = window as AudioSpyWindow;
    spyWindow.__e2eAudioElements = [];
    const NativeAudio = window.Audio;
    const WrappedAudio = function (this: HTMLAudioElement, src?: string) {
      const element = new NativeAudio(src);
      spyWindow.__e2eAudioElements?.push(element);
      return element;
    } as unknown as typeof Audio;
    Object.setPrototypeOf(WrappedAudio, NativeAudio);
    WrappedAudio.prototype = NativeAudio.prototype;
    window.Audio = WrappedAudio;
  });
}

async function skewWallClock(page: Page, offsetMs: number): Promise<void> {
  await page.addInitScript((deltaMs: number) => {
    const nativeNow = Date.now.bind(Date);
    Date.now = () => nativeNow() + deltaMs;
  }, offsetMs);
}

async function readJukeboxAudio(page: Page): Promise<TrackedAudioRecord | null> {
  return page.evaluate(() => {
    const elements = (window as AudioSpyWindow).__e2eAudioElements ?? [];
    for (let index = elements.length - 1; index >= 0; index -= 1) {
      const element = elements[index]!;
      if (element.src.includes('/api/jukebox/official-e2e/')) {
        return {
          src: element.src,
          loop: element.loop,
          paused: element.paused,
          seeking: element.seeking,
          currentTime: element.currentTime,
          readyState: element.readyState,
          volume: element.volume,
        };
      }
    }
    return null;
  });
}

async function registerAndEnterOfficialMap(page: Page, displayName: string): Promise<string> {
  const origin = test.info().project.use.baseURL!;
  const username = nextUsername();
  const response = await page.request.post(new URL('/api/register', origin).toString(), {
    headers: { Origin: origin },
    data: { username, password: E2E_PASSWORD, displayName },
  });
  expect(response.status()).toBe(200);
  await page.goto('/');
  await expect(page.locator('#account-status')).toContainText(`@${username}`);
  await page.locator('#world-list [data-world="main"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
  await expect(page.locator('#game canvas')).toBeVisible();
  await page.locator('#map-navigation-toggle').click();
  await page.locator(`#map-navigation-list [data-quick-travel="${OFFICIAL_PLUGINS_MAP}"]`).click();
  await expect(page.locator('#game canvas')).toHaveAttribute('data-map-id', OFFICIAL_PLUGINS_MAP);
  const sessionId = await page.locator('#status').getAttribute('data-session-id');
  if (!sessionId) throw new Error('Connected session ID is missing');
  return sessionId;
}

async function observeMainSpace(): Promise<Room<SpaceProtocol>> {
  const endpoint = test.info().project.use.baseURL!;
  const username = nextUsername();
  const response = await fetch(endpoint + '/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: endpoint },
    body: JSON.stringify({ username, password: E2E_PASSWORD, displayName: 'E2EOfficialObserver' }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const room = await new Client(endpoint, { headers: { Cookie: cookie } }).joinOrCreate<SpaceProtocol>('space', {
    name: 'E2EOfficialObserver',
    avatar: 'mint',
    appearance: DEFAULT_APPEARANCE,
    spaceId: 'main',
  });
  room.onMessage('chat', () => {});
  if (!room.state?.players) {
    await new Promise<void>(resolve => room.onStateChange.once(() => resolve()));
  }
  return room;
}

async function walkToZone(
  page: Page,
  observer: Room<SpaceProtocol>,
  sessionId: string,
  key: 'a' | 'd' | 'w' | 's',
  targetZoneId: string,
): Promise<void> {
  await page.bringToFront();
  await page.locator('#game canvas').focus();
  await page.keyboard.down(key);
  try {
    await expect.poll(() => observer.state.players.get(sessionId)?.zoneId, { intervals: [25] }).toBe(targetZoneId);
  } finally {
    await page.keyboard.up(key);
  }
}

async function openZonePanel(page: Page, captionLabel: string, panelSelector: string): Promise<void> {
  const prompt = caption(page, captionLabel);
  await expect(prompt).toBeVisible();
  await prompt.click();
  await expect(page.locator(panelSelector)).toBeVisible();
}

async function closePanel(page: Page, panelSelector: string): Promise<void> {
  const panel = page.locator(panelSelector);
  await panel.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(panel).toHaveCount(0);
}

function trackRow(page: Page, title: string) {
  return page.locator(`${JUKEBOX_PANEL} .jukebox-track-row`).filter({
    has: page.locator('.jukebox-track-title', { hasText: title }),
  });
}

async function ensureJukeboxIdle(page: Page): Promise<void> {
  const stopBtn = page.locator(`${JUKEBOX_PANEL} button[data-jukebox-action="stop"]`);
  if (await stopBtn.count()) {
    await stopBtn.click();
    await expect(page.locator(`${JUKEBOX_PANEL} .jukebox-status`)).toHaveText('当前未播放');
  }
}

async function setJukeboxMode(page: Page, targetMode: 'shuffle' | 'loop'): Promise<void> {
  const modeBtn = page.locator(`${JUKEBOX_PANEL} button[data-jukebox-action="toggleMode"]`);
  await expect(modeBtn).toBeEnabled();
  const current = await modeBtn.getAttribute('data-mode');
  if (current !== targetMode) {
    await modeBtn.click();
    await expect(modeBtn).toHaveAttribute('data-mode', targetMode);
  }
}

test('two players open the real dice table and see the exact same roll result and history', async ({ page, browser }) => {
  test.setTimeout(45_000);
  const bob = await browser.newPage();
  const observer = await observeMainSpace();
  try {
    const aliceSession = await registerAndEnterOfficialMap(page, '骰子甲');
    const bobSession = await registerAndEnterOfficialMap(bob, '骰子乙');

    await walkToZone(page, observer, aliceSession, 'a', RANDOM_ZONE_ID);
    await walkToZone(bob, observer, bobSession, 'a', RANDOM_ZONE_ID);

    await openZonePanel(page, '掷骰子', RANDOM_PANEL);
    await openZonePanel(bob, '掷骰子', RANDOM_PANEL);

    const alicePanel = page.locator(RANDOM_PANEL);
    const bobPanel = bob.locator(RANDOM_PANEL);
    await expect(alicePanel.locator('.random-plugin-primary')).toBeEnabled();
    await expect(bobPanel.locator('.random-plugin-primary')).toBeEnabled();

    const initialCount = Number((await alicePanel.locator('.random-plugin-history-count').textContent()) ?? '0');
    if (initialCount === 0) {
      await expect(alicePanel.locator('.random-plugin-total')).toHaveCount(0);
      await expect(alicePanel.locator('.random-plugin-primary')).toContainText('掷骰子');
    }

    // Player A rolls the zero-config default D6 table.
    await alicePanel.locator('.random-plugin-primary').click();
    await expect(alicePanel.locator('.random-plugin-actor')).toHaveText('骰子甲刚刚掷出');
    await expect(bobPanel.locator('.random-plugin-actor')).toHaveText('骰子甲刚刚掷出');

    const aliceFirstTotal = (await alicePanel.locator('.random-plugin-total').textContent())?.trim() ?? '';
    expect(aliceFirstTotal).toMatch(/^[1-6] 点$/);
    await expect(bobPanel.locator('.random-plugin-total')).toHaveText(aliceFirstTotal);

    const firstDigit = aliceFirstTotal.replace(/\D+/g, '');
    const expectedCountAfterAlice = Math.min(20, initialCount + 1);
    const expectedCountAfterBob = Math.min(20, initialCount + 2);
    await expect(alicePanel.locator('.random-plugin-history-count')).toHaveText(String(expectedCountAfterAlice));
    await expect(bobPanel.locator('.random-plugin-history-count')).toHaveText(String(expectedCountAfterAlice));

    // Player B rolls next; both see the same newest result without duplicating the first entry.
    await bobPanel.locator('.random-plugin-primary').click();
    await expect(alicePanel.locator('.random-plugin-actor')).toHaveText('骰子乙刚刚掷出');
    await expect(bobPanel.locator('.random-plugin-actor')).toHaveText('骰子乙刚刚掷出');

    const bobSecondTotal = (await bobPanel.locator('.random-plugin-total').textContent())?.trim() ?? '';
    expect(bobSecondTotal).toMatch(/^[1-6] 点$/);
    await expect(alicePanel.locator('.random-plugin-total')).toHaveText(bobSecondTotal);

    const secondDigit = bobSecondTotal.replace(/\D+/g, '');
    await expect(alicePanel.locator('.random-plugin-history-count')).toHaveText(String(expectedCountAfterBob));
    await expect(bobPanel.locator('.random-plugin-history-count')).toHaveText(String(expectedCountAfterBob));

    await alicePanel.locator('.random-plugin-history-toggle').click();
    await bobPanel.locator('.random-plugin-history-toggle').click();

    const aliceItems = alicePanel.locator('.random-plugin-history-item');
    const bobItems = bobPanel.locator('.random-plugin-history-item');
    await expect(aliceItems.nth(0).locator('.random-plugin-history-result')).toHaveText(secondDigit);
    await expect(aliceItems.nth(0).locator('.random-plugin-history-meta')).toContainText('骰子乙');
    await expect(aliceItems.nth(1).locator('.random-plugin-history-result')).toHaveText(firstDigit);
    await expect(aliceItems.nth(1).locator('.random-plugin-history-meta')).toContainText('骰子甲');

    await expect(bobItems.nth(0).locator('.random-plugin-history-result')).toHaveText(secondDigit);
    await expect(bobItems.nth(0).locator('.random-plugin-history-meta')).toContainText('骰子乙');
    await expect(bobItems.nth(1).locator('.random-plugin-history-result')).toHaveText(firstDigit);
    await expect(bobItems.nth(1).locator('.random-plugin-history-meta')).toContainText('骰子甲');

    // Closing one player's panel leaves the other player's panel intact.
    await closePanel(bob, RANDOM_PANEL);
    await expect(alicePanel.locator('.random-plugin-total')).toHaveText(bobSecondTotal);
  } finally {
    if (observer.connection.isOpen) await observer.leave();
    await bob.close();
  }
});

test('jukebox syncs a late-joining listener to the live playback position despite wall-clock skew', async ({ page, browser }) => {
  test.setTimeout(85_000);
  await installAudioSpy(page);
  const bob = await browser.newPage();
  await installAudioSpy(bob);
  // Simulate a 30s local wall-clock offset on the late-joining device; sync must rely on server time.
  await skewWallClock(bob, LATE_JOIN_CLOCK_SKEW_MS);
  const observer = await observeMainSpace();
  try {
    const aliceSession = await registerAndEnterOfficialMap(page, '点歌甲');
    await walkToZone(page, observer, aliceSession, 'd', JUKEBOX_ZONE_ID);
    await openZonePanel(page, '点唱机', JUKEBOX_PANEL);

    const alicePanel = page.locator(JUKEBOX_PANEL);
    await expect(alicePanel.locator('.jukebox-catalog-count')).toHaveText('3 首');
    await ensureJukeboxIdle(page);
    await setJukeboxMode(page, 'loop');

    await trackRow(page, LONG_TRACK).locator('button[data-track-id]').click();
    await expect(alicePanel.locator('.jukebox-status')).toHaveText(`正在播放 · ${LONG_TRACK}`);
    await expect(alicePanel.locator('.jukebox-meta')).toContainText('点歌甲点播');

    // Wait until Alice's audio is loaded and actively playing before counting the 30s delay.
    await expect.poll(async () => {
      const audio = await readJukeboxAudio(page);
      return audio && audio.readyState >= 2 && !audio.paused && !audio.seeking && audio.currentTime > 0
        ? audio
        : null;
    }, { timeout: 10_000, intervals: [100] }).not.toBeNull();
    const aliceAudioAtStart = await readJukeboxAudio(page);
    expect(aliceAudioAtStart).not.toBeNull();
    expect(aliceAudioAtStart!.loop).toBe(true);
    expect(aliceAudioAtStart!.paused).toBe(false);
    expect(aliceAudioAtStart!.readyState).toBeGreaterThanOrEqual(2);

    // Wait a full 30s using a monotonic clock; the 20s track wraps around at least once.
    // Do not poll currentTime/UI time >= 30 because looping resets both modulo 20s.
    const playbackStartMs = performance.now();
    let maxSeenTime = aliceAudioAtStart!.currentTime;
    let wrappedOnce = false;
    while (performance.now() - playbackStartMs < LATE_JOIN_DELAY_MS) {
      const remainingMs = LATE_JOIN_DELAY_MS - (performance.now() - playbackStartMs);
      await page.waitForTimeout(Math.min(1_000, Math.max(50, Math.ceil(remainingMs))));
      const sample = await readJukeboxAudio(page);
      if (sample && sample.readyState >= 2 && !sample.paused && !sample.seeking) {
        if (sample.currentTime + 1 < maxSeenTime) {
          wrappedOnce = true;
        }
        if (sample.currentTime > maxSeenTime) {
          maxSeenTime = sample.currentTime;
        }
      }
    }
    expect(performance.now() - playbackStartMs).toBeGreaterThanOrEqual(LATE_JOIN_DELAY_MS);
    expect(wrappedOnce).toBe(true);

    const aliceAudioBeforeJoin = await readJukeboxAudio(page);
    expect(aliceAudioBeforeJoin).not.toBeNull();
    expect(aliceAudioBeforeJoin!.loop).toBe(true);
    expect(aliceAudioBeforeJoin!.paused).toBe(false);
    expect(aliceAudioBeforeJoin!.readyState).toBeGreaterThanOrEqual(2);

    // Bob joins late and travels straight to the official-plugins map (already inside radiusTiles = 12).
    const bobAudioResponse = bob.waitForResponse(
      response => response.url().includes('/api/jukebox/official-e2e/') && response.ok(),
    );
    const bobSession = await registerAndEnterOfficialMap(bob, '晚到乙');
    await bobAudioResponse;

    // Wait until both audio elements are loaded, actively playing, and settled after Bob's initial seek.
    await expect.poll(async () => {
      const [aliceAudio, bobAudio] = await Promise.all([readJukeboxAudio(page), readJukeboxAudio(bob)]);
      return aliceAudio
        && bobAudio
        && aliceAudio.readyState >= 2
        && bobAudio.readyState >= 2
        && !aliceAudio.paused
        && !bobAudio.paused
        && !aliceAudio.seeking
        && !bobAudio.seeking
        && bobAudio.currentTime > 0
        ? { aliceAudio, bobAudio }
        : null;
    }, { timeout: 15_000, intervals: [100] }).not.toBeNull();

    const [aliceNow, bobNow] = await Promise.all([readJukeboxAudio(page), readJukeboxAudio(bob)]);
    expect(aliceNow).not.toBeNull();
    expect(bobNow).not.toBeNull();
    expect(aliceNow!.readyState).toBeGreaterThanOrEqual(2);
    expect(bobNow!.readyState).toBeGreaterThanOrEqual(2);
    expect(aliceNow!.paused).toBe(false);
    expect(bobNow!.paused).toBe(false);
    expect(bobNow!.seeking).toBe(false);
    expect(bobNow!.src).toBe(aliceNow!.src);
    expect(bobNow!.loop).toBe(true);
    const rawDrift = Math.abs(bobNow!.currentTime - aliceNow!.currentTime) % LONG_TRACK_DURATION_S;
    const circularDrift = Math.min(rawDrift, LONG_TRACK_DURATION_S - rawDrift);
    expect(circularDrift).toBeLessThanOrEqual(LATE_JOIN_MAX_DRIFT_S);

    // Opening the panel shows the live track without interrupting playback.
    await walkToZone(bob, observer, bobSession, 'd', JUKEBOX_ZONE_ID);
    await openZonePanel(bob, '点唱机', JUKEBOX_PANEL);
    const bobPanel = bob.locator(JUKEBOX_PANEL);
    await expect(bobPanel.locator('.jukebox-status')).toHaveText(`正在播放 · ${LONG_TRACK}`);
    await expect(bobPanel.locator('.jukebox-meta')).toContainText('点歌甲点播');
    await expect(trackRow(bob, LONG_TRACK).locator('button[data-track-id]')).toBeDisabled();
    await expect(trackRow(bob, LONG_TRACK).locator('button[data-track-id]')).toHaveText('播放中');

    await bobPanel.locator('button[data-jukebox-action="stop"]').click();
    await expect(alicePanel.locator('.jukebox-status')).toHaveText('当前未播放');
    await expect(bobPanel.locator('.jukebox-status')).toHaveText('当前未播放');
  } finally {
    if (observer.connection.isOpen) await observer.leave();
    await bob.close();
  }
});

test('jukebox auto-advances through two shuffle rounds after the requester closes the panel and leaves the zone', async ({ page, browser }) => {
  // Two full rounds over 3s + 3s + 20s take 52s of playback plus setup/transition overhead.
  test.setTimeout(90_000);
  await installAudioSpy(page);
  const bob = await browser.newPage();
  await installAudioSpy(bob);
  const observer = await observeMainSpace();
  try {
    const aliceSession = await registerAndEnterOfficialMap(page, '点歌者');
    const bobSession = await registerAndEnterOfficialMap(bob, '留守听众');

    await walkToZone(page, observer, aliceSession, 'd', JUKEBOX_ZONE_ID);
    await walkToZone(bob, observer, bobSession, 'd', JUKEBOX_ZONE_ID);

    await openZonePanel(page, '点唱机', JUKEBOX_PANEL);
    await openZonePanel(bob, '点唱机', JUKEBOX_PANEL);

    const alicePanel = page.locator(JUKEBOX_PANEL);
    const bobPanel = bob.locator(JUKEBOX_PANEL);
    await expect(alicePanel.locator('.jukebox-catalog-count')).toHaveText('3 首');
    await ensureJukeboxIdle(page);
    await setJukeboxMode(page, 'shuffle');

    await trackRow(page, SHORT_TRACK_A).locator('button[data-track-id]').click();
    await expect(alicePanel.locator('.jukebox-status')).toHaveText(`正在播放 · ${SHORT_TRACK_A}`);
    await expect(bobPanel.locator('.jukebox-status')).toHaveText(`正在播放 · ${SHORT_TRACK_A}`);
    await expect(bobPanel.locator('.jukebox-meta')).toContainText('点歌者点播');

    await expect.poll(async () => (await readJukeboxAudio(bob))?.src ?? '', {
      timeout: 10_000,
      intervals: [100],
    }).toContain('/api/jukebox/official-e2e/');
    const initialSrc = (await readJukeboxAudio(bob))!.src;

    // Requester closes the panel and walks out of the zone; playback must keep advancing on the server.
    await closePanel(page, JUKEBOX_PANEL);
    await page.bringToFront();
    await page.locator('#game canvas').focus();
    await page.keyboard.down('a');
    try {
      await expect.poll(() => observer.state.players.get(aliceSession)?.zoneId ?? '', {
        intervals: [25],
      }).not.toBe(JUKEBOX_ZONE_ID);
    } finally {
      await page.keyboard.up('a');
    }

    // Observe both complete 3-track shuffle rounds and the start of round 3 (7 tracks total).
    const allTracks = new Set([SHORT_TRACK_A, SHORT_TRACK_B, LONG_TRACK]);
    const played: string[] = [SHORT_TRACK_A];
    let previousTitle = SHORT_TRACK_A;
    let previousSrc = initialSrc;

    while (played.length < allTracks.size * 2 + 1) {
      const stepTimeoutMs = previousTitle === LONG_TRACK
        ? LONG_TRACK_DURATION_S * 1_000 + 12_000
        : SHORT_TRACK_DURATION_MS + 12_000;
      let nextTitle = '';
      await expect.poll(async () => {
        const statusText = (await bobPanel.locator('.jukebox-status').textContent())?.trim() ?? '';
        const match = statusText.match(/^正在播放 · (.+)$/);
        const title = match?.[1] ?? '';
        if (title && title !== previousTitle) {
          nextTitle = title;
          return title;
        }
        return '';
      }, { timeout: stepTimeoutMs, intervals: [100] }).not.toBe('');

      expect(allTracks.has(nextTitle)).toBe(true);
      expect(nextTitle).not.toBe(previousTitle);
      await expect(bobPanel.locator('.jukebox-meta')).toContainText('随机播放');

      await expect.poll(async () => (await readJukeboxAudio(bob))?.src ?? '', {
        timeout: 10_000,
        intervals: [100],
      }).not.toBe(previousSrc);
      const currentAudio = await readJukeboxAudio(bob);
      expect(currentAudio).not.toBeNull();
      expect(currentAudio!.src).toContain('/api/jukebox/official-e2e/');
      expect(currentAudio!.src).not.toBe(previousSrc);

      played.push(nextTitle);
      previousTitle = nextTitle;
      previousSrc = currentAudio!.src;
    }

    const round1 = played.slice(0, allTracks.size);
    const round2 = played.slice(allTracks.size, allTracks.size * 2);
    expect(new Set(round1).size).toBe(allTracks.size);
    expect(new Set(round2).size).toBe(allTracks.size);
    for (let index = 1; index < played.length; index += 1) {
      expect(played[index]).not.toBe(played[index - 1]);
    }

    await bobPanel.locator('button[data-jukebox-action="stop"]').click();
    await expect(bobPanel.locator('.jukebox-status')).toHaveText('当前未播放');
  } finally {
    if (observer.connection.isOpen) await observer.leave();
    await bob.close();
  }
});
