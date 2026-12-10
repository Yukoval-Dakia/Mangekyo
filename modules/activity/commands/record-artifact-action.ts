import { defineCommand } from '@mangekyo/kernel';
import { creation } from '../views/study-values.ts';
import { artifactActionRecord } from '../views/artifact-action-values.ts';

export default defineCommand({
  type: 'activity.recordArtifactAction', destructive: false, schema: creation(artifactActionRecord),
  write: (_ctx, { id, data }) => [
    { kind: 'create', id, factType: 'activity.artifactAction', data, purpose: ['teaching'] },
  ],
});
