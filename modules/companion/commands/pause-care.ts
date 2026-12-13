import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import carePause from '../facts/care-pause.ts';
import { carePauseScope, carePauseTtlMs, pauseCare } from '../views/care-pause.ts';
import { pauseCareInput } from './care/input.ts';

export default defineCommand({
  type: pauseCare,
  destructive: true,
  schema: { parse: pauseCareInput },
  async write(ctx, { id, now }): Promise<readonly FactWrite[]> {
    const current = await ctx.read.fact(id, { mode: 'following' }).catch(() => null);
    const prior = current && carePause.schema.parse(current.value);
    const at = Date.parse(now);
    const data = { active: true, scope: carePauseScope, expiresAt: new Date(at + carePauseTtlMs).toISOString() };
    if (!current) return [{ kind: 'create', id, factType: carePause.type, purpose: ['storage'], data }];
    if (prior?.active && Date.parse(prior.expiresAt) > at) return [];
    return [{ kind: 'correct', id, expectedRev: current.ref.rev, data }];
  },
});
