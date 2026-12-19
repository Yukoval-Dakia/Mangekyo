import { defineCommand, factId, isFactNotFound, isRecord, stableId, type FactWrite } from '@mangekyo/kernel';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEntityKinds } from '@mangekyo/module-content/views/knowledge-entity';
import { ClaimInputError } from '../views/claim.ts';
import memoryHold from '../facts/memory-hold.ts';
import { setMemoryHoldCommand } from '../views/memory-keypoints.ts';

const holdableTypes = new Set([
  'companion.claim', 'companion.memoryAssertion', 'companion.mistakeCrystal', 'learner.misconception',
  'learner.misconceptionPattern', 'learner.preference', 'learner.playbook',
  'activity.studyTurn', 'activity.workbookAttempt', 'content.knowledgeEntity',
]);

export default defineCommand({
  type: setMemoryHoldCommand,
  destructive: true,
  schema: memoryHold.schema,
  async write(ctx, hold): Promise<readonly FactWrite[]> {
    const id = factId(stableId('memory-hold', hold.target));
    const target = await ctx.read.fact(hold.target, { mode: 'following' });
    // 新旧两类载体只允许未合并的概念、方法和母题，排除题目、材料等其他记录。
    const entity = target.type === assetType || target.type === 'activity.workspaceEntry';
    const type = entity ? 'content.knowledgeEntity' : target.type;
    const value = target.value;
    const validEntity = isRecord(value) && knowledgeEntityKinds.some(kind => kind === value.kind)
      && value.merged_into == null && value.mergedInto == null;
    if (!holdableTypes.has(type) || (type === 'content.knowledgeEntity' && !validEntity))
      throw new ClaimInputError('这条记录不支持暂不带入。');
    const current = await ctx.read.fact(id, { mode: 'following' }).catch(error => {
      if (!isFactNotFound(error)) throw error;
      return undefined;
    });
    if (!current) return hold.held ? [{ kind: 'create', id, factType: memoryHold.type, purpose: ['storage'], data: hold }] : [];
    if (current.type !== memoryHold.type) throw new ClaimInputError('暂不带入标记不可用。');
    const prior = memoryHold.schema.parse(current.value);
    if (prior.target !== hold.target) throw new ClaimInputError('暂不带入标记的目标不可变更。');
    if (prior.held === hold.held) return [];
    return [{ kind: 'correct', id, expectedRev: current.ref.rev, data: hold }];
  },
});
