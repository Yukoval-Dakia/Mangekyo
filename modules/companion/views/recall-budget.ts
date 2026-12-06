const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export function isUlidToken(value: unknown): value is string {
  return typeof value === 'string' && ULID_PATTERN.test(value);
}

export function cappedInt(value: number | undefined, max: number): number {
  return Number.isSafeInteger(value) ? Math.min(Math.max(0, value!), max) : max;
}

export function estimateBlockTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let score = 0;
  for (const ch of trimmed) score += ch.charCodeAt(0) > 0x7f ? 1.5 : 0.35;
  return Math.max(1, Math.ceil(score));
}

export function estimateScoutTokens(text: string): number {
  let tenths = 0;
  for (const char of text) tenths += char.codePointAt(0)! > 127 ? 15 : 4;
  return Math.ceil(tenths / 10);
}

function fnv1a64(input: string, seedHi: number, seedLo: number): string {
  let hi = seedHi >>> 0;
  let lo = seedLo >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    lo ^= input.charCodeAt(i);
    const tLo = Math.imul(lo, 0x01000193) >>> 0;
    const tHi = (Math.imul(hi, 0x01000193) + Math.imul(lo, 0x00000100)) >>> 0;
    lo = tLo;
    hi = tHi;
  }
  return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
}

export function computeFnv1aDigest(payload: unknown, hashFn?: (canonical: string) => string): string {
  const canonical = JSON.stringify(payload);
  if (hashFn) return hashFn(canonical);
  return fnv1a64(canonical, 0xcbf29ce4, 0x84222325) + fnv1a64(canonical.split('').reverse().join(''), 0x84222325, 0xcbf29ce4);
}

export function truncateCodepoints(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join('');
}

export function compressKeypointText(text: string, maxChars: number): { text: string; truncated: boolean } {
  const cleaned = text.trim();
  if (!cleaned) return { text: '', truncated: false };
  if ([...cleaned].length <= maxChars) return { text: cleaned, truncated: false };
  const sentences = cleaned.split(/(?<=[。！？!?；;\n])|(?<=\.)\s+/u).filter(part => part.length > 0);
  if (!sentences.length || [...sentences[0]!].length > maxChars) return { text: '', truncated: true };
  const taken: string[] = [];
  let used = 0;
  for (const unit of sentences) {
    const length = [...unit].length;
    if (used + length > maxChars) break;
    taken.push(unit);
    used += length;
  }
  return { text: taken.join('').replace(/\s+/gu, ' ').trimEnd(), truncated: true };
}

export function dedupeByKey<T>(items: Iterable<T>, keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function dedupeWitnesses<T extends { readonly id: string; readonly rev: number; readonly epoch?: string }>(
  items: Iterable<T>,
  includeEpoch = false,
): T[] {
  const byKey = new Map<string, T>();
  for (const ref of items) {
    const key = includeEpoch ? `${ref.id}:${ref.rev}:${ref.epoch ?? ''}` : `${ref.id}:${ref.rev}`;
    byKey.set(key, ref);
  }
  return [...byKey.values()];
}
