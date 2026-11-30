import {
  commandId,
  derivationId,
  factId,
  isFactUnavailable,
  listFactIds,
  mapKernelError,
  readEffectiveDerivation,
  readSlotStatus,
  stableId,
  type CommandId,
  type CommandRuntimeOptions,
  type DerivationId,
  type FactId,
  type FactSnapshot,
  type Json,
  type ReadContext,
  type ReadTransaction,
} from '@mangekyo/kernel';

export type ClassroomStudioPorts<
  ClassroomState extends {
    topic: string;
    minutes: number;
    sessionId: FactId;
    status: string;
    steps: readonly { id: string; title: string; turnId?: FactId }[];
    plans: readonly { turnId: FactId; derivationId: DerivationId }[];
    pending?: { kind: 'start' | 'adjust'; turnId: FactId };
    studyMethodPlan?: unknown;
    lastTurnId: FactId;
  },
  ClassroomOp extends string,
  TurnData extends {
    sessionId: FactId;
    parentId: FactId | null;
    classroom?: { mode: string };
    currentObject?: { id: string; rev: number; kind: string; basisDigest?: string };
    workspaceRevision?: string;
    providerId?: string;
    protocol?: string;
    baseUrl: string;
    model: string;
  },
  CheckT,
> = {
  readonly purpose: string;
  readonly slotType: string;
  readonly classroomType: string;
  readonly classroomCommand: string;
  readonly makeError: (status: number, message: string) => Error;
  readonly isRequestErrorStatus: (e: unknown, status: number) => boolean;
  readonly isClassroomConflict: (e: unknown) => e is Error;
  readonly isNotionUnconfirmed: (e: unknown) => boolean;
  readonly parseClientRequest: (v: unknown) => string;
  readonly parseInput: <T>(parse: () => T) => T;
  readonly parseStart: (raw: Record<string, unknown>) => {
    studyMethodTemplateId?: string;
    studyMethodTemplateVersion?: number;
    currentObject?: { id: FactId; rev: FactSnapshot['ref']['rev']; kind: string };
  } & Record<string, unknown>;
  readonly parseRoute: (raw: unknown) => { accountRevision?: string } & Record<string, unknown> | undefined;
  readonly parseMutation: (raw: Record<string, unknown>, op: ClassroomOp) => { expectedRev: number; note?: string } & Record<string, unknown>;
  readonly parseClassroomFact: (v: unknown) => ClassroomState;
  readonly parseTurn: (v: unknown) => TurnData;
  readonly activeStep: (state: ClassroomState) => { id: string; title: string; turnId?: FactId } | undefined;
  readonly recoverAdjustment: (state: ClassroomState, parentId: FactId) => ClassroomState;
  readonly applyClassroomPlan: (state: ClassroomState, steps: unknown, derivationId: DerivationId) => ClassroomState;
  readonly seedClassroom: (start: unknown, sessionId: FactId, plan: unknown) => ClassroomState;
  readonly transitionClassroom: (state: ClassroomState, op: ClassroomOp, turnId: FactId) => ClassroomState;
  readonly classroomPrompt: (mode: 'start' | 'advance' | 'adjust', state: ClassroomState, note?: string) => string;
  readonly isCrisisTopic: (topic: string) => boolean;
  readonly teachingRead: (tx: ReadTransaction) => Pick<ReadContext, 'fact'>;
  readonly grantChecker: (tx: ReadTransaction) => (turn: TurnData) => Promise<boolean>;
  readonly checkTurnAuthority: (tx: ReadTransaction, turnId: FactId, turn: TurnData, manifest: unknown, check: CheckT) => Promise<'authorized' | 'unconfirmed' | 'withdrawn'>;
  readonly extractPlanSteps: (value: unknown) => unknown;
  readonly verifyOriginObject: (tx: ReadTransaction, origin: TurnData, check: CheckT) => Promise<boolean>;
  readonly readClassroomSession: (tx: ReadTransaction, session: FactId, check: CheckT) => Promise<unknown>;
  readonly classroomMountEvidence: (tx: ReadTransaction, session: FactId, turnId: FactId, check: CheckT) => Promise<readonly unknown[]>;
  readonly instantiateStudyMethod: (tx: ReadTransaction, templateId: string, version: number, sessionKey: string) => Promise<unknown>;
  readonly prepareStartTurn: (tx: ReadTransaction, start: { currentObject?: { id: string; rev: number; kind: string } }, route: { accountRevision?: string } | undefined, sessionId: FactId, prompt: string) => Promise<TurnData>;
  readonly checkSameCompanionRoute: (origin: TurnData) => Promise<boolean>;
  readonly readScope: <T>(readOnly: boolean, fn: (tx: ReadTransaction, check: CheckT) => Promise<T>) => Promise<T>;
  readonly checkForTx: (tx: ReadTransaction) => CheckT;
  readonly bindClassroomPrep: (base: ReadContext, prepare: () => Promise<unknown>) => ReadContext;
  readonly executeClassroomCommand: (
    bindCommandRead: NonNullable<CommandRuntimeOptions['bindCommandRead']>,
    req: { purpose: string; id: CommandId; type: string; input: Json },
  ) => Promise<unknown>;
};

