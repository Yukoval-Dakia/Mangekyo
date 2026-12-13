import { defineCommand } from '@mangekyo/kernel';
import { captureIntakeCommand, intakeFactType, intakePreset, intakePurposes, intakeResearchPurpose, materialType } from '../views/intake-document.ts';
import { captureIntakeInput } from './intake/updates.ts';

export default defineCommand({
  type: captureIntakeCommand,
  destructive: false,
  schema: { parse: captureIntakeInput },
  write: (_ctx, { materialId, intakeId, data }) => {
    const purposes = intakePurposes(intakePreset(data.document.purposePreset));
    return [
      { kind: 'create', id: materialId, factType: materialType, data: data.material, purpose: purposes.filter(use => use !== intakeResearchPurpose) },
      { kind: 'create', id: intakeId, factType: intakeFactType, data: data.document, purpose: purposes },
    ];
  },
});
