import { factWriter } from '../../kernel/test/fact-writer.ts';
import { expect, it, vi } from 'vitest';
import type {
  BusWitness, CanonicalEvidenceSliceV1, CanonicalEvidenceSliceV2, EvidenceEventV1, EvidenceEventV2,
  FactId, LearnerId, Revision, Tick,
} from '@mangekyo/kernel';
import { readable } from '../../kernel/src/commands/fact-collection.ts';
import { snapshotFactReaders } from '../../kernel/src/commands/reads.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../kernel/test/learner-database.ts';
import { cognitionWorker, edge, failedEvaluator, reopenExcept } from './test/fixtures/cognition.ts';
import { id, learner, seed, use } from './test/facts.ts';
import { graphMasteryConceptGraph, projectGraphConceptMastery as project } from './views/graph-mastery.ts';
import { trimConceptGraphNodes } from './views/evidence-slice-v2.ts';
import { mkCrit, mkEv, mkSlice } from './test/evidence.ts';
import { projectTextbookMastery, type TextbookMasteryEvidenceAnchor } from './views/textbook-mastery.ts';
import { defaultRetentionMethod, type CognitionOutput } from './views/retention.ts';

const asOf = '2026-01-02T00:00:00.000Z';
const watermark = '10' as Tick;
const scope = { learner, purpose: 'teaching', recipientId: 'graph', asOf, clockWatermark: watermark };
const confusable = (fromId: FactId, toId: FactId) => ({
  ...use(80, 'content.knowledgeEdge'), kind: 'confusable' as const, fromId, toId,
  confidence: 1, verified: true, verificationMethod: 'manual', scope: 'study', sourceRefs: [],
});
const procNode = (kc_id: string) => ({ kc_id, kli_profile: 'procedural_fluency' as const });
const unknownResult = { status: 'unknown', retrievability: null, independentAttempts: 0, recentEvidenceRefs: [] };

const event = (concept: string, n: number, changes: {
  occurred_at?: string; help_level?: 'hinted'; outcome?: 'incorrect'; item_novelty?: 'isomorphic' | 'transfer';
} = {}): EvidenceEventV1 => ({
  ref: id(n), rev: 1, occurred_at: asOf, concept_ids: [concept], claim_ids: [],
  item_novelty: 'transfer', help_level: 'independent', outcome: 'correct', ...changes,
});

const anchor = (ev: EvidenceEventV1, epoch = watermark): TextbookMasteryEvidenceAnchor => ({
  submission: { id: ev.ref as FactId, rev: ev.rev as Revision,
    learner, type: 'activity.workbookAttempt', mode: 'following', accessEpoch: epoch },
  question: { ...use(90, 'content.asset'), accessEpoch: epoch },
  itemId: ev.ref, href: `/${ev.ref}`, recordedAt: epoch, basis: [],
});

const batchOf = (
  completeConceptIds: readonly string[], events: readonly EvidenceEventV1[],
  omissions: CanonicalEvidenceSliceV1['omissions'] = [], clock_watermark = watermark,
) => ({
  completeConceptIds, anchors: events.map(ev => anchor(ev)),
  slice: { clock_watermark, as_of_at: asOf, events, omissions,
    constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [] },
});

function withPrior(concepts: string[], n: number, novelty: 'isomorphic' | 'transfer', ...events: EvidenceEventV1[]) {
  const prior = event(concepts[0]!, n, { occurred_at: '2026-01-01T00:00:00.000Z', item_novelty: novelty });
  const batch = batchOf(concepts, [prior, ...events]);
  batch.anchors[0] = { ...anchor(prior), question: use(91, 'content.asset') };
  return batch;
}

const { methodVersion, evaluate } = cognitionWorker();

