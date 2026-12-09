import { EngineError } from '@otonom/shared';
import { LIMITS } from './ast.js';

export type Token =
  | { type: 'number'; value: number; pos: number }
  | { type: 'string'; value: string; pos: number }
  | { type: 'ident'; value: string; pos: number }
  | { type: 'punct'; value: string; pos: number }
  | { type: 'eof'; pos: number };

const PUNCTUATORS = ['===', '!==', '==', '!=', '<=', '>=', '&&', '||', '??', '+', '-', '*', '/', '%', '<', '>', '!', '?', ':', '.', ',', '(', ')', '[', ']'];

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', '"': '"', "'": "'", '0': '\0' };

export function invalidAt(message: string, pos: number): EngineError {
  return new EngineError('EXPRESSION_INVALID', `${message} at position ${pos}`, { details: { position: pos } });
}

export function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i] as string;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (tokens.length >= LIMITS.maxTokens) throw invalidAt('Expression too long', i);

    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
      if (!m) throw invalidAt('Malformed number', i);
      tokens.push({ type: 'number', value: Number(m[0]), pos: i });
      i += m[0].length;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const start = i;
      let out = '';
      let closed = false;
      i += 1;
      while (i < src.length) {
        const c = src[i] as string;
        if (c === ch) {
          closed = true;
          i += 1;
          break;
        }
        if (c === '\\') {
          const n = src[i + 1];
          if (n !== undefined && n in ESCAPES) {
            out += ESCAPES[n];
            i += 2;
            continue;
          }
          if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
            out += String.fromCharCode(Number.parseInt(src.slice(i + 2, i + 6), 16));
            i += 6;
            continue;
          }
          throw invalidAt('Invalid escape sequence', i);
        }
        out += c;
        i += 1;
      }
      if (!closed) throw invalidAt('Unterminated string literal', start);
      tokens.push({ type: 'string', value: out, pos: start });
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i));
      if (!m) throw invalidAt('Malformed identifier', i);
      tokens.push({ type: 'ident', value: m[0], pos: i });
      i += m[0].length;
      continue;
    }

    const p = PUNCTUATORS.find((op) => src.startsWith(op, i));
    if (!p) throw invalidAt(`Unexpected character "${ch}"`, i);
    // The language has no type coercion, so == is already strict; normalise === / !==.
    tokens.push({ type: 'punct', value: p === '===' ? '==' : p === '!==' ? '!=' : p, pos: i });
    i += p.length;
  }
  tokens.push({ type: 'eof', pos: src.length });
  return tokens;
}
