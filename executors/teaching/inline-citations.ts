const exactUlidRegex = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const ulidTokenRegex = /(?<![0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/g;
const citeTagRegex = /\[\[\s*cite\s*:([^\]]*)\]\]/gi;
const incompleteCiteSuffix = /\[(?:\[(?:\s*(?:c(?:i(?:t(?:e(?:\s*(?::[^\]\r\n]{0,64}\]?)?)?)?)?)?)?)?)?$/i;
const closingPunctuationOrLineBreak = /^[\r\n，。！？；：、,.!?;:）)》】\]」』]/;

export function collectAllowedCitationIds(source: string | undefined, target: Set<string>): void {
  if (!source) return;
  for (const match of source.matchAll(ulidTokenRegex)) target.add(match[0]);
}

export const stripIncompleteCiteSuffix = (text: string): string =>
  text.includes('[') ? text.replace(incompleteCiteSuffix, '') : text;

function appendAfterStrippedCite(out: string, chunk: string): string {
  if (!chunk) return out.replace(/[ \t]+$/, '');
  const trimmed = chunk.replace(/^[ \t]+/, '');
  if (!trimmed || closingPunctuationOrLineBreak.test(trimmed)) return out.replace(/[ \t]+$/, '') + trimmed;
  if (!out || out.endsWith('\n') || out.endsWith('\r') || (/[ \t]$/.test(out) && /^[ \t]/.test(chunk))) return out + trimmed;
  return out + chunk;
}

export function sanitizeInlineCitations(text: string, allowedIds: ReadonlySet<string>): string {
  if (!text.includes('[[')) return text;
  let out = '', cursor = 0, justStripped = false, matchedAny = false;
  for (const match of text.matchAll(citeTagRegex)) {
    matchedAny = true;
    const index = match.index ?? 0, between = text.slice(cursor, index), id = (match[1] ?? '').trim();
    if (exactUlidRegex.test(id) && allowedIds.has(id)) {
      out = (justStripped ? appendAfterStrippedCite(out, between) : out + between) + `[[cite:${id}]]`;
      justStripped = false;
    } else {
      if (!justStripped) out += between;
      else if (!/^[ \t]*$/.test(between)) out = appendAfterStrippedCite(out, between);
      justStripped = true;
    }
    cursor = index + match[0].length;
  }
  if (!matchedAny) return text;
  const tail = text.slice(cursor);
  return justStripped ? appendAfterStrippedCite(out, tail) : out + tail;
}
