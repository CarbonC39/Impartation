import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const stylesRoot = path.join(repoRoot, 'apps', 'frontend', 'src', 'styles');

const COLOR_ALLOWLIST = new Set([
  'tokens.css',
  'themes.css',
  'components/color-picker.css',
]);

const GRADIENT_ALLOWLIST = new Set([
  'components/loader.css',
  'components/color-picker.css',
  'base.css',
]);

const Z_INDEX_ALLOWLIST = new Set([
  'tokens.css',
]);

const INDEX_LAYER_ORDER = /^@layer\s+reset\s*,\s*tokens\s*,\s*base\s*,\s*components\s*,\s*layout\s*,\s*utilities\s*;/;
const ID_SELECTOR_RE = /#[a-zA-Z_-][a-zA-Z0-9_-]*/;
const HEX_COLOR_RE = /#[0-9a-fA-F]{3,8}\b/;
const COLOR_FUNC_RE = /\b(?:rgba?|hsla?|oklch)\s*\(/i;
const GRADIENT_RE = /\b(?:repeating-)?(?:linear|radial|conic)-gradient\s*\(/i;
const Z_INDEX_VAR_RE = /^(?:auto|inherit|initial|unset|revert(?:-layer)?|var\(\s*--z-[a-zA-Z0-9_-]+(?:\s*,\s*[^)]+)?\))$/i;

function collectCssFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      files.push(...collectCssFiles(full));
    } else if (info.isFile() && entry.endsWith('.css')) {
      files.push(full);
    }
  }
  return files.sort();
}

/**
 * Replaces CSS comments with whitespace while preserving newlines and string literals.
 */
function stripComments(source) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < source.length) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Replaces quoted string contents with spaces so regex checks ignore strings like url("#id").
 */
function stripStrings(text) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1] === '\n' ? '\n' : ' ';
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += ch;
      } else {
        out += ch === '\n' ? '\n' : ' ';
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function lineOfFirstNonWs(text, baseLine) {
  let line = baseLine;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n') {
      line += 1;
    } else if (!/\s/.test(ch)) {
      break;
    }
  }
  return line;
}

