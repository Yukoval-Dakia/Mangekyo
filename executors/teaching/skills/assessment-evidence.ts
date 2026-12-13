const punctuation: Readonly<Record<string, string>> = {
  '、': ',', '。': '.', '｡': '.', '“': '"', '”': '"', '「': '"', '」': '"', '‘': "'", '’': "'",
  '−': '-', '–': '-', '—': '-', '‐': '-',
};

const superscripts = /^[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ]+$/u;
const subscripts = /^[₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₒₓₕₖₗₘₙₚₛₜ]+$/u;

function comparable(text: string, compact: boolean) {
  let value = '';
  const ranges: [number, number][] = [];
  const tokens = new RegExp(
    [
      '\\\\(?:left|right)(?![a-zA-Z])',
      '\\\\(?:[,;! ]|(?:quad|qquad)(?![a-zA-Z]))',
      '\\s+',
      '[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ]+',
      '[₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₒₓₕₖₗₘₙₚₛₜ]+',
      '\\P{M}\\p{M}*',
      '\\p{M}+',
    ].join('|'),
    'gu',
  );
  for (const { 0: raw, index } of text.matchAll(tokens)) {
    if (/^\\(?:left|right|[,;! ]|quad|qquad)$/u.test(raw)) continue;
    const joinsWords =
      /[a-z0-9]/iu.test((text[index - 1] ?? '').normalize('NFKC')) &&
      /[a-z0-9]/iu.test((text[index + raw.length] ?? '').normalize('NFKC'));
    const token = /^\s+$/u.test(raw)
      ? (compact && !joinsWords ? '' : ' ')
      : superscripts.test(raw)
        ? '^' + raw.normalize('NFKC')
        : subscripts.test(raw)
          ? '_' + raw.normalize('NFKC')
          : raw.normalize('NFKC');
    for (const ch of token) {
      const replacement = punctuation[ch] ?? ch;
      value += replacement;
      for (let i = 0; i < replacement.length; i++) ranges.push([index, index + raw.length]);
    }
  }
  return { value, ranges };
}

const ellipsis = /(?:\.{3,}|…+|⋯+|·{3,})/u;

function findCandidate(value: string, needle: string, compact: boolean, fromIndex: number) {
  const fragment = needle.replace(/^["']|["',;:。.!?]+$/gu, '').trim();
  for (const candidate of compact && fragment.length >= 2 ? [needle, fragment] : [needle]) {
    const start = value.indexOf(candidate, fromIndex);
    if (start >= 0) return { start, end: start + candidate.length - 1 };
  }
  return undefined;
}

/** Return the actual source excerpt so later provenance checks can still require an exact substring. */
export function assessmentQuote(source: string, quote: string, maxLength = 500): string | undefined {
  if (!quote.trim()) return '';
  if (source.includes(quote)) return quote;
  for (const compact of [false, true]) {
    const needle = comparable(quote, compact).value.trim();
    if (!needle) continue;
    const { value, ranges } = comparable(source, compact);
    const hit = findCandidate(value, needle, compact, 0);
    if (hit) return source.slice(ranges[hit.start]![0], ranges[hit.end]![1]);
  }
  if (!ellipsis.test(quote)) return undefined;
  const segments = quote.split(ellipsis).map(part => part.trim()).filter(Boolean);
  if (!segments.length) return undefined;
  for (const compact of [false, true]) {
    const { value, ranges } = comparable(source, compact);
    let cursor = 0;
    const spans: [number, number][] = [];
    let allMatched = true;
    for (const segment of segments) {
      const needle = comparable(segment, compact).value.trim();
      if (!needle) { allMatched = false; break; }
      const hit = findCandidate(value, needle, compact, cursor);
      if (!hit) { allMatched = false; break; }
      spans.push([ranges[hit.start]![0], ranges[hit.end]![1]]);
      cursor = hit.end + 1;
    }
    if (!allMatched || !spans.length) continue;
    const combined = source.slice(spans[0]![0], spans.at(-1)![1]);
    if (combined.length <= maxLength) return combined;
    const best = spans
      .map(([start, end]) => source.slice(start, end))
      .filter(slice => slice.length <= maxLength)
      .sort((a, b) => b.length - a.length)[0];
    if (best) return best;
  }
  return undefined;
}
