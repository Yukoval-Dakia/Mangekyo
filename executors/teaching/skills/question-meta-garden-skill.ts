import type { QuestionMetaStickyFieldKeyWire } from '@mangekyo/kernel';
import { cleanText, isRecord, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import {
  AuthoringError, mapTeachingErrorToAuthoringError, runBackgroundSkill,
  type AuthoringUsage, type BackgroundLlmProvider, type BackgroundLlmTransport,
} from '../authoring-shared.ts';

export type QuestionMetaStickyFieldKey = QuestionMetaStickyFieldKeyWire;
export type QuestionMetaGardenGap = 'missing_target_skill' | 'missing_discriminator' | 'missing_hint_ladder' | 'missing_time_calibration';
export type QuestionMetaGardenInput = {
  readonly questionId: string; readonly title?: string; readonly prompt: string; readonly answer?: string | null;
  readonly explanation?: string | null; readonly conceptIds?: readonly string[]; readonly conceptTitles?: readonly string[];
  readonly recentMistakes?: readonly { readonly errorStage?: string | null; readonly summary: string }[];
  readonly gaps?: readonly QuestionMetaGardenGap[];
  readonly lockedStickyFields?: readonly (QuestionMetaStickyFieldKeyWire | (string & {}))[];
  readonly sourceRef?: string; readonly allowedSourceRefs?: readonly string[];
};
export type QuestionMetaGardenContrast = { readonly change: string; readonly before: string; readonly after: readonly [string, string] };
export type QuestionMetaGardenTag = { readonly kind: 'target_skill' | 'prerequisite' | 'optional_method' | 'discriminator'; readonly term: string; readonly scope: string; readonly source_ref: string; readonly version?: string; readonly contrast?: QuestionMetaGardenContrast };
export type QuestionMetaGardenHintLadder = { readonly l1: string; readonly l2: string; readonly l3: string; readonly worked_example?: string; readonly source_ref: string };
export type QuestionMetaGardenSolution = { readonly method: string; readonly explanation: string; readonly steps?: readonly string[]; readonly hints?: readonly string[]; readonly discriminator?: string; readonly source_ref: string };
export type QuestionMetaGardenDraft = { readonly questionId: string; readonly tags: readonly QuestionMetaGardenTag[]; readonly hint_ladder?: QuestionMetaGardenHintLadder; readonly solutions: readonly QuestionMetaGardenSolution[]; readonly estimatedMinutes?: number; readonly rationale: string };
export type QuestionMetaGardenOptions = { readonly provider?: BackgroundLlmProvider | null; readonly requestId?: string; readonly maxTokens?: number; readonly timeoutMs?: number; readonly transport?: BackgroundLlmTransport; readonly signal?: AbortSignal };
export type QuestionMetaGardenResult = { readonly draft: QuestionMetaGardenDraft; readonly usage: AuthoringUsage };

const tagKinds = ['target_skill', 'prerequisite', 'optional_method', 'discriminator'] as const;
const tagVersionPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const hasLineBreak = (v: string) => /[\r\n\u2028\u2029]/u.test(v);
const normName = (name: string) => name.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
const tagKey = (tag: { kind: string; term: string; scope: string }) => JSON.stringify([tag.kind, normName(tag.term), tag.scope]);
const solKey = (s: { method: string }) => normName(s.method);

const sysPrompt = [
  '你是学习者题库的活外衣园艺师：只为既有题目补齐语义标签、三阶提示、等价解法与时间校准建议；绝不修改题干、答案或用户手工确认的字段，绝不编造来源。',
  '严格依据给出的题干、答案、概念与近期错因产出原创教研内容；若证据不足，相应字段宁可省略也不得硬编。',
  '语义标签最多四类：target_skill（本题考查目标）、prerequisite（先修）、optional_method（可选解法）、discriminator（最小条件辨别）。每条标签必须包含 kind、term（<=64字）、scope（<=240字）、source_ref；仅 discriminator 带 contrast:{change,before,after:[string,string]}，且 after[0] 与 after[1] 绝不能相同。',
  'hint_ladder：l1 只给方向、单行且不超过 25 字；l2 给关键第一步（<=1600 字）；l3 给完整思路与参考解（<=4000 字）；worked_example 可选、只给局部示范（<=1600 字）。',
  'solutions 最多 8 条：method<=160 字，explanation<=4000 字，steps 最多 16 步、hints 最多 3 条，均可省略；不要重复已有解法。',
  'estimatedMinutes 仅在证据足以校准时间时给出正数分钟估计；rationale 用一句中文说明本次补齐了哪些缺口。',
  '仅输出 JSON：{"tags":[{"kind":"target_skill"|"prerequisite"|"optional_method"|"discriminator","term":string,"scope":string,"source_ref":string,"contrast":{"change":string,"before":string,"after":[string,string]}}],"hint_ladder":{"l1":string,"l2":string,"l3":string,"worked_example":string,"source_ref":string},"solutions":[{"method":string,"explanation":string,"steps":[string],"hints":[string],"discriminator":string,"source_ref":string}],"estimatedMinutes":number,"rationale":string}。省略不适用的键；除 rationale 外全部字段均可为空对象或空数组。',
].join('\n');

function makeSourceGuard(input: QuestionMetaGardenInput) {
  const fallback = input.sourceRef?.trim() || `question:${input.questionId}`;
  const allowed = new Set([...(input.allowedSourceRefs ?? []).map(r => r.trim()).filter(Boolean), fallback]);
  return (ref: string) => { const c = ref.trim(); return !c ? fallback : allowed.has(c) || /^\{"v":\d+/u.test(c) ? c : fallback; };
}

function sanitizeTags(raw: unknown, guard: (r: string) => string, defaultScope: string, locked: ReadonlySet<string>): QuestionMetaGardenTag[] {
  if (!Array.isArray(raw)) return [];
  const tags: QuestionMetaGardenTag[] = [], seen = new Set<string>();
  for (const e of raw) {
    if (!isRecord(e) || tags.length >= 16) continue;
    const kind = typeof e.kind === 'string' && (tagKinds as readonly string[]).includes(e.kind) ? e.kind as (typeof tagKinds)[number] : null;
    if (!kind || locked.has(kind) || locked.has('tags')) continue;
    const term = cleanText(e.term, 64) || cleanText(e.label, 64);
    if (!term || seen.has(JSON.stringify([kind, term.toLocaleLowerCase()]))) continue;
    const ref = guard(cleanText(e.source_ref, 4096));
    const version = typeof e.version === 'string' && tagVersionPattern.test(e.version.trim()) ? e.version.trim() : undefined;
    if (kind === 'discriminator') {
      const scope = cleanText(e.scope, 240), src = isRecord(e.contrast) ? e.contrast : e;
      const change = cleanText(src.change, 500), before = cleanText(src.before, 500);
      if (!scope || !change || !before || !Array.isArray(src.after) || src.after.length !== 2) continue;
      const after0 = cleanText(src.after[0], 500), after1 = cleanText(src.after[1], 500);
      if (!after0 || !after1 || after0 === after1 || locked.has(`tag:${tagKey({ kind, term, scope })}`)) continue;
      seen.add(JSON.stringify([kind, term.toLocaleLowerCase()]));
      tags.push({ kind, term, scope, source_ref: ref, ...(version ? { version } : {}), contrast: { change, before, after: [after0, after1] } });
      continue;
    }
    const scope = cleanText(e.scope, 240) || cleanText(e.detail, 240) || defaultScope;
    if (!scope || locked.has(`tag:${tagKey({ kind, term, scope })}`)) continue;
    seen.add(JSON.stringify([kind, term.toLocaleLowerCase()]));
    tags.push({ kind, term, scope, source_ref: ref, ...(version ? { version } : {}) });
  }
  return tags;
}

function sanitizeGardenDraft(raw: Record<string, unknown>, input: QuestionMetaGardenInput): QuestionMetaGardenDraft | null {
  const locked = new Set((input.lockedStickyFields ?? []).map(f => f.trim()).filter(Boolean));
  const guard = makeSourceGuard(input);
  const defaultScope = cleanText(input.conceptTitles?.[0], 240) || cleanText(input.title, 240) || '本题适用范围';
  const tags = sanitizeTags(raw.tags, guard, defaultScope, locked);
  let hint_ladder: QuestionMetaGardenHintLadder | undefined;
  if (!locked.has('hint_ladder') && isRecord(raw.hint_ladder)) {
    const l1 = cleanText(raw.hint_ladder.l1, 25), l2 = cleanText(raw.hint_ladder.l2, 1600), l3 = cleanText(raw.hint_ladder.l3, 4000);
    if (l1 && l2 && l3 && !hasLineBreak(l1)) {
      const worked = raw.hint_ladder.worked_example === undefined ? undefined : cleanText(raw.hint_ladder.worked_example, 1600);
      hint_ladder = { l1, l2, l3, ...(worked ? { worked_example: worked } : {}), source_ref: guard(cleanText(raw.hint_ladder.source_ref, 4096)) };
    }
  }
  const solutions: QuestionMetaGardenSolution[] = [], seenSols = new Set<string>();
  if (!locked.has('solutions') && Array.isArray(raw.solutions)) {
    for (const e of raw.solutions) {
      if (!isRecord(e) || solutions.length >= 8) continue;
      const method = cleanText(e.method, 160), explanation = cleanText(e.explanation, 4000);
      if (!method || !explanation || seenSols.has(method.toLocaleLowerCase()) || locked.has(`solution:${solKey({ method })}`)) continue;
      seenSols.add(method.toLocaleLowerCase());
      const steps = Array.isArray(e.steps) ? e.steps.map(s => cleanText(s, 1600)).filter(Boolean).slice(0, 16) : [];
      const hints = Array.isArray(e.hints) ? e.hints.map(h => cleanText(h, 1600)).filter(Boolean).slice(0, 3) : [];
      const discriminator = cleanText(e.discriminator, 4000);
      solutions.push({ method, explanation, ...(steps.length ? { steps } : {}), ...(hints.length ? { hints } : {}), ...(discriminator ? { discriminator } : {}), source_ref: guard(cleanText(e.source_ref, 4096)) });
    }
  }
  const estimatedMinutes = !locked.has('estimatedMinutes') && !locked.has('time_calibration') && typeof raw.estimatedMinutes === 'number' && Number.isFinite(raw.estimatedMinutes) && raw.estimatedMinutes > 0 && raw.estimatedMinutes <= 240
    ? Math.round(raw.estimatedMinutes * 10) / 10 : undefined;
  if (!tags.length && !hint_ladder && !solutions.length && estimatedMinutes === undefined) return null;
  return {
    questionId: input.questionId, tags, ...(hint_ladder ? { hint_ladder } : {}), solutions,
    ...(estimatedMinutes !== undefined ? { estimatedMinutes } : {}),
    rationale: cleanText(raw.rationale, 800) || '根据题干、答案与近期错因补齐活外衣元信息。',
  };
}

export const QuestionMetaGardenSkill: StructuredSkillSpec<QuestionMetaGardenInput, QuestionMetaGardenDraft> = {
  id: 'question-meta-garden',
  mode: 'background',
  autoRepairRounds: 0,
  buildPrompt: input => [{ role: 'system', content: sysPrompt }, { role: 'user', content: `请为下列既有题目补齐活外衣元信息。输入：\n${JSON.stringify(input)}` }],
  parse(extracted, _raw, input) {
    const draft = sanitizeGardenDraft(extracted, input);
    if (!draft) throw new AuthoringError('model_failed', '模型园艺回复未产出任何有效元信息。');
    return draft;
  },
};

export async function gardenQuestionMetadataWithModel(input: QuestionMetaGardenInput, options: QuestionMetaGardenOptions = {}): Promise<QuestionMetaGardenResult> {
  if (!input.questionId?.trim()) throw new AuthoringError('invalid_input', '题目园艺需要非空 questionId。');
  if (!input.prompt?.trim()) throw new AuthoringError('invalid_input', '题目园艺需要非空题干。');
  try {
    const { output, usage } = await runBackgroundSkill(QuestionMetaGardenSkill, input, options);
    return { draft: output, usage };
  } catch (error) {
    throw mapTeachingErrorToAuthoringError(error);
  }
}
