import { expect, vi } from 'vitest';
import { factId, readLearnerClock, stableId, type FactId, type Revision } from '@mangekyo/kernel/host-api';
import { relayPending } from '../../../../kernel/src/work/index.ts';
import { gatherExamPacingSlice } from '@mangekyo/module-activity/views/exam-pacing-slice';
import { storageRead, studioHost, studioLearner, teachingRead } from '../../core/identity.ts';
import { readLearningSdk } from '../../companion/learning-sdk.ts';
import { studioWorkbookEvidence } from '../../knowledge/posttest-reads.ts';
import { openTakeaway } from '../takeaway.ts';
import { readWorkbookAssessment } from '../../core/workbook-assessment-read.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import {
  mutateFactAccess, questionAssessmentContract, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import {
  readyVerification, readVerificationContext, seedVerification,
} from '../../companion/test/fixtures/question-verification.ts';
import { openWorkbookAssessment } from '../workbook-assessment.ts';
import { openWorkbook } from '../workbook.ts';

const timed = (ids: string[]) => ({
  paperRev: 1, effectiveDurationMs: 1000 * ids.length,
  pacing: {
    version: 1, items: ids.map(questionId => ({
      questionId, skipped: false, returned: false, effectiveDurationMs: 1000,
    })),
  },
});

studioPgTest('MAN-475 局部交卷重放绑定原卷题位，整卷空答仍计漏答', async db => {
  const [activity] = await loadStudioTestModules('activity');
  const book = openWorkbook(db, activity);
  const ids = ['q1', 'q2', 'q3'];
  const { id } = await book.save({
    requestId: 'redo-paper', title: 'Numeric',
    questions: ids.map(id => ({ id, prompt: id, kind: 'numeric', answer: 1, tolerance: 0 })),
  });
  const focusIds = ['q2'];
  const redo = { requestId: 'day14-redo', answers: { q2: '1' }, focusIds, ...timed(focusIds) };
  const start = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const day = (n: number) => vi.setSystemTime(start + n * 86_400_000);
    day(0);
    await book.submit(id, { requestId: 'original-0', answers: { q1: '1', q2: '0', q3: '1' } });
    day(14);
    const first = (await book.submit(id, redo)).attempts[0]!;
    expect(first).toMatchObject({ focusIds, correctCount: 1, total: 1, ...timed(focusIds) });
    expect(first.feedback.map(f => f.questionId)).toEqual(focusIds);
    day(28);
    await book.submit(id, { requestId: 'sparse-28', answers: redo.answers, ...timed(ids) });
    const replay = await book.submit(id, redo);
    expect(replay.attempts.map(a => [a.correctCount, a.total])).toEqual([[1, 3], [1, 1], [2, 3]]);
    expect(replay.attempts[1]).toMatchObject({ id: first.id, focusIds, submittedAt: first.submittedAt });
    expect(replay.attempts[0]!.feedback.map(f => f.result)).toEqual(['unanswered', 'correct', 'unanswered']);
    await expect(book.submit(id, { ...redo, focusIds: ['q2', 'q3'] })).rejects.toMatchObject({ status: 409 });
    await expect(book.submit(id, { ...redo, focusIds: undefined })).rejects.toMatchObject({ status: 409 });
    day(42);
    const pair = { ...redo, requestId: 'two-items', focusIds: ['q3', 'q2'] };
    await book.submit(id, pair);
    const repeated = await book.submit(id, { ...pair, focusIds: ['q2', 'q3'] });
    expect(repeated.attempts).toHaveLength(4);
    const [two] = (await book.get(id)).attempts;
    expect(two).toMatchObject({ correctCount: 1, total: 2, focusIds: ['q2', 'q3'] });
    expect(two!.feedback[1]).toMatchObject({ questionId: 'q3', result: 'unanswered' });
    await expect(book.submit(id, { ...redo, requestId: 'other-rev', paperRev: 2 }))
      .rejects.toMatchObject({ status: 409 });
    for (const change of [
      { focusIds: ['q2', 'absent'] }, { answers: { q1: '1', q2: '1' } },
      { questionAttachments: { q1: [{ originalId: id, rev: 1 }] } },
    ]) {
      await expect(book.submit(id, { ...redo, requestId: 'bad-scope', ...change }))
        .rejects.toMatchObject({ status: 400 });
    }
  } finally {
    vi.useRealTimers();
  }
});

