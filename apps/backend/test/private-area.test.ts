import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Player, SpaceState, parseWorldMap, type Point, type RegisteredMap } from '@impartation/shared';
import { createPrivateAreaInteraction } from '../src/interactions/privateArea/handler.js';

const polygon = (points: number[][]): Point[] => points.map(([x, y]) => ({ x, y }));
const upperLeft = polygon([[0, 0], [64, 0], [0, 64]]);
const lowerRight = polygon([[64, 64], [64, 0], [0, 64]]);

function makeFixture(order: readonly ('1' | '2')[]) {
  const definitions: Record<'1' | '2', unknown> = {
    '1': { id: 1, name: 'area-1', class: 'privateArea', x: 0, y: 0, polygon: upperLeft },
    '2': { id: 2, name: 'area-2', class: 'privateArea', x: 0, y: 0, polygon: lowerRight },
  };
  const world = parseWorldMap({
    orientation: 'orthogonal', infinite: false, width: 16, height: 16, tilewidth: 16, tileheight: 16,
    layers: [
      { type: 'objectgroup', name: 'spawns', objects: [{ name: 'entry', x: 120, y: 120, point: true }] },
      { type: 'objectgroup', name: 'collisions', objects: [] },
      { type: 'objectgroup', name: 'interactions', objects: order.map(id => definitions[id]) },
    ],
  });
  const map: RegisteredMap = { id: 'map', url: '/map.json', defaultSpawn: 'entry', world };
  const maps = new Map<string, RegisteredMap>([['map', map]]);
  const state = new SpaceState({ spaceId: 'main', serverTime: 0 });
  const interaction = createPrivateAreaInteraction({
    state,
    maps,
    worlds: [world],
    authorize: async () => undefined,
    check: () => undefined,
    throttle: () => undefined,
  });
  interaction.initialize();
  const addPlayer = (sessionId: string, x: number, y: number) => {
    const player = new Player({ name: sessionId, avatar: 'mint', userId: `user-${sessionId}`, mapId: 'map', x, y });
    state.players.set(sessionId, player);
    return player;
  };
  const areaState = (id: '1' | '2') => state.privateAreas.get('map')!.areas.get(id)!;
  const activeMemberships = (sessionId: string) => (['1', '2'] as const)
    .filter(id => areaState(id).members.get(sessionId) === true);
  return { state, interaction, addPlayer, areaState, activeMemberships };
}

test('standing on a shared edge assigns at most one active private area deterministically regardless of object order', () => {
  for (const order of [['1', '2'], ['2', '1']] as const) {
    const { interaction, addPlayer, areaState, activeMemberships } = makeFixture(order);
    const alice = addPlayer('alice', 32, 32);

    interaction.syncPlayer('alice', alice);
    assert.equal(alice.privateAreaId, '1');
    assert.deepEqual(activeMemberships('alice'), ['1']);
    assert.equal(areaState('1').members.get('alice'), true);
    assert.equal(areaState('2').members.has('alice'), false);

    interaction.tick();
    assert.equal(alice.privateAreaId, '1');
    assert.deepEqual(activeMemberships('alice'), ['1']);
    assert.equal(areaState('2').members.has('alice'), false);
  }
});

test('walking from strictly inside area 2 onto the shared edge keeps occupancy in area 2', () => {
  for (const order of [['1', '2'], ['2', '1']] as const) {
    const { interaction, addPlayer, areaState, activeMemberships } = makeFixture(order);
    const alice = addPlayer('alice', 50, 50);

    interaction.syncPlayer('alice', alice);
    assert.equal(alice.privateAreaId, '2');
    assert.deepEqual(activeMemberships('alice'), ['2']);

    // Step onto shared diagonal edge (32, 32): continuity preserves area 2 without entering area 1.
    alice.x = 32;
    alice.y = 32;
    interaction.syncPlayer('alice', alice);
    assert.equal(alice.privateAreaId, '2');
    assert.deepEqual(activeMemberships('alice'), ['2']);
    assert.equal(areaState('1').members.has('alice'), false);

    // Continuing strictly into area 1 transfers occupancy and resets the now-empty area 2.
    areaState('2').locked = true;
    alice.x = 10;
    alice.y = 10;
    interaction.syncPlayer('alice', alice);
    assert.equal(alice.privateAreaId, '1');
    assert.deepEqual(activeMemberships('alice'), ['1']);
    assert.equal(areaState('2').members.size, 0);
    assert.equal(areaState('2').locked, false);
    assert.equal(areaState('2').resetAt, 0);
  }
});

