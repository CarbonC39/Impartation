import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export type PluginRuntimeErrorCode =
  | 'UNSUPPORTED_SYNTAX'
  | 'SYNTAX_ERROR'
  | 'FORBIDDEN_IMPORT'
  | 'INVALID_EXPORT';

export class PluginRuntimeError extends Error {
  readonly code: PluginRuntimeErrorCode;
  readonly filename?: string;

  constructor(code: PluginRuntimeErrorCode, message: string, options?: { filename?: string; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'PluginRuntimeError';
    this.code = code;
    this.filename = options?.filename;
  }
}

export interface TranspiledClientPlugin {
  code: string;
  hash: string;
}

type TokenKind =
  | 'identifier'
  | 'privateIdentifier'
  | 'string'
  | 'template'
  | 'number'
  | 'regex'
  | 'punctuator';

interface Token {
  kind: TokenKind;
  value: string;
  line: number;
  column: number;
}

const ID_START = /[\p{ID_Start}$_]/u;
const ID_CONTINUE = /[\p{ID_Continue}$\u200C\u200D]/u;

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof',
  'new', 'of', 'await', 'yield', 'do', 'else', 'export', 'default',
]);

const THREE_CHAR_PUNCTUATORS = new Set([
  '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...',
]);

const TWO_CHAR_PUNCTUATORS = new Set([
  '=>', '++', '--', '<=', '>=', '==', '!=', '&&', '||', '??',
  '<<', '>>', '**', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
]);

function isLineTerminator(ch: string): boolean {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f' || ch === '\u00a0' || ch === '\ufeff' || /\s/.test(ch);
}

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

function isHexDigit(ch: string | undefined): boolean {
  return ch !== undefined && (
    (ch >= '0' && ch <= '9') ||
    (ch >= 'a' && ch <= 'f') ||
    (ch >= 'A' && ch <= 'F')
  );
}

function isIdentifierStartAt(source: string, index: number): number {
  const code = source.charCodeAt(index);
  if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 36 || code === 95) return 1;
  if (code >= 0x80) {
    const cp = source.codePointAt(index);
    if (cp !== undefined && ID_START.test(String.fromCodePoint(cp))) return cp > 0xffff ? 2 : 1;
  }
  return 0;
}

function isIdentifierContinueAt(source: string, index: number): number {
  const code = source.charCodeAt(index);
  if (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 36 ||
    code === 95
  ) {
    return 1;
  }
  if (code >= 0x80) {
    const cp = source.codePointAt(index);
    if (cp !== undefined && ID_CONTINUE.test(String.fromCodePoint(cp))) return cp > 0xffff ? 2 : 1;
  }
  return 0;
}

const EXPRESSION_OBJECT_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof',
  'new', 'of', 'await', 'yield', 'default',
]);

const EXPRESSION_OBJECT_PUNCTUATORS = new Set([
  '(', '[', ',', ':', '?', '${', '=', '+', '-', '*', '/', '%', '**',
  '&', '|', '^', '!', '~', '<', '>', '<=', '>=', '==', '!=', '===', '!==',
  '&&', '||', '??', '<<', '>>', '>>>', '+=', '-=', '*=', '/=', '%=', '**=',
  '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=', '...',
]);

function isExpressionBrace(tokens: readonly Token[]): boolean {
  const prev = tokens[tokens.length - 1];
  if (!prev) return false;
  if (prev.kind === 'punctuator') return EXPRESSION_OBJECT_PUNCTUATORS.has(prev.value);
  if (prev.kind === 'identifier') {
    const beforePrev = tokens[tokens.length - 2];
    if (beforePrev?.kind === 'punctuator' && (beforePrev.value === '.' || beforePrev.value === '?.')) {
      return false;
    }
    return EXPRESSION_OBJECT_KEYWORDS.has(prev.value);
  }
  return false;
}

