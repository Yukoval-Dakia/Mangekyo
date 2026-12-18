import { factId, type FactSnapshot } from '@mangekyo/kernel';
import {
  field, studyCaseIds, studyCurrentObjectSelection, studyMcpGrants, studyTurn, studyTurnType, textbookAskTarget, turnResearchPurpose,
  type StudyCaseId, type StudyCurrentObjectSelection, type studyAttachmentRequest,
} from './turn-values.ts';
import { recordParser, tryOr } from './validation.ts';

const parseRecord = recordParser(() => new Error('记录格式无效'));
export const object = (input: unknown): Record<string, unknown> => parseRecord(input);

export const isStudyCaseId = (value: unknown): value is StudyCaseId => studyCaseIds.includes(value as StudyCaseId);
export const requestedStudyBackgroundUnderstanding = (input: unknown) => input === true;
export const studyCurrentObjectRequest = (input: unknown) =>
  input === undefined
    ? undefined
    : (tryOr(() => {
      const selection = studyCurrentObjectSelection(input);
      return Object.keys(input as object).length === Object.keys(selection).length ? selection : null;
    }) ?? null);

export function studyTurnForRouting(turn: ReturnType<typeof studyTurn>) {
  if (!turn.turnOnly) return turn;
  const { turnOnly: _p, attachment: _a, attachmentBasis: _b, ...route } = turn;
  return { ...route, answer: null };
}

export type StudyTurnReplay = {
  textbookAsk?: ReturnType<typeof textbookAskTarget>;
  selected?: string; session: string; parent: string | null; answer: string | null;
  attachment?: ReturnType<typeof studyAttachmentRequest> | undefined; grants: ReturnType<typeof studyMcpGrants>;
  currentObject: StudyCurrentObjectSelection | undefined; allowBackgroundUnderstanding: boolean;
};

export const matchesStudyTurnReplay = (existing: ReturnType<typeof studyTurn>, r: StudyTurnReplay) =>
  JSON.stringify(existing.textbookAsk && textbookAskTarget(existing.textbookAsk)) === JSON.stringify(r.textbookAsk) &&
  existing.sessionId === r.session && existing.parentId === r.parent && existing.answer === r.answer &&
  (!r.selected || existing.caseId === r.selected) && JSON.stringify(existing.mcpGrants ?? []) === JSON.stringify(r.grants) &&
  existing.currentObject?.kind === r.currentObject?.kind && existing.currentObject?.id === r.currentObject?.id &&
  existing.currentObject?.rev === r.currentObject?.rev && existing.currentObject?.itemId === r.currentObject?.itemId &&
  (existing.turnOnly && r.attachment && !('text' in r.attachment)
    ? existing.attachment?.id === r.attachment.id && existing.attachment.mode === r.attachment.mode &&
      existing.attachment.exploration === r.attachment.exploration
    : JSON.stringify(existing.attachment) === JSON.stringify(r.attachment)) &&
  (existing.allowBackgroundUnderstanding ?? false) === r.allowBackgroundUnderstanding;

export const turnAllowsBackgroundUnderstanding = (fact: FactSnapshot) =>
  fact.type === studyTurnType && fact.purpose.includes(turnResearchPurpose) && studyTurn(fact.value).allowBackgroundUnderstanding === true;
export const turnResearchAccess = (fact: FactSnapshot) => ({
  allowed: turnAllowsBackgroundUnderstanding(fact), rev: fact.ref.rev, accessEpoch: fact.accessEpoch,
});

export const creation = <T>(value: (data: unknown) => T) => ({
  parse(input: unknown) {
    const rec = object(input);
    return { id: factId(field(rec, 'id')), data: value(rec.data) };
  },
});
