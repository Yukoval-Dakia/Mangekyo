import { derivationId, factId, type DerivationId, type FactSnapshot, type ReadContext, type Tick } from '@mangekyo/kernel';
import { helpRef } from '../help-exposure-values.ts';
import { isTick, ITEM_ID_PATTERN, sameRevisionRef, utcTimestamp } from '../validation.ts';
import { object } from '../values.ts';
import {
  sameWorkbookJson,
  workbookGradingVersion,
  workbookPaper,
  workbookRequestId,
  workbookRubricGradingVersion,
  type WorkbookAttempt,
  type WorkbookPaper,
  type WorkbookSourceQuestionRef,
} from './workbook-values.ts';

export const retentionPaperType = 'activity.retentionPaper';
export const posttestIssuanceType = 'activity.retentionPosttest';
export const posttestSubmissionType = 'activity.retentionPosttestSubmission';
export const issuePosttestCommand = 'activity.issueRetentionPosttest';
export const retentionTeachingPurpose = 'teaching';
export const closedPosttest = 'studio-closed-workbook-v1';

export type RetentionWindow = { requestedAt: string; scheduledAt?: string; through: string };
type PosttestTarget = { paper: ReturnType<typeof helpRef>; itemId: string; gradingVersion: string };

export const retentionDeadline = (value: unknown): string => utcTimestamp(value, () => new Error('需要 UTC 截止时间。'));
export const posttestOpensAt = (window: RetentionWindow) => window.scheduledAt ?? window.requestedAt;
const tick = (value: unknown): Tick => {
  if (!isTick(value)) throw new Error('后测刻度无效。');
  return value;
};

export function retentionPaper(input: unknown) {
  const paper = workbookPaper(input);
  const [item] = paper.questions;
  if (
    paper.questions.length !== 1 ||
    !item ||
    item.kind === 'rubric' ||
    (item.kind === 'exact' && item.selfCheck) ||
    paper.materialId !== null ||
    paper.assessmentRelease
  ) {
    throw new Error('受控后测须使用一题可确定性正式判分的冻结卷。');
  }
  return paper;
}

export function posttestIssuance(input: unknown) {
  const row = object(input);
  const [startedAt, through] = [retentionDeadline(row.startedAt), retentionDeadline(row.through)];
  if (
    row.condition !== closedPosttest ||
    row.gradingVersion !== workbookGradingVersion ||
    typeof row.itemId !== 'string' ||
    startedAt >= through
  )
    throw new Error('后测发放条件无效。');
  return {
    condition: row.condition,
    gradingVersion: row.gradingVersion,
    forecastId: derivationId(String(row.forecastId)),
    forecastKey: factId(String(row.forecastKey)),
    effectiveTick: tick(row.effectiveTick),
    paper: helpRef(row.paper),
    paperEpoch: tick(row.paperEpoch),
    itemId: row.itemId,
    startedAt,
    through,
  };
}

const matchesTarget = (
  issuance: ReturnType<typeof posttestIssuance>,
  opened: { sealed: boolean; accessEpoch: Tick; target: PosttestTarget },
) =>
  opened.sealed &&
  sameRevisionRef(issuance.paper, opened.target.paper) &&
  issuance.paperEpoch === opened.accessEpoch &&
  issuance.itemId === opened.target.itemId &&
  issuance.gradingVersion === opened.target.gradingVersion;

export const matchesCurrentPosttest = (
  issuance: ReturnType<typeof posttestIssuance>,
  current: {
    frozen: { derivationId: DerivationId; effectiveTick: Tick };
    window: RetentionWindow;
    opened: { sealed: boolean; accessEpoch: Tick; target: PosttestTarget };
  },
) =>
  matchesTarget(issuance, current.opened) &&
  issuance.forecastId === current.frozen.derivationId &&
  issuance.effectiveTick === current.frozen.effectiveTick &&
  issuance.through === current.window.through &&
  issuance.startedAt >= posttestOpensAt(current.window);

