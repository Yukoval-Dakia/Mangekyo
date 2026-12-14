import assert from 'node:assert/strict';
import type { Revision } from '../../../../kernel/src/declarations/index.ts';
import type { Directive } from '../../../../kernel/src/pipeline-contracts.ts';
import {
  estimateScoutTokens,
  noop,
  paidScoutInput,
  researchDecision,
  response,
  reviewAction,
  scoutTokenCeiling,
} from '../../../../modules/companion/views/research-triage-policy.ts';
import { decideScoutWork, type ScoutWork } from '../../../../modules/plan/views/scout-work.ts';
import { refusalBoundary, selectUndoReview } from '../../../../modules/learner/views/cognition.ts';
import { pythonLines } from '../../../python-deriver/test/worker.ts';
import type { InterventionPair } from '../../../../modules/learner/views/intervention-lift.ts';
import { ref as assessmentRef } from '../../../../modules/learner/test/facts.ts';
import { firstTurnJitMessages } from '../../first-turn-jit.ts';
import type { GoldenScenario } from '../../golden-regression.ts';
import { command, following, ref, withGoldenBus } from './bus.ts';
import { tokenBaseline } from './token-baseline.ts';

const now = '2026-01-16T00:00:00.000Z';
const target = ref(1);
const work = (goal: string, family: ScoutWork['family'], overrides: Partial<ScoutWork> = {}): ScoutWork => ({
  ref: target, goal, intent_key: `${goal}/${target}`, family, autonomyTier: 2,
  priority: family === 'maintenance' ? 'P1' : 'P0', ...overrides,
});
const exam = work('exam_gap', 'prep');
const warm = work('backfill', 'maintenance');
const scoutCards: Record<ScoutWork['family'], string> = {
  reactive: '高信心错答需要定向复习。',
  prep: '按考纲缺口、题量和遗忘水位备课。',
  maintenance: '维护遵守配额，学习时让路。',
  deep_analyst: '证据不足时交给深度分析。',
};
type Input = Partial<Parameters<typeof decideScoutWork>[0]>;

function prepare(input: Input) {
  const request = {
    now, carePaused: false, foregroundActive: false, maintenanceBudget: 2, obsolete: [], candidates: [], directives: [],
    ...input,
  };
  const families = [...new Set(request.candidates.map(candidate => candidate.family))];
  const counts = ['forgetting', 'review', 'exam_gap', 'supply', 'backfill', 'gardening']
    .map(goal => request.candidates.filter(work => work.goal === goal).length);
  const snapshot = {
    radar: [[], ...counts, { work: request.obsolete, stock: 0 }],
    memo: [],
    digest: '学习水位已更新。',
    cards: families.map(family => scoutCards[family]),
    foreground: request.foregroundActive,
    maintenanceBudget: request.maintenanceBudget,
  };
  const tokens = estimateScoutTokens(JSON.stringify(snapshot));
  return { snapshot, tokens, decision: decideScoutWork(request) };
}

function scout(name: string, input: Input, expected: object, verify?: () => void | Promise<void>): GoldenScenario {
  return {
    name, group: 'scout',
    async run() {
      const prepared = prepare(input);
      assert.partialDeepStrictEqual(prepared.decision, expected);
      const frame = prepared.snapshot;
      assert.equal((frame.radar).length, 8);
      assert.ok(frame.cards.length <= 2);
      for (const card of frame.cards) assert.ok(estimateScoutTokens(card) <= 150);
      await verify?.();
      return { tokens: {
        scout: { actual: prepared.tokens, baseline: tokenBaseline(name), ceiling: scoutTokenCeiling },
        jit: { actual: measureJit(), baseline: tokenBaseline('first-turn JIT'), ceiling: 800 },
      } };
    },
  };
}

function measureJit() {
  const evidence = { ref: target, rev: 1, text: '同分母才能相加。' };
  const frame = firstTurnJitMessages({
    version: 1,
    slots: {
      anchor: { version: evidence, draftDiff: evidence, uiState: evidence, shownHints: evidence },
      misconception: evidence,
      bridge: { note: evidence, oldMistake: evidence, masteredProblem: evidence },
      pedagogy: { playbooks: [evidence, evidence], refusal: evidence },
      rules: { rule: evidence, unpresentedSteps: evidence },
    },
    tokenizer: { countTextTokens: estimateScoutTokens, countInputTokens: messages => estimateScoutTokens(JSON.stringify(messages)) },
  }, { baseUrl: 'https://example.test/v1' });
  assert.equal((frame).length, 2);
  assert.deepEqual(Object.keys(JSON.parse(frame[1]!.content.split('\n')[2]!)).sort(), ['bridge']);
  return estimateScoutTokens(JSON.stringify(frame));
}

