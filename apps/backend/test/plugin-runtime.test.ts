import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadServerPluginModule, readPluginArtifact } from '../src/plugin-runtime.js';

test('client artifacts are served byte for byte with stable content hashes', t => {
  const root = mkdtempSync(join(tmpdir(), 'impartation-artifacts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = Buffer.from('/* 中文 */\r\nexport default { mount() {} };\n');
  const js = join(root, 'client.js');
  const css = join(root, 'style.css');
  writeFileSync(js, source);
  writeFileSync(css, source);
  const first = readPluginArtifact(js);
  assert.deepEqual(first.code, source);
  assert.equal(readPluginArtifact(css).hash, first.hash);
  writeFileSync(js, Buffer.concat([source, Buffer.from(' ')]));
  assert.notEqual(readPluginArtifact(js).hash, first.hash);
});

test('Node loads v2 ESM and builtin imports with no tsx or node_modules in the plugin directory', t => {
  const root = mkdtempSync(join(tmpdir(), 'impartation-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'io.example.standalone');
  mkdirSync(directory);
  writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}');
  const file = join(directory, 'server.js');
  writeFileSync(file, `
    import { basename } from 'node:path';
    export default {
      create() { return { onMapState() { return basename('/example/value'); } }; }
    };
  `);
  const loader = new URL('../src/plugin-runtime.ts', import.meta.url).href;
  const resultPath = join(root, 'result.txt');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { writeFileSync } from 'node:fs';
    import { loadServerPluginModule } from ${JSON.stringify(loader)};
    const server = await loadServerPluginModule('io.example.standalone', ${JSON.stringify(file)});
    writeFileSync(${JSON.stringify(resultPath)}, server.create({}).onMapState({}));
  `], { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(resultPath, 'utf8'), 'value');
});

test('server entry loading checks default exports and reloads changed content', async t => {
  const root = mkdtempSync(join(tmpdir(), 'impartation-server-modules-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'server.js');
  writeFileSync(file, 'export default { create() { return {}; } };');
  const first = await loadServerPluginModule('test', file);
  assert.equal(await loadServerPluginModule('test', file), first);
  writeFileSync(file, 'export default { create() { return {}; }, prepare() { return {}; } };');
  assert.notEqual(await loadServerPluginModule('test', file), first);
  writeFileSync(file, 'export const create = () => ({});');
  await assert.rejects(loadServerPluginModule('test', file), /"test" requires a default object export with create/);
  writeFileSync(file, 'export default { create() { return {}; }, prepare: "invalid" };');
  await assert.rejects(loadServerPluginModule('test', file), /prepare to be functions/);
  const brokenUrl = pathToFileURL(join(root, 'missing.js'));
  writeFileSync(file, `import '${brokenUrl.href}'; export default { create() { return {}; } };`);
  await assert.rejects(loadServerPluginModule('test', file), /Could not load server.js for plugin "test"/);
});
