import { createPythonDeriverHost, type PythonDeriverHost } from '@mangekyo/python-deriver';
import { withActivityProgressPulse } from '@mangekyo/temporal';
import { canonicalJsonString } from '@mangekyo/kernel';
import { gatherSnapshot, sealCandidate, submitCandidate, type CandidatePolicy } from '@mangekyo/kernel/host-api';
import {
  createCommandReadContext, createPropagationHooks, derivationId, factId, FactReadDeniedError, isFactNotFound,
  listEffectRows, recordCompletedEffect,
  isFactReadDenied, learnerId, listWorkRows, markSlotFailed, parseManifest, readEffectiveDerivation, readSlotDerivations,
  readSlotStatus, revalidateManifest, type Db, type DbTransaction, type DerivationId, type FactId, type GatherContext,
  type Json, type JsonObject, type LearnerId, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import { throughTick, validatesWorkbookHistory, workbookReadAtWatermark } from '@mangekyo/module-activity/views/evidence-read';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { failWork, finishWork, readWork, requestCatalogedWork, requestWork, type WorkRef } from '@mangekyo/kernel/host-api';
import {
  findWorkbookRetentionSlot as findSlot, listWorkbookPosttestSlots,
  workbookEvidenceWatermark as evidenceWatermark,
  type PosttestListItem, type SlotRow,
} from '@mangekyo/module-activity/views/retention-history';
import {
  matchesCurrentPosttest, posttestOpensAt, posttestSubmissionType, retentionFollowupRequest, retentionFreezeRequest,
  retentionTeachingPurpose as retentionPurpose,
} from '@mangekyo/module-activity/views/retention-posttest';
import { workbookGradingVersion } from '@mangekyo/module-activity/views/workbook-values';
import {
  buildRetentionForecastPayload, checkRetentionFreezeEligibility, matchesRetentionComparisonPlan,
  matchesRetentionFreezeScope, parseRetentionComparisonStart, projectRetentionComparisonState,
  unwrapPythonRetentionOutcome,
} from '@mangekyo/module-learner/views/retention-slice';
import {
  againstFrozenTarget, retentionComparisonCase, retentionComparisonReport, type RetentionReconciliation,
} from '@mangekyo/module-learner/views/retention-view';
import {
  createCognitionHardGateAuditor, type CognitionHardGateResult, type CognitionHardGateSlice,
} from '@mangekyo/module-learner/views/shadow-calibration-pk';
import {
  completeFrozenRetention, defaultRetentionMethod, forecastType, prepareFrozenRetention, readAnyRetentionMethod, reconciliationType,
  type RetentionForecast, type RetentionInput, type RetentionObservation, type RetentionTarget,
} from '@mangekyo/module-learner/views/retention';
import forecastSlot from '@mangekyo/module-learner/slots/forecast';
import reconciliationSlot from '@mangekyo/module-learner/slots/reconciliation';
import { clientRequest, RequestError } from '../core/endpoint-kit.ts';
import { fieldError, loadedDeriver, parseField, stableId, studioHost, studioModule } from '../core/identity.ts';
import { retentionHistoryValid } from '../knowledge/retention-history.ts';
import { isResearchUnavailable } from './research-shared.ts';
import {
  afterFreeze, openRetentionTarget, posttestAttemptFor, posttestIdFor, readComparableWorkbookEvidence, readItemDimensions,
  readPosttestIssuance, readWorkbookObservation, requestInput, requireIndependentPosttest,
} from '../knowledge/posttest-reads.ts';
import { withSilentCompletion } from '../core/silent-action-effects.ts';
import { createPosttestWriter, recordId } from './retention-posttest.ts';

export type ForecastScope = {
  target: RetentionTarget;
  method?: string;
  paperEpoch: Tick;
  evidenceThrough?: Tick;
  priorAttemptIds: FactId[];
  window: RetentionForecast['input']['window'];
  sourceReconciliationKey?: string;
};
type ReconciliationScope = { forecastKey: string; forecastId: DerivationId; attemptId: FactId };
type OpenedTarget = Awaited<ReturnType<typeof openRetentionTarget>>;
type FactReader = Parameters<typeof openRetentionTarget>[1];

type ForecastData = RetentionInput & { method?: string };
type ReconciliationData = {
  forecastId: DerivationId;
  forecast: RetentionForecast;
  observation: RetentionObservation;
  observedThrough: Tick;
};
type RetentionValue = RetentionForecast | RetentionReconciliation;

const forecastPolicy: CandidatePolicy = { slot: forecastSlot, purpose: retentionPurpose, deriver: 'learner/retention-forecast@1' };
const reconciliationPolicy: CandidatePolicy = {
  slot: reconciliationSlot,
  purpose: retentionPurpose,
  deriver: 'learner/retention-reconciliation@1',
};

function retentionDeriver<Data extends Json, Value>(module: LoadedModule, policy: CandidatePolicy) {
  type Read = (ctx: GatherContext) => Promise<Omit<Data, 'observedThrough'>>;
  return loadedDeriver<Read, Data, Value>(module, policy.deriver, policy.slot.type);
}

const propagation = createPropagationHooks([]);
const forecastUnavailable = '预测的冻结依据已变化或不可读取。';
const legacyRetentionMethod = 'last-independent-result@1';
let defaultHost: PythonDeriverHost | undefined;

function fail(status: number, message: string): never {
  throw new RequestError(status, message);
}

const requireFreshVariant = async (tx: ReadTransaction, target: RetentionTarget, cutoff: Tick, issuance?: FactId) => {
  if (!(await validatesWorkbookHistory(tx, target, throughTick(cutoff), issuance))) fail(409, '当前不能按新变式发放或记录此题。');
};

async function openCheckedTarget(tx: ReadTransaction, read: FactReader, expected: { target: RetentionTarget; paperEpoch: Tick }) {
  const opened = await openRetentionTarget(tx, read, expected.target.paper.id, expected.target.itemId);
  if (
    canonicalJsonString({ ...opened.target, condition: expected.target.condition }) !== canonicalJsonString(expected.target) ||
    opened.accessEpoch !== expected.paperEpoch
  ) {
    fail(409, forecastUnavailable);
  }
  return opened;
}

async function requestSlotWork(tx: DbTransaction, policy: CandidatePolicy, key: string, scopeKeys: JsonObject) {
  retentionDeriver(await studioModule('learner'), policy);
  await tx.withLearnerWrite(tick =>
    requestCatalogedWork(tx, tick, { slotType: policy.slot.type, slotKey: key, deriver: policy.deriver }, canonicalJsonString(scopeKeys), {
      reuseSlot: true,
    }),
  );
  return { key, state: 'pending' as const };
}

export const isRetentionSlot = (type: string) => type === forecastSlot.type || type === reconciliationSlot.type;

async function projectRetentionSlot<T extends RetentionValue, S>(tx: ReadTransaction, key: string, row: SlotRow<T, S>) {
  if (row.current_id && row.effective_tick && row.value?.kind === 'value') {
    const manifest = parseManifest(row.manifest);
    const verdict = await revalidateManifest(tx, manifest, retentionPurpose);
    const value = row.value.value;
    const historyOk =
      value && typeof value === 'object' && 'observation' in value
        ? await retentionHistoryValid(tx, value.forecastId as DerivationId, value.observation)
        : await retentionHistoryValid(tx, derivationId(row.current_id));
    return verdict.kind === 'valid' && historyOk
      ? {
          key,
          state: 'current' as const,
          derivationId: derivationId(row.current_id),
          effectiveTick: row.effective_tick,
          freshness: verdict.freshness,
          value,
          basis: manifest,
        }
      : { key, state: 'stale' as const, reason: forecastUnavailable };
  }
  return row.last_id
    ? { key, state: 'stale' as const, reason: forecastUnavailable }
    : row.last_error
      ? { key, state: 'blocked' as const, reason: row.last_error.reason }
      : { key, state: 'pending' as const };
}

const reconciliationKeyFor = (forecastId: DerivationId, attempt: FactId) =>
  reconciliationSlot.key({ reconciliationId: stableId('retention-reconcile', forecastId, attempt) });

async function currentRetentionReconciliation(tx: ReadTransaction, key: string): Promise<ReconciliationScope> {
  const source = await findSlot<RetentionReconciliation, ReconciliationScope>(tx, reconciliationSlot.type, key);
  if (!source) fail(404, '找不到原后测对账记录。');
  if ((await projectRetentionSlot(tx, key, source)).state !== 'current') fail(409, '原后测当前没有可用的对账记录。');
  return source.scope_keys;
}

async function currentRetentionForecast(tx: ReadTransaction, key: string) {
  const row = await findSlot<RetentionForecast, ForecastScope>(tx, forecastSlot.type, key);
  if (!row) fail(404, '找不到保持预测。');
  const frozen = await projectRetentionSlot(tx, key, row);
  if (frozen.state !== 'current') fail(409, '预测当前没有可用的冻结版本。');
  const read = createCommandReadContext(tx, retentionPurpose);
  const { window, sourceReconciliationKey } = row.scope_keys;
  if (sourceReconciliationKey) await currentRetentionReconciliation(tx, sourceReconciliationKey);
  return { frozen, read, window, opened: await openCheckedTarget(tx, read, row.scope_keys), sourceReconciliationKey };
}

async function readVerifiedObservation(
  tx: ReadTransaction,
  read: FactReader,
  opened: OpenedTarget,
  frozen: { derivationId: DerivationId; effectiveTick: Tick; value: RetentionForecast },
  window: RetentionForecast['input']['window'],
  attemptId: FactId,
) {
  const observation = againstFrozenTarget(
    await readWorkbookObservation(tx, read, opened, attemptId, frozen.derivationId),
    frozen.value.input.target,
  );
  afterFreeze(observation, window, frozen.effectiveTick);
  if (!(await retentionHistoryValid(tx, frozen.derivationId, observation))) fail(409, forecastUnavailable);
  return observation;
}

async function getRetentionSlot(tx: ReadTransaction, key: string) {
  for (const type of [forecastSlot.type, reconciliationSlot.type]) {
    const row = await findSlot<RetentionValue, ForecastScope | ReconciliationScope>(tx, type, key);
    if (row) return { slot: type, ...(await projectRetentionSlot(tx, key, row)) };
  }
  fail(404, '找不到保持预测或对账记录。');
}

async function independentParent(tx: ReadTransaction, key: string) {
  const { forecastKey, forecastId, attemptId } = await currentRetentionReconciliation(tx, key);
  const { frozen, opened, read, window } = await currentRetentionForecast(tx, forecastKey);
  if (!opened.sealed || frozen.derivationId !== forecastId || attemptId !== posttestAttemptFor(posttestIdFor(forecastId)))
    fail(422, '只能从原受控后测的交卷安排下一次后测。');
  const observation = await readVerifiedObservation(tx, read, opened, frozen, window, attemptId);
  requireIndependentPosttest(observation);
  return { opened, attemptId };
}

function matchesParent(scope: ForecastScope, parent: Awaited<ReturnType<typeof independentParent>>) {
  const { scheduledAt, requestedAt, through } = scope.window;
  return !!scheduledAt && requestedAt < scheduledAt && Date.parse(through) - Date.parse(scheduledAt) === 86_400_000
    && scope.priorAttemptIds?.length === 1 && scope.priorAttemptIds[0] === parent.attemptId
    && scope.paperEpoch === parent.opened.accessEpoch
    && canonicalJsonString(scope.target) === canonicalJsonString(parent.opened.target);
}

async function listRetentionPosttests(tx: ReadTransaction, selected: string | null = null) {
  const readRows = (forecastKey: string | null, parent: string | null) =>
    listWorkbookPosttestSlots<ForecastScope>(tx, forecastSlot.type, forecastKey, parent);
  const rows = [...(await readRows(selected, null)).rows];
  const now = new Date().toISOString();
  const items: PosttestListItem[] = [];
  for (const { slot_key: forecastKey, scope_keys: scheduled, current_id: currentId } of rows) {
    try {
      if (!scheduled.window?.through || !scheduled.target?.paper?.id) continue;
      if (scheduled.sourceReconciliationKey &&
          !matchesParent(scheduled, await independentParent(tx, scheduled.sourceReconciliationKey))) continue;
      if (!currentId) {
        const {
          sourceReconciliationKey,
          window: { scheduledAt, through },
        } = scheduled;
        if (!sourceReconciliationKey || !scheduledAt || through <= now) continue;
        const row = await findSlot<RetentionForecast, ForecastScope>(tx, forecastSlot.type, forecastKey);
        if (!row || row.pending === 'none' || row.last_id || row.last_error) continue;
        const opened = await openCheckedTarget(tx, createCommandReadContext(tx, retentionPurpose), scheduled);
        items.push({ forecastKey, title: opened.paper.title, through, scheduledAt, sourceReconciliationKey, state: 'preparing' });
        continue;
      }
      const { frozen, read, opened, window, sourceReconciliationKey } = await currentRetentionForecast(tx, forecastKey);
      if (!opened.sealed || opened.target.gradingVersion !== workbookGradingVersion) continue;
      const { scheduledAt, through } = window;
      const entry = {
        forecastKey,
        title: opened.paper.title,
        through,
        ...(scheduledAt ? { scheduledAt } : {}),
        ...(sourceReconciliationKey ? { sourceReconciliationKey } : {}),
      };
      const attemptId = posttestAttemptFor(posttestIdFor(frozen.derivationId));
      const submitted = await read
        .fact(attemptId, { mode: 'following' })
        .catch(err => (isFactNotFound(err) ? undefined : Promise.reject(err)));
      if (submitted) {
        if (submitted.type !== posttestSubmissionType) continue;
        const reconciliationKey = reconciliationKeyFor(frozen.derivationId, attemptId);
        items.push({ ...entry, state: 'submitted', reconciliationKey });
        if (forecastKey === selected) rows.push(...(await readRows(null, reconciliationKey)).rows.filter(c => c.slot_key !== selected));
      } else {
        await requireFreshVariant(tx, frozen.value.input.target, await evidenceWatermark(tx), posttestIdFor(frozen.derivationId));
        if (scheduledAt && now < scheduledAt) items.push({ ...entry, state: 'scheduled', scheduledAt });
        else if (posttestOpensAt(window) <= now && now < through) items.push({ ...entry, state: 'ready' });
      }
    } catch (error) {
      if (!isResearchUnavailable(error)) throw error;
    }
  }
  if (selected !== null) return { items };
  // Keep the result links, but never let completed records displace a live appointment.
  items.sort((a, b) => Number(a.state === 'submitted') - Number(b.state === 'submitted')
    || Number(!a.sourceReconciliationKey) - Number(!b.sourceReconciliationKey)
    || a.through.localeCompare(b.through));
  return { items: items.slice(0, 24) };
}

async function reconcileRetentionAttempt(
  tx: DbTransaction,
  current: Awaited<ReturnType<typeof currentRetentionForecast>>,
  attemptId: FactId,
) {
  const { frozen, read, window, opened } = current;
  const observation = await readVerifiedObservation(tx, read, opened, frozen, window, attemptId);
  const key = reconciliationKeyFor(frozen.derivationId, attemptId);
  const existing = await findSlot<RetentionReconciliation, ReconciliationScope>(tx, reconciliationSlot.type, key);
  if (existing) {
    const latest = await projectRetentionSlot(tx, key, existing);
    if (existing.pending !== 'none') return { key, state: 'pending' as const };
    if (
      latest.state === 'current' &&
      canonicalJsonString(latest.value.observation) === canonicalJsonString(observation)
    )
      return latest;
  }
  return requestSlotWork(tx, reconciliationPolicy, key, {
    forecastKey: frozen.key,
    forecastId: frozen.derivationId,
    attemptId,
  } as JsonObject);
}

async function authorizedRetention<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isFactNotFound(error)) fail(404, '找不到保持预测的依据。');
    if (isFactReadDenied(error)) fail(403, '保持预测的依据当前未开放教学用途。');
    throw error;
  }
}

