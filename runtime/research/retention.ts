import { createPythonDeriverHost, type PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import type { CognitionResult } from '../../executors/python-deriver/schema.ts';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { sealCandidate, submitCandidate, type CandidatePolicy } from '../../kernel/src/derivations/candidate.ts';
import { gatherSnapshot } from '../../kernel/src/derivations/gather.ts';
import {
  createCommandReadContext, createPropagationHooks, derivationId, factId, FactNotFoundError, FactReadDeniedError,
  isFactNotFound, isFactReadDenied, isFactUnavailable, learnerId, markSlotFailed, parseManifest, revalidateManifest,
  type Db, type DbTransaction, type DerivationId, type FactId, type Json, type JsonObject,
  type ReadTransaction, type Tick,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { failWork, readWork, requestCatalogedWork, type WorkRef } from '../../kernel/src/work/index.ts';
import { throughTick, validatesWorkbookHistory, workbookReadAtWatermark } from '../../modules/activity/evidence-read.ts';
import {
  findWorkbookRetentionSlot as findSlot, listWorkbookPosttestSlots, recordedWorkbookForecast,
  validWorkbookMethod, verifiesOriginalSitting, verifyFrozenWorkbookClaims, workbookEvidenceWatermark as evidenceWatermark,
  type PosttestListItem, type SlotRow,
} from '../../modules/activity/retention-history.ts';
import { afterFreeze, posttestAttemptFor, posttestIdFor, posttestWriter, recordId, requestInput, requireIndependentPosttest } from '../../modules/activity/retention-host-support.ts';
import {
  matchesCurrentPosttest, posttestOpensAt, posttestSubmissionType, retentionFollowupRequest,
  retentionFreezeRequest, retentionTeachingPurpose as retentionPurpose,
} from '../../modules/activity/retention-posttest.ts';
import { sameWorkbookJson, workbookGradingVersion } from '../../modules/activity/workbook-values.ts';
import forecast from '../../modules/learner/derivers/retention-forecast.ts';
import reconciliation from '../../modules/learner/derivers/retention-reconciliation.ts';
import {
  buildRetentionForecastPayload, checkRetentionFreezeEligibility, matchesRetentionFreezeScope,
  unwrapPythonRetentionOutcome,
} from '../../modules/learner/retention-slice.ts';
import { againstFrozenTarget } from '../../modules/learner/retention-view.ts';
import {
  defaultRetentionMethod, evaluateFrozenRetention, readAnyRetentionMethod,
  type RetentionForecast, type RetentionObservation, type RetentionTarget,
} from '../../modules/learner/retention.ts';
import forecastSlot from '../../modules/learner/slots/forecast.ts';
import reconciliationSlot from '../../modules/learner/slots/reconciliation.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { stableId, studioHost } from '../host-core/identity.ts';
import { readPosttestIssuance } from './retention-posttest.ts';
import { openRetentionTarget, readComparableWorkbookEvidence, readItemDimensions, readWorkbookObservation } from './retention-workbook.ts';

export type ForecastScope = {
  target: RetentionTarget;
  method?: string;
  paperEpoch: Tick;
  evidenceThrough?: Tick;
  priorAttemptIds: FactId[];
  window: RetentionForecast['input']['window'];
  sourceReconciliationKey?: string;
};

type ReconciliationScope = {
  forecastKey: string;
  forecastId: DerivationId;
  attemptId: FactId;
};

type OpenedTarget = Awaited<ReturnType<typeof openRetentionTarget>>;

const forecastPolicy: CandidatePolicy = {
  slot: forecastSlot,
  purpose: retentionPurpose,
  deriver: `${forecast.name}@${forecast.version}`,
};
const reconciliationPolicy: CandidatePolicy = {
  slot: reconciliationSlot,
  purpose: retentionPurpose,
  deriver: `${reconciliation.name}@${reconciliation.version}`,
};
const propagation = createPropagationHooks([]);
const forecastUnavailable = '预测的冻结依据已变化或不可读取。';
const legacyRetentionMethod = 'last-independent-result@1';
// Read-only upgrade compatibility for frozen v0.15.1 historical forecast slots; execution stays disabled.
const retiredHistoricalMethod = ['cognition', '4'].join('@');
const readHistoricalRetentionMethod = (ref: string) =>
  readAnyRetentionMethod(ref) ?? (ref === retiredHistoricalMethod ? { deriver: true } : undefined);

const fail: (status: number, message: string) => never = (status, message) => {
  throw new RequestError(status, message);
};

let defaultHost: PythonDeriverHost | undefined;

async function requireFreshVariant(tx: ReadTransaction, target: RetentionTarget, cutoff: Tick, issuance?: FactId) {
  if (!await validatesWorkbookHistory(tx, target, throughTick(cutoff), issuance)) {
    fail(409, '当前不能按新变式发放或记录此题。');
  }
}

function isUnavailableError(error: unknown) {
  return error instanceof RequestError ||
    isFactReadDenied(error) ||
    isFactNotFound(error) ||
    error instanceof FactReadDeniedError ||
    error instanceof FactNotFoundError;
}

export async function retentionHistoryValid(
  tx: ReadTransaction,
  id: DerivationId,
  observation?: RetentionObservation,
): Promise<boolean> {
  const row = await recordedWorkbookForecast(tx, forecastSlot.type, id);
  if (!row || !validWorkbookMethod(row.forecast, readHistoricalRetentionMethod)) return false;
  const { input } = row.forecast;
  if (!await validatesWorkbookHistory(
    tx,
    input.target,
    observation?.admittedAt ?? row.effective_tick,
    posttestIdFor(id),
    observation?.exposure.kind === 'independent',
  )) return false;
  const read = createCommandReadContext(tx, retentionPurpose);
  if (observation?.exposure.kind === 'exposed') {
    try {
      const opened = await openRetentionTarget(tx, read, input.target.paper.id, input.target.itemId);
      const actual = await readWorkbookObservation(tx, read, opened, observation.submission.id, id);
      if (
        actual.submission.rev !== observation.submission.rev ||
        actual.admittedAt !== observation.admittedAt ||
        actual.exposure.kind !== 'exposed' ||
        !sameWorkbookJson(actual.exposure.refs, observation.exposure.refs)
      ) return false;
    } catch (error) {
      if (isUnavailableError(error)) return false;
      throw error;
    }
  }
  return verifyFrozenWorkbookClaims(tx, row, read, parseManifest(row.manifest).inputs,
    async (readInner, cutoff) => {
      const target = await openRetentionTarget(tx, readInner, input.target.paper.id, input.target.itemId);
      if (target.target.paper.rev !== input.target.paper.rev || target.target.gradingVersion !== input.target.gradingVersion) return;
      return async (attemptId: FactId) => {
        const found = await readComparableWorkbookEvidence(tx, readInner, target, attemptId, cutoff);
        const valid = await verifiesOriginalSitting(
          tx,
          forecastSlot.type,
          found.evidence,
          readHistoricalRetentionMethod,
          posttestIdFor,
          posttestAttemptFor,
        );
        return valid ? found : undefined;
      };
    }, isUnavailableError);
}

export function isRetentionSlot(type: string) {
  return type === forecastSlot.type || type === reconciliationSlot.type;
}

async function projectRetentionSlot<T, S>(tx: ReadTransaction, key: string, row: SlotRow<T, S>) {
  if (row.current_id && row.effective_tick && row.value?.kind === 'value') {
    const manifest = parseManifest(row.manifest);
    const verdict = await revalidateManifest(tx, manifest, retentionPurpose);
    const value = row.value.value as T;
    if (verdict.kind === 'valid' && (value && typeof value === 'object' && 'observation' in value
      ? await retentionHistoryValid(
          tx,
          (value as unknown as { forecastId: DerivationId }).forecastId,
          (value as unknown as { observation?: RetentionObservation }).observation,
        )
      : await retentionHistoryValid(tx, derivationId(row.current_id)))) {
      return {
        key,
        state: 'current' as const,
        derivationId: derivationId(row.current_id),
        effectiveTick: row.effective_tick,
        freshness: verdict.freshness,
        value,
        basis: manifest,
      };
    }
    return { key, state: 'stale' as const, reason: forecastUnavailable };
  }
  if (row.last_id) return { key, state: 'stale' as const, reason: forecastUnavailable };
  if (row.last_error) return { key, state: 'blocked' as const, reason: row.last_error.reason };
  return { key, state: 'pending' as const };
}

function sameRetentionTarget(
  actual: { target: RetentionTarget; accessEpoch: Tick },
  expected: { target: RetentionTarget; paperEpoch: Tick },
) {
  if (
    canonicalJsonString({ ...actual.target, condition: expected.target.condition }) !== canonicalJsonString(expected.target) ||
    actual.accessEpoch !== expected.paperEpoch
  ) {
    fail(409, forecastUnavailable);
  }
}

function retentionReconciliationKeyFor(forecastId: DerivationId, attempt: FactId) {
  return reconciliationSlot.key({ reconciliationId: stableId('retention-reconcile', forecastId, attempt) });
}

async function currentRetentionReconciliation(tx: ReadTransaction, key: string): Promise<ReconciliationScope> {
  const source = await findSlot<unknown, ReconciliationScope>(tx, reconciliationSlot.type, key);
  if (!source) fail(404, '找不到原后测对账记录。');
  const current = await projectRetentionSlot(tx, key, source);
  if (current.state !== 'current') fail(409, '原后测当前没有可用的对账记录。');
  return source.scope_keys;
}

async function currentRetentionForecast(tx: ReadTransaction, key: string) {
  const row = await findSlot<RetentionForecast, ForecastScope>(tx, forecastSlot.type, key);
  if (!row) fail(404, '找不到保持预测。');
  const frozen = await projectRetentionSlot(tx, key, row);
  if (frozen.state !== 'current') fail(409, '预测当前没有可用的冻结版本。');
  const read = createCommandReadContext(tx, retentionPurpose);
  const { target, window, sourceReconciliationKey } = row.scope_keys;
  if (sourceReconciliationKey) await currentRetentionReconciliation(tx, sourceReconciliationKey);
  const opened = await openRetentionTarget(tx, read, target.paper.id, target.itemId);
  sameRetentionTarget(opened, row.scope_keys);
  return { frozen, read, window, opened, sourceReconciliationKey };
}

async function getRetentionSlot(tx: ReadTransaction, key: string) {
  const forecastRow = await findSlot<RetentionForecast, ForecastScope>(tx, forecastSlot.type, key);
  if (forecastRow) return { slot: forecastSlot.type, ...await projectRetentionSlot(tx, key, forecastRow) };
  const reconciliationRow = await findSlot<unknown, ReconciliationScope>(tx, reconciliationSlot.type, key);
  if (reconciliationRow) return { slot: reconciliationSlot.type, ...await projectRetentionSlot(tx, key, reconciliationRow) };
  fail(404, '找不到保持预测或对账记录。');
}

async function listRetentionPosttests(tx: ReadTransaction, selected: string | null = null) {
  const readRows = (forecastKey: string | null, parent: string | null) =>
    listWorkbookPosttestSlots<ForecastScope>(tx, forecastSlot.type, forecastKey, parent);
  const initial = await readRows(selected, null);
  const rows = [...initial.rows];
  const now = new Date().toISOString();
  const items: PosttestListItem[] = [];
  for (const { slot_key: forecastKey, scope_keys: scheduled, current_id: currentId } of rows) {
    try {
      if (!currentId) {
        const { target, sourceReconciliationKey, window: { scheduledAt, through } } = scheduled;
        if (!sourceReconciliationKey || !scheduledAt || through <= now) continue;
        await currentRetentionReconciliation(tx, sourceReconciliationKey);
        const read = createCommandReadContext(tx, retentionPurpose);
        const opened = await openRetentionTarget(tx, read, target.paper.id, target.itemId);
        sameRetentionTarget(opened, scheduled);
        items.push({ forecastKey, title: opened.paper.title, through, scheduledAt, sourceReconciliationKey, state: 'preparing' });
        continue;
      }
      const { frozen, opened, window, sourceReconciliationKey } = await currentRetentionForecast(tx, forecastKey);
      const read = createCommandReadContext(tx, retentionPurpose);
      const { scheduledAt, through } = window;
      const entry = {
        forecastKey,
        title: opened.paper.title,
        through,
        ...(scheduledAt ? { scheduledAt } : {}),
        ...(sourceReconciliationKey ? { sourceReconciliationKey } : {}),
      };
      const attemptId = posttestAttemptFor(posttestIdFor(frozen.derivationId));
      try {
        const attempt = await read.fact(attemptId, { mode: 'following' });
        if (attempt.type === posttestSubmissionType) {
          const reconciliationKey = retentionReconciliationKeyFor(frozen.derivationId, attemptId);
          items.push({ ...entry, state: 'submitted', reconciliationKey });
          if (forecastKey === selected) {
            const followups = await readRows(null, reconciliationKey);
            rows.push(...followups.rows.filter(child => child.slot_key !== selected));
          }
        }
      } catch (error) {
        if (!(isFactNotFound(error) || error instanceof FactNotFoundError)) throw error;
        await requireFreshVariant(tx, frozen.value.input.target, await evidenceWatermark(tx), posttestIdFor(frozen.derivationId));
        if (scheduledAt && now < scheduledAt) items.push({ ...entry, state: 'scheduled', scheduledAt });
        else if (posttestOpensAt(window) <= now && now < through) items.push({ ...entry, state: 'ready' });
      }
    } catch (error) {
      if (!isUnavailableError(error)) throw error;
    }
  }
  return { items };
}

async function reconcileRetentionAttempt(
  tx: DbTransaction,
  current: Awaited<ReturnType<typeof currentRetentionForecast>>,
  attemptId: FactId,
) {
  const { frozen, read, window, opened } = current;
  const observation = againstFrozenTarget(
    await readWorkbookObservation(tx, read, opened, attemptId, frozen.derivationId),
    frozen.value.input.target,
  );
  afterFreeze(observation, window, frozen.effectiveTick, fail);
  if (!await retentionHistoryValid(tx, frozen.derivationId, observation)) fail(409, forecastUnavailable);
  const key = retentionReconciliationKeyFor(frozen.derivationId, attemptId);
  const existing = await findSlot<unknown, ReconciliationScope>(tx, reconciliationSlot.type, key);
  if (existing) {
    const latest = await projectRetentionSlot(tx, key, existing);
    if (existing.pending !== 'none') return { key, state: 'pending' as const };
    if (
      latest.state === 'current' &&
      canonicalJsonString((latest.value as { observation?: unknown }).observation) === canonicalJsonString(observation)
    ) return latest;
  }
  await tx.withLearnerWrite(tick => requestCatalogedWork(
    tx,
    tick,
    { slotType: reconciliationSlot.type, slotKey: key, deriver: reconciliationPolicy.deriver },
    canonicalJsonString({ forecastKey: frozen.key, forecastId: frozen.derivationId, attemptId } as JsonObject),
    { reuseSlot: true },
  ));
  return { key, state: 'pending' as const };
}

async function authorizedRetention<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isFactNotFound(error) || error instanceof FactNotFoundError) fail(404, '找不到保持预测的依据。');
    if (isFactReadDenied(error) || error instanceof FactReadDeniedError) fail(403, '保持预测的依据当前未开放教学用途。');
    throw error;
  }
}

