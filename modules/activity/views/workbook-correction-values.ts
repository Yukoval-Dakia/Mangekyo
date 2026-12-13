import { factId, type FactId } from '@mangekyo/kernel';
import { stepRepairEvidenceTrack, submittedSteps } from './derivation-ecf.ts';
import { helpRef } from './help-exposure-values.ts';
import { retentionDeadline } from './retention-posttest.ts';
import { isTick, ITEM_ID_PATTERN, parseEnum, textValue } from './validation.ts';
import { object } from './study-values.ts';
import type { WorkbookAnswer } from './workbook-values.ts';

export const workbookCorrectionType = 'activity.workbookCorrection';
export const recordWorkbookCorrection = 'activity.recordWorkbookCorrection';
const correctionVerdicts = ['correct', 'incorrect', 'partial', 'self-check', 'pending'] as const;
export type WorkbookCorrectionVerdict = (typeof correctionVerdicts)[number];

function optionalCorrectedAnswer(value: unknown): WorkbookAnswer | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('订正答案格式无效。');
    return value === 0 ? 0 : value;
  }
  if (typeof value !== 'string') throw new Error('订正答案格式无效。');
  return value.trim() ? textValue(value.trim(), () => new Error('订正答案格式无效。'), { limit: 8000 }) : undefined;
}

function optionalCorrectionNote(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('订正备注必须是文字。');
  return value.trim() ? textValue(value, () => new Error('订正备注长度无效。'), { limit: 2000 }) : undefined;
}

export function workbookCorrectionTarget(input: unknown) {
  const row = object(input);
  const { paperId, attempt, itemId } = row;
  if (typeof paperId !== 'string' || typeof itemId !== 'string' || !ITEM_ID_PATTERN.test(itemId)) throw new Error('订正需要原卷、作答和题位。');
  const correctedAnswer = optionalCorrectedAnswer(row.correctedAnswer ?? row.answer);
  const note = optionalCorrectionNote(row.note);
  const index = row.repairedStepIndex;
  if (index !== undefined && (typeof index !== 'number' || !Number.isSafeInteger(index) ||
    index < 0 || index >= submittedSteps(correctedAnswer).length)) throw new Error('修补步骤越界。');
  return {
    paperId: factId(paperId), attempt: helpRef(attempt), itemId,
    ...(index === undefined ? {} : { repairedStepIndex: index, evidenceTrack: stepRepairEvidenceTrack }),
    ...(correctedAnswer !== undefined ? { correctedAnswer } : {}), ...(note !== undefined ? { note } : {}),
  };
}

export function workbookCorrection(input: unknown) {
  const row = object(input);
  const { accessEpoch, correctedAt, verdict } = row;
  if (!isTick(accessEpoch)) throw new Error('订正缺少原作答的授权代次。');
  const parsedVerdict = verdict === undefined ? undefined : parseEnum(verdict, correctionVerdicts, () => new Error('订正判定结果无效。'));
  return {
    ...workbookCorrectionTarget(row), accessEpoch, correctedAt: retentionDeadline(correctedAt),
    ...(parsedVerdict !== undefined ? { verdict: parsedVerdict } : {}),
  };
}

export type SavedCorrection = ReturnType<typeof workbookCorrection> & { id: FactId };
