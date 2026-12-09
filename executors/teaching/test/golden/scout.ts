import assert from 'node:assert/strict';
import type { Revision } from '../../../../kernel/src/declarations/index.ts';
import type { Directive } from '../../../../kernel/src/pipeline-contracts.ts';
import { estimateScoutTokens, noop, paidScoutInput, researchDecision, response, reviewAction, scoutTokenCeiling } from '../../../../modules/companion/research-triage-policy.ts';
import { decideScoutWork, type ScoutWork } from '../../../../modules/plan/scout-work.ts';
import { refusalBoundary, selectUndoReview } from '../../../../modules/learner/views/cognition.ts';
import { evaluatePlaybookEffectiveness } from './playbook-effectiveness.ts';
import type { InterventionPair } from '../../../../modules/learner/intervention-lift.ts';
import { ref as assessmentRef } from '../../../../modules/learner/test/facts.ts';
import { firstTurnJitMessages } from '../../first-turn-jit.ts';
import { deriveDialoguePacingMode } from '../../../../modules/learner/autonomy-fading.ts';
import { isHypothesisBoundaryQuestion } from '../../../../modules/learner/curiosity-isolation.ts';
import { applySurfaceMask } from '../../../../modules/companion/learner-context-assembler.ts';
import {
  effectiveCompanionPersona, formatPersonaPrompt, isTemporaryFullSupportActive, parseCompanionPersona, PERSONA_REDLINE_SUFFIX,
  withTemporaryFullSupport,
} from '../../../../modules/companion/persona.ts';
import { resolveTurnPacingInput } from '../../../../runtime/host/companion/teach.ts';
import { composeCompanionDynamicPrompt, selectTeachingSkills } from '../../teaching-skills.ts';
import type { GoldenScenario } from '../../golden-regression.ts';
import { command, following, ref, withGoldenBus } from './bus.ts';
import { tokenBaseline } from './token-baseline.ts';

