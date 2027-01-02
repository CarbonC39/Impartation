import { expect, test, type Locator, type Page } from '@playwright/test';
import type Phaser from 'phaser';
import type { WorldRegistry } from '@impartation/shared';
import type { SpaceScene } from '../src/SpaceScene';

const PASSWORD = 'e2e-workspace-password';
let accountSequence = 0;

type AnimationFrame = { tileid: number; duration: number };
type TiledLayer = { name: string; type: string; [key: string]: unknown };
type RenderTileset = { name: string; image?: string; tiles?: { id: number; animation: AnimationFrame[] }[]; [key: string]: unknown };
type RenderMap = { version?: string; tilewidth: number; tileheight: number; layers: TiledLayer[]; tilesets: RenderTileset[] };
type RenderingWindow = Window & { sceneUnderTest?: SpaceScene };
type TestIdentity = { username: string };

function username() { return `tileanim${Date.now().toString(36)}${(++accountSequence).toString(36)}`; }

async function createAccount(page: Page): Promise<TestIdentity> {
  const baseURL = test.info().project.use.baseURL!;
  const name = username();
  const response = await page.request.post(new URL('/api/register', baseURL).toString(), {
    headers: { Origin: baseURL }, data: { username: name, password: PASSWORD, displayName: 'TileAnimation' },
  });
  expect(response.status()).toBe(200);
  return { username: name };
}

async function installAnimationMap(page: Page) {
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 192; canvas.height = 96;
    const context = canvas.getContext('2d')!;
    const colors = ['#494949', '#676767', '#df2473', '#2244ee', '#18a84a', '#f1aa22', '#808080', '#a0a0a0', '#b0b0b0', '#c21d37', '#15cfcf'];
    for (let id = 0; id < 72; id++) {
      context.fillStyle = colors[id] ?? '#393939';
      context.fillRect((id % 12) * 16, Math.floor(id / 12) * 16, 16, 16);
    }
    return canvas.toDataURL('image/png').split(',')[1]!;
  });

  await page.route('**/api/world', async route => {
    const response = await route.fetch();
    const registry = await response.json() as WorldRegistry;
    const world = registry.maps.find(map => map.id === 'workspace')!.world;
    // Keep the variant probe inside the private-area mask's clear region.
    const privateArea = world.zones.find(zone => zone.id === '30')!;
    privateArea.width = 160;
    // A seated player's desk must win even when a web prop shares its bounds.
    const desk = world.variantTargets.find(target => target.id === '90')!;
    Object.assign(world.zones.find(zone => zone.id === 'selector-web')!.visual!, { x: desk.x, y: desk.y });
    // Keep the timer away from the area center to catch fallback anchoring.
    world.zones.find(zone => zone.id === 'focus-corner')!.visual!.x = 168;
    const visual = { x: 336, y: 368, width: 32, height: 32, gid: 1 };
    world.zones.push(...['overlap-a', 'overlap-b'].map(id => ({ id, kind: 'board', resourceId: id, properties: {}, visual: { ...visual }, x: 336, y: 368, width: 32, height: 32 })),
      { id: 'overlap-wardrobe', kind: 'wardrobe', resourceId: '', properties: {}, visual: { ...visual }, x: 336, y: 368, width: 32, height: 32 });
    await route.fulfill({ response, json: registry });
  });
  await page.route('**/api/maps/workspace/map.json', async route => {
    const response = await route.fetch();
    const map = await response.json() as RenderMap;
    map.version = '1.10';
    const ground = map.layers.find(layer => layer.name === 'floor' && layer.type === 'tilelayer');
    if (!ground || !Array.isArray(ground.data)) throw new Error('Expected the fixture floor tile layer');
    const width = Number(ground.width);
    const height = Number(ground.height);
    const makeLayer = (name: string, properties: { name: string; type: string; value: boolean | number }[], cells: { x: number; y: number; gid: number }[]): TiledLayer => {
      const data = Array<number>(width * height).fill(0);
      for (const cell of cells) data[cell.y * width + cell.x] = cell.gid;
      return { id: 100 + map.layers.length, name, type: 'tilelayer', width, height, visible: true, opacity: 1, x: 0, y: 0, data,
        properties: properties.map(property => ({ ...property })) };
    };
    map.layers.push(
      makeLayer('wall-underlayer', [{ name: 'ySort', type: 'bool', value: true }], [
        ...[23, 24, 25].flatMap(y => [{ x: 26, y, gid: 2 }, { x: 27, y, gid: 2 }]),
      ]),
      makeLayer('sorted-probe', [{ name: 'ySort', type: 'bool', value: true }], [{ x: 18, y: 24, gid: 7 }, { x: 23, y: 24, gid: 7 }, { x: 20, y: 24, gid: 7 }]),
      makeLayer('above-players-probe', [{ name: 'abovePlayers', type: 'bool', value: true }], [{ x: 19, y: 24, gid: 7 }]),
      makeLayer('animated-probe', [], [{ x: 30, y: 18, gid: 7 }, { x: 28, y: 22, gid: 10 }]),
      { ...makeLayer('shifted-sort-probe', [{ name: 'ySort', type: 'bool', value: true }], [{ x: 23, y: 24, gid: 5 }]), offsety: 8 },
      { ...makeLayer('raised-sort-probe', [{ name: 'ySort', type: 'bool', value: true },
        { name: 'sortOffsetY', type: 'float', value: 0.5 }], [{ x: 20, y: 24, gid: 5 }]), offsety: -8 },
      { ...makeLayer('hanging-positive', [{ name: 'ySort', type: 'bool', value: true }], [{ x: 26, y: 24, gid: 5 }]), offsety: 8 },
      { ...makeLayer('hanging-negative', [{ name: 'ySort', type: 'bool', value: true }], [{ x: 27, y: 24, gid: 5 }]), offsety: -8 },
    );
    // Exercise both axes, fractional and multi-tile offsets, and nested group accumulation.
    for (const [index, [dx, dy]] of [[-24, -24], [-8, 8], [8, -8], [24, 24], [0.5, -0.5], [0, 0]].entries()) {
      const probe = makeLayer(`offset-matrix-${index}`, [{ name: 'ySort', type: 'bool', value: true }], [{ x: 24, y: 24, gid: 5 }]);
      map.layers.push({ name: `offset-group-${index}`, type: 'group', x: 2, y: 3, offsetx: dx / 2, offsety: dy / 2,
        opacity: 1, visible: true, layers: [{ name: 'nested', type: 'group', x: -2, y: -3, offsetx: dx / 2, offsety: dy / 2,
          opacity: 1, visible: true, layers: [{ ...probe, x: 1, y: -1 }] }] });
    }
    const tileset = map.tilesets[0];
    if (!tileset) throw new Error('Expected one atlas tileset');
    tileset.tiles = [
      { id: 6, animation: [{ tileid: 2, duration: 90 }, { tileid: 3, duration: 270 }] },
      { id: 7, animation: [{ tileid: 4, duration: 120 }, { tileid: 5, duration: 360 }] },
    ];
    await route.fulfill({ response, json: map });
  });
  await page.route('**/api/maps/workspace/assets/0', route => route.fulfill({
    contentType: 'image/png', body: Buffer.from(png, 'base64'),
  }));
}

