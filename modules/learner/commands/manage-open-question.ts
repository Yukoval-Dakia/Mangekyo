import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { parseOpenQuestion } from '../facts/curiosity/open-question.ts';
import { CURIOSITY_PURPOSE, isCuriosityIsolated, manageOpenQuestionCommand, openQuestionType } from '../views/curiosity-isolation.ts';
import { parseManageOpenQuestionInput } from './curiosity/question-input.ts';

export default defineCommand({
  type: manageOpenQuestionCommand,
  destructive: false,
  schema: { parse: parseManageOpenQuestionInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    if (input.action === 'add') {
      return [
        {
          kind: 'create',
          id: input.id,
          factType: openQuestionType,
          purpose: [CURIOSITY_PURPOSE],
          data: {
            question: input.question,
            ...(input.domain ? { domain: input.domain } : {}),
            ...(input.notes ? { notes: input.notes } : {}),
            ...(input.tags ? { tags: input.tags } : {}),
            status: 'active',
            createdAt: input.now,
            updatedAt: input.now,
          },
        },
      ];
    }
    const current = await ctx.read.fact(input.id, { mode: 'following' });
    if (current.type !== openQuestionType || !isCuriosityIsolated(current) || current.ref.rev !== input.expectedRev ||
        (current.purpose && (current.purpose.length !== 1 || current.purpose[0] !== CURIOSITY_PURPOSE))) {
      throw new Error('常伴问题版本已变化。');
    }
    const existing = parseOpenQuestion(current.value);
    if (input.action === 'archive') {
      return [
        {
          kind: 'correct',
          id: input.id,
          expectedRev: input.expectedRev,
          data: { ...existing, status: 'archived', updatedAt: input.now },
        },
      ];
    }
    const { tags: existingTags, ...rest } = existing;
    const nextTags = input.tags === undefined ? existingTags : input.tags;
    return [
      {
        kind: 'correct',
        id: input.id,
        expectedRev: input.expectedRev,
        data: {
          ...rest,
          ...(input.question ? { question: input.question } : {}),
          ...(input.domain ? { domain: input.domain } : {}),
          ...(input.notes ? { notes: input.notes } : {}),
          ...(nextTags?.length ? { tags: nextTags } : {}),
          updatedAt: input.now,
        },
      },
    ];
  },
});
