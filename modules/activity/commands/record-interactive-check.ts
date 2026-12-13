import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import { interactiveCheck, interactiveCheckType, recordInteractiveCheck } from '../views/interactive-check.ts';
import { studyTurn } from '../views/turn-values.ts';
import { allowsPurpose } from '../views/validation.ts';

export default defineCommand({
  type: recordInteractiveCheck, destructive: false, schema: { parse: interactiveCheck },
  async write(ctx, data): Promise<readonly FactWrite[]> {
    const purpose = ['storage'];
    if (data.turnId) {
      const turn = await ctx.read.fact(factId(data.turnId), { mode: 'following' });
      if (turn.type !== 'activity.studyTurn') throw new Error('追问来源无效。');
      const source = studyTurn(turn.value);
      if (source.turnOnly || source.sessionId !== data.sessionId) throw new Error('本轮无法保存追问。');
      if (allowsPurpose(turn.purpose, 'teaching')) purpose.push('teaching');
    }
    return [{ kind: 'create', id: factId(data.checkId), factType: interactiveCheckType, data, purpose }];
  },
});
