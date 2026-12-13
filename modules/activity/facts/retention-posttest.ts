import { defineFact, derivationId, factId, type Tick } from '@mangekyo/kernel';
import { helpRef } from '../views/help-exposure-values.ts';
import { object } from '../views/study-values.ts';
import { isTick } from '../views/validation.ts';
import { closedPosttest, posttestIssuanceType, retentionDeadline, workbookGradingVersion } from '../views/workbook-reference-values.ts';

const tick = (value: unknown): Tick => {
  if (!isTick(value)) throw new Error('后测刻度无效。');
  return value;
};

function posttestIssuance(input: unknown) {
  const row = object(input);
  const [startedAt, through] = [retentionDeadline(row.startedAt), retentionDeadline(row.through)];
  if (row.condition !== closedPosttest || row.gradingVersion !== workbookGradingVersion || typeof row.itemId !== 'string' || startedAt >= through) {
    throw new Error('后测发放条件无效。');
  }
  return {
    condition: row.condition, gradingVersion: row.gradingVersion,
    forecastId: derivationId(String(row.forecastId)), forecastKey: factId(String(row.forecastKey)),
    effectiveTick: tick(row.effectiveTick), paper: helpRef(row.paper), paperEpoch: tick(row.paperEpoch),
    itemId: row.itemId, startedAt, through,
  };
}

export default defineFact({ type: posttestIssuanceType, schema: { parse: posttestIssuance } });
