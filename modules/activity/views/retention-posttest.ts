import { factId, type DerivationId, type Tick } from '@mangekyo/kernel';
import issuanceFact from '../facts/retention-posttest.ts';
import paperFact from '../facts/retention-paper.ts';
import type { ActivityFactReader } from './evidence-read.ts';
import type { helpRef } from './help-exposure-values.ts';
import {
  factIdParser, ITEM_ID_PATTERN, parseEnum, parseUniqueList, patternParser, sameRevisionRef,
} from './validation.ts';
import { retentionDeadline, retentionPaperType } from './workbook-reference-values.ts';
import {
  sameWorkbookJson, workbookGradingVersion, workbookRequestId, workbookRubricGradingVersion,
  type WorkbookAttempt, type WorkbookPaper, type WorkbookSourceQuestionRef,
} from './workbook-values.ts';

export {
  closedPosttest, posttestIssuanceType, posttestSubmissionType, retentionDeadline, retentionPaperType,
} from './workbook-reference-values.ts';
export const retentionPaper = paperFact.schema.parse;
export const posttestIssuance = issuanceFact.schema.parse;
export const issuePosttestCommand = 'activity.issueRetentionPosttest';
export const retentionTeachingPurpose = 'teaching';

export type RetentionWindow = { requestedAt: string; scheduledAt?: string; through: string };
type PosttestTarget = { paper: ReturnType<typeof helpRef>; itemId: string; gradingVersion: string };

export const posttestOpensAt = (window: RetentionWindow) => window.scheduledAt ?? window.requestedAt;

const matchesTarget = (issuance: ReturnType<typeof posttestIssuance>, opened: { sealed: boolean; accessEpoch: Tick; target: PosttestTarget }) =>
  opened.sealed && sameRevisionRef(issuance.paper, opened.target.paper) &&
  issuance.paperEpoch === opened.accessEpoch && issuance.itemId === opened.target.itemId &&
  issuance.gradingVersion === opened.target.gradingVersion;

export const matchesCurrentPosttest = (
  issuance: ReturnType<typeof posttestIssuance>,
  current: { frozen: { derivationId: DerivationId; effectiveTick: Tick }; window: RetentionWindow; opened: { sealed: boolean; accessEpoch: Tick; target: PosttestTarget } },
) =>
  matchesTarget(issuance, current.opened) && issuance.forecastId === current.frozen.derivationId &&
  issuance.effectiveTick === current.frozen.effectiveTick && issuance.through === current.window.through &&
  issuance.startedAt >= posttestOpensAt(current.window);

export const matchesControlledSubmission = (
  attempt: WorkbookAttempt, admittedAt: Tick, released: { issuance: ReturnType<typeof posttestIssuance>; tick: Tick },
  frozen: { sealed: boolean; accessEpoch: Tick; paper: WorkbookPaper; target: PosttestTarget }, expectedForecast: DerivationId | undefined,
) =>
  matchesTarget(released.issuance, frozen) && attempt.gradingVersion === frozen.target.gradingVersion &&
  sameWorkbookJson(attempt.paper, frozen.paper) && BigInt(released.tick) < BigInt(admittedAt) &&
  attempt.submittedAt >= released.issuance.startedAt && attempt.submittedAt <= released.issuance.through &&
  (expectedForecast === undefined || released.issuance.forecastId === expectedForecast);

export const insideFrozenPosttestWindow = (observation: { admittedAt: Tick; submittedAt: string }, window: RetentionWindow, effectiveTick: Tick) =>
  BigInt(observation.admittedAt) > BigInt(effectiveTick) && observation.submittedAt >= posttestOpensAt(window) && observation.submittedAt <= window.through;

const invalidForecast = () => new Error('保持预测请求格式无效。');
const forecastItem = patternParser(ITEM_ID_PATTERN, invalidForecast);
const priorAttempt = factIdParser(() => new Error('需要记录标识。'));

function forecastField<T>(field: string, value: unknown, parse: (value: unknown) => T): T {
  try {
    return parse(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : invalidForecast().message;
    throw Object.assign(new Error(message), { field, missing: value === undefined });
  }
}

export function retentionFreezeRequest(input: Record<string, unknown>) {
  const { requestId, priorAttemptIds = [], through, condition: requested = 'same-item' } = input;
  const itemId = forecastField('itemId', input.itemId, forecastItem);
  const condition = forecastField('condition', requested, value => parseEnum(value, ['same-item', 'variant'] as const, invalidForecast));
  const ids = forecastField('priorAttemptIds', priorAttemptIds, value => parseUniqueList(value, 10, priorAttempt, id => id, invalidForecast));
  return {
    requestId: forecastField('requestId', requestId, workbookRequestId),
    itemId, priorAttemptIds: ids.sort(), through: forecastField('through', through, retentionDeadline), condition,
  };
}

export function retentionFollowupRequest(input: Record<string, unknown>) {
  const scheduledAt = forecastField('scheduledAt', input.scheduledAt, retentionDeadline);
  const requestId = forecastField('requestId', input.requestId, workbookRequestId);
  if (Object.keys(input).length !== 2) throw invalidForecast();
  return {
    requestId, scheduledAt,
    through: retentionDeadline(new Date(Date.parse(scheduledAt) + 86_400_000).toISOString()),
  };
}

export const workbookRetentionTarget = (paper: WorkbookPaper, source: ReturnType<typeof helpRef>, itemId: string) => ({
  activity: 'frozen-workbook-item' as const, paper: source, itemId, condition: 'same-item' as const,
  gradingVersion: paper.questions.some(item => item.kind === 'rubric') ? workbookRubricGradingVersion : workbookGradingVersion,
});

export function workbookVariantItem(
  paper: WorkbookPaper, source: WorkbookSourceQuestionRef | undefined,
  edges: readonly { from: { fact: { id: string; rev: number } }; to: { fact: { id: string; rev: number } }; variant?: { spoilsNext: string } }[],
) {
  const matches = paper.questions.flatMap(item =>
    edges.flatMap(edge => {
      const other = edge.from.fact.id === source?.id ? edge.to.fact : edge.from.fact;
      return item.sourceQuestionRef && sameRevisionRef(item.sourceQuestionRef, other) && edge.variant?.spoilsNext === 'none' ? [item] : [];
    }),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export async function issuedPosttestPaper(
  read: ActivityFactReader,
  issued: ReturnType<typeof posttestIssuance>,
) {
  const source = await read.fact(issued.paper.id, { mode: 'following' });
  if (source.type !== retentionPaperType || source.ref.rev !== issued.paper.rev || source.accessEpoch !== issued.paperEpoch) {
    throw new Error('后测冻结卷版本或授权已变化。');
  }
  const paper = retentionPaper(source.value);
  const item = paper.questions[0]!;
  if (item.id !== issued.itemId) throw new Error('后测题项不匹配。');
  if (item.sourceQuestionRef) await read.fact(factId(item.sourceQuestionRef.id), { mode: 'pinned', rev: item.sourceQuestionRef.rev });
  return paper;
}
