import { readCuriosity } from '../knowledge/curiosity.ts';
import { rememberRevisionBurst } from '../core/dialogue-pacing.ts';
import { evaluateCrisisSupport } from '@mangekyo/teaching/crisis-support';
import * as k from '@mangekyo/kernel/host-api';
import { bindClassroomRead, type AuthorizedClassroomSnapshot } from '@mangekyo/module-activity/views/classroom-command-read';
import * as ho from '@mangekyo/module-activity/views/classroom-handout';
import * as cls from '@mangekyo/module-activity/views/classroom-values';
import * as clsView from '@mangekyo/module-activity/views/classroom';
import { helpExposureRequest } from '@mangekyo/module-activity/views/help-exposure-values';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { tryOr } from '@mangekyo/module-activity/views/validation';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { readCurrentLearningObject } from '../knowledge/current-learning-object.ts';
import * as hc from '../core/index.ts';
import { readClassroomCarePause } from '@mangekyo/module-activity/views/classroom-care-pause';
import { readSessionHistory } from '../knowledge/session-history.ts';
import { teachingResultAuthority } from '../knowledge/source-read.ts';
import type { openTextbook } from '../knowledge/textbook.ts';
import { classroomMountEvidence, turnArtifacts } from './presentation-store.ts';
import { hasUnansweredClassroomQuestion } from './sealed-practice.ts';
import { asRecord, externalScope, manifestValid } from './shared.ts';

export const factId = k.factId;
type StudyTurnData = ReturnType<typeof studyTurn>;
const unavailable = () => new hc.RequestError(404, '这次课堂不可读。');
const conflict = (msg: string) => new hc.RequestError(409, msg);
const classroomId = (session: string) => k.factId(k.stableId('classroom', session));

const ensureHandout = (state: cls.Classroom) =>
  state.handout ?? ho.buildFallbackHandout(state.topic, state.steps.map(step => step.title), state.studyMethodPlan);
const readTurn = async (tx: k.ReadTransaction, id: k.FactId) =>
  studyTurn((await hc.teachingRead(tx).fact(id, { mode: 'following' })).value);
const tryHandout = (blocks?: readonly unknown[]) =>
  blocks?.length ? tryOr(() => ho.buildHandoutFromDrafts(blocks, { presentFirst: true })) : undefined;
const startTurnData = (
  sessionId: k.FactId, state: cls.Classroom,
  s: { activeProviderId: string; protocol: string; model: string; baseUrl: string; reasoningEffort: string },
  extra: Record<string, unknown> = {},
  mode: 'start' | 'prepared' = 'start',
) => studyTurn({
  caseId: 'companion', sessionId, parentId: null, answer: clsView.classroomPrompt('start', state),
  classroom: { mode, evidence: [] }, agentVersion: 1, ...extra,
  providerId: s.activeProviderId, protocol: s.protocol, model: s.model, baseUrl: s.baseUrl, reasoningEffort: s.reasoningEffort,
});

function patchedBlockIds(
  before: ho.HandoutDocument | undefined,
  operations: readonly unknown[],
  after: { readonly rev: number } | undefined,
): readonly string[] {
  if (!before || !after || after.rev === before.rev) return [];
  const knownIds = new Set(before.blocks.map(b => b.id));
  const presentedIds = new Set(
    before.blocks.filter(b => b.status === 'presented' || b.status === 'answered').map(b => b.id),
  );
  const changed: string[] = [];
  for (let i = 0; i < operations.length; i++) {
    const op = asRecord(operations[i]);
    if (op.op === 'insert') {
      const rawId = asRecord(op.block).id;
      const trimmed = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : undefined;
      const draftId = trimmed && /^[A-Za-z0-9_.-]{1,64}$/.test(trimmed) ? trimmed : undefined;
      const createdId = draftId && !knownIds.has(draftId) ? draftId : `blk-r${before.rev + 1}-${i + 1}`;
      knownIds.add(createdId);
      changed.push(createdId);
      continue;
    }
    const targetId = typeof op.targetBlockId === 'string' ? op.targetBlockId : '';
    if (!targetId) continue;
    if (op.op === 'present') {
      if (presentedIds.has(targetId)) continue;
      presentedIds.add(targetId);
    } else if (op.op === 'delete') {
      knownIds.delete(targetId);
    }
    changed.push(targetId);
  }
  return changed;
}

