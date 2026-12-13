const ARITY: Readonly<Record<string, number>> = {
  M: 2,
  L: 2,
  H: 1,
  V: 1,
  C: 6,
  S: 4,
  Q: 4,
  T: 2,
  A: 7,
  Z: 0,
};

function skipSpace(path: string, start: number): number {
  while (/[ \t\r\n]/.test(path[start] ?? '')) start++;
  return start;
}

/** Find the end of the last complete SVG path segment, including implicit repetitions. */
function completePathEnd(path: string, streaming: boolean, openNumber: boolean): number {
  const number = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
  let end = 0;
  let cursor = skipSpace(path, 0);
  let command = '';
  while (cursor < path.length) {
    const next = path[cursor]!.toUpperCase();
    const explicit = Object.hasOwn(ARITY, next);
    if (explicit) {
      command = next;
      cursor = skipSpace(path, cursor + 1);
    }
    if (!command || (end === 0 && command !== 'M')) break;

    if (command === 'Z') {
      end = cursor;
      command = '';
      continue;
    }

    const arity = ARITY[command]!;
    for (let param = 0; param < arity; param++) {
      if ((param > 0 || !explicit) && path[cursor] === ',') cursor = skipSpace(path, cursor + 1);
      if (command === 'A' && (param === 3 || param === 4)) {
        if (path[cursor] !== '0' && path[cursor] !== '1') return end;
        cursor++;
      } else {
        number.lastIndex = cursor;
        const token = number.exec(path)?.[0];
        if (!token || !Number.isFinite(Number(token))) return end;
        cursor = number.lastIndex;
        if (/[eE]/.test(path[cursor] ?? '')) return end;
        if (cursor === path.length && (openNumber || (streaming && token.endsWith('.')))) return end;
      }
      if (param === arity - 1) end = cursor;
      cursor = skipSpace(path, cursor);
    }
    if (command === 'M') command = 'L';
  }
  return end;
}

/** For an open quoted attribute, the last numeric token needs a delimiter to be considered complete. */
export function trimIncompleteSvgPath(path: string, options: { readonly openNumber?: boolean } = {}): string {
  return path.slice(0, completePathEnd(path, true, options.openNumber === true)).trim();
}

export function isCompleteSvgPath(path: string): boolean {
  return skipSpace(path, completePathEnd(path, false, false)) === path.length;
}
