import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const zodLicense = await readFile(resolve(root, 'node_modules/zod/LICENSE'), 'utf8');
const packages = [
  { source: 'plugins/web', target: 'plugins/web' },
  { source: 'examples/plugins/club-poll', target: 'examples/plugins/dist/club-poll', clientLicense: zodLicense },
  { source: 'examples/plugins/jukebox', target: 'examples/plugins/dist/jukebox' },
];

async function buildEntry(source, target, side, license) {
  const outfile = resolve(root, target, `${side}.js`);
  const result = await build({
    absWorkingDir: root,
    entryPoints: [resolve(root, source, `${side}.ts`)],
    outfile,
    platform: side === 'server' ? 'node' : 'browser',
    target: side === 'server' ? 'node24' : 'es2022',
    format: 'esm',
    bundle: true,
    minify: true,
    legalComments: 'inline',
    write: false,
    banner: license ? { js: `/*!\n${license.trimEnd()}\n*/` } : undefined,
  });

  if (result.outputFiles.length !== 1 || result.outputFiles[0].path !== outfile) {
    throw new Error(`${source}/${side}.ts must build to one JavaScript file`);
  }
  return result.outputFiles[0];
}

async function buildPackage({ source, target, clientLicense }) {
  const manifestFile = resolve(root, source, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  const entries = [];
  if (manifest.client) entries.push(buildEntry(source, target, 'client', clientLicense));
  if (manifest.server) entries.push(buildEntry(source, target, 'server'));
  const bundles = await Promise.all(entries);

  await mkdir(resolve(root, target), { recursive: true });
  const writes = bundles.map(bundle => writeFile(bundle.path, bundle.contents));
  if (source !== target) {
    writes.push(copyFile(manifestFile, resolve(root, target, 'manifest.json')));
    if (manifest.client?.style) {
      writes.push(copyFile(resolve(root, source, 'style.css'), resolve(root, target, 'style.css')));
    }
  }
  await Promise.all(writes);
}

await Promise.all(packages.map(buildPackage));
