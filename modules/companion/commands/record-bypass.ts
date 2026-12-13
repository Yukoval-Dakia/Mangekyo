import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { crystalId, crystalRecord, crystalRevision } from '../facts/memory/crystal-fields.ts';
import { bypassType, recordBypass, strategicBypass } from '../views/mistake-crystal-def.ts';

export default defineCommand({
  type: recordBypass, destructive: false,
  schema: { parse(raw: unknown) {
    const input = crystalRecord(raw, '单题放行');
    const id = crystalId(input.id, '单题放行');
    return input.action === 'withdraw'
      ? { id, expectedRev: crystalRevision(input.expectedRev, '放行版本') } : { id, data: strategicBypass(input.data) };
  } },
  async write({ read }, { id, data, expectedRev }): Promise<readonly FactWrite[]> {
    if (data) {
      const source = await read.fact(data.questionId, { mode: 'following' });
      if (data.withdrawn || !['content.asset', 'activity.workspaceEntry'].includes(source.type) ||
          crystalRecord(source.value, '放行题源').kind !== 'question') throw new Error('放行题源不可用。');
      return [{ kind: 'create', id, factType: bypassType, purpose: ['storage'], data }];
    }
    const current = await read.fact(id, { mode: 'following' });
    const prior = strategicBypass(current.value);
    if (current.type !== bypassType || current.ref.rev !== expectedRev || prior.withdrawn) throw new Error('单题放行已失效。');
    return [{ kind: 'revise', id, expectedRev, data: { ...prior, withdrawn: 'learner' } }];
  },
});
