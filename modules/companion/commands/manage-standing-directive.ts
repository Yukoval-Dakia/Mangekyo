import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import { toJson } from '../facts/shared/values.ts';
import { manageStandingDirectiveCommand, standingDirective, standingDirectiveType, type StandingDirective } from '../views/standing-directive.ts';
import { parseStandingDirectiveInput } from './research/directive-input.ts';
import { readForCreation } from './research/current-fact.ts';
import { researchPurpose } from '../views/research.ts';

class DirectiveInputError extends Error {}

export default defineCommand({
  type: manageStandingDirectiveCommand,
  destructive: true,
  schema: { parse: parseStandingDirectiveInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const id = factId(input.id);
    if (input.action === 'create') {
      if (await readForCreation(ctx.read, id)) throw new DirectiveInputError('同标识嘱托已存在，请用修订操作。');
      return [{
        kind: 'create',
        id,
        factType: standingDirectiveType,
        sticky: true,
        purpose: ['storage', researchPurpose],
        data: toJson<StandingDirective>({
          text: input.text, match: input.match ?? { kind: 'any_delta' }, status: 'active', directivesVersion: 1, fireCount: 0,
        }),
      }];
    }
    const fact = await ctx.read.fact(id, { mode: 'following' });
    if (fact.type !== standingDirectiveType) throw new DirectiveInputError('对象不是长期嘱托。');
    if (fact.ref.rev !== input.expectedRev) throw new DirectiveInputError('嘱托版本已变更，请重读后再操作。');
    const current = standingDirective(fact.value);
    const revise = (next: typeof current): readonly FactWrite[] => [{
      kind: 'correct', id, expectedRev: input.expectedRev, data: toJson(next),
    }];
    switch (input.action) {
      case 'pause':
        if (current.status !== 'active') throw new DirectiveInputError('只有进行中的嘱托可以暂停。');
        return revise({ ...current, status: 'paused' });
      case 'resume':
        if (current.status !== 'paused') throw new DirectiveInputError('只有已暂停的嘱托可以恢复。');
        return revise({ ...current, status: 'active' });
      case 'cancel':
        if (current.status === 'cancelled') throw new DirectiveInputError('嘱托已经撤销。');
        return revise({ ...current, status: 'cancelled' });
      case 'revise':
        if (current.status === 'cancelled') throw new DirectiveInputError('已撤销的嘱托不能修订。');
        return revise({ ...current, text: input.text, match: input.match ?? current.match });
      case 'mark_fired': {
        if (current.status !== 'active') throw new DirectiveInputError('只有进行中的嘱托可以登记触发。');
        return revise({ ...current, lastFiredAt: input.firedAt, fireCount: current.fireCount + 1 });
      }
      default:
        throw new DirectiveInputError('未知的嘱托操作。');
    }
  },
});
