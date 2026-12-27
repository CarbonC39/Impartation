import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, type Room } from '@colyseus/sdk';
import { boot, type ColyseusTestServer } from '@colyseus/testing';
import {
  EMOTE_MAX_FILE_BYTES, EMOTE_MAX_FRAMES, EMOTE_MAX_PER_PACK, EMOTE_MAX_SCAN_BYTES, EMOTE_MAX_SCAN_MS, EMOTE_MAX_TOTAL,
  MAX_EMOTES_PER_CHAT_MESSAGE, emoteManifestResponseSchema, emoteShortcodeSchema, parseChatEmotes, type ChatMessage,
} from '@impartation/shared';
import { inspectEmoteImage } from '../src/emotes/inspect.js';
import { loadEmoteCatalog } from '../src/emotes/loader.js';
import { loadWorldRegistry } from '../src/world-loader.js';
import type { SpaceRoom } from '../src/rooms/SpaceRoom.js';
import type { createTestMap } from '../../../packages/shared/test-fixtures/world.js';
import { gif, jpeg, png, webp, webpLossy } from './emote-fixtures.js';
import { createRoomWorldFixture } from './world-fixture.js';

function scratch(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), 'workspace-emotes-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function makePack(root: string, name: string): string {
  const pack = join(root, 'emotes', name);
  mkdirSync(pack, { recursive: true });
  return pack;
}

test('inspectEmoteImage identifies supported formats and frames from binary headers', () => {
  for (const [image, extension, mimeType, frameCount] of [
    [png(), '.PNG', 'image/png', 1],
    [jpeg(), '.jpg', 'image/jpeg', 1],
    [jpeg(), '.JPEG', 'image/jpeg', 1],
    [webp(), '.webp', 'image/webp', 1],
    [webpLossy(), '.webp', 'image/webp', 1],
    [webp(1), '.webp', 'image/webp', 1],
    [webp(2), '.webp', 'image/webp', 2],
    [gif(), '.gif', 'image/gif', 1],
    [gif(2), '.gif', 'image/gif', 2],
  ] as const) {
    assert.deepEqual(inspectEmoteImage(image, extension), {
      ok: true, mimeType, frameCount, animated: frameCount > 1, width: 1, height: 1,
    });
    for (let size = 0; size < image.length; size++) {
      assert.equal(inspectEmoteImage(image.subarray(0, size), extension).ok, false, `${extension} prefix of ${size} bytes`);
    }
  }
  assert.equal(inspectEmoteImage(gif(2), '.gif', { maxFrames: 1 }).ok, false);
  assert.equal(inspectEmoteImage(png(2, 2), '.png', { maxDecodedPixels: 3 }).ok, false);
  assert.equal(inspectEmoteImage(png(2, 1), '.png', { maxDimension: 1 }).ok, false);
  const image = jpeg();
  // Marker fill, a stuffed FF byte and a restart marker can occur during scans.
  const paddedJpeg = Buffer.concat([image.subarray(0, -2), Buffer.from('ff00ffd0ff', 'hex'), image.subarray(-2)]);
  assert.equal(inspectEmoteImage(paddedJpeg, '.jpg').ok, true);
  assert.equal(inspectEmoteImage(paddedJpeg.subarray(0, -1), '.jpg').ok, false);
});

const heart = { type: 'emote', emote: 'heart', raw: ':比心:' } as const;
const tea = { type: 'emote', emote: 'tea', raw: ':喝茶:' } as const;
const shortcodeEmotes = new Map([['比心', heart.emote], ['喝茶', tea.emote]]);
const resolveByShortcode = (shortcode: string) => shortcodeEmotes.get(shortcode);
const textSegment = (text: string) => ({ type: 'text' as const, text });

test('parseChatEmotes preserves plain text, Unicode emoji, unknown tokens and timestamps', () => {
  for (const text of ['早安 🎉', ':unknown:', '12:30:00', '：比心：']) {
    assert.deepEqual(parseChatEmotes(text, resolveByShortcode), {
      kind: 'text-only', segments: [textSegment(text)], emoteCount: 0,
    });
  }
  assert.deepEqual(parseChatEmotes('', resolveByShortcode), { kind: 'text-only', segments: [], emoteCount: 0 });
});