export async function assertClassroomActionHost<
  ClassroomState extends { status: string; pending?: { kind: 'start' | 'adjust'; turnId: FactId } },
  TurnData extends { classroom?: unknown },
>(
  tx: ReadTransaction,
  session: string,
  turn: string,
  deps: {
    readonly classroomType: string;
    readonly teachingRead: (tx: ReadTransaction) => Pick<ReadContext, 'fact'>;
    readonly parseTurn: (v: unknown) => TurnData;
    readonly parseClassroomFact: (v: unknown) => ClassroomState;
    readonly activeStep: (state: ClassroomState) => { turnId?: FactId } | undefined;
    readonly makeError: (status: number, message: string) => Error;
  },
) {
  const origin = deps.parseTurn((await deps.teachingRead(tx).fact(factId(session), { mode: 'following' })).value);
  if (!origin.classroom) return;
  const fact = await deps.teachingRead(tx).fact(factId(stableId('classroom', session)), { mode: 'following' });
  if (fact.type !== deps.classroomType) throw deps.makeError(404, '这次课堂不可读。');
  const state = deps.parseClassroomFact(fact.value);
  const active = deps.activeStep(state)?.turnId ?? (state.pending?.kind === 'start' ? state.pending.turnId : undefined);
  if (state.status !== 'active' || active !== turn) {
    throw deps.makeError(409, '此课堂步骤已停止接收新操作。');
  }
}

export function createClassroomStudioHost<
  ClassroomState extends {
    topic: string;
    minutes: number;
    sessionId: FactId;
    status: string;
    steps: readonly { id: string; title: string; turnId?: FactId }[];
    plans: readonly { turnId: FactId; derivationId: DerivationId }[];
    pending?: { kind: 'start' | 'adjust'; turnId: FactId };
    studyMethodPlan?: unknown;
    lastTurnId: FactId;
  },
  ClassroomOp extends string,
  TurnData extends {
    sessionId: FactId;
    parentId: FactId | null;
    classroom?: { mode: string };
    currentObject?: { id: string; rev: number; kind: string; basisDigest?: string };
    workspaceRevision?: string;
    providerId?: string;
    protocol?: string;
    baseUrl: string;
    model: string;
  },
  CheckT,
