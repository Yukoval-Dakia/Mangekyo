// Shared with Markdown normalization. A single-dollar span stays on one line.
// Don't pair prices like "$5 和 $10" or "$5, 当前 {v}, $10" or consume a later formula's opener.
// Only reinterpret a closing dollar as an opener when it starts a distinct expression.
// A variable, TeX command or operation is stronger evidence than the prose between spans.
const expressionStart = /[ \t]*(?:\d|[\\({[+-][a-zA-Z0-9]|[a-zA-Z]+[ \t]*[=<>+*/^_(!\\-])/;
const equation = String.raw`(?:\$\$|\$${expressionStart.source}[^$\n]*\$(?!\d))`;
const identifier = /\$[ \t]*[a-zA-Z]+[ \t]*/.source;
// Between single-dollar formulas a plain word can be either an identifier or
// prose. Follow only consecutive bare words in pairs (identifier, connector)
// until a distinct expression or a final closed identifier settles the grouping.
const nextExpression = '(?:' + equation + '|' + identifier + '\\$(?![$\\d]))';
const finalIdentifier = identifier + '(?!' + nextExpression + ')\\$(?!\\d)';
const separateMath = '(?:' + identifier + identifier + ')*(?:' + equation + '|' + finalIdentifier + ')';
const startsMath = new RegExp('^' + nextExpression);
// A hyphen or slash between words is weak evidence in prose.
const operation = /^(?:\\[a-zA-Z]+|[a-zA-Z0-9]+\s*(?:[=<>+*^_\\]\s*\S|[-/]\s*\d))/;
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

// 不根据后文的定界符数量重排已配对的公式。仅在孤立的结束符或悬空上下标后
// 直接跟着一段正文，且下一段公式可以独立闭合时，保留残片并从下一段重新扫描。
export function splitMathExcerpt(text: string) {
  const cuts = [0];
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
    const candidate = text.slice(close + 1, next.end - 1);
    if (/^[\s\p{Ideographic}\p{P}]*$/u.test(candidate)) continue;
    // 单词加标点也可能是合法下标。两种读法竞争时，只在错位的一侧能
    // 恢复连续两式时才重排，不能把两式中间的括注当成第二个公式。
    if (!prose) {
      if (!startsMath.test(text.slice(close, next.end))) continue;
      const following = scanDollar(text, next.end - 1);
      if (following.math && startsMath.test(text.slice(next.end - 1, following.end))) {
        const second = scanDollar(text, following.end - 1);
        if (!operation.test(candidate.trim()) || !second.math
          || !startsMath.test(text.slice(following.end - 1, second.end))) continue;
      }
    }
    cuts.push(close);
    cursor = close;
  }
  return cuts.map((start, i) => text.slice(start, cuts[i + 1]));
}
