import { defineCommand } from '@mangekyo/kernel';
import { externalRetainedPurposes } from '../facts/external/selection.ts';
import { externalSourceTarget, setExternalPurposeCommand } from '../views/external-source.ts';
import { checkExternalAdmission, readExternalSourceTarget } from './external/admission.ts';
import { externalRecord } from '../views/external-values.ts';

export default defineCommand({
  type: setExternalPurposeCommand,
  destructive: true,
  schema: {
    parse(input: unknown) {
      const { preset } = externalRecord(input);
      if (preset !== 'learning' && preset !== 'storage') throw new Error('该外部来源用途不能保存为长期原件。');
      return { ...externalSourceTarget(input), purpose: externalRetainedPurposes(preset) };
    },
  },
  async write(ctx, target) {
    const { current, source } = await readExternalSourceTarget(ctx, target);
    const narrowing = target.purpose.every(use => current.purpose.includes(use));
    if (narrowing && current.purpose.length === target.purpose.length) return [];
    if (!narrowing) await checkExternalAdmission(ctx, target.id, source, target.purpose);
    return [{ kind: 'set_purpose', id: current.ref.id, expectedRev: current.ref.rev, purpose: target.purpose }];
  },
});
