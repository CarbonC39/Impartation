import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { before, after, afterEach, describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CloseCode } from '@colyseus/core';
import { Client, type Room } from '@colyseus/sdk';
import { boot, type ColyseusTestServer } from '@colyseus/testing';
import { SPACE_ACCOUNT_CLOSED_CLOSE_CODE, SPACE_REPLACED_CLOSE_CODE,
  type ChatMessage, type PresenceEvent } from '@impartation/shared';
import { PresenceTracker } from '../src/rooms/PresenceTracker.js';
import type { SpaceRoom } from '../src/rooms/SpaceRoom.js';
import { createRoomWorldFixture } from './world-fixture.js';

function createTracker(replacementGraceMs?: number) {
  const events: { event: PresenceEvent; excluded?: string }[] = [];
  const timers: { fire: () => void; ms: number; cleared: boolean }[] = [];
  const tracker = new PresenceTracker({
    emit: (event, excluded) => events.push({ event, excluded }),
    setTimeout: (fire, ms) => {
      const timer = { fire, ms, cleared: false };
      timers.push(timer);
      return { clear() { timer.cleared = true; } };
    },
    replacementGraceMs, now: () => 123, createId: () => `event-${events.length + 1}`,
  });
  return { tracker, events, timers };
}

describe('PresenceTracker', () => {
  test('enters and leaves once per account, with the event ID, timestamp and source exclusion', () => {
    const { tracker, events } = createTracker();
    assert.equal(tracker.getState('alice'), 'Absent');
    tracker.updateName('alice', 'Ignored');
    tracker.onDrop('alice', 'one', true);
    tracker.onReconnect('alice', 'one');
    tracker.onLeave('alice', 'one');
    tracker.onJoin('alice', 'one', 'Alice');
    assert.equal(tracker.getState('alice'), 'Online');
    tracker.onDrop('alice', 'one', false);
    assert.equal(tracker.getState('alice'), 'Online');
    tracker.onLeave('alice', 'one', 'Latest Alice');
    tracker.onLeave('alice', 'one');
    assert.equal(tracker.getState('alice'), 'Absent');
    assert.deepEqual(events, [
      { event: { id: 'event-1', kind: 'join', userId: 'alice', name: 'Alice', sentAt: 123 }, excluded: 'one' },
      { event: { id: 'event-2', kind: 'leave', userId: 'alice', name: 'Latest Alice', sentAt: 123 }, excluded: 'one' },
    ]);
  });

  test('reconnects silently and ignores drop or reconnect from other sessions', () => {
    const { tracker, events } = createTracker();
    tracker.onJoin('alice', 'one', 'Alice');
    tracker.onDrop('alice', 'other', true);
    assert.equal(tracker.getState('alice'), 'Online');
    tracker.onDrop('alice', 'one', true);
    tracker.onDrop('alice', 'one', true);
    tracker.onReconnect('alice', 'other', 'Ignored');
    assert.equal(tracker.getState('alice'), 'Reconnecting');
    tracker.onReconnect('alice', 'one');
    assert.equal(tracker.getState('alice'), 'Online');
    tracker.onReconnect('alice', 'one', 'Returned');
    assert.equal(events.length, 1);
    tracker.onLeave('alice', 'one');
    assert.equal(events[1]?.event.name, 'Returned');
  });

  test('a reconnection timeout releases presence exactly once and allows a fresh join', () => {
    const { tracker, events } = createTracker();
    tracker.onJoin('alice', 'one', 'Alice');
    tracker.onDrop('alice', 'one', true);
    tracker.onLeave('alice', 'stale');
    assert.equal(tracker.getState('alice'), 'Reconnecting');
    tracker.onLeave('alice', 'one');
    tracker.onLeave('alice', 'one');
    assert.equal(tracker.getState('alice'), 'Absent');
    tracker.onJoin('alice', 'two', 'Alice');
    assert.deepEqual(events.map(({ event }) => event.kind), ['join', 'leave', 'join']);
  });

  for (const reconnecting of [false, true]) {
    test(`non-full takeover inherits ${reconnecting ? 'reconnecting' : 'online'} presence`, () => {
      const { tracker, events } = createTracker();
      tracker.onJoin('alice', 'one', 'Alice');
      if (reconnecting) tracker.onDrop('alice', 'one', true);
      tracker.onJoin('alice', 'two', 'Renamed');
      tracker.onDrop('alice', 'one', true);
      tracker.onReconnect('alice', 'one', 'Stale');
      tracker.onLeave('alice', 'one');
      assert.equal(tracker.getState('alice'), 'Online');
      assert.equal(events.length, 1);
      tracker.onLeave('alice', 'two');
      assert.equal(events[1]?.event.name, 'Renamed');
    });
  }

  test('successful full-room takeover clears the grace timer and ignores callbacks from the old session', () => {
    const { tracker, events, timers } = createTracker();
    assert.equal(tracker.beginReplacement('alice', 'one'), undefined);
    tracker.onJoin('alice', 'one', 'Alice');
    assert.equal(tracker.beginReplacement('alice', 'stale'), undefined);
    tracker.onDrop('alice', 'one', true);
    const token = tracker.beginReplacement('alice', 'one');
    assert.ok(token !== undefined);
    assert.equal(tracker.getState('alice'), 'Replacing');
    assert.equal(timers[0]?.ms, 6000);
    tracker.onLeave('alice', 'one');
    tracker.onLeave('alice', 'stale');
    tracker.onDrop('alice', 'one', true);
    tracker.onReconnect('alice', 'one');
    assert.equal(tracker.getState('alice'), 'Replacing');
    tracker.onJoin('alice', 'two', 'Replacement');
    assert.equal(timers[0]?.cleared, true);
    timers[0]?.fire();
    tracker.cancelReplacement('alice', token);
    tracker.onLeave('alice', 'one');
    assert.equal(tracker.getState('alice'), 'Online');
    assert.equal(events.length, 1);
    tracker.updateName('alice', 'Latest');
    tracker.onLeave('alice', 'two');
    assert.equal(events[1]?.event.name, 'Latest');
  });

  test('canceling a replacement emits one immediate leave with the latest stored name', () => {
    const { tracker, events, timers } = createTracker();
    tracker.onJoin('alice', 'one', 'Alice');
    const token = tracker.beginReplacement('alice', 'one', 'Replacement name');
    assert.ok(token !== undefined);
    tracker.onLeave('alice', 'one');
    tracker.updateName('alice', 'Updated');
    tracker.cancelReplacement('alice', token);
    assert.equal(tracker.getState('alice'), 'Absent');
    assert.equal(timers[0]?.cleared, true);
    tracker.cancelReplacement('alice', token);
    timers[0]?.fire();
    assert.deepEqual(events.map(({ event }) => [event.kind, event.name]), [['join', 'Alice'], ['leave', 'Updated']]);
  });

  test('only the current replacement token can expire presence', () => {
    const { tracker, events, timers } = createTracker(250);
    tracker.onJoin('alice', 'one', 'Alice');
    const first = tracker.beginReplacement('alice', 'one');
    const second = tracker.beginReplacement('alice', 'one', 'Latest');
    assert.ok(first !== undefined && second !== undefined && second > first);
    assert.equal(timers[0]?.cleared, true);
    assert.equal(timers[1]?.ms, 250);
    tracker.cancelReplacement('alice', first);
    timers[0]?.fire();
    assert.equal(events.length, 1);
    assert.equal(tracker.getState('alice'), 'Replacing');
    timers[1]?.fire();
    timers[1]?.fire();
    assert.equal(tracker.getState('alice'), 'Absent');
    assert.deepEqual(events.map(({ event }) => [event.kind, event.name]), [['join', 'Alice'], ['leave', 'Latest']]);
  });

  test('dispose clears online, reconnecting and replacement entries and timers silently', () => {
    const { tracker, events, timers } = createTracker();
    tracker.onJoin('alice', 'one', 'Alice');
    tracker.onJoin('bob', 'two', 'Bob');
    tracker.onJoin('carol', 'three', 'Carol');
    tracker.onDrop('bob', 'two', true);
    tracker.beginReplacement('carol', 'three');
    tracker.dispose();
    assert.equal(timers[0]?.cleared, true);
    timers[0]?.fire();
    for (const userId of ['alice', 'bob', 'carol']) assert.equal(tracker.getState(userId), 'Absent');
    assert.equal(events.length, 3);
  });
});