async function captureScene(page: Page) {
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

async function enter(page: Page, canvasOnly: boolean) {
  if (canvasOnly) {
    await page.addInitScript(() => {
      const prototype = HTMLCanvasElement.prototype as unknown as {
        getContext: (this: HTMLCanvasElement, kind: string, ...args: unknown[]) => RenderingContext | null;
      };
      const nativeGetContext = prototype.getContext;
      prototype.getContext = function (kind, ...args) {
        if (kind === 'webgl' || kind === 'webgl2' || kind === 'experimental-webgl') return null;
        return nativeGetContext.call(this, kind, ...args);
      };
    });
  }
  await installAnimationMap(page);
  const account = await createAccount(page);
  await page.goto('/');
  await expect(page.locator('#account-status')).toContainText(`@${account.username}`);
  await captureScene(page);
  await page.locator('#world-list [data-world="main"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-connection-state', 'connected');
  await expect(page.locator('#game canvas')).toBeVisible();
  await page.waitForFunction(() => Boolean((window as RenderingWindow).sceneUnderTest));
}

async function pixelAtWorld(page: Page, x: number, y: number): Promise<string> {
  const color = await page.evaluate(({ worldX, worldY }) => new Promise<number[]>((resolve, reject) => {
    const scene = (window as RenderingWindow).sceneUnderTest;
    if (!scene) { reject(new Error('Scene missing')); return; }
    const point = scene.cameras.main.getViewMatrix().transformPoint(worldX, worldY);
    scene.game.renderer.snapshotPixel(Math.round(point.x), Math.round(point.y), pixel => {
      if ('red' in pixel) resolve([pixel.red, pixel.green, pixel.blue]);
      else reject(new Error('Expected an RGB pixel'));
    });
  }), { worldX: x, worldY: y });
  return color.join(',');
}

async function expectBothAnimationFrames(page: Page, point: { x: number; y: number }, colors: [string, string]) {
  const seen = new Set<string>();
  for (let sample = 0; sample < 44; sample++) {
    seen.add(await pixelAtWorld(page, point.x, point.y));
    await page.waitForTimeout(25);
  }
  expect([...seen]).toContain(colors[0]);
  expect([...seen]).toContain(colors[1]);
}

async function expectLayerOrdering(page: Page) {
  const depths = await page.evaluate(() => {
    const scene = (window as RenderingWindow).sceneUnderTest;
    if (!scene) throw new Error('Scene missing');
    const player = scene.children.getByName(scene['room'].sessionId) as Phaser.GameObjects.Sprite | null;
    const images = scene.children.list.filter(child => child.type === 'Image') as Phaser.GameObjects.Image[];
    const sorted = images.find(child => child.name.startsWith('__ySort_sorted-probe_24_18_'));
    const layers = scene.children.list.filter(child => child.type.startsWith('Tilemap')) as Phaser.Tilemaps.TilemapLayer[];
    const overlay = layers.find(child => child.layer.name === 'above-players-probe');
    const shifted = images.find(child => child.name.startsWith('__ySort_shifted-sort-probe_24_23_'));
    const raised = images.find(child => child.name.startsWith('__ySort_raised-sort-probe_24_20_'));
    if (!player || !sorted || !overlay || !shifted || !raised) throw new Error('Expected rendered player and depth probe layers');
    return { player: player.depth, sorted: sorted.depth, overlay: overlay.depth,
      shifted: shifted.depth, shiftedY: shifted.y, raised: raised.depth, raisedY: raised.y,
      sortedName: sorted.name, shiftedName: shifted.name, raisedName: raised.name };
  });
  expect(depths.sorted).toBeGreaterThan(depths.player);
  expect(depths.overlay).toBeGreaterThan(515);
  expect(depths.shiftedY).toBe(400);
  expect(depths.shifted).toBeGreaterThanOrEqual(400);
  expect(depths.shifted).toBeLessThan(416.1);
  expect(depths.raisedY).toBe(384);
  expect(depths.raised).toBeGreaterThanOrEqual(384.5);
  expect(depths.raised).toBeLessThan(400.6);
  const matrix = await page.evaluate(() => {
    const scene = (window as RenderingWindow).sceneUnderTest!;
    return scene.children.list.filter(child => child.type === 'Image')
      .map(child => child as Phaser.GameObjects.Image)
      .filter(child => /^__ySort_offset-group-\d+\/nested\/offset-matrix-\d+_24_24_/.test(child.name))
      .map(child => ({ name: child.name, x: child.x, y: child.y, depth: child.depth }));
  });
  expect(matrix.length).toBeGreaterThanOrEqual(6);
  for (const [index, [dx, dy]] of [[-24, -24], [-8, 8], [8, -8], [24, 24], [0.5, -0.5], [0, 0]].entries()) {
    const fragments = matrix.filter(fragment => fragment.name.startsWith(`__ySort_offset-group-${index}/nested/offset-matrix-${index}_`));
    expect(fragments.length).toBeGreaterThan(0);
    for (const fragment of fragments) {
      expect(fragment.x).toBe(408 + dx);
      expect(fragment.y).toBe(376 + dy);
      const band = Number(fragment.name.split('_').at(-1));
      expect(fragment.depth).toBeGreaterThanOrEqual((band + 1) * 16);
      expect(fragment.depth).toBeLessThan((band + 1) * 16 + 0.1);
    }
  }
  // The later authored layer wins the overlap while retaining its 8px visual shift.
  expect(await pixelAtWorld(page, 376, 396)).toBe('24,168,74');
  expect(await pixelAtWorld(page, 328, 388)).toBe('24,168,74');
  for (const point of [{ x: 424, y: 396 }, { x: 424, y: 404 }, { x: 440, y: 380 }, { x: 440, y: 388 }]) {
    expect(await pixelAtWorld(page, point.x, point.y)).toBe('24,168,74');
  }
}

// Stop on the first authoritative patch inside the tile. Waiting for a round trip
// through Playwright to release the key can overshoot a narrow target under WebGL.
async function walkIntoRoomTile(page: Page, top: number) {
  await page.evaluate(top => {
    const scene = (window as RenderingWindow).sceneUnderTest!;
    const room = scene['room'];
    const stopInside = () => {
      if ((room.state.players.get(room.sessionId)?.y ?? 0) <= top) return;
      room.onStateChange.remove(stopInside);
      scene.stopInput();
      room.send('input', { x: 0, y: 0 });
    };
    room.onStateChange(stopInside);
  }, top);
  await walkUntil(page, 's', 'y', top);
  await page.waitForFunction(top => {
    const room = (window as RenderingWindow).sceneUnderTest!['room'];
    const player = room.state.players.get(room.sessionId);
    return player?.motion === 'idle' && player.y > top && player.y < top + 16 && player.privateAreaId === '30';
  }, top);
}

async function sitAtAnimatedDesk(page: Page) {
  await walkIntoRoomTile(page, 448);
  const sat = await page.evaluate(() => {
    const scene = (window as RenderingWindow).sceneUnderTest!;
    return scene['room'].request('activateAction', { action: 'sit', anchorId: '20' });
  });
  expect(sat.ok, sat.message).toBe(true);
}

async function selectAnimatedVariant(page: Page) {
  await sitAtAnimatedDesk(page);
  await expect(page.locator('#variant-selector-panel')).toBeVisible();
  await page.waitForTimeout(550);
  await page.locator('#variant-choices [data-variant="computer"]').click();
  await expect.poll(() => page.evaluate(() => {
    const scene = (window as RenderingWindow).sceneUnderTest!;
    return scene['room'].state.worldObjects.get('workspace')?.objects.get('90')?.variant;
  })).toBe('computer');
}

async function dragBy(page: Page, handle: Locator, x: number, y: number) {
  await expect(handle).toBeVisible();
  const bounds = (await handle.boundingBox())!;
  const start = { x: bounds.x + 8, y: bounds.y + bounds.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + x, start.y + y, { steps: 5 });
  await page.mouse.up();
}

async function screenPoint(page: Page, x: number, y: number) {
  return page.evaluate(({ x, y }) => {
    const scene = (window as RenderingWindow).sceneUnderTest!;
    const camera = scene.cameras.main;
    const canvas = scene.getCanvas()!.getBoundingClientRect();
    const point = camera.getViewMatrix().transformPoint(x, y);
    return { x: canvas.left + point.x * canvas.width / camera.width, y: canvas.top + point.y * canvas.height / camera.height };
  }, { x, y });
}

async function moveCamera(page: Page, x: number, y: number, zoom?: number) {
  await page.evaluate(({ x, y, zoom }) => {
    const camera = (window as RenderingWindow).sceneUnderTest!.cameras.main;
    camera.stopFollow().removeBounds();
    if (zoom !== undefined) camera.setZoom(zoom);
    camera.setScroll(x, y);
    return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }, { x, y, zoom });
}

async function walkUntil(page: Page, key: string, axis: 'x' | 'y', at: number) {
  await page.locator('#game canvas').focus();
  await page.keyboard.down(key);
  try {
    await expect.poll(() => page.evaluate(axis => {
      const room = (window as RenderingWindow).sceneUnderTest!['room'];
      return room.state.players.get(room.sessionId)?.[axis];
    }, axis).then(value => value !== undefined && (key === 's' || key === 'd' ? value >= at : value <= at)),
    { intervals: [20] }).toBe(true);
  } finally {
    await page.keyboard.up(key);
  }
}

async function expectAnchored(
  page: Page, bubble: Locator, placement: 'above' | 'below', anchor: { x: number; y: number; width: number; height: number },
) {
  await expect(bubble).toHaveAttribute('data-placement', placement);
  await expect.poll(async () => {
    const [bounds, point] = await Promise.all([
      bubble.boundingBox(),
      screenPoint(page, anchor.x + anchor.width / 2, placement === 'above' ? anchor.y : anchor.y + anchor.height),
    ]);
    if (!bounds) return Infinity;
    return Math.abs(placement === 'above' ? point.y - (bounds.y + bounds.height) - 10 : bounds.y - point.y - 10);
  }).toBeLessThanOrEqual(1);
  await expect.poll(async () => {
    const [bounds, point, caret] = await Promise.all([
      bubble.boundingBox(),
      screenPoint(page, anchor.x + anchor.width / 2, anchor.y),
      bubble.evaluate(el => parseFloat(el.style.getPropertyValue('--bubble-caret-x'))),
    ]);
    if (!bounds) return Infinity;
    const offset = Math.max(18, Math.min(point.x - bounds.x, bounds.width - 18));
    return Math.abs(caret - offset);
  }).toBeLessThanOrEqual(1);
}

async function expectBottomFallback(page: Page, bubble: Locator) {
  await expect(bubble).toBeVisible();
  await expect(bubble).toHaveAttribute('data-placement', 'bottom');
  await expect.poll(async () => {
    const [bounds, caret, maxHeight, hud] = await Promise.all([
      bubble.boundingBox(),
      bubble.evaluate(el => el.style.getPropertyValue('--bubble-caret-x')),
      bubble.evaluate(el => el.style.maxHeight),
      page.evaluate(() => {
        const topbar = document.querySelector('.map-topbar')?.getBoundingClientRect().bottom ?? 0;
        const header = document.querySelector('.map-header')?.getBoundingClientRect().bottom ?? 0;
        return {
          safeTop: Math.max(topbar, header) + 8,
          width: document.documentElement.clientWidth,
          height: document.documentElement.clientHeight,
        };
      }),
    ]);
    if (!bounds) return false;
    return caret === '' && maxHeight !== '' &&
      bounds.width > 0 && bounds.height > 0 &&
      bounds.x >= 11 && bounds.y >= hud.safeTop - 1 &&
      bounds.x + bounds.width <= hud.width - 11 &&
      bounds.y + bounds.height <= hud.height - 11 &&
      Math.abs((bounds.y + bounds.height) - (hud.height - 12)) <= 1;
  }).toBe(true);
}

test('Tab and the cycle button select both boards and the wardrobe at the same position', async ({ page }) => {
  await enter(page, true);
  const canvas = page.locator('#game canvas');
  const cycle = page.getByRole('button', { name: '切换重叠目标' });
  const caption = page.locator('#world-caption');
  const board = page.locator('#board-panel');
  await expect(cycle).toHaveText('1/3 ⇄');
  await page.locator('#message').focus();
  await page.keyboard.press('Tab');
  await expect(canvas).toBeFocused();
  await expect(cycle).toHaveText('1/3 ⇄');
  await page.keyboard.press('e');
  await expect(board).toBeVisible();
  await expect(board).toHaveAttribute('data-zone-id', 'overlap-a');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  await expect(canvas).toBeFocused();
  await expect(cycle).toHaveText('2/3 ⇄');
  const overlap = await screenPoint(page, 342, 386);
  await page.mouse.click(overlap.x, overlap.y);
  await expect(board).toBeVisible();
  await expect(board).toHaveAttribute('data-zone-id', 'overlap-b');
  await page.keyboard.press('Escape');
  await cycle.click();
  await expect(cycle).toHaveText('3/3 ⇄');
  await expect(caption).toContainText('更衣处');
  await caption.click();
  await expect(page.locator('#avatar-screen')).toBeVisible();
  await expect(cycle).toBeHidden();
});

test.describe('touchscreen map targeting', () => {
  test.use({ hasTouch: true });
  test('a tap respects the selected overlapping prop', async ({ page }) => {
    await enter(page, true);
    const cycle = page.getByRole('button', { name: '切换重叠目标' });
    await cycle.tap();
    await expect(cycle).toHaveText('2/3 ⇄');
    const point = await screenPoint(page, 342, 386);
    await page.touchscreen.tap(point.x, point.y);
    await expect(page.locator('#board-panel')).toHaveAttribute('data-zone-id', 'overlap-b');
  });
});

test('Zen closes the surface and ignores map interactions until Escape', async ({ page }) => {
  await enter(page, true);
  await page.locator('#world-caption').click();
  await expect(page.locator('#board-panel')).toBeVisible();
  await page.locator('#zen-toggle').click();
  await expect(page.locator('#board-panel')).toHaveCount(0);
  await expect(page.locator('#world-caption-cycle')).toBeHidden();
  const point = await screenPoint(page, 340, 385);
  await page.mouse.click(point.x, point.y);
  await page.keyboard.press('e');
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.locator('#interaction-window-host section')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('#world-caption')).toBeVisible();
});

