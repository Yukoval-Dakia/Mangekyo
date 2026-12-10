import { defineCommand, factId, type FactWrite, type Revision } from '@mangekyo/kernel';
import { integer, record, text } from '../views/memory-evidence.ts';
import { applyGovernance, playbook, playbookType, playbookValidUntil, type PlaybookGovernanceAction } from '../views/playbook.ts';

function parseAction(value: unknown): PlaybookGovernanceAction {
  const input = record(value);
  const action = text(input.action, 16);
  if (action === 'pin' || action === 'unpin' || action === 'lock' || action === 'unlock' || action === 'clear_ttl')
    return { action };
  if (action === 'set_ttl') {
    const at = new Date(text(input.ttlUntil, 24));
    if (!Number.isFinite(at.getTime()) || at.toISOString() !== input.ttlUntil) throw new Error('TTL 须为规范 UTC 时间。');
    return { action, ttlUntil: input.ttlUntil as string };
  }
  if (action === 'edit') {
    if (!Array.isArray(input.action_how) || !input.action_how.length) throw new Error('修订需要至少一条做法。');
    const steps = input.action_how.map(item => text(item));
    const trigger = input.trigger_when === undefined ? undefined : (Array.isArray(input.trigger_when) ? input.trigger_when.map(item => text(item)) : (() => { throw new Error('触发条件须为列表。'); })());
    const counters = input.counterexamples === undefined ? undefined : (Array.isArray(input.counterexamples) ? input.counterexamples.map(item => text(item)) : (() => { throw new Error('反例须为列表。'); })());
    return { action, action_how: steps, ...(trigger === undefined ? {} : { trigger_when: trigger }), ...(counters === undefined ? {} : { counterexamples: counters }) };
  }
  throw new Error('治理动作无效。');
}

// 「教研团经验本」一键锁定/修改背后的唯一治理入口。锁定与置顶立即生效：
// 召回层读取 governance 原样尊重；编辑动作递增策略版本并回到 candidate，
// 下一轮静默实证按新做法重新核验。
export default defineCommand({
  type: 'learner.governPlaybook',
  destructive: true,
  schema: {
    parse(value) {
      const input = record(value);
      return {
        id: factId(text(input.id, 26)),
        expectedRev: integer(input.expectedRev, 1) as Revision,
        action: parseAction(input.action),
      };
    },
  },
  async write(ctx, { id, expectedRev, action }): Promise<readonly FactWrite[]> {
    const fact = await ctx.read.fact(id, { mode: 'following' });
    if (fact.type !== playbookType || fact.ref.rev !== expectedRev) throw new Error('经验版本已变化。');
    const current = playbook(fact.value, { allowStatus: true });
    const next = applyGovernance(current, action);
    if (action.action === 'edit') {
      if (next.strategyId !== current.strategyId) throw new Error('治理编辑不可改换策略身份。');
    }
    const validUntil = playbookValidUntil(next);
    const data = validUntil === undefined ? next : { ...next, valid_until: validUntil };
    return [{ kind: 'correct', id, expectedRev, data }];
  },
});