>(ports: ClassroomStudioPorts<ClassroomState, ClassroomOp, TurnData, CheckT>) {
  const unavailable = () => ports.makeError(404, '这次课堂不可读。');
  const conflict = (msg: string) => ports.makeError(409, msg);
  const classroomId = (session: string) => factId(stableId('classroom', session));
  const readTurn = async (tx: ReadTransaction, id: FactId) =>
    ports.parseTurn((await ports.teachingRead(tx).fact(id, { mode: 'following' })).value);

  async function authorizedReply(tx: ReadTransaction, id: FactId, check: CheckT, pinned?: DerivationId) {
    const [state, row] = await Promise.all([
      readSlotStatus(tx, ports.slotType, id),
      readEffectiveDerivation(tx, { slotType: ports.slotType, slotKey: id, ...(pinned ? { id: pinned } : { requireCurrent: true }) }),
    ]);
    if (!row?.value) {
      return { status: state && (state.lastError || state.lastId) ? ('failed' as const) : ('pending' as const) };
    }
    const authority = await ports.checkTurnAuthority(tx, id, await readTurn(tx, id), row.manifest, check);
    if (authority === 'unconfirmed') throw ports.makeError(503, '暂时无法核对课堂依据。');
    if (authority !== 'authorized') throw unavailable();
    return {
      status: 'ready' as const,
      steps: ports.extractPlanSteps(row.value),
      derivationId: derivationId(row.id),
      carePause: Boolean((row.value as { carePause?: unknown }).carePause),
    };
  }

  async function rawClassroom(tx: ReadTransaction, id: FactId) {
    const fact = await ports.teachingRead(tx).fact(id, { mode: 'following' });
    if (fact.type !== ports.classroomType) throw unavailable();
    return { ...fact, value: ports.parseClassroomFact(fact.value) };
  }

  async function sessionCarePause(tx: ReadTransaction, sessionId: FactId) {
    const { rows: [row] } = await tx.query<{ any: boolean; start: boolean }>(
      `SELECT COALESCE(BOOL_OR(COALESCE(d.value ? 'carePause', FALSE)), FALSE) AS any,
         COALESCE(BOOL_OR(f.id=$3 AND COALESCE(d.value ? 'carePause', FALSE)), FALSE) AS start
       FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       JOIN slot_state s ON (s.learner_id,s.slot_type,s.slot_key)=(f.learner_id,$2,f.id)
       JOIN derivations d ON (d.learner_id,d.id)=(s.learner_id,s.current_id)
       WHERE f.learner_id=$1 AND f.type='activity.studyTurn' AND f.retracted_rev IS NULL
         AND r.data->>'sessionId'=$3 AND NOT d.is_shadow AND d.lifecycle='effective' AND d.invalidated_tick IS NULL`,
      [tx.learner, ports.slotType, sessionId],
    );
    return { any: Boolean(row?.any), start: Boolean(row?.start) };
  }

  async function assertClassroomAction(tx: ReadTransaction, session: string, turn: string) {
    if (!(await readTurn(tx, factId(session))).classroom) return;
    const { value: state } = await rawClassroom(tx, classroomId(session));
    const active = ports.activeStep(state)?.turnId ?? (state.pending?.kind === 'start' ? state.pending.turnId : undefined);
    if (state.status !== 'active' || active !== turn) throw conflict('此课堂步骤已停止接收新操作。');
  }

  async function readClassroom(tx: ReadTransaction, id: FactId, check: CheckT) {
    const fact = await rawClassroom(tx, id);
    let state = fact.value;
    const origin = await readTurn(tx, state.sessionId);
    if (!origin.classroom || !(await ports.grantChecker(tx)(origin))) throw unavailable();
    for (const plan of state.plans) {
      if ((await authorizedReply(tx, plan.turnId, check, plan.derivationId)).status !== 'ready') throw unavailable();
    }
    if (!state.plans.length && origin.currentObject && origin.workspaceRevision && origin.providerId && origin.protocol) {
      try {
        if (!(await ports.verifyOriginObject(tx, origin, check))) throw unavailable();
      } catch (error) {
        if (ports.isNotionUnconfirmed(error)) throw ports.makeError(503, '暂时无法核对课堂依据。');
        if (isFactUnavailable(error)) throw unavailable();
        throw error;
      }
    }
    const request = state.pending;
    const pending = request && (await authorizedReply(tx, request.turnId, check));
    const adjustmentFailed = request?.kind === 'adjust' && pending?.status === 'failed';
    const pendingCrisis = pending?.status === 'ready' && pending.carePause;
    if ((adjustmentFailed || pendingCrisis) && request?.kind === 'adjust') {
      const rejected = await readTurn(tx, request.turnId);
      if (rejected.sessionId !== state.sessionId || rejected.classroom?.mode !== 'adjust' || !rejected.parentId) throw unavailable();
      state = ports.recoverAdjustment(state, rejected.parentId);
    } else if (pendingCrisis && request?.kind === 'start') {
      const { pending: _dropped, ...rest } = state;
      state = rest as ClassroomState;
    } else if (pending?.status === 'ready') {
      if (!pending.steps) throw unavailable();
      state = ports.applyClassroomPlan(state, pending.steps, pending.derivationId);
    }
    const sessionCrisis = await sessionCarePause(tx, state.sessionId);
    const topicCrisis = ports.isCrisisTopic(state.topic);
    if (topicCrisis || sessionCrisis.start || (pendingCrisis && request?.kind === 'start')) {
      state = { ...state, topic: '安全支持对话' };
    }
    const active = ports.activeStep(state);
    const step = active?.turnId && (await authorizedReply(tx, active.turnId, check));
    const carePause = Boolean(pendingCrisis || (step?.status === 'ready' && step.carePause) || sessionCrisis.any || topicCrisis);
    const generation = pendingCrisis && request?.kind === 'start'
      ? ('ready' as const)
      : adjustmentFailed || pendingCrisis || pending?.status === 'ready'
        ? step?.status
        : pending?.status ?? step?.status;
    return { fact, state, origin, generation, adjustmentFailed, carePause };
  }

  const handleErrors = <T>(run: () => Promise<T>) =>
    run().catch(error => {
      if (isFactUnavailable(error)) throw unavailable();
      if (ports.isClassroomConflict(error)) throw conflict(error.message);
      throw mapKernelError(error, { duplicate_command: () => conflict('课堂请求标识已用于不同操作。') });
    });

  const exec = (bindCommandRead: NonNullable<CommandRuntimeOptions['bindCommandRead']>, requestId: string, body: Json) =>
    handleErrors(() =>
      ports.executeClassroomCommand(bindCommandRead, {
        purpose: ports.purpose,
        id: commandId(stableId('classroom-command', requestId)),
        type: ports.classroomCommand,
        input: body,
      }),
    );

  const view = async (tx: ReadTransaction, id: FactId, check: CheckT) => {
    const { fact, state, generation, adjustmentFailed, carePause } = await readClassroom(tx, id, check);
    const { topic, minutes, sessionId, status, steps } = state;
    return {
      id,
      rev: fact.ref.rev,
      topic,
      minutes,
      sessionId,
      status,
      steps,
      activeStepId: ports.activeStep(state)?.id ?? null,
      ...(state.studyMethodPlan === undefined ? {} : { studyMethodPlan: state.studyMethodPlan }),
      ...(generation ? { generation } : {}),
      ...(adjustmentFailed ? { adjustmentFailed: true as const } : {}),
      ...(carePause ? { carePause: true as const } : {}),
    };
  };

  const readView = (id: FactId, readOnly = false) => handleErrors(() => ports.readScope(readOnly, (tx, check) => view(tx, id, check)));

  return {
    assertClassroomAction,
    open: () => ({
      get: (id: FactId) => readView(id, true),
      listActive: () =>
        ports.readScope(true, async (tx, check) => {
          const items = [];
          let unconfirmed = false;
          const ids = await listFactIds(tx, { types: [ports.classroomType], jsonField: ['status', 'active'], order: 'changed_desc' });
          for (const id of ids) {
            try {
              const { fact, state, generation, carePause } = await readClassroom(tx, id, check);
              const step = ports.activeStep(state);
              if (state.status === 'active' && generation === 'ready' && step && !carePause) {
                items.push({ id, rev: fact.ref.rev, topic: state.topic, activeStepTitle: step.title });
              }
            } catch (error) {
              if (isFactUnavailable(error) || ports.isRequestErrorStatus(error, 404)) continue;
              if (ports.isRequestErrorStatus(error, 503)) {
                unconfirmed = true;
                continue;
              }
              throw error;
            }
          }
          return { items, ...(!items.length && unconfirmed ? { retryable: true as const } : {}) };
        }),
      print: (id: FactId) =>
        handleErrors(() =>
          ports.readScope(true, async (tx, check) => {
            const classroom = await view(tx, id, check);
            return { classroom, session: await ports.readClassroomSession(tx, classroom.sessionId, check) };
          }),
        ),
      start: async (raw: Record<string, unknown>) => {
        const requestId = ports.parseClientRequest(raw.requestId);
        const start = ports.parseInput(() => ports.parseStart(raw));
        const sessionId = factId(stableId('classroom-session', requestId));
        const id = classroomId(sessionId);
        const route = ports.parseInput(() => ports.parseRoute(raw.route));
        await exec(
          (tx, _req, base) =>
            ports.bindClassroomPrep(base, async () => {
              const plan = start.studyMethodTemplateId === undefined
                ? undefined
                : await ports.instantiateStudyMethod(tx, start.studyMethodTemplateId, start.studyMethodTemplateVersion!, `classroom-${sessionId}`);
              if (start.studyMethodTemplateId !== undefined && !plan) {
                throw ports.makeError(404, '所选学法模板版本不可用。');
              }
              const state = ports.seedClassroom(start, sessionId, plan);
              const turnData = await ports.prepareStartTurn(tx, start, route, sessionId, ports.classroomPrompt('start', state));
              return { state, turn: { id: sessionId, data: turnData } };
            }),
          requestId,
          { id, start, route: route ?? null } as Json,
        );
        return readView(id);
      },
      mutate: async (id: FactId, op: ClassroomOp, raw: Record<string, unknown>) => {
        const requestId = ports.parseClientRequest(raw.requestId);
        const mutation = ports.parseInput(() => ports.parseMutation(raw, op));
        const turnId = factId(stableId('classroom-turn', id, requestId));
        const prepare = async (tx: ReadTransaction, check: CheckT) => {
          const { fact, state, origin, generation } = await readClassroom(tx, id, check);
          if (fact.ref.rev !== mutation.expectedRev) throw conflict('课堂已更新，请刷新。');
          if (generation === 'pending') throw conflict('请先等当前课堂回合完成。');
          const next = ports.transitionClassroom(state, op, turnId);
          const active = ports.activeStep(state);
          const mode = op === 'adjust' ? 'adjust' : ports.activeStep(next)?.turnId === turnId ? 'advance' : undefined;
          if (!mode) return { state: next, expectedRev: mutation.expectedRev };
          const evidence = mode === 'adjust' && active?.turnId ? await ports.classroomMountEvidence(tx, state.sessionId, active.turnId, check) : [];
          const noteOnly = mode === 'adjust' && !evidence.length;
          if (noteOnly && !mutation.note) throw conflict('请说明希望调整的内容，或先完成课堂作品。');
          if (!(await ports.checkSameCompanionRoute(origin))) throw conflict('课堂绑定的模型已变更。');
          return {
            state: next,
            expectedRev: mutation.expectedRev,
            turn: {
              id: turnId,
              data: ports.parseTurn({
                ...origin,
                parentId: state.lastTurnId,
                answer: ports.classroomPrompt(mode, mode === 'adjust' ? state : next, mutation.note),
                classroom: { mode, evidence, ...(noteOnly ? { noteOnly } : {}), ...(mode === 'adjust' ? { evidenceTurn: active?.turnId } : {}) },
              }),
            },
          };
        };
        try {
          await ports.readScope(false, prepare);
        } catch (error) {
          if (!(ports.isRequestErrorStatus(error, -1) || ports.isClassroomConflict(error) || isFactUnavailable(error))) throw error;
        }
        await exec(
          (tx, _req, base) => ports.bindClassroomPrep(base, () => prepare(tx, ports.checkForTx(tx))),
          requestId,
          { id, op, ...mutation } as Json,
        );
        return readView(id);
      },
    }),
  };
}
