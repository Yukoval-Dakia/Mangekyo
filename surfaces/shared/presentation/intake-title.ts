export function markdownHeading(text: string): string | undefined {
  const first = text.trimStart().split(/[\r\n]/, 1)[0]!;
  const heading = /^(?:>[ \t]*)*#[ \t]+(.+)$/.exec(first)?.[1];
  return heading?.replace(/[#*>\x60]/g, '').replace(/\s+/g, ' ').trim().slice(0, 240).toWellFormed() || undefined;
}
