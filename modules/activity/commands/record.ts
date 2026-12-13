import { defineCommand } from '@mangekyo/kernel';
import { creation } from '../views/study-values.ts';
import { studyRecord, studyRecordType } from '../views/turn-values.ts';
export default defineCommand({
  type: 'activity.recordEvidence', destructive: false, schema: creation(studyRecord),
  write: (_ctx, { id, data }) => [
    { kind: 'create', id, factType: studyRecordType, data, purpose: ['storage', 'teaching'] },
  ],
});
