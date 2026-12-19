import { int32Revision, isDurationMs, isInt32Revision, parseUniqueList } from '../../views/validation.ts';
import { workbookAssessmentConsent, workbookRequestId } from '../../views/workbook-reference-values.ts';
import type { WorkbookAttempt, WorkbookAttemptRequest } from '../../views/workbook-values.ts';
import { isQuestionId, isRawAnswer, maxQuestions, record } from './fields.ts';

const duration = (value: unknown, minimum: number): number => {
  if (!isDurationMs(value, minimum)) throw new Error(`有效用时须为 ${minimum} 毫秒至 24 小时之间的整数毫秒。`);
  return value;
};

type Sitting = Pick<WorkbookAttempt, 'paperRev' | 'pacing' | 'effectiveDurationMs' | 'focusIds'>;

export function workbookPacingFields(row: Record<string, unknown>): Sitting {
  const result: Sitting = {};
  if (row.paperRev !== undefined) result.paperRev = int32Revision(row.paperRev, () => new Error('交卷卷版无效。'));
  if (row.focusIds !== undefined) {
    const ids = row.focusIds;
    if (!result.paperRev || !Array.isArray(ids) || !ids.length || ids.length > maxQuestions ||
        !ids.every(isQuestionId) || new Set(ids).size !== ids.length)
      throw new Error('重做需指定卷版和不重复的题位。');
    result.focusIds = [...ids].sort();
  }
  if (row.effectiveDurationMs !== undefined) {
    result.effectiveDurationMs = duration(row.effectiveDurationMs, result.paperRev === undefined ? 1 : 0);
  }
  if (row.pacing === undefined) return result;
  if (result.paperRev === undefined || result.effectiveDurationMs === undefined) throw new Error('逐题过程需要卷版和整卷有效用时。');
  const pacing = record(row.pacing);
  if (pacing.version !== 1 || Object.keys(pacing).length !== 2 || !Array.isArray(pacing.items) || pacing.items.length > maxQuestions) {
    throw new Error('逐题过程版本或行数无效。');
  }
  const seen = new Set<string>();
  let total = 0;
  const items = Array.from(pacing.items, (value): NonNullable<WorkbookAttempt['pacing']>['items'][number] => {
    const { questionId, effectiveDurationMs, skipped, returned, ...extra } = record(value);
    if (!isQuestionId(questionId) || seen.has(questionId)) throw new Error('逐题过程题位无效或重复。');
    if (result.focusIds && !result.focusIds.includes(questionId)) throw new Error('计时超出了重做范围。');
    if (typeof skipped !== 'boolean' || typeof returned !== 'boolean' || (!skipped && returned) || Object.keys(extra).length) throw new Error('逐题过程的跳过或返回标记无效。');
    const ms = duration(effectiveDurationMs, 0);
    seen.add(questionId);
    total += ms;
    return { questionId, effectiveDurationMs: ms, ...(skipped ? { skipped, returned } : { skipped, returned: false }) };
  });
  if (total > result.effectiveDurationMs) throw new Error('逐题有效用时总和超过了整卷有效用时。');
  result.pacing = { version: 1, items };
  return result;
}

export function assessmentConsent(
  value: unknown, focusIds?: string[],
): Pick<WorkbookAttemptRequest, 'assessmentConsent'> {
  if (value === undefined) return {};
  if (value === workbookAssessmentConsent) return { assessmentConsent: focusIds ?? value };
  if (!Array.isArray(value) || value.length > maxQuestions ||
      value.some(id => typeof id !== 'string' || !id.length || id.length > 240 || (focusIds && !focusIds.includes(id))))
    throw new Error('自动评阅授权格式无效。');
  return { assessmentConsent: [...new Set<string>(value)].sort() };
}

export function assessmentDestination(value: unknown): Pick<WorkbookAttemptRequest, 'assessmentDestination'> {
  if (value === undefined) return {};
  const { providerId, baseUrl, model, protocol, accountRevision } = record(value);
  if ([providerId, baseUrl, model, protocol, accountRevision].some(
    field => typeof field !== 'string' || !field.trim() || field.length > 512,
  )) throw new Error('批改模型确认信息无效。');
  return { assessmentDestination: { providerId, baseUrl, model, protocol, accountRevision } as NonNullable<
    WorkbookAttemptRequest['assessmentDestination']
  > };
}

export function workbookPreSubmitRevisions(value: unknown): Pick<WorkbookAttemptRequest, 'preSubmitRevisions'> {
  if (value === undefined) return {};
  return {
    preSubmitRevisions: parseUniqueList(
      value, maxQuestions,
      entry => {
        const { draftRequestId, paperRev, itemId, originalAnswer, ...extra } = record(entry);
        if (Object.keys(extra).length) throw new Error('交卷自检记录包含未知字段。');
        const draftId = workbookRequestId(draftRequestId);
        if (!isInt32Revision(paperRev)) throw new Error('交卷自检卷版无效。');
        if (!isQuestionId(itemId)) throw new Error('交卷自检题位无效或重复。');
        if (!isRawAnswer(originalAnswer)) throw new Error('交卷自检原答格式无效。');
        return { draftRequestId: draftId, paperRev, itemId, originalAnswer };
      },
      entry => entry.itemId, () => new Error('交卷自检记录无效。'), () => new Error('交卷自检题位无效或重复。'),
    ),
  };
}