function canStartRegex(
  tokens: readonly Token[],
  lastClosedParenAllowsRegex: boolean,
  lastClosedBraceAllowsRegex: boolean,
): boolean {
  const prev = tokens[tokens.length - 1];
  if (!prev) return true;
  if (prev.kind === 'punctuator') {
    if (prev.value === ')') return lastClosedParenAllowsRegex;
    if (prev.value === '}') return lastClosedBraceAllowsRegex;
    if (prev.value === ']' || prev.value === '++' || prev.value === '--') return false;
    return true;
  }
  if (prev.kind === 'identifier') {
    const beforePrev = tokens[tokens.length - 2];
    if (beforePrev?.kind === 'punctuator' && (beforePrev.value === '.' || beforePrev.value === '?.')) {
      return false;
    }
    return REGEX_PREFIX_KEYWORDS.has(prev.value);
  }
  return false;
}

function tokenizeJavaScript(source: string): Token[] {
  const tokens: Token[] = [];
  const length = source.length;
  const templateBraceDepths: number[] = [];
  const parenAllowsRegexStack: boolean[] = [];
  const braceAllowsRegexStack: boolean[] = [];
  let lastClosedParenAllowsRegex = false;
  let lastClosedBraceAllowsRegex = true;
  let index = 0;
  let line = 1;
  let column = 1;

  const consumeChar = (): void => {
    if (index >= length) return;
    const ch = source[index]!;
    if (ch === '\r' && source[index + 1] === '\n') {
      index += 2;
      line += 1;
      column = 1;
      return;
    }
    if (isLineTerminator(ch)) {
      index += 1;
      line += 1;
      column = 1;
      return;
    }
    index += 1;
    column += 1;
  };

  const consumeCount = (count: number): void => {
    for (let i = 0; i < count; i += 1) consumeChar();
  };

  const consumeUnicodeEscape = (): boolean => {
    if (source[index] !== '\\' || source[index + 1] !== 'u') return false;
    if (source[index + 2] === '{') {
      let end = index + 3;
      while (end < length && isHexDigit(source[end])) end += 1;
      if (end > index + 3 && source[end] === '}') {
        consumeCount(end - index + 1);
        return true;
      }
      return false;
    }
    if (
      isHexDigit(source[index + 2]) &&
      isHexDigit(source[index + 3]) &&
      isHexDigit(source[index + 4]) &&
      isHexDigit(source[index + 5])
    ) {
      consumeCount(6);
      return true;
    }
    return false;
  };

  const scanTemplateSegment = (startLine: number, startColumn: number): void => {
    const start = index;
    while (index < length) {
      const ch = source[index]!;
      if (ch === '\\') {
        consumeChar();
        if (index < length) consumeChar();
        continue;
      }
      if (ch === '`') {
        consumeChar();
        tokens.push({ kind: 'template', value: source.slice(start, index), line: startLine, column: startColumn });
        return;
      }
      if (ch === '$' && source[index + 1] === '{') {
        consumeCount(2);
        templateBraceDepths.push(0);
        tokens.push({ kind: 'punctuator', value: '${', line: startLine, column: startColumn });
        return;
      }
      consumeChar();
    }
    tokens.push({ kind: 'template', value: source.slice(start, index), line: startLine, column: startColumn });
  };

  // Optional hashbang on line 1
  if (source.startsWith('#!')) {
    while (index < length && !isLineTerminator(source[index]!)) consumeChar();
  }

  while (index < length) {
    const ch = source[index]!;

    if (isWhitespace(ch)) {
      consumeChar();
      continue;
    }

    // Single-line comment
    if (ch === '/' && source[index + 1] === '/') {
      consumeCount(2);
      while (index < length && !isLineTerminator(source[index]!)) consumeChar();
      continue;
    }

    // Multi-line comment
    if (ch === '/' && source[index + 1] === '*') {
      consumeCount(2);
      while (index < length && !(source[index] === '*' && source[index + 1] === '/')) consumeChar();
      if (index < length) consumeCount(2);
      continue;
    }

    const startLine = line;
    const startColumn = column;
    const start = index;

    // String literal
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      consumeChar();
      while (index < length) {
        const current = source[index]!;
        if (current === '\\') {
          consumeChar();
          if (index < length) consumeChar();
          continue;
        }
        consumeChar();
        if (current === quote) break;
      }
      tokens.push({ kind: 'string', value: source.slice(start, index), line: startLine, column: startColumn });
      continue;
    }

    // Template literal head
    if (ch === '`') {
      consumeChar();
      scanTemplateSegment(startLine, startColumn);
      continue;
    }

    // Brace tracking for template literal expressions and object-vs-block regex disambiguation
    if (ch === '{') {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] = templateBraceDepths[templateBraceDepths.length - 1]! + 1;
      }
      braceAllowsRegexStack.push(!isExpressionBrace(tokens));
      consumeChar();
      tokens.push({ kind: 'punctuator', value: '{', line: startLine, column: startColumn });
      continue;
    }

    if (ch === '}') {
      if (templateBraceDepths.length > 0) {
        const top = templateBraceDepths[templateBraceDepths.length - 1]!;
        if (top === 0) {
          templateBraceDepths.pop();
          consumeChar();
          scanTemplateSegment(startLine, startColumn);
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
      }
      lastClosedBraceAllowsRegex = braceAllowsRegexStack.pop() ?? true;
      consumeChar();
      tokens.push({ kind: 'punctuator', value: '}', line: startLine, column: startColumn });
      continue;
    }

    // Regex literal vs division operator
    if (ch === '/') {
      if (canStartRegex(tokens, lastClosedParenAllowsRegex, lastClosedBraceAllowsRegex)) {
        consumeChar();
        let inCharClass = false;
        while (index < length) {
          const current = source[index]!;
          if (isLineTerminator(current)) break;
          if (current === '\\') {
            consumeChar();
            if (index < length && !isLineTerminator(source[index]!)) consumeChar();
            continue;
          }
          if (current === '[') {
            inCharClass = true;
            consumeChar();
            continue;
          }
          if (current === ']' && inCharClass) {
            inCharClass = false;
            consumeChar();
            continue;
          }
          consumeChar();
          if (current === '/' && !inCharClass) break;
        }
        while (index < length && isIdentifierContinueAt(source, index) > 0) {
          consumeCount(isIdentifierContinueAt(source, index));
        }
        tokens.push({ kind: 'regex', value: source.slice(start, index), line: startLine, column: startColumn });
        continue;
      }
      if (source[index + 1] === '=') {
        consumeCount(2);
        tokens.push({ kind: 'punctuator', value: '/=', line: startLine, column: startColumn });
      } else {
        consumeChar();
        tokens.push({ kind: 'punctuator', value: '/', line: startLine, column: startColumn });
      }
      continue;
    }

    // Numeric literal
    if (isAsciiDigit(ch) || (ch === '.' && isAsciiDigit(source[index + 1]))) {
      if (ch === '0' && (source[index + 1] === 'x' || source[index + 1] === 'X' || source[index + 1] === 'b' ||
        source[index + 1] === 'B' || source[index + 1] === 'o' || source[index + 1] === 'O')) {
        consumeCount(2);
        while (index < length && (isHexDigit(source[index]) || source[index] === '_')) consumeChar();
        if (source[index] === 'n') consumeChar();
      } else {
        let sawDot = false;
        while (index < length) {
          const current = source[index]!;
          if (isAsciiDigit(current) || current === '_') {
            consumeChar();
          } else if (current === '.' && !sawDot && source[index + 1] !== '.') {
            sawDot = true;
            consumeChar();
          } else {
            break;
          }
        }
        if (source[index] === 'e' || source[index] === 'E') {
          consumeChar();
          if (source[index] === '+' || source[index] === '-') consumeChar();
          while (index < length && (isAsciiDigit(source[index]) || source[index] === '_')) consumeChar();
        }
        if (source[index] === 'n') consumeChar();
      }
      tokens.push({ kind: 'number', value: source.slice(start, index), line: startLine, column: startColumn });
      continue;
    }

    // Private identifier (#name)
    if (ch === '#' && (isIdentifierStartAt(source, index + 1) > 0 || (source[index + 1] === '\\' && source[index + 2] === 'u'))) {
      consumeChar();
      while (index < length) {
        const step = isIdentifierContinueAt(source, index);
        if (step > 0) consumeCount(step);
        else if (!consumeUnicodeEscape()) break;
      }
      tokens.push({ kind: 'privateIdentifier', value: source.slice(start, index), line: startLine, column: startColumn });
      continue;
    }

    // Identifier / keyword
    const idStartStep = isIdentifierStartAt(source, index);
    if (idStartStep > 0 || (ch === '\\' && source[index + 1] === 'u')) {
      if (idStartStep > 0) consumeCount(idStartStep);
      else if (!consumeUnicodeEscape()) {
        consumeChar();
        tokens.push({ kind: 'punctuator', value: ch, line: startLine, column: startColumn });
        continue;
      }
      while (index < length) {
        const step = isIdentifierContinueAt(source, index);
        if (step > 0) consumeCount(step);
        else if (!consumeUnicodeEscape()) break;
      }
      tokens.push({ kind: 'identifier', value: source.slice(start, index), line: startLine, column: startColumn });
      continue;
    }

    // Parenthesis tracking for regex-after-control-paren detection
    if (ch === '(') {
      const prev = tokens[tokens.length - 1];
      const beforePrev = tokens[tokens.length - 2];
      let isControlParen = false;
      if (prev?.kind === 'identifier' && !(beforePrev?.kind === 'punctuator' && (beforePrev.value === '.' || beforePrev.value === '?.'))) {
        if (prev.value === 'if' || prev.value === 'while' || prev.value === 'for' || prev.value === 'with') {
          isControlParen = true;
        } else if (prev.value === 'await' && beforePrev?.kind === 'identifier' && beforePrev.value === 'for') {
          isControlParen = true;
        }
      }
      parenAllowsRegexStack.push(isControlParen);
      consumeChar();
      tokens.push({ kind: 'punctuator', value: '(', line: startLine, column: startColumn });
      continue;
    }

    if (ch === ')') {
      lastClosedParenAllowsRegex = parenAllowsRegexStack.pop() ?? false;
      consumeChar();
      tokens.push({ kind: 'punctuator', value: ')', line: startLine, column: startColumn });
      continue;
    }

    // Multi-character punctuators
    if (source.startsWith('>>>=', index)) {
      consumeCount(4);
      tokens.push({ kind: 'punctuator', value: '>>>=', line: startLine, column: startColumn });
      continue;
    }
    const three = source.slice(index, index + 3);
    if (THREE_CHAR_PUNCTUATORS.has(three)) {
      consumeCount(3);
      tokens.push({ kind: 'punctuator', value: three, line: startLine, column: startColumn });
      continue;
    }
    if (ch === '?' && source[index + 1] === '.' && !isAsciiDigit(source[index + 2])) {
      consumeCount(2);
      tokens.push({ kind: 'punctuator', value: '?.', line: startLine, column: startColumn });
      continue;
    }
    const two = source.slice(index, index + 2);
    if (TWO_CHAR_PUNCTUATORS.has(two)) {
      consumeCount(2);
      tokens.push({ kind: 'punctuator', value: two, line: startLine, column: startColumn });
      continue;
    }

    consumeChar();
    tokens.push({ kind: 'punctuator', value: ch, line: startLine, column: startColumn });
  }

  return tokens;
}

