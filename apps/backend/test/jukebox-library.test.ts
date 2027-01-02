import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import express from 'express';
import type { WorldRegistry, Zone } from '@impartation/shared';
import {
  DEFAULT_JUKEBOX_COLLECTION,
  isValidJukeboxCollectionName,
  loadJukeboxLibrary,
  matchesIfNoneMatch,
  resolveJukeboxFile,
} from '../src/jukebox-library.js';

function createWavBuffer(durationMs: number, sampleRate = 8000): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const numSamples = Math.max(1, Math.round((durationMs / 1000) * sampleRate));
  const dataSize = numSamples * numChannels * bytesPerSample;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * numChannels * bytesPerSample, 28);
  buffer.writeUInt16LE(numChannels * bytesPerSample, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000);
    buffer.writeInt16LE(sample, 44 + i * 2);
  }
  return buffer;
}

function makeJukeboxZone(id: string, collection?: unknown): Zone {
  return {
    id,
    kind: 'jukebox',
    resourceId: `res-${id}`,
    x: 0,
    y: 0,
    width: 32,
    height: 32,
    properties: collection === undefined ? {} : { collection },
  };
}

function makeRegistry(zonesByMap: Record<string, Zone[]>): WorldRegistry {
  const mapIds = Object.keys(zonesByMap);
  return {
    spaces: [
      {
        id: 'main',
        name: 'Main',
        description: '',
        cover: '/cover.png',
        maps: mapIds,
        initialMap: mapIds[0] ?? 'lobby',
      },
    ],
    maps: mapIds.map(mapId => ({
      id: mapId,
      defaultSpawn: 'spawn',
      url: `/api/maps/${mapId}/map.json`,
      world: {
        width: 160,
        height: 160,
        tileSize: 16,
        spawns: { spawn: { x: 16, y: 16 } },
        collisions: [],
        zones: zonesByMap[mapId]!,
        actions: [],
        selectors: [],
        variantTargets: [],
      },
    })),
  };
}

