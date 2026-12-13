import type { TeachingDependencies, TeachingProgress } from '../index.ts';
import type { RestraintBudget } from '../teaching-skills.ts';

// Match the mastery mirror vocabulary at the executor boundary. Only remove standalone opening praise.
const praise = [
  '太棒了', '真厉害', '恭喜', '恭喜你', '加油', '绝了', '太强了', '了不起', '冲鸭', '你真棒', '超级棒', '问得非常深刻', '你真聪明',
  'awesome', 'congrats', 'congratulations', 'great job', 'amazing', 'keep it up', 'well done', 'you nailed it',
];
const longestPraise = Math.max(...praise.map(phrase => phrase.length));
const opening = new RegExp(String.raw`^[\s*#🎉👏✨]*(?:${praise.join('|')})(?:$|[*!！,，。.:：\s🎉👏✨]+)`, 'iu');
const sentenceEnd = /[。！？!?\n]+|\.(?=\s|$)/gu;
const mathSpan = /\n*\$\$[\s\S]*?\$\$\n*|\n*\\\[[\s\S]*?\\\]\n*|\$(?:\\.|[^$\\\n])+\$|\\\([\s\S]*?\\\)/gu;

function stripPraise(text: string) {
  while (opening.test(text)) text = text.replace(opening, '');
  return text;
}

/** Apply the same guard to cumulative stream text and the settled reply, including recovered effects. */
export function restrainReply(text: string, budget?: RestraintBudget): string {
  const reply = stripPraise(text);
  if (!reply.trim()) return budget?.hintRung === 3 && budget.stopGrilling
    ? '先把已知条件和目标分开，再用一个简单例子核对它们的关系。' : '你想先核对哪一步？';
  if (budget?.hintRung !== 1) return reply;
  const prefix = [...reply].slice(0, budget.maxChars).join('');
  const ranges = [...reply.matchAll(mathSpan)].map(m => [m.index, m.index + m[0].length] as const);
  const ends = [...prefix.matchAll(sentenceEnd)].filter(m => !ranges.some(([start, end]) => m.index >= start && m.index < end));
  const last = ends[budget.maxSentences - 1] ?? (reply.length > prefix.length ? ends.at(-1) : undefined);
  if (last) return prefix.slice(0, last.index + last[0].length).trimEnd();
  return prefix.length < reply.length ? '先找出题目里和目标直接相关的一个条件。' : prefix;
}

// Buffer a possible opening across token boundaries. An unfinished first hint may exceed 80 characters,
// so release that short reply in one piece after validation. Tool and thinking events still stream.
export function guardCompanionStream(
  sink: Pick<TeachingDependencies, 'onProgress' | 'onTextDelta'>,
  budget?: RestraintBudget,
) {
  const hold = budget?.hintRung === 1;
  let pending = '';
  let released = false;
  function preview(text: string) {
    text = stripPraise(text);
    const start = text.replace(/^[\s*#🎉👏✨]+/u, '');
    return start.length <= longestPraise && praise.some(phrase => phrase.startsWith(start.toLowerCase())) ? '' : text;
  }
  return {
    async onProgress(progress: TeachingProgress) {
      if (progress.phase !== 'replying') return sink.onProgress?.(progress);
      const message = !hold && preview(progress.message);
      if (message) await sink.onProgress?.({ phase: 'replying', message });
    },
    async onTextDelta(delta: string) {
      if (hold || !sink.onTextDelta) return;
      if (released) return sink.onTextDelta(delta);
      pending += delta;
      const visible = preview(pending);
      if (!visible) return;
      released = true;
      await sink.onTextDelta(visible);
    },
    async finish(text: string) {
      const message = restrainReply(text, budget);
      if (hold) await sink.onProgress?.({ phase: 'replying', message });
      if (hold || (!released && pending)) await sink.onTextDelta?.(message);
      return message;
    },
  };
}