const classroomListSummary = (id: k.FactId, rev: k.Revision, state: cls.Classroom) => {
  const completedBlocks = state.handout
    ? state.handout.blocks.filter(b => b.status === 'presented' || b.status === 'answered').length : undefined;
  return {
    id, rev, sessionId: state.sessionId, topic: state.topic, minutes: state.minutes,
    stepCount: state.steps.length,
    completedSteps: state.steps.filter(s => s.status === 'presented' || s.status === 'skipped').length,
    ...(state.handout ? { handoutReady: true as const, blockCount: state.handout.blocks.length, completedBlocks } : {}),
    ...(state.handout?.preparedByJobId ? { preparedByJobId: state.handout.preparedByJobId } : {}),
  };
};

async function rawClassroom(tx: k.ReadTransaction, id: k.FactId) {
  const fact = await hc.teachingRead(tx).fact(id, { mode: 'following' });
  if (fact.type !== cls.classroomType) throw unavailable();
  return { ...fact, value: cls.classroomFact(fact.value) };
}

async function resolveClassroom(tx: k.ReadTransaction, id: k.FactId) {
  try {
    return await rawClassroom(tx, id);
  } catch (error) {
    if (!(k.isFactUnavailable(error) || (error instanceof hc.RequestError && error.status === 404))) throw error;
    const bySession = await rawClassroom(tx, classroomId(id));
    if (bySession.value.sessionId !== id) throw unavailable();
    return bySession;
  }
}

export async function assertClassroomAction(tx: k.ReadTransaction, session: string, turn: string) {
  if (!(await readTurn(tx, k.factId(session))).classroom) return;
  const { value: state } = await rawClassroom(tx, classroomId(session));
  const active = clsView.activeClassroomStep(state)?.turnId ?? (state.pending?.kind === 'start' ? state.pending.turnId : undefined);
  if (state.status !== 'active' || state.pending?.kind === 'adjust' || active !== turn) throw conflict('此课堂步骤已停止接收新操作。');
}

async function checkTurnAuthority(
  tx: k.ReadTransaction, turnId: k.FactId, turn: StudyTurnData, manifest: unknown, check: k.ExternalSourceCheck, archived = false,
) {
  if (!archived) return (await teachingResultAuthority(tx, turnId, turn, manifest, hc.workspaceGrantChecker(tx), check)).state;
  try {
    const parsed = k.parseManifest(manifest);
    if (
      parsed.purpose !== hc.purpose || !(await manifestValid(tx, parsed)) ||
      !(await hc.teachingTurnAllowed(tx, turn, async () => true))
    )
      return 'withdrawn' as const;
    const recipientId =
      turn.providerId && turn.protocol && turn.workspaceRevision ? hc.modelRecipientId(turn, turn.workspaceRevision) : undefined;
    const witnesses = await hc.savedExternalSourceWitnesses(tx, parsed.inputs);
    await hc.externalSourceSendBasis(tx, witnesses, hc.externalSourceRecipient(recipientId), check);
    return 'authorized' as const;
  } catch (error) {
    return k.isExternalSourceUnconfirmed(error) ? ('unconfirmed' as const) : ('withdrawn' as const);
  }
}

async function authorizedReply(
  tx: k.ReadTransaction, id: k.FactId, check: k.ExternalSourceCheck, pinned?: k.DerivationId, archived = false,
) {
  const [state, row] = await Promise.all([
    k.readSlotStatus(tx, hc.slotType, id),
    k.readEffectiveDerivation(tx, { slotType: hc.slotType, slotKey: id, ...(pinned ? { id: pinned } : { requireCurrent: true }) }),
  ]);
  if (!row?.value) return { status: state && (state.lastError || state.lastId) ? ('failed' as const) : ('pending' as const) };
  const authority = await checkTurnAuthority(tx, id, await readTurn(tx, id), row.manifest, check, archived);
  if (authority === 'unconfirmed') throw new hc.RequestError(503, '暂时无法核对课堂依据。');
  if (authority !== 'authorized') throw unavailable();
  const val = row.value as {
    classroomPlan?: Parameters<typeof clsView.classroomPlan>[1]; classroomHandout?: { blocks?: readonly unknown[] }; carePause?: unknown;
  };
  return {
    status: 'ready' as const, steps: val.classroomPlan, derivationId: k.derivationId(row.id),
    carePause: Boolean(val.carePause),
    handoutBlocks: Array.isArray(val.classroomHandout?.blocks) ? val.classroomHandout.blocks : undefined,
  };
}