test('only the bound prop accepts clicks inside a large zone at 1280x720', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await enter(page, true);
  await walkUntil(page, 'a', 'x', 150);
  await expect(page.locator('#world-caption-cycle')).toBeHidden();
  const timer = page.locator('#timer-panel');
  const floor = await screenPoint(page, 144, 368);
  await page.mouse.click(floor.x, floor.y);
  await expect(page.locator('#game canvas')).not.toHaveCSS('cursor', 'pointer');
  await expect(timer).toBeHidden();
  const clock = await screenPoint(page, 176, 368);
  await page.mouse.move(clock.x, clock.y);
  await expect(page.locator('#game canvas')).toHaveCSS('cursor', 'pointer');
  await page.mouse.click(clock.x, clock.y);
  // At 1280x720 the expanded timer does not fit above or below the centered anchor, so it falls back to bottom.
  await expectBottomFallback(page, timer);
  await expect(timer.locator('#timer-primary')).toBeVisible();
  await moveCamera(page, 400, 0, 1);
  await expect(timer).toBeHidden();

  // In a taller viewport with room below the anchor, normal anchored placement is preserved.
  await page.setViewportSize({ width: 1280, height: 1080 });
  await expect.poll(() => page.evaluate(() => {
    const canvas = (window as RenderingWindow).sceneUnderTest?.getCanvas()?.getBoundingClientRect();
    return canvas ? canvas.height : 0;
  })).toBeGreaterThan(900);
  await moveCamera(page, 0, 240, 1);
  const tallerClock = await screenPoint(page, 176, 368);
  await page.mouse.click(tallerClock.x, tallerClock.y);
  await expectAnchored(page, timer, 'below', { x: 168, y: 360, width: 16, height: 16 });
  await expect.poll(() => timer.evaluate(el => el.style.maxHeight)).toBe('');
  await moveCamera(page, 400, 240, 1);
  await expect(timer).toBeHidden();
});

