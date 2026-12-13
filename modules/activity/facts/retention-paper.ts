import { defineFact } from '@mangekyo/kernel';
import { retentionPaperType } from '../views/workbook-reference-values.ts';
import paperFact from './workbook-paper.ts';

function retentionPaper(input: unknown) {
  const paper = paperFact.schema.parse(input);
  const [item] = paper.questions;
  if (
    paper.questions.length !== 1 || !item || item.kind === 'rubric' ||
    (item.kind === 'exact' && item.selfCheck) || paper.materialId !== null || paper.assessmentRelease
  ) throw new Error('受控后测须使用一题可确定性正式判分的冻结卷。');
  return paper;
}

export default defineFact({ type: retentionPaperType, schema: { parse: retentionPaper } });
