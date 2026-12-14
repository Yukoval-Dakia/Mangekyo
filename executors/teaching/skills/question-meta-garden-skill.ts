import { teachingSkillBody } from '../skill-content.ts';
import type { QuestionMetaStickyFieldKeyWire } from '@mangekyo/kernel';
import { cleanText, isRecord, stringList } from '@mangekyo/executor-agent-platform';
import {
  AuthoringError, runAuthoringSkill, type AuthoringUsage, type BackgroundSkill, type BackgroundSkillOptions,
} from '../authoring-shared.ts';
import { sanitizeContrast } from './question-author-skill.ts';

export type QuestionMetaStickyFieldKey = QuestionMetaStickyFieldKeyWire;
export type QuestionMetaGardenGap = 'missing_target_skill' | 'missing_discriminator' | 'missing_hint_ladder' | 'missing_time_calibration';
export type QuestionMetaGardenInput = {
  readonly questionId: string;
  readonly title?: string;
  readonly prompt: string;
  readonly answer?: string | null;
  readonly explanation?: string | null;
  readonly conceptIds?: readonly string[];
  readonly conceptTitles?: readonly string[];
  readonly recentMistakes?: readonly { readonly errorStage?: string | null; readonly summary: string }[];
  readonly gaps?: readonly QuestionMetaGardenGap[];
  readonly lockedStickyFields?: readonly (QuestionMetaStickyFieldKeyWire | (string & {}))[];
  readonly sourceRef?: string;
  readonly allowedSourceRefs?: readonly string[];
};
export type QuestionMetaGardenContrast = { readonly change: string; readonly before: string; readonly after: readonly [string, string] };
export type QuestionMetaGardenTag = {
  readonly kind: 'target_skill' | 'prerequisite' | 'optional_method' | 'discriminator';
  readonly term: string;
  readonly scope: string;
  readonly source_ref: string;
  readonly version?: string;
  readonly contrast?: QuestionMetaGardenContrast;
};
export type QuestionMetaGardenHintLadder = {
  readonly l1: string;
  readonly l2: string;
  readonly l3: string;
  readonly worked_example?: string;
  readonly source_ref: string;
};
export type QuestionMetaGardenSolution = {
  readonly method: string;
  readonly explanation: string;
  readonly steps?: readonly string[];
  readonly hints?: readonly string[];
  readonly discriminator?: string;
  readonly source_ref: string;
};
export type QuestionMetaGardenDraft = {
  readonly questionId: string;
  readonly tags: readonly QuestionMetaGardenTag[];
  readonly hint_ladder?: QuestionMetaGardenHintLadder;
  readonly solutions: readonly QuestionMetaGardenSolution[];
  readonly estimatedMinutes?: number;
  readonly rationale: string;
};
export type QuestionMetaGardenOptions = BackgroundSkillOptions;
export type QuestionMetaGardenResult = { readonly draft: QuestionMetaGardenDraft; readonly usage: AuthoringUsage };

const tagKinds = ['target_skill', 'prerequisite', 'optional_method', 'discriminator'] as const;
const tagVersionPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const hasLineBreak = (v: string) => /[\r\n\u2028\u2029]/u.test(v);
const normName = (name: string) => name.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
const tagKey = (tag: { kind: string; term: string; scope: string }) => JSON.stringify([tag.kind, normName(tag.term), tag.scope]);
const solKey = (s: { method: string }) => normName(s.method);

const sysPrompt = teachingSkillBody('question-meta-garden-skill');