test('plugin exit cleans up within the leave buffer and invalidates a delayed open response', async ({ page }) => {
  let clientModuleRequests = 0;
  await page.route('**/api/plugins/web/client.js*', route => {
    clientModuleRequests += 1;
    return route.fulfill({
      contentType: 'application/javascript',
      body: `export default {
        entry() { return { title: '自定义入口' }; },
        mount(body, controls, ctx) {
          body.textContent = 'active';
          if (!document.body.dataset.cleaned) ctx.open().then(response => {
            controls.setTitle('stale');
            document.body.dataset.reply = response.ok ? 'success' : response.code;
          });
          return () => { document.body.dataset.cleaned = 'true'; };
        }
      };`,
    });
  });
  await enter(page, true);
  await walkUntil(page, 'd', 'x', 493);
  await walkUntil(page, 'w', 'y', 265);
  await page.evaluate(() => {
    type PluginWindow = RenderingWindow & { pluginOps?: string[] };
    const win = window as PluginWindow;
    win.pluginOps = [];
    const room = win.sceneUnderTest!['room'];
    room.request = new Proxy(room.request, {
      apply(target, receiver, args) {
        if (args[0] === 'plugin:request') {
          const op = (args[1] as { op?: string } | undefined)?.op;
          if (op) win.pluginOps!.push(op);
          if (op === 'open') {
            return new Promise(resolve => window.addEventListener('release-open', () => resolve({ ok: true }), { once: true }));
          }
        }
        return Reflect.apply(target, receiver, args);
      },
    });
  });
  const caption = page.locator('#world-caption');
  await expect(caption).toHaveText(/E\s*文档/);
  expect(clientModuleRequests).toBe(0);
  await caption.click();
  const panel = page.locator('#plugin-panel-web');
  await expect(panel).toBeVisible();
  await expect(panel.getByText('active', { exact: true })).toBeVisible();
  await expect(panel).toHaveAttribute('aria-label', '自定义入口');
  await expect(panel.locator('.interaction-surface-status')).toBeHidden();
  expect(clientModuleRequests).toBe(1);
  await expect.poll(() => page.evaluate(() => (window as RenderingWindow & { pluginOps?: string[] }).pluginOps ?? []))
    .toContain('open');
  await walkUntil(page, 'a', 'x', 479);
  await expect(panel).toHaveCount(0);
  await expect(page.locator('body')).toHaveAttribute('data-cleaned', 'true');
  await expect.poll(() => page.evaluate(() => (window as RenderingWindow & { pluginOps?: string[] }).pluginOps ?? []))
    .toContain('close');
  await page.waitForFunction(() => {
    const room = (window as RenderingWindow).sceneUnderTest!['room'];
    const player = room.state.players.get(room.sessionId);
    return player?.motion === 'idle' && player.x > 456 && player.x < 480;
  });
  await walkUntil(page, 'd', 'x', 484);
  await expect(caption).toHaveText(/E\s*文档/);
  await caption.click();
  await expect(panel).toBeVisible();
  await expect(panel.getByText('active', { exact: true })).toBeVisible();
  await expect(panel).toHaveAttribute('aria-label', '自定义入口');
  expect(clientModuleRequests).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event('release-open')));
  await expect(page.locator('body')).toHaveAttribute('data-reply', 'DISCONNECTED');
  await expect(panel).not.toHaveAttribute('aria-label', 'stale');
  await expect(panel).toHaveAttribute('aria-label', '自定义入口');
  await expect(panel.getByText('active', { exact: true })).toBeVisible();
});