function findForbiddenImport(tokens: readonly Token[]): { description: string; line: number; column: number } | null {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    if (token.kind !== 'identifier') continue;
    if (prev?.kind === 'punctuator' && (prev.value === '.' || prev.value === '?.')) continue;

    if (token.value === 'import') {
      if (next?.kind === 'punctuator' && next.value === '(') {
        return {
          description: 'dynamic import() is not allowed in single-file v1 plugins',
          line: token.line,
          column: token.column,
        };
      }
      if (
        next?.kind === 'string' ||
        next?.kind === 'identifier' ||
        (next?.kind === 'punctuator' && (next.value === '{' || next.value === '*'))
      ) {
        return {
          description: 'runtime import statements are not allowed in single-file v1 plugins (use `import type` for type-only imports)',
          line: token.line,
          column: token.column,
        };
      }
    }

    if (token.value === 'export') {
      if (next?.kind === 'punctuator' && next.value === '*') {
        return {
          description: 're-export statements (`export * from ...`) are not allowed in single-file v1 plugins',
          line: token.line,
          column: token.column,
        };
      }
      if (next?.kind === 'punctuator' && next.value === '{') {
        let j = i + 2;
        while (j < tokens.length && !(tokens[j]!.kind === 'punctuator' && tokens[j]!.value === '}')) {
          j += 1;
        }
        const afterClose = tokens[j + 1];
        const specifier = tokens[j + 2];
        if (afterClose?.kind === 'identifier' && afterClose.value === 'from' && specifier?.kind === 'string') {
          return {
            description: 're-export statements (`export { ... } from ...`) are not allowed in single-file v1 plugins (use `export type` for type-only re-exports)',
            line: token.line,
            column: token.column,
          };
        }
      }
    }
  }
  return null;
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

