import { expect, it } from 'vitest';
import type { EvidenceEventV1, FactId, Revision, Tick } from '@mangekyo/kernel';
import { createPythonDeriverHost } from '../../../../executors/python-deriver/host.ts';
import { evaluateStudioRetention } from '../retention.ts';
import { flashCheckPriority, projectRetentionRead } from '../../../../modules/learner/views/retention-view.ts';
import { freezeCognition, readPythonRetentionMethod, retentionSlice, type RetentionInput, type RetentionObservation } from '../../../../modules/learner/views/retention.ts';
import { snapshot, use } from '../../../../modules/learner/test/facts.ts';

const tick = '9007199254740997' as Tick, rev = 2 as Revision, now = '2026-11-21T00:00:00.000Z';
const submission = { id: 'a' as FactId, rev }, paper = { id: 'p' as FactId, rev };
const answer = (confidence: number, result: 'correct' | 'incorrect' = 'correct') => ({
  observation: { submission, admittedAt: tick, submittedAt: now, exposure: { kind: 'independent' }, result, confidence } satisfies RetentionObservation,
  event: { ref: submission.id, rev, occurred_at: now, item_novelty: 'same', concept_ids: [], help_level: 'independent', outcome: result, confidence, claim_ids: [] } satisfies EvidenceEventV1,
});
const { observation, event } = answer(0.35);
const input: RetentionInput = { target: { activity: 'frozen-workbook-item', paper, itemId: 'q', condition: 'same-item', gradingVersion: '1' },
  window: { requestedAt: now, through: now }, observedThrough: tick, observations: [observation] };
const frozen = { ...input, canonicalEvidence: retentionSlice(input) };
const slice = (...events: EvidenceEventV1[]) => ({ ...frozen.canonicalEvidence, events });

it('binds the frozen cutoff and selects only the exact target from a multi-dimensional result', () => {
  const canonicalEvidence = slice({ ...event, item_novelty: 'transfer', concept_ids: ['K'], context: 'field' });
  const classified: RetentionInput = { ...input, observations: [], canonicalEvidence, target: { ...input.target, condition: 'fresh-context', dimensions: { kcId: 'K', context: 'field' } } };
  expect(retentionSlice(classified)).toBe(canonicalEvidence);
  expect(() => retentionSlice({ ...classified, observedThrough: '2' as Tick })).toThrow(/cutoff/);
  const row = { state: 'known' as const, concept_id: 'K', item_novelty: 'transfer', representation: null, context: 'field', method: null,
    r_now: 0.7, effective_evidence: 2, evidence_refs: [{ ref: submission.id, rev }], uncertainty: { kind: 'interval' as const, low: 0.2, high: 0.8 } };
  const output = { method_version: 'cognition@6.1', state_vector: [{ ...row, context: 'class', r_now: 0.4 }, row] };
  expect(freezeCognition(classified, output).estimate).toMatchObject({ kind: 'probabilistic', probability: 0.7 });
  expect(() => freezeCognition(classified, { ...output, state_vector: [{ ...row, evidence_refs: [...row.evidence_refs, { ref: submission.id, rev: 1 }] }] })).toThrow(/frozen target/);
  expect(freezeCognition({ ...classified, target: { ...classified.target, condition: 'variant' } }, output).estimate.kind).toBe('unknown');
});

it('scopes only witnessed exact-item submissions to an unclassified target, preserving the raw slice', () => {
  const exact = ['frozen-item/p/2/q'];
  const concepts = (events: EvidenceEventV1[], version?: string, observed: RetentionObservation = observation) => {
    const canonicalEvidence = slice(...events);
    const scoped = retentionSlice({ ...input, observations: [observed], canonicalEvidence }, version);
    expect(canonicalEvidence.events.every(r => !r.concept_ids.length)).toBe(true);
    return scoped.events.map(r => r.concept_ids);
  };
  expect(concepts([event, { ...event, rev: 1 }, { ...event, ref: 'other' }, { ...event, item_novelty: 'transfer' }])).toEqual([exact, [], [], []]);
  const exposed = { ...observation, exposure: { kind: 'exposed' as const, refs: [] } };
  expect(concepts([{ ...event, help_level: 'hinted' }], 'cognition@6.1', exposed)).toEqual([exact]);
  expect(concepts([event, { ...event, outcome: 'incorrect' }])).toEqual([[], []]);
});

it('evaluates cognition@6.1 on frozen cutoff and guards authorized flash check via anomalies', async ({ onTestFinished }) => {
  const host = createPythonDeriverHost();
  onTestFinished(host.close);
  const run = (frozenInput: RetentionInput, version = 'cognition@6.1') => evaluateStudioRetention(readPythonRetentionMethod(version)!, frozenInput, host);
  const [c6Guess, c6Full] = await Promise.all([run(frozen), run({ ...input, observations: [answer(0.350001).observation] })]);
  expect(c6Guess).toMatchObject({ method: { version: '6.1' }, estimate: { kind: 'probabilistic', basis: submission } });
  expect(c6Full.estimate.kind).toBe('probabilistic');

  const source = (ref: typeof paper) => snapshot({ ...use(1, 'example'), ...ref, accessEpoch: tick });
  const facts = { papers: [source(paper)], submissions: [source(submission)] };
  const project = (sources = facts) => projectRetentionRead({ id: 'forecast', key: 'key', effectiveTick: tick, value: { kind: 'value', value: c6Guess } },
    { id: 'forecast', value: c6Guess }, sources, '/retention', (fact, itemId) => ({ ref: fact.ref.id, rev: fact.ref.rev, itemId }));
  expect(project()).toMatchObject({ flash_check_priority: 'lucky-guess-check', evidence: [{ ref: 'p', rev, itemId: 'q' }, { ref: 'a', rev, itemId: 'q' }] });
  for (const denied of [{ ...facts, submissions: [] }, { ...facts, papers: [source({ ...paper, rev: 1 as Revision })] }]) expect(project(denied)).toBeUndefined();
  const { anomalies: _anomalies, ...baseEstimate } = c6Guess.estimate.kind === 'probabilistic' ? c6Guess.estimate : { ...c6Guess.estimate, anomalies: undefined };
  const priority = (inp: RetentionInput) => flashCheckPriority({ ...c6Guess, input: inp, estimate: baseEstimate });
  expect([flashCheckPriority(c6Guess), priority(input), priority({ ...frozen, target: { ...input.target, condition: 'variant' } })]).toEqual(['lucky-guess-check', undefined, undefined]);
  const withheld = { ...frozen.canonicalEvidence, omissions: [{ ref: submission, reason: 'withheld' }] };
  for (const canonicalEvidence of [withheld, slice({ ...event, rev: 1 }), slice(event, event), slice({ ...event, confidence: 0.3 }), slice({ ...event, help_level: 'hinted' })])
    expect(priority({ ...input, canonicalEvidence })).toBeUndefined();
  const wrong = answer(0.9, 'incorrect');
  expect(priority({ ...input, observations: [wrong.observation], canonicalEvidence: slice(wrong.event) })).toBe('high-confidence-error');
});