export function studioPythonRetentionDerive(
  host?: PythonDeriverHost,
  priorBundle: 'shipped' | 'builtin' = 'shipped',
) {
  return async (slice: CognitionHardGateSlice, version: string): Promise<CognitionHardGateResult> => {
    const selected = readAnyRetentionMethod(version);
    if (!selected || !('deriver' in selected)) throw new Error('未登记的 Python 保持力方法。');
    const opts = selected.deriver === 'learner/cognition@6.1' || selected.deriver === 'learner/cognition@6' ? { priorBundle } : undefined;
    return unwrapPythonRetentionOutcome(
      await (host ?? (defaultHost ??= createPythonDeriverHost())).derive(selected.deriver, slice, opts),
    ) as CognitionHardGateResult;
  };
}

export async function evaluateStudioRetention(
  method: NonNullable<ReturnType<typeof readAnyRetentionMethod>>,
  input: RetentionForecast['input'],
  host?: PythonDeriverHost,
  derive = studioPythonRetentionDerive(host),
  auditor?: ReturnType<typeof createCognitionHardGateAuditor>,
): Promise<RetentionForecast> {
  const prepared = prepareFrozenRetention(method, input);
  if (prepared.kind === 'value') return prepared.value;
  const { slice, version } = prepared;
  const result = await derive(slice, version);
  if (auditor) {
    const auditInputs = auditor.prepare(slice, result);
    const independent = auditInputs.independent ? await derive(auditInputs.independent, version) : undefined;
    const probe = await derive(auditInputs.probe, version);
    auditor.record(result, { ...(independent ? { independent } : {}), probe });
  }
  return completeFrozenRetention(prepared, result);
}

