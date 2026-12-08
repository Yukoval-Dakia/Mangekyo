import { createPythonDeriverHost, type PythonDeriverHost } from '../../../executors/python-deriver/host.ts';
import { withActivityProgressPulse } from '../../../executors/temporal/src/index.ts';
import { canonicalJsonString } from '../../../kernel/src/commands/canonical.ts';
import { sealCandidate, submitCandidate, type CandidatePolicy } from '../../../kernel/src/derivations/candidate.ts';
import { gatherSnapshot } from '../../../kernel/src/derivations/gather.ts';
import {
  createCommandReadContext, createPropagationHooks, derivationId, factId, FactReadDeniedError, isFactNotFound,
  isFactReadDenied, learnerId, markSlotFailed, parseManifest, readEffectiveDerivation, readSlotStatus,
  revalidateManifest, type Db, type DbTransaction, type DerivationId, type FactId, type GatherContext, type Json,
  type JsonObject, type LearnerId, type ReadTransaction, type Tick,
} from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { failWork, finishWork, readWork, requestCatalogedWork, requestWork, type WorkRef } from '../../../kernel/src/work/index.ts';
import { throughTick, validatesWorkbookHistory, workbookReadAtWatermark } from '../../../modules/activity/evidence-read.ts';
import {
  findWorkbookRetentionSlot as findSlot, listWorkbookPosttestSlots, recordedWorkbookForecast, validWorkbookMethod,
  verifiesOriginalSitting, verifyFrozenWorkbookClaims, workbookEvidenceWatermark as evidenceWatermark,
  type PosttestListItem, type SlotRow,
} from '../../../modules/activity/retention-history.ts';
import {
  matchesCurrentPosttest, posttestOpensAt, posttestSubmissionType, retentionFollowupRequest, retentionFreezeRequest,
  retentionTeachingPurpose as retentionPurpose,
} from '../../../modules/activity/views/retention-posttest.ts';
import { sameWorkbookJson, workbookGradingVersion } from '../../../modules/activity/views/workbook-values.ts';
import forecast from '../../../modules/learner/derivers/retention-forecast.ts';
import reconciliation from '../../../modules/learner/derivers/retention-reconciliation.ts';
import {
  buildRetentionForecastPayload, checkRetentionFreezeEligibility, matchesRetentionComparisonPlan,
  matchesRetentionFreezeScope, parseRetentionComparisonStart, projectRetentionComparisonState,
  unwrapPythonRetentionOutcome,
} from '../../../modules/learner/retention-slice.ts';
import {
  againstFrozenTarget, retentionComparisonCase, retentionComparisonReport, type RetentionReconciliation,
} from '../../../modules/learner/retention-view.ts';
import { createCognitionHardGateAuditor, type CognitionHardGateDerive } from '../../../modules/learner/shadow-calibration-pk.ts';
import {
  defaultRetentionMethod, evaluateFrozenRetention, forecastType, readAnyRetentionMethod, reconciliationType,
  type RetentionForecast, type RetentionObservation, type RetentionTarget,
} from '../../../modules/learner/views/retention.ts';
import forecastSlot from '../../../modules/learner/slots/forecast.ts';
import reconciliationSlot from '../../../modules/learner/slots/reconciliation.ts';
import { clientRequest, RequestError } from '../core/endpoint-kit.ts';
import { stableId, studioHost } from '../core/identity.ts';
import { isResearchUnavailable } from './research-shared.ts';
import {
  afterFreeze, createPosttestWriter, openRetentionTarget, posttestAttemptFor, posttestIdFor,
  readComparableWorkbookEvidence, readItemDimensions, readPosttestIssuance, readWorkbookObservation, recordId,
  requestInput, requireIndependentPosttest,
} from './retention-posttest.ts';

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

