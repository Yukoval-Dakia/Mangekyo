import { defineFact } from '@mangekyo/kernel';
import { assessmentRelease } from '../views/assessment-values.ts';
import { parseUniqueList } from '../views/validation.ts';
import { workbookPaperType } from '../views/workbook-reference-values.ts';
import type { WorkbookPaper } from '../views/workbook-values.ts';
import { isQuestionId, maxQuestions, record, timestamp } from './workbook/fields.ts';
import { draftQuestion, paperHeader } from './workbook/questions.ts';

function workbookPaper(input: unknown): WorkbookPaper {
  const row = record(input);
  const parsed = parseUniqueList(row.questions, maxQuestions, (value, index) => {
    const q = record(value);
    if (!isQuestionId(q.id)) throw new Error(`第 ${index + 1} 题标识无效。`);
    return { ...draftQuestion(q, index, true), id: q.id };
  }, q => q.id, () => new Error('试卷题目数量无效。'), () => new Error('试卷题目标识重复。'), false);
  const release = row.assessmentRelease === undefined ? undefined : assessmentRelease(row.assessmentRelease);
  const released = new Set(release?.items.map(item => item.itemId));
  if (parsed.some(item => item.kind === 'bank' && !released.has(item.id))) throw new Error('题库题项缺少冻结评估契约。');
  return { ...paperHeader(row), savedAt: timestamp(row.savedAt, '保存时间'), questions: parsed, ...(release ? { assessmentRelease: release } : {}) };
}

export default defineFact({ type: workbookPaperType, schema: { parse: workbookPaper } });