export function openRetention(
  db: Db,
  activity: LoadedModule,
  method = defaultRetentionMethod,
  pythonHost?: PythonDeriverHost,
  onReconciled?: (reconciliationKey: string) => Promise<void>,
) {
  const configured = readAnyRetentionMethod(method);
  if (!configured) throw new Error('保持方法配置无效：' + method);
  const supportsVariant = 'deriver' in configured;
  const host = studioHost(db);
  const posttest = createPosttestWriter((tx, req) => host.commandHandler([activity], propagation, tx)(req));
  const write = <T>(run: (tx: DbTransaction) => Promise<T>) => authorizedRetention(() => host.lockedTx(run));
  const enqueueForecast = async (
    tx: DbTransaction,
    key: string,
    opened: OpenedTarget,
    plan: { priorAttemptIds: readonly FactId[]; window: RetentionForecast['input']['window']; sourceReconciliationKey?: string },
    condition: RetentionTarget['condition'] = opened.target.condition,
  ) =>
    requestSlotWork(tx, forecastPolicy, key, {
      target: { ...opened.target, condition },
      method,
      paperEpoch: opened.accessEpoch,
      evidenceThrough: await evidenceWatermark(tx),
      ...plan,
    });

  async function currentPosttest(tx: ReadTransaction, id: FactId, expectedKey?: string) {
    const { fact, issuance } = await readPosttestIssuance(tx, host.read(tx, retentionPurpose), id);
    if (expectedKey !== undefined && issuance.forecastKey !== expectedKey) fail(404, '后测不属于该预测。');
    const current = await currentRetentionForecast(tx, issuance.forecastKey);
    if (id !== posttestIdFor(current.frozen.derivationId) || !matchesCurrentPosttest(issuance, current)) fail(409, forecastUnavailable);
    await requireFreshVariant(tx, current.frozen.value.input.target, await evidenceWatermark(tx), id);
    return { current, issuance, fact };
  }

  const readForecast = (tx: ReadTransaction, slotKey: string) =>
    async (ctx: GatherContext) => {
      const slot = await findSlot<RetentionForecast, ForecastScope>(tx, forecastSlot.type, slotKey);
      if (!slot) throw new Error('Forecast work is missing slot scope');
      const { target, window, priorAttemptIds, evidenceThrough } = slot.scope_keys;
      const cutoff = evidenceThrough ?? ctx.snapshotTick;
      const read = workbookReadAtWatermark(
        tx,
        host.read(tx, retentionPurpose),
        ctx.read,
        cutoff,
        () => new FactReadDeniedError('changed', '预测发起时该修订还不可见。'),
      );
      const opened = await openCheckedTarget(tx, read, slot.scope_keys);
      await requireFreshVariant(tx, target, ctx.snapshotTick);
      const targetDimensions = await readItemDimensions(tx, read, opened.question.sourceQuestionRef, cutoff);
      const rows: Parameters<typeof buildRetentionForecastPayload>[0]['rows'][number][] = [];
      for (const id of priorAttemptIds) {
        const { evidence, novelty, opened: prior } = await readComparableWorkbookEvidence(tx, read, opened, id, cutoff);
        if (window.scheduledAt) requireIndependentPosttest(evidence.observation);
        rows.push({
          observation: evidence.observation,
          helpLevel: evidence.process.helpLevel,
          novelty,
          recordedAt: evidence.recordedAt,
          concepts: novelty === 'same' ? targetDimensions : await readItemDimensions(tx, read, prior.question.sourceQuestionRef, cutoff),
          ...(evidence.duration !== undefined ? { duration: evidence.duration } : {}),
        });
      }
      const built = buildRetentionForecastPayload({
        snapshotTick: ctx.snapshotTick,
        cutoff,
        target,
        window,
        targetDimensions,
        rows,
        method: slot.scope_keys.method ?? legacyRetentionMethod,
      });
      return built.ok ? built.value : fail(409, built.message);
    };

  const readReconciliation = (tx: ReadTransaction, learner: LearnerId, slotKey: string) =>
    async ({ read }: GatherContext) => {
      const slot = await findSlot<RetentionReconciliation, ReconciliationScope>(tx, reconciliationSlot.type, slotKey);
      if (!slot) throw new Error('Reconciliation work is missing slot scope');
      const { forecastKey, forecastId, attemptId } = slot.scope_keys;
      const row = await findSlot<RetentionForecast, ForecastScope>(tx, forecastSlot.type, forecastKey);
      const frozen = row && (await projectRetentionSlot(tx, forecastKey, row));
      if (!row || frozen?.state !== 'current' || frozen.derivationId !== forecastId) return fail(409, forecastUnavailable);
      await read.slot({ learner, type: forecastSlot.type, key: forecastKey }, { mode: 'following' });
      const opened = await openCheckedTarget(tx, read, row.scope_keys);
      return {
        forecastId,
        forecast: frozen.value,
        observation: await readVerifiedObservation(tx, read, opened, frozen, row.scope_keys.window, attemptId),
      };
    };

  return {
    freeze(paperId: string, input: Record<string, unknown>) {
      const { requestId, itemId, priorAttemptIds, through, condition } = requestInput(() => retentionFreezeRequest(input));
      const id = factId(paperId);
      const key = forecastSlot.key({ forecastId: stableId('retention-forecast', id, requestId) });
      return write(async tx => {
        const existing = await findSlot<RetentionForecast, ForecastScope>(tx, forecastSlot.type, key);
        if (existing) {
          if (!matchesRetentionFreezeScope(existing.scope_keys, { itemId, condition, through, priorAttemptIds }))
            fail(409, '预测条件和上次不同，请刷新后重试。');
          return projectRetentionSlot(tx, key, existing);
        }
        const requestedAt = new Date().toISOString();
        if (through <= requestedAt) throw fieldError('through', '预测截止时间须晚于当前。', through);
        const read = host.read(tx, retentionPurpose);
        const opened = await openRetentionTarget(tx, read, id, itemId);
        const cutoff = await evidenceWatermark(tx);
        await requireFreshVariant(tx, { ...opened.target, condition }, cutoff);
        let witnessedVariant = false;
        for (const attemptId of priorAttemptIds) {
          const { evidence, novelty } = await readComparableWorkbookEvidence(tx, read, opened, attemptId, cutoff);
          witnessedVariant ||= novelty === 'isomorphic';
          if (evidence.observation.submittedAt > requestedAt) fail(422, '交卷时间晚于预测发起时间。');
        }
        const ineligible = checkRetentionFreezeEligibility({ condition, sealed: opened.sealed, witnessedVariant, supportsVariant });
        if (ineligible) fail(422, ineligible);
        return enqueueForecast(tx, key, opened, { priorAttemptIds, window: { requestedAt, through } }, condition);
      });
    },

    scheduleFollowup(reconciliationKey: string, input: Record<string, unknown>) {
      const { requestId, scheduledAt, through } = requestInput(() => retentionFollowupRequest(input));
      const key = forecastSlot.key({ forecastId: stableId('retention-followup', reconciliationKey, requestId) });
      return write(async tx => {
        const existing = await findSlot<RetentionForecast, ForecastScope>(tx, forecastSlot.type, key);
        // A second tab can acknowledge the same slot. Bind that request to the
        // instant too, without storing paper details or creating another job.
        const alias = { ownerId: reconciliationKey, label: 'retention-followup', stepKey: key };
        const [receipt] = await listEffectRows(tx, alias);
        const timeKey = stableId('retention-time', scheduledAt);
        if ((receipt && receipt.result !== timeKey) || (existing && existing.scope_keys.window?.scheduledAt !== scheduledAt))
          fail(409, '后测时间和上次安排的不同，请刷新后重试。');
        const requestedAt = new Date().toISOString();
        const parent = await independentParent(tx, reconciliationKey);
        const { opened, attemptId } = parent;
        const { rows } = await listWorkbookPosttestSlots<ForecastScope>(tx, forecastSlot.type, null, reconciliationKey);
        for (const { slot_key: child, scope_keys: scope } of rows) {
          if (scope.window?.scheduledAt !== scheduledAt || scope.window.through <= requestedAt || !matchesParent(scope, parent)) continue;
          const row = await findSlot<RetentionForecast, ForecastScope>(tx, forecastSlot.type, child);
          if (!row) continue;
          const { state } = await projectRetentionSlot(tx, child, row);
          if (state !== 'current' && !(state === 'pending' && row.pending !== 'none')) continue;
          if (!existing && !receipt) await tx.withLearnerWrite(tick =>
            recordCompletedEffect(tx, tick, { ...alias, ownerKind: 'session', input: {}, result: timeKey }));
          return { key: child, state };
        }
        if (existing) return { key, state: 'stale' as const };
        if (scheduledAt <= requestedAt) throw fieldError('scheduledAt', '后测安排时间须晚于当前。', scheduledAt);
        return enqueueForecast(tx, key, opened, {
          priorAttemptIds: [attemptId],
          window: { requestedAt, scheduledAt, through },
          sourceReconciliationKey: reconciliationKey,
        });
      });
    },

    execute: (ref: WorkRef, terminal: boolean) =>
      withActivityProgressPulse(async () => {
        const work = await readWork(db, ref);
        const policy =
          work?.slotType === forecastSlot.type
            ? forecastPolicy
            : work?.slotType === reconciliationSlot.type
              ? reconciliationPolicy
              : undefined;
        if (!work || !policy || work.deriver !== policy.deriver) return;
        const learner = learnerId(ref.learner);
        const block = (reason: string) =>
          failWork(db, ref, tx => markSlotFailed(tx, work.slotType, work.slotKey, { status: 'blocked', reason }));
        if (terminal) return void (await block('保持推导执行失败。'));
        try {
          const module = await studioModule('learner');
          const bound = policy === forecastPolicy
            ? { forecast: retentionDeriver<ForecastData, RetentionForecast>(module, policy) }
            : { reconciliation: retentionDeriver<ReconciliationData, RetentionReconciliation>(module, policy) };
          const gathered = await db.snapshot({ learner }, tx =>
            gatherSnapshot({ ...db, snapshot: (_, r) => r(tx) }, { learner, purpose: retentionPurpose }, ctx =>
              bound.forecast
                ? bound.forecast.gather(ctx, readForecast(tx, work.slotKey))
                : bound.reconciliation.gather(ctx, readReconciliation(tx, learner, work.slotKey)),
            ),
          );
          const sealed = await sealCandidate(db, ref, policy, gathered);
          if (sealed.kind !== 'sealed') return;
          if (bound.forecast) {
            const { method: m, ...input } = sealed.plan.data as ForecastData;
            const selected = readAnyRetentionMethod(m ?? legacyRetentionMethod);
            if (!selected) return void (await block('冻结预测使用了未知的保持方法。'));
            const result =
              new Date().toISOString() < input.window.through
                ? { kind: 'value' as const, value: await evaluateStudioRetention(selected, input, pythonHost) }
                : { kind: 'failed' as const, reason: '观察窗口在预测冻结前已结束。' };
            const hooks = result.kind === 'value' && result.value.estimate.kind !== 'unknown'
              ? withSilentCompletion(propagation, 'retentionForecast', sealed.manifest, { estimate: result.value.estimate.kind })
              : propagation;
            await submitCandidate(db, ref, policy, sealed.id, result, hooks);
          } else {
            const outcome = await bound.reconciliation.derive(sealed.plan.data as ReconciliationData);
            const status = outcome.kind === 'value' ? outcome.value.status : undefined;
            const hooks = status === 'matched' || status === 'missed'
              ? withSilentCompletion(propagation, 'retentionReconciliation', sealed.manifest, { status })
              : propagation;
            await submitCandidate(db, ref, policy, sealed.id, outcome, hooks);
            if (outcome.kind === 'value' && onReconciled) void onReconciled(work.slotKey).catch(() => undefined);
          }
        } catch (error) {
          if (!isResearchUnavailable(error)) throw error;
          await block(forecastUnavailable);
        }
      }),

    get: (key: string) => host.snapshot(tx => getRetentionSlot(tx, key)),
    listPosttests: (selected: string | null = null) => host.snapshot(tx => listRetentionPosttests(tx, selected)),
    reconcile: (forecastKey: string, input: Record<string, unknown>) =>
      write(async tx =>
        reconcileRetentionAttempt(
          tx,
          await currentRetentionForecast(tx, forecastKey),
          parseField(input.attemptId, 'attemptId', recordId),
        ),
      ),
    savePosttestPaper: (input: Record<string, unknown>) => write(tx => posttest.save(tx, input)),

    startPosttest: (forecastKey: string, input: Record<string, unknown>) => {
      if (Object.keys(input).length !== 0) fail(400, '后测发放规格由服务端冻结。');
      return write(async tx => {
        const { opened, frozen, window } = await currentRetentionForecast(tx, forecastKey);
        if (!opened.sealed || opened.target.gradingVersion !== workbookGradingVersion)
          fail(422, '普通卷面缺少完整帮助见证，须从受控冻结卷开始后测。');
        await requireFreshVariant(tx, frozen.value.input.target, await evidenceWatermark(tx), posttestIdFor(frozen.derivationId));
        return posttest.start(
          tx,
          {
            forecastId: frozen.derivationId,
            forecastKey: factId(forecastKey),
            effectiveTick: frozen.effectiveTick,
            paper: opened.target.paper,
            paperEpoch: opened.accessEpoch,
            itemId: opened.target.itemId,
            gradingVersion: opened.target.gradingVersion,
            through: window.through,
          },
          opened.paper,
          posttestOpensAt(window),
        );
      });
    },
    activePosttest: async (tx: ReadTransaction, id: FactId) => {
      const { current, issuance, fact } = await currentPosttest(tx, id);
      const now = new Date().toISOString();
      if (now < issuance.startedAt || now >= issuance.through) fail(403, '后测发放已不在观察窗口内。');
      return {
        paper: current.opened.paper,
        mount: { paper: issuance.paper, epoch: issuance.paperEpoch, issuance: { id, rev: fact.ref.rev } },
      };
    },
    submitPosttest: (forecastKey: string, posttestId: string, input: Record<string, unknown>) =>
      write(async tx => {
        const { current, issuance } = await currentPosttest(tx, factId(posttestId), forecastKey);
        const attemptId = await posttest.submit(tx, factId(posttestId), issuance, current.opened.paper, input);
        const { key, state } = await reconcileRetentionAttempt(tx, current, attemptId);
        return { attemptId, reconciliation: { key, state } };
      }),
  };
}

