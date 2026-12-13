import { readMkxFallback, scanMkxFences } from './parser.ts';

/** Replace mkx fences, including incomplete ones, with their plain-language summaries. */
export function stripMkxToFallback(markdown: string): string {
  const output: string[] = [];
  let cursor = 0;
  for (const fence of scanMkxFences(markdown, true)) {
    output.push(markdown.slice(cursor, fence.start));
    const fallback = readMkxFallback(fence);
    if (fallback) output.push(fallback);
    if (fence.end < markdown.length) output.push(markdown.slice(fence.end - 2, fence.end) === '\r\n' ? '\r\n' : '\n');
    cursor = fence.end;
  }
  output.push(markdown.slice(cursor));
  return output.join('');
}
