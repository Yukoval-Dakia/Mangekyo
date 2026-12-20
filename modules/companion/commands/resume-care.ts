import { defineCommand, KernelCommandError, type FactWrite } from '@mangekyo/kernel';
import carePause from '../facts/care-pause.ts';
import { resumeCare } from '../views/care-pause.ts';
import { resumeCareInput } from './care/input.ts';

export default defineCommand({
  type: resumeCare,
  destructive: true,
  schema: { parse: resumeCareInput },
  async write(ctx, { id, revision }): Promise<readonly FactWrite[]> {
    const fact = await ctx.read.fact(id, { mode: 'following' });
    if (fact.ref.rev !== revision) throw new KernelCommandError('revision_conflict', 'Fact revision conflict');
    const prior = carePause.schema.parse(fact.value);
    if (!prior.active) return [];
    return [{ kind: 'correct', id, expectedRev: revision, data: { ...prior, active: false } }];
  },
});
