import { factWriter } from '../../kernel/test/fact-writer.ts';
import { expect, it } from 'vitest';
import type {
  BusWitness,
  CanonicalEvidenceSliceV1,
  CanonicalEvidenceSliceV2,
  EvidenceEventV1,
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
import type { TextbookMasteryEvidenceAnchor, TextbookMasteryScope } from './views/textbook-mastery.ts';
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
  const { counts, evidenceFor, evaluator } = host([
    event('solid', 1, 'correct'),
    event('fading', 2, 'correct'),
    event('weak', 3, 'incorrect'),
  ]);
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
    evidenceFor(['solid', 'fading', 'weak', 'unknown']),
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
    ['solid', 'solid', 0.8, 1, asOf, 1],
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
