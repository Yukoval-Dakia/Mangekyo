import type { TeachingDependencies, TeachingProgress } from '../index.ts';
import type { RestraintBudget } from '../teaching-skills.ts';
import { INLINE_CITE_ID_PATTERN } from '@mangekyo/presentation-runtime/inline-citations';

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

function sentenceEndsOutsideMath(full: string, slice = full) {
  const ranges = [...full.matchAll(mathSpan)].map(m => [m.index, m.index + m[0].length] as const);
  return [...slice.matchAll(sentenceEnd)].filter(m => !ranges.some(([start, end]) => m.index >= start && m.index < end));
}

function firstSentenceOutsideMath(text: string) {
  const first = sentenceEndsOutsideMath(text)[0];
  return first ? text.slice(0, first.index + first[0].length).trimEnd() : text;
}

function visiblePrefix(text: string, limit: number) {
  let start = 0;
  for (const citation of text.matchAll(INLINE_CITE_ID_PATTERN)) {
    const plain = [...text.slice(start, citation.index)];
    if (plain.length > limit) return text.slice(0, start) + plain.slice(0, limit).join('');
    limit -= plain.length;
    start = citation.index + citation[0].length;
  }
  return text.slice(0, start) + [...text.slice(start)].slice(0, limit).join('');
}

/** Apply the same guard to cumulative stream text and the settled reply, including recovered effects. */
export function restrainReply(text: string, budget?: RestraintBudget): string {
  const reply = stripPraise(text);
  if (!reply.trim()) return budget?.hintRung === 3 && budget.stopGrilling
    ? '先把已知条件和目标分开，再用一个简单例子核对它们的关系。' : '你想先核对哪一步？';
  if (budget?.hintRung !== 1) return reply;
  const prefix = visiblePrefix(reply, budget.maxChars);
  const ends = sentenceEndsOutsideMath(reply, prefix);
  const last = ends[budget.maxSentences - 1] ?? (reply.length > prefix.length ? ends.at(-1) : undefined);
  if (last) return prefix.slice(0, last.index + last[0].length).trimEnd();
  return prefix.length < reply.length ? '先找出题目里和目标直接相关的一个条件。' : prefix;
}

const privateTerms = /[a-z]+_[a-z]+|overconfiden|calibrat|mastery.?illusion|epistemic|hintRung|restraintBudget|过度自信|掌握错觉|伪理解|元认知/i;
const fallbackProbe = '如果把刚才的条件反过来，那一步还成立吗？';

export function counterfactualReply(text: string) {
  const clean = stripPraise(text.trim());
  const first = firstSentenceOutsideMath(clean);
  const question = /^(?:如果|假如|假设|要是|若|把|换成|当|what if|if )[\s\S]+[？?]$/iu.test(first) ? first : undefined;
  return question && [...question].length <= 50 && !privateTerms.test(question) &&
    !/完全掌握|太棒|必须|请完成|打分|评分|自评|道题|测验|[🎉👏]/u.test(question) ? question : fallbackProbe;
}

export function evaluateProbeReply(text: string) {
  const clean = stripPraise(text.trim());
  if (!clean || privateTerms.test(clean)) return { message: '我们可以先把刚才的条件和结论放在一起看。' };
  if (/^对[，,]/u.test(clean)) {
    const raw = firstSentenceOutsideMath(clean).replace(/[。！？!?\n]+$/u, '');
    if ([...raw].length <= 50) return { message: raw + '。', outcome: 'confirmed' as const };
    return { message: '对，这一步成立。', outcome: 'confirmed' as const };
  }
  if (clean.startsWith('先看')) return {
    message: restrainReply(clean, { hintRung: 1, maxSentences: 2, maxChars: 80 }), outcome: 'stuck' as const,
  };
  return { message: clean };
}

// Buffer a possible opening across token boundaries. An unfinished first hint may exceed 80 characters,
// so release that short reply in one piece after validation. Tool and thinking events still stream.
export function guardCompanionStream(
  sink: Pick<TeachingDependencies, 'onProgress' | 'onTextDelta'>,
  budget?: RestraintBudget,
  probe?: 'ask' | 'evaluate' | 'stuck',
) {
  const hold = Boolean(probe) || budget?.hintRung === 1;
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
      const message = probe === 'ask' ? counterfactualReply(text)
        : probe === 'evaluate' ? evaluateProbeReply(text).message
        : restrainReply(probe && privateTerms.test(text) ? '先看哪个条件变了。' : text, budget);
      if (hold) await sink.onProgress?.({ phase: 'replying', message });
      if (hold || (!released && pending)) await sink.onTextDelta?.(message);
      return message;
    },
  };
}
