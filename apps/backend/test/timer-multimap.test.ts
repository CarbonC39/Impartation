import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { boot, type ColyseusTestServer } from '@colyseus/testing';
import { Client } from '@colyseus/sdk';
import type { TimerSyncMessage } from '@impartation/shared';
import type { SpaceRoom } from '../src/rooms/SpaceRoom.js';
import { createRoomWorldFixture } from './world-fixture.js';
import { createTestVisual, visualObjectProperty } from '../../../packages/shared/test-fixtures/world.js';

process.env.DATABASE_PATH = ':memory:';
const fixture = createRoomWorldFixture({
  includePortal: true,
  extraZones: [
    { id: 15, name: 'private-room', class: 'privateArea', x: 580, y: 410, width: 80, height: 60 },
    { id: 16, name: 'private-room-control', class: 'privateAreaControl', x: 604, y: 434, width: 32, height: 32,
      properties: [{ name: 'areaObjectId', type: 'object', value: 15 }, visualObjectProperty(115)] },
    { id: 17, name: 'private-timer', class: 'timer', x: 584, y: 414, width: 20, height: 20,
      properties: [{ name: 'resourceId', type: 'string', value: 'private-timer' }, visualObjectProperty(116)] },
  ],
  extraVisuals: [
    createTestVisual(115, { x: 620, y: 450 }),
    createTestVisual(116, { x: 594, y: 424 }),
  ],
});
process.env.WORLD_DIR = fixture.directory;
const endpoint = 'http://127.0.0.1:2568';

const { server } = await import('../src/app.config.js');
const { db } = await import('../src/db.js');

async function createIdentity() {
  const response = await fetch(endpoint + '/api/register', {
    method: 'POST',
    headers: { Origin: endpoint, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: `tm_${Math.random().toString(36).slice(2, 10)}`, password: 'password123456', displayName: '访客' }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.headers.getSetCookie().map(v => v.split(';', 1)[0]).join('; ');
}

function sdk(cookie: string) {
  return new Client<typeof server>(endpoint, { headers: { Origin: endpoint, Cookie: cookie } });
}

async function until(check: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await delay(25);
  }
}

describe('multi-map shared and private timers', () => {
  let harness: ColyseusTestServer;

  before(async () => {
    harness = await boot(server);
  });

  after(async () => {
    await harness.shutdown();
    db.close();
    rmSync(fixture.directory, { recursive: true, force: true });
  });

  test('public timer resource is shared across maps in one Space and map travel clears private timer visibility', async () => {
    const alice = await sdk(await createIdentity()).joinOrCreate('space', { name: 'MultiAlice', spaceId: 'main' });
    const bob = await sdk(await createIdentity()).joinOrCreate('space', { name: 'MultiBob', spaceId: 'main' });
    alice.onMessage('presence', () => {});
    bob.onMessage('presence', () => {});
    try {
      const authoritative = harness.getRoomById<SpaceRoom>(alice.roomId);
      const access = authoritative['interactions'].access;

      // Alice starts public timer on lobby.
      const alicePlayer = authoritative.state.players.get(alice.sessionId)!;
      alicePlayer.x = 100;
      alicePlayer.y = 350;
      assert.equal((await alice.request('timer', {
        resourceId: 'focus-corner', action: 'start', mode: 'countdown', durationMs: 60_000, label: '跨图同步',
      })).ok, true);

      // Bob travels to studio and controls the same shared public resource from studio's focus-corner zone.
      assert.equal((await bob.request('quickTravel', { mapId: 'studio' })).ok, true);
      const bobPlayer = authoritative.state.players.get(bob.sessionId)!;
      assert.equal(bobPlayer.mapId, 'studio');
      await until(() => bob.state.timers.get('focus-corner')?.label === '跨图同步');
      bobPlayer.x = 100;
      bobPlayer.y = 350;
      await delay(550);
      assert.equal((await bob.request('timer', { resourceId: 'focus-corner', action: 'pause' })).ok, true);
      await until(() => alice.state.timers.get('focus-corner')?.status === 'paused');

      // Alice enters lobby private room, starts private timer, then switches maps -> receives immediate clear.
      const aliceSyncEvents: TimerSyncMessage[] = [];
      alice.onMessage('timer:sync', msg => aliceSyncEvents.push(msg));
      alicePlayer.x = 594;
      alicePlayer.y = 424;
      access.syncPlayer(alice.sessionId, alicePlayer);
      await until(() => aliceSyncEvents.some(e => e.timers.some(t => t.resourceId === 'private-timer')));
      await delay(550);
      assert.equal((await alice.request('timer', {
        resourceId: 'private-timer', action: 'start', mode: 'countdown', durationMs: 1_000, label: '切图清理',
      })).ok, true);

      const beforeTravel = aliceSyncEvents.length;
      await delay(550);
      assert.equal((await alice.request('quickTravel', { mapId: 'studio' })).ok, true);
      await until(() => aliceSyncEvents.slice(beforeTravel).some(e => e.cleared?.includes('private-timer')));
      const afterClear = aliceSyncEvents.length;
      await delay(1200);
      assert.equal(aliceSyncEvents.length, afterClear);
      assert.deepEqual((await alice.request('timerSync', {})).timers, []);
    } finally {
      await alice.leave();
      await bob.leave();
    }
  });
});
