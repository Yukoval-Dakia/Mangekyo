import { defineCommand } from '@mangekyo/kernel';
import { storagePurpose } from '../views/library-values.ts';
import { creation, object } from '../views/study-values.ts';
import { gradeWorkbookCorrectionAnswer, openWorkbookCorrectionTarget } from '../views/workbook-correction.ts';
import { recordWorkbookCorrection, workbookCorrectionTarget, workbookCorrectionType } from '../views/workbook-correction-values.ts';

const parseCorrectionCommand = (raw: unknown) => {
  const base = creation(workbookCorrectionTarget).parse(raw);
  const purpose = object(raw).purpose;
  if (purpose !== undefined && purpose !== storagePurpose && purpose !== 'teaching') {
    throw new Error('订正用途只支持仅存储或用于教学。');
  }
  return { ...base, ...(purpose === 'teaching' ? { purpose: 'teaching' as const } : {}) };
};

export default defineCommand({
  type: recordWorkbookCorrection, destructive: false, schema: { parse: parseCorrectionCommand },
  async write(ctx, { id, data, purpose }) {
    const { fact, attempt, question, index } = await openWorkbookCorrectionTarget(ctx.read, data);
    const graded = data.correctedAnswer !== undefined
      ? gradeWorkbookCorrectionAnswer(attempt, question, index, data.correctedAnswer)
      : undefined;
    return [{
      kind: 'create', id, factType: workbookCorrectionType,
      purpose: purpose === 'teaching' ? [storagePurpose, 'teaching'] : [storagePurpose],
      data: { ...data, ...(graded ?? {}), accessEpoch: fact.accessEpoch, correctedAt: new Date().toISOString() },
    }];
  },
});