const auxEvent = (concept: string, n: number, criteria?: ReturnType<typeof mkCrit>[]): EvidenceEventV2 => ({
  ...event(concept, n, { help_level: 'hinted' }), fact_ref: { id: id(n), rev: 1 },
  attribution_status: 'single_kc_fallback', ...(criteria ? { criteria } : {}),
});
const auxWitnesses = () => [use(91, 'activity.interactiveCheck'), use(92, 'activity.studyTurn')];
const forecast = (conceptId: string, probability: number, extra: Record<string, unknown> = {}) => ({
  conceptId: conceptId as FactId, effectiveTick: watermark, observedThrough: watermark,
  probability, basisRefs: [], ...extra,
});
const request = (ids: readonly string[]) => ({ ...scope, concepts: ids.map(conceptId => ({ conceptId })) });

const host = (denied?: string) => ({
  methodVersion: defaultRetentionMethod, reopen: reopenExcept(denied),
  evaluate: vi.fn(async (slice: CanonicalEvidenceSliceV2): Promise<CognitionOutput> => ({
    method_version: defaultRetentionMethod,
    state_vector: slice.events
      .filter(ev => ev.concept_ids.length && ev.help_level === 'independent' && ev.outcome !== 'unknown')
      .map(({ ref, rev, concept_ids: [concept], item_novelty, method, outcome }) => ({
        state: 'known', concept_id: concept!, item_novelty, representation: null, context: null, method: method ?? null,
        uncertainty: { kind: 'interval', low: concept === 'solid' ? 0.4 : 0.1, high: 0.9 },
        evidence_refs: [{ ref, rev }], r_now: outcome === 'incorrect' ? 0.45 : concept === 'fading' ? 0.5 : 0.8,
      })),
  })),
});

it('maps states, evidence, proof witnesses and deduped nodes with zero N+1', async () => {
  const evaluator = host();
  const batch = withPrior(['solid', 'fading', 'weak', 'unknown'], 4, 'isomorphic',
    event('solid', 1), event('fading', 2), event('weak', 3, { outcome: 'incorrect' }));
  const view = await project({ ...scope, concepts: [
    { conceptId: 'solid', proof: [use(80, 'content.asset')] },
    { conceptId: 'solid', witness: use(80, 'content.asset') },
    { conceptId: 'fading' }, { conceptId: 'weak' }, { conceptId: 'unknown' },
  ] }, batch, evaluator);
  expect(evaluator.evaluate).toHaveBeenCalledTimes(1);
  expect(evaluator.reopen).toHaveBeenCalledTimes(1);
  expect(view.concepts.map(c => [
    c.conceptId, c.status, c.retrievability, c.independentAttempts, c.lastEvidenceAt, c.recentEvidenceRefs.length,
  ])).toEqual([
    ['solid', 'solid', 0.8, 2, asOf, 2], ['fading', 'fading', 0.5, 1, asOf, 1],
    ['weak', 'weak', 0.45, 1, asOf, 1], ['unknown', 'unknown', null, 0, null, 0],
  ]);
  expect(view.concepts[0]!.recentEvidenceRefs[0]).toMatchObject({ itemId: id(1), href: `/${id(1)}` });
});

it('MAN-349 已授权混淆边使实测相邻概念产生双轨干扰，孤立概念保持静默', async () => {
  const ids = [id(10), id(11), id(12)];
  const batch = batchOf(ids, ids.map((kc, i) => event(kc, i + 1)));
  const baseEdge = confusable(ids[0]!, ids[1]!);
  expect(graphMasteryConceptGraph(ids, [
    { ...baseEdge, weight: 0, confidence: null },
    { ...baseEdge, id: id(81), kind: 'contrasts_with', fromId: ids[1]!, toId: ids[2]!, confidence: 0.35 },
    { ...baseEdge, id: id(82), fromId: ids[0]!, toId: ids[2]!, confidence: null },
  ]).edges.map(e => e.weight)).toEqual([0, 0.35, 0.8]);
  const concept_graph = graphMasteryConceptGraph(ids, [baseEdge]);
  const graph = await project(
    request(ids), { ...batch, slice: { ...batch.slice, concept_graph } },
    { methodVersion, evaluate, reopen: async refs => refs },
  );
  expect(graph.concepts.map(c => [c.beliefState, c.interferenceKind])).toEqual([
    ['observed', 'retrieval'], ['observed', 'retrieval'], ['observed', undefined],
  ]);
});