studioPgTest('MAN-475 题库卷按完整发放判分，局部重做不产生整卷或逐题配速证据', async db => {
  const [activity, content] = await loadStudioTestModules('activity', 'content');
  const host = studioHost(db);
  const { send } = studioTestCommands(db, [activity, content], 'redo-bank', 'teaching');
  const assessment = openWorkbookAssessment(db);
  const book = openWorkbook(db, activity, { assessment });
  const questionRefs: { id: FactId; rev: Revision }[] = [];
  for (const name of ['first', 'second', 'third']) {
    const id = factId(stableId('redo', name)), rev = 1 as Revision;
    await send('content.saveQuestion', id, {
      id, purpose: 'teaching', asset: { ...simpleQuestionAsset(name), ...questionAssessmentContract('1') },
    });
    const { tick, recheck } = await readVerificationContext(db, studioLearner, id);
    const ref = { id, rev, accessEpoch: '0' as const, recheck };
    const verified = readyVerification(ref, '1');
    await seedVerification(db, studioLearner, ref, tick, 'content/question-verification', verified, true);
    questionRefs.push({ id, rev });
  }
  const { id } = await host.lockedTx(tx => book.issueBank(tx, { requestId: 'redo-bank', questionRefs }));
  const items = (await book.get(id)).questions.map(q => q.id);
  const second = items[1]!;
  const src = questionRefs[1]!;
  await send('content.proposeQuestionMeta', 'redo-hint', {
    id: src.id, expectedRev: src.rev, basis: [{ id: src.id, rev: src.rev, epoch: '0', type: 'content.asset' }],
    append_metadata: {
      tags: [], solutions: [], hint_ladder: { l1: '先看条件', l2: '再列式', l3: '得 1', source_ref: src.id },
    },
  });
  const hint = await openTakeaway(db, activity).recordHintExposure(id, {
    paperRev: 1, itemId: second, level: 'hint_l1',
  });
  await send('activity.setWorkspaceTeaching', 'hint-authorized', {
    id: hint.id, expectedRev: 1, enabled: true,
  }, 'storage');
  for (const requestId of ['full-first', 'redo-only', 'full-last']) {
    const selected = requestId === 'redo-only' ? [second] : items;
    await book.submit(id, {
      requestId, ...timed(selected), ...(selected.length === 1 && { focusIds: selected }),
      answers: Object.fromEntries(selected.map(q => [q, '1'])),
    });
    await relayPending(db, ref => assessment.execute(ref));
  }
  const attempts = (await book.get(id)).attempts;
  const full = attempts.filter(a => !a.focusIds);
  expect(full.map(a => a.formalAssessment?.score)).toEqual(Array(2).fill({ earned: 3, maximum: 3 }));
  const partial = attempts.find(a => a.focusIds)!;
  expect(partial.formalAssessment).toMatchObject({ state: 'incomplete', score: null });
  expect(partial.feedback).toMatchObject([{ questionId: second, result: 'correct' }]);
  expect(partial.examTimeValue).toBeUndefined();
  const gather = () => host.snapshot(tx => gatherExamPacingSlice(
    tx, storageRead(tx), (inner, release, ref, epochs) => readWorkbookAssessment(inner, release, ref, epochs), id, 2,
  ));
  const { checked, slice } = await gather();
  expect(checked.map(a => a.attemptId)).toEqual(full.map(a => a.id));
  expect(slice.events.filter(e => e.exam_pacing?.score)).toHaveLength(2);
  expect(JSON.stringify(slice.events)).not.toContain(partial.id);
  for (const [requestId, focusIds] of [
    ['redo-wrong', [second]], ['sparse-full', undefined], ['sparse-pair', items.slice(1)],
  ] as const) {
    await book.submit(id, {
      paperRev: 1, requestId, focusIds, answers: { [second]: requestId === 'redo-wrong' ? '0' : '1' },
      effectiveDurationMs: 4600,
    });
    await relayPending(db, ref => assessment.execute(ref));
  }
  const latest = (await book.get(id)).attempts;
  const wrong = latest.find(a => a.requestId === 'redo-wrong')!;
  expect(latest.find(a => a.requestId === 'sparse-full')).toMatchObject({ correctCount: 1, total: 3 });
  expect(latest.find(a => a.requestId === 'sparse-pair')).toMatchObject({ correctCount: 1, total: 2 });
  await book.setTeaching(id, partial.id, { paperRev: 1, attemptRev: 1, enabled: true });
  await book.setTeaching(id, wrong.id, { paperRev: 2, attemptRev: 1, enabled: true });
  await host.snapshot(async tx => {
    const read = teachingRead(tx);
    const evidence = studioWorkbookEvidence('teaching', () => true);
    const target = await evidence.openRetentionTarget(tx, read, id, items[0]!);
    await expect(evidence.readWorkbookEvidence(tx, read, target, factId(partial.id)))
      .rejects.toMatchObject({ status: 422 });
    const sdk = await readLearningSdk(tx, { method: 'evidence_slice', args: { paper_ids: [id] } }, {
      maySend: () => true, known: () => false, turn: 'redo', track() {}, trackNegative() {}, trackRetention() {},
    }, new Date().toISOString(), await readLearnerClock(tx));
    expect(sdk).toMatchObject({ value: {
      omissions: [],
      events: [
        {
          item_id: second, outcome: 'correct', score_norm: 1, effective_duration_ms: 1000,
          fact_ref: { id: partial.id, rev: 2 },
        },
        {
          item_id: second, outcome: 'incorrect', score_norm: 0, effective_duration_ms: 4600,
          fact_ref: { id: wrong.id, rev: 2 }, item_novelty: 'same',
        },
      ],
    } });
  });
  expect((await gather()).slice.events.length).toBeGreaterThan(0);
  await mutateFactAccess(db, questionRefs[0]!.id, { retract: true });
  expect((await gather()).slice.events).toEqual([]);
});
