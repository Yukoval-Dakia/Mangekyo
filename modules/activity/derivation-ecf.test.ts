import { factId } from '@mangekyo/kernel';
import { expect, test } from 'vitest';
import {
  buildDerivationEcfView, buildStepRepairRevisionInput, carriedForwardFootnote, derivationStepStatuses,
  nonSpoilerMinimalQuestion, normalizeStepVerdicts, revalidateRepairedChain, stepValidityAgainstReference,
} from './views/derivation-ecf.ts';

const STEPS = [
  { step: '设动量守恒' },
  { step: '列 m1v1 = (m1+m2)v' },
  { step: '代入 2×3 = 6v' },
  { step: '解得 v = 1' },
];

test('四种步骤判定状态齐全且 earliest 分歧唯一', () => {
  expect(derivationStepStatuses).toEqual(['valid', 'first_divergence', 'carried_forward_valid', 'unknown']);
  // 第 2 步（index 1）首个分歧，其后步骤若手法成立 → carried_forward_valid；若未判定 → unknown。
  const verdicts = normalizeStepVerdicts([
    { step: 'A' }, { step: 'B', valid: false }, { step: 'C', valid: true }, { step: 'D' },
  ]);
  expect(verdicts.map(v => v.status)).toEqual(['valid', 'first_divergence', 'carried_forward_valid', 'unknown']);
  expect(verdicts.filter(v => v.status === 'first_divergence')).toHaveLength(1);
  expect(verdicts[2]?.affectedByStep).toBe(1);
  // 即便出现多个 false，也只取最早分歧 k，其后不再标记第二个分歧。
  const multi = normalizeStepVerdicts([{ step: 'a' }, { step: 'b', valid: false }, { step: 'c', valid: false }, { step: 'd' }]);
  expect(multi.filter(v => v.status === 'first_divergence')).toHaveLength(1);
  expect(multi[2]).toMatchObject({ status: 'unknown' });
});

test('激活条件：<2 步或无分歧则不激活，不猜测', () => {
  expect(normalizeStepVerdicts([{ step: 'solo', valid: false }])).toEqual([]);
  expect(normalizeStepVerdicts([{ step: 'a' }, { step: 'b', valid: true }])).toEqual([]);
});

test('顺错续推脚注指向第 k 步，且 ECF 视图只挂一个非剧透最小问题', () => {
  expect(carriedForwardFootnote(1)).toBe('此步推演手法正确，仅受第 2 步牵连（顺错续推，不重复扣过程分）');
  const view = buildDerivationEcfView({
    steps: [{ step: 'a' }, { step: 'b', valid: false }, { step: 'c', valid: true }],
    minimalQuestion: '这一步的受力对象是谁？',
  });
  expect(view.firstDivergenceStep).toBe(1);
  expect(view.stepVerdicts[1]?.minimalQuestion).toBe('这一步的受力对象是谁？');
  expect(view.stepVerdicts.filter(v => v.minimalQuestion !== undefined)).toHaveLength(1);
  expect(view.stepVerdicts[0]?.minimalQuestion).toBeUndefined();
});

test('非剧透护栏：剔除泄露完整解答/答案链的提问', () => {
  expect(nonSpoilerMinimalQuestion('这一步为什么要先验证连续性？')).toBe('这一步为什么要先验证连续性？');
  expect(nonSpoilerMinimalQuestion('所以 v=1，因此 x=>2')).toBeUndefined();
  expect(nonSpoilerMinimalQuestion('正确答案是 v=1')).toBeUndefined();
  expect(nonSpoilerMinimalQuestion('')).toBeUndefined();
  const leaked = buildDerivationEcfView({ steps: [{ step: 'a' }, { step: 'b', valid: false }], minimalQuestion: '答案 = 5' });
  expect(leaked.minimalQuestion).toBeUndefined();
  expect(leaked.stepVerdicts.every(v => v.minimalQuestion === undefined)).toBe(true);
});

test('冻结参考步逐步比对：首步一致 valid，首个不一致即分歧', () => {
  const ref = [{ step: '设动量守恒' }, { step: '列 m1v1 = m2v' }];
  const same = (a: string, b: string) => a.replace(/\s/g, '') === b.replace(/\s/g, '');
  const verdicts = normalizeStepVerdicts(stepValidityAgainstReference(STEPS, ref, same));
  expect(verdicts.map(v => [v.stepIndex, v.status])).toEqual([[0, 'valid'], [1, 'first_divergence'], [2, 'unknown'], [3, 'unknown']]);
  // 无冻结参考时不猜测 → 全 unknown（不激活 ECF）。
  expect(normalizeStepVerdicts(stepValidityAgainstReference(STEPS, [], same))).toEqual([]);
});

test('单步修补保留 parentSubmissionId + repairedStepIndex，且固定为 assisted_weak 弱证据', () => {
  const parent = factId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
  const revision = buildStepRepairRevisionInput({
    parentSubmissionId: parent, repairedStepIndex: 1, originalSteps: STEPS, revisedStepText: '列 m1v1 = m2v',
  });
  expect(revision.parentSubmissionId).toBe(parent);
  expect(revision.repairedStepIndex).toBe(1);
  expect(revision.revisionText.split('\n')).toEqual(['设动量守恒', '列 m1v1 = m2v', '代入 2×3 = 6v', '解得 v = 1']);
  expect(revision.evidenceTrack).toBe('assisted_weak');
  expect(revision.assistedAfterFeedback).toBe(true);
  expect(revision.independentStrongEvidence).toBe(false);
  expect(() => buildStepRepairRevisionInput({ parentSubmissionId: parent, repairedStepIndex: 9, originalSteps: STEPS, revisedStepText: 'x' })).toThrow('越界');
});

test('修补后重验：通过则解钉该步并解除顺错续推；未通过仍钉死', () => {
  const before = normalizeStepVerdicts([{ step: 'a' }, { step: 'b', valid: false }, { step: 'c', valid: true }]);
  const pass = revalidateRepairedChain(before, 1, true);
  expect(pass.map(v => v.status)).toEqual(['valid', 'valid', 'unknown']);
  const fail = revalidateRepairedChain(before, 1, false);
  expect(fail.map(v => v.status)).toEqual(['valid', 'first_divergence', 'carried_forward_valid']);
});
