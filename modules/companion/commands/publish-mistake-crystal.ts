import { defineCommand, isFactNotFound, type FactWrite, type ReadContext } from '@mangekyo/kernel';
import { crystalId, crystalRecord, crystalRevision } from '../facts/memory/crystal-fields.ts';
import {
  mistakeCrystal, mistakeCrystalType, publishMistakeCrystalCommand, storedCrystal, strategicBypass, type CrystalSourceRef,
} from '../views/mistake-crystal-def.ts';

function crystalInput(value: unknown) {
  const input = crystalRecord(value, '错因规律写入');
  const id = crystalId(input.id, '错因规律');
  if (input.action === 'strategic_bypass') {
    const data = strategicBypass(input.data);
    if (data.withdrawn) throw new Error('不能创建已撤销的单题放行。');
    return { action: input.action, id, data } as const;
  }
  if (input.action === 'publish') {
    const data = mistakeCrystal(input.data);
    if (data.withdrawn) throw new Error('不能以退库状态发布错因规律。');
    const expectedRev = input.expectedRev === undefined ? undefined : crystalRevision(input.expectedRev, '错因规律版本');
    return { action: 'publish' as const, id, data, expectedRev };
  }
  if (input.action === 'withdraw') {
    if (input.by !== 'learner' && input.by !== 'revoked') throw new Error('错因规律退库方式无效。');
    return { action: 'withdraw' as const, id, by: input.by, expectedRev: crystalRevision(input.expectedRev, '错因规律版本') };
  }
  if (input.action === 'restore') {
    const expectedRev = crystalRevision(input.expectedRev, '错因规律版本');
    const priorRev = crystalRevision(input.priorRev, '错因规律前序版本');
    return { action: 'restore' as const, id, expectedRev, priorRev };
  }
  throw new Error('错因规律操作无效。');
}

/**
 * D06 gate shared by publish and restore: a crystal may only carry witnesses that are still the pinned,
 * incorrect, teaching-visible attempts it was distilled from. The command runs as a companion `revise`,
 * so a crystal never latches `sticky` (which would later block its own D06 retirement).
 */
async function verifyCrystalSources(read: Pick<ReadContext, 'fact'>, refs: readonly CrystalSourceRef[]) {
  for (const ref of refs) {
    const source = await read.fact(ref.id, { mode: 'pinned', rev: ref.rev });
    const feedback = (source.value as { feedback?: { questionId: string; result: string }[] }).feedback;
    if (source.type !== 'activity.workbookAttempt' || source.accessEpoch !== ref.accessEpoch ||
        !source.purpose.some(use => use === 'teaching' || use === 'all') || !Array.isArray(feedback) ||
        !feedback.some(item => item.questionId === ref.itemId && ['incorrect', 'partial'].includes(item.result)))
      throw new Error('错因规律的原始作答已变化、不可用或未授权教学用途。');
  }
}

/** Single writer for crystals: publish supersedes in place, withdraw keeps an auditable id-only record when sources were revoked. */
export default defineCommand({
  type: publishMistakeCrystalCommand,
  destructive: false,
  schema: { parse: crystalInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    if (input.action === 'strategic_bypass') {
      const source = await ctx.read.fact(input.data.questionId, { mode: 'following' });
      if (!['content.asset', 'activity.workspaceEntry'].includes(source.type)
        || crystalRecord(source.value, '放行题源').kind !== 'question') throw new Error('放行题源不可用。');
      return [{ kind: 'create', id: input.id, factType: mistakeCrystalType, purpose: ['storage'], data: input.data }];
    }
    const current = await ctx.read.fact(input.id, { mode: 'following' }).catch(error => {
      if (input.action === 'publish' && isFactNotFound(error)) return undefined;
      throw error;
    });
    if (input.action === 'publish') {
      await verifyCrystalSources(ctx.read, input.data.sourceRefs);
      if (current) {
        if (current.type !== mistakeCrystalType || current.ref.rev !== input.expectedRev
          || 'kind' in storedCrystal(current.value)) throw new Error('错因规律版本已变化。');
        return [{ kind: 'revise', id: input.id, expectedRev: current.ref.rev, data: { ...input.data, supersedes: current.ref.rev } }];
      }
      if (input.expectedRev !== undefined) throw new Error('错因规律版本已变化。');
      return [{ kind: 'create', id: input.id, factType: mistakeCrystalType, purpose: ['storage', 'teaching'], data: { ...input.data, supersedes: null } }];
    }
    if (!current || current.type !== mistakeCrystalType || current.ref.rev !== input.expectedRev) throw new Error('错因规律版本已变化。');
    if (input.action === 'withdraw') {
      const prior = storedCrystal(current.value);
      if ('kind' in prior) {
        if (input.by !== 'learner' || prior.withdrawn) throw new Error('单题放行已失效。');
        return [{ kind: 'revise', id: input.id, expectedRev: current.ref.rev, data: { ...prior, withdrawn: 'learner' } }];
      }
      if (prior.withdrawn) throw new Error('错因规律已退库。');
      return [{
        kind: 'revise', id: input.id, expectedRev: current.ref.rev,
        data: input.by === 'revoked'
          ? { conceptId: prior.conceptId, patternKey: prior.patternKey, rule: '', sourceRefs: [], supersedes: prior.supersedes, withdrawn: 'revoked' }
          : { ...prior, withdrawn: 'learner' },
      }];
    }
    const prior = await ctx.read.fact(input.id, { mode: 'pinned', rev: input.priorRev });
    const data = mistakeCrystal(prior.value);
    if (data.withdrawn) throw new Error('先前的错因规律不可恢复。');
    // Undo never resurrects a witness that was saved-only, retracted or erased since the publish.
    await verifyCrystalSources(ctx.read, data.sourceRefs);
    return [{ kind: 'revise', id: input.id, expectedRev: current.ref.rev, data: { ...data, supersedes: input.priorRev } }];
  },
});
