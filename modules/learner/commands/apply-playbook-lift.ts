import { defineCommand, derivationId, factId, type FactWrite, type Revision } from '@mangekyo/kernel';
import { integer, openWitness, record, text, witnessList } from '../views/memory-evidence.ts';
import { parseLiftVerdict, withPlaybookExpiry } from '../facts/playbook/values.ts';
import { applyPlaybookLiftCommand, playbook, playbookType, readPlaybookLift } from '../views/playbook.ts';
import { applyLiftTransition } from './playbook/transitions.ts';

export default defineCommand({
  type: applyPlaybookLiftCommand,
  destructive: false,
  schema: {
    parse(value) {
      const input = record(value);
      return {
        id: factId(text(input.id, 26)),
        expectedRev: integer(input.expectedRev, 1) as Revision,
        version: integer(input.version, 1),
        liftId: derivationId(text(input.liftId, 26)),
      };
    },
  },
  async write(ctx, { id, expectedRev, version, liftId }): Promise<readonly FactWrite[]> {
    const source = await ctx.read.fact(id, { mode: 'following' });
    if (source.type !== playbookType || source.ref.rev !== expectedRev) throw new Error('经验版本已变化。');
    const current = playbook(source.value, { allowStatus: true });
    if (current.version !== version) throw new Error('Lift 针对另一策略版本。');
    const slot = await readPlaybookLift(ctx.read, ctx.learner, id, current);
    if (slot.id !== liftId || slot.outcome.kind !== 'value') throw new Error('指定实证已失效。');
    const outcome = record(slot.outcome.value);
    if (outcome.playbookId !== id || outcome.version !== version || outcome.strategyId !== current.strategyId ||
        outcome.polarity !== current.polarity) throw new Error('实证与策略身份不符。');
    const refs = witnessList(outcome.verificationRefs);
    for (const ref of refs) await openWitness(ctx.read, ref, 'teaching');
    const summary = record(outcome.summary);
    const verdict = parseLiftVerdict(summary.verdict);
    if (verdict === 'anti_verified' && current.polarity !== 'anti_pattern' ||
        (verdict === 'verified' || verdict === 'provisional_effective') && current.polarity !== 'effective')
      throw new Error('实证判定与策略极性不符。');
    const stamped = playbook({ ...current, lift: {
      verdict, muHat: summary.muHat, probPositive: summary.probPositive, nEff: summary.nEff,
      distinctDays: summary.distinctDays, lastEvidenceAt: summary.lastEvidenceAt, computedAt: summary.computedAt,
    } }, { allowStatus: true });
    const next = applyLiftTransition(current, stamped.lift!);
    return [{ kind: 'correct', id, expectedRev, data: withPlaybookExpiry(next) }];
  },
});
