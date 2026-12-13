import { expect } from 'vitest';
import { factId, type Tick } from '@mangekyo/kernel/host-api';
import { readQuestionState } from '@mangekyo/module-content/views/question-state';
import { stableId, storageRead, studioHost, studioLearner } from '../../core/identity.ts';
import { getSession } from '../sessions.ts';
import { openWorkspaceAccess } from '../workspace-access.ts';
import { openWorkspaceTools, type DraftWitness } from '../workspace-agent.ts';
import { mutateFactAccess, seedStudioTurn, simpleQuestionAsset, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

studioPgTest('MAN-212 题目撤回逐条复验写入凭据，重复提交只撤回一次，会话重读区分停发和恢复', async db => {
  const modules = await loadStudioTestModules('activity', 'content', 'capture', 'plan');
  const { undoQuestion } = openWorkspaceAccess(db, ...modules);
  const { send } = studioTestCommands(db, modules, 'question-undo', 'storage');
  const turn = factId(stableId('question-basis'));
  await send('activity.submitTurn', 'turn', { id: turn, data: {
    sessionId: turn, parentId: null, caseId: 'companion', answer: '请保存题目', model: 'm', baseUrl: 'http://x',
  } }, 'teaching');
  const basis: DraftWitness[] = [{ id: turn, rev: 1, epoch: '0' as Tick }];
  const tools = openWorkspaceTools({
    db, turn, prior: [], narrowSaves: true, draftBasis: () => basis, maySend: () => true, track() {}, async authorize() {},
  });
  const save = async (step: number, args: Record<string, unknown>) => {
    const result = JSON.parse(await tools.execute('save_question', args, step));
    expect(result).toMatchObject({ ok: true, data: { status: 'draft' } });
    const { ref, rev, commandId } = result.data;
    return { id: factId(ref), input: { confirmed: true, expectedRev: rev, undo_token: commandId } };
  };
  const first = await save(1, { title: '速度题', prompt: '求平均速度。' });
  const second = await save(2, { title: '路程题', prompt: '求路程。' });
  const third = await save(3, { title: '时间题', prompt: '求时间。' });
  basis.push({ id: second.id, rev: 1, epoch: '0' as Tick });
  const edit = await save(4, { ref: second.id, expected_rev: 1, patch: { title: '路程题修订' } });
  const sessionId = stableId('question-receipts');
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioTurn(tx, tick, sessionId, stableId('question-feedback'), { sessionId, parentId: null, answer: '题目' }, {
      writes: [...tools.writes(), { id: first.id, rev: 1, title: '旧回执', question: { status: 'saved' } }],
    })));
  const receipts = async () => (await getSession(db, sessionId)).turns[0]?.writes?.map(write => write.question);
  expect(await receipts()).toEqual([
    { status: 'saved', undo_token: first.input.undo_token }, { status: 'changed' },
    { status: 'saved', undo_token: third.input.undo_token }, { status: 'saved', undo_token: edit.input.undo_token },
    { status: 'missing' },
  ]);
  const withdraw = (patch: Record<string, unknown> = {}) => undoQuestion(first.id, { ...first.input, ...patch }, '0');
  await expect(withdraw({ confirmed: false })).rejects.toMatchObject({ status: 400 });
  await expect(withdraw({ undo_token: second.input.undo_token })).rejects.toMatchObject({ status: 404 });
  await expect(withdraw({ expectedRev: 2 })).rejects.toMatchObject({ status: 404 });
  await expect(undoQuestion(first.id, first.input, '1')).rejects.toMatchObject({ status: 409, code: 'deletion_watermark_stale' });
  await expect(undoQuestion(second.id, second.input, '0')).rejects.toMatchObject({ status: 409 });
  const own = factId(stableId('learner-question'));
  const learner = await send('content.saveQuestion', 'learner', { id: own, asset: simpleQuestionAsset('本人原题') });
  await expect(undoQuestion(own, { ...first.input, undo_token: learner.commandId }, '0')).rejects.toMatchObject({ status: 404 });

  const withdrawn = { status: 'withdrawn', ref: { id: first.id, rev: 1 } };
  expect(await Promise.all([withdraw(), withdraw()])).toEqual([withdrawn, withdrawn]);
  const revert = () => undoQuestion(edit.id, edit.input, '0');
  const reverted = { status: 'reverted', ref: { id: edit.id, rev: 3 } };
  expect(await Promise.all([revert(), revert()])).toEqual([reverted, reverted]);
  await studioHost(db).snapshot(async tx => {
    const read = storageRead(tx);
    expect(await readQuestionState(read, first.id)).toMatchObject({
      snapshot: { ref: { rev: 2 } }, state: { restrictions: [{ action: 'withdraw', scope: 'all' }] },
    });
    expect(await read.fact(edit.id, { mode: 'following' })).toMatchObject({ ref: { rev: 3 }, value: { title: '路程题' } });
  });
  await mutateFactAccess(db, turn, { bumpEpoch: true });
  await expect(undoQuestion(third.id, third.input, '0')).rejects.toMatchObject({ status: 409 });
  expect(await receipts()).toEqual([
    { status: 'withdrawn' }, { status: 'changed' }, { status: 'changed' }, { status: 'reverted' }, { status: 'missing' },
  ]);
});
