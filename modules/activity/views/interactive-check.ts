import { factId, isRecord, isSpoilerMarkup, type EvidenceEventV2, type FactSnapshot } from '@mangekyo/kernel';
import {
  assessmentSlots, nonEmptyText, parseAssessmentJson, strictRecord, type AnswerSlot,
} from '@mangekyo/module-content/views/assessment';
import { fitsAssessmentAnswerBudget } from '@mangekyo/module-content/views/assessment-budget';
import { choice } from '@mangekyo/module-content/views/parse';
import { forbiddenMkxAssessmentText, validateMkxAssessmentBindings, validateMkxSource } from '@mangekyo/presentation-runtime/mkx';
import { matchesFrozenValue } from '../slots/workbook/question-scoring.ts';
import { answerValue } from './assessment-values.ts';
import { isDurationMs, isStorable, isUlid } from './validation.ts';

export const interactiveCheckType = 'activity.interactiveCheck';
export const recordInteractiveCheck = 'activity.recordInteractiveCheck';
export const intents = ['probe', 'micro_check', 'discriminate', 'clarify', 'diagnose', 'teach_back', 'self_check'] as const;

function invalid(): never {
  throw new Error('请核对追问内容、知识点和作答位。');
}

function concepts(raw: unknown) {
  if (!Array.isArray(raw) || raw.length > 4 || !raw.every(isUlid) || new Set(raw).size !== raw.length) invalid();
  return raw.map(id => factId(id));
}

function answersFor(slots: readonly AnswerSlot[], raw: unknown) {
  const fields = slots.flatMap(s => s.fields.map(f => ({ ...f, slotId: s.slotId })));
  if (!Array.isArray(raw) || raw.length !== fields.length) invalid();
  const answers = fields.map(({ slotId, path, kind }) => {
    const entry = raw.find(row => row?.slotId === slotId && row.path === path);
    const { value } = strictRecord(entry, '作答', ['slotId', 'path', 'value']);
    if (!isRecord(value) || value.kind !== kind) invalid();
    return { slotId, path, value: answerValue(value, kind) };
  });
  if (!fitsAssessmentAnswerBudget(answers)) invalid();
  return answers;
}

function summary(raw: unknown) {
  const text = nonEmptyText(raw, '纯文本追问');
  if (!isStorable(text) || text.length > 1000 || forbiddenMkxAssessmentText(text) ||
      isSpoilerMarkup(text) || /<\/?\w/.test(text)) invalid();
  return text;
}

export function classroomCheckSummary(prompt: string, title: string) {
  for (const candidate of [prompt, title]) {
    try { return summary(candidate); } catch { /* A handout can contain rich text not allowed in a check summary. */ }
  }
  return '课堂随堂练习';
}

export function parseLearnerPrompt(input: unknown) {
  const row = strictRecord(input, '即时追问', ['promptMkx', 'slots', 'intent', 'conceptIds', 'fallback', 'skippable', 'check']);
  const promptMkx = nonEmptyText(row.promptMkx, '追问');
  const slots = assessmentSlots(row.slots);
  if (!slots.length || slots.length > 4 ||
      slots.some(s => s.fields.some(f => f.hostTextFallback || ['attachment', 'trace'].includes(f.kind))) ||
      new TextEncoder().encode(promptMkx).length > 8192 || !isStorable(promptMkx) || isSpoilerMarkup(promptMkx)) invalid();
  const validated = validateMkxSource(promptMkx, { mode: 'prompt', declaredSlots: slots });
  if (!validated.ok || !validateMkxAssessmentBindings(validated.doc, slots).ok) invalid();
  if (row.skippable !== undefined && typeof row.skippable !== 'boolean') invalid();
  const check = row.check === undefined ? { evaluator: 'none', criteria: undefined }
    : strictRecord(row.check, '核验', ['evaluator', 'criteria']);
  const evaluator = choice(check.evaluator, ['discrete', 'fast_pass', 'none'] as const, '核验方式');
  return {
    promptMkx, slots, fallback: summary(row.fallback), skippable: row.skippable !== false && validated.skippable !== false,
    intent: choice(row.intent, intents, '意图'), conceptIds: concepts(row.conceptIds ?? []),
    check: { evaluator, ...(evaluator !== 'none' && check.criteria !== undefined && { criteria: answersFor(slots, check.criteria) }) },
  };
}