async function authorizedOrigin(tx: k.ReadTransaction, state: cls.Classroom, check: k.ExternalSourceCheck) {
  const archived = state.status === 'archived';
  const origin = await readTurn(tx, state.sessionId);
  if (!origin.classroom || (!archived && !(await hc.workspaceGrantChecker(tx)(origin)))) throw unavailable();
  for (const plan of state.plans)
    if ((await authorizedReply(tx, plan.turnId, check, plan.derivationId, archived)).status !== 'ready') throw unavailable();
  if (state.plans.length || !origin.currentObject || !origin.workspaceRevision || !origin.providerId || !origin.protocol) return origin;
  try {
    const recipient = hc.externalSourceRecipient(hc.modelRecipientId(origin, origin.workspaceRevision));
    const opened = await readCurrentLearningObject(tx, origin.currentObject, recipient);
    if (!opened || opened.basisDigest !== origin.currentObject.basisDigest) throw unavailable();
    await hc.externalSourceSendBasis(tx, opened.basis, recipient, check);
    return origin;
  } catch (error) {
    if (k.isExternalSourceUnconfirmed(error)) throw new hc.RequestError(503, '暂时无法核对课堂依据。');
    if (k.isFactUnavailable(error)) throw unavailable();
    throw error;
  }
}

async function resolvePendingPlan(tx: k.ReadTransaction, state: cls.Classroom, check: k.ExternalSourceCheck) {
  const request = state.pending;
  if (!request) return { state };
  const reply = await authorizedReply(tx, request.turnId, check);
  const carePause = reply.status === 'ready' && reply.carePause;
  if (request.kind === 'adjust' && (reply.status === 'failed' || carePause)) {
    const rejected = await readTurn(tx, request.turnId);
    if (rejected.sessionId !== state.sessionId || rejected.classroom?.mode !== 'adjust' || !rejected.parentId) throw unavailable();
    return { state: clsView.recoverClassroomAdjustment(state, rejected.parentId), adjustmentFailed: reply.status === 'failed', carePause };
  }
  if (reply.status !== 'ready') return { state, generation: reply.status };
  if (carePause) {
    const { pending: _dropped, ...rest } = state;
    return { state: rest, carePause, startCrisis: true };
  }
  if (!reply.steps) throw unavailable();
  return { state: clsView.classroomPlan(state, reply.steps, reply.derivationId, tryHandout(reply.handoutBlocks)) };
}

async function readClassroom(tx: k.ReadTransaction, id: k.FactId, check: k.ExternalSourceCheck) {
  const fact = await resolveClassroom(tx, id);
  const origin = await authorizedOrigin(tx, fact.value, check);
  const plan = await resolvePendingPlan(tx, fact.value, check);
  let state: cls.Classroom = plan.state;
  const { rows: [pauseRow] } = await readClassroomCarePause(tx, hc.slotType, state.sessionId);
  const topicCrisis = evaluateCrisisSupport(state.topic) !== undefined;
  if (topicCrisis || pauseRow?.start || plan.startCrisis) state = { ...state, topic: '安全支持对话' };
  const active = clsView.activeClassroomStep(state);
  const step = active?.turnId && !state.handout ? await authorizedReply(tx, active.turnId, check) : undefined;
  const carePause = Boolean(plan.carePause || (step?.status === 'ready' && step.carePause) || pauseRow?.any || topicCrisis);
  const generation = plan.startCrisis || (state.handout && !state.pending) ? ('ready' as const) : (plan.generation ?? step?.status);
  return { fact, state, origin, generation, adjustmentFailed: plan.adjustmentFailed ?? false, carePause };
}
type LoadedClassroom = Awaited<ReturnType<typeof readClassroom>>;

