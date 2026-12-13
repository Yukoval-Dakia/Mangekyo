import { defineDeriver, type FactId } from '@mangekyo/kernel';
import { scoreCapturedPaper } from './captured-paper/grading.ts';
import { readCapturedPaperEvidence, type CapturedPaperGradeInput } from '../views/captured-paper-grade.ts';
import slot from '../slots/captured-paper-grade.ts';

export default defineDeriver({
  name: 'activity/captured-paper-grade', version: '1', slot: slot.type,
  async gather({ read }, { documentId }: { documentId: FactId }) {
    return { kind: 'input', data: await readCapturedPaperEvidence(read, documentId), effects: [] };
  },
  derive(input: CapturedPaperGradeInput) {
    return { kind: 'value', value: scoreCapturedPaper(input) };
  },
});