const tempRoots: string[] = [];
function makeTempDir(prefix = 'impartation-jukebox-'): string {
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('isValidJukeboxCollectionName', () => {
  test('accepts simple directory names and rejects traversal/hidden/non-string values', () => {
    for (const valid of ['default', 'cafe', 'lo-fi_2', 'A1', '咖啡厅', 'vol.1']) {
      assert.equal(isValidJukeboxCollectionName(valid), true, valid);
    }
    for (const invalid of ['', '   ', '.', '..', '.hidden', '../secret', 'a/b', 'a\\b', 'cafe ', 'bad\0name', 'cafe?x=1', 'a#b', 'a%20b', '__proto__', 'constructor', 'prototype', 'a'.repeat(65), 123, null, undefined]) {
      assert.equal(isValidJukeboxCollectionName(invalid), false, String(invalid));
    }
  });
});

describe('matchesIfNoneMatch', () => {
  test('matches exact, weak, comma-separated, and wildcard ETags', () => {
    assert.equal(matchesIfNoneMatch('"abc123"', '"abc123"'), true);
    assert.equal(matchesIfNoneMatch('W/"abc123"', '"abc123"'), true);
    assert.equal(matchesIfNoneMatch('"other", "abc123"', '"abc123"'), true);
    assert.equal(matchesIfNoneMatch(['"other"', 'W/"abc123"'], '"abc123"'), true);
    assert.equal(matchesIfNoneMatch('*', '"abc123"'), true);
    assert.equal(matchesIfNoneMatch('"other"', '"abc123"'), false);
    assert.equal(matchesIfNoneMatch(undefined, '"abc123"'), false);
  });
});

describe('loadJukeboxLibrary', () => {
  test('does not scan audio/jukebox when no jukebox zones exist', async () => {
    const worldRoot = makeTempDir();
    const defaultDir = join(worldRoot, 'audio', 'jukebox', 'default');
    mkdirSync(defaultDir, { recursive: true });
    writeFileSync(join(defaultDir, 'broken.mp3'), 'not an mp3');
    writeFileSync(join(defaultDir, 'song.wav'), createWavBuffer(1000));

    const library = await loadJukeboxLibrary(worldRoot, makeRegistry({ lobby: [] }));
    assert.deepEqual(library.collections, {});
    assert.equal(library.files.size, 0);
    assert.deepEqual(library.warnings, []);
  });

  test('scans only referenced collections with natural sort, Unicode titles, durations, and warning isolation', async () => {
    const worldRoot = makeTempDir();
    const defaultDir = join(worldRoot, 'audio', 'jukebox', DEFAULT_JUKEBOX_COLLECTION);
    const cafeDir = join(worldRoot, 'audio', 'jukebox', 'cafe');
    const unusedDir = join(worldRoot, 'audio', 'jukebox', 'unused');
    const outsideDir = makeTempDir('impartation-jukebox-outside-');
    mkdirSync(defaultDir, { recursive: true });
    mkdirSync(cafeDir, { recursive: true });
    mkdirSync(unusedDir, { recursive: true });
    mkdirSync(join(defaultDir, 'subdir'), { recursive: true });

    const outsideAudio = join(outsideDir, 'escape.wav');
    writeFileSync(outsideAudio, createWavBuffer(500));

    writeFileSync(join(defaultDir, '10 雨夜 钢琴.wav'), createWavBuffer(1250));
    writeFileSync(join(defaultDir, '2 Morning Coffee.WAV'), createWavBuffer(750));
    writeFileSync(join(defaultDir, '.hidden.wav'), createWavBuffer(500));
    writeFileSync(join(defaultDir, '.DS_Store'), 'junk');
    writeFileSync(join(defaultDir, 'corrupt.mp3'), 'definitely not audio bytes');
    writeFileSync(join(defaultDir, 'empty.wav'), Buffer.alloc(0));
    writeFileSync(join(defaultDir, 'notes.txt'), 'readme');
    symlinkSync(outsideAudio, join(defaultDir, 'escape-link.wav'));
    symlinkSync(join(defaultDir, '2 Morning Coffee.WAV'), join(defaultDir, 'internal-link.wav'));

    writeFileSync(join(cafeDir, '午后.wav'), createWavBuffer(1000));
    writeFileSync(join(unusedDir, 'corrupt-unused.mp3'), 'should never be scanned');

    const registry = makeRegistry({
      lobby: [
        makeJukeboxZone('jb-default'),
        makeJukeboxZone('jb-invalid-traversal', '../secret'),
        makeJukeboxZone('jb-invalid-slash', 'a/b'),
        makeJukeboxZone('jb-invalid-hidden', '.hidden'),
        makeJukeboxZone('jb-invalid-num', 42),
      ],
      cafe: [
        makeJukeboxZone('jb-cafe', 'cafe'),
        makeJukeboxZone('jb-missing', 'missing_col'),
      ],
    });

    const library = await loadJukeboxLibrary(worldRoot, registry);

    assert.deepEqual(Object.keys(library.collections).sort(), ['cafe', 'default', 'missing_col']);
    assert.equal('unused' in library.collections, false);
    assert.deepEqual(library.collections.missing_col, []);

    const defaultTracks = library.collections.default!;
    assert.equal(defaultTracks.length, 2);
    assert.equal(defaultTracks[0]!.title, '2 Morning Coffee');
    assert.equal(defaultTracks[0]!.durationMs, 750);
    assert.match(defaultTracks[0]!.id, /^[a-zA-Z0-9_-]{1,128}$/);
    assert.match(defaultTracks[0]!.url, new RegExp(`^/api/jukebox/default/${defaultTracks[0]!.id}\\?v=[a-f0-9]{12}$`));

    assert.equal(defaultTracks[1]!.title, '10 雨夜 钢琴');
    assert.equal(defaultTracks[1]!.durationMs, 1250);
    assert.match(defaultTracks[1]!.id, /^[a-zA-Z0-9_-]{1,128}$/);
    assert.match(defaultTracks[1]!.url, new RegExp(`^/api/jukebox/default/${defaultTracks[1]!.id}\\?v=[a-f0-9]{12}$`));

    const cafeTracks = library.collections.cafe!;
    assert.equal(cafeTracks.length, 1);
    assert.equal(cafeTracks[0]!.title, '午后');
    assert.equal(cafeTracks[0]!.durationMs, 1000);
    assert.equal(library.files.size, 3);

    const warningText = library.warnings.join('\n');
    assert.match(warningText, /corrupt\.mp3/);
    assert.match(warningText, /empty\.wav/);
    assert.match(warningText, /notes\.txt/);
    assert.match(warningText, /subdir/);
    assert.match(warningText, /escape-link\.wav/);
    assert.match(warningText, /internal-link\.wav/);
    assert.match(warningText, /missing_col/);
    assert.match(warningText, /\.\.\/secret/);
    assert.match(warningText, /a\/b/);
    assert.match(warningText, /\.hidden/);
    assert.doesNotMatch(warningText, /\.DS_Store/);
    assert.doesNotMatch(warningText, /\.hidden\.wav/);
    assert.doesNotMatch(warningText, /corrupt-unused\.mp3/);
  });

  test('updates version hash in URL when file content is replaced', async () => {
    const worldRoot = makeTempDir();
    const defaultDir = join(worldRoot, 'audio', 'jukebox', 'default');
    mkdirSync(defaultDir, { recursive: true });
    const trackPath = join(defaultDir, 'theme.wav');
    const registry = makeRegistry({ lobby: [makeJukeboxZone('jb-1')] });

    writeFileSync(trackPath, createWavBuffer(500, 8000));
    const first = await loadJukeboxLibrary(worldRoot, registry);
    const firstTrack = first.collections.default![0]!;

    writeFileSync(trackPath, createWavBuffer(1200, 8000));
    const second = await loadJukeboxLibrary(worldRoot, registry);
    const secondTrack = second.collections.default![0]!;

    assert.equal(secondTrack.id, firstTrack.id);
    assert.notEqual(secondTrack.url, firstTrack.url);
    assert.equal(secondTrack.durationMs, 1200);
  });

  test('rejects symlinked collection directory and symlinked audio/jukebox root', async () => {
    const outsideDir = makeTempDir('impartation-jukebox-ext-');
    writeFileSync(join(outsideDir, 'secret.wav'), createWavBuffer(500));

    const worldA = makeTempDir();
    mkdirSync(join(worldA, 'audio', 'jukebox'), { recursive: true });
    symlinkSync(outsideDir, join(worldA, 'audio', 'jukebox', 'default'));

    const libA = await loadJukeboxLibrary(worldA, makeRegistry({ lobby: [makeJukeboxZone('jb-1')] }));
    assert.deepEqual(libA.collections.default, []);
    assert.equal(libA.files.size, 0);
    assert.match(libA.warnings.join('\n'), /symbolic link/);

    const worldB = makeTempDir();
    mkdirSync(join(worldB, 'audio'), { recursive: true });
    symlinkSync(outsideDir, join(worldB, 'audio', 'jukebox'));

    const libB = await loadJukeboxLibrary(worldB, makeRegistry({ lobby: [makeJukeboxZone('jb-1')] }));
    assert.deepEqual(libB.collections.default, []);
    assert.equal(libB.files.size, 0);
    assert.match(libB.warnings.join('\n'), /symbolic link/);
  });

  test('returns empty collections with warnings when audio/jukebox directory is absent', async () => {
    const worldRoot = makeTempDir();
    const library = await loadJukeboxLibrary(worldRoot, makeRegistry({ lobby: [makeJukeboxZone('jb-1')] }));
    assert.deepEqual(library.collections, { default: [] });
    assert.equal(library.files.size, 0);
    assert.equal(library.warnings.length, 1);
    assert.match(library.warnings[0]!, /does not exist/);
  });
});

describe('jukebox HTTP serving (Range, cache, hidden world path, symlink swap)', () => {
  let server: Server | undefined;

  after(async () => {
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server!.close(error => (error ? reject(error) : resolve()));
    });
  });

  test('serves versioned audio with Range, ETag, Cache-Control, dotfiles support, and traversal/swap protection', async () => {
    const parent = makeTempDir();
    const hiddenWorld = join(parent, '.hidden-world');
    const colDir = join(hiddenWorld, 'audio', 'jukebox', '咖啡厅');
    mkdirSync(colDir, { recursive: true });
    const wavBytes = createWavBuffer(1000);
    const trackPath = join(colDir, '雨夜 咖啡.wav');
    writeFileSync(trackPath, wavBytes);

    const library = await loadJukeboxLibrary(hiddenWorld, makeRegistry({ lobby: [makeJukeboxZone('jb-1', '咖啡厅')] }));
    const track = library.collections['咖啡厅']![0]!;
    const entry = library.files.get(`咖啡厅/${track.id}`)!;

    const app = express();
    app.use('/api', (_req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    });
    app.get('/api/jukebox/:collection/:trackId', (req, res) => {
      const resolved = resolveJukeboxFile(library.files, req.params.collection, req.params.trackId);
      if (!resolved) {
        res.sendStatus(404);
        return;
      }
      res.setHeader('Content-Type', resolved.mimeType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('ETag', resolved.etag);
      res.setHeader('Cache-Control', req.query.v === resolved.contentHash ? 'public, max-age=31536000, immutable' : 'no-store');
      if ((req.method === 'GET' || req.method === 'HEAD') && matchesIfNoneMatch(req.headers['if-none-match'], resolved.etag)) {
        res.status(304).end();
        return;
      }
      res.sendFile(
        resolved.filePath,
        { dotfiles: 'allow', etag: false, lastModified: false, cacheControl: false },
        (error: (NodeJS.ErrnoException & { status?: number; statusCode?: number; headers?: Record<string, string> }) | undefined) => {
          if (!error || res.headersSent || res.destroyed || error.code === 'ECONNABORTED') return;
          res.setHeader('Cache-Control', 'no-store');
          res.removeHeader('ETag');
          res.removeHeader('Accept-Ranges');
          if (error.headers) {
            for (const [key, value] of Object.entries(error.headers)) {
              res.setHeader(key, value);
            }
          }
          res.status(error.statusCode ?? error.status ?? 500).end();
        },
      );
    });
    app.use('/api/jukebox', (_req, res) => {
      res.sendStatus(404);
    });

    server = createServer(app);
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const [trackPathUrl] = track.url.split('?');

    // Full GET with matching version
    const full = await fetch(`${base}${track.url}`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), 'audio/wav');
    assert.equal(full.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal(full.headers.get('etag'), entry.etag);
    assert.equal(full.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), wavBytes);

    // Missing, wrong, and duplicate ?v=
    for (const url of [trackPathUrl!, `${trackPathUrl}?v=wrong`, `${track.url}&v=wrong`]) {
      const res = await fetch(`${base}${url}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      await res.arrayBuffer();
    }

    // If-None-Match -> 304
    const notModified = await fetch(`${base}${track.url}`, { headers: { 'If-None-Match': entry.etag } });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.get('etag'), entry.etag);

    // HEAD request
    const head = await fetch(`${base}${track.url}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(wavBytes.length));

    // Byte range requests
    const slice = await fetch(`${base}${track.url}`, { headers: { Range: 'bytes=0-43' } });
    assert.equal(slice.status, 206);
    assert.equal(slice.headers.get('content-range'), `bytes 0-43/${wavBytes.length}`);
    assert.equal(slice.headers.get('content-length'), '44');
    assert.deepEqual(Buffer.from(await slice.arrayBuffer()), wavBytes.subarray(0, 44));

    const suffix = await fetch(`${base}${track.url}`, { headers: { Range: 'bytes=-16' } });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers.get('content-range'), `bytes ${wavBytes.length - 16}-${wavBytes.length - 1}/${wavBytes.length}`);
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), wavBytes.subarray(wavBytes.length - 16));

    const invalidRange = await fetch(`${base}${track.url}`, { headers: { Range: 'bytes=9999999-' } });
    assert.equal(invalidRange.status, 416);
    assert.equal(invalidRange.headers.get('content-range'), `bytes */${wavBytes.length}`);
    assert.equal(invalidRange.headers.get('cache-control'), 'no-store');
    assert.equal(invalidRange.headers.get('etag'), null);

    // Missing / traversal paths
    for (const badPath of ['default/missing', 'default/%2E%2E%2Fregistry.json', '%2E%2E/secret', 'unused/song', 'default/assets/extra']) {
      assert.equal((await fetch(`${base}/api/jukebox/${badPath}`)).status, 404, badPath);
    }

    // In-place overwrite must invalidate stale immutable ETag entry
    writeFileSync(trackPath, createWavBuffer(1500));
    assert.equal(resolveJukeboxFile(library.files, '咖啡厅', track.id), undefined);
    assert.equal((await fetch(`${base}${track.url}`)).status, 404);

    // Runtime symlink swap must be refused
    const outsideDir = makeTempDir();
    const decoy = join(outsideDir, 'decoy.wav');
    writeFileSync(decoy, wavBytes);
    unlinkSync(trackPath);
    symlinkSync(decoy, trackPath);
    assert.equal(resolveJukeboxFile(library.files, '咖啡厅', track.id), undefined);
    assert.equal((await fetch(`${base}${track.url}`)).status, 404);
  });
});
