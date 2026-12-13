import { defineCommand } from '@mangekyo/kernel';
import { externalSourceTarget, refreshExternalSourceCommand } from '../views/external-source.ts';
import { checkExternalAdmission, readExternalSourceTarget, reviseSourceWrite } from './external/admission.ts';
import { compareExternalObservation, observationInput } from './external/observation.ts';
import { stampExternalBlockRevisions } from '../views/external-diff.ts';
import { externalRecord, verifyExternalBlockHashes } from '../views/external-values.ts';
import { sourceEnvelope } from '../views/source.ts';

export default defineCommand({
  type: refreshExternalSourceCommand,
  destructive: false,
  schema: {
    parse(input: unknown) {
      const target = externalSourceTarget(input);
      const row = externalRecord(input);
      if (row.observation !== undefined) return { ...target, ...observationInput(row) };
      const envelope = sourceEnvelope(row.envelope);
      if (envelope.externalBlockRevisions !== undefined) throw new Error('刷新输入不能指定外部块版本。');
      return { ...target, envelope };
    },
  },
  async write(ctx, input) {
    const { current, source } = await readExternalSourceTarget(ctx, input);
    await checkExternalAdmission(ctx, input.id, 'envelope' in input ? input.envelope : source, current.purpose);
    const observationWrites = await compareExternalObservation(ctx.read, input.id, source, input);
    if ('envelope' in input) {
      const revision = reviseSourceWrite(current, input.expectedRev, input.envelope);
      await verifyExternalBlockHashes(revision.data);
      return [{ ...revision, data: { ...revision.data,
        externalBlockRevisions: stampExternalBlockRevisions(source, revision.data, current.ref.rev),
      } }];
    }
    return observationWrites;
  },
});
