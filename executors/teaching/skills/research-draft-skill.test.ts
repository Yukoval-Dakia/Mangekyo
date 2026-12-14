import { describe, expect, it, vi } from 'vitest';
import { deps, toolCall } from '../test/chat.ts';
import { generateResearchDraft, runResearchStage } from './research-draft-skill.ts';

describe('generateResearchDraft dual-blind solve isolation', () => {
  it('assigns distinct non-colliding solve-0 and solve-1 stages and prompts across both blind solvers', async () => {
    const calls: { stage: string; instructions: string; input: string }[] = [];
    const call = vi.fn(async (stage: string, instructions: string, input: string) => {
      calls.push({ stage, instructions, input });
      if (stage === 'author') {
        return { title: '二次函数变式', question: '求 3 + 4 的值', answer: 7 };
      }
      if (stage === 'solve-0') {
        return { answer: 7, reason: '直接相加：3 + 4 = 7' };
      }
      if (stage === 'solve-1') {
        return { answer: 7, reason: '拆数验算：3 + 3 + 1 = 7' };
      }
      throw new Error(`unexpected stage: ${stage}`);
    });

    const draft = await generateResearchDraft('question_author', '{"error":"加法进位"}', call);
    expect(calls.map(c => c.stage)).toEqual(['author', 'solve-0', 'solve-1']);
    expect(calls.slice(1).map(c => c.input)).toEqual(['求 3 + 4 的值', '求 3 + 4 的值']);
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
      if (stage === 'author') return { title: '错位变式', question: '求 5 * 6', answer: 30 };
      if (stage === 'solve-0') return { answer: 30, reason: '5 * 6 = 30' };
      return { answer: 35, reason: '误算成 35' };
    });

    await expect(generateResearchDraft('question_author', '{}', call)).rejects.toThrow('这道变式题的解答不一致，需要再核对。');
  });
});

it('MAN-300 runs author and both blind stages with one scoped read apiece', async () => {
  const turns = new Map<string, string[]>();
  const draft = await generateResearchDraft('question_author', 'PRIVATE_SOURCE', async (stage, instructions, input) => {
    const result = await runResearchStage(stage, instructions, input, {
      provider: deps.provider, requestId: stage,
      transport: async (_url, raw) => {
        const { messages, tools } = JSON.parse(raw);
        const wire = JSON.stringify(messages);
        turns.set(stage, [...(turns.get(stage) ?? []), wire]);
        if (tools) return { toolCalls: [toolCall('read', 'read_skill', { name: 'research-draft-skill' })] };
        const output = stage === 'author' ? { title: 'PRIVATE_TITLE', question: '求积', answer: 7439 } : { answer: 7439, reason: stage };
        return { content: JSON.stringify(output) };
      },
    });
    return result.output;
  });
  expect(draft.steps.slice(2)).toEqual(['solve-0', 'solve-1']);
  expect(turns.get('author')).toHaveLength(2);
  for (const slot of [0, 1]) {
    const history = turns.get('solve-' + slot)!;
    expect(history).toHaveLength(2);
    expect(history.join('')).not.toMatch(/PRIVATE_|7439|设计一道考查|solve-[01]/);
    expect(history[1]).toContain(slot ? '独立换一种方法求解' : '正向求解');
    expect(history[1]).not.toContain(slot ? '正向求解' : '独立换一种方法求解');
  }
});
