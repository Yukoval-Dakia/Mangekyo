import type { CriterionObservationV2, FactId, Revision } from '@mangekyo/kernel';
import type { WireEvent, WireSlice } from '../../../executors/python-deriver/schema.ts';
import type { RawFlowFact } from '../views/record-flow.ts';
import type { RetentionReplayCases } from '../views/shadow-calibration-pk.ts';

export const BASE_T = Date.parse('2026-06-01T00:00:00.000Z');
export const atDay = (day: number) => new Date(BASE_T + day * 86_400_000).toISOString();
export const fid = (s: string) => s as FactId;
export const rev = (n: number) => n as Revision;
export const mkCrit = (id: string, kcIds: readonly string[]): CriterionObservationV2 => ({
  criterion_id: id, input_refs: [{ slot_id: 's1', path: '/a' }], earned: 1, maximum: 1,
  outcome: 'correct', interaction: 'conjunctive',
  kc_links: kcIds.map(kc_id => ({ kc_id, weight: 1 / kcIds.length, role: 'target', source: 'authored' })),
  evaluator: { id: 'eval', version: '1' },
});

export const mkEv = (id: string, kcIds: readonly string[], opts: Record<string, unknown> = {}): WireEvent => ({
  ref: id, rev: 1, fact_ref: { id, rev: 1 }, occurred_at: atDay(0), concept_ids: [...kcIds],
  item_novelty: 'transfer', help_level: 'independent', outcome: 'correct', claim_ids: [],
  attribution_status: opts.criteria ? 'criterion' : (kcIds.length === 1 ? 'single_kc_fallback' : 'question_fallback'),
  ...opts,
} as WireEvent);

export const mkSlice = (overrides: Partial<WireSlice> = {}): WireSlice => ({
  schema_version: 'v2', clock_watermark: '100', as_of_at: atDay(1),
  authorization: { purpose: ['cognition'], recipient_id: 'learner-1', inputs: [] },
  events: [], constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [],
  ...overrides,
});

export const pkEst = (p: number | null) => p === null ? { kind: 'unknown' as const, reason: 'missing' }
  : { kind: 'probabilistic' as const, probability: p, interval: [0, 1] as [number, number], uncertainty: 0.1,
    effectiveEvidence: 1, bucket: { kcId: 'k', representation: 'r', context: 'c', method: 'm' }, basis: null };

export const pkRow = (
  i: number, recordedP: number, shadowP: number | null, contaminated = false,
): RetentionReplayCases[number] => ({
  forecastId: `f${i}`,
  observationId: `o${i}`,
  exposure: contaminated ? 'exposed' : 'independent',
  observed: i % 2 ? 'incorrect' : 'correct',
  recorded: {
    method: { id: 'recorded', version: '1' },
    estimate: pkEst(recordedP),
    status: contaminated ? 'contaminated' : i % 2 ? 'missed' : 'matched',
  },
  shadow: { estimate: pkEst(shadowP), status: contaminated ? 'contaminated' : 'observed' },
  baseline: { probability: 0.5 },
});

export const flowFact = (
  id: string, type: string, createdTick: string, data: unknown, author = 'test', rev = 1,
): RawFlowFact => ({ id, type, rev, author, createdTick, data });

export const conceptFact = (id: string, title: string) =>
  flowFact(id, 'content.asset', '1', { kind: 'concept', title });
export const questionFact = (id: string, title: string, prompt?: string) =>
  flowFact(id, 'content.asset', '1', { kind: 'question', title, ...(prompt && { prompt }) });

export const flowEdge = (id: string, kind: 'targets_concept' | 'prereq_of', from: string, to: string) =>
  flowFact(id, 'content.knowledgeEdge', '1', {
    kind, from: { kind: kind === 'prereq_of' ? 'concept' : 'question', sourceUse: { id: from } },
    to: { kind: 'concept', sourceUse: { id: to } },
  });

export function focusedRedo(concepts: string[] = []) {
  const questions = ['题一', '题二', '题三'].slice(0, concepts.length || 2).map((prompt, index) => ({
    id: 'q' + (index + 1), prompt, sourceQuestionRef: { id: 's' + (index + 1), rev: 1 },
  }));
  const paper = flowFact('paper', 'activity.workbookPaper', '2', { title: '卷', questions });
  const data = {
    paperId: paper.id, paper: paper.data, focusIds: ['q2'], submittedAt: '2026-11-20T10:00:00Z',
    answers: Object.fromEntries(questions.map(({ id }) => [id, id === 'q2' ? '1' : null])),
    feedback: questions.map(({ id }) => ({ questionId: id, result: id === 'q2' ? 'correct' : 'unanswered' })),
  };
  const facts = [
    ...[...new Set(concepts)].map(id => conceptFact(id, '概念' + id.slice(-1))),
    ...questions.map(q => questionFact(q.sourceQuestionRef.id, '源' + q.prompt, q.prompt)),
    ...concepts.map((id, i) => flowEdge('e' + i, 'targets_concept', questions[i]!.sourceQuestionRef.id, id)),
    paper,
  ];
  return { paper, data, facts };
}