export const retentionComparisonWork = 'studio.retentionComparisonWork';
const retentionComparisonType = 'predict.retentionComparison';
const comparisonDeriver = 'learner/retention-comparison@1';
type RetentionPair = { forecastKey: string; forecastId: DerivationId; reconciliationKey: string; reconciliationId: DerivationId };
type RetentionPriorBundle = 'shipped' | 'builtin';
type RetentionComparisonPlan = { method: string; priorBundle?: RetentionPriorBundle; pairs: RetentionPair[]; manifest: unknown };
const frozenComparisonInputs = (pair: RetentionPair) => [
  { kind: 'slot', slotType: forecastType, slotKey: pair.forecastKey, derivationId: pair.forecastId, mode: 'pinned' },
  { kind: 'slot', slotType: reconciliationType, slotKey: pair.reconciliationKey, derivationId: pair.reconciliationId, mode: 'pinned' },
];

async function selectComparisonPair(tx: ReadTransaction, key: string): Promise<RetentionPair> {
  const [slot, deriv] = await Promise.all([
    readSlotStatus<{ forecastKey?: string; forecastId?: string }>(tx, reconciliationType, key),
    readEffectiveDerivation(tx, { slotType: reconciliationType, slotKey: key, requireCurrent: true }),
  ]);
  const forecastKey = slot?.scopeKeys?.forecastKey;
  const forecastId = slot?.scopeKeys?.forecastId;
  const derivForecastId = (deriv?.value as { value?: { forecastId?: string } } | undefined)?.value?.forecastId;
  if (!deriv || !forecastKey || !forecastId || derivForecastId !== forecastId) throw new RequestError(409, '找不到当前可用的保持对账。');
  return { reconciliationKey: key, reconciliationId: derivationId(deriv.id), forecastKey, forecastId: derivationId(forecastId) };
}

