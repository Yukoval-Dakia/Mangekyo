import { defineCommand } from '@mangekyo/kernel';
import { storagePurpose } from '../library-values.ts';
import { creation } from '../values.ts';
import {
  gradeWorkbookCorrectionAnswer, openWorkbookCorrectionTarget, recordWorkbookCorrection,
  workbookCorrectionTarget, workbookCorrectionType,
} from '../workbook-correction.ts';

export default defineCommand({
  type: recordWorkbookCorrection, destructive: false, schema: creation(workbookCorrectionTarget),
  async write(ctx, { id, data }) {
    const { fact, attempt, question, index } = await openWorkbookCorrectionTarget(ctx.read, data);
    const graded = data.correctedAnswer !== undefined
      ? gradeWorkbookCorrectionAnswer(attempt, question, index, data.correctedAnswer)
      : undefined;
    return [{
      kind: 'create', id, factType: workbookCorrectionType, purpose: [storagePurpose],
      data: { ...data, ...(graded ?? {}), accessEpoch: fact.accessEpoch, correctedAt: new Date().toISOString() },
    }];
  },
});
