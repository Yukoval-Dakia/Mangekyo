import { expect, it, vi } from 'vitest';
import { factId, FactReadDeniedError, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { stableId, studioLearner as learner } from '../../core/identity.ts';
import { createLearnerContextAssembler } from '../learner-context.ts';

const rows = vi.hoisted(() => ({ list: vi.fn(), reopen: vi.fn() }));
vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<typeof import('@mangekyo/kernel/host-api')>(),
  listLiveFactRows: rows.list, readCurrentValueDerivations: async () => [],
  snapshotFactReaders: () => () => ({ reopen: rows.reopen }),
}));
vi.mock('../memory-holds.ts', () => ({ listMemoryHolds: async () => new Set() }));

const key = (name: string) => factId(stableId('context-host', name));
const tx = { learner } as ReadTransaction;
const now = '2026-12-07T23:59:59.999Z';
const input = { surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'], now, timeZone: 'UTC' } as const;
const row = (name: string, type: string, data: unknown, purpose = ['teaching']) => ({
  id: key(name), type, data, purpose, currentRev: 1, accessEpoch: '0', createdTick: '1',
});

it('C5 在时间窗内按读取顺序核对接收人，隔离仅保存和拒绝项并分别计入省略账本', async () => {
  const exam = row('exam', 'plan.rule', { kind: 'exam', date: '2026-12-21', text: '考试' });
  const denied = row('denied', 'plan.goal', { title: '不共享' });
  const authorized = [
    exam, row('later', 'plan.rule', { kind: 'exam', date: '2026-12-22', text: '远期' }),
    row('expired', 'plan.rule', { kind: 'session', expiresAt: now, text: '已过期' }), denied,
  ];
  rows.list.mockResolvedValueOnce(authorized).mockResolvedValueOnce([
    ...authorized, row('private', 'plan.goal', { title: '仅保存' }, ['storage']),
  ]);
  const seen: string[] = [];
  const result = await createLearnerContextAssembler(tx).assemble({
    ...input, recipientCheck: async fact => {
      seen.push(fact.ref.id);
      return fact.ref.id !== denied.id;
    },
  });
  expect(seen).toEqual([exam.id, denied.id]);
  expect(result.blocks.find(block => block.id === 'B3')?.items.map(item => item.text)).toEqual(['考试']);
  expect(result.witnesses.map(w => w.id)).toEqual([exam.id]);
  expect(result.omissions).toEqual([
    { blockId: 'B3', cause: 'purpose_denied', count: 1 }, { blockId: 'B3', cause: 'save_only', count: 1 },
  ]);
});

it('C5 逐次重开置顶经验依据，撤权及重授权后仍拒绝旧代次', async () => {
  const ref = { id: key('evidence'), rev: 1, accessEpoch: '3' };
  const entry = row('playbook', 'learner.playbook', {
    strategyId: ' 复盘 ', governance: { learnerPin: true }, evidence_refs: [ref], strategy_steps: ['先画图'],
  });
  const evidence = { type: 'activity.workbookAttempt', ref: { learner, id: ref.id, rev: 1 }, accessEpoch: '3' };
  rows.list.mockResolvedValue([entry]);
  rows.reopen.mockResolvedValueOnce(evidence).mockRejectedValueOnce(new FactReadDeniedError('purpose', '撤权'))
    .mockResolvedValueOnce({ ...evidence, accessEpoch: '5' });
  const assemble = () => createLearnerContextAssembler(tx).assemble({ ...input, recipientCheck: async () => true });
  const first = await assemble();
  expect(first.blocks.find(b => b.id === 'B5')?.items[0]?.text).toBe('复盘 · 先画图');
  expect(first.witnesses.map(w => w.id)).toEqual([ref.id, entry.id]);
  for (const result of [await assemble(), await assemble()]) {
    expect(result.witnesses).toEqual([]);
    expect(result.omissions).toContainEqual({ blockId: 'B5', cause: 'purpose_denied', count: 1 });
  }
  expect(rows.reopen).toHaveBeenCalledTimes(3);
  expect(rows.reopen).toHaveBeenCalledWith({ ...ref, mode: 'following' });
});

it('C5 在替代后截取 160 条，再判过期。窗口外的授权偏好和结晶仍决定水位', async () => {
  const old = row('old', 'companion.claim', { version: 1, text: '已替代' });
  const forget = row('forget', 'companion.claim', { version: 1, action: 'forget', supersedes: { id: old.id } }, ['storage']);
  const expired = row('expired', 'plan.goal', { title: '刚过期', valid_until: now });
  const goals = Array.from({ length: 160 }, (_, i) => row(`goal-${i}`, 'plan.goal', { title: `目标 ${i}` }));
  const crystal = { ...row('crystal', 'companion.mistakeCrystal', {}), createdTick: '9007199254740992' };
  const pref = { ...row('pref', 'learner.preference', { text: '窗口外' }), createdTick: '9007199254740993' };
  const live = [old, expired, ...goals, crystal, pref];
  rows.list.mockResolvedValueOnce([row('turn', 'activity.studyTurn', { answer: '旧作答' }), ...live])
    .mockResolvedValueOnce([...live, forget]);
  const seen: string[] = [];
  const result = await createLearnerContextAssembler(tx).assemble({
    ...input, recipientCheck: async fact => {
      seen.push(fact.ref.id);
      return true;
    },
  });
  expect(seen).toEqual(goals.slice(0, 159).map(g => g.id));
  expect(result.watermark).toEqual([{
    scopeKey: 'learner_memory', consolidatedTick: crystal.createdTick, latestRawTick: pref.createdTick, stale: true,
  }]);
  expect(result.blocks.some(block => block.id === 'B7')).toBe(false);
  expect(result.omissions).toContainEqual(expect.objectContaining({ blockId: 'B7', cause: 'stale_fallback', count: 1 }));
});

it('C5 回退先排除已遗忘和过期声明的原话，再按时钟与 ID 选三条逐项复验，拒绝后不补取', async () => {
  const turn = (name: string, createdTick: string) => ({ ...row(name, 'activity.studyTurn', { answer: name }), createdTick });
  const hidden = turn('遗忘', '11');
  const expired = turn('过期', '10');
  const tied = [turn('甲', '8'), turn('乙', '8'), turn('丙', '8')].sort((a, b) => a.id.localeCompare(b.id));
  const attempt = {
    ...row('attempt', 'activity.workbookAttempt', { feedback: [{ result: 'partial', note: '漏步骤' }] }), createdTick: '9',
  };
  rows.list.mockResolvedValueOnce([...tied].reverse().concat([hidden, expired, attempt])).mockResolvedValueOnce([
    row('forgotten', 'companion.claim', { action: 'forget', source: { id: hidden.id } }, ['storage']),
    row('stale', 'companion.claim', { ttl: now, evidence_refs: [{ id: expired.id }] }, ['storage']),
  ]);
  const seen: string[] = [];
  const result = await createLearnerContextAssembler(tx).assemble({
    ...input, recipientCheck: async fact => {
      seen.push(fact.ref.id);
      return fact.ref.id !== tied[0]!.id;
    },
  });
  expect(seen).toEqual([attempt.id, tied[0]!.id, tied[1]!.id]);
  expect(result.watermark[0]?.latestRawTick).toBe(hidden.createdTick);
  expect(result.witnesses.map(w => w.id).sort()).toEqual([attempt.id, tied[1]!.id].sort());
  expect(result.blocks.find(b => b.id === 'B7')?.items.map(i => i.text)).toContain('漏步骤');
});