export function studioPythonRetentionDerive(host?: PythonDeriverHost): Parameters<typeof evaluateFrozenRetention>[2] {
  return async (slice, version) => {
    const selected = readAnyRetentionMethod(version);
    if (!selected || !('deriver' in selected)) throw new Error('未登记的 Python 保持力方法。');
    return unwrapPythonRetentionOutcome(
      await (host ?? (defaultHost ??= createPythonDeriverHost())).derive(
        selected.deriver,
        slice,
        selected.deriver === 'learner/cognition@6.1' || selected.deriver === 'learner/cognition@6' ? { priorBundle: 'shipped' as const } : undefined,
      ),
    ) as Awaited<ReturnType<Parameters<typeof evaluateFrozenRetention>[2]>>;
  };
}

export const evaluateStudioRetention = (
  method: NonNullable<ReturnType<typeof readAnyRetentionMethod>>,
  input: RetentionForecast['input'],
  host?: PythonDeriverHost,
  derive?: Parameters<typeof evaluateFrozenRetention>[2],
) => evaluateFrozenRetention(method, input, derive ?? studioPythonRetentionDerive(host));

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
  const posttest = posttestWriter({
    createCommandReadContext,
    RequestError,
    writeCommand: (tx, request) => host.commandHandler([activity], propagation, tx)(request),
  });
  const policyOf = (slotType: string) => (slotType === forecastSlot.type ? forecastPolicy : reconciliationPolicy);
  const write = <T>(run: (tx: DbTransaction) => Promise<T>) => authorizedRetention(() => host.lockedTx(run));
  const requireFuture = (target: string, now: string, message: string) => {
    if (target <= now) fail(400, message);
  };

  const enqueueForecast = async (
    tx: DbTransaction,
    key: string,
    opened: OpenedTarget,
    plan: { priorAttemptIds: readonly FactId[]; window: RetentionForecast['input']['window']; sourceReconciliationKey?: string },
    condition: RetentionTarget['condition'] = opened.target.condition,
  ) => {
    const scopeKeys: JsonObject = {
      target: { ...opened.target, condition },
      method,
      paperEpoch: opened.accessEpoch,
      evidenceThrough: await evidenceWatermark(tx),
      ...plan,
    } as unknown as JsonObject;
    await tx.withLearnerWrite(tick => requestCatalogedWork(
      tx,
      tick,
      { slotType: forecastSlot.type, slotKey: key, deriver: forecastPolicy.deriver },
      canonicalJsonString(scopeKeys),
      { reuseSlot: true },
    ));
    return { key, state: 'pending' as const };
  };

  async function currentPosttest(tx: ReadTransaction, id: FactId, expectedKey?: string) {
    const { fact, issuance } = await readPosttestIssuance(tx, host.read(tx, retentionPurpose), id);
    if (expectedKey !== undefined && issuance.forecastKey !== expectedKey) fail(404, '后测不属于该预测。');
    const current = await currentRetentionForecast(tx, issuance.forecastKey);
    if (id !== posttestIdFor(current.frozen.derivationId) || !matchesCurrentPosttest(issuance, current)) {
      fail(409, forecastUnavailable);
    }
    await requireFreshVariant(tx, current.frozen.value.input.target, await evidenceWatermark(tx), id);
    return { current, issuance, fact };
  }

  return {
    freeze(paperId: string, input: Record<string, unknown>) {
      const { requestId, itemId, priorAttemptIds, through, condition } = requestInput(() => retentionFreezeRequest(input), fail);
      const id = factId(paperId);
      const key = forecastSlot.key({ forecastId: stableId('retention-forecast', id, requestId) });
      return write(async tx => {
        const existing = await findSlot<RetentionForecast, ForecastScope>(tx, forecastSlot.type, key);
        if (existing) {
          if (!matchesRetentionFreezeScope(existing.scope_keys, { itemId, condition, through, priorAttemptIds })) {
            fail(409, '预测请求标识已使用。');
          }
          return projectRetentionSlot(tx, key, existing);
        }
        const requestedAt = new Date().toISOString();
        requireFuture(through, requestedAt, '预测截止时间须晚于当前。');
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
      const { requestId, scheduledAt, through } = requestInput(() => retentionFollowupRequest(input), fail);
      const key = forecastSlot.key({ forecastId: stableId('retention-followup', reconciliationKey, requestId) });
      return write(async tx => {
        const existing = await findSlot<RetentionForecast, ForecastScope>(tx, forecastSlot.type, key);
        if (existing) {
          if (existing.scope_keys.window.scheduledAt !== scheduledAt) fail(409, '后测安排请求标识已使用。');
          return { key, state: (await projectRetentionSlot(tx, key, existing)).state };
        }
        const requestedAt = new Date().toISOString();
        requireFuture(scheduledAt, requestedAt, '后测安排时间须晚于当前。');
        const { forecastKey, forecastId, attemptId } = await currentRetentionReconciliation(tx, reconciliationKey);
        const { frozen, opened, read, window } = await currentRetentionForecast(tx, forecastKey);
        if (!opened.sealed || frozen.derivationId !== forecastId || attemptId !== posttestAttemptFor(posttestIdFor(forecastId))) {
          fail(422, '只能从原受控后测的交卷安排下一次后测。');
        }
        const observation = await readWorkbookObservation(tx, read, opened, attemptId, forecastId);
        afterFreeze(observation, window, frozen.effectiveTick, fail);
        requireIndependentPosttest(observation, fail);
        return enqueueForecast(tx, key, opened, {
          priorAttemptIds: [attemptId],
          window: { requestedAt, scheduledAt, through },
          sourceReconciliationKey: reconciliationKey,
        });
      });
    },

    async execute(ref: WorkRef, terminal: boolean) {
      const work = await readWork(db, ref);
      const expectedDeriver =
        work?.slotType === forecastSlot.type
          ? forecastPolicy.deriver
          : work?.slotType === reconciliationSlot.type
            ? reconciliationPolicy.deriver
            : undefined;
      if (!work || !expectedDeriver || work.deriver !== expectedDeriver) return;
      const learner = learnerId(ref.learner);
      const block = (reason: string) =>
        failWork(db, ref, tx => markSlotFailed(tx, work.slotType, work.slotKey, { status: 'blocked', reason }));
      if (terminal) {
        await block('保持推导执行失败。');
        return;
      }
      try {
        const gathered = await db.snapshot({ learner }, tx =>
          gatherSnapshot(
            { ...db, snapshot: (_, r) => r(tx) },
            { learner, purpose: retentionPurpose },
            ctx =>
              work.slotType === forecastSlot.type
                ? forecast.gather(ctx, async () => {
                    const slot = await findSlot<RetentionForecast, ForecastScope>(tx, forecastSlot.type, work.slotKey);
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
                    const opened = await openRetentionTarget(tx, read, target.paper.id, target.itemId);
                    sameRetentionTarget(opened, slot.scope_keys);
                    await requireFreshVariant(tx, target, ctx.snapshotTick);
                    const targetDimensions = await readItemDimensions(tx, read, opened.question.sourceQuestionRef, cutoff);
                    const rows: Parameters<typeof buildRetentionForecastPayload>[0]['rows'][number][] = [];
                    for (const id of priorAttemptIds) {
                      const { evidence, novelty, opened: prior } = await readComparableWorkbookEvidence(tx, read, opened, id, cutoff);
                      if (window.scheduledAt) requireIndependentPosttest(evidence.observation, fail);
                      const concepts =
                        novelty === 'same' ? targetDimensions : await readItemDimensions(tx, read, prior.question.sourceQuestionRef, cutoff);
                      rows.push({
                        observation: evidence.observation,
                        helpLevel: evidence.process.helpLevel,
                        novelty,
                        concepts,
                        recordedAt: evidence.recordedAt,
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
                    if (!built.ok) return fail(built.status, built.message);
                    return built.value;
                  })
                : reconciliation.gather(ctx, async ({ read }) => {
                    const slot = await findSlot<unknown, ReconciliationScope>(tx, reconciliationSlot.type, work.slotKey);
                    if (!slot) throw new Error('Reconciliation work is missing slot scope');
                    const { forecastKey, forecastId, attemptId } = slot.scope_keys;
                    const row = await findSlot<RetentionForecast, ForecastScope>(tx, forecastSlot.type, forecastKey);
                    if (!row) return fail(409, forecastUnavailable);
                    const frozen = await projectRetentionSlot(tx, forecastKey, row);
                    if (frozen.state !== 'current' || frozen.derivationId !== forecastId) {
                      return fail(409, forecastUnavailable);
                    }
                    await read.slot({ learner, type: forecastSlot.type, key: forecastKey }, { mode: 'following' });
                    const { target, window } = row.scope_keys;
                    const opened = await openRetentionTarget(tx, read, target.paper.id, target.itemId);
                    sameRetentionTarget(opened, row.scope_keys);
                    const observation = againstFrozenTarget(
                      await readWorkbookObservation(tx, read, opened, attemptId, forecastId),
                      frozen.value.input.target,
                    );
                    afterFreeze(observation, window, frozen.effectiveTick, fail);
                    if (!await retentionHistoryValid(tx, forecastId, observation)) fail(409, forecastUnavailable);
                    return { forecastId, forecast: frozen.value, observation };
                  }),
          ),
        );
        const policy = policyOf(work.slotType);
        const sealed = await sealCandidate(db, ref, policy, gathered as Parameters<typeof sealCandidate>[3]);
        if (sealed.kind !== 'sealed') return;
        if (work.slotType === forecastSlot.type) {
          const { method: m, ...input } = sealed.plan.data as RetentionForecast['input'] & { method?: string };
          const selected = readAnyRetentionMethod(m ?? legacyRetentionMethod);
          if (!selected) {
            await block('冻结预测使用了未知的保持方法。');
            return;
          }
          const result =
            new Date().toISOString() < input.window.through
              ? { kind: 'value' as const, value: (await evaluateStudioRetention(selected, input, pythonHost)) as unknown as Json }
              : { kind: 'failed' as const, reason: '观察窗口在预测冻结前已结束。' };
          await submitCandidate(db, ref, policy, sealed.id, result, propagation);
        } else {
          const outcome = await reconciliation.derive(sealed.plan.data as Parameters<typeof reconciliation.derive>[0]);
          await submitCandidate(db, ref, policy, sealed.id, outcome as Parameters<typeof submitCandidate>[4], propagation);
          if (outcome.kind === 'value' && onReconciled) {
            void onReconciled(work.slotKey).catch(() => undefined);
          }
        }
      } catch (error) {
        if (!(error instanceof RequestError || isFactUnavailable(error))) throw error;
        await block(forecastUnavailable);
      }
    },

    get: (key: string) => host.snapshot(tx => getRetentionSlot(tx, key)),
    listPosttests: (selected: string | null = null) => host.snapshot(tx => listRetentionPosttests(tx, selected)),
    reconcile: (forecastKey: string, input: Record<string, unknown>) =>
      write(async tx =>
        reconcileRetentionAttempt(tx, await currentRetentionForecast(tx, forecastKey), requestInput(() => recordId(input.attemptId), fail)),
      ),
    savePosttestPaper: (input: Record<string, unknown>) => write(tx => posttest.save(tx, input)),

    async startPosttest(forecastKey: string, input: Record<string, unknown>) {
      if (Object.keys(input).length !== 0) fail(400, '后测发放规格由服务端冻结。');
      return write(async tx => {
        const { opened, frozen, window } = await currentRetentionForecast(tx, forecastKey);
        if (!opened.sealed || opened.target.gradingVersion !== workbookGradingVersion) {
          fail(422, '普通卷面缺少完整帮助见证，须从受控冻结卷开始后测。');
        }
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
        const result = await reconcileRetentionAttempt(tx, current, attemptId);
        return { attemptId, reconciliation: { key: result.key, state: result.state } };
      }),
  };
}