test('one E press opens an anchored bubble that tracks the camera and detaches when dragged', async ({ page }) => {
  await enter(page, true);
  const canvas = page.locator('#game canvas');
  const caption = page.locator('#world-caption');
  const board = page.locator('#board-panel');
  const anchor = { x: 336, y: 368, width: 32, height: 32 };
  const waitForFrames = () => page.evaluate(() => new Promise<void>(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }));
  await expect(caption).toContainText('留言板');

  for (const modifier of ['Control', 'Meta', 'Alt']) {
    await canvas.focus();
    await page.keyboard.down(modifier);
    await page.keyboard.down('e');
    await waitForFrames();
    await page.keyboard.up('e');
    await page.keyboard.up(modifier);
    await expect(board).toBeHidden();
  }
  await page.locator('#message').focus();
  await page.keyboard.down('e');
  await canvas.focus();
  await waitForFrames();
  await page.keyboard.up('e');
  await expect(board).toBeHidden();

  await moveCamera(page, 0, -140, 1);
  await page.locator('#settings-toggle').click();
  await expect(page.locator('#settings-panel')).toBeVisible();
  await expect(page.locator('#settings-panel')).toHaveAttribute('open', '');
  await page.keyboard.press('e');
  await waitForFrames();
  await expect(board).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(page.locator('#settings-panel')).toBeHidden();
  await canvas.focus();
  await page.keyboard.down('e');
  await expectAnchored(page, board, 'above', anchor);
  await page.keyboard.down('e');
  await waitForFrames();
  await page.keyboard.up('e');
  await expect(board).toBeVisible();

  const initial = (await board.boundingBox())!;
  await moveCamera(page, -80, -80);
  await expectAnchored(page, board, 'above', anchor);
  await expect.poll(async () => (await board.boundingBox())?.x).toBe(initial.x + 80);
  await moveCamera(page, -80, 280);
  await expectAnchored(page, board, 'below', anchor);

  await dragBy(page, board.locator('header'), 2, 0);
  await expect(board).toHaveAttribute('data-placement', 'below');
  const before = (await board.boundingBox())!;
  await dragBy(page, board.locator('header'), 150, 100);
  await expect(board).toHaveAttribute('data-detached', 'true');
  await expect(board).not.toHaveAttribute('data-placement', /.+/);
  const detached = (await board.boundingBox())!;
  expect(detached.x).toBe(before.x + 150);
  expect(detached.y).toBe(before.y + 100);

  await moveCamera(page, 400, 400);
  await waitForFrames();
  expect(await board.boundingBox()).toEqual(detached);
  await page.setViewportSize({ width: 520, height: 640 });
  await expect.poll(async () => {
    const bounds = (await board.boundingBox())!;
    return bounds.x >= 8 && bounds.y >= 8 && bounds.x + bounds.width <= 512 && bounds.y + bounds.height <= 632;
  }).toBe(true);

  await walkUntil(page, 'd', 'x', 378);
  await expect(board).toBeVisible();
  await walkUntil(page, 'd', 'x', 394);
  await expect(board).toBeHidden();

  await walkUntil(page, 'a', 'x', 356);
  await moveCamera(page, 0, -140);
  await expect(caption).toContainText('留言板');
  await page.locator('#map-navigation-toggle').click();
  await caption.click();
  await expectAnchored(page, board, 'above', anchor);
  await expect(page.locator('#map-navigation-panel')).toBeHidden();
  await board.getByRole('button', { name: '关闭' }).click();
  await expect(board).toBeHidden();
});

