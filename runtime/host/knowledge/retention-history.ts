import {
  createCommandReadContext, isFactUnavailable, parseManifest,
  type DerivationId, type FactId, type ReadTransaction,
} from '@mangekyo/kernel';
import { validatesWorkbookHistory } from '@mangekyo/module-activity/views/evidence-read';
import {
  recordedWorkbookForecast, validWorkbookMethod, verifiesOriginalSitting, verifyFrozenWorkbookClaims,
} from '@mangekyo/module-activity/views/retention-history';
import { sameWorkbookJson } from '@mangekyo/module-activity/views/workbook-values';
import { readAnyRetentionMethod, type RetentionObservation } from '@mangekyo/module-learner/views/retention';
import forecastSlot from '../../../modules/learner/slots/forecast.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import {
  openRetentionTarget, posttestAttemptFor, posttestIdFor, readComparableWorkbookEvidence, readWorkbookObservation,
  retentionPurpose,
} from './posttest-reads.ts';

const retiredHistoricalMethod = ['cognition', '4'].join('@');
const readHistoricalRetentionMethod = (ref: string) =>
  readAnyRetentionMethod(ref) ?? (ref === retiredHistoricalMethod ? { deriver: true } : undefined);
const unavailable = (error: unknown) => isFactUnavailable(error) || error instanceof RequestError;

export async function retentionHistoryValid(
  tx: ReadTransaction, id: DerivationId, observation?: RetentionObservation,
): Promise<boolean> {
  const row = await recordedWorkbookForecast(tx, forecastSlot.type, id);
  if (!row || !validWorkbookMethod(row.forecast, readHistoricalRetentionMethod)) return false;
  const { input } = row.forecast;
  if (
    !(await validatesWorkbookHistory(
      tx,
      input.target,
      observation?.admittedAt ?? row.effective_tick,
      posttestIdFor(id),
      observation?.exposure.kind === 'independent',
    ))
  )
    return false;
  const read = createCommandReadContext(tx, retentionPurpose);
  if (observation?.exposure.kind === 'exposed') {
    try {
      const actual = await readWorkbookObservation(
        tx,
        read,
        await openRetentionTarget(tx, read, input.target.paper.id, input.target.itemId),
        observation.submission.id,
        id,
      );
      if (
        actual.submission.rev !== observation.submission.rev ||
        actual.admittedAt !== observation.admittedAt ||
        actual.exposure.kind !== 'exposed' ||
        !sameWorkbookJson(actual.exposure.refs, observation.exposure.refs)
      )
        return false;
    } catch (error) {
      if (unavailable(error)) return false;
      throw error;
    }
  }
  return verifyFrozenWorkbookClaims(
    tx,
    row,
    read,
    parseManifest(row.manifest).inputs,
    async (readInner, cutoff) => {
      const target = await openRetentionTarget(tx, readInner, input.target.paper.id, input.target.itemId);
      if (target.target.paper.rev !== input.target.paper.rev || target.target.gradingVersion !== input.target.gradingVersion) return;
      return async (attemptId: FactId) => {
        const found = await readComparableWorkbookEvidence(tx, readInner, target, attemptId, cutoff);
        return (await verifiesOriginalSitting(
          tx,
          forecastSlot.type,
          found.evidence,
          readHistoricalRetentionMethod,
          posttestIdFor,
          posttestAttemptFor,
        ))
          ? found
          : undefined;
      };
    },
    unavailable,
  );
}