export const matchesControlledSubmission = (
  attempt: WorkbookAttempt,
  admittedAt: Tick,
  released: { issuance: ReturnType<typeof posttestIssuance>; tick: Tick },
  frozen: { sealed: boolean; accessEpoch: Tick; paper: WorkbookPaper; target: PosttestTarget },
  expectedForecast: DerivationId | undefined,
) =>
  matchesTarget(released.issuance, frozen) &&
  attempt.gradingVersion === frozen.target.gradingVersion &&
  sameWorkbookJson(attempt.paper, frozen.paper) &&
  BigInt(released.tick) < BigInt(admittedAt) &&
  attempt.submittedAt >= released.issuance.startedAt &&
  attempt.submittedAt <= released.issuance.through &&
  (expectedForecast === undefined || released.issuance.forecastId === expectedForecast);

export const insideFrozenPosttestWindow = (
  observation: { admittedAt: Tick; submittedAt: string },
  window: RetentionWindow,
  effectiveTick: Tick,
) =>
  BigInt(observation.admittedAt) > BigInt(effectiveTick) &&
  observation.submittedAt >= posttestOpensAt(window) &&
  observation.submittedAt <= window.through;

export function retentionFreezeRequest(input: Record<string, unknown>) {
  const { requestId, itemId, priorAttemptIds = [], through, condition = 'same-item' } = input;
  if (
    typeof itemId !== 'string' ||
    !ITEM_ID_PATTERN.test(itemId) ||
    (condition !== 'same-item' && condition !== 'variant') ||
    !Array.isArray(priorAttemptIds) ||
    priorAttemptIds.length > 10 ||
    new Set(priorAttemptIds).size !== priorAttemptIds.length
  )
    throw new Error('保持预测请求格式无效。');
  const ids = priorAttemptIds
    .map(id => {
      if (typeof id !== 'string') throw new Error('需要记录标识。');
      return factId(id);
    })
    .sort();
  return {
    requestId: workbookRequestId(requestId),
    itemId,
    priorAttemptIds: ids,
    through: retentionDeadline(through),
    condition: condition === 'variant' ? ('variant' as const) : ('same-item' as const),
  };
}

export function retentionFollowupRequest(input: Record<string, unknown>) {
  if (Object.keys(input).length !== 2) throw new Error('保持预测请求格式无效。');
  const scheduledAt = retentionDeadline(input.scheduledAt);
  return {
    requestId: workbookRequestId(input.requestId),
    scheduledAt,
    through: retentionDeadline(new Date(Date.parse(scheduledAt) + 86_400_000).toISOString()),
  };
}

export const workbookRetentionTarget = (paper: WorkbookPaper, source: ReturnType<typeof helpRef>, itemId: string) => ({
  activity: 'frozen-workbook-item' as const,
  paper: source,
  itemId,
  condition: 'same-item' as const,
  gradingVersion: paper.questions.some(item => item.kind === 'rubric') ? workbookRubricGradingVersion : workbookGradingVersion,
});

export function workbookVariantItem(
  paper: WorkbookPaper,
  source: WorkbookSourceQuestionRef | undefined,
  edges: readonly {
    from: { fact: { id: string; rev: number } };
    to: { fact: { id: string; rev: number } };
    variant?: { spoilsNext: string };
  }[],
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
  read: { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> },
  issued: ReturnType<typeof posttestIssuance>,
) {
  const source = await read.fact(issued.paper.id, { mode: 'following' });
  if (source.type !== retentionPaperType || source.ref.rev !== issued.paper.rev || source.accessEpoch !== issued.paperEpoch)
    throw new Error('后测冻结卷版本或授权已变化。');
  const paper = retentionPaper(source.value);
  const item = paper.questions[0]!;
  if (item.id !== issued.itemId) throw new Error('后测题项不匹配。');
  if (item.sourceQuestionRef) await read.fact(factId(item.sourceQuestionRef.id), { mode: 'pinned', rev: item.sourceQuestionRef.rev });
  return paper;
}
