import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MapObjectState, WorldObjectState, polygonArea, type WorldMap, type Zone } from '@impartation/shared';
import {
  claimedSelector, createTargets, distanceToArea, FocusTracker, isZoneVisualAvailable,
  pointerCandidate, reachableCandidates, type TargetPlayer,
} from '../../frontend/src/interactions/targeting.js';
import { InputRouter } from '../../frontend/src/overlay/inputRouter.js';

const rect = { x: 16, y: 16, width: 16, height: 16 };
const lobby: WorldMap = {
  width: 128, height: 128, tileSize: 16, spawns: { default: { x: 0, y: 0 } },
  actions: [], selectors: [], variantTargets: [], collisions: [], zones: [],
};
const compact: Zone = {
  ...rect, id: 'clipboard', kind: 'board', resourceId: 'notes', properties: {}, visual: { ...rect, gid: 1 },
};
const large: Zone = {
  ...compact, id: 'focus-corner', kind: 'pomodoro', x: 0, y: 0, width: 120, height: 120,
  visual: { ...rect, x: 72, y: 50, gid: 2 },
};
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

test('active zones use their visual bounds for targeting and their area for reach', () => {
  const dock = { ...large, kind: 'privateArea', id: 'private-room' };
  const portal = { ...compact, kind: 'Portal', id: 'exit' };
  const unbound = { ...large, id: 'unbound', visual: undefined };
  const candidates = createTargets({ ...lobby, zones: [large, dock, compact, portal, unbound] });
  assert.deepEqual(candidates.map(target => target.key), ['zone:focus-corner', 'zone:clipboard']);
  assert.deepEqual(reachableCandidates(candidates, player, 16).map(target => target.key), ['zone:clipboard', 'zone:focus-corner']);
  assert.equal(candidates[0]?.anchorBox, large.visual);
  assert.deepEqual(candidates[0]?.center, { x: 80, y: 58 });
  assert.equal(pointerCandidate(candidates, player, 16, { x: 60, y: 60 }), undefined, 'empty ground inside the large zone');
  assert.equal(pointerCandidate(candidates, player, 16, { x: 80, y: 58 })?.key, 'zone:focus-corner');

  const distant = { ...player, x: 121 };
  assert.equal(reachableCandidates(candidates, distant, 16).length, 0);
  assert.equal(pointerCandidate(candidates, distant, 16, { x: 80, y: 58 })?.key, 'zone:focus-corner', 'distant clicks can show feedback');
});

test('pointer overlap shares keyboard distance, eligibility and Tab selection', () => {
  const sharedVisual = { ...rect, x: 64, gid: 1 };
  const control = { ...compact, id: 'control', kind: 'privateAreaControl', resourceId: '30', visual: sharedVisual };
  const targets = createTargets({
    ...lobby, zones: [
      { ...compact, id: 'distant', x: 96, visual: sharedVisual },
      { ...compact, id: 'cup', visual: sharedVisual },
      { ...compact, visual: sharedVisual },
      control,
    ],
  });
  const pointer = { x: 68, y: 20 };
  const tracker = new FocusTracker();
  const update = (at = player) => tracker.update(targets, at, 16, 0);
  const click = () => pointerCandidate(targets, player, 16, pointer, { selectedKey: tracker.selectionKey })?.key;
  assert.equal(update().primaryTarget?.key, 'zone:clipboard');
  assert.equal(tracker.count, 2);
  assert.equal(click(), 'zone:clipboard');
  assert.ok(tracker.cycle());
  assert.equal(update().primaryTarget?.key, 'zone:cup');
  assert.equal(click(), 'zone:cup');
  assert.ok(tracker.cycle());
  assert.equal(update().shouldBounceTarget?.key, 'zone:clipboard');
  assert.equal(click(), 'zone:clipboard');
  assert.equal(update({ ...player, x: 104 }).primaryTarget?.key, 'zone:distant');
  assert.equal(tracker.selectionKey, undefined);
  assert.equal(pointerCandidate(targets, { ...player, privateAreaId: '30' }, 16, pointer, { selectedKey: 'zone:control' })?.key, 'zone:control');
});