async function classroomStartRoute(
  tx: k.DbTransaction, route: ReturnType<typeof cls.classroomRoute>, currentObject: ReturnType<typeof cls.classroomStart>['currentObject'],
) {
  const settings = currentObject ? await hc.loadSettings('companion') : (await hc.freezeProviderAccount(tx, 'companion')).settings;
  const account = hc.providerAccount(settings);
  const confirmed = account && route?.accountRevision === account.accountRevision;
  if (!hc.routeMatchesInput(route, settings) || (route?.accountRevision !== undefined && !confirmed))
    throw conflict('模型配置已变更，请重新确认。');
  const workspaceRevision = currentObject || confirmed ? await hc.workspaceRouteRevision(settings) : undefined;
  const recipient = workspaceRevision ? hc.modelRecipientId(settings, workspaceRevision) : undefined;
  const extra: Record<string, unknown> = {
    ...(workspaceRevision ? { workspaceRevision, memoryVersion: 1 } : {}),
    ...(account?.accountRevision ? { accountRevision: account.accountRevision, accountConfirmation: 1 } : {}),
  };
  if (!currentObject) return { settings, extra };
  if (!recipient || !confirmed) throw new hc.RequestError(403, '请确认模型账户与工作区教学授权。');
  const source = await readCurrentLearningObject(tx, currentObject, hc.externalSourceRecipient(recipient));
  if (!source) throw unavailable();
  extra.currentObject = { ...currentObject, basisDigest: source.basisDigest };
  return { settings, extra };
}

async function adjustmentEvidence(tx: k.ReadTransaction, check: k.ExternalSourceCheck, state: cls.Classroom, note?: string) {
  const evidenceTurn = clsView.activeClassroomStep(state)?.turnId;
  const evidence = evidenceTurn ? await classroomMountEvidence(tx, state.sessionId, evidenceTurn, check) : [];
  if (!evidence.length && !note) throw conflict('请说明希望调整的内容，或先完成课堂作品。');
  return { mode: 'adjust' as const, evidence, ...(!evidence.length ? { noteOnly: true } : {}), evidenceTurn };
}