test('attached bubbles collapse when space runs out or the anchor scrolls out of view', async ({ page }) => {
  await enter(page, true);
  const board = page.locator('#board-panel');
  const canvas = page.locator('#game canvas');
  const anchor = { x: 336, y: 368, width: 32, height: 32 };
  await moveCamera(page, 0, -140, 1);
  const target = await screenPoint(page, 340, 385);
  await page.mouse.move(target.x, target.y);
  await expect(canvas).toHaveCSS('cursor', 'pointer');
  await page.mouse.click(target.x, target.y);
  await expectAnchored(page, board, 'above', anchor);

  // The anchor still crosses the viewport, but each side has less room than the window needs.
  const viewport = page.viewportSize()!;
  const topbar = (await page.locator('.map-topbar').boundingBox())!;
  const anchorTop = topbar.y + topbar.height + 18;
  const zoom = (viewport.height - anchorTop - 22) / 32;
  await moveCamera(page, 352 - viewport.width / 2, 368 - viewport.height / 2 + (viewport.height / 2 - anchorTop) / zoom, zoom);
  await expectBottomFallback(page, board);

  // Returning to a viewport that can fit above restores anchored placement without reopening.
  await moveCamera(page, 0, -140, 1);
  await expectAnchored(page, board, 'above', anchor);
  await expect.poll(() => board.evaluate(el => el.style.maxHeight)).toBe('');

  await moveCamera(page, 400, 0);
  await expect(board).toBeHidden();

  await moveCamera(page, 0, -140);
  await page.locator('#world-caption').click();
  await expect(board).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(board).toBeHidden();
});

