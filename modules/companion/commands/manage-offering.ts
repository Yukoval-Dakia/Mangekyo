import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import offering from '../facts/offering.ts';
import { fields } from '../facts/offering/contract.ts';
import { parseRevision, toJson } from '../facts/shared/values.ts';
import { manageOffering, offeringSources, offeringType, witnessOffering } from '../views/offering.ts';
import { readForCreation } from './research/current-fact.ts';

function parse(value: unknown) {
  const raw = fields(value, ['op', 'id', 'expectedRev', 'value']);
  if (raw.op === 'withdraw' && typeof raw.id === 'string') {
    fields(raw, ['op', 'id', 'expectedRev']);
    return { op: raw.op, id: factId(raw.id), expectedRev: parseRevision(raw.expectedRev, 1, '撤回须指定版次。') } as const;
  }
  fields(raw, ['op', 'value']);
  const data = offering.schema.parse(raw.value);
  if (raw.op !== 'upsert' || data.status !== 'active') throw new Error('呈递操作无效。');
  return { op: raw.op, id: data.id, expectedRev: data.revision - 1, data } as const;
}

export default defineCommand({
  type: manageOffering, destructive: false, requiredPurpose: 'teaching', schema: { parse },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const { id } = input;
    const previous = await readForCreation(ctx.read, id);
    if ((previous && previous.type !== offeringType) || (previous?.ref.rev ?? 0) !== input.expectedRev)
      throw new Error('呈递版次冲突。');
    if (input.op === 'withdraw') {
      const prior = offering.schema.parse(previous?.value);
      if (prior.status !== 'active') throw new Error('呈递已经撤回。');
      const { version, intentKey, goal, target, intent, revision } = prior;
      return [{ kind: 'revise', id, expectedRev: input.expectedRev, data: {
        version, id, intentKey, goal, target, intent, status: 'withdrawn', revision: revision + 1, replaces: revision,
      } }];
    }
    const { manifest } = input.data;
    if (manifest.learner !== ctx.learner) throw new Error('呈递依据不属于当前学习者。');
    const inputs = await witnessOffering(ctx.read, ctx.learner, offeringSources(manifest));
    const data = toJson({ ...input.data, manifest: { ...manifest, inputs } });
    return previous ? [{ kind: 'revise', id, expectedRev: previous.ref.rev, data }]
      : [{ kind: 'create', id, factType: offeringType, purpose: ['storage', 'teaching'], data }];
  },
});
