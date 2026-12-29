import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { InteractionRegistry, type InteractionDefinition } from '@impartation/shared';
import { createTestMap, createTestVisual, visualObjectProperty } from '../../../packages/shared/test-fixtures/world.js';
import { loadConfig } from '../src/config-schema.js';
import {
  PluginRuntimeError,
  loadServerPluginModule,
  transpileClientPlugin,
} from '../src/plugin-runtime.js';
import { loadWorldRegistry } from '../src/world-loader.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const pluginRuntimeSourcePath = fileURLToPath(new URL('../src/plugin-runtime.ts', import.meta.url));

function importEsmSource(code: string): Promise<Record<string, unknown>> {
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return import(url) as Promise<Record<string, unknown>>;
}

test('pure loader modules have zero module-level side effects under hostile env', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'impartation-pure-loaders-'));
  const uncreatedDbDir = join(tempDir, 'must-not-exist');
  const uncreatedDbPath = join(uncreatedDbDir, 'world.sqlite');
  const missingWorld = join(tempDir, 'missing');
  try {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: 'production',
      PORT: 'not-a-number',
      SPACE_MAX_CLIENTS: '-5',
      REGISTRATION_MODE: 'code',
      DATABASE_PATH: uncreatedDbPath,
      WORLD_DIR: missingWorld,
    };
    const result = spawnSync(process.execPath, [
      '--import', 'tsx', '--input-type=module', '-e',
      `
      const configMod = await import('./apps/backend/src/config-schema.ts');
      const dbMod = await import('./apps/backend/src/database.ts');
      const worldMod = await import('./apps/backend/src/world-loader.ts');
      if (typeof configMod.loadConfig !== 'function') process.exit(2);
      if (typeof dbMod.openDatabase !== 'function') process.exit(3);
      if (typeof worldMod.loadWorldRegistry !== 'function') process.exit(4);
      console.log('PURE_IMPORTS_OK');
      `,
    ], { cwd: repoRoot, env, encoding: 'utf8' });

    assert.equal(result.status, 0, `stderr=${result.stderr} stdout=${result.stdout}`);
    assert.match(result.stdout, /PURE_IMPORTS_OK/);
    assert.equal(existsSync(uncreatedDbDir), false, 'Importing database.ts must not create DB directories or files');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('loadConfig validates passed env independently of process.env', () => {
  const dev = loadConfig({ PORT: '3001', SPACE_MAX_CLIENTS: '16' });
  assert.equal(dev.config.PORT, 3001);
  assert.equal(dev.config.SPACE_MAX_CLIENTS, 16);
  assert.equal(dev.voiceConfig.connectRadius, 320);
  assert.deepEqual(dev.voiceTurnUrls, []);

  assert.throws(
    () => loadConfig({ NODE_ENV: 'production' }),
    /Production requires a private IDENTITY_SECRET/,
  );

  const prod = loadConfig({
    NODE_ENV: 'production',
    IDENTITY_SECRET: 'production-secret-at-least-thirty-two-characters',
    IDENTITY_BASE_URL: 'https://space.example.test',
    IDENTITY_TRUSTED_ORIGINS: 'https://space.example.test',
  });
  assert.equal(prod.config.IDENTITY_BASE_URL, 'https://space.example.test');
});

