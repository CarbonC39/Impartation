import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

async function listPluginIds(baseDir) {
  const entries = await readdir(baseDir, { withFileTypes: true });
  const ids = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === 'dist' || entry.name.startsWith('.')) continue;
    const info = await lstat(join(baseDir, entry.name));
    if (!info.isDirectory()) continue;
    const manifestInfo = await lstat(join(baseDir, entry.name, 'manifest.json')).catch(() => undefined);
    if (manifestInfo?.isFile()) ids.push(entry.name);
  }
  return ids;
}

async function verifyPublishedPackage(directory, expectedId) {
  const entries = (await readdir(directory)).sort();
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  assert.equal(manifest.id, expectedId);
  assert.equal(manifest.apiVersion, 2);

  const expectedFiles = ['manifest.json'];
  if (manifest.client) expectedFiles.push('client.js');
  if (manifest.client?.style) expectedFiles.push('style.css');
  if (manifest.server) expectedFiles.push('server.js');
  if (entries.includes('assets')) expectedFiles.push('assets');
  expectedFiles.sort();
  assert.deepEqual(entries, expectedFiles, `Published package "${expectedId}" must contain only manifest-declared artifacts`);

  if (manifest.client) {
    const client = await import(pathToFileURL(join(directory, 'client.js')).href);
    assert.equal(typeof client.default?.mount, 'function');
  }
  if (manifest.server) {
    const server = await import(pathToFileURL(join(directory, 'server.js')).href);
    assert.equal(typeof server.default?.create, 'function');
  }
}

test('v2 official and example plugin packages publish cleanly to dist and load outside the workspace', async t => {
  const staging = await mkdtemp(join(tmpdir(), 'impartation-plugin-packages-'));
  t.after(() => rm(staging, { recursive: true, force: true }));

  const officialSourceIds = await listPluginIds(join(repoRoot, 'plugins'));
  const officialDistDir = join(repoRoot, 'plugins/dist');
  const officialDistIds = (await readdir(officialDistDir)).filter(name => !name.startsWith('.')).sort();
  assert.ok(officialDistIds.includes('web'), 'Official dist must include web');
  assert.deepEqual(officialDistIds, officialSourceIds, 'Official dist set must match official plugin sources');

  const exampleSourceIds = await listPluginIds(join(repoRoot, 'examples/plugins'));
  const exampleDistDir = join(repoRoot, 'examples/plugins/dist');
  const exampleDistIds = (await readdir(exampleDistDir)).filter(name => !name.startsWith('.')).sort();
  assert.ok(exampleDistIds.includes('club-poll'), 'Example dist must include club-poll');
  assert.deepEqual(exampleDistIds, exampleSourceIds, 'Example dist set must match example plugin sources');

  const officialStaging = join(staging, 'official');
  const exampleStaging = join(staging, 'examples');
  await mkdir(officialStaging, { recursive: true });
  await mkdir(exampleStaging, { recursive: true });
  await cp(officialDistDir, officialStaging, { recursive: true });
  await cp(exampleDistDir, exampleStaging, { recursive: true });

  for (const id of officialDistIds) {
    await verifyPublishedPackage(join(officialStaging, id), id);
  }
  for (const id of exampleDistIds) {
    await verifyPublishedPackage(join(exampleStaging, id), id);
  }
});
