import { defineCommand, factId, type FactWrite, type Revision } from '@mangekyo/kernel';
import { integer, record, text } from '../views/memory-evidence.ts';
import { openReflection, playbook, playbookType, playbookValidUntil } from '../views/playbook.ts';

function proposalInput(value: unknown) {
  const input = record(value);
  return {
    id: factId(text(input.id, 26)),
    data: playbook(input.data),
    expectedRev: input.expectedRev === undefined ? null : integer(input.expectedRev, 1) as Revision,
  };
}

function withExpiryMirror(data: ReturnType<typeof playbook>) {
  const validUntil = playbookValidUntil(data);
  return validUntil === undefined ? data : { ...data, valid_until: validUntil };
}

export default defineCommand({
  type: 'learner.proposePlaybook',
  destructive: false,
  schema: { parse: proposalInput },
  async write(ctx, { id, data, expectedRev }): Promise<readonly FactWrite[]> {
    if (data.governance.sticky === true && data.dedup_meta.origin !== 'learner_explicit')
      throw new Error('锁定须由本人显式治理动作设置。');
    const { teaching } = await openReflection(ctx.read, data);
    const mirrored = withExpiryMirror(data);
    if (expectedRev === null) {
      if (data.version !== 1) throw new Error('策略初版必须为 1。');
      return [{
        kind: 'create', id, factType: playbookType, data: mirrored,
        purpose: ['storage', 'background-research', ...(teaching ? ['teaching'] : [])],
      }];
    }
    const current = await ctx.read.fact(id, { mode: 'following' });
    if (current.type !== playbookType || current.ref.rev !== expectedRev) throw new Error('策略版本已变化。');
    const previous = playbook(current.value, { allowStatus: true });
    if (data.strategyId !== previous.strategyId || data.version !== previous.version + 1)
      throw new Error('修订须保留策略并递增版本。');
    if (!teaching && (current.purpose.includes('teaching') || current.purpose.includes('all')))
      throw new Error('新增依据不允许教学。');
    return [{ kind: 'revise', id, expectedRev, data: mirrored }];
  },
});
