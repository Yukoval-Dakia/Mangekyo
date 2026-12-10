import { defineCommand } from '@mangekyo/kernel';
import { creation, object } from '../views/study-values.ts';
import { offlinePackRecord, studyRecord, studyRecordType, submitOfflinePack } from '../views/turn-values.ts';

export default defineCommand({
  type: submitOfflinePack, destructive: true,
  schema: creation(input => {
    const raw = object(input);
    if (raw.consent !== 'teaching') throw new Error('请确认保存本次学习记录。');
    return { ...studyRecord(raw.record), offlinePack: offlinePackRecord(raw.pack) };
  }),
  write: (_ctx, { id, data }) => [{
    kind: 'create', id, factType: studyRecordType, data: { ...data, submittedAt: new Date().toISOString() },
    purpose: ['storage', 'teaching'],
  }],
});