test('parseChatEmotes classifies single and mixed emotes while preserving whitespace', () => {
  assert.deepEqual(parseChatEmotes(':比心:', resolveByShortcode), {
    kind: 'single-emote', segments: [heart], emoteCount: 1,
  });
  assert.deepEqual(parseChatEmotes('  :比心:  ', resolveByShortcode), {
    kind: 'single-emote', segments: [textSegment('  '), heart, textSegment('  ')], emoteCount: 1,
  });
  assert.deepEqual(parseChatEmotes('早安 :喝茶: 大家', resolveByShortcode), {
    kind: 'mixed', segments: [textSegment('早安 '), tea, textSegment(' 大家')], emoteCount: 1,
  });
  assert.deepEqual(parseChatEmotes(':比心::喝茶:', resolveByShortcode), {
    kind: 'mixed', segments: [heart, tea], emoteCount: 2,
  });
  assert.deepEqual(parseChatEmotes('早安 :unknown:比心: 大家 🎉', resolveByShortcode), {
    kind: 'mixed', segments: [textSegment('早安 :unknown'), heart, textSegment(' 大家 🎉')], emoteCount: 1,
  });
  assert.deepEqual(parseChatEmotes(':unknown:比心:', resolveByShortcode), {
    kind: 'mixed', segments: [textSegment(':unknown'), heart], emoteCount: 1,
  });
});

test('parseChatEmotes caps resolved tokens and preserves the rest as one text segment', () => {
  assert.equal(MAX_EMOTES_PER_CHAT_MESSAGE, 8);
  assert.deepEqual(parseChatEmotes(heart.raw.repeat(10), resolveByShortcode), {
    kind: 'mixed', segments: [...Array.from({ length: 8 }, () => heart), textSegment(heart.raw.repeat(2))],
    emoteCount: 8,
  });
  assert.deepEqual(parseChatEmotes(':比心::喝茶:', resolveByShortcode, 1), {
    kind: 'mixed', segments: [heart, textSegment(tea.raw)], emoteCount: 1,
  });
});

test('catalog keeps deterministic IDs, NFC labels and globally unique shortcodes across packs', t => {
  const worldRoot = scratch(t);
  const pack = makePack(worldRoot, '表情 包');
  const fileNames = ['开心 (1) 🎉.png', 'happy.png', 'happy.gif', 'Happy.png', 'Cafe\u0301.png', '比心.png'];
  for (const name of fileNames) writeFileSync(join(pack, name), name.endsWith('.gif') ? gif() : png());
  writeFileSync(join(pack, '.DS_Store'), 'ignored');
  writeFileSync(join(pack, 'pack.json'), JSON.stringify({ name: '  Friends  ', pixelArt: true }));
  const builtinDir = join(worldRoot, 'builtin');
  mkdirSync(join(builtinDir, 'faces'), { recursive: true });
  writeFileSync(join(builtinDir, 'faces', 'hi.png'), png());
  writeFileSync(join(builtinDir, 'faces', '比心.png'), png());
  const conflicting = makePack(worldRoot, 'faces');
  writeFileSync(join(conflicting, 'hi.png'), png());
  writeFileSync(join(conflicting, 'pack.json'), '{"pixelArt":false}');

  const catalog = loadEmoteCatalog({ worldRoot, builtinDir });
  assert.deepEqual(catalog.warnings, []);
  assert.deepEqual(emoteManifestResponseSchema.parse(catalog.manifest), catalog.manifest);
  assert.deepEqual(catalog.manifest.packs.map(item => [item.source, item.name, item.pixelArt]), [
    ['builtin', 'faces', false], ['world', 'faces', false], ['world', 'Friends', true],
  ]);
  assert.equal(catalog.manifest.packs[0]?.id, 'faces');
  assert.match(catalog.manifest.packs[1]!.id, /^faces-[a-f0-9]{8}$/);
  const friends = catalog.manifest.packs[2]!;
  assert.deepEqual(friends.emotes.map(emote => [emote.label, emote.shortcode]), [
    ['Café', 'Café'], ['Happy', 'Happy'], ['happy', 'happy_2'], ['happy', 'happy_3'],
    ['开心 (1) 🎉', '开心_(1)_🎉'], ['比心', '比心_2'],
  ]);
  assert.deepEqual(catalog.manifest.packs.slice(0, 2).map(item => item.emotes.map(emote => emote.shortcode)), [
    ['hi', '比心'], ['hi_2'],
  ]);
  const shortcodes = catalog.manifest.packs.flatMap(item => item.emotes.map(emote => emote.shortcode.toLowerCase()));
  assert.equal(new Set(shortcodes).size, shortcodes.length);
  assert.equal(new Set(friends.emotes.map(emote => emote.id)).size, fileNames.length);
  for (const item of friends.emotes) {
    assert.match(item.emoteId, /^[a-z0-9][a-z0-9_-]*-[a-f0-9]{8}$/);
    assert.match(item.url, /^\/api\/emotes\/[a-z0-9_-]+\/[a-z0-9_-]+\?v=[a-f0-9]{12}$/);
    assert.equal(Object.hasOwn(item, 'filePath'), false);
  }
  const cafe = friends.emotes[0]!;
  assert.equal(cafe.emoteId, `caf-${createHash('sha256').update('Café.png').digest('hex').slice(0, 8)}`);
  const equivalentRoot = scratch(t);
  const equivalentPack = makePack(equivalentRoot, '表情 包');
  writeFileSync(join(equivalentPack, 'Café.png'), png());
  const equivalent = loadEmoteCatalog({ worldRoot: equivalentRoot, includeDefault: false });
  assert.deepEqual(equivalent.manifest.packs[0]?.emotes[0], cafe);
});

