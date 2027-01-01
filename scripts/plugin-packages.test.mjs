import assert from 'node:assert/strict';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

test('v2 plugin packages load outside the workspace without npm dependencies', async t => {
  const staging = await mkdtemp(join(tmpdir(), 'impartation-plugin-packages-'));
  t.after(() => rm(staging, { recursive: true, force: true }));
  const files = ['client.js', 'manifest.json', 'server.js', 'style.css'];

  const web = join(staging, 'web');
  await mkdir(web);
  await Promise.all(files.map(file => copyFile(new URL(`../plugins/web/${file}`, import.meta.url), join(web, file))));
  await cp(new URL('../examples/plugins/dist', import.meta.url), staging, { recursive: true });

  for (const id of ['web', 'club-poll', 'jukebox']) {
    const directory = join(staging, id);
    assert.deepEqual((await readdir(directory)).sort(), files);
    const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
    assert.equal(manifest.id, id);
    assert.equal(manifest.apiVersion, 2);
    const client = await import(pathToFileURL(join(directory, 'client.js')).href);
    const server = await import(pathToFileURL(join(directory, 'server.js')).href);
    assert.equal(typeof client.default.mount, 'function');
    assert.equal(typeof server.default.create, 'function');
  }
});
