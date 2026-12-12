import { defineCommand } from '@mangekyo/kernel';
import artifact from '../facts/calc-artifact.ts';
import { creation } from '../views/study-values.ts';

export default defineCommand({
  type: 'activity.recordCalcArtifact', destructive: false, requiredPurpose: 'teaching',
  schema: creation(artifact.schema.parse),
  write: (_ctx, { id, data }) => [{ kind: 'create', id, data, factType: artifact.type, purpose: ['storage', 'teaching'] }],
});