test('catalog normalizes shortcode separators, clamps safely and falls back to the emote ID', t => {
  const worldRoot = scratch(t);
  const pack = makePack(worldRoot, 'shortcodes');
  const prefix = 'a'.repeat(47);
  for (const name of ['__早安 :： 大家__.png', '___.png', prefix + '🎉.png', prefix + '🎈.png']) {
    writeFileSync(join(pack, name), png());
  }
  const items = loadEmoteCatalog({ worldRoot, includeDefault: false }).manifest.packs[0]!.emotes;
  assert.deepEqual(items.map(item => emoteShortcodeSchema.parse(item.shortcode)), [
    items[0]!.emoteId, '早安_大家', prefix, prefix + '_2',
  ]);
});

test('invalid or oversized pack configuration falls back, and hidden or empty directories are silent', t => {
  const worldRoot = scratch(t);
  makePack(worldRoot, '.ignored');
  makePack(worldRoot, 'empty');
  const definitions = [
    ['broken', '{'],
    ['schema', '{"pixelArt":"yes"}'],
    ['oversized', ' '.repeat(16 * 1024 + 1)],
  ] as const;
  for (const [name, contents] of definitions) {
    const path = makePack(worldRoot, name);
    writeFileSync(join(path, 'pack.json'), contents);
    writeFileSync(join(path, 'valid.png'), png());
  }
  const catalog = loadEmoteCatalog({ worldRoot, builtinDir: join(worldRoot, 'absent') });
  assert.deepEqual(catalog.manifest.packs.map(pack => [pack.name, pack.pixelArt]), [
    ['broken', false], ['oversized', false], ['schema', false],
  ]);
  assert.equal(catalog.warnings.length, definitions.length);
  assert.ok(catalog.warnings.every(warning => warning.includes('pack.json')));
});

test('world registry includeDefault controls builtin packs independently of world packs', t => {
  const fixture = createRoomWorldFixture();
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }));
  const builtin = scratch(t);
  const pack = join(builtin, 'default');
  mkdirSync(pack, { recursive: true });
  writeFileSync(join(pack, 'one.png'), png());
  writeFileSync(join(makePack(fixture.directory, 'world'), 'two.png'), png());
  const registry: Record<string, unknown> = JSON.parse(readFileSync(fixture.registryPath, 'utf8'));
  for (const [emotes, expected] of [[{}, true], [{ includeDefault: false }, false]] as const) {
    writeFileSync(fixture.registryPath, JSON.stringify({ ...registry, emotes }));
    const loaded = loadWorldRegistry(fixture.registryPath);
    assert.equal(loaded.includeDefaultEmotes, expected);
    const catalog = loadEmoteCatalog({ worldRoot: loaded.worldRoot, includeDefault: loaded.includeDefaultEmotes, builtinDir: builtin });
    assert.deepEqual(catalog.manifest.packs.map(item => item.id), expected ? ['default', 'world'] : ['world']);
  }
});

