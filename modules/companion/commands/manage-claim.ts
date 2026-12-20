import { defineCommand } from '@mangekyo/kernel';
import { allowsTeaching, readClaimPredecessor } from './memory/claims.ts';
import { claimId, claimRecord, claimType, claimValue, ClaimInputError, manageClaimCommand, structuredClaim } from '../views/claim.ts';

export default defineCommand({
  type: manageClaimCommand,
  destructive: true,
  schema: {parse(input: unknown) {
    const {id, data} = claimRecord(input);
    const value = structuredClaim(data);
    if (value.origin !== 'learner' || !value.supersedes) throw new ClaimInputError('需要本人操作及目标记忆。');
    return {id: claimId(id), data: {...value, supersedes: value.supersedes}};
  }},
  async write(ctx, {id, data}) {
    const target = await readClaimPredecessor(ctx, data.supersedes);
    const previous = claimValue(target.value);
    const inheritedSafety = previous.version === 1
      ? {
          ...(data.sensitivity === undefined && previous.sensitivity !== undefined
            ? { sensitivity: previous.sensitivity } : {}),
          ...(data.emotionalWeight === undefined && previous.emotionalWeight !== undefined
            ? { emotionalWeight: previous.emotionalWeight } : {}),
        }
      : {};
    const replacement = previous.version === 1 && previous.authority === 'directive'
      ? structuredClaim({
          ...data, ...inheritedSafety, authority: previous.authority, category: previous.category,
          scope: previous.scope, valid_until: previous.valid_until, refusal: previous.refusal,
        })
      : { ...data, ...inheritedSafety };
    const teaching = data.action === 'correct' && allowsTeaching(target);
    return [{kind: 'create', id, factType: claimType, data: { ...replacement, managed_at: new Date().toISOString() },
      purpose: teaching ? ['storage', 'teaching'] : ['storage']}];
  },
});
