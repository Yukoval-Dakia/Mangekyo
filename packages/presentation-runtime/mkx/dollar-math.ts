// Shared with Markdown normalization. A single-dollar span stays on one line.
// Don't pair prices like "$5 和 $10" or "$5, 当前 {v}, $10" or consume a later formula's opener.
// A closing dollar can look like an opener when the text between formulas is
// itself math-like. Follow only overlapping inline candidates up to the first
// prose, line break or display delimiter. Consume a formula and its connector
// together. Restart only if a final formula remains, never on a connector.
const inlineBody = /(?:\\.|[^\\$\n])+/.source;
const start = /\$(?=[ \t]*[^ \t$\n，。；：！？、\u3400-\u9fff])/.source;
const candidate = start + inlineBody + /(?=\$(?!\$))/.source;
const chain = '(?:' + candidate + candidate + ')*' + candidate + '(?!' + candidate + ')';
// A trailing $word may be an unfinished formula. Avoid using it to
// re-pair complete formulas earlier on the same line.
const independent = chain + /\$(?!\d|[a-zA-Z\\][^$\n]*(?:\n|$))/.source;
const separateMath = '(?:\\$\\$|' + independent + ')';
const restartsMath = new RegExp(independent, 'y');
const afterExclamation = /!(?:[ \t]+|[ \t]*[A-Za-z\u3400-\u9fff][^$\n]*)/.source;
const priceTail = [
  /[，、。；：！？）》】」』]/.source,
  /[,;:?)\]]\s*(?:[\u3400-\u9fff$<{]|[A-Za-z]{2,}|[A-Za-z]\s+[A-Za-z\u3400-\u9fff$]|$)/.source,
  // ! can be factorial. Keep a price before another price or a separate equation.
  /!\s*(?:$|\$\d)/.source,
  afterExclamation + separateMath,
  /\.\s+(?:[\u3400-\u9fff$<{]|[A-Za-z]{2,}|[A-Za-z]\s+[A-Za-z\u3400-\u9fff$])/.source,
  /\s+(?:[\u3400-\u9fff$]|[A-Za-z]{2,}\s+\$)/.source,
].join('|');
const price = new RegExp(/\d+(?:[.,]\d+)*/.source + '(?:' + priceTail + ')');
export const dollarMathPattern = [
  /\$\$(?:\\.|[^\\$]|\$(?!\$))*\$\$/.source,
  /\$(?!\$)/.source + '(?!' + price.source + ')' + inlineBody + /\$(?!\d)/.source,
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

// 不根据后文的定界符数量重排已配对的公式。仅在孤立的结束符或悬空上下标后
// 直接跟着一段正文，且下一段公式可以独立闭合时，保留残片并从下一段重新扫描。
export function splitMathExcerpt(text: string) {
  const cuts = [0];
  // 摘录结尾可能还有单独截断的起始符。只在已识别出明确正文时排除它，不改动原文。
  const unfinished = /[ \t]\$[a-zA-Z\\][^$\n]*$/.exec(text);
  const complete = unfinished ? text.slice(0, unfinished.index + 1) : text;
  let cursor = 0;
  while ((cursor = text.indexOf('$', cursor)) >= 0) {
    const at = cursor;
    const span = scanDollar(text, at);
    cursor = span.end;
    if (!span.math || text[at + 1] === '$') continue;
    const close = span.end - 1;
    const body = text.slice(at + 1, close);
    const script = Math.max(body.lastIndexOf('_'), body.lastIndexOf('^'));
    if (script < 0 && text[at - 1] !== '}') continue;
    const tail = body.slice(script + 1);
    const prose = /^\s+\p{Ideographic}{2}[\s，。；：！？、,;:\p{Ideographic}]+$/u.test(tail);
    if (!prose && !/^\s+\p{L}+(?:[ \t]+\p{L}+)*[,;:，。；：！？、]\s*$/u.test(tail)) continue;
    const next = scanDollar(text, close);
    if (!next.math) continue;
    const inner = text.slice(close + 1, next.end - 1);
    if (/^[\s\p{Ideographic}\p{P}]*$/u.test(inner)) continue;
    restartsMath.lastIndex = close;
    // 末尾也可能是闭合符后紧接正文。仅让边界紧凑的候选式触发截断恢复。
    if (!restartsMath.test(prose && inner === inner.trim() ? complete : text)) continue;
    cuts.push(close);
    cursor = close;
  }
  return cuts.map((start, i) => text.slice(start, cuts[i + 1]));
}
