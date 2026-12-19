import type { CriterionObservationV2, DerivationId, FactId, Revision, Tick } from '@mangekyo/kernel';
import type { WireEvent, WireSlice } from '../../../executors/python-deriver/schema.ts';
import type { RawFlowFact } from '../views/record-flow.ts';
import type { RetentionReplayCases } from '../views/shadow-calibration-pk.ts';

export const BASE_T = Date.parse('2026-06-01T00:00:00.000Z');
export const atDay = (day: number) => new Date(BASE_T + day * 86_400_000).toISOString();
export const fid = (s: string) => s as FactId;
export const rev = (n: number) => n as Revision;
export const tick = (s: string) => s as Tick;
export const did = (s: string) => s as DerivationId;

export const mkCrit = (id: string, kcIds: readonly string[], opts: Partial<CriterionObservationV2> = {}): CriterionObservationV2 => ({
  criterion_id: id, input_refs: [{ slot_id: 's1', path: '/a' }], earned: 1, maximum: 1,
  outcome: 'correct', interaction: 'conjunctive',
  kc_links: kcIds.map(kc_id => ({ kc_id, weight: 1 / kcIds.length, role: 'target', source: 'authored' })),
  evaluator: { id: 'eval', version: '1' }, ...opts,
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

export const pkRow = (i: number, recordedP: number, shadowP: number | null, contaminated = false): RetentionReplayCases[number] => ({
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

export const flowFact = (id: string, type: string, createdTick: string, data: unknown, author = 'test', r = 1): RawFlowFact =>
  ({ id, type, rev: r, author, createdTick, data });

export const flowEdge = (
  id: string,
  createdTick: string,
  kind: string,
  fromKind: string,
  fromId: string,
  toKind: string,
  toId: string,
  author = 'test',
): RawFlowFact =>
  flowFact(
    id,
    'content.knowledgeEdge',
    createdTick,
    { kind, from: { kind: fromKind, sourceUse: { id: fromId } }, to: { kind: toKind, sourceUse: { id: toId } } },
    author,
  );