test('seated choices anchor to the desktop and close on standing, even after detaching', async ({ page }) => {
  await enter(page, true);
  await sitAtAnimatedDesk(page);
  const toolbar = page.getByRole('toolbar', { name: '图块选择' });
  await expectAnchored(page, toolbar, 'above', { x: 384, y: 432, width: 16, height: 16 });
  await page.keyboard.press('Escape');
  await expect(toolbar).toBeHidden();
  const desk = await screenPoint(page, 392, 440);
  await page.mouse.click(desk.x, desk.y);
  await expect(toolbar).toBeVisible();
  await expect(page.locator('#tool-window')).toBeHidden();
  const before = (await toolbar.boundingBox())!;
  await dragBy(page, toolbar.locator('.interaction-surface-grip'), -72, -90);
  await expect(toolbar).toHaveAttribute('data-detached', 'true');
  expect((await toolbar.boundingBox())!.y).toBe(before.y - 90);
  await toolbar.getByRole('button', { name: '电脑' }).click();
  await expect(toolbar.getByRole('button', { name: '电脑' })).toHaveAttribute('aria-pressed', 'true');
  await page.evaluate(async () => {
    const scene = (window as RenderingWindow).sceneUnderTest!;
    await scene['room'].request('cancelAction', {});
  });
  await expect(toolbar).toBeHidden();
});

