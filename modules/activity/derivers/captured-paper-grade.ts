import { defineDeriver, type FactId } from '@mangekyo/kernel';
import { deriveCapturedPaperGrade, gatherCapturedPaperGrades } from '../views/captured-paper-grade.ts';
import slot from '../slots/captured-paper-grade.ts';

export default defineDeriver({
  name: 'activity/captured-paper-grade', version: '1', slot: slot.type,
  async gather({ read }, { documentId }: { documentId: FactId }) {
    return { kind: 'input', data: await gatherCapturedPaperGrades(read, documentId), effects: [] };
  },
  derive: deriveCapturedPaperGrade,
});
