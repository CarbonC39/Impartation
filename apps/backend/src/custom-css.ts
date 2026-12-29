import { stat } from 'node:fs/promises';
import path from 'node:path';

export const CUSTOM_CSS_FILENAME = 'custom.css';
export const EMPTY_CUSTOM_CSS = '/* No custom world CSS configured */\n';

/**
 * Resolves `<worldRoot>/custom.css` without allowing path traversal.
 * Returns `null` when the file is absent or not a regular file.
 */
export async function resolveCustomCssPath(worldRoot: string): Promise<string | null> {
  const root = path.resolve(worldRoot);
  const candidate = path.resolve(root, CUSTOM_CSS_FILENAME);
  if (path.dirname(candidate) !== root || path.basename(candidate) !== CUSTOM_CSS_FILENAME) {
    return null;
  }
  try {
    const info = await stat(candidate);
    return info.isFile() ? candidate : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    throw error;
  }
}
