import { copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const zodLicense = await readFile(resolve(root, 'node_modules/zod/LICENSE'), 'utf8');
const allowedAssetExtensions = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.json', '.txt',
  '.mp3', '.ogg', '.wav', '.m4a', '.webm', '.woff2',
]);

async function discoverSources(baseRelative, { clientLicenses = {} } = {}) {
  const baseDir = resolve(root, baseRelative);
  let entries;
  try {
    entries = await readdir(baseDir, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  const packages = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === 'dist' || entry.name.startsWith('.')) continue;
    const sourceDir = join(baseDir, entry.name);
    const info = await lstat(sourceDir);
    if (info.isSymbolicLink()) {
      throw new Error(`Plugin source "${baseRelative}/${entry.name}" must not be a symbolic link`);
    }
    if (!info.isDirectory()) continue;
    const manifestInfo = await lstat(join(sourceDir, 'manifest.json')).catch(() => undefined);
    if (!manifestInfo?.isFile()) continue;
    packages.push({
      id: entry.name,
      source: `${baseRelative}/${entry.name}`,
      target: `${baseRelative}/dist/${entry.name}`,
      clientLicense: clientLicenses[entry.name],
    });
  }
  return packages;
}

async function copyAllowedAssets(sourceAssetsDir, targetAssetsDir) {
  const info = await lstat(sourceAssetsDir).catch(() => undefined);
  if (!info) return;
  if (info.isSymbolicLink()) {
    throw new Error(`Plugin assets "${sourceAssetsDir}" must not be a symbolic link`);
  }
  if (!info.isDirectory()) {
    throw new Error(`Plugin assets "${sourceAssetsDir}" must be a directory`);
  }

  const walk = async (srcDir, destDir) => {
    const entries = await readdir(srcDir);
    for (const name of entries.sort()) {
      if (name.startsWith('.')) continue;
      const srcPath = join(srcDir, name);
      const destPath = join(destDir, name);
      const entryInfo = await lstat(srcPath);
      if (entryInfo.isSymbolicLink()) {
        throw new Error(`Plugin asset "${srcPath}" must not be a symbolic link`);
      }
      if (entryInfo.isDirectory()) {
        await walk(srcPath, destPath);
        continue;
      }
      if (!entryInfo.isFile()) {
        throw new Error(`Plugin asset "${srcPath}" must be a regular file`);
      }
      const ext = extname(name).toLowerCase();
      if (!allowedAssetExtensions.has(ext)) {
        throw new Error(`Plugin asset "${srcPath}" has disallowed extension "${ext || '(none)'}"`);
      }
      await mkdir(destDir, { recursive: true });
      await copyFile(srcPath, destPath);
    }
  };

  await walk(sourceAssetsDir, targetAssetsDir);
}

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

async function buildPackage({ id, source, target, clientLicense }) {
  const manifestFile = resolve(root, source, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  if (manifest.apiVersion !== 2) {
    throw new Error(`Plugin "${source}" manifest apiVersion must be 2`);
  }
  if (manifest.id !== id) {
    throw new Error(`Plugin "${source}" manifest id "${manifest.id}" must match directory "${id}"`);
  }

  const entries = [];
  if (manifest.client) entries.push(buildEntry(source, target, 'client', clientLicense));
  if (manifest.server) entries.push(buildEntry(source, target, 'server'));
  const bundles = await Promise.all(entries);

  const targetDir = resolve(root, target);
  await mkdir(targetDir, { recursive: true });
  const writes = [
    ...bundles.map(bundle => writeFile(bundle.path, bundle.contents)),
    copyFile(manifestFile, join(targetDir, 'manifest.json')),
  ];
  if (manifest.client?.style) {
    const styleFile = resolve(root, source, 'style.css');
    const styleInfo = await lstat(styleFile);
    if (styleInfo.isSymbolicLink() || !styleInfo.isFile()) {
      throw new Error(`Plugin "${source}" style.css must be a regular file`);
    }
    writes.push(copyFile(styleFile, join(targetDir, 'style.css')));
  }
  await Promise.all(writes);
  await copyAllowedAssets(resolve(root, source, 'assets'), join(targetDir, 'assets'));
}

const officialPackages = await discoverSources('plugins');
const examplePackages = await discoverSources('examples/plugins', {
  clientLicenses: { 'club-poll': zodLicense },
});

await Promise.all([
  rm(resolve(root, 'plugins/dist'), { recursive: true, force: true }),
  rm(resolve(root, 'examples/plugins/dist'), { recursive: true, force: true }),
]);
await Promise.all([
  mkdir(resolve(root, 'plugins/dist'), { recursive: true }),
  mkdir(resolve(root, 'examples/plugins/dist'), { recursive: true }),
]);

await Promise.all([...officialPackages, ...examplePackages].map(buildPackage));
