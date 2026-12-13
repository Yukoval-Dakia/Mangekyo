import { splitMkxSegments } from './parser.ts';

function summary(value?: string): string | undefined {
  const text = value?.trim();
  if (!text || /[<>{}`]|\[\[artifact:/i.test(text)) return;
  return text;
}

export function stripMkxToFallback(markdown: string): string {
  return splitMkxSegments(markdown, { streaming: true }).map(segment => {
    if (segment.kind === 'text') return segment.text;
    return summary(segment.fallback) ?? summary(segment.title) ?? '（互动图解）';
  }).join('');
}