export function openClassrooms(db: k.Db, activity: LoadedModule, hooks: k.CommandHooks) {
  const host = hc.studioHost(db);
  const readScope = <T>(readOnly: boolean, fn: (tx: k.ReadTransaction, check: k.ExternalSourceCheck) => Promise<T>) =>
    externalScope(db, { readOnly }).read(fn);
  const checkForTx = (tx: k.ReadTransaction) => externalScope(db).check(tx);
  const handleErrors = <T>(run: () => Promise<T>) => run().catch(error => {
    if (k.isFactUnavailable(error)) throw unavailable();
    if (error instanceof ho.ClassroomValidationError) throw new hc.RequestError(400, error.message);
    if (error instanceof clsView.ClassroomConflict) throw conflict(error.message);
    throw k.mapKernelError(error, { duplicate_command: () => conflict('课堂请求标识已用于不同操作。') });
  });

  const runClassroomCommand = (
    requestId: string,
    body: k.Json,
    readAuthorized: (tx: k.DbTransaction) => Promise<AuthorizedClassroomSnapshot>,
  ) =>
    handleErrors(() => host.boundHandler([activity], hooks, undefined, {
      bindCommandRead: (tx, _req, base) => bindClassroomRead(base, () => readAuthorized(tx)),
    })({ purpose: hc.purpose, id: k.commandId(k.stableId('classroom-command', requestId)), type: cls.classroomCommand, input: body }));

  const view = async (tx: k.ReadTransaction, id: k.FactId, check: k.ExternalSourceCheck, printing = false) => {
    const { fact, state, generation, adjustmentFailed, carePause } = await readClassroom(tx, id, check);
    const curiosityEcho = printing || carePause || state.status === 'active' ? null : (await readCuriosity(tx, [
      state.topic, ...state.steps.map(s => s.title), ...state.handout?.blocks.map(b => b.title) ?? [],
    ])).echo;
    return {
      ...(printing ? {} : { curiosityEcho }),
      id: fact.ref.id, rev: fact.ref.rev, ...(state.version === 2 ? { version: 2 as const } : {}),
      topic: state.topic, minutes: state.minutes, sessionId: state.sessionId, status: state.status,
      steps: state.steps, activeStepId: clsView.activeClassroomStep(state)?.id ?? null,
      ...(state.handout ? { handout: ho.projectPublicHandout(state.handout) } : {}),
      ...(state.studyMethodPlan === undefined ? {} : { studyMethodPlan: state.studyMethodPlan }),
      ...(generation ? { generation } : {}), ...(adjustmentFailed ? { adjustmentFailed: true as const } : {}),
      ...(carePause ? { carePause: true as const } : {}),
    };
  };
  const readView = (id: k.FactId, readOnly = false) => handleErrors(() => readScope(readOnly, (tx, check) => view(tx, id, check)));

  const updateClassroom = async (
    id: k.FactId,
    requestId: string,
    body: k.Json,
    buildSnapshot: (loaded: LoadedClassroom, tx: k.DbTransaction) =>
      AuthorizedClassroomSnapshot | Promise<AuthorizedClassroomSnapshot> = loaded => ({
      kind: 'existing',
      rev: loaded.fact.ref.rev,
      state: loaded.state,
      origin: loaded.origin,
      generation: loaded.generation,
    }),
  ) => {
    await runClassroomCommand(requestId, body, async tx => buildSnapshot(await readClassroom(tx, id, checkForTx(tx)), tx));
    return readView(id);
  };
  const printInSnapshot = async (tx: k.ReadTransaction, id: k.FactId, check: k.ExternalSourceCheck) => {
    const classroom = await view(tx, id, check, true);
    const timeline = await readSessionHistory(tx, classroom.sessionId, check);
    const last = timeline.at(-1);
    if (!last) throw new hc.RequestError(404, '这次学习会话不存在。');
    const visible = timeline.filter(row => row.feedback || (row === last && row.status === 'pending'));
    const mounts = new Map(
      await Promise.all(visible.map(async row => [row.id, await turnArtifacts(tx, classroom.sessionId, row.id, check)] as const)),
    );
    const session = {
      id: last.submission.sessionId,
      status: last.status,
      currentTurnId: last.id,
      artifacts: mounts.get(last.id)?.snapshots ?? [],
      turns: timeline.flatMap(row => {
        const artifacts = mounts.get(row.id)?.snapshots;
        const carePause = (row.feedback as { carePause?: unknown } | null)?.carePause;
        return row.feedback || artifacts
          ? [{
              turnId: row.id,
              ...(row.feedback?.message ? { message: row.feedback.message } : {}),
              artifacts: artifacts ?? [],
              ...(carePause ? { carePause } : {}),
            }]
          : [];
      }),
    };
    return { classroom, session };
  };

  const scanClassrooms = <Item>(
    query: Omit<k.FactIdsQuery, 'types' | 'order'>,
    project: (id: k.FactId, loaded: LoadedClassroom) => Item | undefined, limit?: number,
  ) => readScope(true, async (tx, check) => {
    const items: Item[] = [];
    let unconfirmed = false;
    for (const id of await k.listFactIds(tx, { types: [cls.classroomType], order: 'changed_desc', ...query })) {
      if (limit !== undefined && items.length >= limit) break;
      try {
        const item = project(id, await readClassroom(tx, id, check));
        if (item !== undefined) items.push(item);
      } catch (error) {
        if (k.isFactUnavailable(error) || (error instanceof hc.RequestError && error.status === 404)) continue;
        if (error instanceof hc.RequestError && error.status === 503) {
          unconfirmed = true;
          continue;
        }
        throw error;
      }
    }
    return { items, ...(!items.length && unconfirmed ? { retryable: true as const } : {}) };
  });

  async function createClassroom(
    requestId: string,
    raw: Record<string, unknown>,
    invalidMsg: string,
    bodyFor: (id: k.FactId, start: ReturnType<typeof cls.classroomStart>) => k.Json,
    build: (
      tx: k.DbTransaction,
      sessionId: k.FactId,
      start: ReturnType<typeof cls.classroomStart>,
    ) => Promise<Extract<AuthorizedClassroomSnapshot, { kind: 'create' }>>,
  ) {
    const start = hc.parseRequest(() => cls.classroomStart(raw), invalidMsg);
    const sessionId = k.factId(k.stableId('classroom-session', requestId));
    const id = classroomId(sessionId);
    await runClassroomCommand(requestId, bodyFor(id, start), tx => build(tx, sessionId, start));
    return readView(id);
  }

  const prepInBackground = (raw: Record<string, unknown>) => {
    const requestId = hc.clientRequest(raw.requestId ?? k.stableId('cls-prep', String(raw.topic ?? 'topic'), String(Date.now())));
    const jobTag = typeof raw.jobId === 'string' && raw.jobId.trim() ? raw.jobId.trim() : `prep-${requestId.slice(0, 16)}`;
    return createClassroom(
      requestId, raw, '备课参数无效。', (id, start) => ({ id, op: 'prep', topic: start.topic }) as k.Json,
      async (_tx, sessionId, start) => {
        const settings = await hc.loadSettings('companion').catch(() => ({
          activeProviderId: 'local', protocol: 'openai', model: 'prepared', baseUrl: 'http://127.0.0.1', reasoningEffort: 'low',
        }));
        const handout = Array.isArray(raw.blocks) && raw.blocks.length > 0
          ? ho.buildHandoutFromDrafts(raw.blocks as readonly unknown[], { presentFirst: true, preparedByJobId: jobTag })
          : ho.buildFallbackHandout(start.topic, undefined, undefined, jobTag);
        const state = clsView.seedClassroom(start, sessionId, undefined, handout);
        return { kind: 'create', state, turn: { id: sessionId, data: startTurnData(sessionId, state, settings, {}, 'prepared') } };
      },
    );
  };
  return {
    get: (id: k.FactId) => readView(id, true),
    listActive: () => scanClassrooms({ jsonField: ['status', 'active'] }, (id, { fact, state, generation, carePause }) => {
      const step = clsView.activeClassroomStep(state);
      if (state.status !== 'active' || generation !== 'ready' || (!step && !state.handout) || carePause) return undefined;
      return {
        ...classroomListSummary(id, fact.ref.rev, state),
        activeStepTitle: step?.title ?? state.handout?.blocks[0]?.title ?? state.topic,
      };
    }),
    list: (options?: { readonly status?: string | null; readonly limit?: number }) => {
      const req = options?.status?.trim().toLowerCase();
      const status = req === 'active' || req === 'finished' || req === 'archived' ? req : undefined;
      const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 20)));
      return scanClassrooms(
        { ...(status ? { jsonField: ['status', status] as const } : {}), limit: Math.min(200, limit * 2) },
        (id, { fact, state, generation }) => ({
          ...classroomListSummary(id, fact.ref.rev, state), status: state.status,
          activeStepTitle: clsView.activeClassroomStep(state)?.title ?? null, ...(generation ? { generation } : {}),
        }),
        limit,
      );
    },
    printInSnapshot,
    print: (id: k.FactId) => handleErrors(() => readScope(true, (tx, check) => printInSnapshot(tx, id, check))),
    start: (raw: Record<string, unknown>) => {
      const requestId = hc.clientRequest(raw.requestId);
      const route = hc.parseRequest(() => cls.classroomRoute(raw.route), '课堂输入无效。');
      return createClassroom(
        requestId, raw, '课堂输入无效。', (id, start) => ({ id, op: 'start', start, route: route ?? null }) as k.Json,
        async (tx, sessionId, start) => {
          const plan = start.studyMethodTemplateId === undefined ? undefined : await hc.instantiateStudyMethodForClassroom(
            tx, hc.studyMethodTemplateOwnerId, start.studyMethodTemplateId,
            start.studyMethodTemplateVersion!, `classroom-${sessionId}`, new Date().toISOString(),
          );
          if (start.studyMethodTemplateId !== undefined && !plan) throw new hc.RequestError(404, '所选学法模板版本不可用。');
          const customHandout = Array.isArray(raw.blocks) && raw.blocks.length > 0
            ? hc.parseRequest(() => ho.buildHandoutFromDrafts(raw.blocks as readonly unknown[], { presentFirst: true }), '活讲义块格式无效。')
            : undefined;
          const state = clsView.seedClassroom(start, sessionId, plan, customHandout);
          const { settings, extra } = await classroomStartRoute(tx, route, start.currentObject);
          const data = startTurnData(sessionId, state, settings, extra, customHandout ? 'prepared' : 'start');
          return { kind: 'create', state, turn: { id: sessionId, data } };
        },
      );
    },
    mutate: async (id: k.FactId, op: cls.ClassroomOperation, raw: Record<string, unknown>) => {
      const requestId = hc.clientRequest(raw.requestId);
      const mutation = hc.parseRequest(() => cls.classroomMutation(raw, op), '课堂输入无效。');
      const turnId = k.factId(k.stableId('classroom-turn', id, requestId));
      const load = async (tx: k.ReadTransaction, check: k.ExternalSourceCheck): Promise<AuthorizedClassroomSnapshot> => {
        const { fact, state, origin, generation } = await readClassroom(tx, id, check);
        const canTransition =
          state.status === 'active' &&
          !state.pending &&
          Boolean(clsView.activeClassroomStep(state)) &&
          state.steps.some(step => step.status === 'pending');
        const willNeedTurn = (op === 'adjust' || op === 'advance' || op === 'skip') && canTransition;
        let adjustMeta: Extract<AuthorizedClassroomSnapshot, { kind: 'existing' }>['adjustMeta'];
        let routeMatches: boolean | undefined;
        if (willNeedTurn && fact.ref.rev === mutation.expectedRev && generation !== 'pending') {
          if (op === 'adjust') adjustMeta = await adjustmentEvidence(tx, check, state, mutation.note);
          routeMatches = await hc.sameRoute(origin, await hc.loadSettings('companion'));
        }
        return {
          kind: 'existing',
          rev: fact.ref.rev,
          state,
          origin,
          generation,
          ...(routeMatches !== undefined ? { routeMatches } : {}),
          ...(adjustMeta ? { adjustMeta } : {}),
        };
      };
      try { await readScope(false, load); } catch (error) {
        if (!(error instanceof hc.RequestError || error instanceof clsView.ClassroomConflict || k.isFactUnavailable(error))) throw error;
      }
      await runClassroomCommand(requestId, { id, op, ...mutation, turnId } as k.Json, tx => load(tx, checkForTx(tx)));
      return readView(id);
    },
    patchHandout: async (id: k.FactId, raw: Record<string, unknown>) => {
      const expectedRev = typeof raw.expectedRev === 'number' && Number.isSafeInteger(raw.expectedRev)
        ? raw.expectedRev
        : undefined;
      if (!Array.isArray(raw.operations)) throw new hc.RequestError(400, '请提供有效的讲义修订操作列表。');
      let beforeHandout: ho.HandoutDocument | undefined;
      const body = {
        id,
        op: 'patch_handout',
        ...(expectedRev !== undefined ? { expectedRev } : {}),
        operations: raw.operations,
      } as k.Json;
      await runClassroomCommand(hc.clientRequest(raw.requestId), body, async tx => {
        const loaded = await readClassroom(tx, id, checkForTx(tx));
        beforeHandout = ensureHandout(loaded.state);
        return {
          kind: 'existing',
          rev: loaded.fact.ref.rev,
          state: loaded.state,
          origin: loaded.origin,
          generation: loaded.generation,
        };
      });
      const classroom = await readView(id);
      return { ...classroom, changedBlockIds: patchedBlockIds(beforeHandout, raw.operations, classroom.handout) };
    },
    presentBlock: (id: k.FactId, blockId: string, raw: Record<string, unknown>) =>
      updateClassroom(id, hc.clientRequest(raw.requestId), { id, op: 'present_block', blockId } as k.Json),
    submitBlock: async (id: k.FactId, blockId: string, raw: Record<string, unknown>) => {
      const requestId = hc.clientRequest(raw.requestId);
      const snapshot = await handleErrors(() => readScope(true, (tx, check) => readClassroom(tx, id, check)));
      const roomId = snapshot.fact.ref.id;
      const target = snapshot.state.handout?.blocks.find(b => b.id === blockId);
      const effectiveHelpExposed = raw.helpExposed === true || (target?.kind === 'question' && target.helpExposed === true);
      if (effectiveHelpExposed && snapshot.state.status !== 'archived' && target?.kind === 'question' && target.status !== 'answered') {
        const exposureId = k.factId(k.stableId('classroom-help-exposure', roomId, blockId));
        await handleErrors(() => host.boundHandler([activity], hooks)({
          ...helpExposureRequest(
            exposureId, ho.buildClassroomHelpExposure({ classroomId: roomId, classroomRev: 1 as k.Revision, block: target }),
          ),
          purpose: hc.purpose,
        }));
      }
      const submissionId = k.factId(k.stableId('classroom-submission', roomId, blockId, requestId));
      const answer = typeof raw.answer === 'string' ? raw.answer : '';
      const classroom = await updateClassroom(roomId, requestId, {
        id: roomId,
        op: 'submit_block',
        blockId,
        answer,
        requestId,
        submissionId,
        helpExposed: effectiveHelpExposed,
      } as k.Json);
      return { classroom, submissionId };
    },
    updateBlockState: (id: k.FactId, blockId: string, raw: Record<string, unknown>) => {
      if (!raw.patch || typeof raw.patch !== 'object' || Array.isArray(raw.patch))
        throw new hc.RequestError(400, '交互状态补丁必须是对象。');
      const patch = asRecord(raw.patch) as k.Json & Record<string, k.Json>;
      return updateClassroom(id, hc.clientRequest(raw.requestId), { id, op: 'block_state', blockId, patch } as k.Json);
    },
    distillBlock: async (id: k.FactId, blockId: string, raw: Record<string, unknown>, textbook?: ReturnType<typeof openTextbook>) => {
      if (!textbook) throw new hc.RequestError(503, '个人教材服务未就绪。');
      const requestId = hc.clientRequest(raw.requestId);
      const room = await readView(id, true);
      const block = room.handout?.blocks.find(b => b.id === blockId);
      if (!block) throw new hc.RequestError(404, '找不到要沉淀的讲义块。');
      const mapped = ho.handoutBlockToTextbookBlock(block);
      const targetPageId = typeof raw.targetPageId === 'string' && raw.targetPageId.trim() ? raw.targetPageId.trim() : undefined;
      const inserted = { id: mapped.id, parentId: null, body: mapped.body };
      const receipt = targetPageId
        ? await textbook.get({ learner: hc.studioLearner, id: targetPageId, purpose: 'storage' }).then(cur => textbook.revise({
            learner: hc.studioLearner, id: targetPageId, expectedRev: cur.rev, clientEditSeq: cur.rev + 1,
            requestId, purpose: 'storage', edits: [{ kind: 'insert', block: inserted }],
          }))
        : await textbook.create({
            learner: hc.studioLearner, requestId, clientEditSeq: 1, purpose: ['storage', 'teaching'],
            page: { title: `${room.topic} · ${mapped.title}`.slice(0, 120), blocks: [inserted], tags: ['课堂沉淀'], updateSource: 'material' },
          });
      const classroom = room.status === 'archived'
        ? await readView(id)
        : await updateClassroom(id, `${requestId}-mark`, { id, op: 'distill_mark', blockId, pageId: receipt.id } as k.Json);
      const href = `/textbooks/page#textbook=${encodeURIComponent(receipt.id)}`;
      return { pageId: receipt.id, rev: receipt.rev, blockId: mapped.id, href, classroom };
    },
    chat: async (id: k.FactId, raw: Record<string, unknown>) => {
      const requestId = hc.clientRequest(raw.requestId);
      const message = typeof raw.message === 'string' ? raw.message.trim() : '';
      if (!message || message.length > 4000) throw new hc.RequestError(400, '请输入 1 至 4000 字的课堂追问。');
      const blockId = typeof raw.blockId === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(raw.blockId) ? raw.blockId : undefined;
      const block = blockId ? { blockId } : {};
      const turnId = k.factId(k.stableId('classroom-chat', id, requestId));
      rememberRevisionBurst(turnId, raw.pacing, JSON.stringify([id, blockId]));
      const classroom = await updateClassroom(
        id,
        requestId,
        { id, op: 'chat', message, ...block, turnId } as k.Json,
        async (loaded, tx) => {
          const scopeIds = [loaded.fact.ref.id, loaded.state.sessionId, ...(blockId ? [blockId] : [])];
          return {
            kind: 'existing',
            rev: loaded.fact.ref.rev,
            state: loaded.state,
            origin: loaded.origin,
            generation: loaded.generation,
            sealed: await hasUnansweredClassroomQuestion(tx, scopeIds),
          };
        },
      );
      return { classroom, turnId };
    },
    prepInBackground,
    prep: async (raw: Record<string, unknown>, jobs?: k.DurableJobManager) => {
      const requestId = hc.clientRequest(raw.requestId);
      hc.parseRequest(() => cls.classroomStart(raw), '备课参数无效。');
      return jobs
        ? { mode: 'queued' as const, job: await jobs.start('classroom_prep', { ...raw, requestId }) }
        : { mode: 'ready' as const, classroom: await prepInBackground({ ...raw, requestId }) };
    },
  };
}

export async function executeEditHandoutBlocksTool(db: k.Db, sessionId: string, args: Record<string, unknown>): Promise<string> {
  try {
    const classrooms = openClassrooms(db, await hc.studioModule('activity'), hc.createStudioCommandHooks());
    const updated = await classrooms.patchHandout(classroomId(sessionId), {
      requestId: k.stableId('ai-handout-patch', sessionId, String(Date.now()), JSON.stringify(args.operations ?? [])),
      operations: args.operations,
    });
    return JSON.stringify({
      ok: true, classroomId: updated.id, rev: updated.rev, handoutRev: updated.handout?.rev,
      changedBlockIds: updated.changedBlockIds, summary: typeof args.summary === 'string' ? args.summary : '已原地更新未呈现讲义块。',
    });
  } catch (error) {
    return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : '讲义修订失败。' });
  }
}
