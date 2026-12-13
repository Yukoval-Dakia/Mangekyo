import { describe, expect, it, vi } from 'vitest';
import { generateResearchDraft } from './research-draft-skill.ts';

describe('generateResearchDraft dual-blind solve isolation', () => {
  it('assigns distinct non-colliding solve-0 and solve-1 stages and prompts across both blind solvers', async () => {
    const calls: { stage: string; instructions: string; input: string }[] = [];
    const call = vi.fn(async (stage: string, instructions: string, input: string) => {
      calls.push({ stage, instructions, input });
      if (stage === 'author') {
        return JSON.stringify({ title: '二次函数变式', question: '求 3 + 4 的值', answer: 7 });
      }
      if (stage === 'solve-0') {
        return JSON.stringify({ answer: 7, reason: '直接相加：3 + 4 = 7' });
      }
      if (stage === 'solve-1') {
        return JSON.stringify({ answer: 7, reason: '拆数验算：3 + 3 + 1 = 7' });
      }
      throw new Error(`unexpected stage: ${stage}`);
    });

    const draft = await generateResearchDraft('question_author', '{"error":"加法进位"}', call);
    expect(calls.map(c => c.stage)).toEqual(['author', 'solve-0', 'solve-1']);
    expect(calls[1]!.instructions).toContain('正向求解');
    expect(calls[2]!.instructions).toContain('独立换一种方法求解');
    expect(draft.title).toBe('二次函数变式');
    expect(draft.steps).toEqual([
      '求 3 + 4 的值',
      '验算答案：7',
      '直接相加：3 + 4 = 7',
      '拆数验算：3 + 3 + 1 = 7',
    ]);
  });

  it('rejects when the two independent blind solvers disagree on the numeric answer', async () => {
    const call = vi.fn(async (stage: string) => {
      if (stage === 'author') return JSON.stringify({ title: '错位变式', question: '求 5 * 6', answer: 30 });
      if (stage === 'solve-0') return JSON.stringify({ answer: 30, reason: '5 * 6 = 30' });
      return JSON.stringify({ answer: 35, reason: '误算成 35' });
    });

    await expect(generateResearchDraft('question_author', '{}', call)).rejects.toThrow('这道变式题的解答不一致，需要再核对。');
  });
});
