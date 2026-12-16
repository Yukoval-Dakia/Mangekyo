// Shared with Markdown normalization. A single-dollar span stays on one line.
// Don't pair prices like "$5 和 $10" or "$5, 当前 {v}, $10" or consume a later formula's opener.
const priceTail = [
  /[，、。；：！？）》】」』]/.source,
  // A number followed by ! and its closing dollar is a factorial, not a price ending a sentence.
  /(?:[,;:?)\]]|!(?!\$))\s*(?:[\u3400-\u9fff$<{]|[A-Za-z]{2,}|[A-Za-z]\s+[A-Za-z\u3400-\u9fff$]|$)/.source,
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

// 从有争议的 $ 向后核对整串定界符。只看相邻一对会把公式间的正文误当成公式。
// 句读、空白段或无法继续配对处结束。缓存同一段的后缀，避免重复扫描。
function pairsToEnd(text: string, start: number, paired: Map<number, boolean>) {
  const positions: number[] = [];
  let at = start;
  while (!paired.has(at)) {
    const span = scanDollar(text, at);
    if (!span.math || text[at + 1] === '$' || /^\s*(?:[，。；：！？、]|$)/.test(text.slice(at + 1, span.end - 1))) break;
    positions.push(at);
    at = span.end - 1;
  }
  let complete = paired.get(at) ?? false;
  for (const pos of positions.reverse()) {
    complete = !complete;
    paired.set(pos, complete);
  }
  return complete;
}

// 只在疑似残片抢占后文的起始符且后文能完整配对时隔开残片。
export function splitMathExcerpt(text: string) {
  const cuts = [0];
  const paired = new Map<number, boolean>();
  let cursor = 0;
  while ((cursor = text.indexOf('$', cursor)) >= 0) {
    const at = cursor;
    const span = scanDollar(text, at);
    cursor = span.end;
    if (!span.math || text[at + 1] === '$') continue;
    const close = span.end - 1;
    if (!/[\s，。；：！？、]/.test(text.charAt(close - 1))) continue;
    const orphan = text[at - 1] === '}' && /\s/.test(text.charAt(at + 1));
    if (!orphan && !/[_^]\s+\p{L}{2,}/u.test(text.slice(at, close))) continue;
    if (!pairsToEnd(text, close, paired)) continue;
    cuts.push(close);
    cursor = close;
  }
  return cuts.map((start, i) => text.slice(start, cuts[i + 1]));
}
