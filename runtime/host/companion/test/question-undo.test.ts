import { beforeEach, expect, it, vi } from 'vitest';
import { factId, FactReadDeniedError, stableId, type Db, type LoadedModule, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { questionStateId } from '@mangekyo/module-content/views/question-state';
import { studioLearner } from '../../core/identity.ts';
import { openWorkspaceAccess, questionWriteStatus } from '../workspace-access.ts';

const id = factId(stableId('question'));
const token = stableId('save');
const tx = { learner: studioLearner } as ReadTransaction;
const check = vi.fn(async () => {});
const origin = vi.fn();
const birth = vi.fn(), command = vi.fn(), fact = vi.fn(), dispatch = vi.fn(), watermark = vi.fn();
vi.mock('@mangekyo/kernel', async load => ({
  ...await load<object>(), createCommandHandler: () => dispatch, withinLearnerTransaction: () => ({}),
}));
vi.mock('@mangekyo/kernel/host-api', async load => ({
  ...await load<object>(), readFactCommandBirth: (...args: unknown[]) => birth(...args),
  readCommandsLog: async () => [{ tick: '9007199254740992', ...await command() }],
  readFactOrigin: (...args: unknown[]) => origin(...args),
  assertDeletionWatermark: (...args: unknown[]) => watermark(...args),
  createCommandReadContext: () => ({ fact }),
}));
vi.mock('../../core/external-source-host.ts', async load => ({
  ...await load<object>(),
  externalSourceReadScope: () => ({
    publishAfterChecks: async (verify: (tx: ReadTransaction, check: () => Promise<void>) => Promise<string>,
      publish: (tx: ReadTransaction, state: string) => unknown) => publish(tx, await verify(tx, check)),
  }),
}));

const input = { actor: 'companion', input: { id } };
const ref = { id, learner: studioLearner, rev: 1 };
const receipt = { commandId: token, state: 'done', wrote: [ref] };
const module = {} as LoadedModule;
const undo = (patch: Record<string, unknown> = {}) =>
  openWorkspaceAccess({} as Db, module, module, module, module).undoQuestion(id, {
    confirmed: true, expectedRev: 1, undo_token: token, ...patch,
  }, '7');

beforeEach(() => {
  vi.resetAllMocks();
  birth.mockImplementation((_tx, _id, filter) => filter.commandId === token ? { commandId: token, priorRev: null } : undefined);
  command.mockResolvedValue({ input, receipt });
  origin.mockResolvedValue({ tick: '9007199254740992' });
  fact.mockImplementation(async fid => fid === id ? {
    ref, type: 'content.asset', value: {
      kind: 'question', title: '速度', promptBlockId: 'p', blocks: [{ id: 'p', parentId: null, body: { kind: 'text', text: '求速度。' } }],
    },
  } : {
    ref: { id: fid, rev: 1 }, type: 'content.questionState', value: { questionId: id, restrictions: [], last: null, recheck: 0 },
  });
});

it('未确认、无凭据和删除水位过期都不进入命令', async () => {
  await expect(undo({ confirmed: 'true' })).rejects.toMatchObject({ status: 400 });
  await expect(undo({ undo_token: '' })).rejects.toMatchObject({ status: 400 });
  watermark.mockRejectedValueOnce(new Error('stale'));
  await expect(undo()).rejects.toThrow('stale');
  expect(watermark).toHaveBeenCalledExactlyOnceWith(tx, '7');
  expect(birth).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it('核对原命令身份、写入对象和学习者，拒绝无效的回执', async () => {
  for (const bad of [
    { input: { actor: 'learner', input: { id } }, receipt },
    { input: { actor: 'companion', input: { id, expectedRev: 1 } }, receipt },
    { input, receipt: { ...receipt, state: 'proposed' } },
    { input, receipt: { ...receipt, commandId: stableId('other') } },
    ...[{ learner: stableId('other') }, { id: token }, { rev: 2 }].map(patch =>
      ({ input, receipt: { ...receipt, wrote: [{ ...ref, ...patch }] } })),
  ]) {
    command.mockResolvedValueOnce(bad);
    await expect(undo()).rejects.toMatchObject({ status: 404 });
  }
  expect(birth).toHaveBeenCalledWith(tx, id, {
    rev: 1, factType: 'content.asset', commandId: token, author: 'companion', commandTypes: ['content.saveQuestion'],
  });
  expect(dispatch).not.toHaveBeenCalled();
});

it('当前不可读或处置版本变化时不覆盖，撤回完成后即使题面仍是第一版也拒绝再次展示凭据', async () => {
  fact.mockRejectedValueOnce(new FactReadDeniedError('purpose', '撤权'));
  await expect(undo()).rejects.toMatchObject({ status: 409 });
  const stateId = await questionStateId(id);
  fact.mockResolvedValueOnce({ ref }).mockResolvedValueOnce({
    ref: { id: stateId, rev: 2 }, type: 'content.questionState', value: { questionId: id, restrictions: [], last: null, recheck: 1 },
  });
  origin.mockResolvedValueOnce({ tick: '9007199254740993' });
  await expect(undo({ stateTick: '1', stateRev: 1 })).rejects.toMatchObject({ status: 409 });
  expect(origin).toHaveBeenCalledWith(tx, stateId, 2);
  origin.mockResolvedValueOnce(undefined);
  await expect(undo()).rejects.toMatchObject({ status: 409 });
  birth.mockResolvedValueOnce({ commandId: token, priorRev: null }).mockResolvedValueOnce({ rev: 2 });
  expect(await questionWriteStatus(tx, id, 1, token, check)).toBe('withdrawn');
  expect(dispatch).not.toHaveBeenCalled();
});

it('以本人身份下发唯一撤回命令，检查实际写入的是处置记录', async () => {
  const stateId = await questionStateId(id);
  dispatch.mockResolvedValueOnce({ state: 'done', wrote: [{ id: stateId, rev: 2 }] });
  expect(await undo()).toEqual({ status: 'withdrawn', ref: { id, rev: 1 } });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    learner: studioLearner, actor: 'learner', purpose: 'storage', deletionWatermark: '7',
    id: stableId('undo-question-write', token), type: 'content.undoQuestionWrite', input: { id, expectedRev: 1, priorRev: null },
  });
  dispatch.mockResolvedValueOnce({ state: 'done', wrote: [{ id, rev: 2 }] });
  await expect(undo()).rejects.toMatchObject({ status: 500 });
});
