import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadedDeriver, studioLearner, studioModule } from '../../../runtime/host/core/identity.ts';
import todaySlot from '../../../modules/plan/slots/today.ts';
import {
  planTodayDeriver, projectFreshMaterialCandidates, projectPendingCorrectionCandidates,
} from '../../../modules/plan/views/today.ts';
import { checkPack } from '../../../modules/plan/views/offline-pack.ts';

const planModule = await studioModule('plan');
const deriver = loadedDeriver(planModule, `${planTodayDeriver}@1`, todaySlot.type);
function planToday(input) {
  const result = deriver.derive({ ...input, observedThrough: '0' });
  assert.equal(result.kind, 'value');
  return result.value;
}

const base = {
  now: '2026-11-18T11:00:00Z', timeZone: 'Asia/Tokyo',
  constraints: { budget_min: 20, locks: ['fixed'], deadlines: [] },
};
const noLocks = { ...base.constraints, locks: [] };
const make = (id, minutes, information, props = {}) => ({
  id, title: id, topic: id, kind: 'review', minutes, information, durationBasis: '冻结课堂估时',
  input: 'write', open: { kind: 'activity', id, rev: 1 }, reason: '读图独立检验',
  evidence: ['fixture/' + id], delayImpact: '推迟独立检验', ...props,
});
const ids = plan => plan.items.map(item => item.candidate.id);
const pendingSource = (paperId, overrides = {}) => ({
  paperId, paperRev: 1, attemptId: paperId + '-attempt', attemptRev: 1, title: '函数小测',
  submittedAt: '2026-11-18T09:00:00Z',
  items: [{ itemId: 'q1', outcome: 'incorrect', source: 'attempt', corrected: false, evidenceRef: 'ev/q1' }],
  ...overrides,
});

