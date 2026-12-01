import { defineCommand, isFactNotFound, type FactWrite } from '@mangekyo/kernel';
import {
  crystalInput, mistakeCrystal, mistakeCrystalType, publishMistakeCrystalCommand,
} from '../mistake-crystal-def.ts';

/** Single writer for crystals: publish supersedes in place, withdraw keeps an auditable id-only record when sources were revoked. */
export default defineCommand({
  type: publishMistakeCrystalCommand,
  destructive: false,
  schema: { parse: crystalInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    if (input.action === 'publish') {
      for (const ref of input.data.sourceRefs) {
        const source = await ctx.read.fact(ref.id, { mode: 'pinned', rev: ref.rev });
        const feedback = (source.value as { feedback?: { questionId: string; result: string }[] }).feedback;
        if (source.type !== 'activity.workbookAttempt' || source.accessEpoch !== ref.accessEpoch || !Array.isArray(feedback) ||
          !feedback.some(item => item.questionId === ref.itemId && ['incorrect', 'partial'].includes(item.result)))
          throw new Error('错因规律的原始作答已变化或不可用。');
      }
    }
    const current = await ctx.read.fact(input.id, { mode: 'following' }).catch(error => {
      if (input.action === 'publish' && isFactNotFound(error)) return undefined;
      throw error;
    });
    if (input.action === 'publish') {
      if (current) {
        if (current.type !== mistakeCrystalType || current.ref.rev !== input.expectedRev) throw new Error('错因规律版本已变化。');
        return [{ kind: 'correct', id: input.id, expectedRev: current.ref.rev, data: { ...input.data, supersedes: current.ref.rev } }];
      }
      if (input.expectedRev !== undefined) throw new Error('错因规律版本已变化。');
      return [{ kind: 'create', id: input.id, factType: mistakeCrystalType, purpose: ['storage', 'teaching'], data: { ...input.data, supersedes: null } }];
    }
    if (!current || current.type !== mistakeCrystalType || current.ref.rev !== input.expectedRev) throw new Error('错因规律版本已变化。');
    if (input.action === 'withdraw') {
      const prior = mistakeCrystal(current.value);
      if (prior.withdrawn) throw new Error('错因规律已退库。');
      return [{
        kind: 'correct', id: input.id, expectedRev: current.ref.rev,
        data: input.by === 'revoked'
          ? { conceptId: prior.conceptId, patternKey: prior.patternKey, rule: '', sourceRefs: [], supersedes: prior.supersedes, withdrawn: 'revoked' }
          : { ...prior, withdrawn: 'learner' },
      }];
    }
    const prior = await ctx.read.fact(input.id, { mode: 'pinned', rev: input.priorRev });
    const data = mistakeCrystal(prior.value);
    if (data.withdrawn) throw new Error('先前的错因规律不可恢复。');
    return [{ kind: 'correct', id: input.id, expectedRev: current.ref.rev, data: { ...data, supersedes: input.priorRev } }];
  },
});
