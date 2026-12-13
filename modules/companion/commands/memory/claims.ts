import type { CommandContext, FactSnapshot, FactWrite } from '@mangekyo/kernel';
import {
  ClaimInputError, claimType, editableTurnDirective, matchesClaimEvidence, requirePreservedObjectScope, type ClaimRef,
} from '../../views/claim.ts';
import type { beliefInput } from './belief-input.ts';

export async function readClaimPredecessor(ctx: CommandContext, expected: ClaimRef) {
  const target = await ctx.read.fact(expected.id, { mode: 'following' });
  if (target.type !== claimType || target.ref.rev !== expected.rev || target.accessEpoch !== expected.accessEpoch) {
    throw new ClaimInputError('目标记忆的版本或用途已变更。');
  }
  return target;
}

export const allowsTeaching = (fact: FactSnapshot) => fact.purpose.includes('teaching') || fact.purpose.includes('all');

export async function writeTurnClaims(ctx: CommandContext, entries: ReturnType<typeof beliefInput>['claims']): Promise<readonly FactWrite[]> {
  const writes: FactWrite[] = [];
  for (const { id, data } of entries) {
    if (data.authority !== 'directive') throw new ClaimInputError('对话记忆仅接受主权规则 directive。');
    const ev = data.evidence_refs[0]!;
    const source = await ctx.read.fact(ev.id, { mode: 'following' });
    if (!allowsTeaching(source) || !matchesClaimEvidence(source, ev, ev.excerpt, ev.start)) throw new ClaimInputError('本轮教学用途或原话已变化。');
    if (data.supersedes) {
      const target = await readClaimPredecessor(ctx, data.supersedes);
      if (!allowsTeaching(target)) throw new ClaimInputError('目标记忆不允许教学用途。');
      requirePreservedObjectScope(editableTurnDirective(target.value, data.category).scope, data.scope);
    }
    if (data.scope.kind === 'object') {
      for (const ref of data.scope.basis) {
        const obj = await ctx.read.fact(ref.id, { mode: 'following' });
        if (!allowsTeaching(obj) || obj.ref.rev !== ref.rev || obj.accessEpoch !== ref.accessEpoch) throw new ClaimInputError('学习对象范围已变化。');
      }
    }
    writes.push({ kind: 'create', id, factType: claimType, data, purpose: ['storage', 'teaching'] });
  }
  return writes;
}
