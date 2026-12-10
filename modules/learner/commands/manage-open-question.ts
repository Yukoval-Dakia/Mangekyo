import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import {
  CURIOSITY_PURPOSE,
  manageOpenQuestionCommand,
  openQuestionType,
  parseManageOpenQuestionInput,
  parseOpenQuestion,
} from '../views/open-question-values.ts';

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
            status: 'active',
            createdAt: input.now,
            updatedAt: input.now,
          },
        },
      ];
    }
    const current = await ctx.read.fact(input.id, { mode: 'following' });
    if (current.type !== openQuestionType || current.ref.rev !== input.expectedRev) {
      throw new Error('常伴问题版本已变化。');
    }
    const existing = parseOpenQuestion(current.value);
    if (input.action === 'archive') {
      return [
        {
          kind: 'correct',
          id: input.id,
          expectedRev: input.expectedRev,
          data: {
            ...existing,
            status: 'archived',
            updatedAt: input.now,
          },
        },
      ];
    }
    return [
      {
        kind: 'correct',
        id: input.id,
        expectedRev: input.expectedRev,
        data: {
          ...existing,
          ...(input.question ? { question: input.question } : {}),
          ...(input.domain ? { domain: input.domain } : {}),
          ...(input.notes ? { notes: input.notes } : {}),
          updatedAt: input.now,
        },
      },
    ];
  },
});
