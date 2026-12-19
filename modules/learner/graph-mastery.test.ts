import { factWriter } from '../../kernel/test/fact-writer.ts';
import { expect, it } from 'vitest';
import type {
  BusWitness,
  CanonicalEvidenceSliceV1,
  CanonicalEvidenceSliceV2,
  EvidenceEventV1,
  EvidenceEventV2,
  FactId,
  LearnerId,
  Revision,
  Tick,
} from '@mangekyo/kernel';
import { readable } from '../../kernel/src/commands/fact-collection.ts';
import { snapshotFactReaders } from '../../kernel/src/commands/reads.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../kernel/test/learner-database.ts';
import { createPythonDeriverHost } from '../../executors/python-deriver/host.ts';
import { id, learner, seed, use } from './test/facts.ts';
import { graphMasteryConceptGraph, projectGraphConceptMastery } from './views/graph-mastery.ts';
import { trimConceptGraphNodes } from './views/evidence-slice-v2.ts';
import { mkCrit, mkEv, mkSlice } from './test/evidence.ts';
import {
  projectTextbookMastery, type TextbookMasteryEvidenceAnchor, type TextbookMasteryScope,
} from './views/textbook-mastery.ts';
import { defaultRetentionMethod, readPythonRetentionMethod, type CognitionOutput } from './views/retention.ts';

const asOf = '2026-01-02T00:00:00.000Z',
  watermark = '10' as Tick;
const scope = { learner, purpose: 'teaching', recipientId: 'graph', asOf, clockWatermark: watermark };
const method = readPythonRetentionMethod(defaultRetentionMethod)!;
const event = (
  concept: string,
  n: number,
  outcome: 'correct' | 'incorrect' | 'unknown',
  help: 'independent' | 'hinted' = 'independent',
  occurred = asOf,
  novelty: 'transfer' | 'same' | 'isomorphic' = 'transfer',
  representation?: string,
): EvidenceEventV1 => ({
  ref: id(n),
  rev: 1,
  occurred_at: occurred,
  concept_ids: [concept],
  item_novelty: novelty,
  ...(representation ? { representation } : {}),
  help_level: help,
  outcome,
  claim_ids: [],
});
const anchor = (ev: EvidenceEventV1, epoch = watermark, itemId = ev.ref): TextbookMasteryEvidenceAnchor => ({
  submission: {
    id: ev.ref as ReturnType<typeof id>,
    rev: ev.rev as ReturnType<typeof use>['rev'],
    learner,
    type: 'activity.workbookAttempt',
    mode: 'following',
    accessEpoch: epoch,
  },
  question: { ...use(90, 'content.asset'), accessEpoch: epoch },
  itemId,
  href: `/${ev.ref}`,
  recordedAt: epoch,
  basis: [],
});
const sliceOf = (
  s: TextbookMasteryScope,
  events: readonly EvidenceEventV1[],
  omissions: CanonicalEvidenceSliceV1['omissions'] = [],
): CanonicalEvidenceSliceV1 => ({
  clock_watermark: s.clockWatermark,
  as_of_at: s.asOf,
  events,
  omissions,
  constraints: { budget_min: null, locks: [], deadlines: [] },
  candidate_pool: [],
});