function isAllowedZIndex(value) {
  const cleaned = value.replace(/!important\s*$/i, '').trim();
  if (Z_INDEX_VAR_RE.test(cleaned)) return true;
  if (/^calc\(/i.test(cleaned) && /var\(\s*--z-[a-zA-Z0-9_-]+/i.test(cleaned)) {
    return true;
  }
  return false;
}

function lintFile(filePath) {
  const relToStyles = path.relative(stylesRoot, filePath).replaceAll(path.sep, '/');
  const displayPath = path.relative(repoRoot, filePath).replaceAll(path.sep, '/');
  const raw = readFileSync(filePath, 'utf8');
  const source = stripComments(raw);
  const errors = [];

  const addError = (line, rule, message) => {
    errors.push(`${displayPath}:${line}: ${rule}: ${message}`);
  };

  if (relToStyles === 'index.css') {
    const trimmed = source.trimStart();
    const afterCharset = trimmed.replace(/^@charset\s+[^;]+;\s*/i, '');
    if (!INDEX_LAYER_ORDER.test(afterCharset)) {
      const line = lineOfFirstNonWs(source, 1);
      addError(line, 'layer-order', 'index.css must start with "@layer reset, tokens, base, components, layout, utilities;"');
    }
  }

  const stack = [];
  let buf = '';
  let bufLine = 1;
  let line = 1;
  let quote = null;

  const isInsideLayer = () => stack.some(frame => frame.kind === 'at' && frame.name === 'layer');
  const isInsideKeyframes = () => stack.some(frame => frame.kind === 'at' && (frame.name === 'keyframes' || frame.name === '-webkit-keyframes'));

  const checkDeclaration = (statement, startLine) => {
    const trimmed = statement.trim();
    if (!trimmed) return;
    const declLine = lineOfFirstNonWs(statement, startLine);

    if (stack.length === 0) {
      if (relToStyles !== 'index.css' && !/^@(?:import|charset)\b/i.test(trimmed)) {
        addError(declLine, 'layer-wrapping', 'top-level statement must be wrapped inside @layer <name> { ... }');
      }
      return;
    }

    if (trimmed.startsWith('@')) return;

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx === -1) return;
    const prop = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const value = trimmed.slice(colonIdx + 1).trim();
    const valueNoStrings = stripStrings(value);

    if (!COLOR_ALLOWLIST.has(relToStyles)) {
      const hexMatch = valueNoStrings.match(HEX_COLOR_RE);
      if (hexMatch) {
        addError(declLine, 'no-hardcoded-color', `hex color "${hexMatch[0]}" is not allowed outside tokens/themes/color-picker`);
      }
      const funcMatch = valueNoStrings.match(COLOR_FUNC_RE);
      if (funcMatch) {
        addError(declLine, 'no-hardcoded-color', `color function "${funcMatch[0]}" is not allowed outside tokens/themes/color-picker`);
      }
    }

    if (!GRADIENT_ALLOWLIST.has(relToStyles)) {
      const gradMatch = valueNoStrings.match(GRADIENT_RE);
      if (gradMatch) {
        addError(declLine, 'no-gradient', `gradient "${gradMatch[0]}" is not allowed in ${relToStyles}`);
      }
    }

    if (!Z_INDEX_ALLOWLIST.has(relToStyles) && prop === 'z-index' && !isAllowedZIndex(value)) {
      addError(declLine, 'no-raw-z-index', `z-index "${value}" must use var(--z-...) or auto`);
    }
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\n') line += 1;

    if (quote) {
      buf += ch;
      if (ch === '\\' && i + 1 < source.length) {
        buf += source[i + 1];
        if (source[i + 1] === '\n') line += 1;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }

    if (ch === '{') {
      const prelude = buf.trim();
      const preludeLine = lineOfFirstNonWs(buf, bufLine);
      if (prelude.startsWith('@')) {
        const atMatch = prelude.match(/^@([a-zA-Z0-9_-]+)/);
        const name = atMatch ? atMatch[1].toLowerCase() : '';
        if (relToStyles !== 'index.css' && stack.length === 0 && !isInsideLayer()) {
          if (name !== 'layer') {
            addError(preludeLine, 'layer-wrapping', `@${name} at top level must be wrapped inside @layer <name> { ... }`);
          } else if (!/^@layer\s+[a-zA-Z0-9_.-]+/.test(prelude)) {
            addError(preludeLine, 'layer-wrapping', '@layer block must specify a layer name');
          }
        }
        stack.push({ kind: 'at', name });
      } else {
        if (relToStyles !== 'index.css' && !isInsideLayer()) {
          addError(preludeLine, 'layer-wrapping', `selector "${prelude.replace(/\s+/g, ' ').slice(0, 40)}" must be wrapped inside @layer <name> { ... }`);
        }
        if (!isInsideKeyframes()) {
          const selectorNoStrings = stripStrings(prelude);
          const idMatch = selectorNoStrings.match(ID_SELECTOR_RE);
          if (idMatch) {
            addError(preludeLine, 'no-id-selector', `ID selector "${idMatch[0]}" is not allowed`);
          }
        }
        stack.push({ kind: 'rule', name: '' });
      }
      buf = '';
      bufLine = line;
      continue;
    }

    if (ch === ';') {
      checkDeclaration(buf, bufLine);
      buf = '';
      bufLine = line;
      continue;
    }

    if (ch === '}') {
      checkDeclaration(buf, bufLine);
      stack.pop();
      buf = '';
      bufLine = line;
      continue;
    }

    if (buf.length === 0) bufLine = line;
    buf += ch;
  }

  return errors;
}

if (!existsSync(stylesRoot) || !statSync(stylesRoot).isDirectory()) {
  console.error(`CSS styles directory not found: ${path.relative(repoRoot, stylesRoot)}`);
  process.exit(1);
}

const files = collectCssFiles(stylesRoot);
if (files.length === 0) {
  console.error(`No .css files found under: ${path.relative(repoRoot, stylesRoot)}`);
  process.exit(1);
}

for (const root of ['plugins', 'examples/plugins']) {
  const pluginRoot = path.join(repoRoot, root);
  for (const entry of readdirSync(pluginRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'dist') continue;
    const stylesheet = path.join(pluginRoot, entry.name, 'style.css');
    if (existsSync(stylesheet)) files.push(stylesheet);
  }
}

const allErrors = files.flatMap(lintFile);
if (allErrors.length > 0) {
  for (const error of allErrors) console.error(error);
  console.error(`\nFound ${allErrors.length} CSS guardrail violation(s) across ${files.length} file(s).`);
  process.exit(1);
}

console.log(`CSS guardrails passed (${files.length} file(s) checked).`);
