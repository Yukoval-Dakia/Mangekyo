import { listPinnedTeachingMetadata, listPriorTeachingWrites, listRecentStudyConversations } from '../host-core/studio-reads.ts';
import { globalTurnSteeringRegistry } from '@mangekyo/executor-agent-platform';
import { turnTask } from '@mangekyo/executor-llm-transport/routes';
import { describeBasisFact } from '@mangekyo/module-learner/facts/record-flow';
import { evaluateCrisisSupport } from '../../executors/teaching/crisis-support.ts';
import { introductoryStudyCases as cases } from '../../executors/teaching/examples.ts';
import { projectTeachingFeedback, unavailableReply, type TeachingFeedback } from '../../executors/teaching/session-feedback.ts';
import {
  projectStaleWorkspaceWrite, revokedReplyWriteReceipts, workspaceWriteNeedsCurrentFact,
  type WorkspaceWriteReceipt, type WorkspaceWriteView,
} from '../../executors/teaching/workspace-tools.ts';
import { readRecordedCommand } from '../../kernel/src/commands/handle.ts';
import {
  factId, isFactUnavailable, listCurrentSlotFacts, listFactsStatus, parseManifest, readAvailable,
  type Db, type FactId, type FactSnapshot, type Json, type ReadTransaction,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { requestWork } from '../../kernel/src/work/index.ts';
import type { ForegroundDigest } from '../../modules/activity/foreground-digest.ts';
import {
  isStudyCaseId, matchesStudyTurnReplay, requestedStudyBackgroundUnderstanding,
  studyAttachmentRequest, studyCurrentObjectRequest, studyMcpGrants, studyTurn,
  studyTurnForRouting, turnResearchAccess, type StudyTurnReplay,
} from '../../modules/activity/values.ts';
import { intakeFactType, materialType } from '../../modules/capture/intake-values.ts';
import { RequestError } from '../../modules/capture/request.ts';
import { openClassrooms } from '../classroom-workbook/classroom.ts';
import { mountPermissionFields, turnArtifacts } from '../classroom-workbook/presentation-store.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { registerStudioService } from '../host-core/context.ts';
import {
  mcpRevision, requiresAccountConfirmation, resolveMcpGrants, routeMatchesInput,
  sameRoute, workspaceGrantChecker, workspaceRouteRevision,
} from '../host-core/harness.ts';
import {
  confirmedTeachingMethod, firstTurn, learningToolsMethod, methodName, modelRecipientId,
  nextTurn, purpose, requestCommand, slotType, studioHost, studioLearner, studioModule, textbookUndoId, ulidExact,
} from '../host-core/identity.ts';
import { attachmentCurrent, attachmentSources, readMaterialText, readOwnStudyTurn, textSlice } from '../host-core/reading.ts';
import { blockUnconfirmedTeachingWork, readSubmittedTurnReplay } from '../host-core/session-effects.ts';
import { checkProviderAccount, loadSettings, providerAccount } from '../host-core/settings.ts';
import { publishTurnStreamActivity } from '../host-core/stream-kit.ts';
import { cancelPendingTurnWork } from '../host-core/turn-cancel.ts';
import type { ExternalSourceCheck } from '../../kernel/src/host-api.ts';
import { externalSourceRecipient } from '../host-core/endpoint-kit.ts';
import { externalSourceReadScope } from '../host-core/external-source-host.ts';
import { teachingResultAuthority } from '../knowledge/source-read.ts';
import { currentObjectAlias, readCurrentLearningObject } from './current-learning-object.ts';
import { studioJitCounter, type StudioJitCounter } from './first-turn-jit.ts';
import { areMemoryClaimsCurrent, recoverTurnMemoryReceipts, teachingMemoryBasis } from './memory-claims.ts';
import type { RecallHttp } from './recall.ts';
import { fallbackConversationTitle, scheduleSessionTitle } from './session-titles.ts';
import type { WorkspaceWitness } from './workspace-agent.ts';

export { introductoryStudyCases as cases } from '../../executors/teaching/examples.ts';
export { unconfirmedReplyMessage, unavailableReplyMessage } from '../../executors/teaching/session-feedback.ts';
export type { WorkspaceWriteView } from '../../executors/teaching/workspace-tools.ts';
export { clientRequest } from '../../modules/capture/request.ts';
export { readOwnStudyTurn, readTeachingTurn } from '../host-core/reading.ts';
export { RequestError };

const confirmAccount = () => new RequestError(409, '请重新选择材料或开始新对话，并确认当前模型账户。', 'provider_account_confirmation_required');

export type CaseId = (typeof cases)[number]['id'] | 'companion' | 'riding';
export function caseId(value: unknown): CaseId {
  if (!isStudyCaseId(value)) throw new RequestError(400, '对话类型无效。');
  return value;
}

export type DisplayTurn = TeachingFeedback & {
  writes?: WorkspaceWriteReceipt[];
  workspaceBasis?: (WorkspaceWitness & { readonly title?: string; readonly kind?: string })[];
  learningMemoryDigest?: string;
  memoryManagement?: true;
  foregroundDigest?: ForegroundDigest;
  answer?: string;
};

export type SessionTurnStatus = 'pending' | 'ready' | 'failed' | 'unknown';

export type SessionTurnView = {
  id: string;
  submission: ReturnType<typeof studyTurn>;
  backgroundUnderstanding?: ReturnType<typeof turnResearchAccess>;
  feedback: DisplayTurn | null;
  derivationId: string | null;
  status: SessionTurnStatus;
  error?: string;
};

export async function resolveTurnAuthority(
  tx: ReadTransaction, turnId: string, submission: ReturnType<typeof studyTurn>, manifest: unknown,
  allowed: boolean, grantCurrent: ReturnType<typeof workspaceGrantChecker>, check?: ExternalSourceCheck,
  use: 'publish' | 'history' = 'history',
): Promise<'authorized' | 'unconfirmed' | 'withdrawn'> {
  if (!allowed) return 'withdrawn';
  if (!manifest) return 'authorized';
  if (check) return (await teachingResultAuthority(tx, turnId, submission, manifest, grantCurrent, check, undefined, use)).state;
  return (await teachingMemoryBasis(tx, parseManifest(manifest), turnId)) ? 'authorized' : 'withdrawn';
}

export async function requireSessionTurn(tx: ReadTransaction, id: string) {
  try {
    return await readOwnStudyTurn(tx, id);
  } catch (error) {
    if (isFactUnavailable(error)) {
      throw new RequestError(409, '本次教学引用的依据已经变更。请重新开始一轮。');
    }
    throw error;
  }
}

async function readSessionHistory(tx: ReadTransaction, session: string, check?: ExternalSourceCheck): Promise<SessionTurnView[]> {
  const rows = await listCurrentSlotFacts(tx, {
    factType: 'activity.studyTurn',
    slotType,
    keyField: 'sessionId',
    keyValue: session,
    limit: 1000,
  });
  const result: SessionTurnView[] = [];
  const grantCurrent = workspaceGrantChecker(tx);
  let materialAvailable = true;
  for (const row of rows) {
    const snapshot = await requireSessionTurn(tx, row.id);
    const stored = studyTurn(snapshot.value);
    if (!stored.parentId && stored.attachment && !stored.turnOnly) {
      materialAvailable = (await attachmentCurrent(tx, stored)) && (await grantCurrent(stored));
    }
    const allowed = stored.turnOnly
      ? (await attachmentCurrent(tx, stored)) && (await grantCurrent(stored))
      : materialAvailable;
    const { attachment: _attachment, ...withoutAttachment } = stored;
    const submission = stored.classroom ? { ...withoutAttachment, answer: null } : allowed ? stored : withoutAttachment;
    const authority = row.value
      ? await resolveTurnAuthority(tx, row.id, stored, row.manifest, allowed, grantCurrent, check)
      : 'withdrawn';
    let feedback = authority === 'authorized' ? (row.value as DisplayTurn | null) : null;
    if (!feedback && row.settled && !row.error) feedback = unavailableReply(submission.model, authority === 'unconfirmed') as DisplayTurn;
    const isCrisis = Boolean(((row.value ?? feedback) as { carePause?: unknown } | null)?.carePause);
    result.push({
      id: row.id,
      submission,
      ...(submission.caseId === 'companion' && !isCrisis ? { backgroundUnderstanding: turnResearchAccess(snapshot) } : {}),
      feedback,
      derivationId: row.derivationId,
      status: row.error?.status ?? (feedback ? 'ready' : 'pending'),
      ...(row.error ? { error: row.error.message } : {}),
    });
  }
  return result;
}

async function readRecentConversations(tx: ReadTransaction) {
  const { rows } = await listRecentStudyConversations(tx, slotType);
  const result = [];
  const missingTitles: Array<{ sessionId: string; question: string; reply?: string | undefined }> = [];
  for (const row of rows) {
    const fact = await readAvailable(() => readOwnStudyTurn(tx, row.id));
    if (!fact) continue;
    const root = studyTurn(fact.value);
    if (row.isCrisis || evaluateCrisisSupport(root.answer ?? '') !== undefined) {
      result.push({ id: row.id, title: '安全支持对话', caseId: root.caseId });
    } else if (root.turnOnly) {
      result.push({ id: row.id, title: '仅本轮使用的对话', caseId: root.caseId });
    } else if (root.answer) {
      const generated = row.generatedTitle?.trim();
      if (!generated && missingTitles.length < 3) {
        missingTitles.push({ sessionId: row.id, question: root.answer, ...(row.firstReply ? { reply: row.firstReply } : {}) });
      }
      result.push({ id: row.id, title: generated || fallbackConversationTitle(root.answer), caseId: root.caseId });
    }
  }
  return { result, missingTitles };
}

async function projectWrites(tx: ReadTransaction, writes: readonly WorkspaceWriteReceipt[]): Promise<WorkspaceWriteView[]> {
  const ids = writes.filter(workspaceWriteNeedsCurrentFact).map(write => write.id);
  if (!ids.length) return writes as unknown as WorkspaceWriteView[];
  const facts = new Map((await listFactsStatus(tx, ids)).map(row => [row.id, row]));
  return Promise.all(
    writes.map(async write => {
      const fact = facts.get(factId(write.id));
      const savedPage = write.page?.status === 'saved' ? write.page : undefined;
      const checkMemory = write.memory && !savedPage && write.relation?.status !== 'saved';
      if (
        fact &&
        fact.retractedRev === null &&
        fact.currentRev === write.rev &&
        (!checkMemory || (await areMemoryClaimsCurrent(tx, [write.id], undefined, undefined, false, fact.type)))
      ) {
        return write as unknown as WorkspaceWriteView;
      }
      const undone = Boolean(savedPage && (await readRecordedCommand(tx, textbookUndoId(savedPage.undo_token)))?.state === 'done');
      return projectStaleWorkspaceWrite(write, Boolean(fact?.retractedRev), undone);
    }),
  );
}

async function recoverRevokedReceipts(tx: ReadTransaction, turnIds: string[]) {
  if (!turnIds.length) return new Map<string, WorkspaceWriteReceipt[]>();
  const { rows } = await listPriorTeachingWrites<WorkspaceWriteReceipt>(tx, slotType, turnIds);
  return new Map(rows.map(({ id, writes }) => [id, revokedReplyWriteReceipts(writes)]));
}

async function readableTurnMounts(
  tx: ReadTransaction, session: string, timeline: readonly SessionTurnView[], check: ExternalSourceCheck,
) {
  const last = timeline.at(-1);
  const visible = timeline.filter(row => row.feedback || (row === last && row.status === 'pending'));
  return new Map(await Promise.all(visible.map(async row => [row.id, await turnArtifacts(tx, session, row.id, check)] as const)));
}

async function enrichWorkspaceBasis(tx: ReadTransaction, timeline: readonly SessionTurnView[], check: ExternalSourceCheck) {
  const wanted = new Map(
    timeline.flatMap(t => (t.feedback?.workspaceBasis ?? []).filter(w => !w.title).map(w => [`${w.id}:${w.rev}:${w.epoch}`, w])),
  );
  if (!wanted.size) return;
  const { rows } = await listPinnedTeachingMetadata(tx, [...wanted.values()].map(w => w.id), [...wanted.values()].map(w => w.rev));
  const meta = new Map<string, { title?: string; kind?: string }>();
  for (const row of rows) {
    if (!wanted.has(`${row.id}:${row.rev}:${row.epoch}`)) continue;
    const fact = {
      type: row.type,
      ref: { learner: tx.learner, id: row.id as FactId, rev: row.rev as FactSnapshot['ref']['rev'] },
      accessEpoch: row.epoch as FactSnapshot['accessEpoch'],
      value: row.data,
      purpose: row.purpose,
    } as FactSnapshot;
    try {
      if (row.type === 'capture.source') await check(fact);
    } catch {
      continue;
    }
    meta.set(`${row.id}:${row.rev}:${row.epoch}`, describeBasisFact(row.type, row.data));
  }
  for (const t of timeline) {
    if (t.feedback?.workspaceBasis?.length) {
      t.feedback = {
        ...t.feedback,
        workspaceBasis: t.feedback.workspaceBasis.map(w => (w.title ? w : { ...w, ...meta.get(`${w.id}:${w.rev}:${w.epoch}`) })),
      };
    }
  }
}

type ProjectedRecall = Awaited<ReturnType<RecallHttp['project']>>;

async function readSessionView(
  tx: ReadTransaction,
  session: string,
  check: ExternalSourceCheck,
  knownMounts: ReadonlySet<string>,
  recall?: (turn: string, derivation: string, kit: unknown) => Promise<ProjectedRecall>,
) {
  const timeline = await readSessionHistory(tx, session, check);
  const last = timeline.at(-1);
  if (!last) throw new RequestError(404, '这次学习会话不存在。');
  await enrichWorkspaceBasis(tx, timeline, check);
  const mounts = await readableTurnMounts(tx, session, timeline, check);
  const currentObject = last.submission.classroom ? undefined : last.submission.currentObject;
  const recoveryIds = timeline.filter(row => !row.feedback || row.feedback.action === 'reply_unavailable').map(row => row.id);
  const recovered = await recoverRevokedReceipts(tx, recoveryIds);
  const memory = await recoverTurnMemoryReceipts(
    tx,
    recoveryIds.filter(id => !recovered.get(id)?.some(w => w.memory)),
  );
  const turns = await Promise.all(
    timeline
      .filter(row => row.feedback || memory.has(row.id))
      .map(async row => {
        const value = row.feedback ?? (unavailableReply(row.submission.model) as DisplayTurn);
        const rawWrites = row.feedback?.writes ?? [...(recovered.get(row.id) ?? []), ...(memory.get(row.id) ?? [])];
        const [writes, projectedRecall] = await Promise.all([
          rawWrites.length ? projectWrites(tx, rawWrites) : undefined,
          row.derivationId && value.studyKit ? recall?.(row.id, row.derivationId, value.studyKit) : undefined,
        ]);
        return {
          ...projectTeachingFeedback(value, projectedRecall),
          ...(writes ? { writes } : {}),
          turnId: row.id,
          artifacts: mounts.get(row.id)?.snapshots ?? [],
          ...(row.backgroundUnderstanding ? { backgroundUnderstanding: row.backgroundUnderstanding } : {}),
          ...(row.submission.answer ? { answer: row.submission.answer } : {}),
        };
      }),
  );
  const isTurnOnly = Boolean(timeline[0]?.submission.turnOnly || last.submission.turnOnly);
  return {
    id: last.submission.sessionId,
    caseId: last.submission.caseId,
    currentTurnId: last.id,
    ...(isTurnOnly ? { privacyProfile: 'turn_only' as const } : {}),
    ...(last.backgroundUnderstanding ? { backgroundUnderstanding: last.backgroundUnderstanding } : {}),
    ...(timeline[0]?.submission.attachment ? { attachment: timeline[0].submission.attachment } : {}),
    ...(currentObject ? { currentObject: { alias: currentObjectAlias(currentObject.kind), id: currentObject.id, rev: currentObject.rev } } : {}),
    status: last.status,
    ...(last.status !== 'ready' && last.submission.answer ? { pendingAnswer: last.submission.answer } : {}),
    ...(last.error ? { error: last.error } : {}),
    ...(last.status === 'pending' ? { artifacts: mounts.get(last.id)?.snapshots ?? [] } : {}),
    ...mountPermissionFields([...mounts.values()].flatMap(turn => turn.unconfirmed), knownMounts),
    turns,
  };
}

export const loadHistory = (db: Db, session: string) =>
  studioHost(db).snapshot(tx => readSessionHistory(tx, session));

export const recentConversations = async (db: Db) => {
  const { result, missingTitles } = await studioHost(db).snapshot(tx => readRecentConversations(tx));
  for (const item of missingTitles) scheduleSessionTitle(db, item);
  return result;
};

export const sessionMountPermissions = (db: Db, session: string) =>
  externalSourceReadScope(db, studioLearner).read(async (tx, check) => {
    const mounts = await readableTurnMounts(tx, session, await readSessionHistory(tx, session, check), check);
    const turns = [...mounts.values()];
    return {
      authorizedMountIds: turns.flatMap(t => t.snapshots.map(a => a.mountId)),
      unconfirmed: turns.flatMap(t => t.unconfirmed),
    };
  });

export const readClassroomSession = (tx: ReadTransaction, session: string, check: ExternalSourceCheck) =>
  readSessionView(tx, session, check, new Set());

export async function getSession(
  db: Db, session: string, projectRecall?: RecallHttp['project'], knownMounts: ReadonlySet<string> = new Set(),
) {
  const scope = externalSourceReadScope(db, studioLearner);
  return scope.read((tx, check) =>
    readSessionView(
      tx, session, check, knownMounts,
      projectRecall && ((turn, derivation, kit) => projectRecall(session, turn, derivation, kit, scope)),
    ),
  );
}

registerStudioService('readClassroomSession', (tx, session, check) =>
  readClassroomSession(tx, session as string, check as ExternalSourceCheck));

type TurnRequest = StudyTurnReplay & { selected?: CaseId; req: string; requestedRoute: unknown };

const requestedAccount = (route: unknown) =>
  route && typeof route === 'object' && 'accountRevision' in route ? (route as { accountRevision?: unknown }).accountRevision : undefined;

const requireText = (value: unknown, message: string) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 4000) throw new RequestError(400, message);
  return value.trim();
};

