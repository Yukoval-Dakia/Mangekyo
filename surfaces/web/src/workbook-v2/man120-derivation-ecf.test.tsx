// @vitest-environment happy-dom
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import { FocusedQuestionCard } from './FocusedQuestionCard.tsx';
import type { StepVerdictWire } from './DerivationEcfPanel.tsx';
import type { FocusedQuestion } from './types.ts';

const QUESTION: FocusedQuestion = { id: 'q-derive', kind: 'exact', selfCheck: false, prompt: '推导碰撞后共同速度并写出每一步' };

const CHAIN: readonly StepVerdictWire[] = [
  { stepIndex: 0, stepText: '设动量守恒', status: 'valid' },
  { stepIndex: 1, stepText: '列 m1v1 = m2v（错误）', status: 'first_divergence', minimalQuestion: '这一步为什么漏了第二项质量？' },
  { stepIndex: 2, stepText: '代入 2×3 = 6v', status: 'carried_forward_valid', affectedByStep: 1 },
  { stepIndex: 3, stepText: '解得 v = 1', status: 'unknown' },
];

describe('MAN-120 multi-step derivation ECF panel', () => {
  it('renders all four step states, one non-spoiler question, and no full-solution wall', async () => {
    const view = await mountComponent(
      <FocusedQuestionCard paperId="p1" paperRev={1} index={0} total={1} question={QUESTION} answer="" onAnswer={() => {}}
        submitted stepVerdicts={CHAIN} />,
    );
    const panel = view.container.querySelector('.wbv2-ecf');
    expect(panel).not.toBeNull();
    expect(panel!.querySelectorAll('.wbv2-ecf-step.is-valid')).toHaveLength(1);
    expect(panel!.querySelectorAll('.wbv2-ecf-step.is-divergence')).toHaveLength(1);
    expect(panel!.querySelectorAll('.wbv2-ecf-step.is-carried')).toHaveLength(1);
    expect(panel!.querySelectorAll('.wbv2-ecf-step.is-unknown')).toHaveLength(1);
    // Exactly one minimal question, and it is a non-spoiler question (not an equation chain / final answer).
    const questions = panel!.querySelectorAll('.wbv2-ecf-question');
    expect(questions).toHaveLength(1);
    expect(questions[0]!.textContent).toBe('这一步为什么漏了第二项质量？');
    expect(questions[0]!.textContent).toMatch(/？$/);
    // Amber ECF footnote references the pinned step k (1-based → 第 2 步).
    expect(panel!.querySelector('.wbv2-ecf-footnote')?.textContent).toBe(
      '此步推演手法正确，仅受第 2 步牵连（顺错续推，不重复扣过程分）',
    );
    // No full standard solution wall: no MasterCraftPanel / reference answer is rendered by the ECF panel.
    expect(panel!.querySelector('.wbv2-master-craft')).toBeNull();
    expect(panel!.textContent).not.toContain('参考答案');
    await view.unmount();
  });

  it('edits only the divergent line and submits just that step for re-verification', async () => {
    const onRepair = vi.fn();
    const view = await mountComponent(
      <FocusedQuestionCard paperId="p1" paperRev={1} index={0} total={1} question={QUESTION} answer="" onAnswer={() => {}}
        submitted stepVerdicts={CHAIN} onRepairStep={onRepair} />,
    );
    const panel = view.container.querySelector('.wbv2-ecf')!;
    const button = Array.from(panel.querySelectorAll('button')).find(b => b.textContent === '只重验这一步')!;
    expect(button).toBeTruthy();
    await clickElement(button);
    const input = panel.querySelector<HTMLInputElement>(`input[aria-label="修补第 2 步"]`)!;
    expect(input).toBeTruthy();
    // Only ONE editor exists (only the divergent line is editable).
    expect(panel.querySelectorAll('input[type="text"]')).toHaveLength(1);
    expect(input.value).toBe('列 m1v1 = m2v（错误）');
    await setInputValue(input, '列 m1v1 = (m1+m2)v');
    const submit = Array.from(panel.querySelectorAll('button')).find(b => b.textContent === '只重验这一步')!;
    await clickElement(submit);
    expect(onRepair).toHaveBeenCalledTimes(1);
    expect(onRepair).toHaveBeenCalledWith(1, '列 m1v1 = (m1+m2)v');
    await view.unmount();
  });

  it('updates the step chain in place after re-verification', async () => {
    function Harness() {
      const [chain, setChain] = useState<readonly StepVerdictWire[]>(CHAIN);
      return (
        <FocusedQuestionCard paperId="p1" paperRev={1} index={0} total={1} question={QUESTION} answer="" onAnswer={() => {}}
          submitted stepVerdicts={chain}
          onRepairStep={i => setChain(prev => prev.map(v => (v.stepIndex === i ? { stepIndex: i, stepText: '列 m1v1 = (m1+m2)v', status: 'valid' } : v)))} />
      );
    }
    const view = await mountComponent(<Harness />);
    expect(view.container.querySelectorAll('.wbv2-ecf-step.is-divergence')).toHaveLength(1);
    const button = Array.from(view.container.querySelectorAll('button')).find(b => b.textContent === '只重验这一步')!;
    await clickElement(button);
    const input = view.container.querySelector<HTMLInputElement>('input[aria-label="修补第 2 步"]')!;
    await setInputValue(input, '列 m1v1 = (m1+m2)v');
    const submit = Array.from(view.container.querySelectorAll('button')).find(b => b.textContent === '只重验这一步')!;
    await clickElement(submit);
    // Divergence resolved → panel unpins and disappears (it renders only while a divergence is pinned); never a full solution reveal.
    expect(view.container.querySelector('.wbv2-ecf')).toBeNull();
    await view.unmount();
  });

  it('renders nothing when there is no divergence or fewer than 2 steps', async () => {
    const view = await mountComponent(
      <FocusedQuestionCard paperId="p1" paperRev={1} index={0} total={1} question={QUESTION} answer="" onAnswer={() => {}}
        submitted stepVerdicts={[{ stepIndex: 0, stepText: 'solo', status: 'valid' }]} />,
    );
    expect(view.container.querySelector('.wbv2-ecf')).toBeNull();
    await view.unmount();
  });
});

it('MAN-273 只标红已确认的第 2 步，第 3 步满分时不提示牵连或修补', async () => {
  const view = await mountComponent(
    <FocusedQuestionCard paperId="p1" paperRev={1} index={0} total={1} question={QUESTION} answer="" onAnswer={() => {}}
      submitted onRepairStep={vi.fn()} stepVerdicts={[
        { stepIndex: 0, stepText: 'E=BLv', status: 'valid' },
        { stepIndex: 1, stepText: 'I=ER', status: 'first_divergence', tentative: false },
        { stepIndex: 2, stepText: 'W=Q', status: 'valid' },
      ]} />,
  );
  try {
    const panel = view.container.querySelector('.wbv2-ecf')!;
    expect(panel.textContent).toContain('首个分岔点在第 2 步');
    expect(panel.querySelectorAll('.is-divergence')).toHaveLength(1);
    expect(panel.querySelector('.is-divergence')?.textContent).toContain('I=ER');
    expect(panel.querySelector('li:last-child.is-valid')?.textContent).toBe('✓W=Q');
    expect(panel.querySelectorAll('button')).toHaveLength(1);
  } finally { await view.unmount(); }
});