const upsert = (priority: 'P0' | 'P1', family: string, autonomy = 'green', id = target) =>
  ({ kind: 'upsert_work', autonomy, work: { ref: id, priority, family } });
const refusal = {
  category: 'directive', kind: 'refusal', text: '别主动安排这项考纲练习。', scope: null,
  evidence_refs: [target], sticky: true, validFrom: now, validTo: null, recordedAt: now, supersededAt: null,
  refusal: refusalBoundary({ goal: 'exam_gap', intent_key: `exam_gap/${target}`, reopen_condition: { kind: 'learner_request' } }),
} satisfies Directive<unknown, unknown>;

const undoTraces = Array.from({ length: 20 }, (_, i) => ({
  skillId: 'review', undoToken: command(i + 1), appliedAt: '2026-01-03T00:00:00.000Z',
  rolledBackAt: i < 4 ? '2026-01-15T00:00:00.000Z' : null,
}));

function verifyLift() {
  const identity = { playbookId: ref(90), version: 1 as Revision, strategyId: 'find-common-denominator' };
  const assess = (independence: 'independent' | 'assisted', novelty: 'isomorphic' | 'transfer' | 'same') => {
    const interventions = Array.from({ length: 14 }, (_, i): InterventionPair => {
      const basis = { comparisonKey: 'fraction/rubric/v1', independence: 'independent', novelty: 'transfer' } as const;
      return {
        ...identity,
        intervention: assessmentRef(i * 3 + 1),
        deliveredAt: '2026-01-02T00:00:00.000Z',
        plannedBaselineItem: 'pre',
        plannedPosttestItem: 'post',
        comparisonKey: basis.comparisonKey,
        baseline: {
          ...basis,
          submission: assessmentRef(i * 3 + 2),
          item: 'pre',
          occurredAt: '2026-01-01T00:00:00.000Z',
          score: 0,
        },
        posttest: {
          ...basis,
          submission: assessmentRef(i * 3 + 3),
          item: 'post',
          occurredAt: '2026-01-05T00:00:00.000Z',
          score: 1,
          independence,
          novelty,
        },
      };
    });
    return {
      id: independence + '-' + novelty,
      deriver: 'learner/intervention-lift@1',
      input: { ...identity, asOf: now, interventions },
    };
  };
  const requests = [
    assess('independent', 'transfer'), assess('independent', 'isomorphic'),
    assess('assisted', 'transfer'), assess('independent', 'same'),
  ];
  const outcomes = pythonLines(['worker.py'], requests);
  assert.equal(outcomes.length, requests.length);
  for (const [i, { id }] of requests.entries()) {
    const value = i < 2 ? { kind: 'value', value: { verdict: 'positive', eligible: 14 } } : { kind: 'unknown' };
    assert.partialDeepStrictEqual(outcomes[i], { id, value });
  }
}