const host = (events: readonly EvidenceEventV1[], omissions: CanonicalEvidenceSliceV1['omissions'] = [], deny = '') => {
  const counts = { derive: 0, reopen: 0 };
  const evidenceFor = (ids: readonly string[]) => ({
    completeConceptIds: ids,
    anchors: events.map(ev => anchor(ev)),
    slice: sliceOf(scope, events, omissions),
  });
  return {
    counts,
    evidenceFor,
    evaluator: {
      methodVersion: defaultRetentionMethod,
      async evaluate(slice: CanonicalEvidenceSliceV2): Promise<CognitionOutput> {
        counts.derive++;
        return {
          method_version: defaultRetentionMethod,
          state_vector: slice.events
            .filter(ev => ev.concept_ids.length && ev.help_level === 'independent' && ev.outcome !== 'unknown')
            .map(ev => ({
              state: 'known',
              concept_id: ev.concept_ids[0]!,
              item_novelty: ev.item_novelty,
              representation: null,
              context: null,
              method: ev.method ?? null,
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
    },
  };
};

it('maps states, evidence, proof witnesses and deduped nodes with zero N+1', async () => {
  const prior = event('solid', 4, 'correct', 'independent', '2026-01-01T00:00:00.000Z', 'isomorphic');
  const { counts, evidenceFor, evaluator } = host([
    prior,
    event('solid', 1, 'correct'),
    event('fading', 2, 'correct'),
    event('weak', 3, 'incorrect'),
  ]);
  const batch = evidenceFor(['solid', 'fading', 'weak', 'unknown']);
  batch.anchors[0] = { ...anchor(prior), question: use(91, 'content.asset') };
  const view = await projectGraphConceptMastery(
    {
      ...scope,
      concepts: [
        { conceptId: 'solid', proof: [use(80, 'content.asset')] },
        { conceptId: 'solid', witness: use(80, 'content.asset') },
        { conceptId: 'fading' },
        { conceptId: 'weak' },
        { conceptId: 'unknown' },
      ],
    },
    batch,
    evaluator,
  );
  expect(counts).toEqual({ derive: 1, reopen: 1 });
  expect(
    view.concepts.map(c => [
      c.conceptId,
      c.status,
      c.retrievability,
      c.independentAttempts,
      c.lastEvidenceAt,
      c.recentEvidenceRefs.length,
    ]),
  ).toEqual([
    ['solid', 'solid', 0.8, 2, asOf, 2],
    ['fading', 'fading', 0.5, 1, asOf, 1],
    ['weak', 'weak', 0.45, 1, asOf, 1],
    ['unknown', 'unknown', null, 0, null, 0],
  ]);
  expect(view.concepts[0]!.recentEvidenceRefs[0]).toMatchObject({ itemId: id(1), href: `/${id(1)}` });
});

it('MAN-349 已授权混淆边使实测相邻概念产生双轨干扰，孤立概念保持静默', async () => {
  const ids = [id(10), id(11), id(12)];
  const batch = host(ids.map((kc, i) => event(kc, i + 1, 'correct'))).evidenceFor(ids);
  const baseEdge = {
    id: id(80), rev: use(80, 'content.knowledgeEdge').rev, kind: 'confusable' as const, fromId: ids[0]!, toId: ids[1]!,
    confidence: 1, verified: true, verificationMethod: 'manual', scope: 'study', sourceRefs: [],
  };
  expect(graphMasteryConceptGraph(ids, [
    { ...baseEdge, weight: 0, confidence: null },
    { ...baseEdge, id: id(81), kind: 'contrasts_with', fromId: ids[1]!, toId: ids[2]!, confidence: 0.35 },
    { ...baseEdge, id: id(82), fromId: ids[0]!, toId: ids[2]!, confidence: null },
  ]).edges.map(e => e.weight)).toEqual([0, 0.35, 0.8]);
  const concept_graph = graphMasteryConceptGraph(ids, [baseEdge]);
  const python = createPythonDeriverHost();
  try {
    const graph = await projectGraphConceptMastery(
      { ...scope, concepts: ids.map(conceptId => ({ conceptId })) },
      { ...batch, slice: { ...batch.slice, concept_graph } },
      { methodVersion: defaultRetentionMethod, reopen: async refs => refs, evaluate: async slice => {
        const out = await python.derive(method.deriver, slice);
        return out.kind === 'ok' && out.outcome.kind === 'value' ? out.outcome.value as CognitionOutput : null;
      } },
    );
    expect(graph.concepts.map(c => [c.beliefState, c.interferenceKind])).toEqual([
      ['observed', 'retrieval'], ['observed', 'retrieval'], ['observed', undefined],
    ]);
  } finally { await python.close(); }
});

it('fails closed for non-independent, omitted, revoked, future-epoch or foreign-learner evidence', async () => {
  const { evidenceFor, evaluator } = host(
    [
      event('helped', 1, 'correct', 'hinted'),
      event('omitted', 2, 'correct'),
      event('revoked', 3, 'correct'),
      event('future', 4, 'correct'),
    ],
    [{ ref: { id: id(2), rev: 1 }, reason: 'withheld' }],
    use(3, 'activity.workbookAttempt').id,
  );
  const view = await projectGraphConceptMastery(
    {
      ...scope,
      concepts: [
        { conceptId: 'helped' },
        { conceptId: 'omitted' },
        { conceptId: 'revoked' },
        { conceptId: 'future', witness: { ...use(81, 'content.asset'), accessEpoch: '11' as Tick } },
        { conceptId: 'foreign', witness: { ...use(82, 'content.asset'), learner: 'other' as LearnerId } },
      ],
    },
    evidenceFor(['helped', 'omitted', 'revoked']),
    evaluator,
  );
  expect(view.concepts.map(c => [c.status, c.retrievability, c.independentAttempts, c.recentEvidenceRefs])).toEqual(
    Array(5).fill(['unknown', null, 0, []]),
  );
});

it('projects real Python cognition@6.1 mastery on Postgres and hides revoked nodes', { timeout: 20_000 }, () =>
  withLearnerDatabase(
    learner,
    async db => {
      const python = createPythonDeriverHost();
      try {
        const apply = factWriter(db, { learner, purpose: 'teaching' });
        const nodeW = use(85, 'content.asset'),
          subW = use(5, 'activity.workbookAttempt'),
          qW = use(90, 'content.asset');
        await apply([seed(nodeW, ['teaching']), seed(subW, ['teaching']), seed(qW, ['teaching'])], 40);
        const epochs = new Map<string, string>(
          (
            await db.query<{ id: string; access_epoch: string }>('SELECT id, access_epoch FROM facts WHERE learner_id=$1', [learner])
          ).rows.map(r => [r.id, String(r.access_epoch)]),
        );
        const live = (ref: BusWitness) => ({ ...ref, accessEpoch: epochs.get(ref.id) as Tick });
        const ev = event('c-live', 5, 'incorrect', 'independent', '2026-01-01T12:00:00.000Z');
        const liveAnchor: TextbookMasteryEvidenceAnchor = {
          ...anchor(ev, epochs.get(subW.id) as Tick),
          submission: live(subW),
          question: live(qW),
          recordedAt: epochs.get(subW.id) as Tick,
        };
        const req = { ...scope, clockWatermark: '999999999' as Tick, concepts: [{ conceptId: 'c-live', proof: [live(nodeW)] }] };
        const run = () =>
          db.snapshot({ learner }, tx =>
            projectGraphConceptMastery(
              req,
              { completeConceptIds: ['c-live'], anchors: [liveAnchor], slice: sliceOf(req, [ev]) },
              {
                methodVersion: defaultRetentionMethod,
                evaluate: async slice => {
                  const out = await python.derive(method.deriver, slice);
                  return out.kind === 'ok' && out.outcome.kind === 'value' ? (out.outcome.value as CognitionOutput) : null;
                },
                reopen: async refs => {
                  const reader = snapshotFactReaders(tx)('teaching', () => true);
                  await reader.preloadFollowing(refs.map(r => r.id));
                  const opened: BusWitness[] = [];
                  for (const ref of refs) if (await readable(() => reader.reopen(ref))) opened.push(ref);
                  return opened;
                },
              },
            ),
          );
        const before = await run();
        expect(before.concepts[0]).toMatchObject({ conceptId: 'c-live', status: 'weak', independentAttempts: 1 });
        expect(before.concepts[0]!.retrievability).toBeTypeOf('number');
        await apply([{ kind: 'set_purpose', id: nodeW.id, expectedRev: 1 as Revision, purpose: ['storage'] }], 41);
        expect((await run()).concepts[0]).toMatchObject({
          conceptId: 'c-live',
          status: 'unknown',
          retrievability: null,
          independentAttempts: 0,
          recentEvidenceRefs: [],
        });
      } finally {
        await python.close();
      }
    },
    { postgres: Boolean(testDatabaseUrl) },
  ),
);

it('trim keeps evidence and edge components with identical cognition propagation', { timeout: 20_000 }, async () => {
  const ids = Array.from({ length: 1500 }, (_, i) => `c-${i}`);
  const evidence = new Set(ids.slice(0, 20));
  const edges = [
    { from_kc_id: ids[0]!, to_kc_id: ids[1]!, kind: 'confuses_with' as const, weight: 0.8, verified: true,
      ref: { id: 'e0', rev: 1 } },
    { from_kc_id: ids[21]!, to_kc_id: ids[2]!, kind: 'subskill_of' as const, weight: 0.8, verified: true,
      ref: { id: 'e1', rev: 1 } },
    { from_kc_id: ids[21]!, to_kc_id: ids[22]!, kind: 'prereq_of' as const, weight: 0.8, verified: true,
      ref: { id: 'e2', rev: 1 } },
  ];
  const full = { nodes: ids.map(kc_id => ({ kc_id, kli_profile: 'procedural_fluency' as const })), edges };
  const trimmed = trimConceptGraphNodes(full, evidence);
  expect(trimmed.nodes.map(node => node.kc_id)).toEqual([...evidence, ids[21], ids[22]]);
  expect(Buffer.byteLength(JSON.stringify(trimmed)))
    .toBeLessThan(Buffer.byteLength(JSON.stringify(full)) / 10);
  const fiveK = { nodes: Array.from({ length: 5000 }, (_, i) => ({
    kc_id: `b-${i}`, kli_profile: 'procedural_fluency' as const,
  })), edges: [] };
  const cutFiveK = trimConceptGraphNodes(fiveK, new Set(['b-0']));
  expect(cutFiveK.nodes).toEqual([{ kc_id: 'b-0', kli_profile: 'procedural_fluency' }]);
  expect(Buffer.byteLength(JSON.stringify(cutFiveK)))
    .toBeLessThan(Buffer.byteLength(JSON.stringify(fiveK)) / 20);
  const events = [mkEv('a0', [ids[0]!]), mkEv('a1', [ids[1]!]), mkEv('a2', [ids[2]!])];
  const derived = graphMasteryConceptGraph(ids, [{
    id: id(80), rev: use(80, 'content.knowledgeEdge').rev, kind: 'confusable' as const,
    fromId: ids[0]! as FactId, toId: ids[1]! as FactId, confidence: 1, verified: true,
    verificationMethod: 'manual', scope: 'study', sourceRefs: [],
  }], evidence);
  expect(derived.nodes).toHaveLength(20);
  const python = createPythonDeriverHost();
  try {
    const run = async (graph: NonNullable<CanonicalEvidenceSliceV2['concept_graph']>) => {
      const out = await python.derive('learner/cognition@6.1', mkSlice({ concept_graph: graph, events }));
      expect(out.kind).toBe('ok');
      if (out.kind !== 'ok' || out.outcome.kind !== 'value') throw new Error('missing value');
      return out.outcome.value as CognitionOutput;
    };
    const [fullOut, cutOut] = await Promise.all([run(full), run(trimmed)]);
    const byKc = (out: CognitionOutput) => new Map((out.beliefs_v2 ?? []).map(b => [b.kc_id, b]));
    const fullBeliefs = byKc(fullOut);
    const cutBeliefs = byKc(cutOut);
    expect(cutBeliefs.size).toBe(trimmed.nodes.length);
    for (const node of trimmed.nodes) expect(cutBeliefs.get(node.kc_id)).toEqual(fullBeliefs.get(node.kc_id));
    expect(cutBeliefs.get(ids[21]!)).toMatchObject({ state: 'prior_belief' });
    expect(cutOut.state_vector).toEqual(fullOut.state_vector);
  } finally { await python.close(); }
});

it('derives full non-unknown mastery beyond 256KB with the default host', { timeout: 20_000 }, async () => {
  const python = createPythonDeriverHost();
  try {
    const concepts = Array.from({ length: 5000 }, (_, i) => `kc-${i}`);
    const events = concepts.slice(0, 5).map((kc, i) => mkEv(`m${i}`, [kc]));
    const slice = mkSlice({
      concept_graph: { nodes: concepts.map(kc_id => ({ kc_id, kli_profile: 'procedural_fluency' })), edges: [] },
      events,
    });
    expect(Buffer.byteLength(JSON.stringify(slice))).toBeGreaterThan(256 * 1024);
    const result = await python.derive('learner/cognition@6.1', slice);
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok' || result.outcome.kind !== 'value') throw new Error('missing value');
    expect((result.outcome.value as CognitionOutput).beliefs_v2?.filter(b => b.state !== 'unknown')).toHaveLength(5);
  } finally { await python.close(); }
});

it('falls back safely when the deriver fails and never resurrects revoked evidence', async () => {
  const [allowedId, revokedId] = ['c-allowed', 'c-revoked'];
  const prior = event(allowedId, 20, 'correct', 'independent', '2026-01-01T00:00:00.000Z');
  const allowedEvent = event(allowedId, 21, 'correct');
  const revokedEvent = event(revokedId, 22, 'correct');
  const batch = {
    completeConceptIds: [allowedId, revokedId],
    anchors: [{ ...anchor(prior), question: use(91, 'content.asset') }, anchor(allowedEvent), anchor(revokedEvent)],
    slice: sliceOf(scope, [prior, allowedEvent, revokedEvent]),
  };
  const view = await projectGraphConceptMastery(
    {
      ...scope,
      concepts: [{ conceptId: allowedId }, { conceptId: revokedId }],
      fallback: { forecasts: [
        { conceptId: allowedId as FactId, effectiveTick: watermark, observedThrough: watermark,
          probability: 0.77, basisRefs: [] },
        { conceptId: revokedId as FactId, effectiveTick: watermark, observedThrough: watermark,
          probability: 0.99, basisRefs: [] },
      ] },
    },
    batch,
    {
      methodVersion: defaultRetentionMethod,
      evaluate: async () => ({ kind: 'failed', reason: 'deriver input exceeds the protocol limit' }),
      reopen: async refs => refs.filter(ref => ref.id !== revokedEvent.ref),
    },
  );
  expect(view.derivationUnavailable).toBe(true);
  expect(view.concepts.find(c => c.conceptId === allowedId)).toMatchObject({
    status: 'solid', retrievability: 0.77, independentAttempts: 2,
  });
  expect(view.concepts.find(c => c.conceptId === revokedId)).toMatchObject({
    status: 'unknown', retrievability: null, independentAttempts: 0, recentEvidenceRefs: [],
  });
});

it('textbook mastery falls back on deriver failure while revoked evidence stays unknown', async () => {
  const conceptId = id(82);
  const ev = event(conceptId, 31, 'correct');
  const request = {
    ...scope,
    blocks: [{
      blockId: 'b',
      page: use(80, 'content.textbookPage'),
      concepts: [{ conceptId, edge: use(81, 'content.knowledgeEdge'), basis: [use(82, 'content.asset')] }],
    }],
  };
  const evidence = { completeConceptIds: [conceptId], anchors: [anchor(ev)], slice: sliceOf(scope, [ev]) };
  const evaluator = {
    methodVersion: defaultRetentionMethod,
    evaluate: async () => ({ kind: 'failed' as const, reason: 'python deriver timed out' }),
    reopen: async (refs: readonly BusWitness[]) => refs.filter(ref => ref.id !== ev.ref),
  };
  const allowed = await projectTextbookMastery(request, evidence, { ...evaluator, reopen: async refs => refs });
  expect(allowed.blocks[0]?.concepts[0]?.state).not.toBe('unknown');
  const denied = await projectTextbookMastery(request, evidence, evaluator);
  expect(denied.blocks[0]?.concepts[0]).toMatchObject({ conceptId, state: 'unknown' });
});

it('trim keeps implicit edge endpoints and candidate, criteria and auxiliary concepts', async () => {
  const implicit = {
    nodes: [{ kc_id: 'a', kli_profile: 'procedural_fluency' as const }],
    edges: [{ from_kc_id: 'ghost-a', to_kc_id: 'ghost-b', kind: 'prereq_of' as const,
      weight: 0.5, verified: true, ref: { id: 'e9', rev: 1 } }],
  };
  expect(trimConceptGraphNodes(implicit, [])).toEqual({ nodes: [], edges: implicit.edges });
  const nodes = ['e0', 'e1', 'cand', 'crit', 'aux-kc', 'aux-crit'].map(kc_id => ({
    kc_id, kli_profile: 'procedural_fluency' as const,
  }));
  const main = { ...event('crit', 41, 'correct'), criteria: [mkCrit('c1', ['crit'])] };
  const aux = {
    ...event('aux-kc', 42, 'correct', 'hinted'), fact_ref: { id: id(42), rev: 1 },
    attribution_status: 'single_kc_fallback', criteria: [mkCrit('ac1', ['aux-crit'])],
  } as unknown as EvidenceEventV2;
  const batch = {
    completeConceptIds: nodes.map(node => node.kc_id),
    anchors: [anchor(main as EvidenceEventV1)],
    slice: mkSlice({
      concept_graph: { nodes, edges: [] },
      events: [main as never],
      candidate_pool: [{ ref: 'cand', concept_ids: ['cand'], item_novelty: 'same', est_min: 1 } as never],
    }) as unknown as CanonicalEvidenceSliceV2,
    auxiliaryEvidence: [{
      event: aux, witnesses: [use(91, 'activity.interactiveCheck'), use(92, 'activity.studyTurn')],
    }],
  };
  let captured: CanonicalEvidenceSliceV2 | undefined;
  await projectGraphConceptMastery(
    { ...scope, concepts: nodes.map(node => ({ conceptId: node.kc_id })) },
    batch,
    { methodVersion: defaultRetentionMethod, reopen: async refs => refs,
      evaluate: async slice => { captured = slice; return { kind: 'failed', reason: 'timeout' }; } },
  );
  expect(captured?.concept_graph?.nodes.map(node => node.kc_id)).toEqual(['aux-crit', 'aux-kc', 'cand', 'crit']);
});

it('fallback drops every attempt of a partially revoked concept and reports unavailable', async () => {
  const concept = 'c-partial';
  const first = event(concept, 51, 'correct');
  const second = event(concept, 52, 'correct');
  const batch = {
    completeConceptIds: [concept], anchors: [anchor(first), anchor(second)],
    slice: sliceOf(scope, [first, second]),
  };
  const view = await projectGraphConceptMastery(
    { ...scope, concepts: [{ conceptId: concept }] },
    batch,
    {
      methodVersion: defaultRetentionMethod,
      evaluate: async () => ({ kind: 'failed', reason: 'timeout' }),
      reopen: async refs => refs.filter(ref => ref.id !== second.ref),
    },
  );
  expect(view.concepts[0]).toMatchObject({
    conceptId: concept, status: 'unknown', retrievability: null, independentAttempts: 0,
    recentEvidenceRefs: [], reason: 'unavailable',
  });
});

it('fallback refuses when auxiliary witnesses are revoked', async () => {
  const concept = 'c-aux';
  const main = event(concept, 53, 'correct');
  const aux = {
    ...event(concept, 54, 'correct', 'hinted'), fact_ref: { id: id(54), rev: 1 },
    attribution_status: 'single_kc_fallback',
  } as unknown as EvidenceEventV2;
  const witnesses = [use(91, 'activity.interactiveCheck'), use(92, 'activity.studyTurn')];
  const batch = {
    completeConceptIds: [concept], anchors: [anchor(main)], slice: sliceOf(scope, [main]),
    auxiliaryEvidence: [{ event: aux, witnesses }],
  };
  const view = await projectGraphConceptMastery(
    { ...scope, concepts: [{ conceptId: concept }] },
    batch,
    {
      methodVersion: defaultRetentionMethod,
      evaluate: async () => ({ kind: 'failed', reason: 'timeout' }),
      reopen: async refs => refs.filter(ref => ref.id !== witnesses[1]!.id),
    },
  );
  expect(view.concepts[0]).toMatchObject({
    conceptId: concept, status: 'unknown', independentAttempts: 0, recentEvidenceRefs: [],
  });
});

it('fallback rejects forecasts outside authorized attempt coverage or with denied basis refs', async () => {
  const [a, b, c] = ['c-a', 'c-b', 'c-c'];
  const ea = event(a, 61, 'correct');
  const eb = event(b, 62, 'correct');
  const ec = event(c, 63, 'correct');
  const batch = {
    completeConceptIds: [a, b, c], anchors: [anchor(ea), anchor(eb), anchor(ec)],
    slice: sliceOf(scope, [ea, eb, ec]),
  };
  const view = await projectGraphConceptMastery(
    {
      ...scope,
      concepts: [{ conceptId: a }, { conceptId: b }, { conceptId: c }],
      fallback: { forecasts: [
        { conceptId: a as FactId, effectiveTick: watermark, observedThrough: '20' as Tick,
          probability: 0.55, basisRefs: [] },
        { conceptId: b as FactId, effectiveTick: watermark, observedThrough: watermark,
          probability: 0.55, basisRefs: [{ id: id(999), rev: 1 as Revision, type: 'activity.workbookAttempt' }] },
        { conceptId: c as FactId, effectiveTick: watermark, observedThrough: watermark,
          probability: 0.55, basisRefs: [{ id: id(63), rev: 1 as Revision, type: 'activity.workbookAttempt' }] },
      ] },
    },
    batch,
    {
      methodVersion: defaultRetentionMethod,
      evaluate: async () => ({ kind: 'failed', reason: 'timeout' }),
      reopen: async refs => refs,
    },
  );
  expect(view.concepts.find(node => node.conceptId === a)?.retrievability).toBeNull();
  expect(view.concepts.find(node => node.conceptId === b)?.retrievability).toBeNull();
  expect(view.concepts.find(node => node.conceptId === c)?.retrievability).toBe(0.55);
});

it('textbook fallback drops all attempts when one witness is revoked', async () => {
  const conceptId = id(83);
  const first = event(conceptId, 71, 'correct');
  const second = event(conceptId, 72, 'correct');
  const request = {
    ...scope,
    blocks: [{
      blockId: 'b',
      page: use(80, 'content.textbookPage'),
      concepts: [{ conceptId, edge: use(81, 'content.knowledgeEdge'), basis: [use(83, 'content.asset')] }],
    }],
  };
  const evidence = {
    completeConceptIds: [conceptId], anchors: [anchor(first), anchor(second)],
    slice: sliceOf(scope, [first, second]),
  };
  const view = await projectTextbookMastery(request, evidence, {
    methodVersion: defaultRetentionMethod,
    evaluate: async () => ({ kind: 'failed', reason: 'timeout' }),
    reopen: async refs => refs.filter(ref => ref.id !== second.ref),
  });
  expect(view.blocks[0]?.concepts[0]).toMatchObject({ conceptId, state: 'unknown' });
});
