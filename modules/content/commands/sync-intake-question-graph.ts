import { defineCommand } from '@mangekyo/kernel';
import { assetType } from '../views/asset-contract.ts';
import { intakeGraphSteps, syncIntakeQuestionGraphCommand, writeIntakeQuestionGraph } from '../intake-question-graph.ts';
import { fields, list, pageId, record, revision } from '../views/parse.ts';

export default defineCommand({
  type: syncIntakeQuestionGraphCommand,
  destructive: true,
  schema: { parse(input: unknown) {
    const value = record(input);
    fields(value, 'id', 'expectedRev', 'edgeIds', 'step');
    const step = intakeGraphSteps.find(candidate => candidate === value.step);
    if (!step) throw new Error('拍卷图谱同步步骤无效。');
    return { id: pageId(value.id), expectedRev: revision(value.expectedRev), edgeIds: [...new Set(list(value.edgeIds).map(pageId))], step };
  } },
  async write(ctx, { id, expectedRev, edgeIds, step }) {
    const question = await ctx.read.fact(id, { mode: 'following' });
    if (question.type !== assetType || question.ref.rev !== expectedRev) throw new Error('题目基版已变化。');
    return writeIntakeQuestionGraph(ctx, question, edgeIds, step);
  },
});
