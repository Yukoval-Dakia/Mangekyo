import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { assertionId, assertionRevision } from '../facts/memory/assertion-fields.ts';
import { hiddenMemoryPurpose, manageMemoryAssertionCommand, memoryAssertion, memoryAssertionType } from '../views/memory-assertion.ts';
import { extractedUnderstanding, isExtractedUnderstanding } from '../views/understanding.ts';
import { claimId, claimRecord, claimRef, ClaimInputError, claimText } from '../views/claim.ts';

function assertionTarget(input: unknown) {
  const { id, rev: expectedRev, accessEpoch } = claimRef(input);
  return { id, expectedRev, accessEpoch };
}

export default defineCommand({
  type: manageMemoryAssertionCommand,
  destructive: true,
  schema: { parse(value: unknown) {
    const input = claimRecord(value);
    const {action} = input;
    if (action === 'undo-extracted')
      return { action, id: claimId(input.id), expectedRev: undefined, token: claimId(input.token) } as const;
    if (action === 'hide-for-undo' || action === 'restore-hidden') {
      const target = assertionTarget(input);
      const purposes = action === 'restore-hidden' ? input.purposes : [];
      if (!Array.isArray(purposes) || purposes.some(use => typeof use !== 'string' || use === hiddenMemoryPurpose))
        throw new ClaimInputError('原记忆用途不可恢复。');
      return { action, ...target, purposes: purposes as string[] } as const;
    }
    if (action === 'forget-extracted' || action === 'forget-hypothesis') return { action, ...assertionTarget(input) } as const;
    if (action === 'correct-extracted')
      return { action, ...assertionTarget(input), text: claimText(input.text, 600).trim() } as const;
    if (action === 'toggle-sticky') {
      const target = assertionTarget(input);
      if (typeof input.sticky !== 'boolean') throw new ClaimInputError('锁定状态无效。');
      return { action, ...target, sticky: input.sticky } as const;
    }
    const id = assertionId(input.id);
    if (action === 'retract') return { action, id, expectedRev: assertionRevision(input.expectedRev) } as const;
    if (action === 'teaching' && typeof input.enabled === 'boolean')
      return { action, id, expectedRev: assertionRevision(input.expectedRev), enabled: input.enabled } as const;
    if (action === 'save') throw new Error('旧版 V1 记忆断言写入已退役，请使用 V2 实证理解。');
    throw new Error('记忆操作无效。');
  } },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const { action, id, expectedRev } = input;
    if (action !== 'undo-extracted' && expectedRev === undefined)
      throw new ClaimInputError('旧版 V1 记忆写入已退役，请使用 V2 实证理解。');
    const current = await ctx.read.fact(id, { mode: 'following' });
    if (action === 'undo-extracted') {
      if (current.type !== memoryAssertionType) throw new ClaimInputError('理解类型已变化。');
      const data = extractedUnderstanding(current.value);
      if (data.sticky || data.undo_token !== input.token) throw new ClaimInputError('理解已由本人修改。');
      return [{kind: 'retract', id, expectedRev: current.ref.rev}];
    }
    if (current.type !== memoryAssertionType || current.ref.rev !== expectedRev)
      throw new ClaimInputError('记忆类型或版本已变更。');
    if (action === 'retract') return [{ kind: 'retract', id, expectedRev }];
    if (action === 'teaching') {
      if (input.enabled === current.purpose.includes('teaching')) return [];
      return [{ kind: 'set_purpose', id, expectedRev, purpose: input.enabled ? ['storage', 'teaching'] : ['storage'] }];
    }
    if (current.accessEpoch !== input.accessEpoch) throw new ClaimInputError('理解用途已变更。');
    if (action === 'hide-for-undo' || action === 'restore-hidden') {
      const hidden = current.purpose.length === 1 && current.purpose[0] === hiddenMemoryPurpose;
      if (hidden !== (action === 'restore-hidden')) throw new ClaimInputError('这条理解的状态已变更。');
      return [{ kind: 'set_purpose', id, expectedRev, purpose: hidden ? input.purposes : [hiddenMemoryPurpose] }];
    }
    if (action === 'correct-extracted' && !isExtractedUnderstanding(current.value))
      return [{ kind: 'correct', id, expectedRev, data: { ...memoryAssertion(current.value), text: input.text } }];
    const prior = extractedUnderstanding(current.value);
    if (prior.kind === 'misconception') {
      if (action === 'forget-extracted' || action === 'forget-hypothesis') return [{ kind: 'retract', id, expectedRev }];
      throw new ClaimInputError('旧错因仅供回看。');
    }
    if (prior.belief?.forgotten) throw new ClaimInputError('假设已撤回。');
    if (action === 'forget-hypothesis') {
      if (!prior.belief) throw new ClaimInputError('假设已撤回。');
      return [{ kind: 'correct', id, expectedRev, data: { ...prior, sticky: true, belief: { ...prior.belief, forgotten: true } } }];
    }
    if (action === 'forget-extracted') return [{ kind: 'retract', id, expectedRev }];
    if (action === 'toggle-sticky')
      return [{ kind: 'correct', id, expectedRev, data: { ...prior, sticky: input.sticky }, sticky: input.sticky }];
    if (action === 'correct-extracted')
      return [{ kind: 'correct', id, expectedRev, data: { ...prior, text: input.text, sticky: true } }];
    throw new ClaimInputError('记忆操作无效。');
  },
});
