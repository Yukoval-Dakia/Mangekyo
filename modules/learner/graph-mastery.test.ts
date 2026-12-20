import { factWriter } from '../../kernel/test/fact-writer.ts';
import { expect, it } from 'vitest';
import type {
  BusWitness, CanonicalEvidenceSliceV1, CanonicalEvidenceSliceV2, EvidenceEventV1, EvidenceEventV2,
  FactId, LearnerId, Revision, Tick,
} from '@mangekyo/kernel';
import { readable } from '../../kernel/src/commands/fact-collection.ts';
import { snapshotFactReaders } from '../../kernel/src/commands/reads.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../kernel/test/learner-database.ts';
import { createPythonDeriverHost, type PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import { id, learner, seed, use } from './test/facts.ts';
import { graphMasteryConceptGraph, projectGraphConceptMastery } from './views/graph-mastery.ts';
import { trimConceptGraphNodes } from './views/evidence-slice-v2.ts';
import { mkCrit, mkEv, mkSlice } from './test/evidence.ts';
import {
  projectTextbookMastery, type TextbookMasteryEvidenceAnchor, type TextbookMasteryScope,
} from './views/textbook-mastery.ts';
import { defaultRetentionMethod, readPythonRetentionMethod, type CognitionOutput } from './views/retention.ts';

const asOf = '2026-01-02T00:00:00.000Z';
const watermark = '10' as Tick;
const scope = { learner, purpose: 'teaching', recipientId: 'graph', asOf, clockWatermark: watermark };
const method = readPythonRetentionMethod(defaultRetentionMethod)!;
const procNode = (kc_id: string) => ({ kc_id, kli_profile: 'procedural_fluency' as const });
const unknownResult = { status: 'unknown', retrievability: null, independentAttempts: 0, recentEvidenceRefs: [] };

const event = (
  concept: string, n: number, outcome: 'correct' | 'incorrect' | 'unknown',
  help: 'independent' | 'hinted' = 'independent', occurred = asOf,
  novelty: 'transfer' | 'same' | 'isomorphic' = 'transfer',
): EvidenceEventV1 => ({
  ref: id(n), rev: 1, occurred_at: occurred, concept_ids: [concept],
  item_novelty: novelty, help_level: help, outcome, claim_ids: [],
});

const anchor = (ev: EvidenceEventV1, epoch = watermark, itemId = ev.ref): TextbookMasteryEvidenceAnchor => ({
  submission: { id: ev.ref as ReturnType<typeof id>, rev: ev.rev as ReturnType<typeof use>['rev'],
    learner, type: 'activity.workbookAttempt', mode: 'following', accessEpoch: epoch },
  question: { ...use(90, 'content.asset'), accessEpoch: epoch },
  itemId, href: `/${ev.ref}`, recordedAt: epoch, basis: [],
});

const sliceOf = (
  s: TextbookMasteryScope, events: readonly EvidenceEventV1[], omissions: CanonicalEvidenceSliceV1['omissions'] = [],
): CanonicalEvidenceSliceV1 => ({ clock_watermark: s.clockWatermark, as_of_at: s.asOf, events, omissions,
  constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [] });

const batchOf = (
  completeConceptIds: readonly string[], events: readonly EvidenceEventV1[],
  omissions: CanonicalEvidenceSliceV1['omissions'] = [],
) => ({ completeConceptIds, anchors: events.map(ev => anchor(ev)), slice: sliceOf(scope, events, omissions) });

const failedEvaluator = (
  reopen: (refs: readonly BusWitness[]) => Promise<readonly BusWitness[]> = async refs => refs, reason = 'timeout',
) => ({ methodVersion: defaultRetentionMethod, evaluate: async () => ({ kind: 'failed' as const, reason }), reopen });

const pythonEvaluate = (python: PythonDeriverHost) => async (slice: CanonicalEvidenceSliceV2) => {
  const out = await python.derive(method.deriver, slice);
  return out.kind === 'ok' && out.outcome.kind === 'value' ? (out.outcome.value as CognitionOutput) : null;
};

const withPython = async <T>(run: (python: PythonDeriverHost) => Promise<T>): Promise<T> => {
  const python = createPythonDeriverHost();
  try { return await run(python); } finally { await python.close(); }
};

const deriveCognition = async (python: PythonDeriverHost, slice: Parameters<PythonDeriverHost['derive']>[1]) => {
  const out = await python.derive('learner/cognition@6.1', slice);
  if (out.kind !== 'ok' || out.outcome.kind !== 'value') throw new Error('missing value');
  return out.outcome.value as CognitionOutput;
};

const auxEvent = (concept: string, n: number, criteria?: ReturnType<typeof mkCrit>[]) => ({
  ...event(concept, n, 'correct', 'hinted'), fact_ref: { id: id(n), rev: 1 },
  attribution_status: 'single_kc_fallback', ...(criteria ? { criteria } : {}),
}) as unknown as EvidenceEventV2;
const auxWitnesses = () => [use(91, 'activity.interactiveCheck'), use(92, 'activity.studyTurn')];
const textbookReq = (conceptId: FactId, basisNum: number) => ({ ...scope, blocks: [{ blockId: 'b',
  page: use(80, 'content.textbookPage'),
  concepts: [{ conceptId, edge: use(81, 'content.knowledgeEdge'), basis: [use(basisNum, 'content.asset')] }] }] });
const forecast = (conceptId: string, probability: number, extra: Record<string, unknown> = {}) => ({
  conceptId: conceptId as FactId, effectiveTick: watermark, observedThrough: watermark,
  probability, basisRefs: [], ...extra,
});
const projectGraph = (
  concepts: Parameters<typeof projectGraphConceptMastery>[0]['concepts'],
  batch: Parameters<typeof projectGraphConceptMastery>[1],
  evaluator: Parameters<typeof projectGraphConceptMastery>[2],
  fallback?: Parameters<typeof projectGraphConceptMastery>[0]['fallback'],
) => projectGraphConceptMastery({ ...scope, concepts, ...(fallback ? { fallback } : {}) }, batch, evaluator);

const host = (events: readonly EvidenceEventV1[], omissions: CanonicalEvidenceSliceV1['omissions'] = [], deny = '') => {
  const counts = { derive: 0, reopen: 0 };
  const evidenceFor = (ids: readonly string[]) => batchOf(ids, events, omissions);
  return { counts, evidenceFor, evaluator: {
    methodVersion: defaultRetentionMethod,
    async evaluate(slice: CanonicalEvidenceSliceV2): Promise<CognitionOutput> {
      counts.derive++;
      return {
        method_version: defaultRetentionMethod,
        state_vector: slice.events
          .filter(ev => ev.concept_ids.length && ev.help_level === 'independent' && ev.outcome !== 'unknown')
          .map(ev => ({
            state: 'known', concept_id: ev.concept_ids[0]!, item_novelty: ev.item_novelty,
            representation: null, context: null, method: ev.method ?? null,
            uncertainty: { kind: 'interval', low: ev.concept_ids[0] === 'solid' ? 0.4 : 0.1, high: 0.9 },
            evidence_refs: [{ ref: ev.ref, rev: ev.rev }],
            r_now: ev.outcome === 'incorrect' ? 0.45 : ev.concept_ids[0] === 'fading' ? 0.5 : 0.8,
          })),
      };
    },
    async reopen(witnesses: readonly BusWitness[]) {
      counts.reopen++;
      return witnesses.filter(ref => ref.id !== deny);
    },
  } };
};

it('maps states, evidence, proof witnesses and deduped nodes with zero N+1', async () => {
  const prior = event('solid', 4, 'correct', 'independent', '2026-01-01T00:00:00.000Z', 'isomorphic');
  const { counts, evidenceFor, evaluator } = host([
    prior, event('solid', 1, 'correct'), event('fading', 2, 'correct'), event('weak', 3, 'incorrect'),
  ]);
  const batch = evidenceFor(['solid', 'fading', 'weak', 'unknown']);
  batch.anchors[0] = { ...anchor(prior), question: use(91, 'content.asset') };
  const view = await projectGraph([
    { conceptId: 'solid', proof: [use(80, 'content.asset')] },
    { conceptId: 'solid', witness: use(80, 'content.asset') },
    { conceptId: 'fading' }, { conceptId: 'weak' }, { conceptId: 'unknown' },
  ], batch, evaluator);
  expect(counts).toEqual({ derive: 1, reopen: 1 });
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
  const batch = batchOf(ids, ids.map((kc, i) => event(kc, i + 1, 'correct')));
  const baseEdge = { id: id(80), rev: use(80, 'content.knowledgeEdge').rev, kind: 'confusable' as const,
    fromId: ids[0]!, toId: ids[1]!, confidence: 1, verified: true, verificationMethod: 'manual',
    scope: 'study', sourceRefs: [] };
  expect(graphMasteryConceptGraph(ids, [
    { ...baseEdge, weight: 0, confidence: null },
    { ...baseEdge, id: id(81), kind: 'contrasts_with', fromId: ids[1]!, toId: ids[2]!, confidence: 0.35 },
    { ...baseEdge, id: id(82), fromId: ids[0]!, toId: ids[2]!, confidence: null },
  ]).edges.map(e => e.weight)).toEqual([0, 0.35, 0.8]);
  const concept_graph = graphMasteryConceptGraph(ids, [baseEdge]);
  await withPython(async python => {
    const graph = await projectGraph(
      ids.map(conceptId => ({ conceptId })), { ...batch, slice: { ...batch.slice, concept_graph } },
      { methodVersion: defaultRetentionMethod, reopen: async refs => refs, evaluate: pythonEvaluate(python) },
    );
    expect(graph.concepts.map(c => [c.beliefState, c.interferenceKind])).toEqual([
      ['observed', 'retrieval'], ['observed', 'retrieval'], ['observed', undefined],
    ]);
  });
});

it('fails closed for non-independent, omitted, revoked, future-epoch or foreign-learner evidence', async () => {
  const { evidenceFor, evaluator } = host([
    event('helped', 1, 'correct', 'hinted'), event('omitted', 2, 'correct'),
    event('revoked', 3, 'correct'), event('future', 4, 'correct'),
  ], [{ ref: { id: id(2), rev: 1 }, reason: 'withheld' }], use(3, 'activity.workbookAttempt').id);
  const view = await projectGraph([
    { conceptId: 'helped' }, { conceptId: 'omitted' }, { conceptId: 'revoked' },
    { conceptId: 'future', witness: { ...use(81, 'content.asset'), accessEpoch: '11' as Tick } },
    { conceptId: 'foreign', witness: { ...use(82, 'content.asset'), learner: 'other' as LearnerId } },
  ], evidenceFor(['helped', 'omitted', 'revoked']), evaluator);
  expect(view.concepts.map(c => [c.status, c.retrievability, c.independentAttempts, c.recentEvidenceRefs]))
    .toEqual(Array(5).fill(['unknown', null, 0, []]));
});

it('projects real Python cognition@6.1 mastery on Postgres and hides revoked nodes', { timeout: 20_000 }, () =>
  withLearnerDatabase(learner, db => withPython(async python => {
    const apply = factWriter(db, { learner, purpose: 'teaching' });
    const [nodeW, subW, qW] = [use(85, 'content.asset'), use(5, 'activity.workbookAttempt'), use(90, 'content.asset')];
    await apply([seed(nodeW, ['teaching']), seed(subW, ['teaching']), seed(qW, ['teaching'])], 40);
    const rows = (await db.query<{ id: string; access_epoch: string }>(
      'SELECT id, access_epoch FROM facts WHERE learner_id=$1', [learner],
    )).rows;
    const epochs = new Map(rows.map(r => [r.id, String(r.access_epoch)]));
    const live = (ref: BusWitness) => ({ ...ref, accessEpoch: epochs.get(ref.id) as Tick });
    const ev = event('c-live', 5, 'incorrect', 'independent', '2026-01-01T12:00:00.000Z');
    const liveAnchor = { ...anchor(ev, epochs.get(subW.id) as Tick), submission: live(subW), question: live(qW) };
    const req = { ...scope, clockWatermark: '999999999' as Tick, concepts: [{ conceptId: 'c-live', proof: [live(nodeW)] }] };
    const run = () => db.snapshot({ learner }, tx => projectGraphConceptMastery(
      req,
      { completeConceptIds: ['c-live'], anchors: [liveAnchor], slice: sliceOf(req, [ev]) },
      {
        methodVersion: defaultRetentionMethod, evaluate: pythonEvaluate(python),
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
    await apply([{ kind: 'set_purpose', id: nodeW.id, expectedRev: 1 as Revision, purpose: ['storage'] }], 41);
    expect((await run()).concepts[0]).toMatchObject({ conceptId: 'c-live', ...unknownResult });
  }), { postgres: Boolean(testDatabaseUrl) }),
);

it('trim keeps evidence and edge components with identical cognition propagation', { timeout: 20_000 }, async () => {
  const ids = Array.from({ length: 1500 }, (_, i) => `c-${i}`);
  const evidence = new Set(ids.slice(0, 20));
  const edge = (from_kc_id: string, to_kc_id: string, kind: 'confuses_with' | 'subskill_of' | 'prereq_of', eid: string) => ({
    from_kc_id, to_kc_id, kind, weight: 0.8, verified: true, ref: { id: eid, rev: 1 },
  });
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
  const derived = graphMasteryConceptGraph(ids, [{
    id: id(80), rev: use(80, 'content.knowledgeEdge').rev, kind: 'confusable' as const,
    fromId: ids[0]! as FactId, toId: ids[1]! as FactId, confidence: 1, verified: true,
    verificationMethod: 'manual', scope: 'study', sourceRefs: [],
  }], evidence);
  expect(derived.nodes).toHaveLength(20);
  await withPython(async python => {
    const run = (graph: NonNullable<CanonicalEvidenceSliceV2['concept_graph']>) =>
      deriveCognition(python, mkSlice({ concept_graph: graph, events }));
    const [fullOut, cutOut] = await Promise.all([run(full), run(trimmed)]);
    const byKc = (out: CognitionOutput) => new Map((out.beliefs_v2 ?? []).map(b => [b.kc_id, b]));
    const [fullBeliefs, cutBeliefs] = [byKc(fullOut), byKc(cutOut)];
    expect(cutBeliefs.size).toBe(trimmed.nodes.length);
    for (const node of trimmed.nodes) expect(cutBeliefs.get(node.kc_id)).toEqual(fullBeliefs.get(node.kc_id));
    expect(cutBeliefs.get(ids[21]!)).toMatchObject({ state: 'prior_belief' });
    expect(cutOut.state_vector).toEqual(fullOut.state_vector);
  });
});

it('derives full non-unknown mastery beyond 256KB with the default host', { timeout: 20_000 }, () =>
  withPython(async python => {
    const concepts = Array.from({ length: 5000 }, (_, i) => `kc-${i}`);
    const slice = mkSlice({
      concept_graph: { nodes: concepts.map(procNode), edges: [] },
      events: concepts.slice(0, 5).map((kc, i) => mkEv(`m${i}`, [kc])),
    });
    expect(Buffer.byteLength(JSON.stringify(slice))).toBeGreaterThan(256 * 1024);
    const out = await deriveCognition(python, slice);
    expect(out.beliefs_v2?.filter(b => b.state !== 'unknown')).toHaveLength(5);
  }),
);

it('falls back safely when the deriver fails and never resurrects revoked evidence', async () => {
  const [allowedId, revokedId] = ['c-allowed', 'c-revoked'];
  const prior = event(allowedId, 20, 'correct', 'independent', '2026-01-01T00:00:00.000Z');
  const [allowedEvent, revokedEvent] = [event(allowedId, 21, 'correct'), event(revokedId, 22, 'correct')];
  const batch = batchOf([allowedId, revokedId], [prior, allowedEvent, revokedEvent]);
  batch.anchors[0] = { ...anchor(prior), question: use(91, 'content.asset') };
  const view = await projectGraph(
    [{ conceptId: allowedId }, { conceptId: revokedId }], batch,
    failedEvaluator(
      async refs => refs.filter(ref => ref.id !== revokedEvent.ref), 'deriver input exceeds the protocol limit',
    ),
    { forecasts: [forecast(allowedId, 0.77), forecast(revokedId, 0.99)] },
  );
  expect(view.derivationUnavailable).toBe(true);
  expect([view.concepts.find(c => c.conceptId === allowedId), view.concepts.find(c => c.conceptId === revokedId)])
    .toMatchObject([{ status: 'solid', retrievability: 0.77, independentAttempts: 2 }, unknownResult]);
});

it('textbook mastery falls back on deriver failure while revoked evidence stays unknown', async () => {
  const conceptId = id(82);
  const ev = event(conceptId, 31, 'correct');
  const [request, evidence] = [textbookReq(conceptId, 82), batchOf([conceptId], [ev])];
  const allowed = await projectTextbookMastery(
    request, evidence, failedEvaluator(async refs => refs, 'python deriver timed out'),
  );
  expect(allowed.blocks[0]?.concepts[0]?.state).not.toBe('unknown');
  const denied = await projectTextbookMastery(
    request, evidence, failedEvaluator(async refs => refs.filter(ref => ref.id !== ev.ref), 'python deriver timed out'),
  );
  expect(denied.blocks[0]?.concepts[0]).toMatchObject({ conceptId, state: 'unknown' });
});

it('trim keeps implicit edge endpoints and candidate, criteria and auxiliary concepts', async () => {
  const implicit = { nodes: [procNode('a')], edges: [{ from_kc_id: 'ghost-a', to_kc_id: 'ghost-b',
    kind: 'prereq_of' as const, weight: 0.5, verified: true, ref: { id: 'e9', rev: 1 } }] };
  expect(trimConceptGraphNodes(implicit, [])).toEqual({ nodes: [], edges: implicit.edges });
  const nodes = ['e0', 'e1', 'cand', 'crit', 'aux-kc', 'aux-crit'].map(procNode);
  const main = { ...event('crit', 41, 'correct'), criteria: [mkCrit('c1', ['crit'])] };
  const batch = {
    completeConceptIds: nodes.map(node => node.kc_id), anchors: [anchor(main as EvidenceEventV1)],
    slice: mkSlice({ concept_graph: { nodes, edges: [] }, events: [main as never],
      candidate_pool: [{ ref: 'cand', concept_ids: ['cand'], item_novelty: 'same', est_min: 1 } as never],
    }) as unknown as CanonicalEvidenceSliceV2,
    auxiliaryEvidence: [{ event: auxEvent('aux-kc', 42, [mkCrit('ac1', ['aux-crit'])]), witnesses: auxWitnesses() }],
  };
  let captured: CanonicalEvidenceSliceV2 | undefined;
  await projectGraph(nodes.map(node => ({ conceptId: node.kc_id })), batch,
    { ...failedEvaluator(), evaluate: async slice => ((captured = slice), { kind: 'failed', reason: 'timeout' }) });
  expect(captured?.concept_graph?.nodes.map(node => node.kc_id)).toEqual(['aux-crit', 'aux-kc', 'cand', 'crit']);
});

it('fallback handles partial revocation, auxiliary revocation, forecast bounds, and textbook revocation', async () => {
  const [pConcept, p1, p2] = ['c-partial', event('c-partial', 51, 'correct'), event('c-partial', 52, 'correct')];
  const partial = await projectGraph([{ conceptId: pConcept }], batchOf([pConcept], [p1, p2]),
    failedEvaluator(async refs => refs.filter(ref => ref.id !== p2.ref)));
  const auxConcept = 'c-aux', witnesses = auxWitnesses();
  const aux = await projectGraph([{ conceptId: auxConcept }],
    { ...batchOf([auxConcept], [event(auxConcept, 53, 'correct')]),
      auxiliaryEvidence: [{ event: auxEvent(auxConcept, 54), witnesses }] },
    failedEvaluator(async refs => refs.filter(ref => ref.id !== witnesses[1]!.id)));
  const [a, b, c] = ['c-a', 'c-b', 'c-c'];
  const events = [event(a, 61, 'correct'), event(b, 62, 'correct'), event(c, 63, 'correct')];
  const basis = (n: number) => [{ id: id(n), rev: 1 as Revision, type: 'activity.workbookAttempt' as const }];
  const forecasts = await projectGraph(
    [a, b, c].map(conceptId => ({ conceptId })), batchOf([a, b, c], events), failedEvaluator(), {
      forecasts: [forecast(a, 0.55, { observedThrough: '20' as Tick }),
        forecast(b, 0.55, { basisRefs: basis(999) }), forecast(c, 0.55, { basisRefs: basis(63) })],
    });
  const tbId = id(83), [t1, t2] = [event(tbId, 71, 'correct'), event(tbId, 72, 'correct')];
  const tb = await projectTextbookMastery(textbookReq(tbId, 83), batchOf([tbId], [t1, t2]),
    failedEvaluator(async refs => refs.filter(ref => ref.id !== t2.ref)));
  const results = [
    partial.concepts[0], aux.concepts[0],
    forecasts.concepts.map(n => n.retrievability), tb.blocks[0]?.concepts[0],
  ];
  expect(results).toMatchObject([
      { conceptId: pConcept, ...unknownResult, reason: 'unavailable' },
      { conceptId: auxConcept, ...unknownResult }, [null, null, 0.55], { conceptId: tbId, state: 'unknown' },
    ]);
});