test('catalog warns and skips unsupported, corrupt, oversized, and over-budget images', t => {
  const worldRoot = scratch(t);
  const pack = makePack(worldRoot, 'examples');
  const corrupt = {
    'script.svg': [Buffer.from('<svg/>'), /extension/i],
    'svg.png': [Buffer.from('<svg/>'), /signature/i],
    'text.png': [Buffer.from('hello'), /signature/i],
    'gif.png': [gif(), /signature/i],
    'jpeg.png': [jpeg(), /signature/i],
    'png.webp': [png(), /signature/i],
    'apng.png': [png(1, 1, true), /APNG/],
    'truncated.png': [png().subarray(0, -1), /IEND|truncated/i],
    'truncated.jpeg': [jpeg().subarray(0, -1), /EOI/],
    'truncated.gif': [gif().subarray(0, -1), /trailer/i],
    'truncated.webp': [webp().subarray(0, -1), /RIFF/i],
    'large.png': [Buffer.alloc(EMOTE_MAX_FILE_BYTES + 1), /maximum allowed size/i],
    'wide.png': [png(513, 1), /dimensions/i],
    'frames.gif': [gif(EMOTE_MAX_FRAMES + 1), /frame count/i],
    'frames.webp': [webp(EMOTE_MAX_FRAMES + 1), /frame count/i],
    'pixels.gif': [gif(62, 512, 512), /pixel budget/i],
    'pixels.webp': [webp(62, 512, 512), /pixel budget/i],
  } as const;
  for (const [name, [buffer]] of Object.entries(corrupt)) writeFileSync(join(pack, name), buffer);
  writeFileSync(join(pack, 'valid.webp'), webp(2));
  mkdirSync(join(pack, 'nested'));
  const catalog = loadEmoteCatalog({ worldRoot });
  assert.deepEqual(catalog.manifest.packs[0]?.emotes.map(item => item.label), ['valid']);
  assert.equal(catalog.warnings.length, Object.keys(corrupt).length + 1);
  for (const [name, [, reason]] of Object.entries(corrupt)) {
    assert.match(catalog.warnings.find(warning => warning.includes('/' + name + '"')) ?? '', reason, name);
  }
  assert.ok(catalog.warnings.some(warning => warning.includes('nested') && warning.includes('regular file')));
});

test('catalog confines roots, pack directories, metadata and images and checks both extensions', t => {
  const worldRoot = scratch(t);
  const outside = scratch(t);
  const outsidePack = makePack(outside, 'outside');
  writeFileSync(join(outsidePack, 'pixel.png'), png());
  writeFileSync(join(outsidePack, 'pack.json'), '{"name":"Escaped"}');
  symlinkSync(join(outside, 'emotes'), join(worldRoot, 'emotes'), 'dir');
  const escapedRoot = loadEmoteCatalog({ worldRoot });
  assert.equal(escapedRoot.byQualifiedId.size, 0);
  assert.match(escapedRoot.warnings.join('\n'), /outside world root/);
  rmSync(join(worldRoot, 'emotes'));

  const pack = makePack(worldRoot, 'safe');
  writeFileSync(join(pack, 'valid.png'), png());
  writeFileSync(join(pack, '.pixel.svg'), png());
  symlinkSync(join(outsidePack, 'pixel.png'), join(pack, 'escape.png'), 'file');
  symlinkSync(join(outsidePack, 'pack.json'), join(pack, 'pack.json'), 'file');
  symlinkSync(outsidePack, join(worldRoot, 'emotes', 'escape'), 'dir');
  symlinkSync(join(pack, '.pixel.svg'), join(pack, 'allowed.png'), 'file');
  symlinkSync(join(pack, 'valid.png'), join(pack, 'denied.svg'), 'file');
  const catalog = loadEmoteCatalog({ worldRoot });
  assert.deepEqual(catalog.manifest.packs.map(item => item.name), ['safe']);
  assert.deepEqual(catalog.manifest.packs[0]?.emotes.map(item => item.label), ['valid']);
  assert.equal(catalog.warnings.filter(line => /outside emotes root/.test(line)).length, 3);
  assert.equal(catalog.warnings.filter(line => /Disallowed file extension/.test(line)).length, 2);
});

