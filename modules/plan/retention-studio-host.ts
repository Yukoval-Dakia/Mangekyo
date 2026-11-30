import {
  factId,
  FactReadDeniedError,
  isFactUnavailable,
  learnerId,
  markSlotFailed,
  stableId,
  type Db,
  type DbTransaction,
  type DerivationId,
  type FactId,
  type FactSnapshot,
  type GatherContext,
  type GatherInput,
  type Json,
  type JsonObject,
  type LearnerId,
  type ReadContext,
  type ReadTransaction,
  type Revision,
  type Tick,
  type Waiting,
} from '@mangekyo/kernel';

export type RetentionStudioHostPorts<
  ForecastT extends { input: { target: TargetT; window: WindowT } },
  TargetT extends {
    paper: { id: FactId; rev: Revision };
    itemId: string;
    condition: ConditionT;
    gradingVersion: string;
  },
  ConditionT extends string,
  WindowT extends { requestedAt: string; through: string; scheduledAt?: string },
  ScopeT extends {
    target: TargetT;
    window: WindowT;
    priorAttemptIds: readonly FactId[];
    evidenceThrough?: Tick;
    method?: string;
    sourceReconciliationKey?: string;
  },
  OpenedTargetT extends {
    target: TargetT;
    accessEpoch: Tick;
    sealed: boolean;
    paper: PaperT;
    question: { sourceQuestionRef?: { id: FactId; rev: Revision } };
  },
  PaperT,
  ObservationT extends { submittedAt: string },
  IssuanceT extends {
    forecastKey: string;
    startedAt: string;
    through: string;
    paper: { id: FactId; rev: Revision };
    paperEpoch: Tick;
  },
  WorkRefT extends { learner: string },
  MethodSpecT,