const now = '2026-01-16T00:00:00.000Z';
const later = '2026-01-17T00:00:00.000Z';
const target = ref(1);
const dayMs = 86_400_000;
const warm = { id: target, title: '分数', currentDeriverVersion: 1, targetDeriverVersion: 2, highFrequencyArchetype: true };
const exam = { examConcepts: [{ id: target, title: '分数', attemptCount: 0, inExamScope: true }] };
const scoutCards: Record<ScoutWork['family'], string> = {
  reactive: '高信心错答需要定向复习。',
  prep: '按考纲缺口、题量和遗忘水位备课。',
  maintenance: '维护遵守配额，学习时让路。',
  deep_analyst: '证据不足时交给深度分析。',
};
const short = (value: string, cap: number) => Array.from(value).slice(0, cap).join('');
type RadarStub = {
  readonly carePaused?: boolean;
  readonly highConfidenceMisses?: readonly { readonly attemptId: string }[];
  readonly examConcepts?: readonly { readonly id: string; readonly title: string; readonly attemptCount: number; readonly inExamScope?: boolean }[];
  readonly supplyConcepts?: readonly { readonly id: string; readonly title: string; readonly totalQuestionCount: number; readonly unexposedVariantCount: number; readonly activeChapter?: boolean }[];
  readonly derivationTargets?: readonly { readonly id: string; readonly title: string; readonly currentDeriverVersion: number; readonly targetDeriverVersion: number; readonly highFrequencyArchetype?: boolean }[];
  readonly kbEntropyRadar?: { readonly coarseConcepts?: readonly { readonly conceptId: string; readonly title: string; readonly linkedQuestionCount: number }[] };
};
type Input = Omit<Partial<Parameters<typeof decideScoutWork>[0]>, 'candidates' | 'carePaused' | 'maintenanceBudget'> & {
  readonly radar?: RadarStub;
  readonly forgetting?: readonly { ref: string; crossingAt: string }[];
  readonly ambiguousRef?: string;
  readonly requestedWork?: ScoutWork;
  readonly backgroundSlots?: number;
  readonly maintenanceUsed?: number;
  readonly inFlight?: readonly string[];
  readonly inventoryCount?: number;
  readonly fragile?: readonly string[];
  readonly memo?: readonly { text: string; expiresAt: string }[];
  readonly digest?: string;
};
function prepare({ radar = {}, ...rest }: Input) {
  const input = {
    now, foregroundActive: false, obsolete: [] as readonly string[], directives: [] as readonly Directive<unknown, unknown>[],
    forgetting: [] as readonly { ref: string; crossingAt: string }[], backgroundSlots: 10, maintenanceUsed: 0,
    inFlight: [] as readonly string[], inventoryCount: 0, fragile: [] as readonly string[],
    memo: [] as readonly { text: string; expiresAt: string }[], digest: '学习水位已更新。', ...rest,
  };
  const nowMs = Date.parse(input.now);
  const forgetting = input.forgetting.filter(({ crossingAt }) => {
    const crossing = Date.parse(crossingAt);
    return nowMs < crossing && crossing <= nowMs + dayMs;
  });
  const warmItems = (radar.derivationTargets ?? []).filter(t => t.currentDeriverVersion < t.targetDeriverVersion);
  const budgetCap = Math.floor(input.backgroundSlots * 0.2);
  const maintenanceBudget = Math.max(0, budgetCap - input.maintenanceUsed);
  const make = (refs: readonly string[], goal: string, family: ScoutWork['family'], gardening = false) =>
    refs.map((r): ScoutWork => ({
      ref: r, goal, intent_key: `${goal}/${r}`, family,
      priority: family === 'maintenance' ? 'P1' : 'P0', autonomyTier: 2, ...(gardening && { gardening }),
    }));
  const missRefs = (radar.highConfidenceMisses ?? []).map(m => m.attemptId);
  const gapRefs = (radar.examConcepts ?? []).filter(c => c.inExamScope !== false && c.attemptCount === 0).map(c => c.id);
  const supplyRefs = (radar.supplyConcepts ?? []).filter(c => c.activeChapter !== false && c.totalQuestionCount === 0).map(c => c.id);
  const entropyRefs = (radar.kbEntropyRadar?.coarseConcepts ?? []).filter(c => c.linkedQuestionCount >= 50).map(c => c.conceptId);
  const candidates = [
    ...(input.requestedWork ? [input.requestedWork] : []),
    ...make(missRefs, 'review', 'reactive'),
    ...make(gapRefs, 'exam_gap', 'prep'),
    ...make(supplyRefs, 'supply', 'prep'),
    ...make(forgetting.map(risk => risk.ref), 'forgetting', 'prep'),
    ...make(input.ambiguousRef ? [input.ambiguousRef] : [], 'investigate', 'deep_analyst'),
    ...make(warmItems.slice(0, budgetCap).map(item => item.id), 'backfill', 'maintenance'),
    ...make(entropyRefs, 'gardening', 'maintenance', true),
  ];
  const decision = decideScoutWork({ ...input, carePaused: radar.carePaused === true, candidates, maintenanceBudget });
  const families = [...new Set(candidates.map(candidate => candidate.family))].slice(0, 2);
  const snapshot = JSON.stringify({
    radar: [
      input.fragile.slice(0, 3).map(value => short(value, 40)),
      forgetting.length, missRefs.length, gapRefs.length, supplyRefs.length, warmItems.length, entropyRefs.length,
      { work: input.inFlight.slice(0, 3).map(value => short(value, 40)), stock: input.inventoryCount },
    ],
    memo: input.memo.filter(memo => Date.parse(memo.expiresAt) > nowMs).slice(0, 3)
      .map(memo => ({ text: short(memo.text, 30), until: new Date(memo.expiresAt).toISOString() })),
    digest: short(input.digest, 120),
    cards: families.map(family => scoutCards[family]),
    foreground: input.foregroundActive,
    maintenanceBudget,
  });
  const tokens = estimateScoutTokens(snapshot);
  if (tokens > scoutTokenCeiling) throw new RangeError('Scout snapshot exceeds its token ceiling');
  return { snapshot, tokens, decision };
}

