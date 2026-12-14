import type { MkxOptions } from '@mangekyo/contracts/presentation';

const ARITY: Record<string, number> = {
  M: 2, L: 2, T: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, A: 7, Z: 0,
};

/** Commit a segment only after its full parameter group, including implicit repeats. */
export function sanitizeStreamingSvgPath(d: string, { streaming = false }: MkxOptions = {}): string {
  const number = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
  let pos = 0;
  let committed = 0;
  let command = '';
  function truncate() {
    return streaming ? d.slice(0, committed).trim() : '';
  }
  function skipSpace() {
    while (pos < d.length && /[ \r\n\t]/.test(d[pos]!)) pos++;
  }

  skipSpace();
  while (pos < d.length) {
    const next = d[pos]!.toUpperCase();
    const explicit = Object.hasOwn(ARITY, next);
    if (explicit) {
      if (!committed && next !== 'M') return '';
      command = next;
      pos++;
      if (command === 'Z') {
        committed = pos;
        command = '';
        skipSpace();
        continue;
      }
    }
    if (!command) return truncate();
    for (let i = 0; i < ARITY[command]!; i++) {
      skipSpace();
      if ((i > 0 || !explicit) && d[pos] === ',') {
        pos++;
        skipSpace();
      }
      if (command === 'A' && (i === 3 || i === 4)) {
        if (d[pos] !== '0' && d[pos] !== '1') return truncate();
        pos++;
        continue;
      }
      number.lastIndex = pos;
      const token = number.exec(d)?.[0];
      if (!token || !Number.isFinite(Number(token))) return truncate();
      if (command === 'A' && i < 2 && Number(token) < 0) return truncate();
      pos = number.lastIndex;
      // A dangling exponent must not turn its mantissa into a valid coordinate.
      if (d[pos] === 'e' || d[pos] === 'E') return truncate();
      if (streaming && pos === d.length && token.endsWith('.')) return truncate();
    }
    committed = pos;
    skipSpace();
  }
  return d.trim();
}