function makeSourceGuard(input: QuestionMetaGardenInput) {
  const fallback = input.sourceRef?.trim() || `question:${input.questionId}`;
  const allowed = new Set([...(input.allowedSourceRefs ?? []).map(r => r.trim()).filter(Boolean), fallback]);
  return (ref: string) => {
    const c = ref.trim();
    return !c ? fallback : allowed.has(c) || /^\{"v":\d+/u.test(c) ? c : fallback;
  };
}

function sanitizeTags(
  raw: unknown,
  guard: (r: string) => string,
  defaultScope: string,
  locked: ReadonlySet<string>,
): QuestionMetaGardenTag[] {
  if (!Array.isArray(raw) || locked.has('tags')) return [];
  const tags: QuestionMetaGardenTag[] = [],
    seen = new Set<string>();
  for (const e of raw) {
    if (!isRecord(e) || tags.length >= 16) continue;
    const kind =
      typeof e.kind === 'string' && (tagKinds as readonly string[]).includes(e.kind) ? (e.kind as (typeof tagKinds)[number]) : null;
    if (!kind || locked.has(kind)) continue;
    const term = cleanText(e.term, 64) || cleanText(e.label, 64);
    const dedup = term ? JSON.stringify([kind, term.toLocaleLowerCase()]) : '';
    if (!term || seen.has(dedup)) continue;
    const scope = kind === 'discriminator' ? cleanText(e.scope, 240) : cleanText(e.scope, 240) || cleanText(e.detail, 240) || defaultScope;
    const contrast = kind === 'discriminator' ? sanitizeContrast(isRecord(e.contrast) ? e.contrast : e) : undefined;
    if (!scope || (kind === 'discriminator' && !contrast) || locked.has(`tag:${tagKey({ kind, term, scope })}`)) continue;
    const version = typeof e.version === 'string' && tagVersionPattern.test(e.version.trim()) ? e.version.trim() : undefined;
    seen.add(dedup);
    tags.push({
      kind,
      term,
      scope,
      source_ref: guard(cleanText(e.source_ref, 4096)),
      ...(version ? { version } : {}),
      ...(contrast ? { contrast } : {}),
    });
  }
  return tags;
}

function sanitizeGardenDraft(raw: Record<string, unknown>, input: QuestionMetaGardenInput): QuestionMetaGardenDraft | null {
  const locked = new Set((input.lockedStickyFields ?? []).map(f => f.trim()).filter(Boolean)),
    guard = makeSourceGuard(input);
  const tags = sanitizeTags(
    raw.tags,
    guard,
    cleanText(input.conceptTitles?.[0], 240) || cleanText(input.title, 240) || '本题适用范围',
    locked,
  );
  let hint_ladder: QuestionMetaGardenHintLadder | undefined;
  if (!locked.has('hint_ladder') && isRecord(raw.hint_ladder)) {
    const l1 = cleanText(raw.hint_ladder.l1, 25),
      l2 = cleanText(raw.hint_ladder.l2, 1600),
      l3 = cleanText(raw.hint_ladder.l3, 4000);
    if (l1 && l2 && l3 && !hasLineBreak(l1)) {
      const worked = raw.hint_ladder.worked_example === undefined ? undefined : cleanText(raw.hint_ladder.worked_example, 1600);
      hint_ladder = {
        l1,
        l2,
        l3,
        ...(worked ? { worked_example: worked } : {}),
        source_ref: guard(cleanText(raw.hint_ladder.source_ref, 4096)),
      };
    }
  }
  const solutions: QuestionMetaGardenSolution[] = [],
    seenSols = new Set<string>();
  if (!locked.has('solutions') && Array.isArray(raw.solutions)) {
    for (const e of raw.solutions) {
      if (!isRecord(e) || solutions.length >= 8) continue;
      const method = cleanText(e.method, 160),
        explanation = cleanText(e.explanation, 4000);
      if (!method || !explanation || seenSols.has(method.toLocaleLowerCase()) || locked.has(`solution:${solKey({ method })}`)) continue;
      seenSols.add(method.toLocaleLowerCase());
      const steps = stringList(e.steps, 16, 1600),
        hints = stringList(e.hints, 3, 1600),
        discriminator = cleanText(e.discriminator, 4000);
      solutions.push({
        method,
        explanation,
        ...(steps.length ? { steps } : {}),
        ...(hints.length ? { hints } : {}),
        ...(discriminator ? { discriminator } : {}),
        source_ref: guard(cleanText(e.source_ref, 4096)),
      });
    }
  }
  const estimatedMinutes =
    !locked.has('estimatedMinutes') &&
    !locked.has('time_calibration') &&
    typeof raw.estimatedMinutes === 'number' &&
    Number.isFinite(raw.estimatedMinutes) &&
    raw.estimatedMinutes > 0 &&
    raw.estimatedMinutes <= 240
      ? Math.round(raw.estimatedMinutes * 10) / 10
      : undefined;
  if (!tags.length && !hint_ladder && !solutions.length && estimatedMinutes === undefined) return null;
  return {
    questionId: input.questionId,
    tags,
    ...(hint_ladder ? { hint_ladder } : {}),
    solutions,
    ...(estimatedMinutes !== undefined ? { estimatedMinutes } : {}),
    rationale: cleanText(raw.rationale, 800) || '根据题干、答案与近期错因补齐活外衣元信息。',
  };
}

export const QuestionMetaGardenSkill: BackgroundSkill<QuestionMetaGardenInput, QuestionMetaGardenDraft> = {
  id: 'question-meta-garden',
  mode: 'background',
  recipe: 'question-meta-garden-skill',
  autoRepairRounds: 0,
  buildPrompt: input => [
    { role: 'system', content: sysPrompt },
    { role: 'user', content: `请为下列既有题目补齐活外衣元信息。输入：\n${JSON.stringify(input)}` },
  ],
  parse(extracted, _raw, input) {
    const draft = sanitizeGardenDraft(extracted, input);
    if (!draft) throw new AuthoringError('model_failed', '还没能整理出这道题的相关信息。');
    return draft;
  },
};

export async function gardenQuestionMetadataWithModel(
  input: QuestionMetaGardenInput,
  options: QuestionMetaGardenOptions = {},
): Promise<QuestionMetaGardenResult> {
  if (!input.questionId?.trim()) throw new AuthoringError('invalid_input', '题目园艺需要非空 questionId。');
  if (!input.prompt?.trim()) throw new AuthoringError('invalid_input', '题目园艺需要非空题干。');
  const { output: draft, usage } = await runAuthoringSkill(QuestionMetaGardenSkill, input, options);
  return { draft, usage };
}