function scout(name: string, input: Input, expected: object, verify?: () => void | Promise<void>): GoldenScenario {
  return {
    name, group: 'scout',
    async run() {
      const prepared = prepare(input);
      assert.partialDeepStrictEqual(prepared.decision, expected);
      const frame = JSON.parse(prepared.snapshot);
      assert.equal((frame.radar).length, 8);
      assert.ok(frame.cards.length <= 2);
      for (const card of frame.cards) assert.ok(estimateScoutTokens(card) <= 150);
      await verify?.();
      return { tokens: {
        scout: { actual: prepared.tokens, baseline: tokenBaseline(name), ceiling: 1200 },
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
      return { ...identity, intervention: assessmentRef(i * 3 + 1), deliveredAt: '2026-01-02T00:00:00.000Z',
        plannedBaselineItem: 'pre', plannedPosttestItem: 'post', comparisonKey: basis.comparisonKey,
        baseline: { ...basis, submission: assessmentRef(i * 3 + 2), item: 'pre', occurredAt: '2026-01-01T00:00:00.000Z', score: 0 },
        posttest: { ...basis, submission: assessmentRef(i * 3 + 3), item: 'post', occurredAt: '2026-01-05T00:00:00.000Z', score: 1, independence, novelty } };
    });
    return evaluatePlaybookEffectiveness([{
      ...identity, title: '先通分', usage: { deliveredCount: 14, openedCount: 14, posttestCompletedCount: 14 },
      liftInput: { ...identity, asOf: now, interventions },
    }]);
  };
  for (const kind of ['transfer', 'isomorphic'] as const)
    assert.partialDeepStrictEqual(assess('independent', kind).verifiedPlaybooks, [{ understandingProjection: { kind: 'verified_playbook' } }]);
  for (const [independence, novelty] of [['assisted', 'transfer'], ['independent', 'same']] as const) {
    const result = assess(independence, novelty);
    assert.deepEqual(result.verifiedPlaybooks, []);
    assert.equal(result.inconclusive[0]?.lift.kind, 'unknown');
  }
}

export const scoutScenarios = [
  scout('quiet healthy state', {}, { kind: 'noop', reason: 'quiet' }, () => {
    const snapshot = { facts: {}, todos: {}, events: {}, inventory: {}, forecasts: {}, work: {}, memos: {}, signals: {}, chain: null, budget: null };
    assert.equal(researchDecision({ snapshot, action: undefined }, JSON.stringify(response(noop))), 'noop');
    const candidate = { subject: '数学', wrong_item: 'q1' };
    assert.equal(paidScoutInput(candidate, reviewAction(target))?.menu.length, 2);
    assert.equal(paidScoutInput({ ...candidate, subject: '数'.repeat(1000) }, reviewAction(target)), undefined);
    const oversized = '很长的学情'.repeat(200);
    const bounded = prepare({
      fragile: Array(12).fill(oversized),
      digest: oversized,
      memo: Array(12).fill({ text: oversized, expiresAt: later }),
      inFlight: Array(12).fill(oversized),
    });
    assert.ok(bounded.tokens <= 1200);
    assert.equal((JSON.parse(bounded.snapshot).memo).length, 3);
  }),
  scout('exam gap', { radar: exam }, upsert('P0', 'prep')),
  scout('zero question inventory', { radar: { supplyConcepts: [
    { id: target, title: '分数', totalQuestionCount: 0, unexposedVariantCount: 0, activeChapter: true },
  ] } }, upsert('P0', 'prep')),
  scout('forgetting crossing in 24h', { forgetting: [{ ref: ref(9), crossingAt: later + 'invalid' }, { ref: target, crossingAt: later }] },
    upsert('P0', 'prep'), () => {
      assert.equal(prepare({ forgetting: [{ ref: target, crossingAt: '2026-01-17T00:00:00.001Z' }] }).decision.kind, 'noop');
    }),
  scout('high-confidence wrong answer', { radar: { ...exam, highConfidenceMisses: [{ attemptId: ref(2) }] } }, upsert('P0', 'reactive', 'green', ref(2))),
  scout('P1 capped at twenty percent', { maintenanceUsed: 1, radar: { derivationTargets: [warm] } }, upsert('P1', 'maintenance'), () => {
    assert.deepEqual(prepare({ maintenanceUsed: 2, radar: { derivationTargets: [warm] } }).decision, { kind: 'noop', reason: 'budget' });
  }),
  scout('foreground defers P1', { foregroundActive: true, radar: { derivationTargets: [warm] } }, { kind: 'noop', reason: 'foreground_active' }, () => {
    assert.partialDeepStrictEqual(prepare({ foregroundActive: true, radar: { ...exam, derivationTargets: [warm] } }).decision, upsert('P0', 'prep'));
  }),
  scout('obsolete work cancelled', { obsolete: [target], inFlight: [target] }, { kind: 'cancel_work', ref: target }),
  scout('ambiguity escalates directly', { ambiguousRef: target }, upsert('P0', 'deep_analyst')),
  scout('directive matches exact goal and intent', { radar: exam, directives: [refusal] }, { kind: 'noop' }, () => {
    assert.partialDeepStrictEqual(prepare({ radar: exam, directives: [refusal], learnerRequestedIntent: refusal.refusal.intent_key }).decision, upsert('P0', 'prep'));
    assert.partialDeepStrictEqual(prepare({ radar: exam, directives: [{ ...refusal, refusal: { ...refusal.refusal, intent_key: 'other' } }] }).decision, upsert('P0', 'prep'));
  }),
  scout('green commits with undo token', { radar: exam }, upsert('P0', 'prep'), () => withGoldenBus(async ({ bus }) => {
    const result = await bus.mutateSafe!({ id: command(21), type: 'note.record', input: { id: target, text: '分数备课' } });
    assert.partialDeepStrictEqual(result, { ok: true, autonomy: 'green', undoToken: command(21), receipt: { state: 'done' } });
    assert.deepEqual((await bus.resolve([following(target)], 'full')).items, [{ text: '分数备课' }]);
  })),
  scout('yellow opens gardening proposal', { radar: { kbEntropyRadar: { coarseConcepts: [
    { conceptId: target, title: '分数', linkedQuestionCount: 100 },
  ] } } }, upsert('P1', 'maintenance', 'yellow'), () => withGoldenBus(async ({ bus, write }) => {
    await write(21, 'note.record', { id: target, text: '本人原文' });
    const result = await bus.mutateSafe!({ id: command(22), type: 'note.correct', input: { id: target, rev: 1, text: '提议' } });
    assert.partialDeepStrictEqual(result, { ok: true, autonomy: 'yellow', receipt: { state: 'proposed' } });
    assert.deepEqual((await bus.resolve([following(target)], 'full')).items, [{ text: '本人原文' }]);
  })),
  scout('red requires confirmation', { requestedWork: { ref: target, goal: 'merge', intent_key: 'merge', priority: 'P1', family: 'maintenance', autonomyTier: 3 } },
    upsert('P1', 'maintenance', 'red'), () => withGoldenBus(async ({ bus, write }) => {
      await write(21, 'note.record', { id: target, text: '本人原文' });
      const result = await bus.mutateSafe!({ id: command(22), type: 'note.correct', autonomyTier: 3, input: { id: target, rev: 1, text: '红灯修改' } });
      assert.partialDeepStrictEqual(result, { ok: true, autonomy: 'red', confirmationRequired: true });
      assert.deepEqual((await bus.resolve([following(target)], 'full')).items, [{ text: '本人原文' }]);
    })),
  scout('one when_not candidate above 15% in 14d', {}, { kind: 'noop' }, () => {
    const below = undoTraces.map((trace, i) => i === 3 ? { ...trace, rolledBackAt: null } : trace);
    assert.equal(selectUndoReview(below, new Map(), now), undefined);
    const expired = { ...undoTraces[0]!, undoToken: command(99), appliedAt: '2025-12-30T00:00:00.000Z' };
    assert.deepEqual(selectUndoReview([...undoTraces, undoTraces[0]!, expired], new Map(), now), { skillId: 'review', field: 'when_not', applied: 20, rolledBack: 4, asOf: now });
    assert.equal(selectUndoReview(undoTraces, new Map([['review', now]]), now), undefined);
    const anotherSkill = undoTraces.map(trace => ({ ...trace, skillId: 'worksheet' }));
    assert.equal(selectUndoReview([...undoTraces, ...anotherSkill], new Map(), now)?.skillId, 'review');
    assert.equal(selectUndoReview([...undoTraces, ...anotherSkill], new Map([['review', now]]), now)?.skillId, 'worksheet');
  }),
  scout('only independent variant and transfer Lift verify', {}, { kind: 'noop' }, verifyLift),
  {
    name: 'frustrated learner stops grilling and gets an intuitive anchor',
    group: 'scout',
    async run() {
      const calm = { safetyFallbackReason: null, overriddenByLearner: false };
      const neutral = deriveDialoguePacingMode(calm, {}, false);
      assert.equal(neutral.mode, 'gentle_probe');
      for (const cue of ['算了', '好烦', '看不懂', '不想猜了', '脑子转不动了']) {
        const decision = deriveDialoguePacingMode(calm, { frustrationCue: cue }, false);
        assert.equal(decision.mode, 'stop_grilling_anchor');
        assert.equal(decision.muteThisTurn, false);
        assert.ok(decision.pacingDirective.includes('停追问'));
        const selection = selectTeachingSkills({ dialoguePacing: decision.mode, question: '这题算了，太绕了' });
        assert.equal(selection.primary?.id, 'master-teacher-craft');
        assert.ok(selection.mode === 'balanced' || selection.mode === 'navigator');
        const prompt = composeCompanionDynamicPrompt({ signals: { dialoguePacing: decision.mode, question: '这题算了，太绕了' } });
        assert.ok(prompt.includes('熔断苏格拉底追问'));
        assert.ok(prompt.includes('直观锚点'));
        assert.ok(prompt.includes('不直接给完整解法或最终答案'));
        assert.ok(prompt.includes('先用半句'));
        assert.ok(!prompt.includes('第三拍 +1 邻域'));
      }
      const stuck = deriveDialoguePacingMode(calm, { sameProblemStuckRounds: 2 }, false);
      assert.equal(stuck.mode, 'stop_grilling_anchor');
      assert.equal(selectTeachingSkills({ dialoguePacing: stuck.mode }).primary?.id, 'master-teacher-craft');
      const exam = deriveDialoguePacingMode({ safetyFallbackReason: 'pre_exam_48h', overriddenByLearner: false }, {}, false);
      assert.equal(exam.mode, 'stop_grilling_anchor');
      const night = deriveDialoguePacingMode({ safetyFallbackReason: 'tired_night', overriddenByLearner: false }, {}, false);
      assert.equal(night.mode, 'stop_grilling_anchor');
      const paused = deriveDialoguePacingMode({ safetyFallbackReason: 'care_paused', overriddenByLearner: false }, {}, false);
      assert.equal(paused.mode, 'stop_grilling_anchor');
      const writing = deriveDialoguePacingMode(calm, { isScratching: true }, false);
      assert.equal(writing.mode, 'leave_space');
      assert.equal(writing.muteThisTurn, true);
      const curious = deriveDialoguePacingMode(calm, {}, true);
      assert.equal(curious.mode, 'free_coexplore');
      assert.equal(isHypothesisBoundaryQuestion('如果摩擦力不存在，这里还会平衡吗？'), true);
      const scratch = resolveTurnPacingInput({ answer: '这题算了，太绕了', scratch: undefined, carePaused: false, temporaryFullSupport: false });
      assert.equal(scratch.microSignals?.frustrationCue, '算了');
      assert.equal(scratch.autonomyDecision.safetyFallbackReason, null);
      const wired = resolveTurnPacingInput({
        answer: '看看我写的这一段', carePaused: false, temporaryFullSupport: false,
        scratch: { cropMode: 'ink', route: '/papers/01H7V6BFD3E5ABF8T0YV4NPRJQ', title: '草稿', strokeCount: 3, draftRevisionCount: 6, thinkingPauseMs: 4000, isScratching: true, expiresAt: Date.now() + 60_000 },
      });
      assert.equal(wired.microSignals?.draftRevisionCount, 6);
      assert.equal(wired.microSignals?.thinkingPauseMs, 4000);
      assert.equal(wired.microSignals?.isScratching, true);
      assert.equal(deriveDialoguePacingMode(wired.autonomyDecision, wired.microSignals, wired.isCuriosityBoundary).mode, 'leave_space');
      const tired = withTemporaryFullSupport(parseCompanionPersona({ addressAs: '你' }), true, '2026-12-09T21:00:00.000Z');
      assert.equal(isTemporaryFullSupportActive(tired, '2026-12-10T20:59:59.999Z'), true);
      assert.equal(isTemporaryFullSupportActive(tired, '2026-12-10T21:00:00.000Z'), false);
      assert.deepEqual(effectiveCompanionPersona(tired, '2026-12-10T21:00:01.000Z'), { addressAs: '你' });
      assert.equal(withTemporaryFullSupport(tired, false, '2026-12-09T21:00:00.000Z').temporaryFullSupportUntil, undefined);
      const personaLine = formatPersonaPrompt({ addressAs: '你' });
      const assembled = applySurfaceMask('copilot', 'standard', [{
        blockId: 'B1', provenance: 'learner_declared', text: personaLine, sourceLabel: '同伴人格', conclusionTier: 'explicit',
      }], { heldFactIds: new Set(), pacing: { autonomyDecision: calm, microSignals: { frustrationCue: '算了' } } });
      const b1 = assembled.blocks.find(b => b.id === 'B1');
      assert.ok(b1?.renderedText.includes('|节拍:停追问'));
      assert.ok(b1?.renderedText.endsWith(PERSONA_REDLINE_SUFFIX));
      assert.equal(assembled.omissions.some(o => o.blockId === 'B1' && o.cause === 'budget'), false);
      const blind = applySurfaceMask('blind_rehearsal', 'standard', [{
        blockId: 'B1', provenance: 'learner_declared', text: personaLine, sourceLabel: '同伴人格', conclusionTier: 'explicit',
      }], { heldFactIds: new Set(), pacing: { autonomyDecision: calm, microSignals: { frustrationCue: '算了' } } });
      assert.equal(blind.blocks.some(b => b.id === 'B1'), false);
      return { tokens: {
        pacing: {
          actual: estimateScoutTokens([neutral.mode, stuck.mode, curious.mode, writing.mode, wired.microSignals, b1?.renderedText].join('|')),
          baseline: tokenBaseline('frustrated learner stops grilling and gets an intuitive anchor'), ceiling: 1200,
        },
        jit: { actual: measureJit(), baseline: tokenBaseline('first-turn JIT'), ceiling: 800 },
      } };
    },
  },
] satisfies readonly GoldenScenario[];
