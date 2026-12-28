import assert from 'node:assert/strict';
import { test } from 'node:test';
import { polygonArea, type WorldMap, type Zone } from '@impartation/shared';
import { FeelLabStore, approachCueModes, promptStyleModes } from '../../frontend/src/interactions/feelLab.js';
import {
  createTargets, distanceToArea, FocusTracker, primaryCandidate, zoneAnchorPoint, type TargetPlayer,
} from '../../frontend/src/interactions/targeting.js';

const rect = { x: 16, y: 16, width: 16, height: 16 };
const lobby: WorldMap = {
  width: 128, height: 128, tileSize: 16, spawns: { default: { x: 0, y: 0 } },
  actions: [], selectors: [], variantTargets: [], collisions: [], zones: [],
};
const compact: Zone = { ...rect, id: 'clipboard', kind: 'board', resourceId: 'notes', properties: {} };
const large: Zone = { ...compact, id: 'focus-corner', kind: 'pomodoro', x: 0, y: 0, width: 120, height: 120 };
const player: TargetPlayer = { x: 20, y: 25, facing: 'right', action: 'none' };
const config = new FeelLabStore().get();

test('feel settings default to instant hops and captions and recover retired preferences', () => {
  const store = new FeelLabStore({
    getItem: () => JSON.stringify({ approachCue: 'squash', dwellMs: 120, extraGlow: true, leavePaddingTiles: 2.5 }),
    setItem: () => {},
  });
  assert.deepEqual(config, {
    approachCue: 'hop', promptStyle: 'caption', dwellMs: 0, extraGlow: false,
    leavePaddingTiles: 1.5, surfaceStyle: 'modern',
  });
  assert.deepEqual(store.get(), { ...config, extraGlow: true, leavePaddingTiles: 2.5 });
  for (const approachCue of approachCueModes) {
    store.update({ approachCue });
    assert.equal(store.get().approachCue, approachCue);
  }
  for (const promptStyle of promptStyleModes) {
    store.update({ promptStyle });
    assert.equal(store.get().promptStyle, promptStyle);
  }
  for (const dwellMs of [0, 80, 160]) {
    store.update({ dwellMs });
    assert.equal(store.get().dwellMs, dwellMs);
  }
  store.reset();
  assert.deepEqual(store.get(), config);
});

test('distanceToArea measures rectangle corners and polygon edges, including concave cutouts', () => {
  assert.equal(distanceToArea(rect, player), 0);
  assert.equal(distanceToArea(rect, { x: 13, y: 36 }), 5);
  const concave = polygonArea([
    { x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 6 },
    { x: 6, y: 6 }, { x: 6, y: 20 }, { x: 0, y: 20 },
  ]);
  assert.equal(distanceToArea(concave, { x: 1, y: 15 }), 0);
  assert.equal(distanceToArea(concave, { x: 6, y: 15 }), 0);
  assert.equal(distanceToArea(concave, { x: 9, y: 13 }), 3);
  assert.equal(distanceToArea(concave, { x: 23, y: 10 }), 5);
});

test('compact props and reachable seats outrank large zones, with visual anchors and facing bias', () => {
  const prop = { ...compact, visual: { ...rect, x: 72, y: 50, gid: 156 } };
  const dock = { ...large, kind: 'privateArea', id: 'private-room' };
  const candidates = createTargets({ ...lobby, zones: [large, dock, prop] });
  assert.equal(candidates.length, 2);
  assert.equal(primaryCandidate(candidates, player, 16)?.key, 'zone:clipboard');
  assert.deepEqual(zoneAnchorPoint(prop), { x: 80, y: 50 });
  assert.deepEqual(zoneAnchorPoint(large), { x: 60, y: 0 });

  const overlap = createTargets({
    ...lobby, zones: [large, dock],
    actions: [
      { kind: 'action', id: 'chair-left', action: 'sit', x: 29, y: 25, offsetX: 0, offsetY: 0 },
      { kind: 'action', id: 'chair-right', action: 'sit', x: 35, y: 25, offsetX: 0, offsetY: 0 },
    ],
  });
  assert.equal(primaryCandidate(overlap, { ...player, x: 32 }, 16)?.key, 'seat:chair-right');
  assert.equal(primaryCandidate(overlap, { ...player, x: 32, facing: 'left' }, 16)?.key, 'seat:chair-left');
  assert.equal(primaryCandidate(overlap, { ...player, x: 32, facing: 'down' }, 16)?.key, 'seat:chair-left');
  assert.equal(primaryCandidate(overlap, { ...player, x: 32, action: 'sit' }, 16)?.key, 'zone:focus-corner');
});

test('focus waits out dwell, ignores pass-throughs, and supports instant focus', () => {
  const targets = createTargets({ ...lobby, zones: [compact] });
  const tracker = new FocusTracker();
  const update = (now: number, x = player.x, dwellMs = 80) =>
    tracker.update(targets, { ...player, x }, 16, now, { ...config, dwellMs });
  assert.equal(update(0).primaryTarget, undefined);
  assert.equal(update(79).shouldBounceTarget, undefined);
  assert.equal(update(80, 10).primaryTarget, undefined);
  assert.equal(update(150).primaryTarget, undefined);
  assert.equal(update(230).shouldBounceTarget, targets[0]);
  assert.equal(update(231).shouldBounceTarget, undefined);
  tracker.reset();
  assert.equal(update(300, player.x, config.dwellMs).shouldBounceTarget, targets[0]);
});

test('bounce hysteresis is per target and re-arms on distance or a sustained true exit', () => {
  const targets = createTargets({ ...lobby, zones: [compact, { ...compact, id: 'cup', x: 35 }] });
  const tracker = new FocusTracker();
  const update = (now: number, x: number) =>
    tracker.update(targets, { ...player, x }, 16, now, { ...config, dwellMs: 0 });
  assert.equal(update(0, 23).shouldBounceTarget?.key, 'zone:clipboard');
  assert.equal(update(20, 36).shouldBounceTarget?.key, 'zone:cup');
  assert.equal(update(40, 23).shouldBounceTarget, undefined);
  assert.equal(update(800, 23).shouldBounceTarget, undefined, 'standing inside never rearms');
  update(810, 34);
  update(1459, 34);
  assert.equal(update(1460, 23).shouldBounceTarget, undefined, 're-entry before a full exit interval resets the timer');
  update(1470, 34);
  update(2120, 34);
  assert.equal(update(2121, 23).shouldBounceTarget?.key, 'zone:clipboard');
  update(2130, 57);
  assert.equal(update(2140, 23).shouldBounceTarget?.key, 'zone:clipboard');
});
