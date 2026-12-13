import { factWriter } from '../../kernel/test/fact-writer.ts';
import { expect, it } from 'vitest';
import type {
  BusWitness,
  CanonicalEvidenceSliceV1,
  CanonicalEvidenceSliceV2,
  EvidenceEventV1,
  EvidenceEventV2,
  LearnerId,
  Revision,
  Tick,
} from '@mangekyo/kernel';
import { readable } from '../../kernel/src/commands/fact-collection.ts';
import { snapshotFactReaders } from '../../kernel/src/commands/reads.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../kernel/test/learner-database.ts';
import { createPythonDeriverHost } from '../../executors/python-deriver/host.ts';
import { id, learner, seed, use } from './test/facts.ts';
import { masteryCrossing } from './views/mastery.ts';
import { projectGraphConceptMastery } from './views/graph-mastery.ts';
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

it('同一提交有显式题项时不按位置补齐缺失题项，重复锚点使整组不可用', async () => {
  const first = { ...event('a', 1, 'correct'), item_id: 'q2' };
  const second = event('b', 1, 'incorrect');
  const { evaluator, counts } = host([first, second]);
  const request = { ...scope, concepts: [{ conceptId: 'a' }, { conceptId: 'b' }] };
  const project = (items: string[]) =>
    projectGraphConceptMastery(
      request,
      {
        slice: sliceOf(scope, [first, second]),
        anchors: items.map(item => anchor(first, watermark, item)),
      },
      evaluator,
    );
  const view = await project(['q1', 'q2']);
  expect(view.concepts[0]?.recentEvidenceRefs[0]?.itemId).toBe('q2');
  expect(view.concepts[1]).toMatchObject({ status: 'unknown', independentAttempts: 0 });
  const ambiguous = await project(['q2', 'q2']);
  expect(ambiguous.concepts.map(c => c.status)).toEqual(['unknown', 'unknown']);
  expect(counts.derive).toBe(1);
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

it('keeps wide multi-novelty predictions fading and accepts narrow multi-item evidence', { timeout: 20_000 }, async ({
  onTestFinished,
}) => {
  const python = createPythonDeriverHost();
  onTestFinished(python.close);
  const asOfMulti = '2026-11-22T00:00:00.000Z';
  const runPy = (concepts: string[], events: readonly EvidenceEventV1[], anchors = events.map(ev => anchor(ev))) =>
    projectGraphConceptMastery(
      { ...scope, asOf: asOfMulti, concepts: concepts.map(conceptId => ({ conceptId })) },
      { completeConceptIds: concepts, anchors, slice: sliceOf({ ...scope, asOf: asOfMulti }, events) },
      {
        methodVersion: defaultRetentionMethod,
        evaluate: async slice => {
          const out = await python.derive(
            method.deriver,
            slice,
            method.deriver === 'learner/cognition@6.1' ? { priorBundle: 'builtin' } : undefined,
          );
          return out.kind === 'ok' && out.outcome.kind === 'value' ? (out.outcome.value as CognitionOutput) : null;
        },
        reopen: async refs => refs,
      },
    );
  const view = await runPy(
    ['c-prog', 'c-rep'],
    [
      event('c-prog', 11, 'incorrect', 'independent', '2026-11-10T10:00:00.000Z', 'same'),
      event('c-prog', 12, 'correct', 'independent', '2026-11-13T10:00:00.000Z', 'isomorphic'),
      event('c-prog', 13, 'correct', 'independent', '2026-11-18T10:00:00.000Z', 'isomorphic'),
      event('c-prog', 14, 'correct', 'independent', '2026-11-21T10:00:00.000Z', 'isomorphic'),
      event('c-rep', 15, 'incorrect', 'independent', '2026-11-10T10:00:00.000Z', 'isomorphic', 'graphical'),
      event('c-rep', 16, 'correct', 'independent', '2026-11-13T10:00:00.000Z', 'isomorphic', 'symbolic'),
      event('c-rep', 17, 'correct', 'independent', '2026-11-18T10:00:00.000Z', 'isomorphic', 'symbolic'),
      event('c-rep', 18, 'correct', 'independent', '2026-11-21T10:00:00.000Z', 'isomorphic', 'symbolic'),
    ],
  );
  expect(view.concepts[0]).toMatchObject({ conceptId: 'c-prog', status: 'fading', independentAttempts: 4 });
  expect(view.concepts[0]!.retrievability!).toBeGreaterThan(0.72);
  const [low, high] = view.concepts[0]!.masteryInterval!;
  expect(high - low).toBeGreaterThan(0.5);
  expect(view.concepts[1]).toMatchObject({ conceptId: 'c-rep', status: 'fading', independentAttempts: 4 });
  expect(view.concepts[1]!.retrievability!).toBeLessThan(view.concepts[0]!.retrievability!);

  const multiEvents = [
    event('c-multi', 21, 'incorrect', 'independent', '2026-11-10T10:00:00.000Z', 'isomorphic'),
    event('c-multi', 21, 'correct', 'independent', '2026-11-10T10:00:00.000Z', 'isomorphic'),
    event('c-multi', 22, 'correct', 'independent', '2026-11-15T10:00:00.000Z', 'isomorphic'),
    event('c-multi', 22, 'correct', 'independent', '2026-11-15T10:00:00.000Z', 'isomorphic'),
    event('c-multi', 23, 'correct', 'independent', '2026-11-21T10:00:00.000Z', 'isomorphic'),
    event('c-multi', 23, 'correct', 'independent', '2026-11-21T10:00:00.000Z', 'isomorphic'),
    event('c-dup-item', 24, 'correct', 'independent', '2026-11-18T10:00:00.000Z', 'isomorphic'),
    event('c-dup-item', 24, 'correct', 'independent', '2026-11-18T10:00:00.000Z', 'isomorphic'),
  ];
  const itemIds = ['q1', 'q2', 'q1', 'q2', 'q1', 'q2', 'q-same', 'q-same'];
  const multiView = await runPy(
    ['c-multi', 'c-dup-item'],
    multiEvents,
    multiEvents.map((ev, i) => anchor(ev, watermark, itemIds[i]!)),
  );
  expect(multiView.concepts[0]).toMatchObject({ conceptId: 'c-multi', status: 'solid', independentAttempts: 6 });
  expect(multiView.concepts[0]!.retrievability!).toBeGreaterThan(0.6);
  expect(multiView.concepts[0]!.recentEvidenceRefs[0]!.id).toBe(id(23));
  expect(multiView.concepts[1]).toMatchObject({
    conceptId: 'c-dup-item',
    status: 'unknown',
    retrievability: null,
    independentAttempts: 0,
  });
});

it.each([
  ['observed', true, true],
  ['observed', false, false],
  ['prior_belief', true, false],
  ['unknown', true, false],
] as const)('MAN-330 图谱只采用实测信念的集中练习标记 (%s, %s)', async (state, cramming_risk, visible) => {
  const { evidenceFor, evaluator } = host([event('solid', 1, 'correct')]);
  const control_state = {
    mu: 1, var: 1, sigma2: 1, mu_dot: 0, s_long: 1.2, s_short: 2, r_long: 0.8, r_short: 0.9,
    r_mrr: 0.6, i_enc: 1, i_ret: 1, n_indep: 3, max_interval_days: 0.2, cramming_risk, exam_urgency: 0,
  };
  const view = await projectGraphConceptMastery(
    { ...scope, concepts: [{ conceptId: 'solid' }] }, evidenceFor(['solid']), {
      ...evaluator,
      evaluate: async slice => ({
        ...await evaluator.evaluate(slice),
        beliefs_v2: [{ kc_id: 'solid', state, control_state }],
      }),
    },
  );
  expect(view.concepts[0]!.crammingRisk).toBe(visible ? true : undefined);
});

it('MAN-221 does not treat the dynamic review target as a 60 percent forecast', () => {
  const time = '2026-12-30T00:00:00Z';
  expect(masteryCrossing(time, 0.6)).toBe(time);
  for (const target of [undefined, 0.7, 0.5999, Number.NaN]) {
    expect(masteryCrossing(time, target)).toBeUndefined();
  }
  expect(masteryCrossing('invalid', 0.6)).toBeUndefined();
});

it.each([
  [0.66, [0.17, 0.95]],
  [0.66, [0.50, 0.90]],
  [0.90, [0.17, 0.95]],
] as const)('MAN-288 概念保持率 %f、区间 %j 时，窄区间作答轴不能单独使图谱显示已稳', async (r_now, interval) => {
  const { evidenceFor, evaluator } = host([event('solid', 1, 'correct')]);
  const view = await projectGraphConceptMastery(
    { ...scope, concepts: [{ conceptId: 'solid' }] },
    evidenceFor(['solid']),
    {
      ...evaluator,
      evaluate: async slice => ({
        ...await evaluator.evaluate(slice),
        beliefs_v2: [{ kc_id: 'solid', state: 'observed', r_now, interval }],
      }),
    },
  );
  expect(view.concepts[0]).toMatchObject({ status: 'fading', masteryInterval: interval });
});

it('MAN-299 独立冷测 interactive_check 入桶并匹配 state_vector，辅助与缺见证不污染独立掌握度', { timeout: 20_000 }, async ({
  onTestFinished,
}) => {
  const python = createPythonDeriverHost();
  onTestFinished(python.close);
  const checkEvent = (
    concept: string, n: number, outcome: 'correct' | 'incorrect', help: 'independent' | 'hinted',
  ): EvidenceEventV2 => ({
    ...event(concept, n, outcome, help, '2026-01-01T12:00:00.000Z', 'same'),
    fact_ref: { id: id(n), rev: 1 },
    attribution_status: 'single_kc_fallback',
    method: 'interactive_check',
  });
  const checkWitnesses = (n: number, turnN: number): readonly BusWitness[] => [
    { ...use(n, 'activity.interactiveCheck'), accessEpoch: watermark },
    { ...use(turnN, 'activity.studyTurn'), accessEpoch: watermark },
  ];
  const formal = event('c-mixed', 31, 'correct', 'independent', '2026-01-01T08:00:00.000Z', 'transfer');
  const formalWithHinted = event('c-formal-hinted', 37, 'correct', 'independent', '2026-01-01T08:00:00.000Z', 'transfer');
  const view = await projectGraphConceptMastery(
    {
      ...scope,
      concepts: [
        { conceptId: 'c-probe-only' },
        { conceptId: 'c-mixed' },
        { conceptId: 'c-formal-hinted' },
        { conceptId: 'c-hinted' },
        { conceptId: 'c-unwitnessed' },
      ],
    },
    {
      completeConceptIds: ['c-probe-only', 'c-mixed', 'c-formal-hinted', 'c-hinted', 'c-unwitnessed'],
      anchors: [anchor(formal), anchor(formalWithHinted)],
      slice: sliceOf(scope, [formal, formalWithHinted]),
      auxiliaryEvidence: [
        { event: checkEvent('c-probe-only', 32, 'incorrect', 'independent'), witnesses: checkWitnesses(32, 62) },
        { event: checkEvent('c-mixed', 33, 'correct', 'independent'), witnesses: checkWitnesses(33, 63) },
        { event: checkEvent('c-mixed', 34, 'incorrect', 'hinted'), witnesses: checkWitnesses(34, 64) },
        { event: checkEvent('c-formal-hinted', 38, 'incorrect', 'hinted'), witnesses: checkWitnesses(38, 68) },
        { event: checkEvent('c-hinted', 35, 'correct', 'hinted'), witnesses: checkWitnesses(35, 65) },
        {
          event: checkEvent('c-unwitnessed', 36, 'correct', 'independent'),
          witnesses: [{ ...use(36, 'activity.interactiveCheck'), accessEpoch: watermark }],
        },
      ],
    },
    {
      methodVersion: defaultRetentionMethod,
      evaluate: async slice => {
        const out = await python.derive(
          method.deriver,
          slice,
          method.deriver === 'learner/cognition@6.1' ? { priorBundle: 'builtin' } : undefined,
        );
        return out.kind === 'ok' && out.outcome.kind === 'value' ? (out.outcome.value as CognitionOutput) : null;
      },
      reopen: async refs => refs,
    },
  );
  expect(view.concepts[0]).toMatchObject({ conceptId: 'c-probe-only', status: 'weak', independentAttempts: 1 });
  expect(view.concepts[0]!.recentEvidenceRefs[0]).toMatchObject({
    id: id(32), type: 'activity.interactiveCheck', itemId: id(32), href: '/companion',
  });
  expect(view.concepts[1]).toMatchObject({ conceptId: 'c-mixed', independentAttempts: 2 });
  expect(view.concepts[1]!.status).not.toBe('unknown');
  expect(view.concepts[2]).toMatchObject({ conceptId: 'c-formal-hinted', independentAttempts: 1 });
  expect(view.concepts[2]!.status).not.toBe('unknown');
  expect(view.concepts[2]!.recentEvidenceRefs).toHaveLength(1);
  expect(view.concepts[2]!.recentEvidenceRefs[0]!.id).toBe(id(37));
  expect(view.concepts[3]).toMatchObject({ conceptId: 'c-hinted', status: 'unknown', independentAttempts: 0 });
  expect(view.concepts[4]).toMatchObject({ conceptId: 'c-unwitnessed', status: 'unknown', independentAttempts: 0 });
});