const forecastPolicy: CandidatePolicy = { slot: forecastSlot, purpose: retentionPurpose, deriver: `${forecast.name}@${forecast.version}` };
const reconciliationPolicy: CandidatePolicy = {
  slot: reconciliationSlot,
  purpose: retentionPurpose,
  deriver: `${reconciliation.name}@${reconciliation.version}`,
};
const propagation = createPropagationHooks([]);
const forecastUnavailable = '预测的冻结依据已变化或不可读取。';
const legacyRetentionMethod = 'last-independent-result@1';
const retiredHistoricalMethod = ['cognition', '4'].join('@');
const readHistoricalRetentionMethod = (ref: string) =>
  readAnyRetentionMethod(ref) ?? (ref === retiredHistoricalMethod ? { deriver: true } : undefined);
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
  await tx.withLearnerWrite(tick =>
    requestCatalogedWork(tx, tick, { slotType: policy.slot.type, slotKey: key, deriver: policy.deriver }, canonicalJsonString(scopeKeys), {
      reuseSlot: true,
    }),
  );
  return { key, state: 'pending' as const };
}

export async function retentionHistoryValid(tx: ReadTransaction, id: DerivationId, observation?: RetentionObservation): Promise<boolean> {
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
      if (isResearchUnavailable(error)) return false;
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
    isResearchUnavailable,
  );
}

export const isRetentionSlot = (type: string) => type === forecastSlot.type || type === reconciliationSlot.type;

async function projectRetentionSlot<T, S>(tx: ReadTransaction, key: string, row: SlotRow<T, S>) {
  if (row.current_id && row.effective_tick && row.value?.kind === 'value') {
    const manifest = parseManifest(row.manifest);
    const verdict = await revalidateManifest(tx, manifest, retentionPurpose);
    const value = row.value.value as T;
    const historyOk =
      value && typeof value === 'object' && 'observation' in value
        ? await retentionHistoryValid(
            tx,
            (value as unknown as { forecastId: DerivationId }).forecastId,
            (value as unknown as { observation?: RetentionObservation }).observation,
          )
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
  const source = await findSlot<unknown, ReconciliationScope>(tx, reconciliationSlot.type, key);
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
    const row = await findSlot(tx, type, key);
    if (row) return { slot: type, ...(await projectRetentionSlot(tx, key, row)) };
  }
  fail(404, '找不到保持预测或对账记录。');
}