const readComparisonPlan = async (tx: ReadTransaction, key: string) => {
  const [row] = await listWorkRows(tx, { slotTypes: [retentionComparisonWork], slotKey: key, limit: 1 });
  return row && row.slotChangedTick !== null ? { plan: row.slotScopeKeys as RetentionComparisonPlan, state: row.state } : undefined;
};

async function frozenComparisonValue<T>(tx: ReadTransaction, slotType: string, slotKey: string, id: DerivationId): Promise<T> {
  const val = (await readEffectiveDerivation(tx, { slotType, slotKey, id }))?.value as { kind?: string; value?: T } | undefined;
  if (val?.kind !== 'value') throw new Error('Frozen retention value unavailable');
  return val.value as T;
}

async function readValidatedComparisons(tx: ReadTransaction, plan: RetentionComparisonPlan, manifest = parseManifest(plan.manifest)) {
  if ((await revalidateManifest(tx, manifest, retentionPurpose)).kind !== 'valid') return;
  const checked = [];
  for (const pair of plan.pairs) {
    const { reconciliationKey, reconciliationId } = pair;
    const outcome = await frozenComparisonValue<RetentionReconciliation>(tx, reconciliationType, reconciliationKey, reconciliationId);
    if (!(await retentionHistoryValid(tx, pair.forecastId, outcome.observation))) return;
    checked.push({ pair, outcome });
  }
  return checked;
}