it('fails closed for non-independent, omitted, revoked, future-epoch or foreign-learner evidence', async () => {
  const batch = batchOf(['helped', 'omitted', 'revoked'], [
    event('helped', 1, { help_level: 'hinted' }), event('omitted', 2), event('revoked', 3), event('future', 4),
  ], [{ ref: { id: id(2), rev: 1 }, reason: 'withheld' }]);
  const view = await project({ ...scope, concepts: [
    { conceptId: 'helped' }, { conceptId: 'omitted' }, { conceptId: 'revoked' },
    { conceptId: 'future', witness: { ...use(81, 'content.asset'), accessEpoch: '11' as Tick } },
    { conceptId: 'foreign', witness: { ...use(82, 'content.asset'), learner: 'other' as LearnerId } },
  ] }, batch, host(id(3)));
  expect(view.concepts).toMatchObject(['helped', 'omitted', 'revoked', 'future', 'foreign']
    .map(conceptId => ({ conceptId, ...unknownResult })));
});

it('projects real Python cognition@6.1 mastery on Postgres and hides revoked nodes', { timeout: 20_000 }, () =>
  withLearnerDatabase(learner, async db => {
    const apply = factWriter(db, { learner, purpose: 'teaching' });
    const refs = [use(85, 'content.asset'), use(5, 'activity.workbookAttempt'), use(90, 'content.asset')] as const;
    await apply(refs.map(witness => seed(witness, ['teaching'])), 40);
    const [node, submission, question] = await db.snapshot({ learner }, tx => {
      const reader = snapshotFactReaders(tx)('teaching', () => true);
      const live = async (ref: BusWitness) => {
        const { accessEpoch } = await reader.fact(ref.id, { mode: 'following' });
        return { ...ref, accessEpoch };
      };
      return Promise.all([live(refs[0]), live(refs[1]), live(refs[2])]);
    });
    const ev = event('c-live', 5, { outcome: 'incorrect', occurred_at: '2026-01-01T12:00:00.000Z' });
    const concepts = [{ conceptId: 'c-live', proof: [node] }];
    const req = { ...scope, clockWatermark: '999999999' as Tick, concepts };
    const batch = batchOf(['c-live'], [ev], [], req.clockWatermark);
    batch.anchors[0] = { ...anchor(ev, submission.accessEpoch), submission, question };
    const run = () => db.snapshot({ learner }, tx => project(
      req, batch,
      {
        methodVersion, evaluate,
        reopen: async refs => {
          const reader = snapshotFactReaders(tx)('teaching', () => true);
          await reader.preloadFollowing(refs.map(r => r.id));
          const opened: BusWitness[] = [];
          for (const ref of refs) if (await readable(() => reader.reopen(ref))) opened.push(ref);
          return opened;
        },
      },
    ));
    const before = await run();
    expect(before.concepts[0]).toMatchObject({ conceptId: 'c-live', status: 'weak', independentAttempts: 1 });
    expect(before.concepts[0]!.retrievability).toBeTypeOf('number');
    await apply([{ kind: 'set_purpose', id: node.id, expectedRev: node.rev, purpose: ['storage'] }], 41);
    expect((await run()).concepts[0]).toMatchObject({ conceptId: 'c-live', ...unknownResult });
  }, { postgres: Boolean(testDatabaseUrl) }),
);