export function evaluateResponse(prompt: ReturnType<typeof parseLearnerPrompt>, input: unknown) {
  const row = strictRecord(input, '作答', ['answers', 'skipped']);
  if (row.skipped === true && prompt.skippable && !Object.hasOwn(row, 'answers')) {
    return { response: { skipped: true }, outcome: 'skipped' } as const;
  }
  if (Object.hasOwn(row, 'skipped')) invalid();
  const answers = answersFor(prompt.slots, row.answers);
  const { criteria, evaluator } = prompt.check;
  const matched = criteria?.every((expected, i) => matchesFrozenValue(expected.value, answers[i]!.value));
  // Fast-Pass is one-sided. A non-match goes back to the original agent without a negative label.
  const outcome = matched ? 'correct' : criteria && evaluator === 'discrete' ? 'incorrect' : 'unknown';
  return { response: { answers }, outcome } as const;
}

export function interactiveCheck(input: unknown) {
  const r = strictRecord(input, '即时检查', [
    'checkId', 'turnId', 'sessionId', 'conceptIds', 'intent', 'promptSummary', 'response',
    'evidenceTier', 'outcome', 'errorStage', 'effectiveDurationMs', 'occurredAt',
  ]);
  const intent = choice(r.intent, intents, '意图');
  const evidenceTier = choice(r.evidenceTier ?? 'assisted', ['assisted', 'self_report', 'independent_witnessed'] as const, '证据');
  const outcome = choice(r.outcome, ['correct', 'incorrect', 'unknown', 'skipped'] as const, '结果');
  if (!isUlid(r.checkId) || (r.turnId !== undefined && !isUlid(r.turnId)) || (r.sessionId !== undefined && !isUlid(r.sessionId)) ||
      !isRecord(r.response) || (outcome === 'skipped' ? r.response.skipped !== true : !Array.isArray(r.response.answers)) ||
      (r.effectiveDurationMs !== undefined && !isDurationMs(r.effectiveDurationMs)) ||
      typeof r.occurredAt !== 'string' || !Number.isFinite(Date.parse(r.occurredAt))) invalid();
  const conceptIds = concepts(r.conceptIds);
  if (evidenceTier === 'independent_witnessed' && (!r.turnId || conceptIds.length !== 1 || intent !== 'diagnose' ||
      !['correct', 'incorrect'].includes(outcome))) invalid();
  return {
    checkId: r.checkId, ...(r.turnId && { turnId: r.turnId }), ...(r.sessionId && { sessionId: r.sessionId }),
    conceptIds, intent, promptSummary: summary(r.promptSummary), response: parseAssessmentJson(r.response),
    evidenceTier: intent === 'self_check' ? 'self_report' as const : evidenceTier, outcome, occurredAt: r.occurredAt,
    ...(r.errorStage !== undefined && {
      errorStage: choice(r.errorStage, ['reading', 'modeling', 'strategy', 'execution', 'expression'] as const, '错因'),
    }),
    ...(r.effectiveDurationMs !== undefined && { effectiveDurationMs: r.effectiveDurationMs }),
  };
}

export function interactiveEvents(fact: FactSnapshot): EvidenceEventV2[] {
  const c = interactiveCheck(fact.value);
  if (c.evidenceTier === 'self_report' || c.outcome === 'skipped' || c.outcome === 'unknown') return [];
  const outcome = c.outcome;
  return c.conceptIds.map(id => ({
    ref: fact.ref.id, rev: fact.ref.rev, fact_ref: { id: fact.ref.id, rev: fact.ref.rev }, occurred_at: c.occurredAt,
    concept_ids: [id], item_novelty: 'same', method: 'interactive_check', outcome, claim_ids: [],
    help_level: c.evidenceTier === 'independent_witnessed' ? 'independent' : 'hinted', attribution_status: 'single_kc_fallback',
    ...(c.errorStage && { error_stage: c.errorStage }),
    ...(c.effectiveDurationMs !== undefined && { effective_duration_ms: c.effectiveDurationMs }),
  }));
}