async function listRetentionPosttests(tx: ReadTransaction, selected: string | null = null) {
  const readRows = (forecastKey: string | null, parent: string | null) =>
    listWorkbookPosttestSlots<ForecastScope>(tx, forecastSlot.type, forecastKey, parent);
  const rows = [...(await readRows(selected, null)).rows];
  const now = new Date().toISOString();
  const items: PosttestListItem[] = [];
  for (const { slot_key: forecastKey, scope_keys: scheduled, current_id: currentId } of rows) {
    try {
      if (!currentId) {
        const {
          sourceReconciliationKey,
          window: { scheduledAt, through },
        } = scheduled;
        if (!sourceReconciliationKey || !scheduledAt || through <= now) continue;
        await currentRetentionReconciliation(tx, sourceReconciliationKey);
        const opened = await openCheckedTarget(tx, createCommandReadContext(tx, retentionPurpose), scheduled);
        items.push({ forecastKey, title: opened.paper.title, through, scheduledAt, sourceReconciliationKey, state: 'preparing' });
        continue;
      }
      const { frozen, read, opened, window, sourceReconciliationKey } = await currentRetentionForecast(tx, forecastKey);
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
  return { items };
}

async function reconcileRetentionAttempt(
  tx: DbTransaction,
  current: Awaited<ReturnType<typeof currentRetentionForecast>>,
  attemptId: FactId,
) {
  const { frozen, read, window, opened } = current;
  const observation = await readVerifiedObservation(tx, read, opened, frozen, window, attemptId);
  const key = reconciliationKeyFor(frozen.derivationId, attemptId);
  const existing = await findSlot<unknown, ReconciliationScope>(tx, reconciliationSlot.type, key);
  if (existing) {
    const latest = await projectRetentionSlot(tx, key, existing);
    if (existing.pending !== 'none') return { key, state: 'pending' as const };
    if (
      latest.state === 'current' &&
      canonicalJsonString((latest.value as { observation?: unknown }).observation) === canonicalJsonString(observation)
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

export function studioPythonRetentionDerive(host?: PythonDeriverHost): Parameters<typeof evaluateFrozenRetention>[2] {
  return async (slice, version) => {
    const selected = readAnyRetentionMethod(version);
    if (!selected || !('deriver' in selected)) throw new Error('未登记的 Python 保持力方法。');
    return unwrapPythonRetentionOutcome(
      await (host ?? (defaultHost ??= createPythonDeriverHost())).derive(
        selected.deriver,
        slice,
        selected.deriver === 'learner/cognition@6.1' || selected.deriver === 'learner/cognition@6'
          ? { priorBundle: 'shipped' as const }
          : undefined,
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
    } as unknown as JsonObject);

  async function currentPosttest(tx: ReadTransaction, id: FactId, expectedKey?: string) {
    const { fact, issuance } = await readPosttestIssuance(tx, host.read(tx, retentionPurpose), id);
    if (expectedKey !== undefined && issuance.forecastKey !== expectedKey) fail(404, '后测不属于该预测。');
    const current = await currentRetentionForecast(tx, issuance.forecastKey);
    if (id !== posttestIdFor(current.frozen.derivationId) || !matchesCurrentPosttest(issuance, current)) fail(409, forecastUnavailable);
    await requireFreshVariant(tx, current.frozen.value.input.target, await evidenceWatermark(tx), id);
    return { current, issuance, fact };
  }

  const gatherForecast = (tx: ReadTransaction, ctx: GatherContext, slotKey: string) =>
    forecast.gather(ctx, async () => {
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
      return built.ok ? built.value : fail(built.status, built.message);
    });

  const gatherReconciliation = (tx: ReadTransaction, ctx: GatherContext, learner: LearnerId, slotKey: string) =>
    reconciliation.gather(ctx, async ({ read }) => {
      const slot = await findSlot<unknown, ReconciliationScope>(tx, reconciliationSlot.type, slotKey);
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
    });

  return {
    freeze(paperId: string, input: Record<string, unknown>) {
      const { requestId, itemId, priorAttemptIds, through, condition } = requestInput(() => retentionFreezeRequest(input));
      const id = factId(paperId);
      const key = forecastSlot.key({ forecastId: stableId('retention-forecast', id, requestId) });
      return write(async tx => {
        const existing = await findSlot<RetentionForecast, ForecastScope>(tx, forecastSlot.type, key);
        if (existing) {
          if (!matchesRetentionFreezeScope(existing.scope_keys, { itemId, condition, through, priorAttemptIds }))
            fail(409, '预测请求标识已使用。');
          return projectRetentionSlot(tx, key, existing);
        }
        const requestedAt = new Date().toISOString();
        if (through <= requestedAt) fail(400, '预测截止时间须晚于当前。');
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
        if (existing) {
          if (existing.scope_keys.window.scheduledAt !== scheduledAt) fail(409, '后测安排请求标识已使用。');
          return { key, state: (await projectRetentionSlot(tx, key, existing)).state };
        }
        const requestedAt = new Date().toISOString();
        if (scheduledAt <= requestedAt) fail(400, '后测安排时间须晚于当前。');
        const { forecastKey, forecastId, attemptId } = await currentRetentionReconciliation(tx, reconciliationKey);
        const { frozen, opened, read, window } = await currentRetentionForecast(tx, forecastKey);
        if (!opened.sealed || frozen.derivationId !== forecastId || attemptId !== posttestAttemptFor(posttestIdFor(forecastId)))
          fail(422, '只能从原受控后测的交卷安排下一次后测。');
        const observation = await readWorkbookObservation(tx, read, opened, attemptId, forecastId);
        afterFreeze(observation, window, frozen.effectiveTick);
        requireIndependentPosttest(observation);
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
          const gathered = await db.snapshot({ learner }, tx =>
            gatherSnapshot({ ...db, snapshot: (_, r) => r(tx) }, { learner, purpose: retentionPurpose }, ctx =>
              work.slotType === forecastSlot.type
                ? gatherForecast(tx, ctx, work.slotKey)
                : gatherReconciliation(tx, ctx, learner, work.slotKey),
            ),
          );
          const sealed = await sealCandidate(db, ref, policy, gathered as Parameters<typeof sealCandidate>[3]);
          if (sealed.kind !== 'sealed') return;
          if (work.slotType === forecastSlot.type) {
            const { method: m, ...input } = sealed.plan.data as RetentionForecast['input'] & { method?: string };
            const selected = readAnyRetentionMethod(m ?? legacyRetentionMethod);
            if (!selected) return void (await block('冻结预测使用了未知的保持方法。'));
            const result =
              new Date().toISOString() < input.window.through
                ? { kind: 'value' as const, value: (await evaluateStudioRetention(selected, input, pythonHost)) as unknown as Json }
                : { kind: 'failed' as const, reason: '观察窗口在预测冻结前已结束。' };
            await submitCandidate(db, ref, policy, sealed.id, result, propagation);
          } else {
            const outcome = await reconciliation.derive(sealed.plan.data as Parameters<typeof reconciliation.derive>[0]);
            await submitCandidate(db, ref, policy, sealed.id, outcome as Parameters<typeof submitCandidate>[4], propagation);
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
          requestInput(() => recordId(input.attemptId)),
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
type RetentionComparisonPlan = { method: string; pairs: RetentionPair[]; manifest: unknown };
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

const readComparisonPlan = async (tx: ReadTransaction, key: string) =>
  (
    await tx.query<{ plan: RetentionComparisonPlan; state: string }>(
      `SELECT s.scope_keys AS plan, w.state FROM slot_state s JOIN work w ON (s.learner_id,s.slot_type,s.slot_key)=(w.learner_id,w.slot_type,w.slot_key) WHERE s.learner_id=$1 AND s.slot_type=$2 AND s.slot_key=$3`,
      [tx.learner, retentionComparisonWork, key],
    )
  ).rows[0];

async function frozenComparisonValue<T>(tx: ReadTransaction, slotType: string, slotKey: string, id: DerivationId): Promise<T> {
  const val = (await readEffectiveDerivation(tx, { slotType, slotKey, id }))?.value as { kind?: string; value?: T } | undefined;
  if (val?.kind !== 'value') throw new Error('Frozen retention value unavailable');
  return val.value as T;
}

async function validComparisonPlan(tx: ReadTransaction, plan: RetentionComparisonPlan, manifest = parseManifest(plan.manifest)) {
  if ((await revalidateManifest(tx, manifest, retentionPurpose)).kind !== 'valid') return false;
  for (const pair of plan.pairs) {
    const { observation } = await frozenComparisonValue<{ observation: RetentionObservation }>(
      tx,
      reconciliationType,
      pair.reconciliationKey,
      pair.reconciliationId,
    );
    if (!(await retentionHistoryValid(tx, pair.forecastId, observation))) return false;
  }
  return true;
}

export function openRetentionComparison(db: Db, pythonHost?: PythonDeriverHost) {
  const host = studioHost(db);
  const get = (key: string) =>
    host.snapshot(async tx => {
      const job = await readComparisonPlan(tx, key);
      if (!job) throw new RequestError(404, '找不到保持方法对照。');
      const valid = await validComparisonPlan(tx, job.plan);
      const row =
        valid && job.state === 'satisfied'
          ? (
              await tx.query<{ value: unknown }>(
                'SELECT value FROM derivations WHERE learner_id=$1 AND id=$2 AND slot_type=$3 AND is_shadow',
                [tx.learner, key, retentionComparisonType],
              )
            ).rows[0]
          : undefined;
      return projectRetentionComparisonState(key, job.state, valid, row);
    });
  return {
    get,
    async start(input: Record<string, unknown>) {
      const normalized =
        typeof input.method === 'string' && input.method.startsWith('cognition@') && !readAnyRetentionMethod(input.method)
          ? { ...input, method: 'cognition@6' }
          : input;
      const parsed = parseRetentionComparisonStart(normalized, m => Boolean(readAnyRetentionMethod(m)));
      if (!parsed) throw new RequestError(400, '请选择已注册的方法和 1–32 条不同的保持对账。');
      const { method, keys } = parsed;
      const key = factId(stableId('retention-comparison', clientRequest(input.requestId)));
      await host.lockedTx(async tx => {
        const job = await readComparisonPlan(tx, key);
        if (job) {
          if (!matchesRetentionComparisonPlan(job.plan, method, keys)) throw new RequestError(409, '保持方法对照标识已使用。');
          return;
        }
        const pairs = await Promise.all(keys.map(item => selectComparisonPair(tx, item)));
        await tx.withLearnerWrite(async tick => {
          const manifest = parseManifest({
            version: 1,
            learner: tx.learner,
            purpose: retentionPurpose,
            gatherTick: tick,
            inputs: pairs.flatMap(frozenComparisonInputs),
          });
          if (!(await validComparisonPlan(tx, { method, pairs, manifest }))) throw new RequestError(409, '保持对账的依据已变化。');
          await tx.insert('slot_state', {
            learner_id: tx.learner,
            slot_type: retentionComparisonWork,
            slot_key: key,
            scope_keys: canonicalJsonString({ method, pairs, manifest }),
            changed_tick: tick,
          });
          await requestWork(tx, tick, { slotType: retentionComparisonWork, slotKey: key, deriver: comparisonDeriver });
        });
      });
      return get(key);
    },
    execute: (ref: WorkRef, key: string, terminal: boolean) =>
      terminal
        ? failWork(db, ref)
        : withActivityProgressPulse(async () => {
            const frozen = await host.snapshot(async tx => {
              const job = await readComparisonPlan(tx, key);
              if (!job) throw new Error('Retention comparison plan missing');
              const manifest = parseManifest(job.plan.manifest);
              if (!(await validComparisonPlan(tx, job.plan, manifest))) return;
              const method = readAnyRetentionMethod(job.plan.method);
              if (!method) throw new Error('Retention comparison method missing');
              const pairs = await Promise.all(
                job.plan.pairs.map(async pair => ({
                  pair,
                  recorded: await frozenComparisonValue<RetentionForecast>(tx, forecastType, pair.forecastKey, pair.forecastId),
                  outcome: await frozenComparisonValue<RetentionReconciliation>(
                    tx,
                    reconciliationType,
                    pair.reconciliationKey,
                    pair.reconciliationId,
                  ),
                })),
              );
              return { manifest, method, pairs, plan: job.plan };
            });
            if (!frozen) return finishWork(db, ref);
            const auditor =
              frozen.method.id === 'cognition' && (frozen.method.version === '6' || frozen.method.version === '6.1')
                ? createCognitionHardGateAuditor(studioPythonRetentionDerive(pythonHost) as CognitionHardGateDerive)
                : undefined;
            const cases = [];
            for (const { pair, recorded, outcome } of frozen.pairs) {
              cases.push(
                retentionComparisonCase(
                  pair,
                  recorded,
                  await evaluateStudioRetention(frozen.method, recorded.input, pythonHost, auditor?.derive),
                  outcome,
                ),
              );
            }
            const report = retentionComparisonReport(
              frozen.method,
              cases,
              auditor && auditor.auditedCalls() > 0 ? auditor.getHardGates() : undefined,
            );
            return finishWork(db, ref, async tx => {
              if (!(await validComparisonPlan(tx, frozen.plan, frozen.manifest))) return;
              await tx.insert('derivations', {
                learner_id: tx.learner,
                id: derivationId(key),
                slot_type: retentionComparisonType,
                slot_key: key,
                deriver: comparisonDeriver,
                scope_keys: '{}',
                value: canonicalJsonString(report),
                manifest: canonicalJsonString(frozen.manifest),
                lifecycle: 'candidate',
                freshness: 'current',
                gather_tick: frozen.manifest.gatherTick,
                is_shadow: true,
              });
            });
          }),
  };
}