test('catalog enforces per-pack and global limits in sorted order', t => {
  const worldRoot = scratch(t);
  const pixel = png();
  for (let packIndex = 0; packIndex <= EMOTE_MAX_TOTAL / EMOTE_MAX_PER_PACK; packIndex++) {
    const pack = makePack(worldRoot, `pack-${packIndex}`);
    for (let image = EMOTE_MAX_PER_PACK; image >= 0; image--) {
      writeFileSync(join(pack, `pixel-${String(image).padStart(3, '0')}.png`), pixel);
    }
  }
  const catalog = loadEmoteCatalog({ worldRoot });
  assert.equal(catalog.byQualifiedId.size, EMOTE_MAX_TOTAL);
  assert.equal(catalog.manifest.packs.length, EMOTE_MAX_TOTAL / EMOTE_MAX_PER_PACK);
  assert.equal(catalog.manifest.packs[0]?.emotes.length, EMOTE_MAX_PER_PACK);
  assert.equal(catalog.manifest.packs[0]?.emotes.at(-1)?.label, 'pixel-199');
  assert.match(catalog.warnings.join('\n'), /pack limit of 200/);
  assert.match(catalog.warnings.join('\n'), /catalog limit of 1000/);
});

test('catalog counts rejected file contents against its aggregate read budget', t => {
  const worldRoot = scratch(t);
  const pack = makePack(worldRoot, 'many');
  writeFileSync(join(pack, '000.png'), png());
  const invalid = join(pack, '.invalid.png');
  writeFileSync(invalid, Buffer.alloc(EMOTE_MAX_FILE_BYTES));
  for (let index = 1; index <= EMOTE_MAX_SCAN_BYTES / EMOTE_MAX_FILE_BYTES; index++) {
    symlinkSync(invalid, join(pack, `invalid-${String(index).padStart(3, '0')}.png`), 'file');
  }
  writeFileSync(join(pack, 'last.png'), png());
  const catalog = loadEmoteCatalog({ worldRoot });
  assert.deepEqual(catalog.manifest.packs[0]?.emotes.map(item => item.label), ['000']);
  assert.match(catalog.warnings.at(-1) ?? '', /scan byte budget exceeded/);
});

test('catalog stops scanning when its elapsed time budget expires', t => {
  const worldRoot = scratch(t);
  writeFileSync(join(makePack(worldRoot, 'test'), 'image.png'), png());
  let elapsed = 0;
  const clock = t.mock.method(performance, 'now', () => {
    elapsed += EMOTE_MAX_SCAN_MS / 4;
    return elapsed;
  });
  try {
    const catalog = loadEmoteCatalog({ worldRoot, includeDefault: false });
    assert.equal(catalog.byQualifiedId.size, 0);
    assert.deepEqual(catalog.warnings, ['Emotes: scan time budget exceeded; remaining entries skipped']);
  } finally {
    clock.mock.restore();
  }
});

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for room events');
    await delay(10);
  }
}

