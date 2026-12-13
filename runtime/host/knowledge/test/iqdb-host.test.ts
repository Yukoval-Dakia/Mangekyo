import { beforeEach, expect, it, vi } from 'vitest';
import { FactReadDeniedError, factId, type LoadedModule, type Revision } from '@mangekyo/kernel/host-api';
import { questionMetaDraftId, questionStateId, questionStateType } from '@mangekyo/module-content/views/question-state';
import {
  questionVerificationDeriver, questionVerificationKey, questionVerificationMethodVersion, questionVerificationType,
} from '@mangekyo/module-content/views/question-verification';
import { studioLearner, studioModule } from '../../core/identity.ts';
import { executeQuestionVerification, openIqdb } from '../iqdb.ts';

const fixture = vi.hoisted(() => ({
  work: vi.fn(), gather: vi.fn(), seal: vi.fn(), fact: vi.fn(), lockedCommand: vi.fn(), load: vi.fn(),
}));
vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<typeof import('@mangekyo/kernel/host-api')>(),
  readReadyWork: fixture.work, gatherSnapshot: fixture.gather, sealCandidate: fixture.seal,
}));
vi.mock('../../core/identity.ts', async original => ({
  ...await original<typeof import('../../core/identity.ts')>(),
  studioModule: fixture.load,
  studioHost: () => ({
    learner: studioLearner, snapshot: (run: (tx: unknown) => unknown) => run({}),
    boundHandler: () => vi.fn(), lockedCommand: fixture.lockedCommand, read: () => ({ fact: fixture.fact }), readOrNull: async () => null,
  }),
}));

const id = factId('01KFS4AAA00000000000000001');
const question = {
  type: 'content.asset', ref: { learner: studioLearner, id, rev: 1 as Revision }, accessEpoch: '7', purpose: ['teaching'],
  value: {
    kind: 'question', title: '分数', promptBlockId: 'prompt',
    blocks: [{ id: 'prompt', parentId: null, body: { kind: 'text', text: '二分之一是多少？' } }],
  },
};
const state = (recheck: number) => ({ type: questionStateType, value: { questionId: id, restrictions: [], last: null, recheck } });
const verify = () => executeQuestionVerification({} as never, {} as never, new Map());
let content: LoadedModule;

beforeEach(async () => {
  vi.clearAllMocks();
  const actual = await vi.importActual<typeof import('../../core/identity.ts')>('../../core/identity.ts');
  content = await actual.studioModule('content');
  fixture.load.mockResolvedValue(content);
  fixture.work.mockResolvedValue({
    deriver: questionVerificationDeriver, slotType: questionVerificationType, slotKey: questionVerificationKey({ id, rev: 1 }),
  });
  fixture.gather.mockImplementation((_db, _scope, gather) => gather({ read: { fact: fixture.fact } }));
  fixture.seal.mockResolvedValue({ kind: 'obsolete' });
});

it('使用注册的核验推导器，先核对处置代次再采集当前题版，缺契约时封存无效果计划', async () => {
  fixture.fact.mockResolvedValueOnce(state(0)).mockResolvedValueOnce(question);
  await verify();
  expect(studioModule).toHaveBeenCalledWith('content');
  expect(fixture.fact.mock.calls).toEqual([[await questionStateId(id), { mode: 'following' }], [id, { mode: 'following' }]]);
  expect(fixture.seal.mock.calls[0]?.[3]).toEqual({
    kind: 'input', effects: [], data: {
      id, rev: 1, recheck: 0, accessEpoch: '7', methodVersion: questionVerificationMethodVersion,
      blockedReason: '题目缺少完整作答与评分契约。',
    },
  });
});

it.each(['module', 'name', 'version', 'slot'])('核验声明的 %s 不匹配时不采集', async field => {
  const derivers = new Map(content.derivers);
  const definition = field === 'module' ? { ...content.definition, name: 'activity' } : content.definition;
  if (field !== 'module') derivers.set(questionVerificationDeriver, { ...derivers.get(questionVerificationDeriver)!, [field]: 'wrong' });
  fixture.load.mockResolvedValueOnce({ ...content, definition, derivers });
  await expect(verify()).rejects.toThrow('Missing or incompatible deriver');
  expect(fixture.gather).not.toHaveBeenCalled();
});

it('处置代次已变时不读取题面也不封存', async () => {
  fixture.fact.mockResolvedValueOnce(state(1));
  await expect(verify()).rejects.toThrow('题目复验代次已变。');
  expect(fixture.fact).toHaveBeenCalledTimes(1);
  expect(fixture.seal).not.toHaveBeenCalled();
});

it('教学授权先校验输入，隐藏接收人拒绝，区分用途和版本冲突，透传未知故障', async () => {
  const db = openIqdb({} as never, false, async () => ({ id }), content, { onFactsChanged: vi.fn() });
  const input = { requestId: 'question-1', expectedRev: 1, allowed: true };
  await expect(db.setTeaching(id, { ...input, includeSourceMaterial: 1 })).rejects.toMatchObject({ status: 400 });
  expect(fixture.lockedCommand).not.toHaveBeenCalled();
  const failure = new Error('unexpected');
  fixture.lockedCommand.mockRejectedValueOnce(new FactReadDeniedError('recipient', '不可见'))
    .mockRejectedValueOnce(new FactReadDeniedError('purpose', '不可用'))
    .mockRejectedValueOnce(new Error('Fact revision conflict: stale')).mockRejectedValueOnce(failure);
  await expect(db.setTeaching(id, input)).rejects.toMatchObject({ status: 404, message: '找不到这道题。' });
  await expect(db.setTeaching(id, input)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('来源未授权') });
  await expect(db.setTeaching(id, input)).rejects.toMatchObject({ status: 409, message: '题目基版已变化，请刷新后再试。' });
  await expect(db.setTeaching(id, input)).rejects.toBe(failure);
});

it.each([
  [true, true, true], [true, false, false], [false, true, false],
] as const)('教学授权 %s，包含来源 %s 时只在明确授予后先写来源', async (allowed, includeSourceMaterial, authorize) => {
  const source = { id: factId('01KFS4AAA00000000000000002'), type: 'activity.textMaterial', rev: 3, epoch: '0' };
  const basis = [source];
  const draft = { id, expectedRev: 1, append_metadata: null, sticky: false, basis };
  fixture.fact.mockResolvedValueOnce({ ...question, value: { ...question.value, basis } })
    .mockResolvedValueOnce({ value: draft }).mockResolvedValueOnce({ ref: source, purpose: ['storage'] });
  const send = vi.fn().mockResolvedValue({ wrote: [] });
  fixture.lockedCommand.mockImplementationOnce((_modules, _hooks, run) => run({ learner: studioLearner }, send));
  const db = openIqdb({} as never, false, async () => ({ id }), content, { onFactsChanged: vi.fn() }, {} as never, {} as never);
  const result = await db.setTeaching(id, { requestId: 'question-2', expectedRev: 1, allowed, includeSourceMaterial });
  expect(result).toMatchObject({ teachingAuthorized: allowed, sourceMaterialAuthorized: authorize });
  expect(fixture.fact.mock.calls.map(([id]) => id)).toEqual([id, await questionMetaDraftId(question.ref), source.id]);
  expect(send.mock.calls.map(([command]) => command.input)).toEqual([
    ...(authorize ? [{ id: source.id, expectedRev: 3, enabled: true }] : []), { id, expectedRev: 1, allowed },
  ]);
});
