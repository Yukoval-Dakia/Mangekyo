import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { previewQuestionMeta } from '../views/question-state.ts';
import { parseQuestionMetaProposal } from '../views/question-authoring.ts';

export default defineCommand({
  type: 'content.proposeQuestionMeta', destructive: true, schema: { parse: parseQuestionMetaProposal },
  async write({ learner, read }, input): Promise<readonly FactWrite[]> {
    const { snapshot, data } = await previewQuestionMeta({ learner, read }, input);
    return [{ kind: 'correct', id: snapshot.ref.id, expectedRev: snapshot.ref.rev, data }];
  },
});
