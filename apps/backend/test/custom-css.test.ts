import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CUSTOM_CSS_FILENAME, EMPTY_CUSTOM_CSS, resolveCustomCssPath } from '../src/custom-css.js';

test('resolveCustomCssPath returns path when regular custom.css exists in world root', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'impartation-custom-css-'));
  try {
    const cssPath = path.join(dir, CUSTOM_CSS_FILENAME);
    await writeFile(cssPath, ':root { --brand: #123456; }\n', 'utf8');
    assert.equal(await resolveCustomCssPath(dir), cssPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveCustomCssPath returns null when custom.css is absent or a directory', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'impartation-custom-css-'));
  try {
    assert.equal(await resolveCustomCssPath(dir), null);
    await mkdir(path.join(dir, CUSTOM_CSS_FILENAME));
    assert.equal(await resolveCustomCssPath(dir), null);
    assert.equal(EMPTY_CUSTOM_CSS, '/* No custom world CSS configured */\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
