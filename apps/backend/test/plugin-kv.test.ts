import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openDatabase } from '../src/database.js';
import { createPluginKvStore, DEFAULT_PLUGIN_KV_QUOTAS, PluginKvError, type PluginKvErrorCode } from '../src/plugins/kv.js';

const scope = { spaceId: 'main', pluginId: 'example' };
function testDatabase(t: TestContext) {
  const database = openDatabase(':memory:');
  t.after(() => database.close());
  return database;
}

function hasCode(code: PluginKvErrorCode) {
  return (error: unknown) => error instanceof PluginKvError && error.code === code;
}

test('plugin KV reads, lists, updates and deletes JSON values with entry metadata', t => {
  const store = createPluginKvStore(testDatabase(t), scope);
  assert.equal(store.get('wall', 'settings'), undefined);
  assert.deepEqual(store.list('wall'), []);
  assert.equal(store.delete('wall', 'settings'), false);

  const value = { text: '保存', list: [null, false, 2] };
  const start = Date.now();
  const first = store.set('wall', 'settings', value);
  assert.equal(first.revision, 1);
  assert.ok(first.updatedAt >= start && first.updatedAt <= Date.now());
  assert.deepEqual(store.get<typeof value>('wall', 'settings'), { key: 'settings', value, ...first });

  const updated = store.set('wall', 'settings', null);
  assert.equal(updated.revision, 2);
  assert.ok(updated.updatedAt >= first.updatedAt);
  const other = store.set('wall', 'counter', 0);
  assert.deepEqual(store.list('wall'), [
    { key: 'counter', value: 0, ...other },
    { key: 'settings', value: null, ...updated },
  ]);
  assert.equal(store.delete('wall', 'settings'), true);
  assert.equal(store.get('wall', 'settings'), undefined);
  assert.equal(store.delete('wall', 'settings'), false);
  assert.equal(store.list('wall').length, 1);
});

test('plugin KV isolates reads, overwrites, lists and deletes by space, plugin and resource', t => {
  const database = testDatabase(t);
  const primary = createPluginKvStore(database, scope);
  const otherSpace = createPluginKvStore(database, { ...scope, spaceId: 'studio' });
  const otherPlugin = createPluginKvStore(database, { ...scope, pluginId: 'other' });
  primary.set('wall', 'setting', 'primary');

  for (const [store, resource] of [[otherSpace, 'wall'], [otherPlugin, 'wall'], [primary, 'other-wall']] as const) {
    assert.equal(store.get(resource, 'setting'), undefined);
    assert.deepEqual(store.list(resource), []);
    assert.equal(store.delete(resource, 'setting'), false);
    assert.equal(store.set(resource, 'setting', 'separate').revision, 1);
  }
  assert.equal(primary.set('wall', 'setting', 'edited').revision, 2);
  assert.equal(primary.delete('wall', 'setting'), true);
  assert.equal(otherSpace.get('wall', 'setting')?.value, 'separate');
  assert.equal(otherPlugin.get('wall', 'setting')?.value, 'separate');
  assert.equal(primary.get('other-wall', 'setting')?.value, 'separate');
});

test('plugin KV trims identifiers and checks resource and key limits on each operation', t => {
  const store = createPluginKvStore(testDatabase(t), { ...scope, quotas: { maxKeyLength: 3, maxResourceIdLength: 4 } });
  store.set(' wall ', ' key ', true);
  assert.equal(store.get('wall', 'key')?.value, true);
  assert.equal(store.list(' wall ')[0]?.key, 'key');
  for (const [resource, key] of [['   ', 'key'], ['walls', 'key'], ['wall', '  '], ['wall', 'keys']]) {
    assert.throws(() => store.get(resource, key), hasCode('INVALID_KEY'));
    assert.throws(() => store.set(resource, key, true), hasCode('INVALID_KEY'));
    assert.throws(() => store.delete(resource, key), hasCode('INVALID_KEY'));
  }
  assert.throws(() => store.list(' '), hasCode('INVALID_KEY'));
  assert.throws(() => store.list('walls'), hasCode('INVALID_KEY'));
  assert.equal(store.delete(' wall ', ' key '), true);
});

test('plugin KV rejects non-JSON values and preserves the previous revision on failure', t => {
  const store = createPluginKvStore(testDatabase(t), scope);
  const initial = store.set('wall', 'key', true);
  const circular: { self?: unknown } = {};
  circular.self = circular;
  for (const value of [
    undefined, () => 1, Symbol('value'), 1n, Infinity, NaN, circular, new Map([['key', true]]),
    { missing: undefined }, [Symbol('item')], { toJSON() { return undefined; } },
  ]) {
    assert.throws(() => store.set('wall', 'key', value), hasCode('INVALID_VALUE'));
  }
  assert.deepEqual(store.get('wall', 'key'), { key: 'key', value: true, ...initial });
});

