export const EXACT_ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const ULID_TOKEN_PATTERN = /(?<![0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/g;
export const INLINE_CITE_ID_PATTERN = /\[\[\s*cite\s*:([0-9A-HJKMNP-TV-Z]{26})\s*\]\]/gi;
export const INLINE_CITE_TAG_PATTERN = /\[\[\s*cite\s*:([^\]]*)\]\]/gi;
export const EMPTY_FOOTNOTE_PATTERN = /\[\^\s*\]/g;
export const INCOMPLETE_CITE_SUFFIX_PATTERN =
  /\[(?:\[(?:\s*(?:c(?:i(?:t(?:e(?:\s*(?::[^\]\r\n]{0,64}\]?)?)?)?)?)?)?)?)?$/i;
export const CODE_SPAN_SPLIT_PATTERN = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g;

const CLOSING_PUNCTUATION_OR_LINE_BREAK = /^[\r\n，。！？；：、,.!?;:）)》】\]」』]/;

export function collectAllowedCitationIds(source: string | undefined, target: Set<string>): void {
  if (!source) return;
  for (const match of source.matchAll(ULID_TOKEN_PATTERN)) {
    target.add(match[0]);
  }
}

export function stripIncompleteCiteSuffix(text: string): string {
  return text.includes('[') ? text.replace(INCOMPLETE_CITE_SUFFIX_PATTERN, '') : text;
}

function appendAfterStrippedCite(out: string, chunk: string): string {
  if (!chunk) return out.replace(/[ \t]+$/, '');
  const trimmed = chunk.replace(/^[ \t]+/, '');
  if (!trimmed || CLOSING_PUNCTUATION_OR_LINE_BREAK.test(trimmed)) {
    return out.replace(/[ \t]+$/, '') + trimmed;
  }
  if (!out || out.endsWith('\n') || out.endsWith('\r') || (/[ \t]$/.test(out) && /^[ \t]/.test(chunk))) {
    return out + trimmed;
  }
  return out + chunk;
}

export function sanitizeInlineCitations(text: string, allowedIds: ReadonlySet<string>): string {
  const cleaned = text.includes('[^') ? text.replace(EMPTY_FOOTNOTE_PATTERN, '') : text;
  if (!cleaned.includes('[[')) return cleaned;
  let out = '';
  let cursor = 0;
  let justStripped = false;
  let matchedAny = false;
  for (const match of cleaned.matchAll(INLINE_CITE_TAG_PATTERN)) {
    matchedAny = true;
    const index = match.index ?? 0;
    const between = cleaned.slice(cursor, index);
    const id = (match[1] ?? '').trim();
    if (EXACT_ULID_PATTERN.test(id) && allowedIds.has(id)) {
      out = (justStripped ? appendAfterStrippedCite(out, between) : out + between) + `[[cite:${id}]]`;
      justStripped = false;
    } else {
      if (!justStripped) {
        out += between;
      } else if (!/^[ \t]*$/.test(between)) {
        out = appendAfterStrippedCite(out, between);
      }
      justStripped = true;
    }
    cursor = index + match[0].length;
  }
  if (!matchedAny) return cleaned;
  const tail = cleaned.slice(cursor);
  return justStripped ? appendAfterStrippedCite(out, tail) : out + tail;
}

export function mapOutsideCodeSpans(text: string, transform: (part: string, last: boolean) => string): string {
  if (!text.includes('[')) return text;
  return text
    .split(CODE_SPAN_SPLIT_PATTERN)
    .map((part, index, parts) => (index % 2 ? part : transform(part, index === parts.length - 1)))
    .join('');
}

export function extractCitedIds(text: string): string[] {
  if (!text.includes('[[')) return [];
  const ids: string[] = [];
  const segments = text.split(CODE_SPAN_SPLIT_PATTERN);
  for (let i = 0; i < segments.length; i += 2) {
    const segment = segments[i];
    if (!segment) continue;
    for (const match of segment.matchAll(INLINE_CITE_ID_PATTERN)) {
      const id = match[1];
      if (id) ids.push(id);
    }
  }
  return ids;
}

export function stripPendingCiteTail(text: string): string {
  return mapOutsideCodeSpans(text, (part, last) => last ? stripIncompleteCiteSuffix(part) : part);
}

export function stripCitationsText(text: string): string {
  return mapOutsideCodeSpans(text, (part, last) =>
    (last ? stripIncompleteCiteSuffix(part) : part)
      .replace(INLINE_CITE_TAG_PATTERN, '')
      .replace(EMPTY_FOOTNOTE_PATTERN, ''),
  );
}

export function transformCitationsToMarkdown(
  text: string,
  citations?: ReadonlyMap<string, { readonly index: number }>,
): string {
  return mapOutsideCodeSpans(text, (part, last) =>
    (last ? stripIncompleteCiteSuffix(part) : part)
      .replace(EMPTY_FOOTNOTE_PATTERN, '')
      .replace(INLINE_CITE_TAG_PATTERN, (_whole, rawId: string) => {
        const id = rawId.trim();
        const entry = citations?.get(id);
        return entry ? `[${entry.index}](#mk-cite-${id})` : '';
      }),
  );
}