test('chair overlap uses the facing-biased seat distance and only hits chair tiles', () => {
  const targets = createTargets({
    ...lobby, zones: [large, { ...compact, visual: { ...rect, width: 32, gid: 1 }, width: 32 }],
    actions: [
      { kind: 'action', id: 'chair-left', action: 'sit', x: 29, y: 25, offsetX: 0, offsetY: 0 },
      { kind: 'action', id: 'chair-right', action: 'sit', x: 35, y: 25, offsetX: 0, offsetY: 0 },
      { kind: 'action', id: 'chair-far', action: 'sit', x: 79, y: 25, offsetX: 0, offsetY: 0 },
    ],
  });
  const at = { ...player, x: 32 };
  assert.deepEqual(reachableCandidates(targets, at, 16).slice(0, 3).map(target => target.key),
    ['zone:clipboard', 'seat:chair-right', 'seat:chair-left']);
  assert.equal(reachableCandidates(targets, { ...at, facing: 'left' }, 16)[1]?.key, 'seat:chair-left');
  assert.equal(reachableCandidates(targets, { ...at, facing: 'down' }, 16)[1]?.key, 'seat:chair-left');
  assert.deepEqual(targets.find(target => target.key === 'seat:chair-left')?.anchorBox, rect);
  assert.equal(pointerCandidate(targets, at, 16, { x: 29, y: 25 })?.key, 'zone:clipboard');
  assert.equal(pointerCandidate(targets, at, 16, { x: 35, y: 25 }, { selectedKey: 'seat:chair-right' })?.key, 'seat:chair-right');
  assert.equal(pointerCandidate(targets, at, 16, { x: 25, y: 33 }), undefined, 'the chair reach buffer does not accept clicks');
  assert.equal(pointerCandidate(targets, at, 16, { x: 79, y: 25 })?.key, 'seat:chair-far');
});

test('only the claimed selector can use its desktop rectangle in preference to an overlapping web prop', () => {
  const desk = { ...rect, id: '2', x: 64, y: 32, gid: 0, variants: { empty: 0 } };
  const map: WorldMap = {
    ...lobby,
    zones: [{ ...large, id: 'web', kind: 'web', visual: { ...desk, gid: 1 } }],
    selectors: [{
      kind: 'variantSelector', id: '1', name: 'desk-chair', x: 40, y: 40, action: 'sit',
      offsetX: 0, offsetY: 0, targetObjectId: desk.id, variants: ['empty'],
    }],
    variantTargets: [desk],
  };
  const candidates = createTargets(map);
  const sitter = { ...player, x: 40, y: 40, action: 'sit', actionTargetId: '1' };
  const state = new MapObjectState();
  state.objects.set('1', new WorldObjectState({ occupiedBy: 'owner' }));
  const click = (id: string, point = { x: 72, y: 40 }) => pointerCandidate(candidates, sitter, 16, point, {
    claimedSelectorId: claimedSelector(map, sitter, state, id)?.id,
    selectedKey: 'zone:web',
  });
  assert.equal(click('visitor')?.key, 'zone:web');
  assert.equal(click('owner')?.key, 'seat:1');
  assert.equal(click('owner', { x: 40, y: 40 })?.key, 'seat:1');
  assert.equal(reachableCandidates(candidates, sitter, 16)[0]?.key, 'zone:web');
});

test('a held unique attachment leaves pointer and keyboard selection until it returns', () => {
  const visual = { ...rect, gid: 3 };
  const attachment = { ...compact, id: 'crown', kind: 'attachment', visual, properties: { mode: 'single-unique' } };
  const targets = createTargets({ ...lobby, zones: [compact, attachment] });
  const available = (holder?: string) => targets.filter(target =>
    target.kind === 'seat' || isZoneVisualAvailable(target.zone, holder));
  const tracker = new FocusTracker();
  const focus = (holder?: string) => tracker.update(available(holder), player, 16, 0);
  assert.equal(focus().primaryTarget?.key, 'zone:clipboard');
  assert.ok(tracker.cycle());
  assert.equal(focus().primaryTarget?.key, 'zone:crown');
  assert.equal(focus('holder').primaryTarget?.key, 'zone:clipboard');
  assert.equal(tracker.count, 1);
  assert.equal(pointerCandidate(available('holder'), player, 16, player, { selectedKey: 'zone:crown' })?.key, 'zone:clipboard');
  assert.equal(tracker.cycle(), false);
  assert.equal(focus().primaryTarget?.key, 'zone:clipboard');
  assert.equal(tracker.count, 2);
  assert.ok(tracker.cycle());
  assert.equal(focus().shouldBounceTarget?.key, 'zone:crown');
  assert.equal(pointerCandidate(available(), player, 16, player, { selectedKey: tracker.selectionKey })?.key, 'zone:crown');
  assert.ok(isZoneVisualAvailable({ ...attachment, properties: { mode: 'single-unlimited' } }, 'holder'));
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

test('ToolWindow blocks both primary and fallback interactions while leaving movement input available', () => {
  let toolOpen = true;
  const activations: string[] = [];
  const router = new InputRouter({
    targetDocument: { hidden: false, activeElement: null, hasFocus: () => true },
    isMapOpen: () => true,
    isModalOpen: () => false,
    isMapInteractionBlocked: () => toolOpen,
    activatePrimaryEntry: () => { activations.push('entry'); return false; },
    activateFallbackAction: () => { activations.push('fallback'); },
  });
  assert.equal(router.canReceiveMapInput(), true);
  assert.equal(router.canInteractWithMap(), false);
  router.handlePrimaryInteract();
  assert.deepEqual(activations, []);
  toolOpen = false;
  router.handlePrimaryInteract();
  assert.deepEqual(activations, ['entry', 'fallback']);
  router.dispose();
});