it('trim keeps evidence and edge components with identical cognition propagation', { timeout: 20_000 }, async () => {
  const ids = Array.from({ length: 1500 }, (_, i) => `c-${i}`);
  const evidence = new Set(ids.slice(0, 20));
  const edges = [
    edge(ids[0]!, ids[1]!, 'confuses_with', 'e0'),
    edge(ids[21]!, ids[2]!, 'subskill_of', 'e1'),
    edge(ids[21]!, ids[22]!, 'prereq_of', 'e2'),
  ];
  const full = { nodes: ids.map(procNode), edges };
  const trimmed = trimConceptGraphNodes(full, evidence);
  expect(trimmed.nodes.map(node => node.kc_id)).toEqual([...evidence, ids[21], ids[22]]);
  expect(Buffer.byteLength(JSON.stringify(trimmed))).toBeLessThan(Buffer.byteLength(JSON.stringify(full)) / 10);
  const fiveK = { nodes: Array.from({ length: 5000 }, (_, i) => procNode(`b-${i}`)), edges: [] };
  const cutFiveK = trimConceptGraphNodes(fiveK, new Set(['b-0']));
  expect(cutFiveK.nodes).toEqual([procNode('b-0')]);
  expect(Buffer.byteLength(JSON.stringify(cutFiveK))).toBeLessThan(Buffer.byteLength(JSON.stringify(fiveK)) / 20);
  const events = [mkEv('a0', [ids[0]!]), mkEv('a1', [ids[1]!]), mkEv('a2', [ids[2]!])];
  const link = confusable(ids[0]! as FactId, ids[1]! as FactId);
  const derived = graphMasteryConceptGraph(ids, [link], evidence);
  expect(derived.nodes).toHaveLength(20);
  const run = (graph: NonNullable<CanonicalEvidenceSliceV2['concept_graph']>) =>
    evaluate(mkSlice({ concept_graph: graph, events }));
  const [fullOut, cutOut] = await Promise.all([run(full), run(trimmed)]);
  const byKc = (out: CognitionOutput) => new Map((out.beliefs_v2 ?? []).map(b => [b.kc_id, b]));
  const [fullBeliefs, cutBeliefs] = [byKc(fullOut), byKc(cutOut)];
  expect(cutBeliefs.size).toBe(trimmed.nodes.length);
  for (const node of trimmed.nodes) expect(cutBeliefs.get(node.kc_id)).toEqual(fullBeliefs.get(node.kc_id));
  expect(cutBeliefs.get(ids[21]!)).toMatchObject({ state: 'prior_belief' });
  expect(cutOut.state_vector).toEqual(fullOut.state_vector);
});

it('derives full non-unknown mastery beyond 256KB with the default host', { timeout: 20_000 }, async () => {
  const concepts = Array.from({ length: 5000 }, (_, i) => `kc-${i}`);
  const slice = mkSlice({
    concept_graph: { nodes: concepts.map(procNode), edges: [] },
    events: concepts.slice(0, 5).map((kc, i) => mkEv(`m${i}`, [kc])),
  });
  expect(Buffer.byteLength(JSON.stringify(slice))).toBeGreaterThan(256 * 1024);
  const out = await evaluate(slice);
  expect(out.beliefs_v2?.filter(b => b.state !== 'unknown')).toHaveLength(5);
});

it('falls back safely when the deriver fails and never resurrects revoked evidence', async () => {
  const [allowedId, revokedId] = ['c-allowed', 'c-revoked'];
  const revokedEvent = event(revokedId, 22);
  const batch = withPrior([allowedId, revokedId], 20, 'transfer', event(allowedId, 21), revokedEvent);
  const fallback = { forecasts: [forecast(allowedId, 0.77), forecast(revokedId, 0.99)] };
  const evaluator = failedEvaluator(revokedEvent.ref, 'deriver input exceeds the protocol limit');
  const view = await project({ ...request(batch.completeConceptIds), fallback }, batch, evaluator);
  expect(view.derivationUnavailable).toBe(true);
  expect([view.concepts.find(c => c.conceptId === allowedId), view.concepts.find(c => c.conceptId === revokedId)])
    .toMatchObject([{ status: 'solid', retrievability: 0.77, independentAttempts: 2 }, unknownResult]);
});

