import { expect } from 'vitest';
import { factId, parseManifest, stableId } from '@mangekyo/kernel/host-api';
import { querySlotDerivations, unchangedAssessmentBasis } from '@mangekyo/module-activity/views/learning-attempt-read';
import { studioLearner } from '../../core/identity.ts';
import { workbookRubricAssessmentType, workbookRubricVersion } from '@mangekyo/module-activity/views/workbook-values';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openWorkspaceAccess } from '../../companion/workspace-access.ts';
import { mutateFactAccess, seedRubricAssessment, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { openResearch } from '../../research/research.ts';
import { openWorkbook } from '../workbook.ts';

studioPgTest('MAN-541 错题按原作答展示本人改答，区分待判与失败，重做不继承', async db => {
  const [activity] = await loadStudioTestModules('activity');
  const workbook = openWorkbook(db, activity);
  const rubric = '说明依据';
  const { id } = await workbook.save({
    requestId: 'review-paper', title: '练习', questions: [
      { id: 'q1', kind: 'rubric', prompt: '解释结论', rubric, rubricVersion: workbookRubricVersion },
      { id: 'q2', kind: 'exact', prompt: '计算', answers: ['4'], selfCheck: false },
    ],
  });
  const submit = (b: string) => workbook.submit(id, { requestId: 'submission-' + b, answers: { q1: '原答', q2: b } });
  const attemptId = factId((await submit('1')).attempts[0]!.id);
  await seedRubricAssessment(db, {
    paperId: factId(id), attemptId, questionId: 'q1', rubric, verdict: 'partial', mode: 'following', evidence: ['原答'],
  });
  const target = { attemptRev: 1, itemId: 'q1', note: '私人反思' };
  const saved = await workbook.correct(id, attemptId, { ...target, answer: '本人改答' }, '0');
  await workbook.correct(id, attemptId, { attemptRev: 1, itemId: 'q2', answer: '3' }, '0');
  const [a, b] = await workbook.review();
  expect(a?.correction).toEqual({ completed: true, verdict: 'pending', correctedAnswer: '本人改答' });
  expect(b?.correction).toEqual({ completed: false, verdict: 'incorrect', correctedAnswer: '3' });
  await workbook.setTeaching(id, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
  await workbook.setTeaching(id, attemptId, { paperRev: 2, attemptRev: 2, enabled: false });
  await submit('2');
  const reopened = await workbook.review();
  expect(reopened[0]).toMatchObject({ questionId: 'q2', answer: '2' });
  expect(reopened[0]?.correction).toBeUndefined();
  expect(reopened[1]).toMatchObject({ attemptId, answer: '原答', correction: a?.correction });
  await mutateFactAccess(db, saved.id, { purpose: ['teaching'] });
  await submit('4');
  const remaining = await workbook.review();
  expect(remaining.map(item => item.questionId)).toEqual(['q1']);
  expect(remaining[0]?.correction).toBeUndefined();
});

studioPgTest('MAN-509 作答的教学和后台用途分别变更，过期请求不得重授', async db => {
  const [activity, companion, content, capture, plan] = await loadStudioTestModules('activity', 'companion', 'content', 'capture', 'plan');
  const workbook = openWorkbook(db, activity);
  const research = openResearch(db, activity, companion);
  const { id } = await workbook.save({
    requestId: 'uses-paper', title: '用途', questions: [{ id: 'q1', kind: 'exact', prompt: '计算', answers: ['4'], selfCheck: false }],
  });
  const submit = async (requestId: string) => (await workbook.submit(id, { requestId, answers: { q1: '3' } })).attempts[0]!.id;
  const first = await submit('first-attempt');
  const second = await submit('second-attempt');
  const read = () => research.permission(id, first);
  const change = (revision: number, allowed: boolean) =>
    research.allow(id, first, { requestId: 'grant-' + revision + allowed, revision, allowed });
  expect(await read()).toMatchObject({ teaching: false, allowed: false });
  await workbook.setTeaching(id, first, { paperRev: 1, attemptRev: 1, enabled: true });
  expect(await read()).toMatchObject({ teaching: true, allowed: false });
  expect(await research.permission(id, second)).toMatchObject({ paperTeaching: true, teaching: false, allowed: false });
  expect(await change(2, true)).toMatchObject({ paperRev: 2, teaching: true, allowed: true });
  await openWorkspaceAccess(db, activity, content, capture, plan).setTeaching(id, { expectedRev: 2, enabled: false });
  expect(await read()).toMatchObject({ paperTeaching: false, teaching: true, allowed: true });
  await workbook.setTeaching(id, first, { paperRev: 3, attemptRev: 3, enabled: true });
  expect(await read()).toMatchObject({ revision: 3, paperTeaching: true, teaching: true, allowed: true });
  await workbook.setTeaching(id, second, { paperRev: 4, attemptRev: 1, enabled: true });
  await workbook.setTeaching(id, second, { paperRev: 4, attemptRev: 2, enabled: false });
  expect(await read()).toMatchObject({ paperTeaching: true, teaching: true, allowed: true });
  expect(await change(3, false)).toMatchObject({ teaching: true, allowed: false });
  await expect(change(3, true)).rejects.toMatchObject({ status: 409 });
  expect(await read()).toMatchObject({ revision: 4, allowed: false });
  await change(4, true);
  await workbook.setTeaching(id, first, { paperRev: 4, attemptRev: 5, enabled: false });
  expect(await read()).toMatchObject({ paperTeaching: false, teaching: false, allowed: true });
});

studioPgTest('MAN-593 共享材料只授权保存时保留本人原判，缺漏、重复或跨题依据不能续用', async db => {
  const [activity, companion, content, capture, plan] = await loadStudioTestModules('activity', 'companion', 'content', 'capture', 'plan');
  const workbook = openWorkbook(db, activity);
  const source = { id: factId(stableId('material')), type: 'activity.textMaterial', rev: 1, epoch: '0' };
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, source.id, source.type, { title: '材料', text: 'A' }, ['storage'])));
  const turn = { id: factId(stableId('source-turn')), type: 'activity.studyTurn', rev: 1, epoch: '0' };
  const { send } = studioTestCommands(db, [activity], 'history', 'storage', { hooks: createStudioCommandHooks() });
  await send('activity.submitTurn', 'turn', { id: turn.id, data: {
    sessionId: turn.id, caseId: 'companion', parentId: null, answer: 'A', allowBackgroundUnderstanding: true,
    model: 'test', baseUrl: 'http://127.0.0.1:9/v1',
  } });
  const asset = { id: factId(stableId('asset')), type: 'content.asset', rev: 1, epoch: '0' };
  const entry = { id: factId(stableId('entry')), type: 'activity.workspaceEntry', rev: 1, epoch: '0' };
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, asset.id, asset.type, {
      kind: 'capture', title: '材料', blocks: [], basis: [source],
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, entry.id, entry.type, {
      kind: 'page', title: '笔记', body: 'A', basis: [{ id: turn.id, rev: turn.rev, epoch: turn.epoch }],
    }, ['storage', 'teaching']);
  }));
  const sharedMaterials = [asset, entry].map(source => ({ source, pieces: [{ text: 'A' }] }));
  const question = { id: 'q1', kind: 'rubric', prompt: '说明理由', rubric: '举例', sharedMaterials };
  const { id } = await workbook.save({ requestId: 'shared-593', title: '练习', questions: [question] });
  const submitted = await workbook.submit(id, { requestId: 'attempt-593', answers: { q1: 'B' } });
  const attemptId = factId(submitted.attempts[0]!.id);
  await seedRubricAssessment(db, {
    paperId: factId(id), attemptId, questionId: question.id, rubric: question.rubric, verdict: 'incorrect',
    evidence: ['B'], mode: 'following', extraInputs: [asset, entry, source, turn].map(({ id }) => ({ id, rev: 1, accessEpoch: '0' })),
  });
  await workbook.correct(id, attemptId, { attemptRev: 1, itemId: 'q1', answer: 'C' }, '0');
  await workbook.setTeaching(id, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
  expect(await workbook.review()).toMatchObject([{ answer: 'B', correction: { correctedAnswer: 'C', verdict: 'pending' } }]);
  await db.snapshot({ learner: studioLearner }, async tx => {
    const [row] = await querySlotDerivations(tx, { mode: 'archived', slotType: workbookRubricAssessmentType, ids: [attemptId] });
    expect(await unchangedAssessmentBasis(tx, row!)).toMatchObject({ teaching: false });
    const manifest = parseManifest(row!.manifest);
    const pair = manifest.inputs.slice(0, -1);
    for (const inputs of [pair, [...pair, pair[0]], [...pair, { ...pair[0], id: stableId('other') }]]) {
      expect(await unchangedAssessmentBasis(tx, { ...row!, manifest: { ...manifest, inputs } })).toBeUndefined();
    }
  });
  const nextDay = new Date(Date.parse(submitted.attempts[0]!.submittedAt) + 86_400_000).toISOString();
  const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => nextDay);
  const tomorrow = async () => (await organizer.today(new URLSearchParams({ timeZone: 'UTC' }))).firstWeekArc;
  expect(await tomorrow()).toMatchObject({ day2: null });
  const research = openResearch(db, activity, companion);
  const access = openWorkspaceAccess(db, activity, content, capture, plan);
  await access.setTeaching(source.id, { expectedRev: 1, enabled: true });
  const effective = () => db.snapshot({ learner: studioLearner }, tx => querySlotDerivations(tx, {
    mode: 'effective', slotType: workbookRubricAssessmentType, paperId: id, attemptId,
  }));
  expect(await effective()).toHaveLength(1);
  expect(await tomorrow()).toMatchObject({ day2: { conceptTitle: question.prompt } });
  for (const [revision, allowed] of [[2, true], [3, false]] as const) {
    await research.allow(id, attemptId, { requestId: 'research-' + revision, revision, allowed });
    expect(await effective()).toMatchObject([{ value: { verdict: 'incorrect' } }]);
  }
  await send('activity.setWorkspaceTeaching', 'scope', {
    id: turn.id, expectedRev: 1, enabled: false, purpose: 'background-research',
  }, 'background-research');
  expect(await tomorrow()).toMatchObject({ day2: { conceptTitle: question.prompt } });
  await access.setTeaching(source.id, { expectedRev: 2, enabled: false });
  expect(await tomorrow()).toMatchObject({ day2: null });
  expect(await workbook.review()).toMatchObject([{ answer: 'B', correction: { correctedAnswer: 'C', verdict: 'pending' } }]);
  expect((await workbook.get(id)).attempts[0]).toMatchObject({ correctedItemIds: ['q1'], assessments: [{ verdict: 'incorrect' }] });
  await mutateFactAccess(db, turn.id, { bumpEpoch: true });
  expect(await workbook.review()).toEqual([]);
  expect(await workbook.list()).toEqual([]);
});