async function until(predicate: () => boolean, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for room state or presence event');
    await delay(10);
  }
}

describe('Space presence and status over WebSocket', { timeout: 60_000 }, () => {
  let harness: ColyseusTestServer<typeof import('../src/app.config.js').server>;
  let database: typeof import('../src/db.js').db;
  let RoomClass: typeof SpaceRoom;
  let fixture: ReturnType<typeof createRoomWorldFixture>;
  const endpoint = 'http://127.0.0.1:2568';
  const connections: Room<SpaceRoom>[] = [];
  const options = { name: 'Join payload name', spaceId: 'main' };

  before(async () => {
    process.env.DATABASE_PATH = ':memory:';
    fixture = createRoomWorldFixture({ includePortal: true });
    process.env.MAP_REGISTRY_PATH = fixture.registryPath;
    const { server } = await import('../src/app.config.js');
    ({ db: database } = await import('../src/db.js'));
    ({ SpaceRoom: RoomClass } = await import('../src/rooms/SpaceRoom.js'));
    harness = await boot(server);
  });
  afterEach(async () => {
    await Promise.all(connections.splice(0).filter(room => room.connection.isOpen).map(room => room.leave()));
    await harness?.cleanup();
  });
  after(async () => {
    await harness?.shutdown();
    database?.close();
    if (fixture) rmSync(fixture.directory, { recursive: true, force: true });
  });

  function sdk(cookie: string) {
    return new Client<typeof import('../src/app.config.js').server>(endpoint, { headers: { Cookie: cookie } });
  }

  async function register(displayName: string) {
    const username = `user_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const password = 'password1234';
    const response = await fetch(endpoint + '/api/register', { method: 'POST',
      headers: { Origin: endpoint, 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password, displayName }) });
    assert.equal(response.status, 200, await response.clone().text());
    const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    const account = await response.json() as { id: string };
    return { cookie, userId: account.id, name: displayName };
  }

  async function join(cookie: string, spaceId = 'main') {
    const room = await sdk(cookie).joinOrCreate('space', { ...options, spaceId });
    connections.push(room);
    const presence: PresenceEvent[] = [];
    const chat: ChatMessage[] = [];
    room.onMessage('presence', event => presence.push(event));
    room.onMessage('chat', message => chat.push(message));
    room.onError(() => {});
    room.reconnection.minUptime = 0;
    await room.waitForInitialState();
    return { room, presence, chat };
  }

  async function joinPair() {
    const observer = await join((await register('Observer')).cookie);
    const account = await register('Alice');
    const alice = await join(account.cookie);
    await until(() => observer.presence.length >= 1 && observer.room.state.players.has(alice.room.sessionId));
    const serverRoom = harness.getRoomById<SpaceRoom>(observer.room.roomId);
    return { observer, account, alice, serverRoom };
  }

  function drop(serverRoom: SpaceRoom, room: Room<SpaceRoom>) {
    const client = serverRoom.clients.find(entry => entry.sessionId === room.sessionId);
    assert.ok(client);
    client.leave(CloseCode.GOING_AWAY, 'Test network drop');
  }

  function assertPresence(events: PresenceEvent[], userId: string, ...kinds: PresenceEvent['kind'][]) {
    assert.deepEqual(events.map(event => [event.kind, event.userId]), kinds.map(kind => [kind, userId]));
  }

  test('join and leave send presence only to the other connected player', async () => {
    const { observer, alice, account } = await joinPair();
    assertPresence(observer.presence, account.userId, 'join');
    const patch = await fetch(endpoint + '/api/me', { method: 'PATCH',
      headers: { Cookie: account.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Renamed Alice' }) });
    assert.equal(patch.status, 200, await patch.clone().text());
    await alice.room.request('status', { focus: true });
    await until(() => observer.room.state.players.get(alice.room.sessionId)?.name === 'Renamed Alice');
    await alice.room.leave();
    await until(() => observer.presence.length >= 2 && !observer.room.state.players.has(alice.room.sessionId));
    assertPresence(observer.presence, account.userId, 'join', 'leave');
    assert.deepEqual(observer.presence.map(event => event.name), [account.name, 'Renamed Alice']);
    assert.equal(new Set(observer.presence.map(event => event.id)).size, 2);
    assert.ok(observer.presence.every(event => Number.isFinite(event.sentAt)));
    assert.deepEqual(alice.presence, []);
    assert.deepEqual(observer.chat, []);
    assert.deepEqual(alice.chat, []);
  });

  test('an unexpected drop and automatic reconnect within the 20s window stay silent', async () => {
    const { observer, alice, account, serverRoom } = await joinPair();
    const sessionId = alice.room.sessionId;
    assert.equal(serverRoom.reconnectionSeconds, 20);
    await alice.room.request('status', { away: true, focus: true });
    await until(() => observer.room.state.players.get(sessionId)?.away === true);
    const reconnected = new Promise<void>(resolve => alice.room.onReconnect.once(resolve));
    drop(serverRoom, alice.room);
    await until(() => observer.room.state.players.get(sessionId)?.connected === false);
    assert.equal(observer.room.state.players.get(sessionId)?.away, false);
    assertPresence(observer.presence, account.userId, 'join');
    await reconnected;
    await until(() => observer.room.state.players.get(sessionId)?.connected === true);
    assert.equal(alice.room.sessionId, sessionId);
    assert.equal(observer.room.state.players.get(sessionId)?.focus, true);
    assertPresence(observer.presence, account.userId, 'join');
  });

  test('reconnection timeout sends one leave and releases the player', async () => {
    const { observer, alice, account, serverRoom } = await joinPair();
    serverRoom.reconnectionSeconds = 0.3;
    alice.room.reconnection.enabled = false;
    const token = alice.room.reconnectionToken;
    drop(serverRoom, alice.room);
    await until(() => observer.room.state.players.get(alice.room.sessionId)?.connected === false);
    assertPresence(observer.presence, account.userId, 'join');
    await until(() => !observer.room.state.players.has(alice.room.sessionId));
    await assert.rejects(sdk(account.cookie).reconnect(token));
    assertPresence(observer.presence, account.userId, 'join', 'leave');
  });

  for (const full of [false, true]) {
    test(`${full ? 'full' : 'non-full'} room takeover preserves account presence`, async () => {
      const { observer, alice, account, serverRoom } = await joinPair();
      if (full) serverRoom.maxClients = 2;
      assert.equal(serverRoom.hasReachedMaxClients(), full);
      const displaced = new Promise<number>(resolve => alice.room.onLeave.once(resolve));
      const successor = await join(account.cookie);
      assert.equal(await displaced, SPACE_REPLACED_CLOSE_CODE);
      assert.equal(successor.room.roomId, observer.room.roomId);
      assert.notEqual(successor.room.sessionId, alice.room.sessionId);
      await until(() => observer.room.state.players.has(successor.room.sessionId) && !observer.room.state.players.has(alice.room.sessionId));
      assertPresence(observer.presence, account.userId, 'join');
      await successor.room.leave();
      await until(() => !observer.room.state.players.has(successor.room.sessionId));
      assertPresence(observer.presence, account.userId, 'join', 'leave');
    });
  }

  test('full-room takeover releases presence after the replacement seat goes unused', async () => {
    const { observer, alice, account, serverRoom } = await joinPair();
    serverRoom.maxClients = 2;
    serverRoom.seatReservationTimeout = 1;
    const displaced = new Promise<number>(resolve => alice.room.onLeave.once(resolve));
    const reservation = await fetch(endpoint + '/matchmake/joinOrCreate/space', { method: 'POST',
      headers: { Cookie: account.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(options) });
    assert.equal(reservation.status, 200, await reservation.clone().text());
    const seat = await reservation.json() as { roomId: string; sessionId: string };
    assert.equal(seat.roomId, observer.room.roomId);
    assert.ok(seat.sessionId);
    assert.equal(await displaced, SPACE_REPLACED_CLOSE_CODE);
    await until(() => !observer.room.state.players.has(alice.room.sessionId));
    assertPresence(observer.presence, account.userId, 'join');
    await until(() => observer.presence.length >= 2, 8000);
    assertPresence(observer.presence, account.userId, 'join', 'leave');
    assert.equal(observer.presence[1]?.name, account.name);
    assert.equal(observer.room.state.players.size, 1);
  });

  test('full-room takeover cancels presence when matchmaking times out on a locked room', async () => {
    const { observer, alice, account, serverRoom } = await joinPair();
    serverRoom.maxClients = 2;
    await serverRoom.lock();
    const displaced = new Promise<number>(resolve => alice.room.onLeave.once(resolve));
    const failed = assert.rejects(sdk(account.cookie).joinOrCreate('space', options), /Previous connection is still closing/);
    assert.equal(await displaced, SPACE_REPLACED_CLOSE_CODE);
    assertPresence(observer.presence, account.userId, 'join');
    await failed;
    await until(() => observer.presence.length >= 2, 1500);
    assertPresence(observer.presence, account.userId, 'join', 'leave');
  });

  for (const reconnecting of [false, true]) {
    test(`admin kick sends one leave for a ${reconnecting ? 'reconnecting' : 'connected'} player`, async () => {
      const { observer, alice, account, serverRoom } = await joinPair();
      const sessionId = alice.room.sessionId;
      alice.room.reconnection.enabled = false;
      if (reconnecting) {
        drop(serverRoom, alice.room);
        await until(() => observer.room.state.players.get(sessionId)?.connected === false);
      }
      const left = reconnecting ? undefined : new Promise<number>(resolve => alice.room.onLeave.once(resolve));
      RoomClass.disconnectUser(account.userId);
      if (left) assert.equal(await left, SPACE_ACCOUNT_CLOSED_CLOSE_CODE);
      await until(() => !observer.room.state.players.has(sessionId));
      assertPresence(observer.presence, account.userId, 'join', 'leave');
    });
  }

  test('QuickTravel and Portal stay silent and presence reaches other maps in the same Space', async () => {
    const { observer, alice, account } = await joinPair();
    const sessionId = alice.room.sessionId;
    assert.equal((await alice.room.request('quickTravel', { mapId: 'studio' })).ok, true);
    await until(() => observer.room.state.players.get(sessionId)?.mapId === 'studio');
    assertPresence(observer.presence, account.userId, 'join');
    assert.deepEqual(alice.presence, []);

    const crossSpace = await join((await register('Other Space')).cookie, 'other');
    const visitor = await register('Visitor');
    const joined = await join(visitor.cookie);
    await until(() => alice.presence.length >= 1 && alice.room.state.players.has(joined.room.sessionId));
    assertPresence(alice.presence, visitor.userId, 'join');
    assert.deepEqual(crossSpace.presence, []);

    await delay(510); // The existing portal and quick travel handlers share a 500ms cooldown.
    assert.equal((await alice.room.request('portal', { zoneId: 'return-to-lobby' })).ok, true);
    await until(() => observer.room.state.players.get(sessionId)?.mapId === 'lobby');
    assertPresence(alice.presence, visitor.userId, 'join');
    assert.deepEqual(observer.presence.map(event => [event.kind, event.userId]), [['join', account.userId], ['join', visitor.userId]]);
    assert.deepEqual(crossSpace.presence, []);
  });

  test('canceling a queue ticket before joining leaves presence unchanged', async () => {
    const { observer, account, serverRoom } = await joinPair();
    serverRoom.maxClients = 2;
    const waiting = await register('Queued Visitor');
    const headers = { Cookie: waiting.cookie, Origin: endpoint, 'Content-Type': 'application/json' };
    const queued = await fetch(endpoint + '/api/space-queue', { method: 'POST', headers, body: JSON.stringify({ spaceId: 'main' }) });
    assert.equal(queued.status, 200, await queued.clone().text());
    const { ticket, ready } = await queued.json() as { ticket: string; ready: boolean };
    assert.equal(ready, false);
    const path = `${endpoint}/api/space-queue/main/${ticket}`;
    assert.equal((await fetch(path, { method: 'DELETE', headers })).status, 204);
    assert.equal((await fetch(path, { headers })).status, 410);
    await observer.room.request('status', { focus: true });
    assertPresence(observer.presence, account.userId, 'join');
    assert.equal(observer.room.state.players.size, 2);
  });

  test('status patches sync independently and reject empty or forged payloads', async () => {
    const { observer, alice, serverRoom } = await joinPair();
    const own = alice.room.sessionId;
    const other = observer.room.sessionId;
    const status = (sessionId: string) => {
      const player = observer.room.state.players.get(sessionId);
      assert.ok(player);
      return [player.away, player.focus];
    };
    assert.deepEqual(status(own), [false, false]);
    assert.deepEqual(status(other), [false, false]);
    alice.room.send('status', { away: true });
    alice.room.send('status', { focus: true });
    await until(() => status(own).every(Boolean));
    await alice.room.request('status', { away: false });
    await until(() => !status(own)[0]);
    assert.deepEqual(status(own), [false, true]);
    await alice.room.request('status', { focus: false });
    await until(() => !status(own)[1]);

    const extra = { focus: true, extra: true };
    const forged = { away: true, focus: true, sessionId: other, userId: observer.room.state.players.get(other)?.userId };
    await assert.rejects(alice.room.request('status', {}), /At least one status field is required/);
    await assert.rejects(alice.room.request('status', extra), /Unrecognized key.*extra/);
    await assert.rejects(alice.room.request('status', forged), /Unrecognized keys.*sessionId.*userId/);
    assert.deepEqual(status(own), [false, false]);
    assert.deepEqual(status(other), [false, false]);
    assert.equal(serverRoom.state.players.get(own)?.away, false);
    assert.equal(serverRoom.state.players.get(other)?.focus, false);
  });
});
