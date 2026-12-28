import assert from 'node:assert/strict';
import { test } from 'node:test';
import { polygonArea, type WorldMap, type Zone } from '@impartation/shared';
import {
  areaSize, createTargets, distanceToArea, reachableCandidates, FocusTracker, primaryCandidate, zoneAnchorBox, type TargetPlayer,
} from '../../frontend/src/interactions/targeting.js';

const rect = { x: 16, y: 16, width: 16, height: 16 };
const lobby: WorldMap = {
  width: 128, height: 128, tileSize: 16, spawns: { default: { x: 0, y: 0 } },
  actions: [], selectors: [], variantTargets: [], collisions: [], zones: [],
};
const compact: Zone = { ...rect, id: 'clipboard', kind: 'board', resourceId: 'notes', properties: {} };
const large: Zone = { ...compact, id: 'focus-corner', kind: 'pomodoro', x: 0, y: 0, width: 120, height: 120 };
const player: TargetPlayer = { x: 20, y: 25, facing: 'right', action: 'none', privateAreaId: '' };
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
  const portal = { ...compact, kind: 'Portal', id: 'exit' };
  const candidates = createTargets({ ...lobby, zones: [large, dock, prop, portal] });
  assert.equal(candidates.length, 2);
  assert.equal(primaryCandidate(candidates, player, 16)?.key, 'zone:clipboard');
  assert.deepEqual(zoneAnchorBox(prop, 16), { x: 72, y: 50, width: 16, height: 16 });
  assert.deepEqual(zoneAnchorBox(large, 16), { x: 52, y: 52, width: 16, height: 16 });
  assert.deepEqual(candidates[1]?.center, { x: 80, y: 58 });
  assert.deepEqual(candidates[0]?.center, { x: 60, y: 60 });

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

test('room controls are tier zero and all seats anchor to their chair tiles', () => {
  const targets = createTargets({
    ...lobby,
    zones: [large, { ...large, id: 'control', kind: 'privateAreaControl' }],
    actions: [{ kind: 'action', id: 'chair', action: 'sit', x: 20, y: 22, offsetX: 0, offsetY: 0 }],
    selectors: [{
      kind: 'variantSelector', id: '1', name: 'desk-chair', x: 40, y: 40, action: 'sit',
      offsetX: 0, offsetY: 0, targetObjectId: '2', variants: ['empty'],
    }],
    variantTargets: [{ ...rect, id: '2', x: 64, y: 32, gid: 0, variants: { empty: 0 } }],
  });
  const control = targets.find(target => target.key === 'zone:control');
  const chair = targets.find(target => target.key === 'seat:chair');
  const selectorSeat = targets.find(target => target.key === 'seat:1');
  assert.equal(control?.tier, 0);
  assert.deepEqual(chair?.anchorBox, rect);
  assert.deepEqual(chair?.center, { x: 24, y: 24 });
  assert.equal(chair?.visualKey, undefined);
  assert.equal(selectorSeat?.kind, 'seat');
  assert.equal(selectorSeat.anchorBox, selectorSeat.tile);
  assert.deepEqual(selectorSeat.anchorBox, { ...rect, x: 32, y: 32 });
  assert.deepEqual(selectorSeat.center, { x: 40, y: 40 });
  assert.equal(selectorSeat.visualKey, undefined);
});

test('focus is immediate and clears as soon as a target is unreachable', () => {
  const targets = createTargets({ ...lobby, zones: [compact] });
  const tracker = new FocusTracker();
  assert.deepEqual(tracker.update(targets, player, 16, 0),
    { primaryTarget: targets[0], shouldBounceTarget: targets[0] });
  assert.equal(tracker.update(targets, player, 16, 1).shouldBounceTarget, undefined);
  assert.equal(tracker.update(targets, { ...player, x: 33 }, 16, 2).primaryTarget, undefined);
  tracker.reset();
  assert.equal(tracker.update(targets, player, 16, 3).shouldBounceTarget, targets[0]);
});

test('bounce hysteresis is per target and re-arms on distance or a sustained true exit', () => {
  const targets = createTargets({ ...lobby, zones: [compact, { ...compact, id: 'cup', x: 35 }] });
  const tracker = new FocusTracker();
  const update = (now: number, x: number) =>
    tracker.update(targets, { ...player, x }, 16, now);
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
  update(2130, 56); // Exactly 1.5 tiles past the right edge still counts as a short exit.
  assert.equal(update(2140, 23).shouldBounceTarget, undefined);
  update(2150, 57);
  assert.equal(update(2160, 23).shouldBounceTarget?.key, 'zone:clipboard');
});

test('large unvisualized zones use one tile centered on the full interaction area', () => {
  const wide = { ...compact, width: 96 };
  assert.deepEqual(zoneAnchorBox(wide, 32), { x: 48, y: 8, width: 32, height: 32 });
  assert.deepEqual(zoneAnchorBox({ ...compact, height: 48 }, 16), { ...rect, y: 32 });
  assert.deepEqual(zoneAnchorBox({ ...compact, width: 32 }, 16), { ...rect, width: 32 });
  assert.deepEqual(zoneAnchorBox({ ...wide, visual: { ...rect, gid: 1 } }, 32), rect);
  const targets = createTargets({ ...lobby, zones: [wide] });
  assert.equal(primaryCandidate(targets, player, 16)?.area, wide);
});

test('shoelace area handles either winding and concave polygons without counting cutouts', () => {
  const square = [{ x: 0, y: 0 }, { x: 80, y: 0 }, { x: 80, y: 80 }, { x: 0, y: 80 }];
  const concave = [square[0], square[1], { x: 80, y: 16 }, { x: 16, y: 16 }, { x: 16, y: 80 }, square[3]];
  assert.equal(areaSize(rect), 256);
  for (const points of [square, [...square].reverse()]) assert.equal(areaSize(polygonArea(points)), 6400);
  for (const points of [concave, [...concave].reverse()]) {
    const area = polygonArea(points);
    assert.equal(areaSize(area), 2304);
    assert.equal(createTargets({ ...lobby, zones: [{ ...compact, ...area }] })[0].tier, 0);
  }
});

test('cycling reaches every eligible tier, replays cues and drops a selection on exit', () => {
  const control = { ...compact, id: 'control', kind: 'privateAreaControl', resourceId: '30' };
  const targets = createTargets({ ...lobby, zones: [large, control, { ...compact, id: 'cup' }, compact] });
  const keys = (privateAreaId: string) => reachableCandidates(targets, { ...player, privateAreaId }, 16).map(t => t.key);
  assert.deepEqual(keys('31'), ['zone:clipboard', 'zone:cup', 'zone:focus-corner']);
  assert.deepEqual(keys('30'), ['zone:clipboard', 'zone:control', 'zone:cup', 'zone:focus-corner']);
  const tracker = new FocusTracker();
  const update = (x = player.x) => tracker.update(targets, { ...player, x }, 16, 0);
  assert.equal(update().primaryTarget?.key, 'zone:clipboard');
  for (const key of ['zone:cup', 'zone:focus-corner', 'zone:clipboard']) {
    assert.ok(tracker.cycle());
    assert.equal(update().shouldBounceTarget?.key, key);
    assert.equal(update().primaryTarget?.key, key);
  }
  tracker.cycle();
  assert.equal(update(60).primaryTarget?.key, 'zone:focus-corner');
  assert.equal(tracker.cycle(), false);
  assert.equal(update().primaryTarget?.key, 'zone:clipboard');
});
