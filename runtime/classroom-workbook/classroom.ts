import { readClassroomCarePause } from '../host-core/studio-reads.ts';
import { evaluateCrisisSupport } from '../../executors/teaching/crisis-support.ts';
import {
  commandId, derivationId, factId, isFactUnavailable, listFactIds, mapKernelError, parseManifest,
  readEffectiveDerivation, readSlotStatus, revalidateManifest, stableId,
  type CommandHooks, type CommandRuntimeOptions, type Db, type DbTransaction, type DerivationId,
  type FactId, type Json, type ReadTransaction,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { bindClassroomPreparation } from '../../modules/activity/classroom-command-read.ts';
import {
  activeClassroomStep, ClassroomConflict, classroomCommand, classroomFact, classroomMutation,
  classroomPlan, classroomPrompt, classroomRoute, classroomStart, classroomType,
  recoverClassroomAdjustment, seedClassroom, transitionClassroom,
  type Classroom, type ClassroomOperation,
} from '../../modules/activity/classroom.ts';
import { studyTurn } from '../../modules/activity/values.ts';
import type { OpenedCurrentLearningObject } from '../../modules/companion/current-learning-object.ts';
import { requireService } from '../host-core/context.ts';
import { clientRequest, RequestError } from '../host-core/endpoint-kit.ts';
import { routeMatchesInput, sameRoute, workspaceGrantChecker, workspaceRouteRevision } from '../host-core/harness.ts';
import { modelRecipientId, parseRequest, purpose, slotType, studioHost, studioLearner, teachingRead } from '../host-core/identity.ts';
import { teachingTurnAllowed } from '../host-core/reading.ts';
import { freezeProviderAccount, loadSettings, providerAccount } from '../host-core/settings.ts';
import { instantiateStudyMethodForClassroom, studyMethodTemplateOwnerId } from '../host-core/study-method.ts';
import { isExternalSourceUnconfirmed, type ExternalSourceCheck } from '../../kernel/src/host-api.ts';
import { externalSourceRecipient } from '../host-core/endpoint-kit.ts';
import { externalSourceReadScope, externalSourceSendBasis, savedExternalSourceWitnesses } from '../host-core/external-source-host.ts';
import { teachingResultAuthority } from '../knowledge/source-read.ts';
import { classroomMountEvidence } from './presentation-store.ts';

export { factId };

const unavailable = () => new RequestError(404, '这次课堂不可读。');
const conflict = (msg: string) => new RequestError(409, msg);
const classroomId = (session: string) => factId(stableId('classroom', session));

async function readTurn(tx: ReadTransaction, id: FactId) {
  return studyTurn((await teachingRead(tx).fact(id, { mode: 'following' })).value);
}

async function rawClassroom(tx: ReadTransaction, id: FactId) {
  const fact = await teachingRead(tx).fact(id, { mode: 'following' });
  if (fact.type !== classroomType) throw unavailable();
  return { ...fact, value: classroomFact(fact.value) };
}

export async function assertClassroomAction(tx: ReadTransaction, session: string, turn: string) {
  const origin = await readTurn(tx, factId(session));
  if (!origin.classroom) return;
  const { value: state } = await rawClassroom(tx, classroomId(session));
  const active = activeClassroomStep(state)?.turnId ?? (state.pending?.kind === 'start' ? state.pending.turnId : undefined);
  if (state.status !== 'active' || state.pending?.kind === 'adjust' || active !== turn) {
    throw conflict('此课堂步骤已停止接收新操作。');
  }
}

export function openClassrooms(db: Db, activity: LoadedModule, hooks: CommandHooks) {
  const host = studioHost(db);
  const readScope = <T>(readOnly: boolean, fn: (tx: ReadTransaction, check: ExternalSourceCheck) => Promise<T>) =>
    externalSourceReadScope(db, studioLearner, { readOnly }).read(fn);
  const checkForTx = (tx: ReadTransaction) => externalSourceReadScope(db, studioLearner).check(tx);

  async function checkTurnAuthority(
    tx: ReadTransaction,
    turnId: FactId,
    turn: ReturnType<typeof studyTurn>,
    manifest: unknown,
    check: ExternalSourceCheck,
    archived = false,
  ): Promise<'authorized' | 'unconfirmed' | 'withdrawn'> {
    if (!archived) return (await teachingResultAuthority(tx, turnId, turn, manifest, workspaceGrantChecker(tx), check)).state;
    try {
      const parsed = parseManifest(manifest);
      if (parsed.purpose !== purpose || (await revalidateManifest(tx, parsed)).kind !== 'valid' || !(await teachingTurnAllowed(tx, turn, async () => true))) {
        return 'withdrawn';
      }
      await externalSourceSendBasis(
        tx,
        await savedExternalSourceWitnesses(tx, parsed.inputs),
        externalSourceRecipient(turn.providerId && turn.protocol && turn.workspaceRevision ? modelRecipientId(turn, turn.workspaceRevision) : undefined),
        check,
      );
      return 'authorized';
    } catch (error) {
      return isExternalSourceUnconfirmed(error) ? 'unconfirmed' : 'withdrawn';
    }
  }

  async function authorizedReply(tx: ReadTransaction, id: FactId, check: ExternalSourceCheck, pinned?: DerivationId, archived = false) {
    const [state, row] = await Promise.all([
      readSlotStatus(tx, slotType, id),
      readEffectiveDerivation(tx, { slotType, slotKey: id, ...(pinned ? { id: pinned } : { requireCurrent: true }) }),
    ]);
    if (!row?.value) {
      return { status: state && (state.lastError || state.lastId) ? ('failed' as const) : ('pending' as const) };
    }
    const authority = await checkTurnAuthority(tx, id, await readTurn(tx, id), row.manifest, check, archived);
    if (authority === 'unconfirmed') throw new RequestError(503, '暂时无法核对课堂依据。');
    if (authority !== 'authorized') throw unavailable();
    const val = row.value as { classroomPlan?: Parameters<typeof classroomPlan>[1]; carePause?: unknown };
    return {
      status: 'ready' as const,
      steps: val.classroomPlan,
      derivationId: derivationId(row.id),
      carePause: Boolean(val.carePause),
    };
  }

  async function sessionCarePause(tx: ReadTransaction, sessionId: FactId) {
    const { rows: [row] } = await readClassroomCarePause(tx, slotType, sessionId);
    return { any: Boolean(row?.any), start: Boolean(row?.start) };
  }

  async function readCurrentLearningObj(tx: ReadTransaction, target: { readonly id: string; readonly rev: number; readonly kind: string; readonly basisDigest?: string }, recipient: ReturnType<typeof externalSourceRecipient>) {
    return (await requireService(undefined, 'readCurrentLearningObject')(tx, target, recipient)) as OpenedCurrentLearningObject | undefined;
  }

  async function readClassroom(tx: ReadTransaction, id: FactId, check: ExternalSourceCheck) {
    const fact = await rawClassroom(tx, id);
    let state: Classroom = fact.value;
    const archived = state.status === 'archived';
    const origin = await readTurn(tx, state.sessionId);
    if (!origin.classroom || (!archived && !(await workspaceGrantChecker(tx)(origin)))) throw unavailable();
    for (const plan of state.plans) {
      if ((await authorizedReply(tx, plan.turnId, check, plan.derivationId, archived)).status !== 'ready') throw unavailable();
    }
    if (!state.plans.length && origin.currentObject && origin.workspaceRevision && origin.providerId && origin.protocol) {
      try {
        const recipient = externalSourceRecipient(modelRecipientId(origin, origin.workspaceRevision));
        const opened = await readCurrentLearningObj(tx, origin.currentObject, recipient);
        if (!opened || opened.basisDigest !== origin.currentObject.basisDigest) throw unavailable();
        await externalSourceSendBasis(tx, opened.basis, recipient, check);
      } catch (error) {
        if (isExternalSourceUnconfirmed(error)) throw new RequestError(503, '暂时无法核对课堂依据。');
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
      state = recoverClassroomAdjustment(state, rejected.parentId);
    } else if (pendingCrisis && request?.kind === 'start') {
      const { pending: _dropped, ...rest } = state;
      state = rest;
    } else if (pending?.status === 'ready') {
      if (!pending.steps) throw unavailable();
      state = classroomPlan(state, pending.steps, pending.derivationId);
    }
    const sessionCrisis = await sessionCarePause(tx, state.sessionId);
    const topicCrisis = evaluateCrisisSupport(state.topic) !== undefined;
    if (topicCrisis || sessionCrisis.start || (pendingCrisis && request?.kind === 'start')) {
      state = { ...state, topic: '安全支持对话' };
    }
    const active = activeClassroomStep(state);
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
      if (error instanceof ClassroomConflict) throw conflict(error.message);
      throw mapKernelError(error, { duplicate_command: () => conflict('课堂请求标识已用于不同操作。') });
    });

  const exec = (bindCommandRead: NonNullable<CommandRuntimeOptions['bindCommandRead']>, requestId: string, body: Json) =>
    handleErrors(() =>
      host.boundHandler([activity], hooks, undefined, { bindCommandRead })({
        purpose,
        id: commandId(stableId('classroom-command', requestId)),
        type: classroomCommand,
        input: body,
      }),
    );

  const view = async (tx: ReadTransaction, id: FactId, check: ExternalSourceCheck) => {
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
      activeStepId: activeClassroomStep(state)?.id ?? null,
      ...(state.studyMethodPlan === undefined ? {} : { studyMethodPlan: state.studyMethodPlan }),
      ...(generation ? { generation } : {}),
      ...(adjustmentFailed ? { adjustmentFailed: true as const } : {}),
      ...(carePause ? { carePause: true as const } : {}),
    };
  };

  const readView = (id: FactId, readOnly = false) => handleErrors(() => readScope(readOnly, (tx, check) => view(tx, id, check)));

  async function printInSnapshot(tx: ReadTransaction, id: FactId, check: ExternalSourceCheck) {
    const classroom = await view(tx, id, check);
    const readClassroomSession = requireService(undefined, 'readClassroomSession');
    return { classroom, session: await readClassroomSession(tx, classroom.sessionId, check) };
  }

  async function prepareStartTurn(
    tx: DbTransaction,
    start: ReturnType<typeof classroomStart>,
    route: ReturnType<typeof classroomRoute>,
    sessionId: FactId,
    prompt: string,
  ) {
    const settings = start.currentObject ? await loadSettings('companion') : (await freezeProviderAccount(tx, 'companion')).settings;
    const account = providerAccount(settings);
    if (!routeMatchesInput(route, settings) || (route?.accountRevision !== undefined && route.accountRevision !== account?.accountRevision)) {
      throw new RequestError(409, '模型配置已变更，请重新确认。');
    }
    const workspaceRevision = start.currentObject || (account && route?.accountRevision === account.accountRevision)
      ? await workspaceRouteRevision(settings)
      : undefined;
    const recipient = workspaceRevision ? modelRecipientId(settings, workspaceRevision) : undefined;
    if (start.currentObject && (!recipient || !account || route?.accountRevision !== account.accountRevision)) {
      throw new RequestError(403, '请确认模型账户与工作区教学授权。');
    }
    const source = start.currentObject && recipient
      ? await readCurrentLearningObj(tx, start.currentObject, externalSourceRecipient(recipient))
      : undefined;
    if (start.currentObject && !source) throw unavailable();
    return studyTurn({
      caseId: 'companion', sessionId, parentId: null, answer: prompt, classroom: { mode: 'start', evidence: [] }, agentVersion: 1,
      ...(workspaceRevision ? { workspaceRevision, memoryVersion: 1 } : {}),
      ...(source && start.currentObject ? { currentObject: { ...start.currentObject, basisDigest: source.basisDigest } } : {}),
      ...(account?.accountRevision ? { accountRevision: account.accountRevision, accountConfirmation: 1 } : {}),
      providerId: settings.activeProviderId, protocol: settings.protocol, model: settings.model,
      baseUrl: settings.baseUrl, reasoningEffort: settings.reasoningEffort,
    });
  }

  return {
    get: (id: FactId) => readView(id, true),
    listActive: () =>
      readScope(true, async (tx, check) => {
        const items = [];
        let unconfirmed = false;
        const ids = await listFactIds(tx, { types: [classroomType], jsonField: ['status', 'active'], order: 'changed_desc' });
        for (const id of ids) {
          try {
            const { fact, state, generation, carePause } = await readClassroom(tx, id, check);
            const step = activeClassroomStep(state);
            if (state.status === 'active' && generation === 'ready' && step && !carePause) {
              items.push({ id, rev: fact.ref.rev, topic: state.topic, activeStepTitle: step.title });
            }
          } catch (error) {
            if (isFactUnavailable(error) || (error instanceof RequestError && error.status === 404)) continue;
            if (error instanceof RequestError && error.status === 503) {
              unconfirmed = true;
              continue;
            }
            throw error;
          }
        }
        return { items, ...(!items.length && unconfirmed ? { retryable: true as const } : {}) };
      }),
    list: (options?: { readonly status?: string | null; readonly limit?: number }) =>
      readScope(true, async (tx, check) => {
        const requestedStatus = options?.status?.trim().toLowerCase();
        const validStatus =
          requestedStatus === 'active' || requestedStatus === 'finished' || requestedStatus === 'archived'
            ? requestedStatus
            : undefined;
        const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 20)));
        const ids = await listFactIds(tx, {
          types: [classroomType],
          ...(validStatus ? { jsonField: ['status', validStatus] as const } : {}),
          order: 'changed_desc',
          limit: Math.min(200, limit * 2),
        });
        const items = [];
        let unconfirmed = false;
        for (const id of ids) {
          if (items.length >= limit) break;
          try {
            const { fact, state, generation } = await readClassroom(tx, id, check);
            const step = activeClassroomStep(state);
            const completedSteps = state.steps.filter(s => s.status === 'presented' || s.status === 'skipped').length;
            items.push({
              id,
              rev: fact.ref.rev,
              topic: state.topic,
              status: state.status,
              minutes: state.minutes,
              activeStepTitle: step?.title ?? null,
              stepCount: state.steps.length,
              completedSteps,
              ...(generation ? { generation } : {}),
            });
          } catch (error) {
            if (isFactUnavailable(error) || (error instanceof RequestError && error.status === 404)) continue;
            if (error instanceof RequestError && error.status === 503) {
              unconfirmed = true;
              continue;
            }
            throw error;
          }
        }
        return { items, ...(!items.length && unconfirmed ? { retryable: true as const } : {}) };
      }),
    printInSnapshot,
    print: (id: FactId) => handleErrors(() => readScope(true, (tx, check) => printInSnapshot(tx, id, check))),
    start: async (raw: Record<string, unknown>) => {
      const requestId = clientRequest(raw.requestId);
      const start = parseRequest(() => classroomStart(raw), '课堂输入无效。');
      const sessionId = factId(stableId('classroom-session', requestId));
      const id = classroomId(sessionId);
      const route = parseRequest(() => classroomRoute(raw.route), '课堂输入无效。');
      await exec(
        (tx, _req, base) =>
          bindClassroomPreparation(base, async () => {
            const plan = start.studyMethodTemplateId === undefined
              ? undefined
              : await instantiateStudyMethodForClassroom(tx, studyMethodTemplateOwnerId, start.studyMethodTemplateId, start.studyMethodTemplateVersion!, `classroom-${sessionId}`, new Date().toISOString());
            if (start.studyMethodTemplateId !== undefined && !plan) {
              throw new RequestError(404, '所选学法模板版本不可用。');
            }
            const state = seedClassroom(start, sessionId, plan);
            const turnData = await prepareStartTurn(tx, start, route, sessionId, classroomPrompt('start', state));
            return { state, turn: { id: sessionId, data: turnData } };
          }),
        requestId,
        { id, start, route: route ?? null } as Json,
      );
      return readView(id);
    },
    mutate: async (id: FactId, op: ClassroomOperation, raw: Record<string, unknown>) => {
      const requestId = clientRequest(raw.requestId);
      const mutation = parseRequest(() => classroomMutation(raw, op), '课堂输入无效。');
      const turnId = factId(stableId('classroom-turn', id, requestId));
      const prepare = async (tx: ReadTransaction, check: ExternalSourceCheck) => {
        const { fact, state, origin, generation } = await readClassroom(tx, id, check);
        if (fact.ref.rev !== mutation.expectedRev) throw conflict('课堂已更新，请刷新。');
        if (generation === 'pending') throw conflict('请先等当前课堂回合完成。');
        const next = transitionClassroom(state, op, turnId);
        const active = activeClassroomStep(state);
        const mode = op === 'adjust' ? 'adjust' : activeClassroomStep(next)?.turnId === turnId ? 'advance' : undefined;
        if (!mode) return { state: next, expectedRev: mutation.expectedRev };
        const evidence = mode === 'adjust' && active?.turnId ? await classroomMountEvidence(tx, state.sessionId, active.turnId, check) : [];
        const noteOnly = mode === 'adjust' && !evidence.length;
        if (noteOnly && !mutation.note) throw conflict('请说明希望调整的内容，或先完成课堂作品。');
        if (!(await sameRoute(origin, await loadSettings('companion')))) throw conflict('课堂绑定的模型已变更。');
        return {
          state: next,
          expectedRev: mutation.expectedRev,
          turn: {
            id: turnId,
            data: studyTurn({
              ...origin,
              ...(origin.workspaceRevision ? { memoryVersion: 1 } : {}),
              parentId: state.lastTurnId,
              answer: classroomPrompt(mode, mode === 'adjust' ? state : next, mutation.note),
              classroom: { mode, evidence, ...(noteOnly ? { noteOnly } : {}), ...(mode === 'adjust' ? { evidenceTurn: active?.turnId } : {}) },
            }),
          },
        };
      };
      try {
        await readScope(false, prepare);
      } catch (error) {
        if (!(error instanceof RequestError || error instanceof ClassroomConflict || isFactUnavailable(error))) throw error;
      }
      await exec(
        (tx, _req, base) => bindClassroomPreparation(base, () => prepare(tx, checkForTx(tx))),
        requestId,
        { id, op, ...mutation } as Json,
      );
      return readView(id);
    },
  };
}
