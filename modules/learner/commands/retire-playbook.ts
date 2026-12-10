import { defineCommand, derivationId, factId, type FactWrite, type Revision } from '@mangekyo/kernel';
import { integer, openWitness, record, text } from '../views/memory-evidence.ts';
import { openReflection, playbook, playbookType, readPlaybookLift, retirePlaybookCommand, verifiedStatus } from '../views/playbook.ts';

// 「教研团经验本」一键删除。撤回本身是命令、保留历史；destructive 标记让
// AI 发起的删除自动降为提案等本人确认，本人发起则立即生效于下一轮召回。
// 兼容形态：带 version+liftId 的请求沿用 v1 语义——必须存在与提案一致的
// 显著负向 Lift，否则拒绝；不带 liftId 的是本人在经验本上的主权删除，
// 无需负向实证前置条件。
export default defineCommand({
  type: retirePlaybookCommand,
  destructive: true,
  schema: {
    parse(value) {
      const input = record(value);
      const base = { id: factId(text(input.id, 26)), expectedRev: integer(input.expectedRev, 1) as Revision };
      if (input.liftId === undefined) return { ...base, version: null as number | null, liftId: null as string | null };
      return { ...base, version: integer(input.version, 1), liftId: derivationId(text(input.liftId, 26)) as unknown as string };
    },
  },
  async write(ctx, { id, expectedRev, version, liftId }): Promise<readonly FactWrite[]> {
    const fact = await ctx.read.fact(id, { mode: 'following' });
    if (fact.type !== playbookType || fact.ref.rev !== expectedRev) throw new Error('经验版本已变化。');
    if (liftId === null) return [{ kind: 'retract', id, expectedRev }];
    const proposal = playbook(fact.value, { allowStatus: true });
    if (proposal.version !== version) throw new Error('策略版本已变化。');
    await openReflection(ctx.read, proposal);
    const current = verifiedStatus(id, proposal, await readPlaybookLift(ctx.read, ctx.learner, id, proposal));
    if (current.status !== 'demoted' || current.liftId !== liftId) throw new Error('当前策略缺少提案所依据的显著负 Lift。');
    for (const ref of current.verificationRefs) await openWitness(ctx.read, ref, 'background-research');
    return [{ kind: 'retract', id, expectedRev }];
  },
});