test('plugin KV applies the default single-value quota to serialized UTF-8 bytes', t => {
  const store = createPluginKvStore(testDatabase(t), scope);
  const limit = DEFAULT_PLUGIN_KV_QUOTAS.maxValueBytes;
  const value = 'é'.repeat((limit - 2) / 2);
  assert.equal(Buffer.byteLength(JSON.stringify(value), 'utf8'), limit);
  const metadata = store.set('wall', 'key', value);
  assert.throws(() => store.set('wall', 'key', value + 'a'), hasCode('QUOTA_EXCEEDED'));
  assert.deepEqual(store.get('wall', 'key'), { key: 'key', value, ...metadata });
});

test('plugin KV counts keys per resource and permits replacements at capacity', t => {
  const store = createPluginKvStore(testDatabase(t), { ...scope, quotas: { maxKeysPerResource: 1 } });
  store.set('wall', 'first', 'value');
  assert.throws(() => store.set('wall', 'second', 'new'), hasCode('QUOTA_EXCEEDED'));
  assert.equal(store.set('wall', 'first', 'edited').revision, 2);
  assert.equal(store.set('other-wall', 'second', 'separate').revision, 1);
  assert.equal(store.delete('wall', 'first'), true);
  assert.equal(store.set('wall', 'second', 'new').revision, 1);
});

test('plugin KV tracks resource bytes after larger and smaller overwrites', t => {
  const store = createPluginKvStore(testDatabase(t), { ...scope, quotas: { maxBytesPerResource: 8 } });
  store.set('wall', 'first', 'é'); // 4 bytes
  store.set('wall', 'second', 'ab'); // 4 bytes
  assert.throws(() => store.set('wall', 'first', 'abc'), hasCode('QUOTA_EXCEEDED'));
  assert.equal(store.get('wall', 'first')?.revision, 1);
  assert.equal(store.set('wall', 'second', '').revision, 2); // Frees 2 bytes.
  assert.equal(store.set('wall', 'first', 'abcd').revision, 2); // Uses those 2 bytes.
  assert.throws(() => store.set('wall', 'third', 0), hasCode('QUOTA_EXCEEDED'));
  assert.equal(store.set('other-wall', 'first', 'abcdef').revision, 1);
});

test('plugin KV tracks plugin-space bytes across resources and restores capacity on delete', t => {
  const database = testDatabase(t);
  const quotas = { maxBytesPerPluginSpace: 8 };
  const store = createPluginKvStore(database, { ...scope, quotas });
  store.set('wall', 'key', 'é'); // 4 bytes
  store.set('other-wall', 'key', 'ab'); // 4 bytes
  assert.throws(() => store.set('third-wall', 'key', 0), hasCode('QUOTA_EXCEEDED'));
  assert.throws(() => store.set('wall', 'key', 'abc'), hasCode('QUOTA_EXCEEDED'));
  assert.equal(store.set('wall', 'key', '').revision, 2); // Frees 2 bytes.
  assert.equal(store.set('other-wall', 'key', 'abcd').revision, 2);
  assert.throws(() => store.set('third-wall', 'key', 0), hasCode('QUOTA_EXCEEDED'));
  assert.equal(createPluginKvStore(database, { ...scope, spaceId: 'studio', quotas }).set('wall', 'key', 'abcdef').revision, 1);
  assert.equal(createPluginKvStore(database, { ...scope, pluginId: 'other', quotas }).set('wall', 'key', 'abcdef').revision, 1);
  assert.equal(store.delete('other-wall', 'key'), true);
  assert.equal(store.set('third-wall', 'key', 'abcd').revision, 1);
});

test('plugin KV runs the stale-write guard inside the transaction for sets and deletes', t => {
  const database = testDatabase(t);
  let stale = false;
  let calls = 0;
  const store = createPluginKvStore(database, {
    ...scope,
    beforeWrite() {
      assert.equal(database.inTransaction, true);
      calls++;
      if (stale) throw new PluginKvError('STALE_WRITE', 'Interaction is no longer active');
    },
  });
  const initial = store.set('wall', 'existing', true);
  stale = true;
  assert.throws(() => store.set('wall', 'existing', false), hasCode('STALE_WRITE'));
  assert.throws(() => store.set('wall', 'new', false), hasCode('STALE_WRITE'));
  assert.throws(() => store.delete('wall', 'existing'), hasCode('STALE_WRITE'));
  assert.deepEqual(store.list('wall'), [{ key: 'existing', value: true, ...initial }]);
  assert.equal(calls, 4);
  assert.equal(database.inTransaction, false);
  stale = false;
  assert.equal(store.set('wall', 'existing', false).revision, 2);
});

test('plugin KV data and revision survive a database reopen', () => {
  const directory = mkdtempSync(join(tmpdir(), 'virtual-space-plugin-kv-'));
  const path = join(directory, 'world.sqlite');
  try {
    const database = openDatabase(path);
    const initial = (() => {
      try {
        const store = createPluginKvStore(database, scope);
        store.set('wall', 'key', true);
        return store.set('wall', 'key', { saved: true });
      } finally { database.close(); }
    })();

    const reopened = openDatabase(path);
    try {
      const store = createPluginKvStore(reopened, scope);
      assert.deepEqual(store.get('wall', 'key'), { key: 'key', value: { saved: true }, ...initial });
      assert.equal(store.set('wall', 'key', false).revision, 3);
    } finally { reopened.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