it.each([
  [82, [31], undefined], [82, [31], 31], [83, [71, 72], 72],
] as const)('textbook fallback for concept %i with submissions %j and revocation %s', async (n, ids, denied) => {
  const conceptId = id(n);
  const batch = batchOf([conceptId], ids.map(i => event(conceptId, i)));
  const evaluator = failedEvaluator(denied && id(denied), 'python deriver timed out');
  const conceptLink = { conceptId, edge: use(81, 'content.knowledgeEdge'), basis: [use(n, 'content.asset')] };
  const blocks = [{ blockId: 'b', page: use(80, 'content.textbookPage'), concepts: [conceptLink] }];
  const view = await projectTextbookMastery({ ...scope, blocks }, batch, evaluator);
  const concept = view.blocks[0]?.concepts[0];
  expect(concept).toMatchObject({ conceptId, state: expect.any(String) });
  expect(concept!.state === 'unknown', concept!.state).toBe(denied !== undefined);
});

it('trim keeps implicit edge endpoints and candidate, criteria and auxiliary concepts', async () => {
  const ghost = { ...edge('ghost-a', 'ghost-b', 'prereq_of', 'e9'), weight: 0.5 };
  const implicit = { nodes: [procNode('a')], edges: [ghost] };
  expect(trimConceptGraphNodes(implicit, [])).toEqual({ nodes: [], edges: implicit.edges });
  const nodes = ['e0', 'e1', 'cand', 'crit', 'aux-kc', 'aux-crit'].map(procNode);
  const main = { ...event('crit', 41), criteria: [mkCrit('c1', ['crit'])] };
  const batch = {
    completeConceptIds: nodes.map(node => node.kc_id), anchors: [anchor(main)],
    slice: mkSlice({ concept_graph: { nodes, edges: [] }, events: [main as never],
      candidate_pool: [{ ref: 'cand', concept_ids: ['cand'], item_novelty: 'same', est_min: 1 } as never],
    }) as unknown as CanonicalEvidenceSliceV2,
    auxiliaryEvidence: [{ event: auxEvent('aux-kc', 42, [mkCrit('ac1', ['aux-crit'])]), witnesses: auxWitnesses() }],
  };
  const evaluator = failedEvaluator();
  await project(request(batch.completeConceptIds), batch, evaluator);
  const captured = evaluator.evaluate.mock.calls.at(-1)?.[0];
  expect(captured?.concept_graph?.nodes.map(node => node.kc_id)).toEqual(['aux-crit', 'aux-kc', 'cand', 'crit']);
});

it('fallback handles partial revocation, auxiliary revocation and forecast bounds', async () => {
  const witnesses = auxWitnesses();
  const aux = { event: auxEvent('c-aux', 54), witnesses };
  for (const [conceptId, events, revoked] of [
    ['c-partial', [51, 52], id(52)],
    ['c-aux', [53], witnesses[1]!.id],
  ] as const) {
    const main = batchOf([conceptId], events.map(n => event(conceptId, n)));
    const batch = conceptId === 'c-aux' ? { ...main, auxiliaryEvidence: [aux] } : main;
    const view = await project(request([conceptId]), batch, failedEvaluator(revoked));
    expect(view.concepts, conceptId).toMatchObject([{ conceptId, ...unknownResult, reason: 'unavailable' }]);
  }
  const [a, b, c] = ['c-a', 'c-b', 'c-c'];
  const ids = [a, b, c];
  const batch = batchOf(ids, ids.map((kc, i) => event(kc, 61 + i)));
  const basis = (n: number) => [{ id: id(n), rev: 1 as Revision, type: 'activity.workbookAttempt' as const }];
  const forecasts = [
    forecast(a, 0.55, { observedThrough: '20' as Tick }),
    forecast(b, 0.55, { basisRefs: basis(999) }), forecast(c, 0.55, { basisRefs: basis(63) }),
  ];
  const view = await project({ ...request(ids), fallback: { forecasts } }, batch, failedEvaluator());
  expect(view.concepts.map(n => n.retrievability)).toEqual([null, null, 0.55]);
});
