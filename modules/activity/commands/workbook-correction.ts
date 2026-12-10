import { defineCommand } from '@mangekyo/kernel';
import { storagePurpose } from '../views/library-values.ts';
import { creation } from '../views/study-values.ts';
import { gradeWorkbookCorrectionAnswer, openWorkbookCorrectionTarget } from '../views/workbook-correction.ts';
import { recordWorkbookCorrection, workbookCorrectionTarget, workbookCorrectionType } from '../views/workbook-correction-values.ts';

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
