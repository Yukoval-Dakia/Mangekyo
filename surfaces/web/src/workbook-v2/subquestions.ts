// 多小问题目结构化解析与作答序列化：将 (1)/(2)/(3) 或 ①/②/③ 拆分为独立小问与分小问作答。

export type StructuredSubQuestion = {
  readonly index: number;
  readonly label: string;
  readonly prompt: string;
};

export type ParsedSubQuestions = {
  readonly stem: string;
  readonly parts: readonly StructuredSubQuestion[];
};

const CIRCLED_NUMS = '①②③④⑤⑥⑦⑧';

// 屏蔽 $...$ 与 $$...$$ 公式内部字符（保持 UTF-16 索引严格一致），避免把 f(1)、a(2) 误识别为小题号。
function maskMathSpans(text: string): string {
  const len = text.length;
  const out: string[] = new Array<string>(len);
  let i = 0;
  while (i < len) {
    const ch = text[i]!;
    if (ch === '\\') {
      out[i] = ch;
      if (i + 1 < len) out[i + 1] = text[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === '$') {
      const delimLen = text[i + 1] === '$' ? 2 : 1;
      let j = i + delimLen;
      while (j < len) {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (delimLen === 2 && text[j] === '$' && text[j + 1] === '$') {
          j += 2;
          break;
        }
        if (delimLen === 1 && text[j] === '$') {
          j += 1;
          break;
        }
        j += 1;
      }
      const end = Math.min(j, len);
      for (let k = i; k < end; k += 1) out[k] = ' ';
      i = end;
      continue;
    }
    out[i] = ch;
    i += 1;
  }
  return out.join('');
}

type Marker = {
  readonly start: number;
  readonly end: number;
  readonly num: number;
  readonly family: 'paren' | 'circled';
};

function isBoundaryBefore(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1] ?? '';
  return /[\s。？！；：，、.?!;:,）】\])]/.test(prev);
}

function collectMarkers(masked: string): Marker[] {
  const markers: Marker[] = [];
  const regex = /(\(\s*([1-8])\s*\)|（\s*([1-8])\s*）|([①②③④⑤⑥⑦⑧]))/g;
  for (const match of masked.matchAll(regex)) {
    const start = match.index ?? -1;
    if (start < 0 || !isBoundaryBefore(masked, start)) continue;
    const end = start + match[0].length;
    if (match[4]) {
      const idx = CIRCLED_NUMS.indexOf(match[4]);
      if (idx >= 0) markers.push({ start, end, num: idx + 1, family: 'circled' });
    } else {
      const n = Number(match[2] ?? match[3]);
      if (n >= 1 && n <= 8) markers.push({ start, end, num: n, family: 'paren' });
    }
  }
  return markers;
}

export function parseStructuredSubQuestions(prompt: string): ParsedSubQuestions | null {
  const text = prompt.trim();
  if (!text) return null;
  const masked = maskMathSpans(text);
  const markers = collectMarkers(masked);
  if (markers.length < 2) return null;

  for (let i = 0; i < markers.length; i += 1) {
    const first = markers[i]!;
    if (first.num !== 1) continue;
    const run: Marker[] = [first];
    for (let j = i + 1; j < markers.length; j += 1) {
      const next = markers[j]!;
      if (next.family !== first.family) continue;
      if (next.num === run.length + 1) run.push(next);
      else if (next.num === 1) break;
    }
    if (run.length < 2) continue;

    const stem = text.slice(0, run[0]!.start).trim();
    const parts: StructuredSubQuestion[] = [];
    let valid = true;
    for (let k = 0; k < run.length; k += 1) {
      const cur = run[k]!;
      const next = run[k + 1];
      let slice = text.slice(cur.end, next ? next.start : text.length).trim();
      slice = slice.replace(/^[、.．:：]\s*/, '');
      if (next) slice = slice.replace(/[；;]+$/, '').trim();
      if (slice.length < 2) {
        valid = false;
        break;
      }
      parts.push({ index: k + 1, label: `(${k + 1})`, prompt: slice });
    }
    if (valid && parts.length >= 2) {
      return { stem, parts };
    }
  }
  return null;
}

export function parseSubQuestionAnswers(
  raw: string,
  partCount: number,
): { readonly values: string[]; readonly structured: boolean } {
  const empty = Array.from({ length: partCount }, () => '');
  if (!raw.trim()) return { values: empty, structured: true };

  const headerRegex = /(?:^|\n)\s*(?:\(\s*([1-8])\s*\)|（\s*([1-8])\s*）)\s*/g;
  const hits: { index: number; end: number; num: number }[] = [];
  for (const match of raw.matchAll(headerRegex)) {
    const num = Number(match[1] ?? match[2]);
    if (num >= 1 && num <= partCount && match.index !== undefined) {
      hits.push({ index: match.index, end: match.index + match[0].length, num });
    }
  }
  if (!hits.length) return { values: empty, structured: false };
  const prefix = raw.slice(0, hits[0]!.index).trim();
  if (prefix) return { values: empty, structured: false };

  const values = [...empty];
  for (let i = 0; i < hits.length; i += 1) {
    const cur = hits[i]!;
    const next = hits[i + 1];
    const body = raw.slice(cur.end, next ? next.index : raw.length).replace(/\n+$/, '');
    const slot = cur.num - 1;
    values[slot] = values[slot] ? `${values[slot]}\n${body}` : body;
  }
  return { values, structured: true };
}

export function serializeSubQuestionAnswers(values: readonly string[]): string {
  const hasAny = values.some((v) => v.trim().length > 0);
  if (!hasAny) return '';
  return values
    .map((val, idx) => (val.trim().length > 0 ? `(${idx + 1}) ${val.trim()}` : ''))
    .filter(Boolean)
    .join('\n');
}
