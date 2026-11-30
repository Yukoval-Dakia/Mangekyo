import { createPythonDeriverHost, type PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import type { CognitionResult } from '../../executors/python-deriver/schema.ts';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { sealCandidate, submitCandidate, type CandidatePolicy } from '../../kernel/src/derivations/candidate.ts';
import { gatherSnapshot } from '../../kernel/src/derivations/gather.ts';
import {
  createCommandHandler, createCommandReadContext, createPropagationHooks, isFactNotFound, isFactReadDenied, markSlotFailed,
  withinLearnerTransaction, type Db, type DbTransaction, type DerivationId, type FactId, type JsonObject,
  type ReadTransaction, type Tick,
} from '../../kernel/src/index.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { failWork, readWork, requestCatalogedWork, type WorkRef } from '../../kernel/src/work/index.ts';
import { throughTick, validatesWorkbookHistory, workbookReadAtWatermark } from '../../modules/activity/evidence-read.ts';
import { findWorkbookRetentionSlot as findSlot, workbookEvidenceWatermark as evidenceWatermark, type SlotRow } from '../../modules/activity/retention-history.ts';
import { afterFreeze, posttestAttemptFor, posttestIdFor, posttestWriter, recordId, requestInput, requireIndependentPosttest } from '../../modules/activity/retention-host-support.ts';
import { matchesCurrentPosttest, posttestOpensAt, retentionFollowupRequest, retentionFreezeRequest, retentionTeachingPurpose as retentionPurpose } from '../../modules/activity/retention-posttest.ts';
import { workbookGradingVersion } from '../../modules/activity/workbook-values.ts';
import {
  authorizedRetention, currentRetentionForecast, currentRetentionReconciliation, getRetentionSlot,
  isRetentionSlot as isRetentionSlotHost, listRetentionPosttests, projectRetentionSlot,
  reconcileRetentionAttempt, retentionHistoryValid as retentionHistoryValidHost, sameRetentionTarget,
  type ForecastScope, type StudioRetentionDeps,
} from '../../modules/companion/studio-retention-host.ts';
import forecast from '../../modules/learner/derivers/retention-forecast.ts';
import reconciliation from '../../modules/learner/derivers/retention-reconciliation.ts';
import {
  buildRetentionForecastPayload, checkRetentionFreezeEligibility, matchesRetentionFreezeScope,
  unwrapPythonRetentionOutcome,
} from '../../modules/learner/retention-slice.ts';
import { againstFrozenTarget } from '../../modules/learner/retention-view.ts';
import { defaultRetentionMethod, evaluateFrozenRetention, readAnyRetentionMethod, type RetentionForecast, type RetentionObservation, type RetentionTarget } from '../../modules/learner/retention.ts';
import forecastSlot from '../../modules/learner/slots/forecast.ts';
import reconciliationSlot from '../../modules/learner/slots/reconciliation.ts';
import { createRetentionStudioHost } from '../../modules/plan/retention-studio-host.ts';
import { stableId, studioHost } from './identity.ts';
import { readPosttestIssuance } from './retention-posttest.ts';
import { openRetentionTarget, readComparableWorkbookEvidence, readItemDimensions, readWorkbookObservation } from './retention-workbook.ts';
import { RequestError } from './sessions.ts';

const forecastPolicy: CandidatePolicy = { slot: forecastSlot, purpose: retentionPurpose, deriver: `${forecast.name}@${forecast.version}` };
const reconciliationPolicy: CandidatePolicy = { slot: reconciliationSlot, purpose: retentionPurpose, deriver: `${reconciliation.name}@${reconciliation.version}` };
const propagation = createPropagationHooks([]), forecastUnavailable = '预测的冻结依据已变化或不可读取。', legacyRetentionMethod = 'last-independent-result@1';
const fail: (status: number, message: string) => never = (status, message) => { throw new RequestError(status, message); };

let cachedDeps: StudioRetentionDeps | undefined, defaultHost: PythonDeriverHost | undefined;
async function requireFreshVariant(tx: ReadTransaction, target: RetentionTarget, cutoff: Tick, issuance?: FactId) {
  if (!await validatesWorkbookHistory(tx, target, throughTick(cutoff), issuance)) fail(409, '当前不能按新变式发放或记录此题。');
}
function getRetentionDeps(): StudioRetentionDeps {
  return cachedDeps ??= {
    retentionPurpose, forecastSlotType: forecastSlot.type, reconciliationSlotType: reconciliationSlot.type,
    forecastUnavailable, fail, isRequestError: error => error instanceof RequestError, isFactNotFound, isFactReadDenied,
    stableId, canonicalJsonString, reconciliationSlotKey: input => reconciliationSlot.key(input),
    openRetentionTarget: (tx, read, paper, itemId) => openRetentionTarget(tx, read, paper as FactId, itemId),
    readWorkbookObservation: (...args) => readWorkbookObservation(...args),
    readComparableWorkbookEvidence: (...args) => readComparableWorkbookEvidence(...args),
    requireFreshVariant, againstFrozenTarget: againstFrozenTarget as StudioRetentionDeps['againstFrozenTarget'], afterFreeze,
    enqueueWork: (tx, slotType, slotKey, scopeKeys) => tx.withLearnerWrite(tick => requestCatalogedWork(tx, tick,
      { slotType, slotKey, deriver: reconciliationPolicy.deriver }, canonicalJsonString(scopeKeys as JsonObject), { reuseSlot: true })).then(() => {}),
  };
}
export const retentionHistoryValid = (tx: ReadTransaction, id: DerivationId, observation?: RetentionObservation) =>
  retentionHistoryValidHost(getRetentionDeps(), tx, id, observation);
export const isRetentionSlot = (type: string) => isRetentionSlotHost(getRetentionDeps(), type);

export function studioPythonRetentionDerive(host?: PythonDeriverHost): Parameters<typeof evaluateFrozenRetention>[2] {
  return async (slice, version) => {
    const selected = readAnyRetentionMethod(version);
    if (!selected || !('deriver' in selected)) throw new Error('未登记的 Python 保持力方法。');
    return unwrapPythonRetentionOutcome(await (host ?? (defaultHost ??= createPythonDeriverHost()))
      .derive(selected.deriver, slice, selected.deriver === 'learner/cognition@4' ? { priorBundle: 'shipped' as const } : undefined)) as CognitionResult;
  };
}
export const evaluateStudioRetention = (
  method: NonNullable<ReturnType<typeof readAnyRetentionMethod>>, input: RetentionForecast['input'],
  host?: PythonDeriverHost, derive?: Parameters<typeof evaluateFrozenRetention>[2],
) => evaluateFrozenRetention(method, input, derive ?? studioPythonRetentionDerive(host));

export function openRetention(
  db: Db, activity: LoadedModule, method = defaultRetentionMethod,
  pythonHost?: PythonDeriverHost, onReconciled?: (reconciliationKey: string) => Promise<void>,
) {
  const host = studioHost(db), deps = getRetentionDeps();
  const posttest = posttestWriter(db, activity, propagation, { createCommandReadContext, createCommandHandler, withinLearnerTransaction, RequestError });
  const policyOf = (slotType: string) => slotType === forecastSlot.type ? forecastPolicy : reconciliationPolicy;
  return createRetentionStudioHost(method, {
    retentionPurpose, forecastUnavailable, legacyRetentionMethod, workbookGradingVersion,
    forecastSlotType: forecastSlot.type, reconciliationSlotType: reconciliationSlot.type,
    forecastDeriverName: forecastPolicy.deriver, reconciliationDeriverName: reconciliationPolicy.deriver,
    forecastSlotKey: input => forecastSlot.key(input), fail, isRequestError: e => e instanceof RequestError,
    readAnyRetentionMethod, methodSupportsVariant: m => 'deriver' in m,
    snapshot: run => host.snapshot(run), write: <T>(run: (tx: DbTransaction) => Promise<T>) => authorizedRetention(deps, () => host.lockedTx(run)),
    readForPurpose: (tx, p) => host.read(tx, p),
    enqueueCataloged: (tx, slotType, deriver, key, scopeKeys) =>
      tx.withLearnerWrite(tick => requestCatalogedWork(tx, tick, { slotType, slotKey: key, deriver }, canonicalJsonString(scopeKeys), { reuseSlot: true })),
    evidenceWatermark, findSlot: (tx, slotType, key) => findSlot(tx, slotType, key) as never,
    projectSlot: (tx, key, row) => projectRetentionSlot(deps, tx, key, row as SlotRow<unknown, unknown>) as never,
    currentForecast: (tx, key) => currentRetentionForecast(deps, tx, key),
    currentReconciliation: (tx, key) => currentRetentionReconciliation(deps, tx, key),
    getSlot: (tx, key) => getRetentionSlot(deps, tx, key),
    listPosttests: (tx, selected) => listRetentionPosttests(deps, tx, selected),
    reconcileAttempt: (tx, current, attemptId) => reconcileRetentionAttempt(deps, tx, current as never, attemptId),
    parseFreezeRequest: input => requestInput(() => retentionFreezeRequest(input), fail),
    parseFollowupRequest: input => requestInput(() => retentionFollowupRequest(input), fail),
    parseAttemptId: raw => requestInput(() => recordId(raw), fail),
    matchesFreezeScope: matchesRetentionFreezeScope as never,
    checkFreezeEligibility: checkRetentionFreezeEligibility,
    openRetentionTarget: (tx, read, id, itemId) => openRetentionTarget(tx, read, id, itemId),
    sameRetentionTarget: (opened, scope) => sameRetentionTarget(deps, opened as never, scope as never),
    requireFreshVariant: requireFreshVariant as never,
    readComparableWorkbookEvidence: (tx, read, opened, attemptId, cutoff) => readComparableWorkbookEvidence(tx, read, opened as never, attemptId, cutoff) as never,
    readItemDimensions,
    buildForecastPayload: args => buildRetentionForecastPayload(args as never) as never,
    workbookReadAtWatermark,
    readWorkbookObservation: (tx, read, opened, attemptId, forecastId) => readWorkbookObservation(tx, read, opened as never, attemptId, forecastId) as never,
    againstFrozenTarget: againstFrozenTarget as never,
    afterFreeze: afterFreeze as never, requireIndependentPosttest: requireIndependentPosttest as never,
    retentionHistoryValid: (tx, id, obs) => retentionHistoryValid(tx, id, obs as never),
    posttestIdFor, posttestAttemptFor, posttestOpensAt, matchesCurrentPosttest: matchesCurrentPosttest as never,
    readPosttestIssuance: (tx, read, id) => readPosttestIssuance(tx, read, id) as never,
    posttestWriter: posttest as never,
    readWork: (ref: WorkRef) => readWork(db, ref),
    blockWork: (ref: WorkRef, slot, reason) => failWork(db, ref, tx => markSlotFailed(tx, slot.slotType, slot.slotKey, { status: 'blocked', reason })),
    gatherInSnapshot: (learner, gather) =>
      db.snapshot({ learner }, tx => gatherSnapshot({ ...db, snapshot: (_, r) => r(tx) }, { learner, purpose: retentionPurpose }, ctx => gather(tx, ctx))),
    forecastGather: (ctx, load) => forecast.gather(ctx, load as never) as never,
    reconciliationGather: (ctx, load) => reconciliation.gather(ctx, load as never) as never,
    sealCandidate: (ref: WorkRef, slotType, _deriver, gathered) => sealCandidate(db, ref, policyOf(slotType), gathered as never) as never,
    evaluateForecast: (selected, input) => evaluateStudioRetention(selected, input as RetentionForecast['input'], pythonHost),
    deriveReconciliation: input => reconciliation.derive(input as never),
    submitCandidate: (ref: WorkRef, slotType, _deriver, id, outcome) => submitCandidate(db, ref, policyOf(slotType), id, outcome as never, propagation),
    ...(onReconciled ? { onReconciled } : {}),
  });
}