function stripPluginTypeScript(source: string, filename: string): string {
  try {
    return stripTypeScriptTypes(source, { mode: 'strip' });
  } catch (error) {
    const code = getErrorCode(error);
    const detail = error instanceof Error ? error.message : String(error);
    if (code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') {
      throw new PluginRuntimeError(
        'UNSUPPORTED_SYNTAX',
        `Unsupported non-erasable TypeScript syntax in ${filename}: ${detail}`,
        { filename, cause: error },
      );
    }
    throw new PluginRuntimeError(
      'SYNTAX_ERROR',
      `Failed to strip TypeScript syntax in ${filename}: ${detail}`,
      { filename, cause: error },
    );
  }
}

function assertNoRuntimeImports(strippedCode: string, filename: string): void {
  const violation = findForbiddenImport(tokenizeJavaScript(strippedCode));
  if (violation) {
    throw new PluginRuntimeError(
      'FORBIDDEN_IMPORT',
      `Forbidden runtime import in ${filename}:${violation.line}:${violation.column}: ${violation.description}`,
      { filename },
    );
  }
}

function hashContent(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractDefaultExport(moduleNamespace: Record<string, unknown>): unknown {
  const defaultExport = moduleNamespace.default;
  // When tsx loads a .ts file outside a "type": "module" package boundary, it transpiles to CJS
  // and Node wraps module.exports (with __esModule: true) under moduleNamespace.default.
  if (
    Object.hasOwn(moduleNamespace, 'module.exports') &&
    isRecord(defaultExport) &&
    defaultExport.__esModule === true
  ) {
    return defaultExport.default;
  }
  return defaultExport;
}

export function transpileClientPlugin(source: string, filename = 'client.ts'): TranspiledClientPlugin {
  const code = stripPluginTypeScript(source, filename);
  assertNoRuntimeImports(code, filename);
  return { code, hash: hashContent(code) };
}

export async function loadServerPluginModule(filePath: string): Promise<Record<string, unknown>> {
  const resolvedPath = resolve(filePath);
  const source = await readFile(resolvedPath, 'utf8');
  const stripped = stripPluginTypeScript(source, resolvedPath);
  assertNoRuntimeImports(stripped, resolvedPath);

  const moduleUrl = pathToFileURL(resolvedPath);
  moduleUrl.searchParams.set('v', hashContent(stripped));
  const loaded: unknown = await import(moduleUrl.href);
  if (!isRecord(loaded)) {
    throw new PluginRuntimeError(
      'INVALID_EXPORT',
      `Server plugin ${resolvedPath} did not evaluate to a module object`,
      { filename: resolvedPath },
    );
  }
  const defaultExport = extractDefaultExport(loaded);
  if (!isRecord(defaultExport)) {
    throw new PluginRuntimeError(
      'INVALID_EXPORT',
      `Server plugin ${resolvedPath} must export a default object`,
      { filename: resolvedPath },
    );
  }
  return defaultExport;
}