export const scoutScenarios = [
  scout('quiet healthy state', {}, { kind: 'noop', reason: 'quiet' }, () => {
    const snapshot = {
      facts: {},
      todos: {},
      events: {},
      inventory: {},
      forecasts: {},
      work: {},
      memos: {},
      signals: {},
      chain: null,
      budget: null,
    };
    assert.equal(researchDecision({ snapshot, action: undefined }, JSON.stringify(response(noop))), 'noop');
    const candidate = { subject: '数学', wrong_item: 'q1' };
    assert.equal(paidScoutInput(candidate, reviewAction(target))?.menu.length, 2);
    assert.equal(paidScoutInput({ ...candidate, subject: '数'.repeat(1000) }, reviewAction(target)), undefined);
    assert.deepEqual(prepare({ candidates: [exam], carePaused: true }).decision, { kind: 'noop', reason: 'care_paused' });
  }),
  scout('exam gap', { candidates: [exam] }, upsert('P0', 'prep')),
  scout('zero question inventory', { candidates: [work('supply', 'prep')] }, upsert('P0', 'prep')),
  scout('forgetting crossing in 24h', { candidates: [work('forgetting', 'prep')] }, upsert('P0', 'prep')),
  scout('high-confidence wrong answer', {
    candidates: [work('review', 'reactive', { ref: ref(2) }), exam],
  }, upsert('P0', 'reactive', 'green', ref(2))),
  scout('P1 capped at twenty percent', { candidates: [warm], maintenanceBudget: 1 }, upsert('P1', 'maintenance'), () => {
    assert.deepEqual(prepare({ candidates: [warm], maintenanceBudget: 0 }).decision, { kind: 'noop', reason: 'budget' });
  }),
  scout('foreground defers P1', { foregroundActive: true, candidates: [warm] }, { kind: 'noop', reason: 'foreground_active' }, () => {
    assert.partialDeepStrictEqual(prepare({ foregroundActive: true, candidates: [warm, exam] }).decision, upsert('P0', 'prep'));
  }),
  scout('obsolete work cancelled', { obsolete: [target] }, { kind: 'cancel_work', ref: target }),
  scout('ambiguity escalates directly', { candidates: [work('investigate', 'deep_analyst')] }, upsert('P0', 'deep_analyst')),
  scout('directive matches exact goal and intent', { candidates: [exam], directives: [refusal] }, { kind: 'noop' }, () => {
    assert.partialDeepStrictEqual(
      prepare({ candidates: [exam], directives: [refusal], learnerRequestedIntent: refusal.refusal.intent_key }).decision,
      upsert('P0', 'prep'),
    );
    assert.partialDeepStrictEqual(
      prepare({ candidates: [exam], directives: [{ ...refusal, refusal: { ...refusal.refusal, intent_key: 'other' } }] }).decision,
      upsert('P0', 'prep'),
    );
  }),
  scout('green commits with undo token', { candidates: [exam] }, upsert('P0', 'prep'), () =>
    withGoldenBus(async ({ bus }) => {
      const result = await bus.mutateSafe!({ id: command(21), type: 'note.record', input: { id: target, text: '分数备课' } });
      assert.partialDeepStrictEqual(result, { ok: true, autonomy: 'green', undoToken: command(21), receipt: { state: 'done' } });
      assert.deepEqual((await bus.resolve([following(target)], 'full')).items, [{ text: '分数备课' }]);
    }),
  ),
  scout(
    'yellow opens gardening proposal',
    { candidates: [work('gardening', 'maintenance', { gardening: true })] },
    upsert('P1', 'maintenance', 'yellow'),
    () =>
      withGoldenBus(async ({ bus, write }) => {
        await write(21, 'note.record', { id: target, text: '本人原文' });
        const result = await bus.mutateSafe!({
          id: command(22),
          type: 'note.correct',
          input: { id: target, rev: 1, text: '提议' },
        });
        assert.partialDeepStrictEqual(result, { ok: true, autonomy: 'yellow', receipt: { state: 'proposed' } });
        assert.deepEqual((await bus.resolve([following(target)], 'full')).items, [{ text: '本人原文' }]);
      }),
  ),
  scout(
    'red requires confirmation',
    { candidates: [work('merge', 'maintenance', { autonomyTier: 3 })] },
    upsert('P1', 'maintenance', 'red'),
    () =>
      withGoldenBus(async ({ bus, write }) => {
        await write(21, 'note.record', { id: target, text: '本人原文' });
        const result = await bus.mutateSafe!({
          id: command(22),
          type: 'note.correct',
          autonomyTier: 3,
          input: { id: target, rev: 1, text: '红灯修改' },
        });
        assert.partialDeepStrictEqual(result, { ok: true, autonomy: 'red', confirmationRequired: true });
        assert.deepEqual((await bus.resolve([following(target)], 'full')).items, [{ text: '本人原文' }]);
      }),
  ),
  scout('one when_not candidate above 15% in 14d', {}, { kind: 'noop' }, () => {
    const below = undoTraces.map((trace, i) => (i === 3 ? { ...trace, rolledBackAt: null } : trace));
    assert.equal(selectUndoReview(below, new Map(), now), undefined);
    const expired = { ...undoTraces[0]!, undoToken: command(99), appliedAt: '2025-12-30T00:00:00.000Z' };
    assert.deepEqual(selectUndoReview([...undoTraces, undoTraces[0]!, expired], new Map(), now), {
      skillId: 'review',
      field: 'when_not',
      applied: 20,
      rolledBack: 4,
      asOf: now,
    });
    assert.equal(selectUndoReview(undoTraces, new Map([['review', now]]), now), undefined);
    const anotherSkill = undoTraces.map(trace => ({ ...trace, skillId: 'worksheet' }));
    assert.equal(selectUndoReview([...undoTraces, ...anotherSkill], new Map(), now)?.skillId, 'review');
    assert.equal(selectUndoReview([...undoTraces, ...anotherSkill], new Map([['review', now]]), now)?.skillId, 'worksheet');
  }),
  scout('only independent variant and transfer Lift verify', {}, { kind: 'noop' }, verifyLift),
] satisfies readonly GoldenScenario[];
