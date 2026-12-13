// Shared with Markdown normalization. A single-dollar span stays on one line.
// Don't pair prices like "$5 和 $10" or "$5, 当前 {v}, $10" or consume a later formula's opener.
const priceTail = [
  /[，、。；：！？）》】」』]/.source,
  /[,;:!?)\]]\s*(?:[\u3400-\u9fff$<{]|[A-Za-z]{2,}|[A-Za-z]\s+[A-Za-z\u3400-\u9fff$]|$)/.source,
  /\.\s+(?:[\u3400-\u9fff$<{]|[A-Za-z]{2,}|[A-Za-z]\s+[A-Za-z\u3400-\u9fff$])/.source,
  /\s+(?:[\u3400-\u9fff$]|[A-Za-z]{2,}\s+\$)/.source,
].join('|');
const price = new RegExp(/\d+(?:[.,]\d+)*/.source + '(?:' + priceTail + ')');
export const dollarMathPattern = [
  /\$\$(?:\\.|[^\\$]|\$(?!\$))*\$\$/.source,
  /\$(?!\$)/.source + '(?!' + price.source + ')' + /(?:\\.|[^\\$\n])+\$(?!\d)/.source,
].join('|');

const closed = new RegExp(dollarMathPattern, 'y');
const pendingPrice = new RegExp('^\\$(?:' + price.source + '|\\d+(?:[.,]\\d+)*\\s+\\{)');
const tag = /<\/?[A-Za-z_][\w:.-]*(?:\s*\/?>|\s+[\w:.-]+\s*=)/;

// Advance past one literal delimiter or a whole equation. Reserve unfinished streaming tails
// for the next parse, without letting a missing delimiter consume the next MKX element.
export function scanDollar(source: string, start: number, streaming = false) {
  let prev = start;
  while (source[prev - 1] === '\\') prev--;
  if ((start - prev) % 2) return { end: start + 1, math: false };
  const display = source[start + 1] === '$';
  closed.lastIndex = start;
  const span = closed.exec(source)?.[0];
  if (span && !tag.test(span)) return { end: start + span.length, math: true };
  if (!span && streaming) {
    const tail = source.slice(start);
    const interrupted = !display && /[\n$]/.test(tail.slice(1).replace(/\\\$/g, ''));
    if (!interrupted && !tag.test(tail) && !pendingPrice.test(tail)) return { end: source.length, math: true };
  }
  return { end: start + (display ? 2 : 1), math: false };
}

export function mapDollarMath<T>(source: string, plain: (s: string) => T, math: (s: string, at: number) => T, streaming = false) {
  const parts: T[] = [];
  let start = 0;
  let at = 0;
  while ((at = source.indexOf('$', at)) >= 0) {
    const span = scanDollar(source, at, streaming);
    if (span.math) {
      if (at > start) parts.push(plain(source.slice(start, at)));
      parts.push(math(source.slice(at, span.end), at));
      start = span.end;
    }
    at = span.end;
  }
  if (start < source.length) parts.push(plain(source.slice(start)));
  return parts;
}
