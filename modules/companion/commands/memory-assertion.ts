import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { hiddenMemoryPurpose, manageMemoryAssertionCommand, memoryAssertion, memoryAssertionInput, memoryAssertionType } from '../views/memory-assertion.ts';

import { extractedUnderstanding, isExtractedUnderstanding } from '../views/understanding.ts';
import { claimId, claimRecord, claimRef, ClaimInputError, claimText } from '../views/claim.ts';

export default defineCommand({
  type: manageMemoryAssertionCommand,
  destructive: true,
  schema: { parse(value: unknown) {
    const input = claimRecord(value);
    if (input.action === 'undo-extracted') return {action: 'undo-extracted' as const,
      id: claimId(input.id), expectedRev: undefined, token: claimId(input.token)};
    const {action} = input;
    if (action === 'hide-for-undo' || action === 'restore-hidden') {
      const ref = claimRef(input);
      const purposes = action === 'restore-hidden' ? input.purposes : [];
      if (!Array.isArray(purposes) || purposes.some(use => typeof use !== 'string' || use === hiddenMemoryPurpose))
        throw new ClaimInputError('原记忆用途不可恢复。');
      return { action, id: ref.id, expectedRev: ref.rev, accessEpoch: ref.accessEpoch, purposes: purposes as string[] } as const;
    }
    if (action === 'forget-extracted' || action === 'forget-hypothesis') {
      const expected = claimRef(input);
      return {action, id: expected.id, expectedRev: expected.rev, accessEpoch: expected.accessEpoch} as const;
    }
    if (input.action === 'correct-extracted') {
      const expected = claimRef(input);
      return {action: 'correct-extracted' as const, id: claimId(input.id), expectedRev: expected.rev,
        accessEpoch: expected.accessEpoch, text: claimText(input.text, 600).trim()};
    }
    if (input.action === 'toggle-sticky') {
      const expected = claimRef(input);
      if (typeof input.sticky !== 'boolean') throw new ClaimInputError('锁定状态无效。');
      return { action: 'toggle-sticky' as const, id: claimId(input.id), expectedRev: expected.rev,
        accessEpoch: expected.accessEpoch, sticky: input.sticky };
    }
    return memoryAssertionInput(value);
  } },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const { id, expectedRev } = input;
    if (input.action === 'undo-extracted') {
      const current = await ctx.read.fact(id, {mode: 'following'});
      if (current.type !== memoryAssertionType) throw new ClaimInputError('理解类型已变化。');
      const data = extractedUnderstanding(current.value);
      if (data.sticky || data.undo_token !== input.token) throw new ClaimInputError('理解已由本人修改。');
      return [{kind: 'retract', id, expectedRev: current.ref.rev}];
    }
    if (expectedRev !== undefined) {
      const current = await ctx.read.fact(id, { mode: 'following' });
      if (current.type !== memoryAssertionType || current.ref.rev !== expectedRev)
        throw new ClaimInputError('记忆类型或版本已变更。');
      if (input.action === 'hide-for-undo' || input.action === 'restore-hidden') {
        if (current.accessEpoch !== input.accessEpoch) throw new ClaimInputError('理解用途已变更。');
        const hidden = current.purpose.length === 1 && current.purpose[0] === hiddenMemoryPurpose;
        if (hidden !== (input.action === 'restore-hidden')) throw new ClaimInputError('这条理解的状态已变更。');
        return [{ kind: 'set_purpose', id, expectedRev, purpose: hidden ? input.purposes : [hiddenMemoryPurpose] }];
      }
      if (input.action === 'correct-extracted' || input.action === 'forget-extracted' || input.action === 'forget-hypothesis') {
        if (current.accessEpoch !== input.accessEpoch) throw new ClaimInputError('理解用途已变更。');
        if (input.action === 'correct-extracted' && !isExtractedUnderstanding(current.value)) {
          return [{ kind: 'correct', id, expectedRev, data: { ...memoryAssertion(current.value), text: input.text } }];
        }
        const prior = extractedUnderstanding(current.value);
        if (input.action === 'forget-hypothesis') {
          if (!prior.belief || prior.belief.forgotten) throw new ClaimInputError('假设已撤回。');
          return [{kind: 'correct', id, expectedRev, data: {...prior, sticky: true, belief: {...prior.belief, forgotten: true}}}];
        }
        if (prior.belief?.forgotten) throw new ClaimInputError('假设已撤回。');
        if (input.action === 'forget-extracted') return [{kind: 'retract', id, expectedRev}];
        if (input.action === 'correct-extracted')
          return [{kind: 'correct', id, expectedRev, data: {...prior, text: input.text, sticky: true}}];
        throw new ClaimInputError('记忆操作无效。');
      }
      if (input.action === 'toggle-sticky') {
        if (current.accessEpoch !== input.accessEpoch) throw new ClaimInputError('理解用途已变更。');
        const prior = extractedUnderstanding(current.value);
        if (prior.belief?.forgotten) throw new ClaimInputError('假设已撤回。');
        return [{ kind: 'correct', id, expectedRev, data: { ...prior, sticky: input.sticky }, sticky: input.sticky }];
      }
      if (input.action === 'retract') return [{ kind: 'retract', id, expectedRev }];
      if (input.action === 'teaching') {
        if (input.enabled === current.purpose.includes('teaching')) return [];
        return [{ kind: 'set_purpose', id, expectedRev,
          purpose: input.enabled ? ['storage', 'teaching'] : ['storage'] }];
      }
    }
    throw new ClaimInputError('旧版 V1 记忆写入已退役，请使用 V2 实证理解。');
  },
});
