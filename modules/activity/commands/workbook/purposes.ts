import { storagePurpose } from '../../views/library-values.ts';
import { retentionTeachingPurpose } from '../../views/retention-posttest.ts';
import { workbookAssessmentPurpose, type WorkbookPaper } from '../../views/workbook-values.ts';

export function workbookPurposes(paper: WorkbookPaper, controlled: boolean) {
  const attachments = paper.assessmentRelease ? [storagePurpose, workbookAssessmentPurpose] : [storagePurpose];
  return { attachments, fact: controlled ? [storagePurpose, retentionTeachingPurpose] : attachments };
}