test('待订正与新鲜材料进入今天，优先级、闭环退场与主权规则生效', () => {
  const source = pendingSource('paper-1', {
    items: [
      { itemId: 'q1', outcome: 'incorrect', source: 'attempt', corrected: false, evidenceRef: 'ev/q1' },
      { itemId: 'q2', outcome: 'partial', source: 'rubric', corrected: false, evidenceRef: 'ev/q2r' },
      { itemId: 'q3', outcome: 'incorrect', source: 'attempt', corrected: true, evidenceRef: 'ev/q3' },
    ],
  });
  const [correction] = projectPendingCorrectionCandidates([source]);
  assert.deepEqual(
    [correction.id, correction.kind, correction.minutes, correction.open],
    ['correction:paper-1@1', 'review', 6, { kind: 'activity', id: 'paper-1', rev: 1 }],
  );
  assert.deepEqual(correction.pendingCorrection, {
    incorrectCount: 1, partialCount: 1, itemIds: ['q1', 'q2'], attemptId: source.attemptId,
    attemptRev: source.attemptRev,
    itemAttempts: ['q1', 'q2'].map(itemId => ({
      itemId, attemptId: source.attemptId, attemptRev: source.attemptRev,
    })),
  });
  assert.ok(correction.evidence.includes('paper-1-attempt@1') && correction.evidence.includes('ev/q2r'));

  const merged = projectPendingCorrectionCandidates([pendingSource('paper-m', {
    items: [
      { itemId: 'q1', outcome: 'partial', source: 'rubric', corrected: false, evidenceRef: 'ev/q1r' },
      { itemId: 'q1', outcome: 'incorrect', source: 'attempt', corrected: false, evidenceRef: 'ev/q1a' },
    ],
  })])[0];
  assert.deepEqual([merged.pendingCorrection.incorrectCount, merged.pendingCorrection.partialCount], [1, 0]);
  assert.deepEqual(merged.evidence, ['paper-m-attempt@1', 'ev/q1a']);
  const dup = projectPendingCorrectionCandidates([
    pendingSource('paper-d', { attemptId: 'old-attempt', submittedAt: '2026-11-17T09:00:00Z' }),
    pendingSource('paper-d', { attemptId: 'new-attempt', attemptRev: 2, submittedAt: '2026-11-18T09:00:00Z' }),
  ]);
  assert.deepEqual([dup.length, dup[0].pendingCorrection.attemptId], [1, 'new-attempt']);
  const corrected = pendingSource('paper-d', {
    attemptId: 'independent-correct', submittedAt: '2026-11-18T10:00:00Z',
    items: [{ itemId: 'q1', outcome: 'correct', source: 'attempt', corrected: false, evidenceRef: 'ev/right' }],
  });
  assert.deepEqual(projectPendingCorrectionCandidates([corrected, pendingSource('paper-d')]), []);
  const withPack = planToday({ ...base, constraints: noLocks, candidates: projectPendingCorrectionCandidates([source]) });
  assert.equal(ids(withPack)[0], 'correction:paper-1@1');
  assert.ok(ids(planToday({ ...base, constraints: noLocks, candidates: [] })).every(id => id.startsWith('pack/')));
  const deferred = planToday({
    ...base, constraints: noLocks, candidates: dup,
    rules: [{ kind: 'defer', activityId: 'correction:paper-d@1', until: '2026-11-20' }],
  });
  assert.ok(!ids(deferred).includes('correction:paper-d@1'));
  const rest = planToday({
    ...base, constraints: noLocks, candidates: dup, rules: [{ kind: 'rest', date: '2026-11-18' }],
  });
  assert.equal(ids(rest).length, 0);
  const big = projectPendingCorrectionCandidates([pendingSource('paper-6', {
    items: Array.from({ length: 6 }, (_, i) => ({
      itemId: 'q' + (i + 1), outcome: 'incorrect', source: 'attempt', corrected: false, evidenceRef: 'ev/q' + (i + 1),
    })),
  })]);

  const fresh = projectFreshMaterialCandidates([
    { id: 'mat-plain', rev: 1, title: '高二物理电磁感应卷', savedAt: '2026-11-18T10:00:00Z', hasDerivedActivity: false, questionCount: 8 },
    { id: 'mat-red', rev: 2, title: '高二数学期中错题卷', savedAt: '2026-11-18T09:00:00Z', hasDerivedActivity: false, questionCount: 10, redPenErrorCount: 2 },
    { id: 'mat-red', rev: 1, title: '旧版', savedAt: '2026-11-18T08:00:00Z', hasDerivedActivity: false },
    { id: 'mat-derived', rev: 1, title: '已衍生练习卷', savedAt: '2026-11-18T10:30:00Z', hasDerivedActivity: true },
    { id: 'mat-stale', rev: 1, title: '超窗旧材料', savedAt: '2026-11-03T10:59:59Z', hasDerivedActivity: false },
    { id: 'mat-future', rev: 1, title: '未来时间材料', savedAt: '2026-11-18T12:00:00Z', hasDerivedActivity: false },
  ], base.now);
  assert.deepEqual(fresh.map(item => item.id), ['material:mat-plain@1', 'material:mat-red@2']);
  assert.deepEqual([fresh[0].title, fresh[0].open, fresh[0].minutes, fresh[0].evidence], [
    '梳理刚交入的《高二物理电磁感应卷》', { kind: 'material', id: 'mat-plain', rev: 1 }, 8, ['material:mat-plain@1'],
  ]);
  assert.deepEqual([fresh[1].title, fresh[1].minutes], ['复盘刚拍《高二数学期中错题卷》里的 2 道错题', 8]);
  const ranked = planToday({
    ...base, constraints: { ...noLocks, budget_min: 30 }, candidates: [correction, ...fresh],
  });
  assert.deepEqual(ids(ranked), ['correction:paper-1@1', 'material:mat-red@2', 'material:mat-plain@1']);
  const retired = projectFreshMaterialCandidates([
    { id: 'mat-plain', rev: 1, title: '高二物理电磁感应卷', savedAt: '2026-11-18T10:00:00Z', hasDerivedActivity: true },
  ], base.now);
  assert.equal(retired.length, 0);
  assert.ok(ids(planToday({ ...base, constraints: noLocks, candidates: retired }))
    .every(id => id.startsWith('pack/')));
  assert.deepEqual(ids(planToday({
    ...base, constraints: noLocks, candidates: fresh,
    rules: [{ kind: 'replace', activityId: 'material:mat-red@2', replacementId: 'material:mat-plain@1', date: '2026-11-18' }],
  })), ['material:mat-plain@1']);
  assert.equal(ids(planToday({
    ...base, constraints: noLocks, candidates: fresh, rules: [{ kind: 'rest', date: '2026-11-18' }],
  })).length, 0);

  assert.throws(() => projectPendingCorrectionCandidates([pendingSource('bad', { paperRev: 0 })]), /超出范围/);
  assert.throws(() => projectFreshMaterialCandidates([
    { id: 'm', rev: 0, title: 'x', savedAt: base.now, hasDerivedActivity: false },
  ], base.now), /超出范围/);
  assert.throws(() => planToday({
    ...base,
    candidates: [make('x', 5, 0, { pendingCorrection: {
      incorrectCount: 1, partialCount: 0, itemIds: ['q1', 'q2'], attemptId: 'a', attemptRev: 1,
    } })],
  }), /汇总不一致/);
  assert.deepEqual(
    [big[0].minutes, ids(planToday({
      ...base, constraints: { ...noLocks, budget_min: null }, candidates: big,
    }))[0]],
    [15, 'correction:paper-6@1'],
  );
});