test('loadWorldRegistry forwards custom InteractionRegistry definitions to parseWorldMap', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'impartation-world-loader-'));
  try {
    copyFileSync(fileURLToPath(new URL('../../../assets/maps/tiles.png', import.meta.url)), join(tempDir, 'tiles.png'));
    const source = createTestMap();
    source.layers[3].objects.push({
      id: 99,
      name: 'plugin-kiosk',
      class: 'pluginKiosk',
      x: 320,
      y: 320,
      width: 32,
      height: 32,
      properties: [{ name: 'topic', type: 'string', value: 'announcements' }, visualObjectProperty(199)],
    });
    source.layers[4].objects.push(createTestVisual(199, { x: 336, y: 336 }));
    const map = {
      ...source,
      tilesets: source.tilesets.map(tileset => ({
        ...tileset,
        image: 'tiles.png',
      })),
    };
    writeFileSync(join(tempDir, 'lobby.tmj'), JSON.stringify(map));
    const registryPath = join(tempDir, 'registry.json');
    writeFileSync(registryPath, JSON.stringify({
      maps: [{ id: 'lobby', file: 'lobby.tmj', defaultSpawn: 'default' }],
      spaces: [{ id: 'main', name: 'Main', cover: 'tiles.png', initialMap: 'lobby', maps: ['lobby'] }],
    }));

    const seenTopics: string[] = [];
    const acceptingDefinitions = new InteractionRegistry<InteractionDefinition>().register('pluginKiosk', {
      validate(zone) {
        if (typeof zone.properties.topic !== 'string' || !zone.properties.topic) {
          throw new Error('pluginKiosk requires topic');
        }
        seenTopics.push(zone.properties.topic);
      },
    });
    const loaded = loadWorldRegistry(registryPath, acceptingDefinitions);
    assert.deepEqual(seenTopics, ['announcements']);
    assert.equal(loaded.registry.maps[0]?.world.zones.some(z => z.kind === 'pluginKiosk'), true);

    const rejectingDefinitions = new InteractionRegistry<InteractionDefinition>().register('pluginKiosk', {
      validate() {
        throw new Error('custom plugin zone rejected');
      },
    });
    assert.throws(() => loadWorldRegistry(registryPath, rejectingDefinitions), /custom plugin zone rejected/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('transpileClientPlugin strips erasable TS, allows false-positive traps, hashes deterministically and emits executable ESM', async () => {
  const source = `
    import type { Zone } from '@impartation/shared';
    export type { Zone as PluginZone } from '@impartation/shared';

    interface GreetingPayload<T extends string> {
      message: T;
      hint: string;
    }

    type LocalResult = GreetingPayload<'ok'>;

    // import shouldBeIgnored from './comment.js';
    /* export * from './block-comment.js'; import('./nope.js'); */
    function format<T extends string>(value: T, api: { import(x: string): string }): GreetingPayload<T> {
      const doubleQuoted = "import foo from './bar.js'; import('./baz.js')";
      const singleQuoted = 'export { x } from "./bar.js"';
      const nestedTemplate = \`prefix \${ { label: "import a from 'b'" }.label } import c from 'd' \${1 + 2} export * from 'e'\`;
      const regexA = /import\\s+foo\\s+from\\s+'bar'/g;
      const regexAfterIf = (ok: boolean): boolean => {
        if (ok) {
          void ok;
        }
        if (ok) return /import\\(/.test("import(");
        return false;
      };
      let blockThenRegex = false;
      if (value) { blockThenRegex = true; } /import/.test("import");
      const division = (10 + 20) / 5 / 2;
      const obj = { import: 'keyword-prop', export: 'keyword-prop-2' } as const;
      const called = api.import(value) + (api?.import('!') ?? '');
      return {
        message: value,
        hint: [
          doubleQuoted,
          singleQuoted,
          nestedTemplate,
          String(regexA.test("import foo from 'bar'")),
          String(regexAfterIf(true)),
          String(blockThenRegex),
          String(division),
          obj.import,
          obj.export,
          called,
        ].join('|'),
      };
    }

    const helper = 123 as number satisfies number;
    export { helper };
    const from = (v: string) => v;
    const testedFrom = from('not-a-reexport');

    export default {
      id: 'sample-client',
      testedFrom,
      run(api: { import(x: string): string }): LocalResult {
        return format('ok', api);
      },
    };
  `;

  const first = transpileClientPlugin(source, 'sample/client.ts');
  const second = transpileClientPlugin(source, 'other/path/client.ts');
  assert.match(first.hash, /^[0-9a-f]{16}$/);
  assert.equal(first.hash, second.hash, 'Content hash should be deterministic and independent of filename');

  const changed = transpileClientPlugin(`${source}\nexport const extra = 1;`, 'sample/client.ts');
  assert.notEqual(changed.hash, first.hash);

  const evaluated = await importEsmSource(first.code);
  assert.equal(evaluated.helper, 123);
  const plugin = evaluated.default as {
    id: string;
    testedFrom: string;
    run(api: { import(x: string): string }): { message: string; hint: string };
  };
  assert.equal(plugin.id, 'sample-client');
  assert.equal(plugin.testedFrom, 'not-a-reexport');
  const out = plugin.run({ import: value => `[${value}]` });
  assert.equal(out.message, 'ok');
  assert.match(out.hint, /keyword-prop\|keyword-prop-2\|\[ok\]\[!\]$/);
});

test('transpileClientPlugin rejects non-erasable TypeScript syntax and syntax errors', () => {
  const unsupportedCases: Array<[string, string]> = [
    ['enum', 'enum Mode { Fast, Slow }\nexport default { mode: Mode.Fast };'],
    ['const enum', 'const enum Flag { On = 1 }\nexport default { flag: Flag.On };'],
    ['parameter property', 'class Box { constructor(readonly x: number) {} }\nexport default { Box };'],
    ['namespace', 'namespace Tools { export const v = 1; }\nexport default { v: Tools.v };'],
  ];

  for (const [label, source] of unsupportedCases) {
    assert.throws(
      () => transpileClientPlugin(source, `${label}.ts`),
      (error: unknown) => error instanceof PluginRuntimeError && error.code === 'UNSUPPORTED_SYNTAX',
      `Expected ${label} to fail with UNSUPPORTED_SYNTAX`,
    );
  }

  assert.throws(
    () => transpileClientPlugin('export default { broken: ( };', 'broken.ts'),
    (error: unknown) => error instanceof PluginRuntimeError && error.code === 'SYNTAX_ERROR',
  );
});

test('transpileClientPlugin rejects runtime imports, re-exports, and dynamic import()', () => {
  const forbiddenCases: Array<[string, string]> = [
    ['default import', "import foo from './bar.js';\nexport default { foo };"],
    ['side-effect import', "import './bar.js';\nexport default {};"],
    ['namespace import', "import * as bar from './bar.js';\nexport default { bar };"],
    ['named import', "import { a } from './bar.js';\nexport default { a };"],
    ['inline type import leaving runtime import {}', "import { type Foo } from './bar.js';\nexport default {};"],
    ['named re-export', "export { x } from './bar.js';\nexport default {};"],
    ['inline type re-export leaving runtime export {}', "export { type Foo } from './bar.js';\nexport default {};"],
    ['star re-export', "export * from './bar.js';\nexport default {};"],
    ['star-as re-export', "export * as ns from './bar.js';\nexport default {};"],
    ['dynamic import', "export default { load: () => import('./bar.js') };"],
    ['dynamic import with comment', "export default { load: () => import/* sneaky */('./bar.js') };"],
    ['dynamic import inside template expression', "const fn = async () => `x=${await import('./bar.js')}`;\nexport default { fn };"],
    ['dynamic import after ASI identifier', "const as = 1;\nas\nimport('./bar.js');\nexport default {};"],
    ['dynamic import after object division', "export default { value: ({ a: 1 } as unknown as number) / Number(import('./bar.js')) / 2 };"],
    ['dynamic import between slashes after object literal', "const x = { a: 1 } as unknown as number;\nconst y = { b: 2 } / (import('./bar.js') as unknown as number) / x;\nexport default { y };"],
  ];

  for (const [label, source] of forbiddenCases) {
    assert.throws(
      () => transpileClientPlugin(source, `${label}.ts`),
      (error: unknown) => error instanceof PluginRuntimeError && error.code === 'FORBIDDEN_IMPORT',
      `Expected ${label} to fail with FORBIDDEN_IMPORT`,
    );
  }
});

test('loadServerPluginModule loads valid TS plugins, cache-busts edits, and rejects invalid plugins before execution', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'impartation-server-plugin-'));
  try {
    const validPath = join(tempDir, 'server.ts');
    writeFileSync(validPath, `
      import type { Zone } from '@impartation/shared';
      interface PluginMeta { version: number; label: string; }
      const meta: PluginMeta = { version: 1, label: "import ignored from './x.js'" };
      export default {
        ...meta,
        describe(zoneName: string): string {
          const fakeZone = { id: zoneName } as Pick<Zone, 'id'>;
          return \`zone:\${fakeZone.id}@v\${meta.version}\`;
        },
      };
    `);

    const loadedV1 = await loadServerPluginModule(validPath);
    assert.equal(loadedV1.version, 1);
    assert.equal((loadedV1.describe as (name: string) => string)('lobby'), 'zone:lobby@v1');

    // Updating the file at the same path should load fresh module via content hash cache-busting
    writeFileSync(validPath, 'export default { version: 2 };\n');
    const loadedV2 = await loadServerPluginModule(validPath);
    assert.equal(loadedV2.version, 2);

    // Non-erasable syntax rejected before execution
    const enumPath = join(tempDir, 'enum-server.ts');
    writeFileSync(enumPath, 'enum Status { Ready }\nexport default { status: Status.Ready };\n');
    await assert.rejects(
      () => loadServerPluginModule(enumPath),
      (error: unknown) => error instanceof PluginRuntimeError && error.code === 'UNSUPPORTED_SYNTAX',
    );

    // Forbidden import rejected before execution (verify side effect marker file is never written)
    const markerPath = join(tempDir, 'must-not-execute.txt');
    const importPath = join(tempDir, 'import-server.ts');
    writeFileSync(importPath, `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(markerPath)}, 'executed');
      export default { ok: true };
    `);
    await assert.rejects(
      () => loadServerPluginModule(importPath),
      (error: unknown) => error instanceof PluginRuntimeError && error.code === 'FORBIDDEN_IMPORT',
    );
    assert.equal(existsSync(markerPath), false, 'Rejected plugin must never execute');

    // Invalid default exports
    const badExports: Array<[string, string]> = [
      ['missing-default.ts', 'export const x = 1;\n'],
      ['null-default.ts', 'export default null;\n'],
      ['array-default.ts', 'export default [1, 2, 3];\n'],
      ['fn-default.ts', 'export default function plugin() { return {}; }\n'],
      ['primitive-default.ts', 'export default "nope";\n'],
    ];
    for (const [name, content] of badExports) {
      const p = join(tempDir, name);
      writeFileSync(p, content);
      await assert.rejects(
        () => loadServerPluginModule(p),
        (error: unknown) => error instanceof PluginRuntimeError && error.code === 'INVALID_EXPORT',
        `Expected ${name} to fail with INVALID_EXPORT`,
      );
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('PRODUCTION PROOF: bare Node 24 without tsx or node_modules loads server.ts and strips/runs client.ts', () => {
  const isolatedDir = mkdtempSync(join(tmpdir(), 'impartation-node24-prod-proof-'));
  try {
    // Emit compiled JS matching what `tsc` produces in the production Docker image, into an
    // isolated temp directory with NO node_modules and NO tsx loader.
    const compiledRuntimeJs = stripTypeScriptTypes(readFileSync(pluginRuntimeSourcePath, 'utf8'), { mode: 'strip' });
    writeFileSync(join(isolatedDir, 'plugin-runtime.mjs'), compiledRuntimeJs);

    const serverPluginPath = join(isolatedDir, 'server.ts');
    writeFileSync(serverPluginPath, `
      import type { IncomingMessage } from 'node:http';
      interface CounterState { count: number; }
      const state: CounterState = { count: 41 };
      export default {
        id: 'prod-proof-server',
        increment(delta: number): number {
          const unused: IncomingMessage | null = null;
          void unused;
          state.count += delta;
          return state.count;
        },
      };
    `);

    const clientPluginPath = join(isolatedDir, 'client.ts');
    writeFileSync(clientPluginPath, `
      import type { Zone } from '@impartation/shared';
      interface ClientMeta { id: string; note: string; }
      const meta: ClientMeta = { id: 'prod-proof-client', note: "import ignored from './nope.js'" };
      export default {
        ...meta,
        label(name: string): string {
          const z = { id: name } as Pick<Zone, 'id'>;
          return \`client:\${z.id}\`;
        },
      };
    `);

    const badEnumPath = join(isolatedDir, 'bad-enum.ts');
    writeFileSync(badEnumPath, 'enum Bad { A }\nexport default { a: Bad.A };\n');

    const badImportPath = join(isolatedDir, 'bad-import.ts');
    writeFileSync(badImportPath, "import path from 'node:path';\nexport default { path };\n");

    const harnessPath = join(isolatedDir, 'run-proof.mjs');
    writeFileSync(harnessPath, `
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      import {
        PluginRuntimeError,
        loadServerPluginModule,
        transpileClientPlugin,
      } from './plugin-runtime.mjs';

      // 1. Load real .ts server plugin natively under bare Node 24
      const serverPlugin = await loadServerPluginModule('./server.ts');
      assert.equal(serverPlugin.id, 'prod-proof-server');
      assert.equal(serverPlugin.increment(1), 42);

      // 2. Transpile real .ts client plugin and execute resulting browser ESM
      const clientSource = readFileSync('./client.ts', 'utf8');
      const transpiled = transpileClientPlugin(clientSource, 'client.ts');
      assert.match(transpiled.hash, /^[0-9a-f]{16}$/);
      const clientUrl = 'data:text/javascript;base64,' + Buffer.from(transpiled.code, 'utf8').toString('base64');
      const clientMod = await import(clientUrl);
      assert.equal(clientMod.default.id, 'prod-proof-client');
      assert.equal(clientMod.default.label('arcade'), 'client:arcade');

      // 3. Reject non-erasable syntax and forbidden imports under bare Node 24
      await assert.rejects(
        () => loadServerPluginModule('./bad-enum.ts'),
        (err) => err instanceof PluginRuntimeError && err.code === 'UNSUPPORTED_SYNTAX',
      );
      await assert.rejects(
        () => loadServerPluginModule('./bad-import.ts'),
        (err) => err instanceof PluginRuntimeError && err.code === 'FORBIDDEN_IMPORT',
      );

      console.log(JSON.stringify({
        nodeVersion: process.version,
        execArgv: process.execArgv,
        serverId: serverPlugin.id,
        clientHash: transpiled.hash,
      }));
    `);

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
    };
    const result = spawnSync(process.execPath, [harnessPath], {
      cwd: isolatedDir,
      env,
      encoding: 'utf8',
    });

    assert.equal(result.status, 0, `Bare Node 24 proof failed!\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    const payload = JSON.parse(result.stdout.trim()) as {
      nodeVersion: string;
      execArgv: string[];
      serverId: string;
      clientHash: string;
    };
    assert.match(payload.nodeVersion, /^v24\./);
    assert.deepEqual(payload.execArgv, []);
    assert.equal(payload.serverId, 'prod-proof-server');
    assert.match(payload.clientHash, /^[0-9a-f]{16}$/);
  } finally {
    rmSync(isolatedDir, { recursive: true, force: true });
  }
});