> = {
  readonly retentionPurpose: string;
  readonly forecastUnavailable: string;
  readonly legacyRetentionMethod: string;
  readonly workbookGradingVersion: string;
  readonly forecastSlotType: string;
  readonly reconciliationSlotType: string;
  readonly forecastDeriverName: string;
  readonly reconciliationDeriverName: string;
  readonly forecastSlotKey: (input: { forecastId: string }) => string;
  readonly fail: (status: number, message: string) => never;
  readonly isRequestError: (error: unknown) => boolean;
  readonly readAnyRetentionMethod: (method: string) => MethodSpecT | null | undefined;
  readonly methodSupportsVariant: (method: MethodSpecT) => boolean;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly write: <T>(run: (tx: DbTransaction) => Promise<T>) => Promise<T>;
  readonly readForPurpose: (tx: ReadTransaction, purpose: string) => ReadContext;
  readonly enqueueCataloged: (tx: DbTransaction, slotType: string, deriver: string, key: string, scopeKeys: JsonObject) => Promise<unknown>;
  readonly evidenceWatermark: (tx: ReadTransaction) => Promise<Tick>;
  readonly findSlot: <V, S>(tx: ReadTransaction, slotType: string, key: string) => Promise<{ scope_keys: S; current_id?: string | null } | null | undefined>;
  readonly projectSlot: <V>(tx: ReadTransaction, key: string, row: unknown) => Promise<{ state: string; derivationId?: DerivationId; effectiveTick?: Tick; value?: V }>;
  readonly currentForecast: (tx: ReadTransaction, key: string) => Promise<{
    frozen: { derivationId: DerivationId; effectiveTick: Tick; value: ForecastT };
    opened: OpenedTargetT;
    read: ReadContext;
    window: WindowT;
  }>;
  readonly currentReconciliation: (tx: ReadTransaction, key: string) => Promise<{
    forecastKey: string;
    forecastId: DerivationId;
    attemptId: FactId;
  }>;
  readonly getSlot: (tx: ReadTransaction, key: string) => Promise<unknown>;
  readonly listPosttests: (tx: ReadTransaction, selected: string | null) => Promise<unknown>;
  readonly reconcileAttempt: (
    tx: DbTransaction,
    current: Awaited<ReturnType<RetentionStudioHostPorts<ForecastT, TargetT, ConditionT, WindowT, ScopeT, OpenedTargetT, PaperT, ObservationT, IssuanceT, WorkRefT, MethodSpecT>['currentForecast']>>,
    attemptId: FactId,
  ) => Promise<{ key: string; state: string }>;
  readonly parseFreezeRequest: (input: Record<string, unknown>) => {
    requestId: string;
    itemId: string;
    priorAttemptIds: readonly FactId[];
    through: string;
    condition: ConditionT;
  };
  readonly parseFollowupRequest: (input: Record<string, unknown>) => {
    requestId: string;
    scheduledAt: string;
    through: string;
  };
  readonly parseAttemptId: (raw: unknown) => FactId;
  readonly matchesFreezeScope: (existing: ScopeT, requested: { itemId: string; condition: ConditionT; through: string; priorAttemptIds: readonly FactId[] }) => boolean;
  readonly checkFreezeEligibility: (args: { condition: ConditionT; sealed: boolean; witnessedVariant: boolean; supportsVariant: boolean }) => string | null | undefined;
  readonly openRetentionTarget: (tx: ReadTransaction, read: ReadContext, paperId: FactId, itemId: string) => Promise<OpenedTargetT>;
  readonly sameRetentionTarget: (opened: OpenedTargetT, scope: ScopeT) => void;
  readonly requireFreshVariant: (tx: ReadTransaction, target: TargetT, cutoff: Tick, issuance?: FactId) => Promise<void>;
  readonly readComparableWorkbookEvidence: (
    tx: ReadTransaction,
    read: ReadContext,
    opened: OpenedTargetT,
    attemptId: FactId,
    cutoff: Tick,
  ) => Promise<{
    evidence: { observation: ObservationT; process: { helpLevel: string }; recordedAt: Tick; duration?: number };
    novelty: 'same' | 'isomorphic';
    opened: OpenedTargetT;
  }>;
  readonly readItemDimensions: (
    tx: ReadTransaction,
    read: ReadContext,
    sourceQuestionRef: { id: FactId; rev: Revision } | undefined,
    cutoff: Tick,
  ) => Promise<readonly string[]>;
  readonly buildForecastPayload: (args: {
    snapshotTick: Tick;
    cutoff: Tick;
    target: TargetT;
    window: WindowT;
    targetDimensions: readonly string[];
    rows: readonly unknown[];
    method: string;
  }) => { ok: true; value: Json } | { ok: false; status: number; message: string };
  readonly workbookReadAtWatermark: (
    tx: ReadTransaction,
    base: ReadContext,
    ctxRead: ReadContext,
    cutoff: Tick,
    onDenied: () => Error,
  ) => ReadContext;
  readonly readWorkbookObservation: (
    tx: ReadTransaction,
    read: ReadContext,
    opened: OpenedTargetT,
    attemptId: FactId,
    forecastId: DerivationId,
  ) => Promise<ObservationT>;
  readonly againstFrozenTarget: (obs: ObservationT, target: TargetT) => ObservationT;
  readonly afterFreeze: (obs: ObservationT, window: WindowT, effectiveTick: Tick, fail: (s: number, m: string) => never) => void;
  readonly requireIndependentPosttest: (obs: ObservationT, fail: (s: number, m: string) => never) => void;
  readonly retentionHistoryValid: (tx: ReadTransaction, forecastId: DerivationId, obs: ObservationT) => Promise<boolean>;
  readonly posttestIdFor: (forecastId: DerivationId) => FactId;
  readonly posttestAttemptFor: (posttestId: FactId) => FactId;
  readonly posttestOpensAt: (window: WindowT) => string;
  readonly matchesCurrentPosttest: (issuance: IssuanceT, current: unknown) => boolean;
  readonly readPosttestIssuance: (tx: ReadTransaction, read: ReadContext, id: FactId) => Promise<{ fact: FactSnapshot; issuance: IssuanceT }>;
  readonly posttestWriter: {
    save: (tx: DbTransaction, input: Record<string, unknown>) => Promise<unknown>;
    start: (tx: DbTransaction, spec: Record<string, unknown>, paper: PaperT, opensAt: string) => Promise<unknown>;
    submit: (tx: DbTransaction, id: FactId, issuance: IssuanceT, paper: PaperT, input: Record<string, unknown>) => Promise<FactId>;
  };
  readonly readWork: (ref: WorkRefT) => Promise<{ slotType: string; slotKey: string; deriver: string } | null | undefined>;
  readonly failWork: (ref: WorkRefT, onFail: (tx: DbTransaction) => Promise<void>) => Promise<unknown>;
  readonly gatherInSnapshot: (
    learner: LearnerId,
    gather: (tx: ReadTransaction, ctx: GatherContext) => GatherInput<Json> | Waiting | Promise<GatherInput<Json> | Waiting>,
  ) => Promise<unknown>;
  readonly forecastGather: (ctx: GatherContext, load: () => Promise<Json>) => Promise<GatherInput<Json> | Waiting>;
  readonly reconciliationGather: (ctx: GatherContext, load: (ctx: GatherContext) => Promise<Json>) => Promise<GatherInput<Json> | Waiting>;
  readonly sealCandidate: (ref: WorkRefT, slotType: string, deriver: string, gathered: unknown) => Promise<{ kind: string; id?: DerivationId; plan?: { data: unknown } }>;
  readonly evaluateForecast: (selected: MethodSpecT, input: unknown) => Promise<unknown>;
  readonly deriveReconciliation: (input: unknown) => { kind: string; value?: unknown; reason?: string } | Promise<{ kind: string; value?: unknown; reason?: string }>;
  readonly submitCandidate: (ref: WorkRefT, slotType: string, deriver: string, id: DerivationId, outcome: unknown) => Promise<unknown>;
  readonly onReconciled?: (reconciliationKey: string) => Promise<void>;
};