studioPgTest('MAN-593 客观题共享材料撤销教学后本人仍可查看原卷和错答，来源撤回后隐藏', async db => {
  const [activity, content, capture, plan] = await loadStudioTestModules('activity', 'content', 'capture', 'plan');
  const workbook = openWorkbook(db, activity);
  const source = { id: factId(stableId('exact-source')), type: 'activity.textMaterial', rev: 1, epoch: '0' };
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, source.id, source.type, { title: '材料', text: 'A' }, ['storage', 'teaching'])));
  const sharedMaterials = [{ source, pieces: [{ text: 'A' }] }];
  const { id } = await workbook.save({
    requestId: 'exact-paper', title: '练习', questions: [
      { id: 'q1', kind: 'exact', prompt: '计算', answers: ['4'], selfCheck: false, sharedMaterials },
    ],
  });
  await workbook.submit(id, { requestId: 'exact-attempt', answers: { q1: '3' } });
  await openWorkspaceAccess(db, activity, content, capture, plan).setTeaching(source.id, { expectedRev: 1, enabled: false });
  expect(await workbook.list()).toMatchObject([{ id }]);
  expect(await workbook.get(id)).toMatchObject({
    questions: [{ sharedMaterials }], attempts: [{ answers: { q1: '3' }, correctionItemIds: ['q1'] }],
  });
  expect(await workbook.review()).toMatchObject([{ questionId: 'q1', answer: '3' }]);
  await mutateFactAccess(db, source.id, { retract: true });
  expect(await workbook.list()).toEqual([]);
  expect(await workbook.review()).toEqual([]);
});
