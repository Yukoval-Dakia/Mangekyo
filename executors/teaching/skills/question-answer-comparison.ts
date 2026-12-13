import { compareMathematicalAnswers, preserveUnicodeExponents } from '../python-ast-check.ts';

const circled = '①②③④⑤⑥⑦⑧⑨⑩';

export function numberedAnswers(answer: string): ReadonlyMap<number, string> {
  const uncircled = answer
    .replace(/(?<=[^\s;；。])([①②③④⑤⑥⑦⑧⑨⑩])/gu, ' $1')
    .replace(/[①②③④⑤⑥⑦⑧⑨⑩]/gu, char => `(${circled.indexOf(char) + 1})`);
  const text = preserveUnicodeExponents(uncircled).normalize('NFKC').trim();
  const pattern = /(?:^|[\s;。])(?<![=+*/^_.,:-]\s+)\(([1-9]\d?)\)(?!\s*[+*/^=)])|(?:^|[\s;。])([1-9]\d?)\.(?!\d)/gu;
  const markers = [...text.matchAll(pattern)];
  const parts = new Map<number, string>();
  for (const [index, marker] of markers.entries()) {
    const number = Number(marker[1] ?? marker[2]);
    const content = text.slice(marker.index + marker[0].length, markers[index + 1]?.index).trim();
    if (!number || parts.has(number) || !content) return new Map();
    parts.set(number, content);
  }
  return parts;
}

export function answerParts(answer: string): readonly string[] | undefined {
  const parts = numberedAnswers(answer);
  if (parts.size < 2) return undefined;
  const sorted = Array.from({ length: parts.size }, (_, i) => parts.get(i + 1));
  return sorted.every(value => value !== undefined) ? sorted : undefined;
}

function normalizeClaim(raw: string): string {
  return preserveUnicodeExponents(raw).normalize('NFKC').trim()
    .replace(/\s*(?:-{1,2}>|=>|→|⇒|\\(?:longrightarrow|rightarrow|implies|to)\b)\s*/gu, '→')
    .replace(/\s*,\s*/gu, ',')
    .replace(/\s+/gu, ' ').replace(/[。；;]+$/u, '').trim();
}

const directionOpposites = [
  [['增大', '增加', '升高', '上升'], ['减小', '减少', '降低', '下降']],
  [['偏高'], ['偏低']],
] as const;

function directionalClaim(step: string) {
  for (const [index, directions] of directionOpposites.entries()) {
    for (const [polarity, terms] of directions.entries()) {
      const ending = terms.find(term => step.endsWith(term));
      if (!ending) continue;
      const subject = step.slice(0, -ending.length);
      if (/^[\p{L}\p{N}_]{1,14}$/u.test(subject) && !/[不未无非若使导致因此或且则比于时当]/u.test(subject))
        return { subject, index, polarity };
    }
  }
  return undefined;
}

function oppositeDirections(a: string, b: string): boolean {
  const first = a.split('→'), second = b.split('→');
  if (first.length !== second.length) return false;
  let opposite = false;
  for (const [i, step] of first.entries()) {
    const other = second[i]!;
    if (step === other) continue;
    const x = directionalClaim(step), y = directionalClaim(other);
    if (!x || !y || x.subject !== y.subject || x.index !== y.index) return false;
    opposite ||= x.polarity !== y.polarity;
  }
  return opposite;
}

export function compareAnswers(left: string, right: string): 'equivalent' | 'conflict' | 'unknown' {
  const mathematical = compareMathematicalAnswers(left, right);
  if (mathematical !== null) return mathematical ? 'equivalent' : 'conflict';
  const a = normalizeClaim(left), b = normalizeClaim(right);
  if (a && a === b) return 'equivalent';
  return oppositeDirections(a, b) ? 'conflict' : 'unknown';
}