test('taking a unique attachment removes its prompt and pointer target until returned', async ({ page }) => {
  await enter(page, true);
  await walkUntil(page, 'w', 'y', 363);
  await walkUntil(page, 'd', 'x', 429);
  const caption = page.locator('#world-caption');
  const canvas = page.locator('#game canvas');
  await expect(caption).toContainText('附件来源');
  await moveCamera(page, 0, -100, 1);
  const crown = await screenPoint(page, 440, 360);
  await page.mouse.click(crown.x, crown.y);
  await expect(page.locator('#attachment-clear')).toBeVisible();
  await expect(caption).toBeHidden();
  await expect(canvas).not.toHaveCSS('cursor', 'pointer');
  await page.locator('#attachment-clear').click();
  await expect(caption).toBeVisible();
  await page.mouse.move(crown.x, crown.y);
  await expect(canvas).toHaveCSS('cursor', 'pointer');
});

test('the private room object opens its member controls and closes when membership ends', async ({ page }) => {
  await enter(page, true);
  await walkIntoRoomTile(page, 480);
  await expect(page.locator('#world-caption-cycle')).toBeHidden();
  const caption = page.locator('#world-caption');
  await expect(caption).toContainText('私密房');
  const point = await screenPoint(page, 376, 488);
  await page.mouse.click(point.x, point.y);
  const room = page.locator('#private-area-panel');
  await expectAnchored(page, room, 'above', { x: 368, y: 480, width: 16, height: 16 });
  await expect(room.locator('#private-area-members')).toContainText('TileAnimation');
  await room.locator('#private-area-lock').click();
  await expect(room.locator('#private-area-lock')).toHaveText('解锁');
  await walkUntil(page, 's', 'y', 497);
  await expect(room).toBeHidden();
});

for (const renderer of ['WebGL', 'Canvas'] as const) {
  test(`${renderer} renders animated Tiled layers and variant targets, with authored depth ordering`, async ({ page }) => {
    test.setTimeout(30000);
    await enter(page, renderer === 'Canvas');
    await expect.poll(() => page.evaluate(() => (window as RenderingWindow).sceneUnderTest?.game.renderer.type))
      .toBe(renderer === 'Canvas' ? 1 : 2);

    // The fixture intentionally uses unequal frame durations for both layer and object animations.
    const frameDurations = await page.evaluate(() => {
      const scene = (window as RenderingWindow).sceneUnderTest;
      const animatedLayer = scene?.children.list.find(child => child.type.startsWith('Tilemap') &&
        (child as Phaser.Tilemaps.TilemapLayer).layer.name === 'animated-probe') as Phaser.Tilemaps.TilemapLayer | undefined;
      const animatedTile = animatedLayer?.getTileAt(30, 18);
      const tileset = animatedTile?.tileset;
      const layerData = tileset?.getTileData(7) as { animation?: { duration: number }[] } | undefined;
      const variantData = tileset?.getTileData(8) as { animation?: { duration: number }[] } | undefined;
      return [layerData?.animation?.map(frame => frame.duration), variantData?.animation?.map(frame => frame.duration)];
    });
    expect(frameDurations).toEqual([[90, 270], [120, 360]]);
    await expectLayerOrdering(page);
    // Attachment pixels must match the same global GID on a static layer, at zero-based pixel coordinates.
    expect(await pixelAtWorld(page, 440, 360)).toBe('194,29,55');
    expect(await pixelAtWorld(page, 456, 360)).toBe('194,29,55');
    expect(await pixelAtWorld(page, 424, 344)).toBe('73,73,73');
    const partDepths = await page.evaluate(() => {
      const scene = (window as RenderingWindow).sceneUnderTest!;
      const visual = scene['sprites'].get(scene['room'].sessionId)!;
      return [...visual.layers, visual.attachment].map(part => part.depth);
    });
    expect(new Set(partDepths).size).toBe(1);
    await expectBothAnimationFrames(page, { x: 488, y: 296 }, ['223,36,115', '34,68,238']);
    await expectBothAnimationFrames(page, { x: 296, y: 392 }, ['223,36,115', '34,68,238']);
    await expectBothAnimationFrames(page, { x: 312, y: 392 }, ['223,36,115', '34,68,238']);

    await selectAnimatedVariant(page);
    await expectBothAnimationFrames(page, { x: 392, y: 440 }, ['223,36,115', '34,68,238']);
  });
}
