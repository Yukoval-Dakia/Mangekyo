import type { JsonObject } from '@mangekyo/kernel';
import { parseTextbookBasis, type TextbookBasis } from '@mangekyo/module-content/views/asset-contract';
import { REQUEST_ID_PATTERN, isInt32Revision, optionalRecord, patternParser, tryFactId, utcTimestamp } from './validation.ts';
import type { WorkbookAttempt, WorkbookPaper, WorkbookSourceQuestionRef } from './workbook-values.ts';

export const workbookPaperType = 'activity.workbookPaper';
export const workbookAttemptType = 'activity.workbookAttempt';
export const workbookGradingVersion = 'workbook-v1';
export const workbookRubricGradingVersion = 'workbook-v2';
export const workbookRubricVersion = 'rubric-v1';
export const workbookAssessmentConsent = 'send-question-answer-rubric';

export const retentionPaperType = 'activity.retentionPaper';
export const posttestIssuanceType = 'activity.retentionPosttest';
export const posttestSubmissionType = 'activity.retentionPosttestSubmission';
export const closedPosttest = 'studio-closed-workbook-v1';
export const retentionDeadline = (value: unknown): string => utcTimestamp(value, () => new Error('需要 UTC 截止时间。'));

export function optionalConceptIds(value: unknown, label: string) {
  if (value == null) return undefined;
  if (!Array.isArray(value) || value.length > 20) throw new Error(`${label}知识点列表无效。`);
  const ids = Array.from(value, tryFactId);
  if (!ids.every(id => id !== undefined)) throw new Error(`${label}知识点标识无效。`);
  return ids.length ? [...new Set(ids)] : undefined;
}

export function sourceQuestionRef(value: unknown): WorkbookSourceQuestionRef | undefined {
  if (value == null) return undefined;
  const row = optionalRecord(value);
  if (!row || row.id === undefined || row.rev === undefined) throw new Error('来源题目引用必须是 {id, rev}。');
  if (!isInt32Revision(row.rev)) throw new Error('来源题目版本无效。');
  const id = tryFactId(row.id);
  if (!id) throw new Error('来源题目标识无效。');
  return { id, rev: row.rev };
}

export function sharedMaterialWitnesses(materials: readonly JsonObject[] | undefined): readonly TextbookBasis[] {
  if (!materials?.length) return [];
  const seen = new Map<string, TextbookBasis>();
  for (const [w] of materials.map(e => parseTextbookBasis([e.source]))) {
    const k = `${w!.id}:${w!.rev}`;
    const held = seen.get(k);
    if (held && (held.type !== w!.type || held.epoch !== w!.epoch)) throw new Error('共享材料来源见证冲突。');
    if (!held) seen.set(k, w!);
  }
  return [...seen.values()];
}

export const independentlyAuthoredPaper = (paper: WorkbookPaper): boolean =>
  paper.materialId === null && paper.questions.every(q => !q.sourceQuestionRef);
export const normalizeExactWorkbookAnswer = (value: string): string => value.normalize('NFKC').trim().replace(/\s+/g, ' ');
export const workbookRequestId = patternParser(REQUEST_ID_PATTERN, () => new Error('这次操作无效，请重试。'));

export function checkWorkbookPacingItems(
  paper: WorkbookPaper, pacing: WorkbookAttempt['pacing'], focusIds?: readonly string[],
) {
  if (!pacing && !focusIds) return;
  const positions = new Set(paper.questions.map(q => q.id));
  if (focusIds?.some(id => !positions.has(id)) || pacing?.items.some(item => !positions.has(item.questionId)))
    throw new Error('逐题过程包含当前卷版没有的题位。');
}

export const mayAssessItem = (consent: boolean | string[] | typeof workbookAssessmentConsent | undefined, itemId: string) =>
  consent === true || consent === workbookAssessmentConsent || (Array.isArray(consent) && consent.includes(itemId));