const buildTurnRequest = (
  req: string,
  session: string,
  parent: string | null,
  answer: string | null,
  requestedMcp?: unknown,
  requestedRoute?: unknown,
  requestedObject?: unknown,
  requestedBackground?: unknown,
  attachment?: TurnRequest['attachment'],
): TurnRequest => {
  let grants;
  try {
    grants = studyMcpGrants(requestedMcp);
  } catch {
    throw new RequestError(400, '本轮 MCP 工具选择无效。');
  }
  const currentObject = studyCurrentObjectRequest(requestedObject);
  if (currentObject === null) throw new RequestError(400, '当前学习对象须包含类型、ID 和版本。');
  if (requestedBackground !== undefined && typeof requestedBackground !== 'boolean') {
    throw new RequestError(400, '本轮后台理解授权无效。');
  }
  return {
    req,
    session,
    parent,
    answer,
    ...(attachment ? { attachment } : {}),
    requestedRoute,
    grants,
    currentObject,
    allowBackgroundUnderstanding: requestedStudyBackgroundUnderstanding(requestedBackground),
  };
};

export async function openStudio(db: Db, activity: LoadedModule, { projectRecall, jitCounters = [], enableJit = false }: {
  projectRecall?: RecallHttp['project']; jitCounters?: readonly StudioJitCounter[]; enableJit?: boolean | (() => Promise<boolean>);
} = {}) {
  const host = studioHost(db);
  const hooks = createStudioCommandHooks({
    async afterFactsChanged(tx, tick, changes) {
      for (const change of changes) {
        if (change.factType !== 'activity.studyTurn' || change.kind !== 'create') continue;
        const { id } = change.ref;
        const submission = studyTurn((await readOwnStudyTurn(tx, id)).value);
        const origin = submission.parentId
          ? studyTurnForRouting(studyTurn((await readOwnStudyTurn(tx, submission.sessionId)).value))
          : submission;
        const guarded = requiresAccountConfirmation(submission) || requiresAccountConfirmation(origin);
        if (guarded && (!submission.accountConfirmation || !submission.accountRevision || !origin.accountConfirmation)) {
          throw confirmAccount();
        }
        if (submission.accountRevision) {
          const settings = await checkProviderAccount(
            tx,
            { providerId: submission.providerId ?? 'default', accountRevision: submission.accountRevision },
            turnTask(submission.caseId, origin.attachment?.mode === 'prepare'),
          );
          if (!settings || !sameRoute(submission, settings)
            || (submission.workspaceRevision && (await workspaceRouteRevision(settings)) !== submission.workspaceRevision)) {
            throw confirmAccount();
          }
        }
        if (origin.attachment && !(await attachmentCurrent(tx, origin))) {
          throw new RequestError(409, '选段的原件或版本已经变化，请重新打开原文。');
        }
        await tx.insert('slot_state', { learner_id: tx.learner, slot_type: slotType, slot_key: id, scope_keys: '{}', changed_tick: tick });
        const deriver = submission.learningToolsVersion ? learningToolsMethod : guarded ? confirmedTeachingMethod : methodName;
        await requestWork(tx, tick, { slotType, slotKey: id, deriver }, guarded ? 'routed_pending' : 'pending');
      }
    },
  });
  const sources = await Promise.all(['capture', 'content'].map(studioModule));
  const handleSubmit = host.boundHandler([activity, ...sources], hooks, undefined, {
    crossModuleWrites: { 'activity.submitTurn': { set_purpose: [materialType, intakeFactType] } },
  });
  await db.query('INSERT INTO learners(id) VALUES($1) ON CONFLICT DO NOTHING', [studioLearner]);
  await blockUnconfirmedTeachingWork(host.lockedTx, slotType, confirmAccount().message);
  const isJitEnabled = typeof enableJit === 'function' ? enableJit : async () => enableJit;
  const steerReqs = new Map<string, { turnId: string; text: string }>();

  async function submit(request: TurnRequest, selected: CaseId) {
    const { session, parent, answer, req, grants, requestedRoute, currentObject, allowBackgroundUnderstanding } = request;
    if (allowBackgroundUnderstanding === true && selected !== 'companion') {
      throw new RequestError(400, '本轮后台理解授权仅用于普通同伴对话。');
    }
    const id = parent ? nextTurn(session, parent) : firstTurn(req);
    const origin = parent
      ? await host.snapshot(async tx => studyTurnForRouting(studyTurn((await readOwnStudyTurn(tx, session)).value)))
      : undefined;
    const requested = request.attachment;
    const attachmentInfo = requested && (await host.snapshot(async tx => {
      const bad = (): never => { throw new RequestError(400, '选段须出自所选材料，请重新打开原文。'); };
      const resolved = 'text' in requested
        ? requested
        : await readMaterialText(tx, requested.id).then(s =>
            s ? { id: requested.id, title: s.title, text: textSlice(s.text, 0, 16_000).content, mode: requested.mode } : bad(),
          );
      const basis = await attachmentSources(tx, resolved, !parent && selected === 'companion' ? { id, phase: 'bind' } : undefined);
      return basis ? { attachment: resolved, basis } : bad();
    }));
    const attachment = attachmentInfo?.attachment;
    const turnOnly = attachmentInfo?.basis.turnOnly;
    if (turnOnly && attachment?.mode !== 'ask') {
      throw new RequestError(400, '仅本轮材料只可用于本轮提问，暂不支持备课模式。');
    }
    const effectiveGrants = turnOnly ? undefined : grants;
    const effectiveCurrentObject = turnOnly ? undefined : currentObject;
    const effectiveAllowBackground = turnOnly ? false : allowBackgroundUnderstanding;
    if (requested && attachment) request.attachment = attachment;
    const settings = await loadSettings(turnTask(selected, (origin?.attachment ?? attachment)?.mode === 'prepare'));
    if (effectiveGrants?.length) {
      if (selected !== 'companion' && selected !== 'riding') throw new RequestError(400, '此活动未开放 MCP 工具。');
      try {
        resolveMcpGrants(effectiveGrants, settings);
      } catch {
        throw new RequestError(409, 'MCP 设置已变化，请重新选择本轮工具。');
      }
    }
    const workspaceRevision = !turnOnly && selected === 'companion' && !(origin?.attachment && !origin.workspaceRevision)
      ? await workspaceRouteRevision(settings)
      : undefined;
    const account = providerAccount(settings);
    const supplied = requestedAccount(requestedRoute);
    const jitCounter = account && !parent && workspaceRevision && !attachment && (await isJitEnabled())
      ? studioJitCounter(jitCounters, settings)
      : undefined;
    const learningToolsVersion = workspaceRevision && account && supplied === account.accountRevision
      && (!origin || origin.learningToolsVersion === 1)
      ? 1
      : undefined;
    const accountRevision = attachment || jitCounter || learningToolsVersion ? account?.accountRevision : origin?.accountRevision;
    const protectedTurn = origin?.attachment || origin?.jitContextVersion || attachment || jitCounter || accountRevision;
    const routeCheckSettings = {
      activeProviderId: settings.activeProviderId,
      protocol: settings.protocol === 'anthropic' ? ('anthropic' as const) : ('openai' as const),
      baseUrl: settings.baseUrl,
      model: settings.model,
      reasoningEffort: settings.reasoningEffort ?? 'high',
    };
    if (protectedTurn || supplied !== undefined) {
      if (
        !account ||
        supplied !== account.accountRevision ||
        (protectedTurn && origin && !origin.accountConfirmation) ||
        !routeMatchesInput(requestedRoute, routeCheckSettings) ||
        (origin && !sameRoute(origin, settings))
      ) {
        throw confirmAccount();
      }
    } else if (!routeMatchesInput(requestedRoute, routeCheckSettings)) {
      throw new RequestError(409, '模型配置已更改，请重新确认。');
    } else if (origin && !sameRoute(origin, settings)) {
      throw new RequestError(422, '这次对话已绑定原模型配置，请切回该配置或新建对话。');
    }

    let boundObject;
    if (effectiveCurrentObject) {
      if (selected !== 'companion' || origin?.attachment || attachment) {
        throw new RequestError(400, '当前学习对象只用于未附选段的自由对话。');
      }
      if (!workspaceRevision) throw new RequestError(403, '此模型未获准访问学习工作区。');
      const opened = await host.snapshot(tx =>
        readCurrentLearningObject(tx, effectiveCurrentObject, externalSourceRecipient(modelRecipientId(settings, workspaceRevision))));
      if (!opened) throw new RequestError(403, '无法为本轮打开该版本及所需依据。请核对教学用途和版本。');
      boundObject = { ...effectiveCurrentObject, basisDigest: opened.basisDigest };
    }

    const data = {
      caseId: selected,
      sessionId: session,
      parentId: parent,
      answer,
      ...(turnOnly ? { turnOnly: true } : {}),
      ...(effectiveAllowBackground ? { allowBackgroundUnderstanding: true } : {}),
      ...(attachmentInfo ? { attachment: attachmentInfo.attachment, attachmentBasis: attachmentInfo.basis.digest } : {}),
      ...(boundObject ? { currentObject: boundObject } : {}),
      ...(learningToolsVersion ? { learningToolsVersion } : {}),
      ...(jitCounter ? { jitContextVersion: 1, jitCounterId: jitCounter.id } : {}),
      ...(accountRevision ? { accountRevision, accountConfirmation: 1 } : {}),
      ...(!turnOnly && (selected === 'companion' || selected === 'riding')
        ? { agentVersion: workspaceRevision ? 2 : 1, allowSearch: settings.allowSearch } : {}),
      ...(workspaceRevision ? { workspaceRevision, memoryVersion: 1 } : {}),
      model: settings.model,
      reasoningEffort: settings.reasoningEffort,
      providerId: settings.activeProviderId,
      protocol: settings.protocol,
      baseUrl: settings.baseUrl,
      ...(effectiveGrants?.length ? { mcpGrants: effectiveGrants, mcpRevision: mcpRevision(effectiveGrants, settings) } : {}),
    };
    await handleSubmit({
      purpose: turnOnly ? 'storage' : purpose,
      id: requestCommand(req),
      type: 'activity.submitTurn',
      input: { id, data } as Json,
    });
    const sessionView = await getSession(db, session, projectRecall);
    return turnOnly ? { ...sessionView, privacyProfile: 'turn_only' as const } : sessionView;
  }

  async function replay(request: TurnRequest) {
    const { req, session, requestedRoute } = request;
    const row = await readSubmittedTurnReplay(db, studioLearner, requestCommand(req));
    if (!row) return null;
    const existing = studyTurn(row.data);
    if (existing.accountConfirmation && requestedAccount(requestedRoute) !== existing.accountRevision) {
      throw confirmAccount();
    }
    const replayRequest = existing.turnOnly
      ? { ...request, grants: [], currentObject: undefined, allowBackgroundUnderstanding: false }
      : request;
    if (
      !matchesStudyTurnReplay(existing, replayRequest) ||
      !routeMatchesInput(requestedRoute, {
        activeProviderId: existing.providerId ?? 'default',
        protocol: existing.protocol === 'anthropic' ? 'anthropic' : 'openai',
        baseUrl: existing.baseUrl,
        model: existing.model,
        reasoningEffort: existing.reasoningEffort ?? 'high',
      })
    ) {
      throw new RequestError(409, '同一个提交标识已经用于不同内容。');
    }
    const sessionView = await getSession(db, session, projectRecall);
    return existing.turnOnly ? { ...sessionView, privacyProfile: 'turn_only' as const } : sessionView;
  }

  async function submitOrReplay(request: TurnRequest, selected: string) {
    try {
      return await submit(request, request.selected ?? caseId(selected));
    } catch (error) {
      const prior = await replay(request);
      if (prior) return prior;
      if (request.parent && (await loadHistory(db, request.session)).at(-1)?.id !== request.parent) {
        throw new RequestError(409, '另一份回答已提交，请刷新会话。');
      }
      throw error;
    }
  }

  return {
    classrooms: openClassrooms(db, activity, hooks),
    start: async (selected: CaseId, reqId: string, question?: unknown, shared?: unknown, ...rest: unknown[]) => {
      const answer = selected === 'companion' || selected === 'riding'
        ? requireText(question, '请输入 1 至 4000 字的问题。')
        : null;
      let attachment;
      if (shared !== undefined) {
        if (selected !== 'companion') throw new RequestError(400, '请在自由对话中使用个人材料。');
        try {
          attachment = studyAttachmentRequest(shared);
        } catch {
          throw new RequestError(400, '请选择材料或其片段。');
        }
      }
      const req = buildTurnRequest(reqId, firstTurn(reqId), null, answer, rest[0], rest[1], rest[2], rest[3], attachment);
      return (await replay(req)) ?? submitOrReplay(req, selected);
    },
    answer: async (session: string, parent: unknown, input: unknown, reqId: string, ...rest: unknown[]) => {
      const text = requireText(input, '请输入 1 至 4000 字的回答。');
      if (typeof parent !== 'string' || !ulidExact.test(parent)) throw new RequestError(400, '提交时须指明当前问题。');
      const req = buildTurnRequest(reqId, session, parent, text, rest[0], rest[1], rest[2], rest[3]);
      const prior = await replay(req);
      if (prior) return prior;
      const last = (await loadHistory(db, session)).at(-1);
      if (!last) throw new RequestError(404, '学习会话不存在。');
      if (last.submission.classroom) throw new RequestError(409, '请在课堂步骤内完成学习活动。');
      if (last.id !== parent) throw new RequestError(409, '此题已有回答，请刷新后查看下一步。');
      if (last.status === 'pending' && last.submission.caseId === 'companion') {
        const existing = steerReqs.get(reqId);
        if (existing) {
          if (existing.turnId !== last.id || existing.text !== text) {
            throw new RequestError(409, '同一个提交标识已经用于不同内容。');
          }
          return getSession(db, session, projectRecall);
        }
        steerReqs.set(reqId, { turnId: last.id, text });
        await globalTurnSteeringRegistry.enqueueSteer(last.id, reqId, text, { allowPreRegister: true });
        await publishTurnStreamActivity(db, session, last.id, { kind: 'steer', delta: text }, studioLearner);
        return getSession(db, session, projectRecall);
      }
      if (last.status !== 'ready') throw new RequestError(409, '请先等同伴完成这一轮。');
      return submitOrReplay(req, last.submission.caseId);
    },
    cancel: async (session: string) => {
      const last = (await loadHistory(db, session)).at(-1);
      if (!last) throw new RequestError(404, '学习会话不存在。');
      if (last.status !== 'pending') {
        return { cancelled: false, session: await getSession(db, session, projectRecall) };
      }
      const cancelled = await cancelPendingTurnWork({
        db, learner: studioLearner, slotType, purpose, turnId: last.id, model: last.submission.model, turnOnly: last.submission.turnOnly,
      });
      return { cancelled, session: await getSession(db, session, projectRecall) };
    },
  };
}