export function createRetentionStudioHost<
  ForecastT extends { input: { target: TargetT; window: WindowT } },
  TargetT extends {
    paper: { id: FactId; rev: Revision };
    itemId: string;
    condition: ConditionT;
    gradingVersion: string;
  },
  ConditionT extends string,
  WindowT extends { requestedAt: string; through: string; scheduledAt?: string },
  ScopeT extends {
    target: TargetT;
    window: WindowT;
    priorAttemptIds: readonly FactId[];
    evidenceThrough?: Tick;
    method?: string;
    sourceReconciliationKey?: string;
  },
  OpenedTargetT extends {
    target: TargetT;
    accessEpoch: Tick;
    sealed: boolean;
    paper: PaperT;
    question: { sourceQuestionRef?: { id: FactId; rev: Revision } };
  },
  PaperT,
  ObservationT extends { submittedAt: string },
  IssuanceT extends {
    forecastKey: string;
    startedAt: string;
    through: string;
    paper: { id: FactId; rev: Revision };
    paperEpoch: Tick;
  },
  WorkRefT extends { learner: string },
  MethodSpecT,
>(
  method: string,
  ports: RetentionStudioHostPorts<ForecastT, TargetT, ConditionT, WindowT, ScopeT, OpenedTargetT, PaperT, ObservationT, IssuanceT, WorkRefT, MethodSpecT>,
) {
  const configured = ports.readAnyRetentionMethod(method);
  if (!configured) throw new Error('保持方法配置无效：' + method);
  const supportsVariant = ports.methodSupportsVariant(configured);
  const { fail } = ports;
  const requireFuture = (target: string, now: string, message: string) => {
    if (target <= now) fail(400, message);
  };

  const enqueueForecast = async (
    tx: DbTransaction,
    key: string,
    opened: OpenedTargetT,
    plan: { priorAttemptIds: readonly FactId[]; window: WindowT; sourceReconciliationKey?: string },
    condition: ConditionT = opened.target.condition,
  ) => {
    await ports.enqueueCataloged(tx, ports.forecastSlotType, ports.forecastDeriverName, key, {
      target: { ...opened.target, condition },
      method,
      paperEpoch: opened.accessEpoch,
      evidenceThrough: await ports.evidenceWatermark(tx),
      ...plan,
    } as unknown as JsonObject);
    return { key, state: 'pending' as const };
  };

  async function currentPosttest(tx: ReadTransaction, id: FactId, expectedKey?: string) {
    const { fact, issuance } = await ports.readPosttestIssuance(tx, ports.readForPurpose(tx, ports.retentionPurpose), id);
    if (expectedKey !== undefined && issuance.forecastKey !== expectedKey) fail(404, '后测不属于该预测。');
    const current = await ports.currentForecast(tx, issuance.forecastKey);
    if (id !== ports.posttestIdFor(current.frozen.derivationId) || !ports.matchesCurrentPosttest(issuance, current)) {
      fail(409, ports.forecastUnavailable);
    }
    await ports.requireFreshVariant(tx, current.frozen.value.input.target, await ports.evidenceWatermark(tx), id);
    return { current, issuance, fact };
  }

  return {
    freeze(paperId: string, input: Record<string, unknown>) {
      const { requestId, itemId, priorAttemptIds, through, condition } = ports.parseFreezeRequest(input);
      const id = factId(paperId);
      const key = ports.forecastSlotKey({ forecastId: stableId('retention-forecast', id, requestId) });
      return ports.write(async tx => {
        const existing = await ports.findSlot<ForecastT, ScopeT>(tx, ports.forecastSlotType, key);
        if (existing) {
          if (!ports.matchesFreezeScope(existing.scope_keys, { itemId, condition, through, priorAttemptIds })) {
            fail(409, '预测请求标识已使用。');
          }
          return ports.projectSlot(tx, key, existing);
        }
        const requestedAt = new Date().toISOString();
        requireFuture(through, requestedAt, '预测截止时间须晚于当前。');
        const read = ports.readForPurpose(tx, ports.retentionPurpose);
        const opened = await ports.openRetentionTarget(tx, read, id, itemId);
        const cutoff = await ports.evidenceWatermark(tx);
        await ports.requireFreshVariant(tx, { ...opened.target, condition }, cutoff);
        let witnessedVariant = false;
        for (const attemptId of priorAttemptIds) {
          const { evidence, novelty } = await ports.readComparableWorkbookEvidence(tx, read, opened, attemptId, cutoff);
          witnessedVariant ||= novelty === 'isomorphic';
          if (evidence.observation.submittedAt > requestedAt) fail(422, '交卷时间晚于预测发起时间。');
        }
        const ineligible = ports.checkFreezeEligibility({ condition, sealed: opened.sealed, witnessedVariant, supportsVariant });
        if (ineligible) fail(422, ineligible);
        return enqueueForecast(tx, key, opened, { priorAttemptIds, window: { requestedAt, through } as WindowT }, condition);
      });
    },
    scheduleFollowup(reconciliationKey: string, input: Record<string, unknown>) {
      const { requestId, scheduledAt, through } = ports.parseFollowupRequest(input);
      const key = ports.forecastSlotKey({ forecastId: stableId('retention-followup', reconciliationKey, requestId) });
      return ports.write(async tx => {
        const existing = await ports.findSlot<ForecastT, ScopeT>(tx, ports.forecastSlotType, key);
        if (existing) {
          if (existing.scope_keys.window.scheduledAt !== scheduledAt) fail(409, '后测安排请求标识已使用。');
          return { key, state: (await ports.projectSlot(tx, key, existing)).state };
        }
        const requestedAt = new Date().toISOString();
        requireFuture(scheduledAt, requestedAt, '后测安排时间须晚于当前。');
        const { forecastKey, forecastId, attemptId } = await ports.currentReconciliation(tx, reconciliationKey);
        const { frozen, opened, read, window } = await ports.currentForecast(tx, forecastKey);
        if (!opened.sealed || frozen.derivationId !== forecastId || attemptId !== ports.posttestAttemptFor(ports.posttestIdFor(forecastId))) {
          fail(422, '只能从原受控后测的交卷安排下一次后测。');
        }
        const observation = await ports.readWorkbookObservation(tx, read, opened, attemptId, forecastId);
        ports.afterFreeze(observation, window, frozen.effectiveTick, fail);
        ports.requireIndependentPosttest(observation, fail);
        return enqueueForecast(tx, key, opened, {
          priorAttemptIds: [attemptId],
          window: { requestedAt, scheduledAt, through } as WindowT,
          sourceReconciliationKey: reconciliationKey,
        });
      });
    },
    async execute(ref: WorkRefT, terminal: boolean) {
      const work = await ports.readWork(ref);
      const expectedDeriver =
        work?.slotType === ports.forecastSlotType
          ? ports.forecastDeriverName
          : work?.slotType === ports.reconciliationSlotType
            ? ports.reconciliationDeriverName
            : undefined;
      if (!work || !expectedDeriver || work.deriver !== expectedDeriver) return;
      const learner = learnerId(ref.learner);
      const block = (reason: string) =>
        ports.failWork(ref, tx => markSlotFailed(tx, work.slotType, work.slotKey, { status: 'blocked', reason }));
      if (terminal) {
        await block('保持推导执行失败。');
        return;
      }
      try {
        const gathered = await ports.gatherInSnapshot(learner, (tx, ctx) =>
          work.slotType === ports.forecastSlotType
            ? ports.forecastGather(ctx, async () => {
                const slot = await ports.findSlot<ForecastT, ScopeT>(tx, ports.forecastSlotType, work.slotKey);
                if (!slot) throw new Error('Forecast work is missing slot scope');
                const { target, window, priorAttemptIds, evidenceThrough } = slot.scope_keys;
                const cutoff = evidenceThrough ?? ctx.snapshotTick;
                const read = ports.workbookReadAtWatermark(
                  tx,
                  ports.readForPurpose(tx, ports.retentionPurpose),
                  ctx.read,
                  cutoff,
                  () => new FactReadDeniedError('changed', '预测发起时该修订还不可见。'),
                );
                const opened = await ports.openRetentionTarget(tx, read, target.paper.id, target.itemId);
                ports.sameRetentionTarget(opened, slot.scope_keys);
                await ports.requireFreshVariant(tx, target, ctx.snapshotTick);
                const targetDimensions = await ports.readItemDimensions(tx, read, opened.question.sourceQuestionRef, cutoff);
                const rows: unknown[] = [];
                for (const id of priorAttemptIds) {
                  const { evidence, novelty, opened: prior } = await ports.readComparableWorkbookEvidence(tx, read, opened, id, cutoff);
                  if (window.scheduledAt) ports.requireIndependentPosttest(evidence.observation, fail);
                  const concepts =
                    novelty === 'same' ? targetDimensions : await ports.readItemDimensions(tx, read, prior.question.sourceQuestionRef, cutoff);
                  rows.push({
                    observation: evidence.observation,
                    helpLevel: evidence.process.helpLevel,
                    novelty,
                    concepts,
                    recordedAt: evidence.recordedAt,
                    duration: evidence.duration,
                  });
                }
                const built = ports.buildForecastPayload({
                  snapshotTick: ctx.snapshotTick,
                  cutoff,
                  target,
                  window,
                  targetDimensions,
                  rows,
                  method: slot.scope_keys.method ?? ports.legacyRetentionMethod,
                });
                if (!built.ok) return fail(built.status, built.message);
                return built.value;
              })
            : ports.reconciliationGather(ctx, async ({ read }) => {
                const slot = await ports.findSlot<unknown, { forecastKey: string; forecastId: DerivationId; attemptId: FactId }>(
                  tx,
                  ports.reconciliationSlotType,
                  work.slotKey,
                );
                if (!slot) throw new Error('Reconciliation work is missing slot scope');
                const { forecastKey, forecastId, attemptId } = slot.scope_keys;
                const row = await ports.findSlot<ForecastT, ScopeT>(tx, ports.forecastSlotType, forecastKey);
                if (!row) return fail(409, ports.forecastUnavailable);
                const frozen = await ports.projectSlot<ForecastT>(tx, forecastKey, row);
                if (frozen.state !== 'current' || frozen.derivationId !== forecastId || !frozen.value || !frozen.effectiveTick) {
                  return fail(409, ports.forecastUnavailable);
                }
                await read.slot({ learner, type: ports.forecastSlotType, key: forecastKey }, { mode: 'following' });
                const { target, window } = row.scope_keys;
                const opened = await ports.openRetentionTarget(tx, read, target.paper.id, target.itemId);
                ports.sameRetentionTarget(opened, row.scope_keys);
                const observation = ports.againstFrozenTarget(
                  await ports.readWorkbookObservation(tx, read, opened, attemptId, forecastId),
                  frozen.value.input.target,
                );
                ports.afterFreeze(observation, window, frozen.effectiveTick, fail);
                if (!(await ports.retentionHistoryValid(tx, forecastId, observation))) fail(409, ports.forecastUnavailable);
                return { forecastId, forecast: frozen.value, observation } as unknown as Json;
              }),
        );
        const sealed = await ports.sealCandidate(ref, work.slotType, expectedDeriver, gathered);
        if (sealed.kind !== 'sealed' || !sealed.id || !sealed.plan) return;
        if (work.slotType === ports.forecastSlotType) {
          const { method: m, ...input } = sealed.plan.data as { method?: string; window: { through: string } };
          const selected = ports.readAnyRetentionMethod(m ?? ports.legacyRetentionMethod);
          if (!selected) {
            await block('冻结预测使用了未知的保持方法。');
            return;
          }
          const result =
            new Date().toISOString() < input.window.through
              ? { kind: 'value' as const, value: await ports.evaluateForecast(selected, input) }
              : { kind: 'failed' as const, reason: '观察窗口在预测冻结前已结束。' };
          await ports.submitCandidate(ref, work.slotType, expectedDeriver, sealed.id, result);
        } else {
          const outcome = await ports.deriveReconciliation(sealed.plan.data);
          await ports.submitCandidate(ref, work.slotType, expectedDeriver, sealed.id, outcome);
          if (outcome.kind === 'value' && ports.onReconciled) {
            void ports.onReconciled(work.slotKey).catch(() => undefined);
          }
        }
      } catch (error) {
        if (!(ports.isRequestError(error) || isFactUnavailable(error))) throw error;
        await block(ports.forecastUnavailable);
      }
    },
    get: (key: string) => ports.snapshot(tx => ports.getSlot(tx, key)),
    listPosttests: (selected: string | null = null) => ports.snapshot(tx => ports.listPosttests(tx, selected)),
    reconcile: (forecastKey: string, input: Record<string, unknown>) =>
      ports.write(async tx =>
        ports.reconcileAttempt(tx, await ports.currentForecast(tx, forecastKey), ports.parseAttemptId(input.attemptId)),
      ),
    savePosttestPaper: (input: Record<string, unknown>) => ports.write(tx => ports.posttestWriter.save(tx, input)),
    async startPosttest(forecastKey: string, input: Record<string, unknown>) {
      if (Object.keys(input).length !== 0) fail(400, '后测发放规格由服务端冻结。');
      return ports.write(async tx => {
        const { opened, frozen, window } = await ports.currentForecast(tx, forecastKey);
        if (!opened.sealed || opened.target.gradingVersion !== ports.workbookGradingVersion) {
          fail(422, '普通卷面缺少完整帮助见证，须从受控冻结卷开始后测。');
        }
        await ports.requireFreshVariant(
          tx,
          frozen.value.input.target,
          await ports.evidenceWatermark(tx),
          ports.posttestIdFor(frozen.derivationId),
        );
        return ports.posttestWriter.start(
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
          ports.posttestOpensAt(window),
        );
      });
    },
    activePosttest: async (tx: ReadTransaction, id: FactId) => {
      const { current, issuance, fact } = await currentPosttest(tx, id);
      const now = new Date().toISOString();
      if (now < issuance.startedAt || now >= issuance.through) fail(403, '后测发放已不在观察窗口内。');
      return { paper: current.opened.paper as OpenedTargetT["paper"], mount: { paper: issuance.paper, epoch: issuance.paperEpoch, issuance: { id, rev: fact.ref.rev } } };
    },
    submitPosttest: (forecastKey: string, posttestId: string, input: Record<string, unknown>) =>
      ports.write(async tx => {
        const { current, issuance } = await currentPosttest(tx, factId(posttestId), forecastKey);
        const attemptId = await ports.posttestWriter.submit(tx, factId(posttestId), issuance, current.opened.paper, input);
        const result = await ports.reconcileAttempt(tx, current, attemptId);
        return { attemptId, reconciliation: { key: result.key, state: result.state } };
      }),
  };
}

export type { Db };
