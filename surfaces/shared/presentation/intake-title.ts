export function markdownHeading(text: string, allowPlain = false): string | undefined {
  const first = text.trimStart().split(/[\r\n]/, 1)[0]!;
  const heading = /^(?:>[ \t]*)*#{1,6}[ \t]+(.+)$/.exec(first)?.[1];
  if (!heading && !allowPlain) return undefined;
  const title = (heading ?? first)
    .split(/#{2,}(?=\s|[\p{L}])/u, 1)[0]!
    .replace(/\$\$[^$]*\$\$|\$[^$]+\$|\$.*$|\\[(\[].*$/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#*>\x60]/g, '')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ').trim();
  return title.slice(0, heading ? 240 : 60).trimEnd().toWellFormed() || undefined;
}