export function openRetentionComparison(db: Db, pythonHost?: PythonDeriverHost) {
  const host = studioHost(db);
  const get = (key: string) =>
    host.snapshot(async tx => {
      const job = await readComparisonPlan(tx, key);
      if (!job) throw new RequestError(404, '找不到保持方法对照。');
      const valid = Boolean(await readValidatedComparisons(tx, job.plan));
      const [shadow] =
        valid && job.state === 'satisfied'
          ? await readSlotDerivations(tx, { id: key, slotTypes: [retentionComparisonType], isShadow: true, limit: 1 })
          : [];
      return projectRetentionComparisonState(key, job.state, valid, shadow ? { value: shadow.value } : undefined);
    });
  return {
    get,
    async start(input: Record<string, unknown>) {
      const priorBundle = input.priorBundle === undefined ? 'shipped' : input.priorBundle;
      if (priorBundle !== 'shipped' && priorBundle !== 'builtin') throw new RequestError(400, '先验包仅支持 shipped 或 builtin。');
      const normalized = {
        ...input,
        reconciliationKeys: input.reconciliationKeys ?? input.keys,
        ...(typeof input.method === 'string' && input.method.startsWith('cognition@') && !readAnyRetentionMethod(input.method)
          ? { method: 'cognition@6' } : {}),
      };
      const parsed = parseRetentionComparisonStart(normalized, m => Boolean(readAnyRetentionMethod(m)));
      if (!parsed) throw new RequestError(400, '请选择已注册的方法和 1–32 条不同的保持对账。');
      const { method, keys } = parsed;
      const key = factId(stableId('retention-comparison', clientRequest(input.requestId)));
      await host.lockedTx(async tx => {
        const job = await readComparisonPlan(tx, key);
        if (job) {
          if (!matchesRetentionComparisonPlan(job.plan, method, keys) || (job.plan.priorBundle ?? 'shipped') !== priorBundle)
            throw new RequestError(409, '保持方法对照标识已使用。');
          return;
        }
        const pairs = await Promise.all(keys.map(item => selectComparisonPair(tx, item)));
        await tx.withLearnerWrite(async tick => {
          const manifest = parseManifest({
            version: 1, learner: tx.learner, purpose: retentionPurpose, gatherTick: tick, inputs: pairs.flatMap(frozenComparisonInputs),
          });
          if (!(await readValidatedComparisons(tx, { method, priorBundle, pairs, manifest })))
            throw new RequestError(409, '保持对账的依据已变化。');
          await tx.insert('slot_state', {
            learner_id: tx.learner, slot_type: retentionComparisonWork, slot_key: key,
            scope_keys: canonicalJsonString({ method, priorBundle, pairs, manifest }), changed_tick: tick,
          });
          await requestWork(tx, tick, { slotType: retentionComparisonWork, slotKey: key, deriver: comparisonDeriver });
        });
      });
      return get(key);
    },
    execute: (ref: WorkRef, key: string, terminal: boolean) =>
      terminal ? failWork(db, ref) : withActivityProgressPulse(async () => {
        const frozen = await host.snapshot(async tx => {
          const job = await readComparisonPlan(tx, key);
          if (!job) throw new Error('Retention comparison plan missing');
          const manifest = parseManifest(job.plan.manifest);
          const checked = await readValidatedComparisons(tx, job.plan, manifest);
          if (!checked) return;
          const method = readAnyRetentionMethod(job.plan.method);
          if (!method) throw new Error('Retention comparison method missing');
          const forecasts = new Map<string, Promise<RetentionForecast>>();
          const pairs = await Promise.all(checked.map(async ({ pair, outcome }) => {
            const { forecastKey, forecastId } = pair;
            const id = JSON.stringify([forecastKey, forecastId]);
            const forecast = forecasts.get(id) ?? frozenComparisonValue<RetentionForecast>(tx, forecastType, forecastKey, forecastId);
            forecasts.set(id, forecast);
            return { pair, outcome, recorded: await forecast };
          }));
          return { manifest, method, pairs, plan: job.plan };
        });
        if (!frozen) return finishWork(db, ref);
        const priorBundle: RetentionPriorBundle = frozen.plan.priorBundle === 'builtin' ? 'builtin' : 'shipped';
        const derive = studioPythonRetentionDerive(pythonHost, priorBundle);
        const auditor = frozen.method.id === 'cognition' && (frozen.method.version === '6' || frozen.method.version === '6.1')
          ? createCognitionHardGateAuditor() : undefined;
        const cases = [];
        for (const { pair, recorded, outcome } of frozen.pairs) {
          cases.push(retentionComparisonCase(
            pair, recorded, await evaluateStudioRetention(frozen.method, recorded.input, pythonHost, derive, auditor), outcome,
          ));
        }
        const report = {
          ...retentionComparisonReport(frozen.method, cases, auditor && auditor.auditedCalls() > 0 ? auditor.getHardGates() : undefined),
          priorBundle,
        };
        return finishWork(db, ref, async tx => {
          if (!(await readValidatedComparisons(tx, frozen.plan, frozen.manifest))) return;
          await tx.insert('derivations', {
            learner_id: tx.learner, id: derivationId(key), slot_type: retentionComparisonType, slot_key: key,
            deriver: comparisonDeriver, scope_keys: '{}', value: canonicalJsonString(report),
            manifest: canonicalJsonString(frozen.manifest), lifecycle: 'candidate', freshness: 'current',
            gather_tick: frozen.manifest.gatherTick, is_shadow: true,
          });
        });
      }),
  };
}