test('locked shared-edge neighbor leaves area 1 untouched and assigns open area 2', () => {
  for (const order of [['1', '2'], ['2', '1']] as const) {
    const { interaction, addPlayer, areaState, activeMemberships } = makeFixture(order);
    const bob = addPlayer('bob', 10, 10);
    interaction.syncPlayer('bob', bob);
    areaState('1').locked = true;

    const alice = addPlayer('alice', 32, 32);
    interaction.syncPlayer('alice', alice);

    assert.equal(alice.privateAreaId, '2');
    assert.deepEqual(activeMemberships('alice'), ['2']);
    assert.equal(areaState('2').members.get('alice'), true);
    assert.equal(areaState('1').locked, true);
    assert.equal(areaState('1').members.has('alice'), false);
    assert.equal(areaState('1').members.get('bob'), true);
  }
});

test('occupying area 1 preserves invitations to area 2 and leaving resets vacated area 1', () => {
  const { interaction, addPlayer, areaState, activeMemberships } = makeFixture(['2', '1']);
  const bob = addPlayer('bob', 50, 50);
  interaction.syncPlayer('bob', bob);
  areaState('2').locked = true;
  areaState('2').members.set('alice', false);

  const alice = addPlayer('alice', 10, 10);
  interaction.syncPlayer('alice', alice);
  areaState('1').locked = true;
  assert.equal(alice.privateAreaId, '1');
  assert.deepEqual(activeMemberships('alice'), ['1']);
  assert.equal(areaState('2').members.get('alice'), false);

  // Moving to the shared edge keeps area 1 active and does not consume or delete area 2's invitation.
  alice.x = 32;
  alice.y = 32;
  interaction.syncPlayer('alice', alice);
  assert.equal(alice.privateAreaId, '1');
  assert.deepEqual(activeMemberships('alice'), ['1']);
  assert.equal(areaState('2').members.get('alice'), false);

  // Leaving into public space resets empty area 1 cleanly while keeping area 2's invitation intact.
  alice.x = 120;
  alice.y = 120;
  interaction.syncPlayer('alice', alice);
  assert.equal(alice.privateAreaId, '');
  assert.deepEqual(activeMemberships('alice'), []);
  assert.equal(areaState('1').members.size, 0);
  assert.equal(areaState('1').locked, false);
  assert.equal(areaState('1').resetAt, 0);
  assert.equal(areaState('2').locked, true);
  assert.equal(areaState('2').members.get('alice'), false);
});

test('syncPlayer deterministically repairs dual active membership and clears occupancy when disconnected', () => {
  const { interaction, addPlayer, areaState, activeMemberships } = makeFixture(['2', '1']);
  const alice = addPlayer('alice', 32, 32);
  areaState('1').members.set('alice', true);
  areaState('2').members.set('alice', true);
  alice.privateAreaId = '2';

  interaction.syncPlayer('alice', alice);
  assert.equal(alice.privateAreaId, '1');
  assert.deepEqual(activeMemberships('alice'), ['1']);
  assert.equal(areaState('2').members.size, 0);

  // Disconnecting releases active occupancy while preserving non-active invitations.
  areaState('1').locked = true;
  areaState('2').locked = true;
  areaState('2').members.set('bob', true);
  areaState('2').members.set('alice', false);
  alice.connected = false;
  interaction.syncPlayer('alice', alice);
  assert.equal(alice.privateAreaId, '');
  assert.deepEqual(activeMemberships('alice'), []);
  assert.equal(areaState('1').members.size, 0);
  assert.equal(areaState('1').locked, false);
  assert.equal(areaState('2').members.get('alice'), false);
});

test('canEnter and canMove independently enforce every locked edge-sharing private area', () => {
  const { interaction, addPlayer, areaState } = makeFixture(['2', '1']);
  const bob = addPlayer('bob', 10, 10);
  interaction.syncPlayer('bob', bob);
  areaState('1').locked = true;

  // Deep inside open area 2 (footprint [44..56] x [42..50], x+y >= 86 > 64) stays accessible.
  assert.equal(interaction.canEnter('map', 'alice', { x: 50, y: 50 }), true);
  // Standing on shared edge (32, 32) overlaps locked area 1's interior via footprint.
  assert.equal(interaction.canEnter('map', 'alice', { x: 32, y: 32 }), false);
  // Footprint straddling locked area 1 from outside (36, 36): retreat allowed, advancing blocked.
  assert.equal(interaction.canEnter('map', 'alice', { x: 36, y: 36 }), false);
  assert.equal(interaction.canMove('map', 'alice', { x: 36, y: 36 }, { x: 37, y: 37 }), true);
  assert.equal(interaction.canMove('map', 'alice', { x: 36, y: 36 }, { x: 35, y: 35 }), false);
  assert.equal(interaction.canMove('map', 'alice', { x: 36, y: 36 }, { x: 32, y: 32 }), false);

  // Member of area 1 can stand on shared edge while area 2 is open, but is blocked if area 2 also locks.
  assert.equal(interaction.canEnter('map', 'bob', { x: 32, y: 32 }), true);
  areaState('2').locked = true;
  assert.equal(interaction.canEnter('map', 'bob', { x: 32, y: 32 }), false);
  assert.equal(interaction.canMove('map', 'bob', { x: 26, y: 26 }, { x: 32, y: 32 }), false);
});