test('Organizer 实库验收：时区、考后切换、单手持握、目标状态机与订正闭环', async t => {
  const { createCommandHandler, createCommandReadContext, gatherSnapshot } = await import('../../../kernel/src/host-api.ts');
  const { testDatabaseUrl, withLearnerDatabase } = await import('../../../kernel/test/learner-database.ts');
  const { openOrganizer } = await import('../../../runtime/host/knowledge/organizer.ts');
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-18T05:00:00Z') });
  const learner = studioLearner;
  await withLearnerDatabase(learner, async db => {
    const modules = [await studioModule('activity'), planModule];
    const hooks = { onFactsChanged: async () => {} };
    const organizer = openOrganizer(db, ...modules, hooks);
    const today = params => organizer.today(new URLSearchParams({ timeZone: base.timeZone, debugPack: '1', ...params }));
    const cold = await today();
    assert.deepEqual([cold.assumedMinutes, cold.items.length], [15, 2]);
    const oneHand = await today({ mode: 'one-hand' });
    const fixedPack = oneHand.items[0].candidate;
    assert.deepEqual([oneHand.budgetMinutes, oneHand.totalMinutes, fixedPack.input], [3, 3, 'tap']);
    const save = (requestId, data, prior) =>
      organizer.rule({ requestId: 'today-' + requestId, data, id: prior?.id, expectedRev: prior?.rev ?? null });
    const packLock = await save('filter-lock', { kind: 'lock', date: oneHand.day, activityId: fixedPack.id });
    const fifteen = await today({ mode: 'one-hand', duration: '15min' });
    const longer = await today({ duration: '45min+' });
    assert.equal(fifteen.budgetMinutes, 15);
    assert.ok(fifteen.items.every(item => item.candidate.input === 'tap'));
    assert.deepEqual([longer.assumedMinutes, longer.items, longer.protectedItems], [90, [], [fixedPack]]);
    await assert.rejects(() => today({ duration: 'bad' }), { status: 400 });
    const handle = createCommandHandler(db, { modules, hooks });
    let n = 10;
    const req = (type, input, actor = 'learner') => ({
      learner, type, input, actor, purpose: 'storage', id: String(++n).padStart(26, '0'),
    });
    const read = (id, purpose = 'storage') =>
      db.snapshot({ learner }, tx => createCommandReadContext(tx, purpose).fact(id, { mode: 'following' }));
    await save('clear-filter-lock', null, packLock);
    const previousExam = await save('previous-exam', { kind: 'exam', date: '2026-11-17', scope: [], weights: [] });
    const recovery = await today();
    assert.deepEqual([recovery.campaign, ids(recovery)], ['recovery', ['pack/reflection']]);
    await save('clear-previous-exam', null, previousExam);
    const exam = await save('exam', {
      kind: 'exam', date: '2026-12-02', scope: ['接着练'], weights: [{ topic: '接着练', weight: 100 }],
    });
    for (const [timeZone, day, campaign] of [
      ['America/Los_Angeles', '2026-11-17', 'steady'], ['Asia/Tokyo', '2026-11-18', 'sprint'],
    ]) {
      const view = await today({ timeZone });
      assert.deepEqual([view.day, view.campaign], [day, campaign]);
    }
    const manual = await save('manual', { kind: 'campaign', campaign: 'steady' });
    assert.equal((await today()).campaign, 'steady');
    await save('resume-automatic', null, manual);
    const correctedExam = await save('correct-scope', {
      kind: 'exam', date: '2026-11-25', scope: ['本人锁定'], weights: [],
    }, exam);
    const returning = params => today({ lastOpenedAt: '2026-10-28T05:00:00Z', ...params });
    const reflection = await save('reflection', { kind: 'lock', date: oneHand.day, activityId: 'pack/reflection' });
    for (let completed = 0; completed < 2; completed++) {
      const view = await returning({ probe: '1' });
      assert.deepEqual([
        view.returning, view.campaign,
        view.protectedItems.filter(c => c.state !== 'completed').map(c => c.id),
        view.totalMinutes <= view.budgetMinutes, view.items.length,
      ], [true, 'sprint', ['pack/reflection'], true, 1]);
      const { kind, id, rev } = view.items[0].candidate.open;
      const submission = { requestId: 'today-probe-' + completed, id, rev, choice: 0, consent: 'teaching' };
      const receipt = await organizer.submit(submission);
      if (completed === 0) {
        const card = await organizer.open(new URLSearchParams({ kind, id, rev }));
        assert.ok(card.prompt && card.choices.length === 3 && !('correct' in card));
        const checked = card.choices.map((_, i) => checkPack(id, rev, i));
        assert.equal(checked.filter(answer => answer.result === 'correct').length, 1);
        await assert.rejects(() => organizer.submit({ ...submission, rev: rev + 1 }), { status: 400 });
        assert.deepEqual(await organizer.submit(submission), receipt);
        const saved = await read(receipt.id, 'teaching');
        assert.deepEqual(saved.value, {
          ...checked[0].record, submittedAt: new Date().toISOString(),
          offlinePack: { id, rev, choice: 0, result: checked[0].result },
        });
      }
    }
    assert.deepEqual(ids(await returning({ probe: '1' })), []);
    await save('clear-reflection', null, reflection);

    const goalId = '00000000000000000000000002';
    await handle(req('activity.setStudyGoal', { id: goalId, data: { text: '读图' } }));
    const proposed = req('plan.setGoalStatus', { id: goalId, expectedRev: 1, status: 'paused' }, 'companion');
    assert.deepEqual([(await handle(proposed)).state, (await read(goalId)).value.status], ['proposed', 'active']);
    await handle.decideProposal({ ...req(proposed.type, {}), proposalId: proposed.id, selection: true }, (_, input) => input);
    assert.equal((await read(goalId)).value.status, 'paused');
    const input = { ...base, constraints: noLocks, candidates: [make('graph', 8, 0.9, { goalId })] };
    for (const [i, status] of ['active', 'completed', 'exited'].entries()) {
      await handle(req('plan.setGoalStatus', { id: goalId, expectedRev: i + 2, status }));
      const fromFacts = await gatherSnapshot(db, { learner, purpose: 'storage' }, ctx => deriver.gather(ctx, async ({ read }) => {
        const [goal, rule] = await Promise.all([goalId, exam.id].map(id => read.fact(id, { mode: 'following' })));
        return { ...input, goal: { id: goalId, ...goal.value }, rules: [rule.value] };
      }));
      assert.deepEqual([
        fromFacts.plan.effects, fromFacts.manifest.inputs.map(w => w.id).sort(), fromFacts.manifest.inputs.map(w => w.mode),
      ], [[], [goalId, exam.id].sort(), ['following', 'following']]);
      const plan = (await deriver.derive(fromFacts.plan.data)).value;
      assert.deepEqual([plan.activeGoal, plan.shortlist.includes('graph')], [status === 'active' ? goalId : null, status === 'active']);
    }
    assert.equal((await read(goalId)).value.status, 'exited');
    for (const status of ['active', 'paused', 'completed']) {
      await assert.rejects(() => handle(req('plan.setGoalStatus', { id: goalId, expectedRev: 5, status })), /状态不支持/);
    }
    const goalId2 = '00000000000000000000000003';
    await assert.rejects(() => handle(req('activity.setStudyGoal', { id: goalId2, data: { text: '绕过', status: 'paused' } })), /进行中/);
    await handle(req('activity.setStudyGoal', { id: goalId2, data: { text: '读写' } }));
    await handle(req('plan.setGoalStatus', { id: goalId2, expectedRev: 1, status: 'paused' }));
    await handle(req('plan.setGoalStatus', { id: goalId2, expectedRev: 2, status: 'completed' }));
    await assert.rejects(() => handle(req('plan.setGoalStatus', { id: goalId2, expectedRev: 3, status: 'active' })), /状态不支持/);
    await assert.rejects(() => handle(req('plan.saveRule', { id: exam.id, expectedRev: exam.rev, data: null })), /revision conflict/);
    await save('clear-exam', null, correctedExam);
    await assert.rejects(() => read(exam.id));

    const correctionPaper = await handle(req('activity.saveWorkbookPaper', {
      id: String(30).padStart(26, '0'), data: {
        title: '实库订正卷', materialId: null, savedAt: new Date().toISOString(),
        questions: [{ id: 'q1', kind: 'numeric', prompt: '1 + 1 = ?', answer: 2, tolerance: 0, unit: null, explanation: null }],
      },
    })).then(receipt => receipt.wrote[0].id + '@1');
    const attempt = (await handle(req('activity.submitWorkbookAttempt', {
      id: String(31).padStart(26, '0'), data: {
        paperId: correctionPaper.split('@')[0], requestId: 'pg-attempt-1',
        submittedAt: new Date().toISOString(), answers: { q1: '9' },
      },
    }))).wrote[0];
    const pendingView = projectPendingCorrectionCandidates([{
      paperId: correctionPaper.split('@')[0], paperRev: 1, attemptId: attempt.id, attemptRev: attempt.rev,
      title: '实库订正卷', submittedAt: new Date().toISOString(),
      items: [{ itemId: 'q1', outcome: 'incorrect', source: 'attempt', corrected: false, evidenceRef: attempt.id + '@' + attempt.rev }],
    }]);
    assert.equal(ids(planToday({ ...base, now: new Date().toISOString(), constraints: noLocks, candidates: pendingView }))[0],
      'correction:' + correctionPaper);
    await handle(req('activity.recordWorkbookCorrection', {
      id: String(32).padStart(26, '0'), data: {
        paperId: correctionPaper.split('@')[0], attempt: { id: attempt.id, rev: attempt.rev }, itemId: 'q1',
      },
    }));
    const clearedView = projectPendingCorrectionCandidates([{
      paperId: correctionPaper.split('@')[0], paperRev: 1, attemptId: attempt.id, attemptRev: attempt.rev,
      title: '实库订正卷', submittedAt: new Date().toISOString(),
      items: [{ itemId: 'q1', outcome: 'incorrect', source: 'attempt', corrected: true, evidenceRef: attempt.id + '@' + attempt.rev }],
    }]);
    assert.equal(clearedView.length, 0);
  }, { postgres: Boolean(testDatabaseUrl) });
});
