import { defineCommand, KernelCommandError, type FactWrite } from '@mangekyo/kernel';
import annotation from '../facts/passage-annotation.ts';
import { positiveRevision, recordParser } from '../views/validation.ts';

const invalid = () => new Error('批注信息无效，请刷新后重试。');

export default defineCommand({
  type: 'activity.savePassageAnnotation', requiredPurpose: 'storage', destructive: true,
  schema: {
    parse(input: unknown) {
      const value = recordParser(invalid)(input);
      if (typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest)) throw invalid();
      return {
        data: annotation.schema.parse(value.data),
        expectedRev: value.expectedRev === null ? null : positiveRevision(value.expectedRev, invalid),
      };
    },
  },
  async write(ctx, { data, expectedRev }): Promise<FactWrite[]> {
    const id = data.annotationId;
    for (const w of data.basis) {
      const source = await ctx.read.fact(w.id, { mode: 'following' });
      if (source.ref.rev !== w.rev || source.accessEpoch !== w.epoch) {
        throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${w.id}`);
      }
    }
    if (expectedRev === null) return [{ kind: 'create', id, factType: annotation.type, data, purpose: ['storage'] }];
    const current = await ctx.read.fact(id, { mode: 'following' });
    if (current.type !== annotation.type || annotation.schema.parse(current.value).sourceId !== data.sourceId) throw invalid();
    return [data.deleted ? { kind: 'retract', id, expectedRev } : { kind: 'correct', id, expectedRev, data }];
  },
});
