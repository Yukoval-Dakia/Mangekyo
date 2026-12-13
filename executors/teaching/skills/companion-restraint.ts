import { isRecord } from '@mangekyo/kernel';
import { pendingCompanionReceipt } from '../companion-receipts.ts';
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
const probeHeader = /^\s*\[\[\s*probe\s*:\s*(confirmed|stuck)\s*\]\]/iu;
// Only the header carries a result. Remove unknown, repeated and unfinished tags from the body too.
const probeMarker = /\[\[\s*(?:probe\b[^\[\]]*\]{0,2}|(?:p|pr|pro|prob)$)/giu;
const pendingMarker = /\[(?:\[\s*(?:p|pr|pro|prob|probe\b[^\[\]]*\]?)?)?$/iu;

function probeBody(text: string) {
  return stripPraise(text.replace(probeMarker, '').trim());
}

export function counterfactualReply(text: string) {
  const question = firstSentenceOutsideMath(probeBody(text));
  if (!/[？?]$/u.test(question) || !/[^？?\s]/u.test(question) || visiblePrefix(question, 50) !== question) return fallbackProbe;
  if (privateTerms.test(question) || /完全掌握|太棒|必须|请完成|打分|评分|自评|道题|测验|[🎉👏]/u.test(question)) return fallbackProbe;
  const lower = question.toLowerCase();
  const hype = praise.some(phrase => phrase === '加油' ? /加油[，,！!？?]/u.test(question) : lower.includes(phrase));
  return hype ? fallbackProbe : question;
}

export function evaluateProbeReply(text: string) {
  const outcome = probeHeader.exec(text)?.[1]?.toLowerCase();
  const clean = probeBody(text);
  if (!clean || privateTerms.test(clean)) return { message: '我们可以先把刚才的条件和结论放在一起看。' };
  if (outcome === 'confirmed') {
    const raw = firstSentenceOutsideMath(clean).replace(/[。！？!?.\n]+$/u, '');
    if (raw && visiblePrefix(raw, 49) === raw) return { message: raw + '。', outcome: 'confirmed' as const };
    return { message: '对，这一步成立。', outcome: 'confirmed' as const };
  }
  if (outcome === 'stuck') return {
    message: restrainReply(clean, { hintRung: 1, maxSentences: 2, maxChars: 80 }), outcome: 'stuck' as const,
  };
  return { message: clean };
}

type ProbeTurn = 'ask' | 'evaluate' | 'stuck';
type RunEffect = TeachingDependencies['runEffect'];

function settleReply(text: string, budget?: RestraintBudget, probe?: ProbeTurn) {
  if (probe === 'evaluate') return evaluateProbeReply(text);
  if (probe === 'ask') return { message: counterfactualReply(text) };
  const clean = text.replace(probeMarker, '');
  if (probe === 'stuck') return {
    message: restrainReply(privateTerms.test(clean) ? '先看哪个条件变了。' : clean.trim(), budget), outcome: 'stuck' as const,
  };
  return { message: restrainReply(clean, budget) };
}

// Hold probes and first hints until validation. Other turns stream except for a possible praise opening or tag.
export function guardCompanionStream(
  sink: Pick<TeachingDependencies, 'onProgress' | 'onTextDelta'>,
  budget?: RestraintBudget,
  probe?: ProbeTurn,
) {
  const hold = Boolean(probe) || budget?.hintRung === 1;
  let pending = '';
  let released = 0;
  let recorded: ReturnType<typeof settleReply> | undefined;
  function preview(text: string) {
    text = stripPraise(text.replace(probeMarker, ''));
    const start = text.replace(/^[\s*#🎉👏✨]+/u, '');
    return start.length <= longestPraise && praise.some(phrase => phrase.startsWith(start.toLowerCase())) ? '' : text;
  }
  return {
    // The effect ledger persists model output before finish runs. Keep the decision separate
    // from visible text so a replay needs neither a new model call nor the original header.
    guardEffect(runEffect: RunEffect): RunEffect {
      return async (step, invoke) => {
        if (step.provider.startsWith('turn:') || step.provider.startsWith('tool:')) return runEffect(step, invoke);
        const raw = await runEffect(step, async (id, dispatch) => {
          const value = await invoke(id, dispatch);
          if (!probe && !/\[\[\s*probe/iu.test(value)) return value;
          const reply: unknown = JSON.parse(value);
          if (!isRecord(reply) || typeof reply.content !== 'string' || !reply.content || reply.toolCalls) return value;
          const { message, outcome } = reply.truncated
            ? { message: reply.content.replace(probeMarker, '') } : settleReply(reply.content, budget, probe);
          // Provider-native blocks can duplicate the raw text and are only needed for tool calls.
          const { providerTurn: _turn, reasoningContent: _reasoning, ...rest } = reply;
          return JSON.stringify({ ...rest, content: message, epistemicOutcome: outcome });
        });
        if (probe) {
          const reply: unknown = JSON.parse(raw);
          const outcome = isRecord(reply) ? reply.epistemicOutcome : undefined;
          recorded = isRecord(reply) && typeof reply.content === 'string' && (outcome === 'confirmed' || outcome === 'stuck')
            ? { message: reply.content, outcome } : undefined;
        }
        return raw;
      };
    },
    async onProgress(progress: TeachingProgress) {
      if (progress.phase !== 'replying') return sink.onProgress?.(progress);
      const message = !hold && preview(progress.message.replace(pendingMarker, ''));
      if (message && !pendingCompanionReceipt(message)) await sink.onProgress?.({ phase: 'replying', message });
    },
    async onTextDelta(delta: string) {
      if (hold || !sink.onTextDelta) return;
      pending += delta;
      const tail = pending.match(pendingMarker)?.[0] ?? '';
      const ready = pending.slice(0, pending.length - tail.length);
      const visible = released ? ready.replace(probeMarker, '') : preview(ready);
      if (pendingCompanionReceipt(visible)) return;
      if (visible || released) pending = tail;
      if (!visible) return;
      released += visible.length;
      await sink.onTextDelta(visible);
    },
    async finish(text: string) {
      const { message, outcome } = recorded?.message === text ? recorded : settleReply(text, budget, probe);
      if (hold) await sink.onProgress?.({ phase: 'replying', message });
      if ((hold || pending) && message.length > released) await sink.onTextDelta?.(message.slice(released));
      return { message, outcome };
    },
  };
}
