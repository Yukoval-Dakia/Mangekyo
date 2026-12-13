const punctuation: Readonly<Record<string, string>> = {
  '、': ',', '。': '.', '｡': '.', '“': '"', '”': '"', '「': '"', '」': '"', '‘': "'", '’': "'",
  '−': '-', '–': '-', '—': '-', '‐': '-',
};

function comparable(text: string, compact: boolean) {
  let value = '';
  const ranges: [number, number][] = [];
  const tokens = /\\(?:left|right)(?![a-zA-Z])|\\(?:[,;! ]|(?:quad|qquad)(?![a-zA-Z]))|\s+|\P{M}\p{M}*|\p{M}+/gu;
  for (const { 0: raw, index } of text.matchAll(tokens)) {
    if (/^\\(?:left|right|[,;! ]|quad|qquad)$/u.test(raw)) continue;
    const joinsWords = /[a-z0-9]/iu.test(text[index - 1] ?? '') && /[a-z0-9]/iu.test(text[index + raw.length] ?? '');
    const token = /^\s+$/u.test(raw) ? (compact && !joinsWords ? '' : ' ') : raw.normalize('NFKC');
    for (const ch of token) {
      const replacement = punctuation[ch] ?? ch;
      value += replacement;
      for (let i = 0; i < replacement.length; i++) ranges.push([index, index + raw.length]);
    }
  }
  return { value, ranges };
}

/** Return the actual source excerpt so later provenance checks can still require an exact substring. */
export function assessmentQuote(source: string, quote: string): string | undefined {
  if (!quote.trim()) return '';
  if (source.includes(quote)) return quote;
  for (const compact of [false, true]) {
    const needle = comparable(quote, compact).value.trim();
    if (!needle) continue;
    const { value, ranges } = comparable(source, compact);
    const fragment = needle.replace(/^["']|["',;:。.!?]+$/gu, '').trim();
    for (const candidate of compact && fragment.length >= 2 ? [needle, fragment] : [needle]) {
      const start = value.indexOf(candidate);
      if (start >= 0) return source.slice(ranges[start]![0], ranges[start + candidate.length - 1]![1]);
    }
  }
  return undefined;
}