describe('emotes over HTTP and Colyseus WebSocket', { timeout: 30_000 }, () => {
  const endpoint = 'http://127.0.0.1:2568';
  let harness: ColyseusTestServer<typeof import('../src/app.config.js').server>;
  let database: typeof import('../src/db.js').db;
  let fixtureRoot: string;
  const connections: Room<SpaceRoom>[] = [];
  const image = png();
  let emoteId: string;

  before(async () => {
    const fixture = createRoomWorldFixture({ includePortal: true });
    fixtureRoot = fixture.directory;
    const hiddenWorld = join(fixtureRoot, '.world');
    mkdirSync(hiddenWorld);
    for (const name of ['lobby.tmj', 'studio.tmj', 'registry.json', 'tiles.png']) {
      renameSync(join(fixtureRoot, name), join(hiddenWorld, name));
    }
    const lobbyPath = join(hiddenWorld, 'lobby.tmj');
    const lobby: ReturnType<typeof createTestMap> = JSON.parse(readFileSync(lobbyPath, 'utf8'));
    lobby.layers[3].objects.push(
      { id: 31, name: 'near room', class: 'privateArea', x: 144, y: 128, width: 96, height: 96 },
      { id: 32, name: 'far room', class: 'privateArea', x: 480, y: 448, width: 96, height: 32 },
    );
    writeFileSync(lobbyPath, JSON.stringify(lobby));
    const pack = makePack(hiddenWorld, 'custom');
    writeFileSync(join(pack, '开心 (1) 🎉.png'), image);
    writeFileSync(join(pack, 'pack.json'), '{"name":"Custom","pixelArt":true}');
    process.env.DATABASE_PATH = ':memory:';
    process.env.MAP_REGISTRY_PATH = join(hiddenWorld, 'registry.json');
    const { server } = await import('../src/app.config.js');
    ({ db: database } = await import('../src/db.js'));
    const { loadedEmotes } = await import('../src/emotes/index.js');
    emoteId = loadedEmotes.manifest.packs.find(item => item.id === 'custom')!.emotes[0]!.id;
    harness = await boot(server);
  });

  after(async () => {
    await Promise.all(connections.filter(room => room.connection.isOpen).map(room => room.leave()));
    await harness?.shutdown();
    database?.close();
    if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
  });

  test('serves the public manifest and only whitelisted image IDs with correct cache headers', async () => {
    const response = await fetch(endpoint + '/api/emotes/manifest');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const manifest = emoteManifestResponseSchema.parse(await response.json());
    const item = manifest.packs.find(pack => pack.id === 'custom')?.emotes[0];
    assert.ok(item);
    assert.equal(item.id, emoteId);
    assert.equal(item.label, '开心 (1) 🎉');
    assert.equal(item.shortcode, '开心_(1)_🎉');
    const [assetPath] = item.url.split('?');
    for (const [path, cache] of [
      [item.url, 'public, max-age=31536000, immutable'],
      [assetPath, 'no-store'],
      [assetPath + '?v=wrong', 'no-store'],
      [item.url + '&v=wrong', 'no-store'],
    ] as const) {
      const asset = await fetch(endpoint + path);
      assert.equal(asset.status, 200);
      assert.equal(asset.headers.get('content-type'), 'image/png');
      assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(asset.headers.get('cache-control'), cache);
      assert.deepEqual(Buffer.from(await asset.arrayBuffer()), image);
    }
    for (const path of ['custom/missing', 'custom/pack.json', 'pack.json', 'custom/%2E%2E%2Fregistry.json', 'custom/assets/extra']) {
      assert.equal((await fetch(`${endpoint}/api/emotes/${path}`)).status, 404, path);
    }
  });

  async function joinRoom(name: string) {
    const username = `user_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const registered = await fetch(endpoint + '/api/register', {
      method: 'POST', headers: { Origin: endpoint, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'password1234', displayName: name }),
    });
    assert.equal(registered.status, 200, await registered.clone().text());
    const cookie = registered.headers.getSetCookie().map(header => header.split(';')[0]).join('; ');
    const client = new Client<typeof import('../src/app.config.js').server>(endpoint, { headers: { Cookie: cookie } });
    const room = await client.joinOrCreate('space', { name: 'Client-supplied name', spaceId: 'main' });
    connections.push(room);
    const chat: ChatMessage[] = [];
    room.onMessage('presence', () => {});
    room.onMessage('chat', event => chat.push(event));
    await room.waitForInitialState();
    return { room, chat };
  }

  test('chat with a shortcode preserves private-area isolation', async () => {
    const sender = await joinRoom('Private sender');
    const peer = await joinRoom('Private peer');
    const publicPeer = await joinRoom('Public peer');
    const otherArea = await joinRoom('Other private area');
    const room = harness.getRoomById<SpaceRoom>(sender.room.roomId);
    const place = (client: Room<SpaceRoom>, x: number, y: number) => {
      const player = room.state.players.get(client.sessionId)!;
      player.x = x;
      player.y = y;
      return player;
    };
    const a = place(sender.room, 168, 160);
    const b = place(peer.room, 200, 180);
    const c = place(otherArea.room, 500, 460);
    const d = place(publicPeer.room, 500, 350);
    room['interactions'].access.tick();
    assert.deepEqual([a.privateAreaId, b.privateAreaId, c.privateAreaId, d.privateAreaId], ['31', '31', '32', '']);

    const text = '早安 :开心_(1)_🎉:';
    sender.room.send('chat', { text });
    await until(() => peer.chat.length === 1);

    // The public message also confirms delivery on each excluded client's connection.
    const publicText = 'Public chat';
    const listeners = [sender, peer, publicPeer, otherArea];
    publicPeer.room.send('chat', { text: publicText });
    await until(() => listeners.every(listener => listener.chat.some(message => message.text === publicText)));

    const message = peer.chat[0]!;
    assert.equal(message.text, text);
    assert.equal(message.name, 'Private sender');
    assert.equal(message.sessionId, sender.room.sessionId);
    assert.equal(message.privateAreaId, '31');
    assert.deepEqual(sender.chat[0], message);
    assert.deepEqual(publicPeer.chat.map(event => event.text), [publicText]);
    assert.deepEqual(otherArea.chat.map(event => event.text), [publicText]);
  });
});
